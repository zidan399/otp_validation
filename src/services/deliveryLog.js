const { redis } = require("./redis");
const { today } = require("../helpers/day");
const { logger, maskPhone } = require("../helpers/logger");

/**
 * What happened to every message — alerts and logins — for the admin senders page.
 *
 * Results:
 *   SENT
 *   NOT_ON_WHATSAPP           tried; WhatsApp says the number has no account
 *   SKIPPED_NOT_ON_WHATSAPP   not tried; already found not on WhatsApp today
 *   SKIPPED_SENDER_DOWN / SKIPPED_SENDER_RESTING / SKIPPED_DAILY_CAP / SKIPPED_NO_CHANNEL
 *   DROPPED_TOO_OLD           alert waited past WHATSAPP_ALERT_MAX_AGE_MS
 *   FAILED_<ERROR>            our number failed (TIMEOUT, GATEWAY_ERROR, CHANNEL_DISCONNECTED, ...)
 *
 * The full phone is stored: this list is only served to admins (GET /api/alerts),
 * and a masked number can't tell the admin which farmer to contact. Pino logs stay masked.
 * No Redis = nothing recorded.
 */

const LOG_KEY = "otp:alert-log";
const LOG_SIZE = 5000;
const TOTALS_TTL_S = 30 * 24 * 60 * 60;
const totalsKey = (day) => `otp:alert-results:${day}`;

/** Turns a whatsappService send result into a log result. */
function resultOf(sendResult) {
  if (sendResult.success) return "SENT";
  if (sendResult.error === "NOT_ON_WHATSAPP") return "NOT_ON_WHATSAPP";
  if (sendResult.error === "NO_CHANNEL_AVAILABLE") return "SKIPPED_NO_CHANNEL";
  return `FAILED_${sendResult.error || "GATEWAY_ERROR"}`;
}

async function recordDelivery({ phone, channel = null, result, purpose = "alert" }) {
  logger.info({ phone: maskPhone(phone), channel, purpose, result }, `[Delivery] ${purpose} ${result}`);
  const client = redis();
  if (!client) return result;
  const key = totalsKey(today());
  try {
    await client
      .multi()
      .lpush(LOG_KEY, JSON.stringify({ at: new Date().toISOString(), phone, channel, purpose, result }))
      .ltrim(LOG_KEY, 0, LOG_SIZE - 1)
      .hincrby(key, `${purpose}|${result}`, 1)
      .expire(key, TOTALS_TTL_S)
      .exec();
  } catch (error) {
    logger.warn({ error: error.message }, "[Delivery] Could not write the delivery log");
  }
  return result;
}

/**
 * Today's totals as { alert: { SENT: n, ... }, otp: { ... } } and the latest
 * entries, newest first. `problems` leaves out SENT.
 */
async function readDeliveries({ limit = 100, problems = false } = {}) {
  const client = redis();
  if (!client) return { today: {}, recent: [] };
  const [totals, lines] = await Promise.all([
    client.hgetall(totalsKey(today())),
    client.lrange(LOG_KEY, 0, LOG_SIZE - 1),
  ]);

  const byPurpose = {};
  for (const [field, count] of Object.entries(totals)) {
    const [purpose, result] = field.includes("|") ? field.split("|") : ["alert", field];
    (byPurpose[purpose] ||= {})[result] = Number(count);
  }

  const recent = [];
  for (const line of lines) {
    if (recent.length >= limit) break;
    const entry = JSON.parse(line);
    if (problems && entry.result === "SENT") continue;
    recent.push({ purpose: "alert", ...entry });
  }
  return { today: byPurpose, recent };
}

module.exports = { recordDelivery, readDeliveries, resultOf };
