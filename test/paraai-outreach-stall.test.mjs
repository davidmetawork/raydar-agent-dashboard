import test from "node:test";
import assert from "node:assert/strict";

// INCIDENT 2026-12-16: the lane handed over nothing for six hours. These tests
// drive the real tick, eligibility rule and exception ledger over a fake KV
// with expiry and a fake clock; only the delivery itself is replaced. Any other
// request fails, so no Paraform, Gmail, Mailroom or Slack IO can occur.
const KV_URL = "https://kv.outreach-stall.test";
process.env.KV_REST_API_URL = KV_URL;
process.env.KV_REST_API_TOKEN = "kv-test-token";

const kv = new Map();
const zsets = new Map();
const live = (key) => {
  const row = kv.get(key);
  if (row && row.until <= Date.now()) kv.delete(key);
  return kv.get(key)?.value ?? null;
};
let failGet = null;
function command([name, ...args]) {
  switch (String(name).toUpperCase()) {
    case "GET":
      if (failGet === args[0]) throw new Error("kv down");
      return live(args[0]);
    case "MGET": return args.map(live);
    case "SET": {
      const [key, value, ...options] = args;
      if (options.includes("NX") && live(key) != null) return null;
      const ex = options.indexOf("EX");
      kv.set(key, { value, until: ex >= 0 ? Date.now() + Number(options[ex + 1]) * 1000 : Infinity });
      return "OK";
    }
    case "DEL": return kv.delete(args[0]) ? 1 : 0;
    case "INCR": { const n = Number(live(args[0]) || 0) + 1; kv.set(args[0], { value: n, until: Infinity }); return n; }
    case "EXPIRE": return 1;
    case "ZADD": {
      const list = (zsets.get(args[0]) || []).filter((item) => item !== args[2]);
      zsets.set(args[0], [...list, args[2]]);
      return 1;
    }
    case "ZREVRANGE": return [...(zsets.get(args[0]) || [])].reverse();
    case "EVAL": {
      const key = args[2];
      const token = args[2 + Number(args[1])];
      if (!args[0].includes("redis.call('GET', KEYS[1]) == ARGV[1]")) throw new Error("unexpected EVAL");
      if (live(key) !== token) return 0;
      kv.delete(key);
      return 1;
    }
    default: throw new Error(`unexpected KV command: ${name}`);
  }
}
globalThis.fetch = async (url, init = {}) => {
  if (!String(url).startsWith(KV_URL)) throw new Error("provider IO must not occur");
  const body = JSON.parse(init.body);
  const result = String(url).endsWith("/pipeline")
    ? body.map((item) => ({ result: command(item) }))
    : { result: command(body) };
  return new Response(JSON.stringify(result), { status: 200 });
};

const { outreachBatch, outreachConfig, runOutreachTick } = await import("../api/paraai/_lib/outreach.mjs");
const { codeCounts, nextWatch, tickLogLine } = await import("../api/paraai/_lib/outreach-tick-watch.mjs");

const WATCH_KEY = "paraai:outreach:tick-watch";
// 22:00Z, inside the send window (05:00 to 19:30 Pacific).
const START = Date.parse("2026-12-16T22:00:00.000Z");
// Measured between working ticks on 2026-12-16, 23:00Z to 23:30Z.
const TICK_MS = 135_000;
const config = {
  ...outreachConfig({}),
  approved: true,
  sendApproved: true,
  dryRun: false,
  notBeforeMs: Date.parse("2026-12-01T00:00:00.000Z"),
  protectedNotBeforeMs: null,
  gmailConfigured: true,
  storeConfigured: true,
};
const request = (id, createdAtMs, extra = {}) => ({
  id, createdAtMs, status: "pending", reachedOut: false, candidateUserId: `person-${id}`,
  candidateName: "Private Person", roleId: `role-${id}`, roleName: "Engineer", companyName: "Acme",
  recipientTypes: [], ...extra,
});
const fail = (code) => { throw Object.assign(new Error("private detail"), { code, outreachStage: "candidate_safety" }); };

