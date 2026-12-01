const config = require("../config");

/**
 * Calendar day in the configured zone (default Cairo), so daily caps and
 * "not on WhatsApp" marks reset at local midnight rather than 02:00 UTC.
 */
function today(now = new Date()) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: config.timezone }).format(now);
}

/** Milliseconds until the next local midnight (at least one second). */
function msUntilMidnight(now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: config.timezone,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((part) => [part.type, Number(part.value)]),
  );
  const elapsed = ((parts.hour * 60 + parts.minute) * 60 + parts.second) * 1000 + now.getMilliseconds();
  return Math.max(1000, 24 * 60 * 60 * 1000 - elapsed);
}

module.exports = { today, msUntilMidnight };
