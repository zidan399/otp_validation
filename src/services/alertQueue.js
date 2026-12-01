const { Queue, Worker } = require("bullmq");
const config = require("../config");
const { redis, workerConnection } = require("./redis");
const { channelPool } = require("./channelPool");
const { dispatch } = require("./whatsappService");
const marks = require("./recipientMarks");
const { recordDelivery, readDeliveries } = require("./deliveryLog");
const { logger, maskPhone } = require("../helpers/logger");

/**
 * Farm alerts: accepted at once, sent later, at each number's own pace.
 *
 * This service is both the doorman and the cashier. The backend hands over every
 * alert without waiting; each alert goes into the line of the farmer's own
 * number, and every number works through its line one message per gap, all
 * numbers in parallel. Logins never enter these lines — they keep the direct,
 * synchronous path in whatsappService, so they never wait behind alerts.
 *
 * The lines live in Redis (BullMQ), so a restart in the middle of the morning
 * batch carries on where it stopped. One line per number keeps each farmer's
 * messages in order, which matters for a digest split into several parts.
 *
 * Rules:
 *  - A farmer stays on their number. If it is dead, their alerts are skipped for
 *    WHATSAPP_DEAD_WAIT_HOURS (it may come back), then the farmers move to the
 *    working numbers in equal shares over WHATSAPP_DEAD_MOVE_DAYS. Moving them all
 *    at once is how one ban took down every number on 2026-12-01.
 *  - A number over its daily cap, or resting after failures, skips its alerts.
 *  - Numbers not on WhatsApp are skipped until midnight (recipientMarks).
 *  - An alert waiting longer than WHATSAPP_ALERT_MAX_AGE_MS is dropped.
 *  - Every outcome goes into the delivery log (deliveryLog.js, GET /api/alerts).
 */

const PREFIX = "otp";
const DAY_MS = 24 * 60 * 60 * 1000;

const queues = new Map();
const workers = new Map();

const enabled = () => Boolean(redis());
const queueName = (channelName) => `alerts-${channelName}`;
const deadKey = (channelName) => `otp:dead:${channelName}`;
const recentKey = (phone) => `otp:alert-recent:${phone}`;
/** A farmer with an alert this recently may still have parts waiting in their line. */
const RECENT_MS = 15 * 60 * 1000;

/**
 * Puts one alert in its farmer's line. Returns { queued: true, channel } or
 * { queued: false, reason } when it was skipped up front.
 */
async function enqueueAlert(phone, text) {
  // BullMQ waits for a connection instead of failing; the backend must get a 503 now.
  if (redis().status !== "ready") throw new Error(`Redis is not ready (${redis().status})`);
  if (await marks.isNotOnWhatsApp(phone)) {
    await record(phone, null, "SKIPPED_NOT_ON_WHATSAPP");
    return { queued: false, reason: "NOT_ON_WHATSAPP" };
  }

  const pick = await pickChannel(phone);
  if (!pick.channel) {
    await record(phone, pick.from || null, `SKIPPED_${pick.reason}`);
    return { queued: false, reason: pick.reason };
  }

  await queueFor(pick.channel.name).add("alert", { phone, text, queuedAt: Date.now() });
  await redis().set(recentKey(phone), "1", "PX", RECENT_MS);
  return { queued: true, channel: pick.channel.name };
}

/** The farmer's own number, or why their alert can't go out now. */
async function pickChannel(phone) {
  const key = channelPool.assignmentKey("alert", phone);
  const assigned = channelPool.byName(channelPool.assignments.get(key));

  if (assigned && channelPool.isUsable(assigned, "alert")) {
    await forgetDeath(assigned.name);
    // Never rebalance mid-digest: later parts would overtake earlier ones on another number.
    const busy = await redis().exists(recentKey(phone));
    const lighter = busy ? null : channelPool.lighterNumber(assigned, "alert", []);
    if (lighter) {
      channelPool.assignments.set(key, lighter.name);
      logger.info(
        { phone: maskPhone(phone), from: assigned.name, to: lighter.name },
        "[Alerts] Rebalanced a farmer to a lighter number",
      );
      return { channel: lighter };
    }
    channelPool.assignments.touch(key);
    return { channel: assigned };
  }

  if (assigned) {
    // Alive but not sending right now: the farmer waits for their own number.
    if (assigned.connected !== false) {
      const { dailyCap } = channelPool.paceFor(assigned);
      const reason = dailyCap && assigned.sentToday >= dailyCap ? "DAILY_CAP" : "SENDER_RESTING";
      return { reason, from: assigned.name };
    }
    if (!(await mayMoveFrom(assigned))) return { reason: "SENDER_DOWN", from: assigned.name };
  }

  const candidates = channelPool.eligible("alert");
  if (candidates.length === 0) return { reason: "NO_CHANNEL", from: assigned?.name };

  const next = channelPool.nextInTurn(candidates);
  next.lastAssignedSeq = ++channelPool.assignSeq;
  channelPool.assignments.set(key, next.name);
  if (assigned) {
    logger.warn(
      { phone: maskPhone(phone), from: assigned.name, to: next.name },
      `[Alerts] Moved a farmer off dead number '${assigned.name}'`,
    );
  }
  return { channel: next };
}

