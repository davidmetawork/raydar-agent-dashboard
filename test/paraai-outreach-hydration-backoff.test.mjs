import test from "node:test";
import assert from "node:assert/strict";

process.env.PARAAI_OUTREACH_KV_REST_API_URL = "https://kv.example.test";
process.env.PARAAI_OUTREACH_KV_REST_API_TOKEN = "test-token";
process.env.PARAAI_REPLY_KV_REST_API_URL = "https://kv.example.test";
process.env.PARAAI_REPLY_KV_REST_API_TOKEN = "test-token";

const kvStore = new Map();
const realFetch = globalThis.fetch;

function kvResult(command) {
  const [op, ...args] = command;
  if (op === "GET") return kvStore.get(args[0]) ?? null;
  if (op === "SET") {
    const [key, val, ...flags] = args;
    if (flags.includes("NX") && kvStore.has(key)) return null;
    kvStore.set(key, val);
    return "OK";
  }
  if (op === "DEL") {
    let removed = 0;
    for (const key of args) if (kvStore.delete(key)) removed += 1;
    return removed;
  }
  if (op === "MGET") return args.map((key) => kvStore.get(key) ?? null);
  if (op === "ZREVRANGE") return [];
  if (op === "EVAL") {
    const [, numKeys, ...rest] = args;
    const keys = rest.slice(0, Number(numKeys));
    const argv = rest.slice(Number(numKeys));
    if (String(args[0]).includes("DEL") && kvStore.get(keys[0]) === argv[0]) {
      kvStore.delete(keys[0]);
      return 1;
    }
    return 0;
  }
  return null;
}

globalThis.fetch = async (url, init = {}) => {
  const href = String(url);
  if (href.startsWith("https://kv.example.test")) {
    const body = JSON.parse(String(init.body || "[]"));
    if (href.endsWith("/pipeline")) {
      return new Response(
        JSON.stringify(body.map((cmd) => ({ result: kvResult(cmd) }))),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ result: kvResult(body) }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  return realFetch(url, init);
};

const {
  eligibleNewRequests,
  exceptionRetryDelayMs,
  missingStateCandidateIds,
  outreachConfig,
  runOutreachTick,
} = await import("../api/paraai/_lib/outreach.mjs");
const { getOutreachStatesByIds, outreachCandidateHash } = await import("../api/paraai/_lib/outreach-store.mjs");
const { listHeldProtectedSubs, pickProtectedSub } = await import("../api/paraai/_lib/outreach-protected-picks.mjs");

test("getOutreachStatesByIds deduplicates, skips empty input, and parses MGET results", async () => {
  let calls = 0;
  const pipelineImpl = async (chunks) => {
    calls += 1;
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0][0], "MGET");
    assert.equal(chunks[0].length, 3);
    assert.equal(chunks[0][1], `paraai:outreach:candidate:${outreachCandidateHash("cu-1")}`);
    assert.equal(chunks[0][2], `paraai:outreach:candidate:${outreachCandidateHash("cu-2")}`);
    return [[JSON.stringify({ candidateUserId: "cu-1", matches: {} }), null]];
  };

  assert.deepEqual(await getOutreachStatesByIds([], { pipelineImpl }), []);
  assert.equal(calls, 0);

  const states = await getOutreachStatesByIds(["cu-1", " cu-1 ", "", null, "cu-2"], { pipelineImpl });
  assert.equal(calls, 1);
  assert.deepEqual(states, [{ candidateUserId: "cu-1", matches: {} }]);
});

