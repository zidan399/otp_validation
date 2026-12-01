const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let tempDir;

/**
 * The pool is loaded fresh per test with its own env, because config.js reads
 * process.env once at require time. Each test gets its own assignments file so
 * they can't inherit each other's farmer-to-number map.
 */
function loadPool(env) {
  for (const key of Object.keys(require.cache)) {
    if (key.includes("renile_evolution_otp/src")) delete require.cache[key];
  }
  tempDir = tempDir || fs.mkdtempSync(path.join(os.tmpdir(), "otp-pool-"));
  Object.assign(process.env, {
    WHATSAPP_ASSIGNMENTS_FILE: path.join(
      tempDir,
      `assignments-${Math.floor(Math.random() * 1e9)}.json`,
    ),
    // Isolated per test too: a real data/channels.json on the developer's machine
    // would otherwise add its channels to every test's pool.
    WHATSAPP_REGISTRY_FILE: path.join(tempDir, `registry-${Math.floor(Math.random() * 1e9)}.json`),
    EVOLUTION_URL: "http://127.0.0.1:8080",
    API_KEY: "test-key",
    JWT_SECRET: "test-secret",
    LOG_LEVEL: "silent",
    WHATSAPP_CHANNEL_JITTER_MS: "0",
    WHATSAPP_CHANNEL_PROBE_MS: "0",
    WHATSAPP_CHANNELS: "",
    WHATSAPP_OTP_CHANNELS: "",
    WHATSAPP_ALERT_CHANNELS: "",
    WHATSAPP_CHANNEL_DAILY_CAP: "0",
    ...env,
  });
  return require("../src/services/channelPool").channelPool;
}

test("falls back to INSTANCE_NAME when no channel list is given", () => {
  const pool = loadPool({ WHATSAPP_CHANNELS: "", INSTANCE_NAME: "legacy" });
  assert.equal(pool.channels.length, 1);
  assert.equal(pool.channels[0].name, "legacy");
});

test("reservation lists alone still define the channel list", () => {
  // Listing numbers only in the reservation lists is an easy mistake; silently
  // dropping to one INSTANCE_NAME channel would restore the ban condition.
  const pool = loadPool({
    WHATSAPP_CHANNELS: "",
    INSTANCE_NAME: "legacy",
    WHATSAPP_OTP_CHANNELS: "a,b",
    WHATSAPP_ALERT_CHANNELS: "c,d,e",
  });

  assert.deepEqual(
    pool.channels.map((c) => c.name),
    ["a", "b", "c", "d", "e"],
  );
  assert.deepEqual(pool.byName("a").purposes, ["otp"]);
  assert.deepEqual(pool.byName("c").purposes, ["alert"]);
});

test("spreads a burst across every channel instead of reusing one", async () => {
  const pool = loadPool({ WHATSAPP_CHANNELS: "a,b,c", WHATSAPP_CHANNEL_MIN_GAP_MS: "60000" });

  const used = [];
  for (let i = 0; i < 3; i += 1) {
    const channel = await pool.acquire({ purpose: "alert", phone: `2010000000${i}` });
    assert.ok(channel, "expected a channel");
    used.push(channel.name);
  }

  assert.deepEqual(used.sort(), ["a", "b", "c"], "each channel used exactly once");
});

test("5 recipients over 3 channels distribute 2/2/1", async () => {
  const pool = loadPool({ WHATSAPP_CHANNELS: "a,b,c", WHATSAPP_CHANNEL_MIN_GAP_MS: "0" });

  await Promise.all(
    ["201000001", "201000002", "201000003", "201000004", "201000005"].map((phone) =>
      pool.acquire({ purpose: "alert", phone }),
    ),
  );

  const load = Object.values(pool.assignments.counts()).sort();
  assert.deepEqual(load, [1, 2, 2], "new recipients go to the least-loaded number");
});

