const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");

/**
 * Runs against a throwaway redis-server, because the queue is BullMQ and mocking
 * it would hide exactly the behaviour under test. Skipped when redis-server is
 * not installed. Evolution is stubbed at axios.post.
 */
const REDIS_BIN = ["/usr/local/bin/redis-server", "/opt/homebrew/bin/redis-server", "/usr/bin/redis-server"].find(
  (p) => fs.existsSync(p),
);

let redisProc;
let redisUrl;
let tempDir;

async function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer().listen(0, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

test.before(async () => {
  if (!REDIS_BIN) return;
  const port = await freePort();
  redisProc = spawn(REDIS_BIN, ["--port", String(port), "--save", "", "--appendonly", "no"], { stdio: "ignore" });
  redisUrl = `redis://127.0.0.1:${port}`;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "otp-alerts-"));
  for (let i = 0; i < 50; i++) {
    const up = await new Promise((resolve) => {
      const s = net.connect(port, "127.0.0.1", () => (s.end(), resolve(true))).on("error", () => resolve(false));
    });
    if (up) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("redis-server did not start");
});

test.after(() => redisProc?.kill());

/** Fresh modules + env per test (config is read once at require time). */
async function load(env = {}) {
  for (const key of Object.keys(require.cache)) {
    if (key.includes("renile_evolution_otp/src")) delete require.cache[key];
  }
  Object.assign(process.env, {
    WHATSAPP_ASSIGNMENTS_FILE: path.join(tempDir, `a-${Math.random()}.json`),
    WHATSAPP_REGISTRY_FILE: path.join(tempDir, `r-${Math.random()}.json`),
    EVOLUTION_URL: "http://evolution.test",
    API_KEY: "k",
    JWT_SECRET: "s",
    LOG_LEVEL: "silent",
    WHATSAPP_CHANNELS: "A,B",
    WHATSAPP_OTP_CHANNELS: "",
    WHATSAPP_ALERT_CHANNELS: "",
    WHATSAPP_CHANNEL_PROBE_MS: "0",
    WHATSAPP_CHANNEL_MIN_GAP_MS: "50",
    WHATSAPP_CHANNEL_JITTER_MS: "0",
    WHATSAPP_CHANNEL_DAILY_CAP: "0",
    WHATSAPP_STICKY_SENDER: "true",
    WHATSAPP_ALERT_MAX_AGE_MS: "7200000",
    WHATSAPP_DEAD_WAIT_HOURS: "24",
    WHATSAPP_DEAD_MOVE_DAYS: "2",
    WHATSAPP_ALERT_PAUSE_MAX_MS: "0",
    WHATSAPP_ALERT_TYPING_MIN_MS: "0",
    WHATSAPP_ALERT_TYPING_MAX_MS: "0",
    REDIS_URL: redisUrl,
    ...env,
  });
  const { redis, redisReady } = require("../src/services/redis");
  await redisReady();
  await redis().flushall();
  const axios = require("axios");
  const sent = [];
  axios.post = async (url, payload) => {
    const channel = url.split("/").pop();
    sent.push({ channel, phone: payload.number, text: payload.text, delay: payload.delay, at: Date.now() });
    if (payload.number.startsWith("999")) {
      const err = new Error("bad");
      err.response = { status: 400, data: { response: { message: [{ exists: false }] } } };
      throw err;
    }
    return { data: { key: { id: "x" } } };
  };
  const q = require("../src/services/alertQueue");
  const { channelPool } = require("../src/services/channelPool");
  const marks = require("../src/services/recipientMarks");
  const close = async () => {
    await q.stopAlertWorkers();
    await require("../src/services/redis").closeRedis();
  };
  return { q, pool: channelPool, marks, sent, redis: redis(), close };
}

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out waiting");
}

const skip = !REDIS_BIN && "redis-server not installed";

