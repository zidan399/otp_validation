const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** Login codes through Meta's Cloud API, with the Evolution fallback. */

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "otp-meta-"));
Object.assign(process.env, {
  WHATSAPP_ASSIGNMENTS_FILE: path.join(tempDir, "assignments.json"),
  WHATSAPP_REGISTRY_FILE: path.join(tempDir, "registry.json"),
  EVOLUTION_URL: "http://evo.test",
  API_KEY: "test-key",
  JWT_SECRET: "test-secret",
  LOG_LEVEL: "silent",
  WHATSAPP_CHANNELS: "ReNile_1",
  WHATSAPP_CHANNEL_MIN_GAP_MS: "0",
  WHATSAPP_CHANNEL_JITTER_MS: "0",
  WHATSAPP_OTP_MIN_GAP_MS: "0",
  WHATSAPP_OTP_JITTER_MS: "0",
  REDIS_URL: "",
  META_WA_ENABLED: "true",
  META_PHONE_NUMBER_ID: "111",
  META_ACCESS_TOKEN: "tok",
  META_OTP_TEMPLATE: "nojo_login_code",
  META_OTP_TEMPLATE_LANGS: "ar,en",
  META_OTP_DEFAULT_LANG: "ar",
});

const axios = require("axios");
const calls = [];
let metaReply = () => ({ data: { messages: [{ id: "wamid.1" }] } });
axios.post = async (url, body, opts) => {
  calls.push({ url, body, opts });
  if (url.startsWith("https://graph.facebook.com/")) return metaReply();
  return { data: { key: { id: "evo-1" } } };
};

const { sendOtpTemplate, classifyMetaError } = require("../src/services/metaService");
const { _sendCode } = require("../src/controllers/authController");

const metaError = (code) => Object.assign(new Error("meta"), { response: { status: 400, data: { error: { code } } } });

test("sends the code as the approved template, code in body and button", async () => {
  calls.length = 0;
  const result = await sendOtpTemplate("201000000000", "123456", "en");
  assert.equal(result.success, true);
  const { url, body, opts } = calls[0];
  assert.match(url, /^https:\/\/graph\.facebook\.com\/v[\d.]+\/111\/messages$/);
  assert.equal(opts.headers.Authorization, "Bearer tok");
  assert.equal(body.template.name, "nojo_login_code");
  assert.equal(body.template.language.code, "en");
  assert.deepEqual(body.template.components[0].parameters, [{ type: "text", text: "123456" }]);
  assert.equal(body.template.components[1].sub_type, "url");
  assert.deepEqual(body.template.components[1].parameters, [{ type: "text", text: "123456" }]);
});

test("a language without an approved translation uses the default", async () => {
  calls.length = 0;
  await sendOtpTemplate("201000000000", "1", "tr");
  assert.equal(calls[0].body.template.language.code, "ar");
});

test("'en' picks a region-named translation like en_US", async () => {
  const config = require("../src/config");
  const saved = config.meta.templateLangs;
  config.meta.templateLangs = ["ar", "en_US"];
  try {
    calls.length = 0;
    await sendOtpTemplate("201000000000", "1", "en");
    assert.equal(calls[0].body.template.language.code, "en_US");
  } finally {
    config.meta.templateLangs = saved;
  }
});

test("Meta error codes map to the service's error names", () => {
  assert.equal(classifyMetaError(metaError(131026)), "NOT_ON_WHATSAPP");
  assert.equal(classifyMetaError(metaError(190)), "META_AUTH");
  assert.equal(classifyMetaError(metaError(132001)), "META_TEMPLATE");
  assert.equal(classifyMetaError(metaError(130429)), "META_RATE_LIMIT");
  assert.equal(classifyMetaError(Object.assign(new Error("t"), { code: "ECONNABORTED" })), "TIMEOUT");
  assert.equal(classifyMetaError(metaError(1)), "GATEWAY_ERROR");
});

test("Meta success: Evolution is not touched", async () => {
  calls.length = 0;
  metaReply = () => ({ data: { messages: [{ id: "wamid.2" }] } });
  const result = await _sendCode("201000000001", "222222", "ar", "*222222* text", { purpose: "otp" });
  assert.equal(result.success, true);
  assert.equal(result.channel, "meta");
  assert.equal(calls.length, 1);
});

test("Meta failure: the code goes out from Evolution as plain text", async () => {
  calls.length = 0;
  metaReply = () => {
    throw metaError(190);
  };
  const result = await _sendCode("201000000002", "333333", "ar", "*333333* text", { purpose: "otp" });
  assert.equal(result.success, true);
  assert.equal(result.channel, "ReNile_1");
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /^http:\/\/evo\.test\/message\/sendText\/ReNile_1$/);
  assert.equal(calls[1].body.text, "*333333* text");
});

test.after(() => {
  require("../src/services/whatsappService").stopChannelMonitor();
});