test("login codes are not pinned: a busy farmer's code goes out on an idle number", async () => {
  // Pinning made farmers on one number queue 5-7s apart while the other senders
  // sat idle. A code is read once, so any ReNile number may send it.
  const pool = loadPool({ WHATSAPP_CHANNELS: "a,b,c", WHATSAPP_ACQUIRE_TIMEOUT_MS: "500" });
  for (const channel of pool.channels) channel.connected = true;

  const used = [];
  for (let i = 0; i < 3; i += 1) {
    const channel = await pool.acquire({ purpose: "otp", phone: "201234567890" });
    assert.ok(channel, `code ${i + 1} should go out at once on a rested number`);
    used.push(channel.name);
  }
  assert.deepEqual(used.sort(), ["a", "b", "c"]);
  assert.equal(pool.assignments.size(), 0, "no login code creates an assignment");
});

test("new farmers take the numbers in turn, without repaying a number's past load", async () => {
  // A number that was down comes back carrying fewer farmers. It gets its equal
  // share of the next ones, not all of them until it has caught up.
  const pool = loadPool({ WHATSAPP_CHANNELS: "a,b,c", WHATSAPP_CHANNEL_MIN_GAP_MS: "0" });
  for (const channel of pool.channels) channel.connected = true;
  for (let i = 0; i < 15; i += 1) pool.assignments.set(`alert:20100000${i}`, "a");
  for (let i = 0; i < 15; i += 1) pool.assignments.set(`alert:20200000${i}`, "b");
  for (let i = 0; i < 2; i += 1) pool.assignments.set(`alert:20300000${i}`, "c");

  const taken = { a: 0, b: 0, c: 0 };
  for (let i = 0; i < 9; i += 1) taken[pool.assignedChannel("alert", `20900000${i}`, []).name] += 1;
  assert.deepEqual(taken, { a: 3, b: 3, c: 3 });
});

test("an overloaded number sheds only its excess farmers, who then stay put", async () => {
  // 50 / 40 / 10 is the 500 / 400 / 100 case scaled down: one number was down
  // for a while and the others kept its farmers.
  const pool = loadPool({ WHATSAPP_CHANNELS: "a,b,c", WHATSAPP_CHANNEL_MIN_GAP_MS: "0" });
  for (const channel of pool.channels) channel.connected = true;
  const farmers = [];
  for (const [name, n] of [["a", 50], ["b", 40], ["c", 10]]) {
    for (let i = 0; i < n; i += 1) {
      const phone = `20${name.charCodeAt(0)}${String(i).padStart(6, "0")}`;
      pool.assignments.set(phone, name);
      farmers.push(phone);
    }
  }

  // One alert to every farmer.
  const before = new Map(farmers.map((phone) => [phone, pool.assignments.get(phone)]));
  for (const phone of farmers) pool.assignedChannel("alert", phone, []);

  const counts = pool.assignments.counts();
  const loads = ["a", "b", "c"].map((name) => counts[name]);
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 1, `numbers end even: ${loads}`);
  const moved = farmers.filter((phone) => pool.assignments.get(phone) !== before.get(phone)).length;
  assert.ok(moved <= 24, `only the excess moves, not everyone: ${moved} moved`);

  // A second day of alerts moves nobody.
  const settled = new Map(farmers.map((phone) => [phone, pool.assignments.get(phone)]));
  for (const phone of farmers) pool.assignedChannel("alert", phone, []);
  assert.ok(farmers.every((phone) => pool.assignments.get(phone) === settled.get(phone)));
});

test("a number still sending is passed over for login codes while another is idle", async () => {
  // One slow or stuck number must not hold codes the others could send now.
  const pool = loadPool({ WHATSAPP_CHANNELS: "a,b,c", WHATSAPP_CHANNEL_MIN_GAP_MS: "0" });
  for (const channel of pool.channels) channel.connected = true;

  const stuck = await pool.acquire({ purpose: "otp", phone: "201000000001" }); // never reports back
  for (let i = 2; i <= 7; i += 1) {
    const channel = await pool.acquire({ purpose: "otp", phone: `20100000000${i}` });
    assert.notEqual(channel.name, stuck.name, "codes go to the idle numbers");
    pool.reportSuccess(channel);
  }

  pool.reportSuccess(stuck);
  const used = new Set();
  for (let i = 0; i < 3; i += 1) {
    const channel = await pool.acquire({ purpose: "otp", phone: `2019000000${i}` });
    used.add(channel.name);
  }
  assert.ok(used.has(stuck.name), "once it reports back it is used again");
});

