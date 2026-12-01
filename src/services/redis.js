const IORedis = require("ioredis");
const config = require("../config");
const { logger } = require("../helpers/logger");

/**
 * The one shared Redis connection, or null when REDIS_URL is not set.
 *
 * maxRetriesPerRequest: null is what BullMQ workers require; it also means a
 * command waits out a short Redis restart instead of failing.
 */
let client;

function redis() {
  if (client !== undefined) return client;
  if (!config.redisUrl) {
    client = null;
    return client;
  }
  client = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
  client.on("error", (error) => logger.error({ error: error.message }, "[Redis] Connection error"));
  return client;
}

async function closeRedis() {
  if (client) await client.quit().catch(() => {});
  client = undefined;
}

module.exports = { redis, closeRedis };