/**
 * Whether one more farmer may leave this dead number now. The death is recorded
 * the first time one of its farmers has an alert while it is down, with how many
 * farmers it carried then; that count is what the daily shares are taken from.
 */
async function mayMoveFrom(channel) {
  const client = redis();
  const key = deadKey(channel.name);
  const now = Date.now();
  let info = await client.hgetall(key);

  if (!info.since) {
    const farmers = channelPool.assignments.counts()[channel.name] || 0;
    // ponytail: dated from the first alert seen while down, not the disconnect itself;
    // close enough when alerts go out daily.
    await client.hsetnx(key, "since", String(now));
    await client.hsetnx(key, "farmers", String(farmers));
    info = await client.hgetall(key);
    logger.warn(
      { channel: channel.name, farmers: Number(info.farmers) },
      `[Alerts] '${channel.name}' is down — its farmers' alerts are skipped, then they move to other numbers`,
    );
  }

  const allowed = movesAllowed({ farmers: Number(info.farmers), since: Number(info.since), now });
  if (Number(info.moved || 0) >= allowed) return false;
  await client.hincrby(key, "moved", 1);
  return true;
}

/**
 * How many of a dead number's farmers may have moved by `now`: none while
 * waiting, then an equal share per day, and everyone left on the last day.
 * Pure, so the schedule can be tested without Redis.
 */
function movesAllowed({ farmers, since, now, waitMs = config.deadWaitMs, moveDays = config.deadMoveDays }) {
  const movingFor = now - since - waitMs;
  if (movingFor < 0) return 0;
  const day = Math.floor(movingFor / DAY_MS) + 1;
  if (day >= moveDays) return Infinity;
  return Math.ceil((farmers * day) / moveDays);
}

/** The number is working again: its next outage starts a fresh wait. */
async function forgetDeath(channelName) {
  await redis().del(deadKey(channelName));
}

// --- the cashiers ------------------------------------------------------------

function queueFor(channelName) {
  if (!queues.has(channelName)) {
    const queue = new Queue(queueName(channelName), { connection: redis(), prefix: PREFIX });
    queue.on("error", (error) => logger.error({ channel: channelName, error: error.message }, "[Alerts] Queue error"));
    queues.set(channelName, queue);
  }
  ensureWorker(channelName);
  return queues.get(channelName);
}

/** One worker per number, one message at a time, so the number keeps its gap. */
function ensureWorker(channelName) {
  if (workers.has(channelName)) return;
  const worker = new Worker(queueName(channelName), (job) => sendQueuedAlert(channelName, job), {
    connection: workerConnection(),
    prefix: PREFIX,
    concurrency: 1,
    // Waiting out the gap plus one send stays well under this; BullMQ renews it anyway.
    lockDuration: 60_000,
    removeOnComplete: { count: 0 },
    removeOnFail: { count: 1000 },
  });
  worker.on("error", (error) => logger.error({ channel: channelName, error: error.message }, "[Alerts] Worker error"));
  workers.set(channelName, worker);
}