test("missingStateCandidateIds collects only pending and valid active protected candidates missing from states", () => {
  const now = Date.parse("2026-12-17T02:50:00.000Z");
  const windowMs = 14 * 24 * 60 * 60 * 1000;
  const subs = new Map([
    ["sub-active-resolved", { requestId: "sub-active-resolved", receivedAt: "2026-12-03T13:41:00.000Z" }],
    ["sub-active-picked", { requestId: "sub-active-picked", receivedAt: "2026-12-10T10:00:00.000Z" }],
    ["sub-old", { requestId: "sub-old", receivedAt: "2026-11-20T00:00:00.000Z" }],
    ["sub-invalid-date", { requestId: "sub-invalid-date", receivedAt: "not-a-date" }],
  ]);
  const missing = missingStateCandidateIds({
    readHistory: [
      { id: "r-pending-present", status: "pending", candidateUserId: "cu-present" },
      { id: "r-pending-missing", status: "pending", candidateUserId: "cu-pending-missing" },
      { id: "r-submitted-missing", status: "submitted", candidateUserId: "cu-submitted" },
    ],
    subs,
    lookups: {
      "sub-active-resolved": { status: "resolved", candidateUserId: "cu-sub-501" },
      "sub-old": { status: "resolved", candidateUserId: "cu-sub-old" },
      "sub-invalid-date": { status: "resolved", candidateUserId: "cu-sub-bad" },
    },
    picks: {
      "sub-active-picked": { action: "send", candidateUserId: "cu-picked-missing" },
    },
    states: [{ candidateUserId: "cu-present" }],
    now,
    windowMs,
  });
  assert.deepEqual(missing.sort(), ["cu-pending-missing", "cu-picked-missing", "cu-sub-501"]);
});

test("exceptionRetryDelayMs applies stepped backoff for contact exceptions while keeping transient faults at 5m", () => {
  const MIN = 60 * 1000;
  assert.equal(exceptionRetryDelayMs({ code: "OUTREACH_EMAIL_BOUNCED" }), 5 * MIN);
  assert.equal(exceptionRetryDelayMs({ code: "OUTREACH_EMAIL_BOUNCED", attempts: 3 }), 5 * MIN);
  assert.equal(exceptionRetryDelayMs({ code: "OUTREACH_EMAIL_BOUNCED", attempts: 4 }), 15 * MIN);
  assert.equal(exceptionRetryDelayMs({ code: "OUTREACH_EMAIL_BOUNCED", attempts: 12 }), 15 * MIN);
  assert.equal(exceptionRetryDelayMs({ code: "OUTREACH_EMAIL_BOUNCED", attempts: 13 }), 60 * MIN);
  assert.equal(exceptionRetryDelayMs({ code: "OUTREACH_NO_EMAIL", attempts: 50 }), 60 * MIN);

  // Transient / lane-fault codes stay at 5m for prompt recovery and fresh stall logs.
  assert.equal(exceptionRetryDelayMs({ code: "OUTREACH_MAILROOM_RETRY", attempts: 20 }), 5 * MIN);
  assert.equal(exceptionRetryDelayMs({ code: "AUTH_EXPIRED", attempts: 20 }), 5 * MIN);
});

test("eligibleNewRequests enforces stepped backoff for repeated bounced exceptions", () => {
  const now = Date.parse("2026-12-17T02:50:00.000Z");
  const config = { notBeforeMs: Date.parse("2026-07-18T00:00:00.000Z") };
  const makeReq = (id, createdAt) => ({
    id,
    candidateUserId: `cu-${id}`,
    status: "pending",
    reachedOut: false,
    createdAtMs: Date.parse(createdAt),
    ownRequest: true,
  });
  const bounceDue = makeReq("bounce-due", "2026-12-10T04:00:00.000Z");
  const bounceWaiting = makeReq("bounce-waiting", "2026-12-08T00:00:00.000Z");
  const bounceEarly = makeReq("bounce-early", "2026-12-16T00:00:00.000Z");

  const exceptions = [
    { requestId: "bounce-due", status: "open", code: "OUTREACH_EMAIL_BOUNCED", attempts: 100, lastSeenAt: "2026-12-17T01:45:00.000Z" },
    { requestId: "bounce-waiting", status: "open", code: "OUTREACH_EMAIL_BOUNCED", attempts: 100, lastSeenAt: "2026-12-17T02:20:00.000Z" },
    { requestId: "bounce-early", status: "open", code: "OUTREACH_EMAIL_BOUNCED", attempts: 2, lastSeenAt: "2026-12-17T02:44:00.000Z" },
  ];

  const eligible = eligibleNewRequests(
    [bounceWaiting, bounceDue, bounceEarly],
    config,
    [],
    exceptions,
    { now },
  );
  assert.deepEqual(eligible.map((r) => r.id), ["bounce-due", "bounce-early"]);
});