test("a farmer's alerts go out in order, on one number, with the gap", { skip }, async () => {
  const { q, sent, close } = await load();
  for (const part of ["1", "2", "3"]) assert.equal((await q.enqueueAlert("201000000001", part)).queued, true);
  await until(() => sent.length === 3);
  assert.deepEqual(sent.map((s) => s.text), ["1", "2", "3"]);
  assert.equal(new Set(sent.map((s) => s.channel)).size, 1);
  assert.ok(sent[1].at - sent[0].at >= 45 && sent[2].at - sent[1].at >= 45);
  await close();
});

test("not on WhatsApp: marked, next alert skipped up front, a success clears it", { skip }, async () => {
  const { q, marks, sent, close } = await load();
  await q.enqueueAlert("999000000001", "x");
  await until(() => marks.isNotOnWhatsApp("999000000001"));
  assert.deepEqual(await q.enqueueAlert("999000000001", "y"), { queued: false, reason: "NOT_ON_WHATSAPP" });
  assert.equal(sent.length, 1);
  await marks.clearNotOnWhatsApp("999000000001");
  assert.equal(await marks.isNotOnWhatsApp("999000000001"), false);
  await close();
});

test("an alert older than the max age is dropped", { skip }, async () => {
  const { q, sent, redis, close } = await load({ WHATSAPP_ALERT_MAX_AGE_MS: "1" });
  await q.enqueueAlert("201000000002", "late");
  await until(async () => (await redis.hget(`otp:alert-results:${require("../src/helpers/day").today()}`, "alert|DROPPED_TOO_OLD")) === "1");
  assert.equal(sent.length, 0);
  await close();
});

test("a dead number's farmers are skipped, not moved, during the wait", { skip }, async () => {
  const { q, pool, sent, close } = await load();
  const first = await q.enqueueAlert("201000000003", "hi");
  await until(() => sent.length === 1);
  pool.byName(first.channel).connected = false;
  assert.deepEqual(await q.enqueueAlert("201000000003", "again"), { queued: false, reason: "SENDER_DOWN" });
  assert.equal(pool.assignments.get(pool.assignmentKey("alert", "201000000003")), first.channel);
  // Back up: the farmer is still theirs and the death is forgotten.
  pool.byName(first.channel).connected = true;
  assert.equal((await q.enqueueAlert("201000000003", "back")).channel, first.channel);
  await close();
});

test("after the wait, a dead number's farmers move once the day's share allows", { skip }, async () => {
  const { q, pool, redis, close } = await load({ WHATSAPP_DEAD_WAIT_HOURS: "0", WHATSAPP_DEAD_MOVE_DAYS: "1" });
  const first = await q.enqueueAlert("201000000004", "hi");
  pool.byName(first.channel).connected = false;
  const moved = await q.enqueueAlert("201000000004", "moved");
  assert.equal(moved.queued, true);
  assert.notEqual(moved.channel, first.channel);
  assert.equal(await redis.hget(`otp:dead:${first.channel}`, "moved"), "1");
  await close();
});

test("move schedule: nothing while waiting, half on day one, all on day two", () => {
  const { movesAllowed } = require("../src/services/alertQueue");
  const H = 3600_000;
  const opts = { farmers: 7, since: 0, waitMs: 24 * H, moveDays: 2 };
  assert.equal(movesAllowed({ ...opts, now: 23 * H }), 0);
  assert.equal(movesAllowed({ ...opts, now: 25 * H }), 4);
  assert.equal(movesAllowed({ ...opts, now: 49 * H }), Infinity);
  assert.equal(movesAllowed({ ...opts, moveDays: 1, now: 25 * H }), Infinity);
});

