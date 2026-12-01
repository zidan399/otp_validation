const { redis } = require("./redis");
const { msUntilMidnight } = require("../helpers/day");
const { logger } = require("../helpers/logger");

/**
 * Farmers whose number is not on WhatsApp.
 *
 * Sending to numbers that don't exist is a spam signal, and the backend kept
 * retrying the same ones every batch. A failed number is marked until local
 * midnight: alerts to it are skipped for the rest of the day, the first message
 * the next day tries once again, and any successful message (e.g. a login code
 * after the farmer installs WhatsApp) clears the mark at once.
 *
 * Every call is best-effort: without Redis, or with Redis down, nothing is marked
 * and messages are simply tried.
 */
const key = (phone) => `otp:not-on-whatsapp:${phone}`;

async function isNotOnWhatsApp(phone) {
  const client = redis();
  if (!client) return false;
  try {
    return (await client.exists(key(phone))) === 1;
  } catch {
    return false;
  }
}

async function markNotOnWhatsApp(phone) {
  const client = redis();
  if (!client) return;
  try {
    await client.set(key(phone), String(Date.now()), "PX", msUntilMidnight());
  } catch (error) {
    logger.warn({ error: error.message }, "[Marks] Could not mark a number as not on WhatsApp");
  }
}

async function clearNotOnWhatsApp(phone) {
  const client = redis();
  if (!client) return;
  try {
    await client.del(key(phone));
  } catch {
    // Harmless: the mark expires at midnight anyway.
  }
}

module.exports = { isNotOnWhatsApp, markNotOnWhatsApp, clearNotOnWhatsApp };