test("runOutreachTick hydrates delivered protected-sub states past the 500 cap so they never steal a slot, count as waiting, or alert", async () => {
  kvStore.clear();
  const now = Date.parse("2026-12-17T02:50:00.000Z");
  const config = {
    ...outreachConfig({
      PARAAI_OUTREACH_APPROVED: "true",
      PARAAI_OUTREACH_SEND_APPROVED: "true",
      PARAAI_OUTREACH_DRY_RUN: "false",
      PARAAI_OUTREACH_NOT_BEFORE: "2026-07-18T00:00:00.000Z",
      PARAAI_PROTECTED_SUBS_NOT_BEFORE: "2026-11-04T17:46:07.000Z",
      PARAAI_PROTECTED_SUBS_WINDOW_DAYS: "14",
      PARAAI_OUTREACH_BATCH: "3",
    }),
    gmailConfigured: true,
    storeConfigured: true,
    mailbox: "david@raydar.xyz",
  };

  const state501 = {
    version: 1,
    candidateUserId: "cu-501",
    updatedAt: "2026-12-03T13:41:12.421Z",
    matches: {
      "req-strala-501": {
        requestId: "req-strala-501",
        roleId: "role-strala",
        sentAt: "2026-12-03T13:41:12.343Z",
        deliveryMode: "protected_sub",
      },
    },
    outbox: {},
    journal: [],
  };

  let hydratedIds = null;
  let watchedStates = null;
  const processed = [];
  const subs = new Map([
    ["req-strala-501", {
      requestId: "req-strala-501",
      candidateName: "Past 500 Candidate",
      companyName: "Strala",
      roleId: "role-strala",
      submitUrl: "https://www.paraform.com/company/strala/role-strala/recruit/submit_candidate?submission_request_id=req-strala-501",
      receivedAt: "2026-12-03T13:40:00.000Z",
    }],
  ]);

  const result = await runOutreachTick({
    config,
    now,
    logImpl: () => {},
    pauseState: async () => ({ paused: false }),
    historyImpl: async () => [],
    listStatesImpl: async () => [],
    getStatesByIdsImpl: async (ids) => {
      hydratedIds = ids;
      return ids.includes("cu-501") ? [state501] : [];
    },
    processImpl: async (req) => {
      processed.push(req.id);
      return { action: "sent" };
    },
    protectedScanImpl: async () => ({ scanned: true, subs, added: [], unparsed: [] }),
    protectedMatchRecordImpl: async () => {},
    protectedLookupsReadImpl: async () => ({
      "req-strala-501": {
        requestId: "req-strala-501",
        version: 5,
        status: "resolved",
        candidateUserId: "cu-501",
        roleName: "Forward Deployed Engineer",
        companyName: "Strala",
      },
    }),
    protectedPicksReadImpl: async () => ({}),
    protectedPicksPruneImpl: async () => {},
    protectedLookupImpl: async () => ({ looked: 0, lookups: {} }),
    protectedWatchImpl: async (options) => {
      watchedStates = options.states;
      return [];
    },
    replyPassImpl: async () => ({ enabled: true }),
    ownMarksImpl: async () => [],
  });

  assert.deepEqual(hydratedIds, ["cu-501"]);
  assert.deepEqual(processed, [], "already-delivered protected sub past #500 must never be processed");
  assert.equal(result.queue.waiting, 0, "already-delivered protected sub past #500 must not count as waiting");
  assert.equal(
    watchedStates.some((state) => state.candidateUserId === "cu-501"),
    true,
    "unsent protected-sub watch must see the hydrated delivered state",
  );
});