test("a recipient is never served by a second number while theirs works", async () => {
  const pool = loadPool({ WHATSAPP_CHANNELS: "a,b,c,d", WHATSAPP_CHANNEL_MIN_GAP_MS: "0" });
  const phone = "201234567890";

  const used = new Set();
  for (let i = 0; i < 10; i += 1) {
    const channel = await pool.acquire({ purpose: "alert", phone });
    pool.reportSuccess(channel);
    used.add(channel.name);
  }

  assert.equal(used.size, 1, "ten messages, one sender number");
});

test("a busy assigned channel makes the message wait rather than switching sender", async () => {
  const pool = loadPool({
    WHATSAPP_CHANNELS: "a,b,c",
    WHATSAPP_CHANNEL_MIN_GAP_MS: "300",
    WHATSAPP_ACQUIRE_TIMEOUT_MS: "5000",
  });
  const phone = "201999888777";

  const first = await pool.acquire({ purpose: "alert", phone });
  pool.reportSuccess(first);

  const startedAt = Date.now();
  const second = await pool.acquire({ purpose: "alert", phone });

  assert.equal(second.name, first.name, "same sender, even though others were free");
  assert.ok(Date.now() - startedAt >= 250, "it waited out the gap instead of switching");
});

test("a farmer's alerts are not moved when their number goes down", async () => {
  const pool = loadPool({ WHATSAPP_CHANNELS: "a,b", WHATSAPP_CHANNEL_MIN_GAP_MS: "0", WHATSAPP_ACQUIRE_TIMEOUT_MS: "100" });
  const phone = "201777666555";

  const first = await pool.acquire({ purpose: "alert", phone });
  pool.reportSuccess(first);

  // Their number drops off WhatsApp.
  pool.byName(first.name).connected = false;
  pool.probeAll = async () => {};

  // Skipped rather than sent from a number the farmer never heard from — that
  // is how one ban spread to every number.
  assert.equal(await pool.acquire({ purpose: "alert", phone }), null);
  assert.equal(await pool.acquire({ purpose: "alert", phone, exclude: [first.name] }), null);
  assert.equal(pool.assignments.get(phone), first.name, "still their number");

  // Logins are not affected.
  const otp = await pool.acquire({ purpose: "otp", phone });
  assert.ok(otp && otp.name !== first.name, "a login must not fail just because one number died");

  // Once it reconnects, alerts resume from the same number.
  pool.byName(first.name).connected = true;
  assert.equal((await pool.acquire({ purpose: "alert", phone })).name, first.name);
});

test("assignments survive a restart", async () => {
  const file = path.join(tempDir || os.tmpdir(), `persist-${Date.now()}.json`);
  const phone = "201444333222";

  const first = loadPool({
    WHATSAPP_CHANNELS: "a,b,c,d",
    WHATSAPP_CHANNEL_MIN_GAP_MS: "0",
    WHATSAPP_ASSIGNMENTS_FILE: file,
  });
  const before = await first.acquire({ purpose: "alert", phone });
  first.assignments.flush();

  const restarted = loadPool({
    WHATSAPP_CHANNELS: "a,b,c,d",
    WHATSAPP_CHANNEL_MIN_GAP_MS: "0",
    WHATSAPP_ASSIGNMENTS_FILE: file,
  });
  const after = await restarted.acquire({ purpose: "alert", phone });

  assert.equal(after.name, before.name, "same sender number after a restart");
});

