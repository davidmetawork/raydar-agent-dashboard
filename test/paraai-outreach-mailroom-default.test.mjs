// Para AI interview-request outreach: NEW conversations start in the Mailroom
// on SendGrid (David, 2026-09-28); conversations already open in Gmail finish
// in Gmail; Mailroom conversations continue in the Mailroom.
//
// The end-to-end cases drive the real processMatchRequest / processDueFollowup
// / reconcile code against fake KV, Paraform, Google and Mailroom endpoints,
// in the same style as paraai-request-lane-throttle.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

const KV_URL = "https://kv.outreach-mailroom-default.test";
const PARAFORM_BASE = "https://www.paraform.com/api";
const MAILROOM_BASE = "https://mailroom.outreach-default.test";
const GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const SLACK_WEBHOOK = "https://hooks.slack.outreach-default.test/alerts";
process.env.KV_REST_API_URL = KV_URL;
process.env.KV_REST_API_TOKEN = "kv-test-token";
process.env.PARAAI_OUTREACH_KV_REST_API_URL = KV_URL;
process.env.PARAAI_OUTREACH_KV_REST_API_TOKEN = "kv-test-token";
process.env.PARAFORM_SESSION_COOKIE = "Fe26.2*test-session*";
process.env.MAILROOM_BASE = MAILROOM_BASE;
process.env.MAILROOM_API_KEY = "mailroom-test-key";
delete process.env.PARAAI_OUTREACH_TRANSPORT;
// These tests drive transport, not whose requests are read. Their fake
// history is never parsed into rows, so the agency read (2026-10-12) would
// find none of David's and spend a second, scoped read the tight pace cap
// here does not allow. The agency scope has its own suite.
process.env.PARAAI_OUTREACH_AGENCY_VIEW = "off";
delete process.env.SLACK_BOT_TOKEN;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
process.env.GOOGLE_SA_KEY_JSON = JSON.stringify({
  client_email: "test-outreach-mailroom@test.iam.gserviceaccount.com",
  private_key: privateKey,
});

// ── Fakes ────────────────────────────────────────────────────────────────────
let kv;
let zsets;
let protectedPicks;
let calls;
let gmail;
let mailroom;
let paraform;
let slack;
let slackFailing;

function reset() {
  kv = new Map();
  zsets = new Map();
  protectedPicks = new Map();
  calls = [];
  slack = [];
  slackFailing = false;
  gmail = {
    searches: [],
    searchResults: [],
    threads: new Map(),
    sent: [],
  };
  mailroom = {
    lane: {
      id: "paraai-outreach-relief",
      sender_id: "david-sg",
      enabled: true,
      transport: "sendgrid",
      sender_status: "active",
      sendgrid_threading_enabled: true,
      recipient_pattern: "%",
      revision: 63,
    },
    rows: new Map(),
    enqueued: [],
    wakes: [],
    nextId: 5000,
    // "sent" delivers on wake; "hold" leaves rows pending (window closed).
    onWake: "sent",
  };
  paraform = {
    reachedOut: new Set(),
    digestId: "digest-abc",
    marks: [],
    history: [],
  };
}
reset();

const zadd = (key, member) => {
  if (!zsets.has(key)) zsets.set(key, []);
  const list = zsets.get(key).filter((item) => item !== member);
  list.push(member);
  zsets.set(key, list);
};

function evalScript([script, keyCount, ...rest]) {
  const keys = rest.slice(0, Number(keyCount));
  const args = rest.slice(Number(keyCount));
  if (script.includes("redis.call('GET', KEYS[1]) == ARGV[1]")) {
    if (kv.get(keys[0]) === args[0]) { kv.delete(keys[0]); return 1; }
    return 0;
  }
  if (script.includes("return {1, ARGV[1]}")) {
    const existing = kv.get(keys[0]);
    zadd(keys[1], args[3]);
    if (existing) return [0, existing];
    kv.set(keys[0], args[0]);
    return [1, args[0]];
  }
  if (script.includes("cjson.decode")) {
    const raw = kv.get(keys[0]);
    if (!raw) return -1;
    if (Number(JSON.parse(raw).revision || 0) !== Number(args[0])) return 0;
    kv.set(keys[0], args[1]);
    zadd(keys[1], args[4]);
    return 1;
  }
  if (script.includes("tonumber(ARGV[1]) - tonumber(raw)")) {
    const raw = kv.get(keys[0]);
    const now = Number(args[0]);
    const minIntervalMs = Number(args[1]);
    if (raw != null && now - Number(raw) < minIntervalMs) return 0;
    kv.set(keys[0], args[0]);
    return 1;
  }
  throw new Error(`unexpected EVAL in test: ${script.slice(0, 60)}`);
}

function command([name, ...args]) {
  switch (String(name).toUpperCase()) {
    case "GET": return kv.get(args[0]) ?? null;
    case "MGET": return args.map((key) => kv.get(key) ?? null);
    case "SET": {
      const [key, value, ...options] = args;
      if (options.includes("NX") && kv.has(key)) return null;
      kv.set(key, value);
      return "OK";
    }
    case "DEL": return kv.delete(args[0]) ? 1 : 0;
    case "INCR": {
      const next = (Number(kv.get(args[0])) || 0) + 1;
      kv.set(args[0], String(next));
      return next;
    }
    case "DECR": {
      const next = (Number(kv.get(args[0])) || 0) - 1;
      kv.set(args[0], String(next));
      return next;
    }
    case "EXPIRE": return kv.has(args[0]) ? 1 : 0;
    case "ZADD": zadd(args[0], args[args.length - 1]); return 1;
    case "ZREVRANGE": return [...(zsets.get(args[0]) || [])].reverse();
    case "EVAL": return evalScript(args);
    // The staff-picks hash, read again by a protected row before its claim.
    case "HGET": return args[0] === "paraai:outreach:protected:picks" ? protectedPicks.get(args[1]) ?? null : null;
    default: throw new Error(`unexpected KV command in test: ${name}`);
  }
}

const jsonResponse = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});
const trpc = (json) => jsonResponse(200, { result: { data: { json } } });

function paraformRoute(url, init) {
  const parsed = new URL(url);
  const proc = parsed.pathname.split("/trpc/")[1];
  const input = init?.method === "POST"
    ? JSON.parse(init.body || "{}")?.json
    : JSON.parse(parsed.searchParams.get("input") || "{}")?.json;
  calls.push({ kind: "paraform", proc, input });
  if (proc === "candidateUser.getCandidateUsersByIds") {
    const id = input.candidate_user_ids[0];
    return trpc([{ id, name: `Candidate ${id}`, emails: [{ value: `${id}@example.com` }] }]);
  }
  if (proc === "matchDigest.getDigestForCandidate") {
    const roles = paraform.history
      .filter((row) => row.candidate_user_id === input.candidateUserId)
      .map((row) => ({ roleId: row.role_id }));
    return trpc({ digestId: paraform.digestId, roles });
  }
  if (proc === "submissionRequest.markReachedOutToCandidate") {
    paraform.marks.push(input.id);
    paraform.reachedOut.add(input.id);
    return trpc({ ok: true });
  }
  if (proc === "submissionRequest.getRecruiterSubmissionRequestHistory") {
    return trpc({
      items: paraform.history.map((row) => ({
        ...row,
        reached_out_to_candidate: paraform.reachedOut.has(row.id),
      })),
    });
  }
  throw new Error(`unexpected Paraform procedure in test: ${proc}`);
}

function gmailRoute(url, init) {
  const parsed = new URL(url);
  const path = parsed.pathname.replace("/gmail/v1/users/me", "");
  calls.push({ kind: "gmail", method: init?.method || "GET", path, q: parsed.searchParams.get("q") });
  if (path === "/threads" && (init?.method || "GET") === "GET") {
    gmail.searches.push(parsed.searchParams.get("q"));
    return jsonResponse(200, { threads: gmail.searchResults.map((id) => ({ id })) });
  }
  if (path.startsWith("/threads/")) {
    const id = decodeURIComponent(path.slice("/threads/".length));
    const thread = gmail.threads.get(id);
    return thread ? jsonResponse(200, thread) : jsonResponse(404, { error: { code: 404 } });
  }
  if (path === "/settings/sendAs") {
    return jsonResponse(200, { sendAs: [{ isDefault: true, sendAsEmail: "david@raydar.xyz", signature: "<div>DAVID-SIGNATURE</div>" }] });
  }
  if (path === "/messages" && (init?.method || "GET") === "GET") {
    return jsonResponse(200, { messages: [] });
  }
  if (path === "/messages/send") {
    const body = JSON.parse(init.body);
    gmail.sent.push(body);
    return jsonResponse(200, { id: `gmail-sent-${gmail.sent.length}`, threadId: body.threadId || `gmail-thread-new-${gmail.sent.length}` });
  }
  throw new Error(`unexpected Gmail call in test: ${init?.method || "GET"} ${path}`);
}

function mailroomRoute(url, init) {
  const parsed = new URL(url);
  const method = init?.method || "GET";
  calls.push({ kind: "mailroom", method, path: parsed.pathname });
  if (parsed.pathname === "/api/lanes") {
    return jsonResponse(200, { ok: true, lanes: [mailroom.lane] });
  }
  if (parsed.pathname === "/api/status") {
    const row = mailroom.rows.get(parsed.searchParams.get("key"));
    return jsonResponse(200, row ? { ok: true, found: true, ...row } : { ok: true, found: false });
  }
  if (parsed.pathname === "/api/enqueue") {
    const body = JSON.parse(init.body);
    mailroom.enqueued.push(body);
    if (!mailroom.lane.enabled) return jsonResponse(400, { ok: false, error: "ENQUEUE_LANE_DISABLED" });
    // The Mailroom matches the recipient with ILIKE; the fake knows "%" and exact.
    if (mailroom.lane.recipient_pattern !== "%" && body.to !== mailroom.lane.recipient_pattern) {
      return jsonResponse(400, { ok: false, error: "ENQUEUE_RECIPIENT_OUT_OF_SCOPE" });
    }
    const id = mailroom.nextId++;
    mailroom.rows.set(body.dedupeKey, {
      id,
      lane_id: body.lane,
      sender_id: "david-sg",
      state: "pending",
      rfc822_message_id: `<raydar-mailroom-${id}@raydar.xyz>`,
      provider_message_id: null,
      sent_at: null,
      deliveryEvents: [],
    });
    return jsonResponse(200, { ok: true, id, outboxId: id, accepted: true });
  }
  if (parsed.pathname === "/api/worker" && method === "POST") {
    const body = JSON.parse(init.body);
    mailroom.wakes.push(body);
    const row = mailroom.rows.get(body.operationKey);
    if (row && mailroom.onWake === "sent") {
      row.state = "sent";
      row.sent_at = "2026-09-28T18:00:00.000Z";
      row.provider_message_id = `sg-${row.id}`;
    }
    return jsonResponse(200, { ok: true, operationKey: body.operationKey, report: [] });
  }
  throw new Error(`unexpected Mailroom call in test: ${method} ${parsed.pathname}`);
}

globalThis.fetch = async (url, init = {}) => {
  const href = String(url);
  if (href.startsWith(KV_URL)) {
    const body = JSON.parse(init.body || "null");
    const result = href.endsWith("/pipeline")
      ? body.map((item) => ({ result: command(item) }))
      : { result: command(body) };
    return jsonResponse(200, result);
  }
  if (href.startsWith(PARAFORM_BASE)) return paraformRoute(href, init);
  if (href === GOOGLE_TOKEN_URL) {
    return jsonResponse(200, { access_token: "test-access-token", expires_in: 3600 });
  }
  if (href.startsWith(GMAIL_BASE)) return gmailRoute(href, init);
  if (href.startsWith(MAILROOM_BASE)) return mailroomRoute(href, init);
  if (href === SLACK_WEBHOOK) {
    slack.push(JSON.parse(init.body).text);
    return new Response(slackFailing ? "down" : "ok", { status: slackFailing ? 500 : 200 });
  }
  throw new Error(`unexpected fetch in test: ${href}`);
};