test("runOutreachTick fails closed when getStatesByIdsImpl rejects instead of alerting on truncated state", async () => {
  kvStore.clear();
  const now = Date.parse("2026-12-17T02:50:00.000Z");
  const config = {
    ...outreachConfig({
      PARAAI_OUTREACH_APPROVED: "true",
      PARAAI_OUTREACH_SEND_APPROVED: "true",
      PARAAI_OUTREACH_DRY_RUN: "false",
      PARAAI_OUTREACH_NOT_BEFORE: "2026-07-18T00:00:00.000Z",
      PARAAI_PROTECTED_SUBS_NOT_BEFORE: "2026-11-04T17:46:07.000Z",
      PARAAI_PROTECTED_SUBS_WINDOW_DAYS: "14",
    }),
    gmailConfigured: true,
    storeConfigured: true,
    mailbox: "david@raydar.xyz",
  };
  let watchCalled = false;
  const subs = new Map([
    ["req-strala-501", {
      requestId: "req-strala-501",
      candidateName: "Past 500 Candidate",
      companyName: "Strala",
      roleId: "role-strala",
      submitUrl: "https://www.paraform.com/company/strala/role-strala/recruit/submit_candidate?submission_request_id=req-strala-501",
      receivedAt: "2026-12-03T13:40:00.000Z",
    }],
  ]);

  await assert.rejects(
    runOutreachTick({
      config,
      now,
      logImpl: () => {},
      pauseState: async () => ({ paused: false }),
      historyImpl: async () => [],
      listStatesImpl: async () => [],
      getStatesByIdsImpl: async () => {
        const err = new Error("kv down");
        err.code = "OUTREACH_STORE_REQUEST_FAILED";
        throw err;
      },
      protectedScanImpl: async () => ({ scanned: true, subs, added: [], unparsed: [] }),
      protectedMatchRecordImpl: async () => {},
      protectedLookupsReadImpl: async () => ({
        "req-strala-501": { status: "resolved", candidateUserId: "cu-501", roleName: "FDE", companyName: "Strala" },
      }),
      protectedPicksReadImpl: async () => ({}),
      protectedWatchImpl: async () => {
        watchCalled = true;
        return [];
      },
    }),
    (err) => err.code === "OUTREACH_STORE_REQUEST_FAILED",
  );
  assert.equal(watchCalled, false, "false unsent alert must never run when hydration fails");
});

test("listHeldProtectedSubs and pickProtectedSub hydrate lookup.options and pick.replaced while ignoring expired subs", async () => {
  const now = Date.parse("2026-12-17T02:50:00.000Z");
  const activeSub = {
    requestId: "req-501",
    candidateName: "Past 500 Candidate",
    companyName: "Strala",
    roleId: "role-strala",
    submitUrl: "https://www.paraform.com/company/strala/role-strala/recruit/submit_candidate?submission_request_id=req-501",
    receivedAt: "2026-12-12T13:40:00.000Z",
  };
  const expiredSub = {
    requestId: "req-expired",
    candidateName: "Old Candidate",
    companyName: "OldCo",
    roleId: "role-old",
    submitUrl: "https://www.paraform.com/company/oldco/role-old/recruit/submit_candidate?submission_request_id=req-expired",
    receivedAt: "2026-11-10T00:00:00.000Z",
  };
  const config = {
    protectedNotBeforeMs: Date.parse("2026-11-04T17:46:07.000Z"),
    protectedWindowMs: 14 * 24 * 60 * 60 * 1000,
  };
  const requestedIds = [];
  const baseStore = {
    listSubs: async () => [activeSub, expiredSub],
    getLookups: async () => ({
      "req-501": {
        status: "ambiguous",
        roleName: "FDE",
        companyName: "Strala",
        options: [
          { candidateUserId: "cu-opt-a", name: "Option A" },
          { candidateUserId: "cu-opt-b", name: "Option B" },
        ],
      },
      "req-expired": {
        status: "resolved",
        candidateUserId: "cu-expired",
        roleName: "Old",
        companyName: "OldCo",
      },
    }),
    getPicks: async () => ({}),
    listStates: async () => [],
    getStatesByIds: async (ids) => {
      requestedIds.push([...ids].sort());
      return ids.includes("cu-opt-a")
        ? [{ candidateUserId: "cu-opt-a", matches: { "req-501": { sentAt: "2026-12-12T14:05:00.000Z" } } }]
        : [];
    },
  };

  const listed = await listHeldProtectedSubs({ config, now, store: baseStore });
  assert.deepEqual(requestedIds[0], ["cu-opt-a", "cu-opt-b"], "expired subs must not be hydrated; lookup.options must be");
  assert.equal(listed.handledAutomatically, 1);
  assert.equal(listed.needYou, 0);

  // Even when picking Option B on an unpicked note already emailed to Option A,
  // loadNote hydrates lookup.options and refuses as protected_sub_already_emailed.
  const picked = await pickProtectedSub({
    actor: "david@raydar.xyz",
    body: { requestId: "req-501", candidateUserId: "cu-opt-b", confirmation: "SEND req-501" },
    config,
    now,
    store: baseStore,
  });
  assert.equal(picked.status, 409);
  assert.equal(picked.body.error, "protected_sub_already_emailed");
});