test("stickiness can be turned off", async () => {
  const pool = loadPool({
    WHATSAPP_CHANNELS: "a,b,c",
    WHATSAPP_CHANNEL_MIN_GAP_MS: "0",
    WHATSAPP_STICKY_SENDER: "false",
  });
  const phone = "201222111000";

  const used = new Set();
  for (let i = 0; i < 3; i += 1) {
    const channel = await pool.acquire({ purpose: "alert", phone });
    pool.reportSuccess(channel);
    used.add(channel.name);
  }

  assert.ok(used.size > 1, "without stickiness the sender rotates per message");
});

test("a channel is not reused until its own gap has elapsed", async () => {
  const pool = loadPool({ WHATSAPP_CHANNELS: "a", WHATSAPP_CHANNEL_MIN_GAP_MS: "60000", WHATSAPP_ACQUIRE_TIMEOUT_MS: "200" });

  assert.ok(await pool.acquire({ purpose: "alert" }));
  assert.equal(await pool.acquire({ purpose: "alert" }), null, "second send must wait past the timeout");
});

test("reserved channels only carry their own purpose", async () => {
  const pool = loadPool({
    WHATSAPP_CHANNELS: "login_only,alerts_only",
    WHATSAPP_OTP_CHANNELS: "login_only",
    WHATSAPP_ALERT_CHANNELS: "alerts_only",
    WHATSAPP_CHANNEL_MIN_GAP_MS: "0",
  });

  const otp = await pool.acquire({ purpose: "otp" });
  const alert = await pool.acquire({ purpose: "alert" });

  assert.equal(otp.name, "login_only");
  assert.equal(alert.name, "alerts_only");
});

test("alert saturation cannot starve logins when a channel is reserved", async () => {
  const pool = loadPool({
    WHATSAPP_CHANNELS: "login_only,shared",
    WHATSAPP_OTP_CHANNELS: "login_only",
    WHATSAPP_ALERT_CHANNELS: "shared",
    WHATSAPP_CHANNEL_MIN_GAP_MS: "60000",
    WHATSAPP_ACQUIRE_TIMEOUT_MS: "100",
  });

  const alert = await pool.acquire({ purpose: "alert" });
  assert.equal(alert.name, "shared");
  // The alert channel is now busy for a minute; the login channel is untouched.
  assert.equal(await pool.acquire({ purpose: "alert" }), null);

  const otp = await pool.acquire({ purpose: "otp" });
  assert.equal(otp?.name, "login_only", "login still goes out during an alert flood");
});

test("a channel rests after consecutive failures and stops receiving traffic", async () => {
  const pool = loadPool({
    WHATSAPP_CHANNELS: "a,b",
    WHATSAPP_CHANNEL_MIN_GAP_MS: "0",
    WHATSAPP_CHANNEL_FAIL_THRESHOLD: "2",
    WHATSAPP_CHANNEL_COOLDOWN_MS: "60000",
  });

  const bad = pool.byName("a");
  pool.reportFailure(bad, { reason: "GATEWAY_ERROR" });
  pool.reportFailure(bad, { reason: "GATEWAY_ERROR" });

  assert.ok(bad.cooldownUntil > Date.now(), "channel a is resting");
  assert.deepEqual(
    pool.eligible("alert").map((c) => c.name),
    ["b"],
  );
});

test("a channel name that doesn't exist in Evolution leaves rotation at once", async () => {
  const pool = loadPool({ WHATSAPP_CHANNELS: "real,typo", WHATSAPP_CHANNEL_MIN_GAP_MS: "0", WHATSAPP_CHANNEL_FAIL_THRESHOLD: "3" });

  // A typo is not a transient fault, so it must not take three messages to
  // notice — one 404 is conclusive.
  pool.reportFailure(pool.byName("typo"), { reason: "INSTANCE_NOT_FOUND" });

  assert.equal(pool.byName("typo").connected, false);
  assert.deepEqual(
    pool.eligible("alert").map((c) => c.name),
    ["real"],
  );

  const chosen = await pool.acquire({ purpose: "otp", phone: "201000000009" });
  assert.equal(chosen.name, "real", "no recipient is ever assigned to a missing instance");
});