const {
  deliverViaMailroomOutreach,
  mailroomBounceFromStatus,
  mailroomDispatchWindowOpen,
  mailroomOutreachDedupeKey,
  mailroomOutreachLaneReady,
  outreachTransportMode,
  resetMailroomOutreachLaneCache,
} = await import("../api/paraai/_lib/outreach-mailroom.mjs");
const {
  assessOutreachThread,
  assessmentPatch,
  eligibleNewRequests,
  mailroomConversationContext,
  mailroomReplyThread,
  normalizeSubmissionRequest,
  outreachConfig,
  planDeliveredFollowup,
  planDeliveredMatch,
  processDueFollowup,
  processMatchRequest,
  processMatchRequestBundleViaMailroom,
  queuedMailroomCandidateIds,
  queuedMailroomMatchIds,
  reconcileQueuedMailroomMatches,
} = await import("../api/paraai/_lib/outreach.mjs");
const { createOutreachState, getOutreachState, saveOutreachState } = await import(
  "../api/paraai/_lib/outreach-store.mjs"
);
const { pendingOutreachReplies } = await import("../api/paraai/_lib/submission-notify-request.mjs");

const config = { ...outreachConfig(process.env), mailbox: "david@raydar.xyz" };
const noSleep = async () => {};
const instantDelivery = (options) => deliverViaMailroomOutreach({ ...options, sleepImpl: noSleep });

function historyRow(id, candidateUserId, { company = "Acme", role = "Software Engineer", createdAt = "2026-09-28T16:00:00.000Z" } = {}) {
  return {
    id,
    status: "pending",
    created_at: createdAt,
    candidate_user_id: candidateUserId,
    candidate_name: `Candidate ${candidateUserId}`,
    role_id: `role-${id}`,
    role_name: role,
    company_name: company,
    recipient_types: ["RECRUITER"],
  };
}

function seedRequest(id, candidateUserId, options) {
  const row = historyRow(id, candidateUserId, options);
  paraform.history.push(row);
  return normalizeSubmissionRequest(row);
}

function history() {
  return paraform.history.map((row) => normalizeSubmissionRequest({
    ...row,
    reached_out_to_candidate: paraform.reachedOut.has(row.id),
  }));
}

function sendOptions(extra = {}) {
  return {
    mode: "send",
    config,
    mailroomDeliveryImpl: instantDelivery,
    ...extra,
  };
}

const header = (name, value) => ({ name, value });
function gmailMessage({ id, from, internalDate, subject = "Re: x", inReplyTo = null, references = null, labels = ["INBOX"], text = "Thanks!" }) {
  return {
    id,
    internalDate: String(internalDate),
    labelIds: labels,
    payload: {
      mimeType: "text/plain",
      headers: [
        header("From", from),
        header("Subject", subject),
        ...(inReplyTo ? [header("In-Reply-To", inReplyTo)] : []),
        ...(references ? [header("References", references)] : []),
      ],
      body: { data: Buffer.from(text, "utf8").toString("base64url") },
    },
  };
}

test.beforeEach(() => {
  reset();
  resetMailroomOutreachLaneCache();
});

// ── Pure helpers ─────────────────────────────────────────────────────────────

test("new conversations default to the Mailroom, and PARAAI_OUTREACH_TRANSPORT=gmail rolls back", () => {
  assert.equal(outreachTransportMode({}), "mailroom");
  assert.equal(outreachTransportMode({ PARAAI_OUTREACH_TRANSPORT: "GMAIL" }), "gmail");
  assert.equal(outreachTransportMode({ PARAAI_OUTREACH_TRANSPORT: "mailroom" }), "mailroom");
  assert.equal(outreachConfig({}).transport, "mailroom");
  assert.equal(mailroomOutreachDedupeKey("match:req-1"), "paraai-outreach:auto:match:req-1");
});

test("the local dispatch window matches the Mailroom's 05:00-19:30 Pacific envelope", () => {
  // 2026-09-28 is PDT (UTC-7).
  assert.equal(mailroomDispatchWindowOpen(new Date("2026-09-28T11:59:00Z")), false); // 04:59
  assert.equal(mailroomDispatchWindowOpen(new Date("2026-09-28T12:00:00Z")), true); // 05:00
  assert.equal(mailroomDispatchWindowOpen(new Date("2026-09-29T02:29:00Z")), true); // 19:29
  assert.equal(mailroomDispatchWindowOpen(new Date("2026-09-29T02:30:00Z")), false); // 19:30
});

test("the lane is ready only when enabled, on active SendGrid, with threading armed", async () => {
  const lanes = (lane) => async () => jsonResponse(200, { ok: true, lanes: [lane] });
  const base = { id: "paraai-outreach-relief", sender_id: "david-sg", enabled: true, transport: "sendgrid", sender_status: "active", sendgrid_threading_enabled: true, recipient_pattern: "%", revision: 63 };
  const cfg = { base: MAILROOM_BASE, key: "k", lane: "paraai-outreach-relief", configured: true };
  const check = async (lane) => {
    resetMailroomOutreachLaneCache();
    return mailroomOutreachLaneReady({ config: cfg, fetchImpl: lanes(lane) });
  };
  assert.deepEqual(await check(base), { ready: true, reason: null, senderId: "david-sg", laneRevision: 63 });
  assert.equal((await check({ ...base, enabled: false })).reason, "lane_disabled");
  assert.equal((await check({ ...base, transport: "gmail" })).reason, "lane_not_sendgrid");
  assert.equal((await check({ ...base, sender_status: "paused" })).reason, "sender_inactive");
  assert.equal((await check({ ...base, sendgrid_threading_enabled: false })).reason, "threading_disabled");
  resetMailroomOutreachLaneCache();
  assert.equal(
    (await mailroomOutreachLaneReady({ config: cfg, fetchImpl: async () => { throw new Error("down"); } })).ready,
    false,
  );
  assert.equal((await mailroomOutreachLaneReady({ config: { ...cfg, configured: false } })).reason, "not_configured");
});

test("only a hard bounce or a bounce-driven drop counts as a Mailroom bounce", () => {
  const status = (events) => ({ deliveryEvents: events });
  assert.equal(mailroomBounceFromStatus(status([{ event_type: "delivered" }])), null);
  assert.equal(mailroomBounceFromStatus(status([{ event_type: "blocked", reason: "spam" }])), null);
  assert.equal(mailroomBounceFromStatus(status([{ event_type: "dropped", reason: "Unsubscribed Address" }])), null);
  assert.ok(mailroomBounceFromStatus(status([{ event_type: "bounce", reason: "550 5.1.1 user unknown" }])));
  assert.ok(mailroomBounceFromStatus(status([{ event_type: "dropped", reason: "Bounced Address" }])));
  assert.equal(mailroomBounceFromStatus(null), null);
});

test("a Mailroom conversation replies only on the same digest, with references ending at the last email", () => {
  const ids = Array.from({ length: 25 }, (_, index) => `<raydar-mailroom-${index}@raydar.xyz>`);
  const state = {
    mailroomConversation: {
      subject: "1st Round - Interview Request @ Acme 🎉",
      digestUrl: "https://www.paraform.com/digest/digest-abc",
      startedAt: "2026-09-28T16:00:00.000Z",
      messageIds: ids,
    },
  };
  const context = mailroomConversationContext(state, "https://www.paraform.com/digest/digest-abc");
  assert.equal(context.threadId, null);
  assert.equal(context.replySubject, "Re: 1st Round - Interview Request @ Acme 🎉");
  assert.equal(context.inReplyTo, ids[24]);
  assert.equal(context.references.split(" ").length, 20);
  assert.equal(context.references.split(" ").at(-1), ids[24]);
  assert.equal(mailroomConversationContext(state, "https://www.paraform.com/digest/other"), null);
  assert.equal(mailroomConversationContext(state, null), null);
  // Follow-ups pass no digest and always reply on the active conversation.
  assert.equal(mailroomConversationContext(state).inReplyTo, ids[24]);
  assert.equal(mailroomConversationContext({}), null);
});

test("a Mailroom start clears the Gmail thread, arms the ladder, and a Gmail send hands the conversation back", () => {
  const request = { id: "req-1", roleId: "role-1", roleName: "SWE", companyName: "Acme" };
  const copy = { subject: "1st Round - Interview Request @ Acme 🎉", variant: "first" };
  const digest = { digestId: "digest-abc", digestUrl: "https://www.paraform.com/digest/digest-abc" };
  const started = planDeliveredMatch({
    candidateUserId: "cu-1",
    threadId: "old-gmail-thread",
    threadSubject: "Old subject",
  }, {
    request,
    ordinal: 1,
    roleUrl: "https://example.test/role",
    digest,
    copy,
    sent: { providerMessageId: "sg-1", mailroomRowId: 7 },
    sentAt: "2026-09-28T16:00:00.000Z",
    messageId: "<raydar-paraai-x@raydar.xyz>",
    transport: "mailroom-sendgrid",
    mailroom: { start: true, messageId: "<raydar-mailroom-1@raydar.xyz>", dedupeKey: "paraai-outreach:auto:match:req-1" },
  });
  assert.equal(started.threadId, null);
  assert.equal(started.threadSubject, copy.subject);
  assert.deepEqual(started.mailroomConversation, {
    subject: copy.subject,
    digestUrl: digest.digestUrl,
    startedAt: "2026-09-28T16:00:00.000Z",
    messageIds: ["<raydar-mailroom-1@raydar.xyz>"],
    dedupeKeys: ["paraai-outreach:auto:match:req-1"],
  });
  assert.equal(started.followup.remaining, 2);
  assert.equal(started.outbox["match:req-1"].mailroomDedupeKey, "paraai-outreach:auto:match:req-1");
  assert.equal(started.outbox["match:req-1"].gmailMessageId, null);

  const nudged = planDeliveredFollowup(started, {
    sent: { providerMessageId: "sg-2" },
    sentAt: "2026-09-30T16:00:00.000Z",
    messageId: "<raydar-paraai-y@raydar.xyz>",
    mailroom: { messageId: "<raydar-mailroom-2@raydar.xyz>", dedupeKey: "paraai-outreach:auto:followup:req-1:1" },
  });
  assert.deepEqual(nudged.mailroomConversation.messageIds, [
    "<raydar-mailroom-1@raydar.xyz>",
    "<raydar-mailroom-2@raydar.xyz>",
  ]);
  assert.equal(nudged.threadId, null);
  assert.equal(nudged.followup.number, 2);
  assert.equal(nudged.outbox["followup:req-1:1"].transport, "mailroom-sendgrid");

  const backToGmail = planDeliveredMatch(nudged, {
    request: { ...request, id: "req-2" },
    ordinal: 2,
    roleUrl: "https://example.test/role2",
    digest,
    copy,
    sent: { id: "gmail-1", threadId: "gmail-thread-2" },
    sentAt: "2026-10-01T16:00:00.000Z",
    messageId: "<m>",
    transport: "gmail",
  });
  assert.equal(backToGmail.threadId, "gmail-thread-2");
  assert.equal(backToGmail.mailroomConversation, null);

  // Relief keeps its exact old shape: no conversation change, no nudges.
  const relief = planDeliveredMatch(nudged, {
    request: { ...request, id: "req-3" },
    ordinal: 3,
    roleUrl: "r",
    digest,
    copy,
    sent: { providerMessageId: "sg-3" },
    sentAt: "2026-10-01T16:00:00.000Z",
    messageId: "<m3>",
    transport: "mailroom-sendgrid",
    armFollowup: false,
  });
  assert.deepEqual(relief.mailroomConversation, nudged.mailroomConversation);
  assert.equal(relief.followup, null);
});