// Runs ticks until `minutes` have passed. `outcome(id)` answers or throws for
// each attempt; a request answered "sent" leaves the queue.
async function simulate(t, { minutes, history, outcome, start = START, options = {} }) {
  kv.clear();
  zsets.clear();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const seen = { attempts: [], sent: [], alerts: [], logs: [] };
  const gone = new Set();
  for (let at = start; at <= start + minutes * 60_000; at += TICK_MS) {
    t.mock.timers.setTime(at);
    const result = await runOutreachTick({
      config,
      now: at,
      pauseState: async () => ({ paused: false }),
      historyImpl: async () => history.filter((row) => !gone.has(row.id) && row.createdAtMs <= at),
      processImpl: async (row) => {
        seen.attempts.push({ id: row.id, at });
        const action = outcome(row.id, at);
        if (action === "sent") { gone.add(row.id); seen.sent.push(row.id); }
        return { action };
      },
      replyPassImpl: async () => ({}),
      ownMarksImpl: async () => [],
      stallNotifyImpl: async (message) => { seen.alerts.push({ message, at }); return true; },
      logImpl: (line) => seen.logs.push(line),
      ...options,
    });
    seen.last = result;
  }
  return seen;
}
const old = (count) => Array.from({ length: count }, (_, i) => request(`blocked-${i}`, START - (48 - i) * 3_600_000));
const fresh = (count) => Array.from({ length: count }, (_, i) => request(`new-${i}`, START - (count - i) * 60_000));

test("INCIDENT 2026-12-16: nine undeliverable requests retrying every five minutes do not shut new ones out", async (t) => {
  // The nine were already being retried when the new ones arrived.
  const seen = await simulate(t, {
    start: START - 30 * 60_000,
    minutes: 390,
    history: [...old(9), ...fresh(14)],
    outcome: (id) => (id.startsWith("blocked") ? fail("OUTREACH_EMAIL_BOUNCED") : "sent"),
  });
  assert.equal(seen.sent.length, 14);
  assert.ok(seen.attempts.findLast((row) => row.id.startsWith("new")).at <= START + 6 * TICK_MS);
  assert.deepEqual(seen.alerts, []);
});

test("eight retrying requests and one outcome that leaves no record do not shut new ones out", async (t) => {
  for (const silent of ["OUTREACH_BUSY", "PARAFORM_REQUEST_LANES_COOLING_DOWN", "existing", "protected_pick_changed"]) {
    await t.test(silent, async (inner) => {
      const seen = await simulate(inner, {
        start: START - 30 * 60_000,
        minutes: 90,
        history: [...old(8), request("silent", START - 3_600_000), ...fresh(6)],
        outcome: (id) => {
          if (id.startsWith("blocked")) return fail("OUTREACH_EMAIL_BOUNCED");
          if (id === "silent") return /^[A-Z]/.test(silent) ? fail(silent) : silent;
          return "sent";
        },
      });
      assert.equal(seen.sent.length, 6);
      // Once the six are out, a request still stuck is a stall worth one line;
      // an emailed or re-picked one is owed nothing.
      assert.equal(seen.alerts.length, /^[A-Z]/.test(silent) ? 1 : 0);
    });
  }
});

test("retrying requests keep a turn, least recently tried first, while new ones never stop arriving", async (t) => {
  const arrivals = Array.from({ length: 200 }, (_, i) => request(`new-${i}`, START + i * 30_000));
  const seen = await simulate(t, {
    minutes: 60,
    history: [...old(9), ...fresh(6), ...arrivals],
    outcome: (id) => (id.startsWith("blocked") ? fail("OUTREACH_EMAIL_BOUNCED") : "sent"),
  });
  const tried = new Set(seen.attempts.filter((row) => row.id.startsWith("blocked")).map((row) => row.id));
  assert.equal(tried.size, 9);
});

test("the batch keeps its size and order, and no request ever leaves it for good", () => {
  const rows = [request("a", 1), request("b", 2), request("mate", 0, { ownRequest: false })];
  assert.deepEqual(outreachBatch(rows, { batchSize: 3 }).map((row) => row.id), ["a", "b", "mate"]);
  const tried = new Map([["a", 20], ["b", 10], ["mate", 5]]);
  assert.deepEqual(outreachBatch(rows, { batchSize: 2, tried }).map((row) => row.id), ["mate", "b"]);
  assert.deepEqual(outreachBatch(rows, { batchSize: 1, tried: new Map([["a", 1]]) }).map((row) => row.id), ["b"]);
});