test("alerts left in a line before a restart are sent after it", { skip }, async () => {
  const env = await load();
  await env.close();
  // An alert waiting in A's line with nothing running, as after a crash.
  const { Queue } = require("bullmq");
  const IORedis = require("ioredis");
  const conn = new IORedis(redisUrl, { maxRetriesPerRequest: null });
  const leftover = new Queue("alerts-A", { connection: conn, prefix: "otp" });
  await leftover.add("alert", { phone: "201000000005", text: "left", queuedAt: Date.now() });
  await leftover.close();
  await conn.quit();

  for (const key of Object.keys(require.cache)) {
    if (key.includes("renile_evolution_otp/src")) delete require.cache[key];
  }
  const axios = require("axios");
  const sent = [];
  axios.post = async (_url, payload) => (sent.push(payload.text), { data: {} });
  const q = require("../src/services/alertQueue");
  q.startAlertWorkers();
  await until(() => sent.includes("left"));
  await q.stopAlertWorkers();
  await require("../src/services/redis").closeRedis();
});

test("the daily count survives a restart", { skip }, async () => {
  const env = await load();
  await env.q.enqueueAlert("201000000006", "a");
  await until(() => env.sent.length === 1);
  const name = env.sent[0].channel;
  await env.close();
  for (const key of Object.keys(require.cache)) {
    if (key.includes("renile_evolution_otp/src")) delete require.cache[key];
  }
  const { channelPool } = require("../src/services/channelPool");
  await channelPool.restoreSentToday();
  assert.equal(channelPool.byName(name).sentToday, 1);
  await require("../src/services/redis").closeRedis();
});

test("logins and alerts land in one delivery log, with the full phone", { skip }, async () => {
  const { q, close } = await load();
  const { sendWhatsAppMessage } = require("../src/services/whatsappService");
  await sendWhatsAppMessage("999000000009", "code", { purpose: "otp" });
  await sendWhatsAppMessage("201000000009", "code", { purpose: "otp" });
  await until(async () => (await q.alertSummary()).recent.length === 2);

  const all = await q.alertSummary();
  assert.equal(all.today.otp.NOT_ON_WHATSAPP, 1);
  assert.equal(all.today.otp.SENT, 1);
  const problems = await q.alertSummary({ problems: true });
  assert.deepEqual(
    problems.recent.map((e) => [e.phone, e.purpose, e.result]),
    [["999000000009", "otp", "NOT_ON_WHATSAPP"]],
  );
  await close();
});

test("Redis down: queuing an alert fails fast instead of hanging", { skip }, async () => {
  for (const key of Object.keys(require.cache)) {
    if (key.includes("renile_evolution_otp/src")) delete require.cache[key];
  }
  process.env.REDIS_URL = `redis://127.0.0.1:${await freePort()}`;
  const q = require("../src/services/alertQueue");
  const started = Date.now();
  await assert.rejects(q.enqueueAlert("201000000010", "x"));
  assert.ok(Date.now() - started < 2000);
  await q.stopAlertWorkers();
  await require("../src/services/redis").closeRedis();
});

test("after a batch the number takes a break, and each alert shows typing first", { skip }, async () => {
  const { q, sent, close } = await load({
    WHATSAPP_ALERT_BATCH_MIN: "2",
    WHATSAPP_ALERT_BATCH_MAX: "2",
    WHATSAPP_ALERT_PAUSE_MIN_MS: "400",
    WHATSAPP_ALERT_PAUSE_MAX_MS: "400",
    WHATSAPP_ALERT_TYPING_MIN_MS: "30",
    WHATSAPP_ALERT_TYPING_MAX_MS: "60",
  });
  for (const part of ["1", "2", "3", "4"]) await q.enqueueAlert("201000000011", part);
  await until(() => sent.length === 4);
  const gaps = sent.slice(1).map((s, i) => s.at - sent[i].at);
  assert.ok(gaps[0] < 400, `no break inside a batch (${gaps[0]}ms)`);
  assert.ok(gaps[1] >= 400, `break after the batch (${gaps[1]}ms)`);
  assert.ok(gaps[2] < 400, `next batch runs at the normal gap (${gaps[2]}ms)`);
  assert.ok(sent.every((s) => s.delay >= 30 && s.delay <= 60));
  await close();
});