test("reply discovery finds the candidate's reply, including from a gmail dot variant or by reference", async () => {
  const startedMs = Date.parse("2026-09-28T16:00:00.000Z");
  const state = {
    candidateEmail: "first.last@gmail.com",
    mailroomConversation: {
      subject: "1st Round - Interview Request @ Acme 🎉",
      digestUrl: "https://www.paraform.com/digest/digest-abc",
      startedAt: "2026-09-28T16:00:00.000Z",
      messageIds: ["<raydar-mailroom-1@raydar.xyz>"],
    },
  };
  const searches = [];
  const threads = new Map([
    ["t-1", { id: "t-1", messages: [
      gmailMessage({ id: "before", from: "first.last@gmail.com", internalDate: startedMs - 1000 }),
      gmailMessage({ id: "dot-variant", from: "Candidate <firstlast@gmail.com>", internalDate: startedMs + 1000 }),
      gmailMessage({ id: "ours", from: "david@raydar.xyz", internalDate: startedMs + 2000, labels: ["SENT"] }),
    ] }],
    ["t-2", { id: "t-2", messages: [
      gmailMessage({ id: "work-address", from: "c@work.example", internalDate: startedMs + 3000, inReplyTo: "<raydar-mailroom-1@raydar.xyz>" }),
      gmailMessage({ id: "unrelated", from: "someone@else.example", internalDate: startedMs + 4000 }),
    ] }],
  ]);
  const thread = await mailroomReplyThread(state, {
    mailbox: "david@raydar.xyz",
    searchImpl: async (mailbox, query, limit) => { searches.push({ query, limit }); return [{ id: "t-1" }, { id: "t-2" }]; },
    threadImpl: async (mailbox, id) => threads.get(id),
  });
  assert.deepEqual(thread.messages.map((message) => message.id), ["dot-variant", "work-address"]);
  assert.equal(thread.id, "t-1");
  assert.match(searches[0].query, /^\{from:"first\.last@gmail\.com" "https:\/\/www\.paraform\.com\/digest\/digest-abc"\} after:\d+ -in:sent -in:drafts$/);
  assert.equal(searches[0].limit, 10);
  assert.equal(await mailroomReplyThread({ ...state, mailroomConversation: null }, { mailbox: "x" }), null);
});

test("a queued Mailroom send is in flight, so the tick never re-runs it", () => {
  const request = normalizeSubmissionRequest(historyRow("req-q", "cu-q"));
  const states = [{
    candidateUserId: "cu-q",
    outbox: {
      "match:req-q": {
        status: "queued",
        transport: "mailroom-sendgrid",
        mailroomDedupeKey: "paraai-outreach:auto:match:req-q",
        requestId: "req-q",
      },
    },
  }];
  assert.deepEqual([...queuedMailroomMatchIds(states)], ["req-q"]);
  const cfg = { notBeforeMs: Date.parse("2026-09-01T00:00:00Z"), candidateRecipientNotBeforeMs: null };
  assert.equal(eligibleNewRequests([request], cfg, [], []).length, 1);
  assert.equal(eligibleNewRequests([request], cfg, states, []).length, 0);
});

test("a reply to a Mailroom email is assessed from the search, and the notifier can quote it", async () => {
  const state = {
    candidateUserId: "cu-a",
    candidateEmail: "a@example.com",
    threadId: null,
    mailroomConversation: {
      subject: "s",
      startedAt: "2026-09-28T16:00:00.000Z",
      messageIds: ["<raydar-mailroom-1@raydar.xyz>"],
      dedupeKeys: ["k1"],
    },
  };
  const assessment = await assessOutreachThread({
    state,
    config: { mailbox: "david@raydar.xyz" },
    mailroomThreadImpl: async () => ({
      id: "reply-thread",
      messages: [gmailMessage({ id: "r1", from: "a@example.com", internalDate: Date.parse("2026-09-29T00:00:00Z"), text: "Sounds great, happy to chat" })],
    }),
    mailroomBounceImpl: async () => null,
    classifyImpl: async () => ({ verdict: "OPEN", source: "test" }),
    declineImpl: async () => ({ roleIds: [] }),
  });
  assert.equal(assessment.checked, true);
  assert.equal(assessment.replied, true);
  assert.equal(assessment.mailroomReplyThreadId, "reply-thread");
  const { patch } = assessmentPatch(assessment, { state });
  assert.equal(patch.mailroomConversation.replyThreadId, "reply-thread");
  const [pending] = pendingOutreachReplies([{ ...state, ...patch }]);
  assert.equal(pending.threadId, "reply-thread");

  const bounced = await assessOutreachThread({
    state,
    config: { mailbox: "david@raydar.xyz" },
    mailroomThreadImpl: async () => ({ id: null, messages: [] }),
    mailroomBounceImpl: async () => ({ at: "2026-09-29T00:00:00Z", subject: "SendGrid bounce" }),
  });
  assert.ok(bounced.bounce);
});

// ── Mailroom delivery contract ───────────────────────────────────────────────

test("delivery enqueues once, wakes exactly its own row, and returns the Mailroom Message-ID", async () => {
  const message = {
    actionKey: "match:req-1",
    to: "c@example.com",
    subject: "Re: 1st Round - Interview Request @ Acme 🎉",
    bodyText: "text",
    bodyHtml: "<div>text</div>",
    threadId: "gmail-thread-must-not-travel",
    inReplyTo: "<raydar-mailroom-9@raydar.xyz>",
    references: "<raydar-mailroom-9@raydar.xyz>",
  };
  const sent = await instantDelivery({ message, actionKey: message.actionKey, candidateName: "C" });
  assert.equal(mailroom.enqueued.length, 1);
  const body = mailroom.enqueued[0];
  assert.equal(body.lane, "paraai-outreach-relief");
  assert.equal(body.dedupeKey, "paraai-outreach:auto:match:req-1");
  assert.equal(body.inReplyTo, "<raydar-mailroom-9@raydar.xyz>");
  assert.equal(body.references, "<raydar-mailroom-9@raydar.xyz>");
  assert.equal("threadId" in body, false);
  assert.deepEqual(mailroom.wakes, [{ senderId: "david-sg", operationKey: "paraai-outreach:auto:match:req-1" }]);
  assert.equal(sent.rfc822MessageId, "<raydar-mailroom-5000@raydar.xyz>");
  assert.equal(sent.providerMessageId, "sg-5000");

  // A retry of the same action converges on the same row: nothing is enqueued.
  const again = await instantDelivery({ message, actionKey: message.actionKey });
  assert.equal(mailroom.enqueued.length, 1);
  assert.equal(again.rfc822MessageId, sent.rfc822MessageId);
});

test("a held row returns queued, and a parked row is the one outcome that throws", async () => {
  mailroom.onWake = "hold";
  const message = { to: "c@example.com", subject: "s", bodyText: "t" };
  const queued = await instantDelivery({ message, actionKey: "match:req-h" });
  assert.equal(queued.queued, true);
  assert.equal(queued.mailroomState, "pending");
  mailroom.rows.get("paraai-outreach:auto:match:req-h").state = "review";
  await assert.rejects(
    instantDelivery({ message, actionKey: "match:req-h" }),
    (error) => error.code === "OUTREACH_MAILROOM_PARKED",
  );
  await assert.rejects(
    instantDelivery({ message: { ...message, references: null, inReplyTo: "<a@b>" }, actionKey: "x" }),
    (error) => error.code === "OUTREACH_MAILROOM_THREADING_INVALID",
  );
});

// ── End to end through processMatchRequest / processDueFollowup ─────────────

test("a brand-new conversation goes out through the Mailroom with the signature, and never through Gmail", async () => {
  const request = seedRequest("req-1", "cu-1");
  const result = await processMatchRequest(request, history(), sendOptions());
  assert.equal(result.action, "sent");
  assert.equal(result.transport, "mailroom-sendgrid");
  assert.equal(gmail.sent.length, 0, "no Gmail send");
  assert.equal(mailroom.enqueued.length, 1);
  const body = mailroom.enqueued[0];
  assert.equal(body.dedupeKey, "paraai-outreach:auto:match:req-1");
  assert.equal(body.subject, "1st Round - Interview Request @ Acme 🎉");
  assert.equal(body.inReplyTo, undefined);
  assert.match(body.html, /DAVID-SIGNATURE/);
  assert.match(body.html, /digest\/digest-abc/);
  const state = await getOutreachState("cu-1");
  assert.equal(state.threadId, null);
  assert.deepEqual(state.mailroomConversation.messageIds, ["<raydar-mailroom-5000@raydar.xyz>"]);
  assert.equal(state.matches["req-1"].transport, "mailroom-sendgrid");
  assert.equal(state.followup.ownerMatchId, "req-1");
  assert.deepEqual(paraform.marks, ["req-1"], "Paraform reached-out marker written after delivery");
});

