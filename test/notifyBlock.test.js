const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** The block notice with no Evolution number left must be a skip (4xx), never a 5xx. */

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "otp-block-"));
Object.assign(process.env, {
  WHATSAPP_ASSIGNMENTS_FILE: path.join(tempDir, "assignments.json"),
  WHATSAPP_REGISTRY_FILE: path.join(tempDir, "registry.json"),
  EVOLUTION_URL: "http://evo.test",
  API_KEY: "test-key",
  JWT_SECRET: "test-secret",
  LOG_LEVEL: "silent",
  WHATSAPP_CHANNELS: "ReNile_1",
  REDIS_URL: "",
});

const jwt = require("jsonwebtoken");
const { channelPool } = require("../src/services/channelPool");
const { notifyBlock } = require("../src/controllers/authController");

const reply = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};

test("no sender left: the block notice answers 409, so the backend breaker never trips", async () => {
  const acquire = channelPool.acquire;
  channelPool.acquire = async () => null;
  try {
    const token = jwt.sign({ phone: "201000000000" }, "test-secret");
    const res = reply();
    await notifyBlock({ body: { token, durationMinutes: 15 } }, res);
    assert.equal(res.statusCode, 409);
  } finally {
    channelPool.acquire = acquire;
  }
});
