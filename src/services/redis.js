const IORedis = require("ioredis");
const config = require("../config");
const { logger } = require("../helpers/logger");

/**
 * Two Redis connections, or null for both when REDIS_URL is not set.
 *
 * redis(): everything a request waits on (queue adds, marks, counts, the log).
 * It fails fast when Redis is down — no offline queue — so /api/notify answers
 * 503 instead of hanging, and a login never waits on Redis at all.
 *
 * workerConnection(): the alert workers. maxRetriesPerRequest: null, as BullMQ
 * requires, so they wait out a Redis restart and carry on.
 */
let client;
let workerClient;

function connect(options) {
  const conn = new IORedis(config.redisUrl, options);
  conn.on("error", (error) => logger.error({ error: error.message }, "[Redis] Connection error"));
  return conn;
}

function redis() {
  if (client !== undefined) return client;
  client = config.redisUrl ? connect({ enableOfflineQueue: false, maxRetriesPerRequest: 1 }) : null;
  return client;
}

function workerConnection() {
  if (workerClient !== undefined) return workerClient;
  workerClient = config.redisUrl ? connect({ maxRetriesPerRequest: null }) : null;
  return workerClient;
}

/** Resolves once the request connection is up (or after timeoutMs), for boot-time reads. */
function redisReady(timeoutMs = 5000) {
  const conn = redis();
  if (!conn || conn.status === "ready") return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    conn.once("ready", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function closeRedis() {
  for (const conn of [client, workerClient]) {
    if (!conn) continue;
    // quit() on a connection that never came up waits forever; just drop it.
    if (conn.status === "ready") await conn.quit().catch(() => {});
    else conn.disconnect();
  }
  client = undefined;
  workerClient = undefined;
}

module.exports = { redis, workerConnection, redisReady, closeRedis };