test("a later role continues the Mailroom conversation, threaded, without a Gmail thread hunt", async () => {
  const first = seedRequest("req-1", "cu-1", { createdAt: "2026-09-28T16:00:00.000Z" });
  await processMatchRequest(first, history(), sendOptions());
  const second = seedRequest("req-2", "cu-1", { company: "Beta", createdAt: "2026-09-28T17:00:00.000Z" });
  gmail.searches = [];
  const result = await processMatchRequest(second, history(), sendOptions());
  assert.equal(result.action, "sent");
  const reply = mailroom.enqueued[1];
  assert.equal(reply.subject, "Re: 1st Round - Interview Request @ Acme 🎉");
  assert.equal(reply.inReplyTo, "<raydar-mailroom-5000@raydar.xyz>");
  assert.equal(reply.references, "<raydar-mailroom-5000@raydar.xyz>");
  assert.doesNotMatch(reply.html, /DAVID-SIGNATURE/, "a reply never repeats the signature");
  // The only Gmail search is the reply check for the intent gate.
  assert.equal(gmail.searches.length, 1);
  assert.match(gmail.searches[0], /^\{from:"cu-1@example\.com"/);
  const state = await getOutreachState("cu-1");
  assert.equal(state.mailroomConversation.messageIds.length, 2);
  assert.equal(state.followup.ownerMatchId, "req-2");
  assert.equal(gmail.sent.length, 0);
});

// 2026-10-15: Paraform refuses every teammate's request a place in David's
// digest, so they go without one, never touching matchDigest at all.
function seedTeammateRequest(id, candidateUserId, options) {
  const row = historyRow(id, candidateUserId, options);
  paraform.history.push(row);
  return normalizeSubmissionRequest(row, { own: false, key: "noah", covered: true });
}

test("a teammate's request goes out without a digest and never calls matchDigest", async () => {
  const request = seedTeammateRequest("req-t1", "cu-t");
  assert.equal(request.ownRequest, false);
  const result = await processMatchRequest(request, history(), sendOptions());
  assert.equal(result.action, "sent");
  assert.equal(result.transport, "mailroom-sendgrid");
  assert.equal(calls.filter((call) => /^matchDigest\./.test(call.proc || "")).length, 0);
  const body = mailroom.enqueued[0];
  assert.equal(body.subject, "1st Round - Interview Request @ Acme 🎉");
  assert.doesNotMatch(body.html, /digest\//);
  assert.doesNotMatch(body.html, /undefined|null/);
  const state = await getOutreachState("cu-t");
  assert.equal(state.matches["req-t1"].deliveryMode, "pending_digest_unavailable");
});

test("a teammate's second role for the same candidate continues the Mailroom conversation", async () => {
  await processMatchRequest(seedTeammateRequest("req-t1", "cu-t"), history(), sendOptions());
  const second = seedTeammateRequest("req-t2", "cu-t", { company: "Beta", createdAt: "2026-09-28T17:00:00.000Z" });
  const result = await processMatchRequest(second, history(), sendOptions());
  assert.equal(result.action, "sent");
  const reply = mailroom.enqueued[1];
  assert.equal(reply.subject, "Re: 1st Round - Interview Request @ Acme 🎉");
  assert.equal(reply.inReplyTo, "<raydar-mailroom-5000@raydar.xyz>");
  assert.match(reply.html, /Beta/);
  assert.doesNotMatch(reply.html, /digest\/|undefined/);
});

test("David's own request still takes the digest path", async () => {
  const request = seedRequest("req-own", "cu-own");
  await processMatchRequest(request, history(), sendOptions());
  assert.ok(calls.some((call) => call.proc === "matchDigest.getDigestForCandidate"));
  assert.match(mailroom.enqueued[0].html, /digest\/digest-abc/);
});

test("a conversation already open in Gmail finishes in Gmail", async () => {
  const request = seedRequest("req-g", "cu-g");
  await createOutreachState("cu-g", { candidateEmail: "cu-g@example.com" });
  const existing = await getOutreachState("cu-g");
  const digestUrl = "https://www.paraform.com/digest/digest-abc";
  gmail.threads.set("gmail-thread-1", {
    id: "gmail-thread-1",
    messages: [{
      id: "m1",
      internalDate: String(Date.parse("2026-09-20T16:00:00Z")),
      labelIds: ["SENT"],
      payload: {
        mimeType: "text/plain",
        headers: [
          header("From", "David Phillips <david@raydar.xyz>"),
          header("Subject", "1st Round - Interview Request @ Old 🎉"),
          header("Message-ID", "<CAold@mail.gmail.com>"),
        ],
        body: { data: Buffer.from(`See ${digestUrl}`, "utf8").toString("base64url") },
      },
    }],
  });
  await saveOutreachState({
    ...existing,
    threadId: "gmail-thread-1",
    threadSubject: "1st Round - Interview Request @ Old 🎉",
    firstOutboundAt: "2026-09-20T16:00:00.000Z",
    digestUrl,
  }, existing.revision);
  const result = await processMatchRequest(request, history(), sendOptions());
  assert.equal(result.action, "sent");
  assert.equal(result.transport, "gmail");
  assert.equal(mailroom.enqueued.length, 0, "the Mailroom is not used");
  assert.equal(gmail.sent.length, 1);
  assert.equal(gmail.sent[0].threadId, "gmail-thread-1");
  const state = await getOutreachState("cu-g");
  assert.equal(state.mailroomConversation, null);
  assert.equal(state.threadId, "gmail-thread-1");
});

test("while the lane is not ready (David's Hub rollback), new conversations start in Gmail", async () => {
  mailroom.lane.enabled = false;
  const request = seedRequest("req-r", "cu-r");
  const result = await processMatchRequest(request, history(), sendOptions());
  assert.equal(result.transport, "gmail");
  assert.equal(mailroom.enqueued.length, 0);
  assert.equal(gmail.sent.length, 1);
  assert.equal(gmail.sent[0].threadId, undefined);
});

test("PARAAI_OUTREACH_TRANSPORT=gmail keeps every send on Gmail without asking the Mailroom", async () => {
  const request = seedRequest("req-env", "cu-env");
  const result = await processMatchRequest(request, history(), sendOptions({ config: { ...config, transport: "gmail" } }));
  assert.equal(result.transport, "gmail");
  assert.equal(calls.filter((call) => call.kind === "mailroom").length, 0);
});

test("a send the Mailroom holds is queued, skipped by eligibility, and finished by the reconcile pass", async () => {
  mailroom.onWake = "hold";
  const request = seedRequest("req-n", "cu-n");
  const result = await processMatchRequest(request, history(), sendOptions());
  assert.equal(result.action, "queued");
  let state = await getOutreachState("cu-n");
  assert.equal(state.outbox["match:req-n"].status, "queued");
  assert.equal(state.matches?.["req-n"], undefined);
  assert.deepEqual(paraform.marks, [], "no reached-out marker before the email leaves");
  const cfg = { ...config, notBeforeMs: Date.parse("2026-09-01T00:00:00Z") };
  assert.equal(eligibleNewRequests(history(), cfg, [state], []).length, 0);

  // Still pending: the pass reports and changes nothing.
  let passes = await reconcileQueuedMailroomMatches({ history: history(), states: [state], config });
  assert.deepEqual(passes.map((row) => row.action), ["queued"]);

  // 05:00 opens the window and the row leaves.
  const row = mailroom.rows.get("paraai-outreach:auto:match:req-n");
  Object.assign(row, { state: "sent", sent_at: "2026-09-29T12:00:05.000Z", provider_message_id: "sg-n" });
  passes = await reconcileQueuedMailroomMatches({ history: history(), states: [state], config });
  assert.deepEqual(passes.map((row) => row.action), ["sent"]);
  state = await getOutreachState("cu-n");
  assert.equal(state.matches["req-n"].sentAt, "2026-09-29T12:00:05.000Z");
  assert.equal(state.outbox["match:req-n"].status, "delivered");
  assert.equal(state.mailroomConversation.messageIds[0], row.rfc822_message_id);
  assert.equal(state.followup.dueAt, "2026-10-01T12:00:05.000Z");
  assert.deepEqual(paraform.marks, ["req-n"]);
  assert.equal(mailroom.enqueued.length, 1, "never enqueued twice");
});

test("a claimed Mailroom action is never finished on Gmail, even if the lane goes down", async () => {
  const request = seedRequest("req-c", "cu-c");
  // First attempt: the Mailroom is unreachable after the claim.
  const unreachable = async () => { const error = new Error("down"); error.code = "OUTREACH_MAILROOM_UNREACHABLE"; throw error; };
  await assert.rejects(
    processMatchRequest(request, history(), sendOptions({ mailroomDeliveryImpl: unreachable })),
    (error) => error.code === "OUTREACH_MAILROOM_RETRY",
  );
  let state = await getOutreachState("cu-c");
  assert.equal(state.outbox["match:req-c"].status, "claimed");
  assert.equal(state.outbox["match:req-c"].transport, "mailroom-sendgrid");
  // The lane is then disabled: the retry waits instead of switching to Gmail.
  mailroom.lane.enabled = false;
  resetMailroomOutreachLaneCache();
  await assert.rejects(
    processMatchRequest(request, history(), sendOptions()),
    (error) => error.code === "OUTREACH_MAILROOM_RETRY",
  );
  assert.equal(gmail.sent.length, 0);
  // Back up: the same key is used and the email goes once.
  mailroom.lane.enabled = true;
  resetMailroomOutreachLaneCache();
  const result = await processMatchRequest(request, history(), sendOptions());
  assert.equal(result.action, "sent");
  assert.equal(mailroom.enqueued.length, 1);
  state = await getOutreachState("cu-c");
  assert.equal(state.matches["req-c"].transport, "mailroom-sendgrid");
});

test("a Mailroom nudge replies on the conversation, but only inside the window and never after a reply", async () => {
  const request = seedRequest("req-f", "cu-f");
  await processMatchRequest(request, history(), sendOptions());
  const dueAt = Date.parse((await getOutreachState("cu-f")).followup.dueAt);

  // Due (at 11:00 Pacific on 09-30), but it is now 19:45 Pacific: the
  // Mailroom window is closed, so nothing is read or sent.
  const evening = Date.parse("2026-10-01T02:45:00Z");
  assert.ok(evening > dueAt);
  gmail.searches = [];
  const closed = await processDueFollowup("cu-f", { config, now: evening, mailroomDeliveryImpl: instantDelivery });
  assert.equal(closed.action, "mailroom_window_closed");
  assert.equal(mailroom.enqueued.length, 1);
  assert.equal(gmail.searches.length, 0, "no reply read while the window is closed");

  // 09:00 Pacific the next morning with no reply: one threaded nudge.
  const morning = Date.parse("2026-10-01T16:00:00Z");
  gmail.searchResults = [];
  const sent = await processDueFollowup("cu-f", { contactImpl: async () => "clear", config, now: morning, mailroomDeliveryImpl: instantDelivery });
  assert.equal(sent.action, "sent");
  const nudge = mailroom.enqueued[1];
  assert.equal(nudge.dedupeKey, "paraai-outreach:auto:followup:req-f:1");
  assert.equal(nudge.inReplyTo, "<raydar-mailroom-5000@raydar.xyz>");
  assert.equal(nudge.subject, "Re: 1st Round - Interview Request @ Acme 🎉");
  let state = await getOutreachState("cu-f");
  assert.equal(state.followup.number, 2);
  assert.equal(state.mailroomConversation.messageIds.length, 2);

  // The candidate replies before nudge two: the ladder stops, nothing is enqueued.
  gmail.searchResults = ["reply-thread"];
  gmail.threads.set("reply-thread", {
    id: "reply-thread",
    messages: [gmailMessage({
      id: "r1",
      from: "Candidate <cu-f@example.com>",
      internalDate: Date.parse("2026-10-01T00:00:00Z"),
      inReplyTo: "<raydar-mailroom-5001@raydar.xyz>",
    })],
  });
  const later = Date.parse("2026-10-02T17:00:00Z");
  const stopped = await processDueFollowup("cu-f", { config, now: later, mailroomDeliveryImpl: instantDelivery });
  assert.equal(stopped.action, "stopped_on_reply");
  assert.equal(mailroom.enqueued.length, 2);
  state = await getOutreachState("cu-f");
  assert.equal(state.followup, null);
  assert.equal(state.mailroomConversation.replyThreadId, "reply-thread");
});

test("a Mailroom bounce stops the ladder and holds the next role until the address changes", async () => {
  const request = seedRequest("req-b", "cu-b");
  await processMatchRequest(request, history(), sendOptions());
  mailroom.rows.get("paraai-outreach:auto:match:req-b").deliveryEvents = [
    { event_type: "bounce", reason: "550 5.1.1 user unknown", occurred_at: "2026-09-28T18:00:10Z" },
  ];
  const result = await processDueFollowup("cu-b", {
    config,
    now: Date.parse("2026-09-30T18:00:00Z"),
    mailroomDeliveryImpl: instantDelivery,
  });
  assert.equal(result.action, "stopped_on_bounce");
  const state = await getOutreachState("cu-b");
  assert.equal(state.followup, null);
  assert.equal(state.bounce.address, "cu-b@example.com");
  const next = seedRequest("req-b2", "cu-b", { company: "Beta", createdAt: "2026-09-28T17:00:00.000Z" });
  await assert.rejects(
    processMatchRequest(next, history(), sendOptions()),
    (error) => error.code === "OUTREACH_EMAIL_BOUNCED",
  );
  assert.equal(mailroom.enqueued.length, 1);
});

// ── Review regressions (2026-09-28) ──────────────────────────────────────────

test("a conversation started for a LATER request keeps the subject that went out, so it can be replied on", async () => {
  // An earlier request exists in Paraform but was never emailed (ordinal 2).
  seedRequest("req-old", "cu-l", { company: "Old", createdAt: "2026-09-27T16:00:00.000Z" });
  const request = seedRequest("req-new", "cu-l", { company: "Acme", createdAt: "2026-09-28T16:00:00.000Z" });
  await processMatchRequest(request, history(), sendOptions());
  let state = await getOutreachState("cu-l");
  assert.equal(mailroom.enqueued[0].subject, "1st Round - Interview Request @ Acme 🎉");
  assert.equal(state.mailroomConversation.subject, "1st Round - Interview Request @ Acme 🎉");
  assert.equal(state.threadSubject, "1st Round - Interview Request @ Acme 🎉");
  // Its nudge replies on it instead of failing every tick.
  const nudged = await processDueFollowup("cu-l", {
    contactImpl: async () => "clear",
    config,
    now: Date.parse("2026-10-01T16:00:00Z"),
    mailroomDeliveryImpl: instantDelivery,
  });
  assert.equal(nudged.action, "sent");
  assert.equal(mailroom.enqueued[1].subject, "Re: 1st Round - Interview Request @ Acme 🎉");
});

test("a parked or unanchored Mailroom nudge stops its ladder instead of holding a slot", async () => {
  const request = seedRequest("req-p", "cu-p");
  await processMatchRequest(request, history(), sendOptions());
  let state = await getOutreachState("cu-p");
  state = await saveOutreachState({
    ...state,
    outbox: {
      ...state.outbox,
      "followup:req-p:1": {
        status: "uncertain",
        transport: "mailroom-sendgrid",
        mailroomDedupeKey: "paraai-outreach:auto:followup:req-p:1",
      },
    },
  }, state.revision);
  const parked = await processDueFollowup("cu-p", { config, now: Date.parse("2026-10-01T16:00:00Z"), mailroomDeliveryImpl: instantDelivery });
  assert.equal(parked.action, "mailroom_parked");
  assert.equal((await getOutreachState("cu-p")).followup, null);

  const other = seedRequest("req-u", "cu-u");
  await processMatchRequest(other, history(), sendOptions());
  state = await getOutreachState("cu-u");
  await saveOutreachState({ ...state, mailroomConversation: { ...state.mailroomConversation, messageIds: [] } }, state.revision);
  const unanchored = await processDueFollowup("cu-u", { config, now: Date.parse("2026-10-01T16:00:00Z"), mailroomDeliveryImpl: instantDelivery });
  assert.equal(unanchored.action, "canceled_no_conversation");
  assert.equal((await getOutreachState("cu-u")).followup, null);
});

test("an operator bundle refuses a request whose single send is still queued", async () => {
  mailroom.onWake = "hold";
  const premark = (id) => normalizeSubmissionRequest({
    ...historyRow(id, "cu-bundle"),
    recipient_types: ["RECRUITER", "CANDIDATE"],
    reached_out_to_candidate: true,
    reached_out_to_candidate_at: "2026-09-28T16:00:10.000Z",
  });
  paraform.history.push(historyRow("req-ba", "cu-bundle"), historyRow("req-bb", "cu-bundle"));
  const queued = await processMatchRequest(normalizeSubmissionRequest(historyRow("req-ba", "cu-bundle")), history(), sendOptions());
  assert.equal(queued.action, "queued");
  await assert.rejects(
    processMatchRequestBundleViaMailroom([premark("req-ba"), premark("req-bb")], history(), {
      config,
      contactOverride: { email: "cu-bundle@example.com" },
      deliveryImpl: async () => { throw new Error("bundle must not send"); },
    }),
    (error) => error.code === "OUTREACH_ALREADY_IN_FLIGHT",
  );
});

test("while one role is queued, the candidate's other roles wait, and the Gmail thread is kept until delivery", async () => {
  mailroom.onWake = "hold";
  await createOutreachState("cu-w", { candidateEmail: "cu-w@example.com" });
  let state = await getOutreachState("cu-w");
  await saveOutreachState({ ...state, threadId: "old-gmail-thread-without-digest" }, state.revision);
  gmail.threads.set("old-gmail-thread-without-digest", { id: "old-gmail-thread-without-digest", messages: [] });
  const first = seedRequest("req-w1", "cu-w");
  const second = seedRequest("req-w2", "cu-w", { company: "Beta", createdAt: "2026-09-28T17:00:00.000Z" });
  const result = await processMatchRequest(first, history(), sendOptions());
  assert.equal(result.action, "queued");
  state = await getOutreachState("cu-w");
  assert.equal(state.threadId, "old-gmail-thread-without-digest", "kept until the Mailroom send is delivered");
  assert.deepEqual([...queuedMailroomCandidateIds([state])], ["cu-w"]);
  const cfg = { ...config, notBeforeMs: Date.parse("2026-09-01T00:00:00Z") };
  assert.deepEqual(eligibleNewRequests(history(), cfg, [state], []).map((row) => row.id), []);
  assert.ok(second);
});

test("a Mailroom blip never moves a live Mailroom conversation to Gmail; a deliberate switch-off does", async () => {
  const first = seedRequest("req-m1", "cu-m");
  await processMatchRequest(first, history(), sendOptions());
  const second = seedRequest("req-m2", "cu-m", { company: "Beta", createdAt: "2026-09-28T17:00:00.000Z" });
  const blip = async () => ({ ready: false, reason: "OUTREACH_MAILROOM_UNREACHABLE", transient: true });
  await assert.rejects(
    processMatchRequest(second, history(), sendOptions({ mailroomReadyImpl: blip })),
    (error) => error.code === "OUTREACH_MAILROOM_RETRY",
  );
  assert.equal(gmail.sent.length, 0);
  const switchedOff = async () => ({ ready: false, reason: "lane_disabled" });
  const moved = await processMatchRequest(second, history(), sendOptions({ mailroomReadyImpl: switchedOff }));
  assert.equal(moved.transport, "gmail");
  assert.equal(gmail.sent.length, 1);
});

test("a review draft is refused while the conversation lives in the Mailroom", async () => {
  const first = seedRequest("req-d1", "cu-d");
  await processMatchRequest(first, history(), sendOptions());
  const second = seedRequest("req-d2", "cu-d", { company: "Beta", createdAt: "2026-09-28T17:00:00.000Z" });
  await assert.rejects(
    processMatchRequest(second, history(), { mode: "draft", config }),
    (error) => error.code === "OUTREACH_DRAFT_UNAVAILABLE_MAILROOM",
  );
  assert.equal((await getOutreachState("cu-d")).threadId, null);
});

test("a nudge claimed but never enqueued re-runs its window and reply checks", async () => {
  const request = seedRequest("req-k", "cu-k");
  await processMatchRequest(request, history(), sendOptions());
  let state = await getOutreachState("cu-k");
  await saveOutreachState({
    ...state,
    outbox: {
      ...state.outbox,
      "followup:req-k:1": {
        status: "claimed",
        transport: "mailroom-sendgrid",
        mailroomDedupeKey: "paraai-outreach:auto:followup:req-k:1",
      },
    },
  }, state.revision);
  // 23:00 Pacific: no row exists, so this is not in flight and the window rules.
  const late = await processDueFollowup("cu-k", { config, now: Date.parse("2026-10-01T06:00:00Z"), mailroomDeliveryImpl: instantDelivery });
  assert.equal(late.action, "mailroom_window_closed");
  assert.equal(mailroom.enqueued.length, 1);
});

test("a definite Mailroom refusal releases the claim, and the next attempt can go through Gmail", async () => {
  const request = seedRequest("req-x", "cu-x");
  // Readiness said yes, but the lane was switched off before the enqueue.
  const ready = async () => ({ ready: true, reason: null });
  mailroom.lane.enabled = false;
  await assert.rejects(
    processMatchRequest(request, history(), sendOptions({ mailroomReadyImpl: ready })),
    (error) => error.code === "OUTREACH_MAILROOM_REFUSED",
  );
  let state = await getOutreachState("cu-x");
  assert.equal(state.outbox["match:req-x"].status, "released");
  assert.equal(mailroom.rows.size, 0);
  const result = await processMatchRequest(request, history(), sendOptions());
  assert.equal(result.transport, "gmail");
  assert.equal(gmail.sent.length, 1);
});

test("a bounce recorded for an address the candidate has replaced is ignored", async () => {
  const { mailroomConversationBounce } = await import("../api/paraai/_lib/outreach.mjs");
  const state = {
    candidateEmail: "new@example.com",
    mailroomConversation: { dedupeKeys: ["k-old"] },
  };
  const statusImpl = async () => ({
    found: true,
    to_email: "old@example.com",
    deliveryEvents: [{ event_type: "bounce", reason: "550" }],
  });
  assert.equal(await mailroomConversationBounce(state, { statusImpl }), null);
  assert.ok(await mailroomConversationBounce({ ...state, candidateEmail: "old@example.com" }, { statusImpl }));
});

// ── Re-review regressions (2026-09-28) ───────────────────────────────────────

test("two roles admitted in the same tick: the second waits for the first's Mailroom conversation", async () => {
  mailroom.onWake = "hold";
  const first = seedRequest("req-s1", "cu-s");
  const second = seedRequest("req-s2", "cu-s", { company: "Beta", createdAt: "2026-09-28T17:00:00.000Z" });
  assert.equal((await processMatchRequest(first, history(), sendOptions())).action, "queued");
  await assert.rejects(
    processMatchRequest(second, history(), sendOptions()),
    (error) => error.code === "OUTREACH_MAILROOM_RETRY",
  );
  assert.equal(mailroom.enqueued.length, 1, "the second role opened no conversation of its own");
});

test("a stale queued row stops holding the candidate's other roles after 12 hours", async () => {
  const { openMailroomMatch } = await import("../api/paraai/_lib/outreach.mjs");
  const now = Date.parse("2026-09-29T12:00:00Z");
  const state = {
    candidateUserId: "cu-z",
    outbox: {
      "match:a": {
        status: "queued",
        transport: "mailroom-sendgrid",
        mailroomDedupeKey: "k",
        requestId: "a",
        queuedAt: "2026-09-29T02:00:00Z",
      },
    },
  };
  assert.deepEqual(openMailroomMatch(state, { now }), { requestId: "a", status: "queued" });
  assert.equal(openMailroomMatch(state, { now, excludeRequestId: "a" }), null);
  assert.equal(openMailroomMatch(state, { now: now + 13 * 60 * 60 * 1000 }), null);
  assert.equal(queuedMailroomCandidateIds([state], { now: now + 13 * 60 * 60 * 1000 }).size, 0);
});

test("a refused Mailroom key is a definite answer, not a blip", async () => {
  const cfg = { base: MAILROOM_BASE, key: "bad", lane: "paraai-outreach-relief", configured: true };
  const unauthorized = async () => jsonResponse(401, { error: "unauthorized" });
  const result = await mailroomOutreachLaneReady({ config: cfg, fetchImpl: unauthorized });
  assert.equal(result.ready, false);
  assert.equal(result.transient, undefined);
});

test("a claim that never reached the Mailroom is released when the lane is off, and the role goes by Gmail", async () => {
  const request = seedRequest("req-rel", "cu-rel");
  const unreachable = async () => { const error = new Error("down"); error.code = "OUTREACH_MAILROOM_UNREACHABLE"; throw error; };
  await assert.rejects(
    processMatchRequest(request, history(), sendOptions({ mailroomDeliveryImpl: unreachable })),
    (error) => error.code === "OUTREACH_MAILROOM_RETRY",
  );
  let state = await getOutreachState("cu-rel");
  // Age the claim past the in-flight guard, then switch the lane off.
  await saveOutreachState({
    ...state,
    outbox: {
      ...state.outbox,
      "match:req-rel": { ...state.outbox["match:req-rel"], claimedAt: "2026-09-28T00:00:00.000Z" },
    },
  }, state.revision);
  mailroom.lane.enabled = false;
  resetMailroomOutreachLaneCache();
  const result = await processMatchRequest(request, history(), sendOptions());
  assert.equal(result.transport, "gmail");
  assert.equal(gmail.sent.length, 1);
  assert.equal(mailroom.enqueued.length, 0);
  state = await getOutreachState("cu-rel");
  assert.ok(state.journal.some((entry) => entry.event === "mailroom_claim_released"));
  assert.equal(state.matches["req-rel"].transport, "gmail");
});

test("an operator action refused for a Mailroom conversation never overwrites the request's hold", async () => {
  const { handleOutreachFailure } = await import("../api/paraai/_lib/outreach.mjs");
  const { listOutreachExceptions } = await import("../api/paraai/_lib/outreach-store.mjs");
  const request = normalizeSubmissionRequest(historyRow("req-op", "cu-op"));
  for (const code of ["OUTREACH_MAILROOM_CLAIM_OPEN", "OUTREACH_DRAFT_UNAVAILABLE_MAILROOM"]) {
    const error = new Error(code);
    error.code = code;
    assert.equal(await handleOutreachFailure(error, request, { config }), undefined);
  }
  assert.equal((await listOutreachExceptions()).filter((row) => row.requestId === "req-op").length, 0);
});

// ── Recipient scope (INCIDENT 2026-09-28/29) ─────────────────────────────────
// The lane was armed with recipient_pattern "__disabled__", read ready, and the
// Mailroom refused every new conversation (ENQUEUE_RECIPIENT_OUT_OF_SCOPE) for
// 18 hours while each request retried quietly.

async function withSlack(fn) {
  process.env.SLACK_WEBHOOK_URL = SLACK_WEBHOOK;
  try { return await fn(); } finally { delete process.env.SLACK_WEBHOOK_URL; }
}

test("a lane is ready only when its recipient pattern is exactly %", async () => {
  const lanes = (lane) => async () => jsonResponse(200, { ok: true, lanes: [lane] });
  const base = { id: "paraai-outreach-relief", sender_id: "david-sg", enabled: true, transport: "sendgrid", sender_status: "active", sendgrid_threading_enabled: true, recipient_pattern: "%", revision: 63 };
  const cfg = { base: MAILROOM_BASE, key: "k", lane: "paraai-outreach-relief", configured: true };
  const check = async (lane) => {
    resetMailroomOutreachLaneCache();
    return mailroomOutreachLaneReady({ config: cfg, fetchImpl: lanes(lane) });
  };
  assert.deepEqual(
    await check({ ...base, recipient_pattern: "__disabled__", revision: 62 }),
    { ready: false, reason: "recipient_scope_narrowed", laneRevision: 62 },
  );
  assert.equal((await check({ ...base, recipient_pattern: "%@raydar.xyz" })).reason, "recipient_scope_narrowed");
  assert.equal((await check({ ...base, recipient_pattern: " %" })).reason, "recipient_scope_narrowed");
  assert.equal((await check({ ...base, recipient_pattern: "" })).reason, "recipient_scope_narrowed");
  const { recipient_pattern: _omitted, ...noPattern } = base;
  assert.equal((await check(noPattern)).reason, "recipient_scope_unknown");
  // A switched-off lane keeps its own reason: that is the deliberate rollback.
  assert.equal((await check({ ...base, enabled: false, recipient_pattern: "__disabled__" })).reason, "lane_disabled");
  // A definite answer, cached like lane_disabled, never a transient blip.
  assert.equal((await check({ ...base, recipient_pattern: "__disabled__" })).transient, undefined);
});

test("an armed lane with a narrowed pattern sends new conversations by Gmail and pages once per lane revision", async () => {
  mailroom.lane.recipient_pattern = "__disabled__";
  await withSlack(async () => {
    const first = await processMatchRequest(seedRequest("req-s1", "cu-s1"), history(), sendOptions());
    const second = await processMatchRequest(seedRequest("req-s2", "cu-s2"), history(), sendOptions());
    assert.equal(first.transport, "gmail");
    assert.equal(second.transport, "gmail");
    assert.equal(mailroom.enqueued.length, 0, "the Mailroom is never asked to take an out-of-scope send");
    assert.equal(gmail.sent.length, 2);
    assert.equal(slack.length, 1, "one line for the lane, not one per request");
    assert.match(slack[0], /paraai-outreach-relief \(revision 63\) is switched on, but its recipient pattern is not "%"/);
    assert.match(slack[0], /through Gmail until the lane's recipient pattern is set back to "%"; live Mailroom conversations and their nudges wait/);
    // Someone changes the lane (the revision moves) but leaves it narrowed:
    // that configuration pages again.
    mailroom.lane.revision = 64;
    resetMailroomOutreachLaneCache();
    await processMatchRequest(seedRequest("req-s3", "cu-s3"), history(), sendOptions());
    assert.equal(slack.length, 2);
    assert.match(slack[1], /revision 64/);
  });
});

test("an out-of-scope refusal pages once per lane revision instead of once per request, and is on outreach health", async () => {
  const { handleOutreachFailure, outreachHealth } = await import("../api/paraai/_lib/outreach.mjs");
  const { listOutreachExceptions } = await import("../api/paraai/_lib/outreach-store.mjs");
  // The lane readiness answer was cached as ready; the pattern was narrowed
  // after it (the 60-second race the readiness check alone cannot close).
  const staleReady = async () => ({ ready: true, reason: null, senderId: "david-sg", laneRevision: 63 });
  mailroom.lane.recipient_pattern = "__disabled__";
  await withSlack(async () => {
    for (const [id, candidate] of [["req-o1", "cu-o1"], ["req-o2", "cu-o2"]]) {
      const request = seedRequest(id, candidate);
      const error = await processMatchRequest(request, history(), sendOptions({ mailroomReadyImpl: staleReady }))
        .then(() => null, (caught) => caught);
      assert.equal(error?.code, "OUTREACH_MAILROOM_REFUSED");
      await handleOutreachFailure(error, request, { config });
    }
  });
  assert.equal(mailroom.rows.size, 0);
  assert.equal(slack.length, 1, "no per-request refusal lines, one lane line");
  assert.match(slack[0], /refused a candidate as outside the recipient scope of lane paraai-outreach-relief \(revision 63\)/);
  assert.match(slack[0], /through Gmail until/);
  const held = (await listOutreachExceptions()).filter((row) => row.code === "OUTREACH_MAILROOM_REFUSED");
  assert.equal(held.length, 2, "each request still keeps its own retryable exception");

  const health = await outreachHealth({ config });
  assert.equal(health.mailroomLane.reason, "recipient_scope_narrowed");
  assert.equal(health.mailroomScopeRefusal.lane, "paraai-outreach-relief");
  assert.equal(health.mailroomScopeRefusal.laneRevision, 63);
  assert.equal(health.mailroomScopeRefusal.refusals, 2);
  assert.equal(health.mailroomScopeRefusal.lastRequestId, "req-o2");
  assert.equal(health.mailroomScopeRefusal.laneReasonAfter, "recipient_scope_narrowed");
  assert.equal(health.mailroomScopeRefusal.current, true);

  // The refusal dropped the stale answer: the retry reads the lane afresh and
  // goes out through Gmail without asking the Mailroom again.
  const enqueuedBefore = mailroom.enqueued.length;
  const retried = await processMatchRequest(normalizeSubmissionRequest(historyRow("req-o1", "cu-o1")), history(), sendOptions());
  assert.equal(retried.transport, "gmail");
  assert.equal(mailroom.enqueued.length, enqueuedBefore);

  // Fixed: the pattern is back to "%" at a new revision, so the old refusal
  // is no longer current and the lane reads ready.
  mailroom.lane.recipient_pattern = "%";
  mailroom.lane.revision = 64;
  resetMailroomOutreachLaneCache();
  const fixed = await outreachHealth({ config });
  assert.equal(fixed.mailroomLane.ready, true);
  assert.equal(fixed.mailroomScopeRefusal.current, false);
});

test("any other Mailroom refusal keeps its per-request line", async () => {
  const { handleOutreachFailure } = await import("../api/paraai/_lib/outreach.mjs");
  const ready = async () => ({ ready: true, reason: null, laneRevision: 63 });
  mailroom.lane.enabled = false;
  await withSlack(async () => {
    const request = seedRequest("req-dis", "cu-dis");
    const error = await processMatchRequest(request, history(), sendOptions({ mailroomReadyImpl: ready }))
      .then(() => null, (caught) => caught);
    assert.equal(error?.code, "OUTREACH_MAILROOM_REFUSED");
    await handleOutreachFailure(error, request, { config });
  });
  assert.equal(slack.length, 1);
  assert.match(slack[0], /the Mailroom refused Software Engineer @ Acme/);
});

test("an out-of-scope refusal of a nudge stops its ladder and pages the lane once", async () => {
  const request = seedRequest("req-fs", "cu-fs");
  await processMatchRequest(request, history(), sendOptions());
  const state = await getOutreachState("cu-fs");
  await saveOutreachState({ ...state, followup: { ...state.followup, dueAt: "2026-09-30T17:00:00.000Z" } }, state.revision);
  mailroom.lane.recipient_pattern = "__disabled__";
  // Stale for the routing read only; the page then reads the real lane.
  let routed = false;
  const staleOnce = async () => {
    if (routed) return mailroomOutreachLaneReady();
    routed = true;
    return { ready: true, reason: null, senderId: "david-sg", laneRevision: 63 };
  };
  const result = await withSlack(() => processDueFollowup("cu-fs", {
    contactImpl: async () => "clear",
    config,
    // 10:00 Pacific, inside the dispatch window.
    now: Date.parse("2026-09-30T17:00:00Z"),
    mailroomReadyImpl: staleOnce,
    mailroomDeliveryImpl: instantDelivery,
  }));
  assert.equal(result.action, "canceled_mailroom_refused");
  assert.equal(slack.length, 1);
  assert.match(slack[0], /outside the recipient scope of lane paraai-outreach-relief \(revision 63\)/);
  assert.match(slack[0], /through Gmail until the lane's recipient pattern is set back to "%"/);
});

test("the scope detector and page copy cover every lane answer", async () => {
  const {
    mailroomScopeAlertCopy,
    mailroomScopeRefusal,
  } = await import("../api/paraai/_lib/outreach.mjs");
  const wrapped = new Error("Mailroom refused the send and holds no row; nothing was sent (ENQUEUE_RECIPIENT_OUT_OF_SCOPE)");
  wrapped.code = "OUTREACH_MAILROOM_REFUSED";
  wrapped.cause = { code: "OUTREACH_MAILROOM_REFUSED", detail: "ENQUEUE_RECIPIENT_OUT_OF_SCOPE" };
  assert.equal(mailroomScopeRefusal(wrapped), true);
  assert.equal(mailroomScopeRefusal({ code: "OUTREACH_MAILROOM_REFUSED", detail: "ENQUEUE_RECIPIENT_OUT_OF_SCOPE" }), true);
  assert.equal(mailroomScopeRefusal({ code: "OUTREACH_MAILROOM_REFUSED", detail: "ENQUEUE_LANE_DISABLED" }), false);
  assert.equal(mailroomScopeRefusal(null), false);

  const laneId = "paraai-outreach-relief";
  assert.match(
    mailroomScopeAlertCopy({ laneId, refused: true, lane: { ready: true, laneRevision: 63 } }),
    /reads open \("%"\), so these sends keep retrying on the Mailroom/,
  );
  assert.match(
    mailroomScopeAlertCopy({ laneId, refused: true, lane: { ready: false, reason: "lanes_unreadable", transient: true } }),
    /could not be read to confirm/,
  );
  assert.match(
    mailroomScopeAlertCopy({ laneId, refused: true, lane: { ready: false, reason: "lane_disabled", laneRevision: 64 } }),
    /now reads not ready \(lane_disabled\)/,
  );
  assert.match(
    mailroomScopeAlertCopy({ laneId, refused: false, lane: { ready: false, reason: "recipient_scope_unknown", laneRevision: 63 } }),
    /did not report its recipient pattern/,
  );
});

test("a live Mailroom conversation waits on a narrowed lane instead of moving to Gmail, then continues threaded", async () => {
  await processMatchRequest(seedRequest("req-lv1", "cu-lv"), history(), sendOptions());
  assert.equal(mailroom.enqueued.length, 1);
  mailroom.lane.recipient_pattern = "__disabled__";
  mailroom.lane.revision = 64;
  resetMailroomOutreachLaneCache();
  const second = seedRequest("req-lv2", "cu-lv", { company: "Beta", createdAt: "2026-09-28T17:00:00.000Z" });
  await withSlack(async () => {
    await assert.rejects(
      processMatchRequest(second, history(), sendOptions()),
      (error) => error.code === "OUTREACH_MAILROOM_RETRY" && /recipient scope is not open/.test(error.message),
    );
  });
  assert.equal(gmail.sent.length, 0, "replies on the SendGrid thread stay watched");
  assert.equal(mailroom.enqueued.length, 1);
  assert.equal(slack.length, 1, "the lane still pages");
  let state = await getOutreachState("cu-lv");
  assert.ok(state.mailroomConversation, "the Mailroom conversation is kept");
  // Fixed: the waiting role continues on the same Mailroom conversation.
  mailroom.lane.recipient_pattern = "%";
  mailroom.lane.revision = 65;
  resetMailroomOutreachLaneCache();
  await processMatchRequest(second, history(), sendOptions());
  assert.equal(gmail.sent.length, 0);
  assert.equal(mailroom.enqueued.length, 2);
  assert.ok(mailroom.enqueued[1].inReplyTo, "threaded onto the earlier Mailroom email");
});

test("a failing Slack is tried at most once per 15 minutes, and the page is not lost", async () => {
  mailroom.lane.recipient_pattern = "__disabled__";
  slackFailing = true;
  await withSlack(async () => {
    await processMatchRequest(seedRequest("req-sf1", "cu-sf1"), history(), sendOptions());
    await processMatchRequest(seedRequest("req-sf2", "cu-sf2"), history(), sendOptions());
  });
  assert.equal(gmail.sent.length, 2, "both still go out through Gmail");
  assert.equal(slack.length, 1, "one attempt, not one per request");
  const alertKeys = () => [...kv.keys()].filter((key) => key.startsWith("paraai:outreach:exception-alert:"));
  assert.equal(alertKeys().length, 1, "only the 15-minute attempt key is held; the page itself was released");
  // Fifteen minutes later (the attempt key expires) with Slack back: it pages.
  for (const key of alertKeys()) kv.delete(key);
  slackFailing = false;
  await withSlack(() => processMatchRequest(seedRequest("req-sf3", "cu-sf3"), history(), sendOptions()));
  assert.equal(slack.length, 2);
  assert.match(slack[1], /recipient pattern is not "%"/);
});

test("a nudge on a narrowed lane waits, and the lane pages", async () => {
  await processMatchRequest(seedRequest("req-nw", "cu-nw"), history(), sendOptions());
  const state = await getOutreachState("cu-nw");
  await saveOutreachState({ ...state, followup: { ...state.followup, dueAt: "2026-09-30T17:00:00.000Z" } }, state.revision);
  mailroom.lane.recipient_pattern = "__disabled__";
  resetMailroomOutreachLaneCache();
  const result = await withSlack(() => processDueFollowup("cu-nw", {
    config: { ...config, transport: "gmail" },
    now: Date.parse("2026-09-30T17:00:00Z"),
    mailroomDeliveryImpl: instantDelivery,
  }));
  assert.equal(result.action, "mailroom_unavailable");
  assert.equal(result.reason, "recipient_scope_narrowed");
  assert.equal(mailroom.enqueued.length, 1);
  assert.equal(slack.length, 1);
  assert.match(slack[0], /is switched on, but its recipient pattern is not "%"/);
});

test("a refusal whose lane was reconfigured and reopened since routing is not charged to the new revision", async () => {
  const { noteMailroomRecipientScope } = await import("../api/paraai/_lib/outreach.mjs");
  const { getMailroomScopeRefusal } = await import("../api/paraai/_lib/outreach-store.mjs");
  mailroom.lane.revision = 64; // routed under 62; narrowed at 63; reopened at 64
  const result = await withSlack(() => noteMailroomRecipientScope({ source: "match", requestId: "req-sup", routedRevision: 62 }));
  assert.equal(result.superseded, true);
  assert.equal(slack.length, 0);
  assert.equal(await getMailroomScopeRefusal(), null);
});

test("outreach health: a refusal stops being current after 30 minutes, and without the Mailroom transport it is judged by age alone", async () => {
  const { outreachHealth } = await import("../api/paraai/_lib/outreach.mjs");
  const key = "paraai:outreach:mailroom-scope-refusal";
  const write = (minutesAgo) => kv.set(key, JSON.stringify({
    version: 1,
    lane: "paraai-outreach-relief",
    laneRevision: 63,
    firstAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    lastAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    refusals: 3,
    lastSource: "match",
    lastRequestId: "req-h",
    laneReasonAfter: "ready",
  }));
  write(5);
  assert.equal((await outreachHealth({ config })).mailroomScopeRefusal.current, true);
  write(31);
  assert.equal((await outreachHealth({ config })).mailroomScopeRefusal.current, false);
  write(5);
  const gmailOnly = await outreachHealth({ config: { ...config, transport: "gmail" } });
  assert.equal(gmailOnly.mailroomLane, null);
  assert.equal(gmailOnly.mailroomScopeRefusal.current, true);
});

// ── Rating-protected subs (2026-11-04) ───────────────────────────────────────
const PROTECTED_SUB = Object.freeze({
  submitUrl: "https://www.paraform.com/company/acme/role-req-p1/recruit/submit_candidate?from_submission_request=true&submission_request_id=req-p1",
  receivedAt: "2026-09-28T16:05:00.000Z",
  sender: "staff@paraform.com",
});

function seedProtectedRequest(id, candidateUserId, options = {}) {
  const row = historyRow(id, candidateUserId, options);
  paraform.history.push(row);
  return { ...normalizeSubmissionRequest(row), protectedSub: PROTECTED_SUB };
}

test("a protected sub starts a new conversation with its own copy, the signature and no digest", async () => {
  const request = seedProtectedRequest("req-p1", "cu-p");
  const result = await processMatchRequest(request, history(), sendOptions());
  assert.equal(result.action, "sent");
  assert.equal(result.transport, "mailroom-sendgrid");
  assert.equal(calls.filter((call) => /^matchDigest\./.test(call.proc || "")).length, 0);
  const body = mailroom.enqueued[0];
  assert.equal(body.dedupeKey, "paraai-outreach:auto:match:req-p1");
  assert.equal(body.subject, "1st Round - Interview Request @ Acme 🎉");
  assert.match(body.html, /You have a new interview request for the <a href="https:\/\/www\.paraform\.com\/share\/acme\/role-req-p1">Software Engineer @ Acme<\/a> role\./);
  assert.match(body.html, /Would you be interested\? Let me know!/);
  assert.match(body.html, /DAVID-SIGNATURE/);
  assert.doesNotMatch(body.html, /digest\/|redacted|Founder|hybrid|undefined|null/i);
  const state = await getOutreachState("cu-p");
  assert.equal(state.matches["req-p1"].deliveryMode, "protected_sub");
  assert.equal(state.matches["req-p1"].protectedSub, true);
  assert.equal(state.matches["req-p1"].copyVariant, "protected_initial");
  assert.equal(state.followup.remaining, 2);
  assert.equal(state.followup.ordinal, 1);
  assert.deepEqual(paraform.marks, ["req-p1"]);
});

test("a protected sub for someone already in a Mailroom conversation replies on it, unsigned", async () => {
  await processMatchRequest(seedRequest("req-1", "cu-p"), history(), sendOptions());
  const request = seedProtectedRequest("req-p2", "cu-p", { company: "Beta", createdAt: "2026-09-28T17:00:00.000Z" });
  const result = await processMatchRequest(request, history(), sendOptions());
  assert.equal(result.action, "sent");
  const reply = mailroom.enqueued[1];
  assert.equal(reply.subject, "Re: 1st Round - Interview Request @ Acme 🎉");
  assert.equal(reply.inReplyTo, "<raydar-mailroom-5000@raydar.xyz>");
  assert.match(reply.html, /Another interview request just came in for the <a [^>]+>Software Engineer @ Beta<\/a> role\./);
  assert.match(reply.html, /Thanks,<br>David/);
  assert.doesNotMatch(reply.html, /DAVID-SIGNATURE|digest\//);
  const state = await getOutreachState("cu-p");
  assert.equal(state.matches["req-p2"].copyVariant, "protected_later");
  // Its own two generic nudges, even as this person's second role.
  assert.equal(state.followup.ownerMatchId, "req-p2");
  assert.equal(state.followup.remaining, 2);
  assert.equal(state.followup.ordinal, 1);
});

test("a protected sub for someone in a Gmail conversation replies there, whatever role started it", async () => {
  const request = seedProtectedRequest("req-p3", "cu-pg");
  await createOutreachState("cu-pg", { candidateEmail: "cu-pg@example.com" });
  const existing = await getOutreachState("cu-pg");
  gmail.threads.set("gmail-thread-p", {
    id: "gmail-thread-p",
    messages: [{
      id: "m1",
      internalDate: String(Date.parse("2026-09-20T16:00:00Z")),
      labelIds: ["SENT"],
      payload: {
        mimeType: "text/plain",
        headers: [
          header("From", "David Phillips <david@raydar.xyz>"),
          header("Subject", "1st Round - Interview Request @ Old 🎉"),
          header("Message-ID", "<CAold@mail.gmail.com>"),
        ],
        body: { data: Buffer.from("No digest link here", "utf8").toString("base64url") },
      },
    }],
  });
  await saveOutreachState({
    ...existing,
    threadId: "gmail-thread-p",
    threadSubject: "1st Round - Interview Request @ Old 🎉",
    firstOutboundAt: "2026-09-20T16:00:00.000Z",
  }, existing.revision);
  const result = await processMatchRequest(request, history(), sendOptions());
  assert.equal(result.action, "sent");
  assert.equal(result.transport, "gmail");
  assert.equal(mailroom.enqueued.length, 0);
  assert.equal(gmail.sent.length, 1);
  assert.equal(gmail.sent[0].threadId, "gmail-thread-p");
  const mime = Buffer.from(gmail.sent[0].raw, "base64url").toString("utf8");
  assert.match(mime, /In-Reply-To: <CAold@mail\.gmail\.com>/);
  assert.doesNotMatch(mime, /DAVID-SIGNATURE/);
});

test("the tick admits a protected sub on its note, but never one a person already reached out on", () => {
  const protectedConfig = { ...config, notBeforeMs: Date.parse("2030-01-01T00:00:00Z"), protectedNotBeforeMs: Date.parse("2026-09-28T00:00:00Z") };
  const base = normalizeSubmissionRequest(historyRow("req-a", "cu-a"));
  const sub = { ...PROTECTED_SUB };
  // Without a note, the lane's own not-before keeps it out.
  assert.deepEqual(eligibleNewRequests([base], protectedConfig).map((row) => row.id), []);
  const withNote = { ...base, protectedSub: sub };
  assert.deepEqual(eligibleNewRequests([withNote], protectedConfig).map((row) => row.id), ["req-a"]);
  // Paraform's own marker, written as the request was created, does not block it.
  const premarked = { ...withNote, reachedOut: true, reachedOutAtMs: withNote.createdAtMs + 5_000 };
  assert.deepEqual(eligibleNewRequests([premarked], protectedConfig).map((row) => row.id), ["req-a"]);
  // A marker written later is a person's send.
  const handSent = { ...withNote, reachedOut: true, reachedOutAtMs: withNote.createdAtMs + 3_600_000 };
  assert.deepEqual(eligibleNewRequests([handSent], protectedConfig), []);
  // A note from before the switch-on, a closed request, or a protected recruiter's role never sends.
  assert.deepEqual(eligibleNewRequests([{ ...withNote, protectedSub: { ...sub, receivedAt: "2026-09-27T00:00:00Z" } }], protectedConfig), []);
  assert.deepEqual(eligibleNewRequests([{ ...withNote, status: "submitted" }], protectedConfig), []);
  assert.deepEqual(eligibleNewRequests([withNote], { ...protectedConfig, protectedNotBeforeMs: null }), []);
});

test("a looked-up protected sub (not in the request list) sends with no digest, no reached-out mark and no list re-read", async () => {
  const { syntheticProtectedRequests } = await import("../api/paraai/_lib/outreach-protected-lookup.mjs");
  const sub = {
    requestId: "req-p9",
    roleId: "role-req-p9",
    candidateName: "Candidate cu-p9",
    companyName: "Acme",
    submitUrl: "https://www.paraform.com/company/acme/role-req-p9/recruit/submit_candidate?from_submission_request=true&submission_request_id=req-p9",
    receivedAt: "2026-09-28T16:05:00.000Z",
    sender: "staff@paraform.com",
  };
  const [row] = syntheticProtectedRequests({
    subs: new Map([[sub.requestId, sub]]),
    lookups: { "req-p9": { requestId: "req-p9", status: "resolved", candidateUserId: "cu-p9", roleName: "Software Engineer", companyName: "Acme" } },
    historyIds: new Set(),
    notBeforeMs: Date.parse("2026-09-28T00:00:00Z"),
    now: Date.parse("2026-09-28T17:00:00Z"),
  });
  assert.equal(row.synthetic, true);
  const before = calls.length;
  const result = await processMatchRequest(row, [...history(), row], sendOptions());
  assert.equal(result.action, "sent");
  const after = calls.slice(before).filter((call) => call.kind === "paraform").map((call) => call.proc);
  assert.equal(after.filter((proc) => /^matchDigest\./.test(proc)).length, 0);
  assert.ok(!after.includes("submissionRequest.markReachedOutToCandidate"), "no reached-out mark");
  assert.ok(!after.includes("submissionRequest.getRecruiterSubmissionRequestHistory"), "no request-list re-read");
  assert.equal(paraform.marks.includes("req-p9"), false);
  const body = mailroom.enqueued.at(-1);
  assert.equal(body.dedupeKey, "paraai-outreach:auto:match:req-p9");
  assert.match(body.html, /You have a new interview request for the <a [^>]+>Software Engineer @ Acme<\/a> role\./);
  const state = await getOutreachState("cu-p9");
  assert.equal(state.matches["req-p9"].deliveryMode, "protected_sub");
  assert.equal(state.matches["req-p9"].copyVariant, "protected_initial");
});

test("review fix (2026-11-06): a skip or new pick saved mid-tick stops a looked-up row at its claim", async () => {
  const { syntheticProtectedRequests } = await import("../api/paraai/_lib/outreach-protected-lookup.mjs");
  const subFor = (id) => ({
    requestId: id,
    roleId: `role-${id}`,
    candidateName: "Trish J.",
    companyName: "Acme",
    submitUrl: `https://www.paraform.com/company/acme/role-${id}/recruit/submit_candidate?from_submission_request=true&submission_request_id=${id}`,
    receivedAt: "2026-09-28T16:05:00.000Z",
    sender: "staff@paraform.com",
  });
  const rowFor = (id, { pick = null, resolvedTo = null } = {}) => syntheticProtectedRequests({
    subs: new Map([[id, subFor(id)]]),
    lookups: { [id]: { requestId: id, status: resolvedTo ? "resolved" : "ambiguous", candidateUserId: resolvedTo, roleName: "Software Engineer", companyName: "Acme" } },
    picks: pick ? { [id]: pick } : {},
    historyIds: new Set(),
    notBeforeMs: Date.parse("2026-09-28T00:00:00Z"),
    now: Date.parse("2026-09-28T17:00:00Z"),
  })[0];
  const send = (id, candidateUserId) => ({ requestId: id, action: "send", candidateUserId, pickedBy: "staff@raydar.xyz", pickedAt: "2026-09-28T16:30:00.000Z" });
  const skip = (id) => ({ requestId: id, action: "skip", pickedBy: "staff@raydar.xyz", pickedAt: "2026-09-28T16:40:00.000Z" });
  // The tick built a staff-pick row; staff then pressed Skip.
  const picked = rowFor("req-pk1", { pick: send("req-pk1", "cu-pk1") });
  protectedPicks.set("req-pk1", JSON.stringify(skip("req-pk1")));
  const enqueued = mailroom.enqueued.length;
  const stopped = await processMatchRequest(picked, [...history(), picked], sendOptions());
  assert.equal(stopped.action, "protected_pick_changed");
  // A replacement pick for someone else stops it too.
  protectedPicks.set("req-pk1", JSON.stringify(send("req-pk1", "cu-other")));
  assert.equal((await processMatchRequest(picked, [...history(), picked], sendOptions())).action, "protected_pick_changed");
  // An automatic row stops once any pick exists.
  const auto = rowFor("req-pk2", { resolvedTo: "cu-pk2" });
  protectedPicks.set("req-pk2", JSON.stringify(skip("req-pk2")));
  assert.equal((await processMatchRequest(auto, [...history(), auto], sendOptions())).action, "protected_pick_changed");
  assert.equal(mailroom.enqueued.length, enqueued, "nothing enqueued");
  assert.equal((await getOutreachState("cu-pk1"))?.outbox?.["match:req-pk1"], undefined, "no claim");
  // An unreadable pick sends nothing either.
  const unread = await processMatchRequest(picked, [...history(), picked], { ...sendOptions(), protectedPickReadImpl: async () => { throw new Error("down"); } });
  assert.equal(unread.action, "protected_pick_changed");
  // The same pick still stored: it sends.
  protectedPicks.set("req-pk1", JSON.stringify(send("req-pk1", "cu-pk1")));
  assert.equal((await processMatchRequest(picked, [...history(), picked], sendOptions())).action, "sent");
});

test("second review (2026-11-06): a staff skip stops a protected row from Paraform's own read at its claim", async () => {
  const request = seedProtectedRequest("req-pr1", "cu-pr1");
  assert.equal(request.synthetic, undefined, "a row of the request read, not a looked-up one");
  protectedPicks.set("req-pr1", JSON.stringify({ requestId: "req-pr1", action: "skip", pickedBy: "staff@raydar.xyz", pickedAt: "2026-09-28T16:40:00.000Z" }));
  const enqueued = mailroom.enqueued.length;
  assert.equal((await processMatchRequest(request, history(), sendOptions())).action, "protected_pick_changed");
  // A pick of someone else stops it too.
  protectedPicks.set("req-pr1", JSON.stringify({ requestId: "req-pr1", action: "send", candidateUserId: "cu-other", pickedBy: "staff@raydar.xyz", pickedAt: "2026-09-28T16:45:00.000Z" }));
  assert.equal((await processMatchRequest(request, history(), sendOptions())).action, "protected_pick_changed");
  assert.equal(mailroom.enqueued.length, enqueued, "nothing enqueued");
  assert.equal((await getOutreachState("cu-pr1"))?.outbox?.["match:req-pr1"], undefined, "no claim");
  // With the pick gone it sends as before.
  protectedPicks.delete("req-pr1");
  assert.equal((await processMatchRequest(request, history(), sendOptions())).action, "sent");
});

test("second review (2026-11-06): a hold recorded for a first, wrong pick never holds the corrected pick's row", () => {
  const protectedConfig = { ...config, notBeforeMs: Date.parse("2030-01-01T00:00:00Z"), protectedNotBeforeMs: Date.parse("2026-09-28T00:00:00Z") };
  const base = normalizeSubmissionRequest(historyRow("req-x", "cu-b"));
  const picked = { ...base, synthetic: true, protectedSub: { ...PROTECTED_SUB, via: "staff_pick" } };
  const held = (candidateUserId, code = "OUTREACH_CANDIDATE_OFF_MARKET") => [{
    requestId: "req-x", candidateUserId, code, status: "open", retryable: false, lastSeenAt: "2026-09-28T16:10:00.000Z",
  }];
  const ids = (exceptions, rows = [picked]) => eligibleNewRequests(rows, protectedConfig, [], exceptions).map((row) => row.id);
  assert.deepEqual(ids([]), ["req-x"]);
  // Held for A (off market, do not contact, or a non-retryable system code): B still goes.
  assert.deepEqual(ids(held("cu-a")), ["req-x"]);
  assert.deepEqual(ids(held("cu-a", "OUTREACH_CANDIDATE_DO_NOT_CONTACT")), ["req-x"]);
  assert.deepEqual(ids(held("cu-a", "OUTREACH_FAILED")), ["req-x"]);
  // Held for B, or a hold that names nobody: still held.
  assert.deepEqual(ids(held("cu-b")), []);
  assert.deepEqual(ids(held("")), []);
  // A row of Paraform's own read keeps every hold on its request id.
  const inRead = { ...base, protectedSub: { ...PROTECTED_SUB } };
  assert.deepEqual(ids(held("cu-a"), [inRead]), []);
});

test("a looked-up row that is not a protected send never reaches the digest write", async () => {
  const before = calls.length;
  const row = {
    id: "req-p10", status: "pending", synthetic: true, candidateUserId: "cu-p10", roleId: "role-req-p10",
    roleName: "Software Engineer", companyName: "Acme", createdAtMs: Date.parse("2026-09-28T16:00:00Z"),
    reachedOut: false, recipientTypes: [], ownRequest: true,
  };
  const result = await processMatchRequest(row, [...history(), row], sendOptions()).catch((error) => ({ error }));
  const procs = calls.slice(before).filter((call) => call.kind === "paraform").map((call) => call.proc);
  assert.equal(procs.filter((proc) => /^matchDigest\./.test(proc)).length, 0);
  assert.notEqual(result.action, "sent");
});

for (const reason of ["text", "call", "booking", "unknown", "timeout"]) {
  test("fresh nudges check contact before claiming: " + reason, async () => {
    const request = seedRequest("req-contact", "cu-contact");
    await processMatchRequest(request, history(), sendOptions());
    const state = await getOutreachState("cu-contact");
    const now = Date.parse("2026-10-01T16:00:00Z");
    let input;
    const result = await processDueFollowup("cu-contact", {
      config, now, mailroomDeliveryImpl: instantDelivery,
      contactImpl: async data => {
        input = data;
        if (reason === "timeout") throw new Error("timeout");
        return reason;
      },
    });
    assert.deepEqual(input, { candidate: "cu-contact", match: request.id, email: state.candidateEmail,
      since: state.matches[request.id].sentAt });
    assert.equal(mailroom.enqueued.length, 1);
    const saved = await getOutreachState("cu-contact");
    assert.deepEqual(saved.outbox, state.outbox);
    assert.equal(saved.stoppedReason, state.stoppedReason);
    if (reason === "unknown" || reason === "timeout") {
      assert.equal(result.action, "deferred_contact_unknown");
      assert.equal(saved.followup.dueAt, state.followup.dueAt);
      assert.ok(Date.parse(saved.followup.contactRetryAt) > now);
    } else {
      assert.equal(result.action, "stopped_on_contact");
      assert.equal(saved.followup, null);
    }
  });
}

test("Gmail checks contact too, anchored at the role email even on reminder two", async () => {
  const request = seedRequest("req-gc", "cu-gc");
  await processMatchRequest(request, history(), sendOptions());
  const state = await getOutreachState("cu-gc");
  const msg = gmailMessage({ id: "g1", from: config.mailbox, internalDate: Date.parse(state.lastOutboundAt), labels: ["SENT"] });
  msg.payload.headers.push(header("Message-ID", "<gc@example.com>"));
  gmail.threads.set("gc", { id: "gc", messages: [msg] });
  await saveOutreachState({ ...state, threadId: "gc", followup: { ...state.followup, number: 2 },
    lastOutboundAt: "2026-09-30T18:00:00Z" }, state.revision);
  let since;
  const result = await processDueFollowup("cu-gc", { config, now: Date.parse("2026-10-01T16:00:00Z"),
    contactImpl: async input => { since = input.since; return "call"; } });
  assert.equal(since, state.matches[request.id].sentAt);
  assert.equal(result.action, "stopped_on_contact");
  assert.equal((await getOutreachState("cu-gc")).followup, null);
});

test("reconciling a queued reminder cannot recreate a missing Mailroom row", async () => {
  await assert.rejects(instantDelivery({ actionKey: "followup:missing:1", reconcileOnly: true,
    message: { to: "c@example.com", subject: "s", bodyText: "t" } }), {code:"OUTREACH_MAILROOM_RETRY"});
  assert.equal(mailroom.enqueued.length, 0);
});

test("CRM decision is authenticated and fails closed on an outage or missing key", async () => {
  const { readContact } = await import("../api/paraai/_lib/contact-check.mjs");
  const input = { candidate:"cand", match:"req", email:"test@example.invalid", since:"2026-09-29T12:00:00Z" };
  const key = "x".repeat(40);
  assert.equal(await readContact(input,{key:""}),"unknown");
  assert.equal(await readContact(input,{key,fetchImpl:async()=>Response.json({reason:"clear"},{status:503})}),"unknown");
  assert.equal(await readContact(input,{key,fetchImpl:async(url,init)=>{
    assert.equal(url,"https://app.raydar.xyz/api/internal/paraai-contact");
    assert.equal(init.headers.authorization,"Bearer "+key);
    assert.deepEqual(JSON.parse(init.body),input);
    assert.equal(init.redirect,"error");
    return Response.json({reason:"text"});
  }}),"text");
});