test("a stall alerts once, after 45 minutes, with no personal details", async (t) => {
  const seen = await simulate(t, {
    minutes: 180,
    history: fresh(5),
    outcome: () => fail("PARAFORM_REQUEST_LANES_RATE_LIMITED"),
  });
  assert.equal(seen.alerts.length, 1);
  assert.ok(seen.alerts[0].at - START >= 45 * 60_000 && seen.alerts[0].at - START < 48 * 60_000);
  assert.match(seen.alerts[0].message, /5 interview request\(s\).*PARAFORM_REQUEST_LANES_RATE_LIMITED x3/);
  assert.doesNotMatch(seen.alerts[0].message, /new-|person|Private|Acme/);
});

test("a Mailroom outage counts as a stall even though its retries are throttled", async (t) => {
  const seen = await simulate(t, { minutes: 90, history: fresh(1), outcome: () => fail("OUTREACH_MAILROOM_RETRY") });
  assert.equal(seen.alerts.length, 1);
});

test("a later stall alerts again after the first ends", async (t) => {
  let sendOnce = true;
  const seen = await simulate(t, {
    minutes: 180,
    history: fresh(5),
    outcome: (id, at) => {
      if (at >= START + 60 * 60_000 && sendOnce) { sendOnce = false; return "sent"; }
      return fail("OUTREACH_BUSY");
    },
  });
  assert.equal(seen.alerts.length, 2);
});

test("no alert for requests blocked on their own, nor outside the send window", async (t) => {
  const own = await simulate(t, { minutes: 120, history: old(9), outcome: () => fail("OUTREACH_EMAIL_BOUNCED") });
  assert.deepEqual(own.alerts, []);
  t.mock.timers.reset();
  const night = await simulate(t, {
    start: Date.parse("2026-12-17T05:00:00.000Z"),
    minutes: 120,
    history: fresh(3),
    outcome: () => fail("OUTREACH_BUSY"),
  });
  assert.deepEqual(night.alerts, []);
});

test("a lane stuck before its first read still alerts, and a failed Slack post is tried again", async (t) => {
  kv.clear();
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const put = (key, value) => kv.set(key, { value: JSON.stringify(value), until: Infinity });
  put(WATCH_KEY, { version: 1, waiting: 4, waitingSince: new Date(START - 46 * 60_000).toISOString() });
  put("paraai:request-lanes:cooldown", { untilMs: START + 60_000, reason: "429" });
  const alerts = [];
  const logs = [];
  const tick = (ok) => runOutreachTick({
    config, now: START, pauseState: async () => ({ paused: false }),
    stallNotifyImpl: async (message) => { alerts.push(message); return ok; },
    logImpl: (line) => logs.push(JSON.parse(line)),
  });
  await tick(false);
  await tick(true);
  await tick(true);
  assert.equal(alerts.length, 2);
  assert.match(alerts[1], /request_lane_cooldown/);
  assert.equal(logs[0].reason, "request_lane_cooldown");
});

test("teammates' requests still count between their ten-minute reads", () => {
  const mate = request("mate", 1, { ownRequest: false });
  const first = nextWatch(null, { waiting: [mate], teammatesRead: true, now: START });
  const between = nextWatch(first, { waiting: [], teammatesRead: false, now: START + TICK_MS });
  assert.equal(between.waitingSince, first.waitingSince);
  assert.equal(nextWatch(between, { waiting: [], teammatesRead: true, now: START + 2 * TICK_MS }).waitingSince, null);
});

test("an unreadable watch record never stops a send and is not overwritten", async (t) => {
  failGet = WATCH_KEY;
  try {
    const seen = await simulate(t, { minutes: 0, history: fresh(2), outcome: () => "sent" });
    assert.equal(seen.sent.length, 2);
    assert.equal(kv.has(WATCH_KEY), false);
  } finally { failGet = null; }
});