async function sendQueuedAlert(channelName, job) {
  const { phone, text, queuedAt } = job.data;

  if (Date.now() - queuedAt > config.alertMaxAgeMs) {
    return record(phone, channelName, "DROPPED_TOO_OLD");
  }

  const channel = channelPool.byName(channelName);
  if (!channel || !channelPool.isUsable(channel, "alert")) {
    const capped = channel && channel.sentToday >= (channelPool.paceFor(channel).dailyCap || Infinity);
    return record(phone, channelName, capped ? "SKIPPED_DAILY_CAP" : "SKIPPED_SENDER_DOWN");
  }

  const batch = batchFor(channelName);
  const waitMs = Math.max(channelPool.readyAt(channel), batch.pauseUntil) - Date.now();
  if (waitMs > 0) await sleep(waitMs);
  channel.lastSentAt = Date.now();
  channel.busyUntil = Date.now() + config.requestTimeoutMs;

  // Leave the send itself at least 5s inside the request timeout.
  const typingMs = Math.min(between(config.alertTypingMinMs, config.alertTypingMaxMs), config.requestTimeoutMs - 5000);
  const result = await dispatch(channel, phone, text, undefined, Math.max(0, typingMs));
  countInBatch(channelName, batch);

  if (result.success) {
    channelPool.reportSuccess(channel);
    await marks.clearNotOnWhatsApp(phone);
    return record(phone, channelName, "SENT");
  }

  const notOnWhatsApp = result.error === "NOT_ON_WHATSAPP";
  channelPool.reportFailure(channel, { reason: result.error, recipientFault: notOnWhatsApp });
  if (notOnWhatsApp) {
    await marks.markNotOnWhatsApp(phone);
    return record(phone, channelName, "NOT_ON_WHATSAPP");
  }
  // Never retried on another number: the farmer would hear from a stranger, and a
  // timed-out alert may already have been delivered.
  return record(phone, channelName, `FAILED_${result.error}`);
}

// --- bursts and breaks -------------------------------------------------------

// ponytail: kept in memory, so a restart starts a fresh batch; harmless, it only
// means one batch may run a little longer than planned.
const batches = new Map();

function newBatch(pauseUntil = 0) {
  return { size: between(config.alertBatchMin, Math.max(config.alertBatchMin, config.alertBatchMax)), sent: 0, pauseUntil };
}

function batchFor(channelName) {
  if (!batches.has(channelName)) batches.set(channelName, newBatch());
  return batches.get(channelName);
}

/** One more message out on this number; a full batch starts a random break. */
function countInBatch(channelName, batch) {
  batch.sent += 1;
  if (batch.sent < batch.size || !config.alertPauseMaxMs) return;
  const pauseMs = between(config.alertPauseMinMs, Math.max(config.alertPauseMinMs, config.alertPauseMaxMs));
  batches.set(channelName, newBatch(Date.now() + pauseMs));
  logger.info({ channel: channelName, sent: batch.sent, pauseMs }, "[Alerts] Batch done, taking a break");
}

/** Random whole number in [min, max]. */
function between(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

// --- the notebook ------------------------------------------------------------

function record(phone, channelName, result) {
  return recordDelivery({ phone, channel: channelName, result, purpose: "alert" });
}

/** What GET /api/alerts shows: lines per number, today's totals, latest outcomes. */
async function alertSummary({ limit = 100, problems = false } = {}) {
  if (!enabled()) return { enabled: false, waiting: {}, today: {}, recent: [] };
  const waiting = {};
  for (const channel of channelPool.channels) {
    if (!channel.purposes.includes("alert")) continue;
    const counts = await queueFor(channel.name).getJobCounts("waiting", "active", "delayed");
    waiting[channel.name] = counts.waiting + counts.active + counts.delayed;
  }
  return { enabled: true, waiting, ...(await readDeliveries({ limit, problems })) };
}

// --- lifecycle ---------------------------------------------------------------

/** Starts a worker for every alert number, so lines left from before a restart drain. */
function startAlertWorkers() {
  if (!enabled()) return;
  // ponytail: a line left behind by a number removed while the service was down has
  // no worker; its alerts would be over the max age by now anyway.
  for (const channel of channelPool.channels) {
    if (channel.purposes.includes("alert")) queueFor(channel.name);
  }
  logger.info({ numbers: [...workers.keys()] }, "[Alerts] Alert lines started");
}

async function stopAlertWorkers() {
  await Promise.all([...workers.values()].map((worker) => worker.close()));
  await Promise.all([...queues.values()].map((queue) => queue.close()));
  workers.clear();
  queues.clear();
  batches.clear();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
  enabled,
  enqueueAlert,
  alertSummary,
  startAlertWorkers,
  stopAlertWorkers,
  movesAllowed,
  pickChannel,
};