test("recipient-side failures do not penalise the sending channel", () => {
  const pool = loadPool({ WHATSAPP_CHANNELS: "a", WHATSAPP_CHANNEL_FAIL_THRESHOLD: "1" });
  const channel = pool.byName("a");

  pool.reportFailure(channel, { reason: "NOT_ON_WHATSAPP", recipientFault: true });

  assert.equal(channel.cooldownUntil, 0, "a wrong recipient number must not rest our sender");
  assert.equal(channel.failStreak, 0);
});

test("a success clears an in-progress failure streak", () => {
  const pool = loadPool({ WHATSAPP_CHANNELS: "a", WHATSAPP_CHANNEL_FAIL_THRESHOLD: "3" });
  const channel = pool.byName("a");

  pool.reportFailure(channel, {});
  pool.reportFailure(channel, {});
  pool.reportSuccess(channel);

  assert.equal(channel.failStreak, 0);
  assert.equal(channel.cooldownUntil, 0);
});

test("a channel at its daily cap drops out of rotation", async () => {
  const pool = loadPool({
    WHATSAPP_CHANNELS: "a,b",
    WHATSAPP_CHANNEL_MIN_GAP_MS: "0",
    WHATSAPP_CHANNEL_DAILY_CAP: "1",
  });

  pool.reportSuccess(pool.byName("a"));

  assert.deepEqual(
    pool.eligible("alert").map((c) => c.name),
    ["b"],
  );
});

test("disconnected channels are skipped and return once reconnected", async () => {
  const pool = loadPool({ WHATSAPP_CHANNELS: "a,b", WHATSAPP_CHANNEL_MIN_GAP_MS: "0" });

  pool.byName("a").connected = false;
  assert.deepEqual(
    pool.eligible("alert").map((c) => c.name),
    ["b"],
  );

  pool.byName("a").connected = true;
  assert.equal(pool.eligible("alert").length, 2);
});

test("retries land on a different channel than the one that just failed", async () => {
  const pool = loadPool({ WHATSAPP_CHANNELS: "a,b,c", WHATSAPP_CHANNEL_MIN_GAP_MS: "0" });

  const first = await pool.acquire({ purpose: "otp", phone: "201111111111" });
  const retry = await pool.acquire({ purpose: "otp", phone: "201111111111", exclude: [first.name] });

  assert.notEqual(retry.name, first.name);
});

test("returns null rather than sending when every channel is down", async () => {
  const pool = loadPool({ WHATSAPP_CHANNELS: "a,b", WHATSAPP_ACQUIRE_TIMEOUT_MS: "100" });

  pool.channels.forEach((channel) => {
    channel.connected = false;
  });
  // probeAll would normally re-check; point it at a dead port so it stays down.
  pool.probeAll = async () => {};

  assert.equal(await pool.acquire({ purpose: "otp" }), null);
});

test("login-only numbers use their own, shorter gap", () => {
  const pool = loadPool({
    WHATSAPP_CHANNELS: "login,alerts",
    WHATSAPP_OTP_CHANNELS: "login",
    WHATSAPP_ALERT_CHANNELS: "alerts",
    WHATSAPP_CHANNEL_MIN_GAP_MS: "15000",
    WHATSAPP_OTP_MIN_GAP_MS: "3000",
    WHATSAPP_OTP_JITTER_MS: "0",
  });
  const login = pool.byName("login");
  const alerts = pool.byName("alerts");
  login.lastSentAt = alerts.lastSentAt = 1000;

  assert.equal(pool.readyAt(login), 4000);
  assert.equal(pool.readyAt(alerts), 16000);
});

test("status reports every channel without leaking api keys", () => {
  const pool = loadPool({ WHATSAPP_CHANNELS: "a,b" });
  const status = pool.status();

  assert.equal(status.total, 2);
  assert.equal(status.channels.length, 2);
  assert.equal(JSON.stringify(status).includes("test-key"), false);
});