test("every tick logs exactly one line of outcome, counts and codes, and nothing personal", async (t) => {
  const seen = await simulate(t, {
    minutes: 5,
    history: [...old(2), ...fresh(3)],
    outcome: (id) => (id.startsWith("blocked") ? fail("OUTREACH_NO_EMAIL") : "sent"),
  });
  assert.equal(seen.logs.length, 3);
  const line = JSON.parse(seen.logs[0]);
  assert.equal(line.event, "paraai_outreach_tick");
  assert.equal(line.reason, "handed_over");
  assert.equal(line.eligible, 5);
  assert.deepEqual(line.actions, { error: 2, sent: 1 });
  assert.deepEqual(line.codes, { OUTREACH_NO_EMAIL: 2 });
  assert.doesNotMatch(seen.logs.join(""), /blocked-|new-|person|Private|Acme/);
  // An early return and a thrown tick log too.
  const logs = [];
  await runOutreachTick({ config, pauseState: async () => ({ paused: true }), logImpl: (row) => logs.push(JSON.parse(row)) });
  t.mock.timers.setTime(START + 3_600_000);
  await assert.rejects(runOutreachTick({
    config, pauseState: async () => ({ paused: false }), logImpl: (row) => logs.push(JSON.parse(row)),
    historyImpl: async () => fail("HTTP_500"),
  }));
  assert.deepEqual(logs.map((row) => row.reason), ["request_lanes_paused", "tick_failed"]);
  assert.deepEqual(logs[1].codes, { HTTP_500: 1 });
  assert.deepEqual(codeCounts([{ action: "error", code: "someone@example.com" }, { action: "error", code: "23" }]), { OTHER: 1, 23: 1 });
  assert.equal(JSON.parse(tickLogLine({ results: [], queue: { eligible: 0 } })).reason, "nothing_eligible");
});

test("one person's newer request never overtakes the older one still being tried", async (t) => {
  // Review finding, 2026-12-17: the older one met a cooldown, the newer one went
  // out first and was worded as a reminder.
  const person = { candidateUserId: "person-same" };
  for (const code of ["PARAFORM_REQUEST_LANES_COOLING_DOWN", "OUTREACH_BUSY", "PARAFORM_REQUEST_LANES_RATE_LIMITED"]) await t.test(code, async (inner) => {
  let calls = 0;
  const seen = await simulate(inner, {
    minutes: 10,
    history: [request("older", START - 120_000, person), request("newer", START - 60_000, person)],
    outcome: () => (++calls <= 1 ? fail(code) : "sent"),
  });
  assert.deepEqual(seen.sent, ["older", "newer"]);
  });
  // Already emailed, so it must not hold the newer one back for good.
  const rows = [request("older", 1, person), request("newer", 2, person), request("x", 3), request("y", 4)];
  const ids = (options) => outreachBatch(rows, { tried: new Map([["older", 5]]), ...options }).map((row) => row.id);
  assert.deepEqual(ids({}), ["x", "y", "older"]);
  assert.deepEqual(ids({ settled: new Set(["older"]) }), ["newer", "x", "older"]);
});

test("a teammate count lapses when the reads stop", () => {
  const first = nextWatch(null, { waiting: [request("mate", 1, { ownRequest: false })], teammatesRead: true, now: START });
  let watch = first;
  for (let at = START + TICK_MS; at <= START + 125 * 60_000; at += TICK_MS) watch = nextWatch(watch, { now: at });
  assert.equal(watch.waiting, 0);
  assert.equal(watch.waitingSince, null);
});

test("teammates' reads failing during a stall do not hide it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  let watch = nextWatch(null, { waiting: [request("mate", 1, { ownRequest: false })], teammatesRead: true, now: START });
  for (let at = START + TICK_MS; at <= START + 50 * 60_000; at += TICK_MS) watch = nextWatch(watch, { now: at });
  assert.equal(watch.waiting, 1);
  assert.equal(watch.waitingSince, new Date(START).toISOString());
});

test("new requests that each fail for their own reason are not a stall", async (t) => {
  const seen = await simulate(t, {
    minutes: 120,
    history: Array.from({ length: 60 }, (_, i) => request(`new-${i}`, START + i * TICK_MS)),
    outcome: () => fail("OUTREACH_NO_EMAIL"),
  });
  assert.deepEqual(seen.alerts, []);
});
