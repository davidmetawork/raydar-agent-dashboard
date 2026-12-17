import { createHash, randomUUID } from "node:crypto";

const INDEX_KEY = "paraai:outreach:index";
const STATE_TTL_SECONDS = 730 * 24 * 60 * 60;
const LOCK_TTL_SECONDS = 150;
const POLL_LOCK_KEY = "paraai:outreach:poll-lock";
const EXCEPTION_INDEX_KEY = "paraai:outreach:exception:index";
const EXCEPTION_TTL_SECONDS = 730 * 24 * 60 * 60;
const KV_URL = String(
  process.env.PARAAI_OUTREACH_KV_REST_API_URL
  || process.env.KV_REST_API_URL
  || "",
).replace(/\/+$/, "");
const KV_TOKEN = process.env.PARAAI_OUTREACH_KV_REST_API_TOKEN
  || process.env.KV_REST_API_TOKEN
  || "";

const parse = (value, fallback = null) => {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
};

export const storeConfigured = () => Boolean(KV_URL && KV_TOKEN);

async function request(path, body) {
  if (!storeConfigured()) {
    const error = new Error("Para AI outreach state store not configured");
    error.code = "OUTREACH_NOT_CONFIGURED";
    throw error;
  }
  const response = await fetch(`${KV_URL}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${KV_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  });
  const raw = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch {}
  if (!response.ok) {
    const detail = String(parsed?.error || parsed?.message || raw || "request rejected")
      .replace(/\s+/g, " ")
      .slice(0, 180);
    const error = new Error(`outreach state store HTTP ${response.status}: ${detail}`);
    error.code = "OUTREACH_STORE_REQUEST_FAILED";
    error.status = response.status;
    throw error;
  }
  return parsed;
}

async function kv(args) {
  const body = await request("", args);
  if (body?.error) {
    const error = new Error(String(body.error));
    error.code = "OUTREACH_STORE_COMMAND_FAILED";
    throw error;
  }
  return body?.result ?? null;
}

async function pipeline(commands) {
  if (!commands.length) return [];
  const body = await request("/pipeline", commands);
  return body.map((item) => {
    if (item?.error) {
      const error = new Error(String(item.error));
      error.code = "OUTREACH_STORE_COMMAND_FAILED";
      throw error;
    }
    return item?.result ?? null;
  });
}

// Upstash bills every command inside a pipeline, so reading 500 records as
// separate GETs cost 500 commands on every outreach pass. One MGET per chunk
// bills as one command and returns the same values in the same order (null for
// a missing key), still in a single HTTP request.
const MGET_CHUNK = 100;

async function getMany(keys, pipelineImpl) {
  if (!keys.length) return [];
  const chunks = [];
  for (let i = 0; i < keys.length; i += MGET_CHUNK) {
    chunks.push(["MGET", ...keys.slice(i, i + MGET_CHUNK)]);
  }
  const results = await pipelineImpl(chunks);
  return results.flatMap((rows, index) => {
    if (!Array.isArray(rows) || rows.length !== chunks[index].length - 1) {
      const error = new Error("outreach state store MGET returned an unexpected shape");
      error.code = "OUTREACH_STORE_COMMAND_FAILED";
      throw error;
    }
    return rows;
  });
}

export async function probeOutreachStore({ kvImpl = kv } = {}) {
  const nonce = randomUUID();
  const key = `paraai:outreach:canary:${nonce}`;
  const value = `v1:${nonce}`;
  const set = await kvImpl(["SET", key, value, "EX", 60]);
  const read = await kvImpl(["GET", key]);
  const removed = await kvImpl(["DEL", key]);
  if (set !== "OK" || read !== value || Number(removed) !== 1) {
    const error = new Error("outreach state-store canary did not read back");
    error.code = "OUTREACH_STORE_CANARY_FAILED";
    throw error;
  }
  return { ok: true, write: true, read: true, cleanup: true };
}

export function outreachCandidateHash(candidateUserId) {
  const value = String(candidateUserId || "").trim();
  if (!value) throw new Error("candidateUserId required");
  return createHash("sha256")
    .update("paraai-outreach-candidate")
    .update("\0")
    .update(value)
    .digest("hex");
}
const stateKey = (candidateUserId) => `paraai:outreach:candidate:${outreachCandidateHash(candidateUserId)}`;
const lockKey = (candidateUserId) => `paraai:outreach:lock:${outreachCandidateHash(candidateUserId)}`;
const exceptionHash = (requestId) => createHash("sha256")
  .update("paraai-outreach-exception")
  .update("\0")
  .update(String(requestId || "").trim())
  .digest("hex");
const exceptionKey = (requestId) => `paraai:outreach:exception:${exceptionHash(requestId)}`;
const exceptionAlertKey = (requestId) =>
  `paraai:outreach:exception-alert:${exceptionHash(requestId)}`;

export function appendOutreachJournal(state, event, detail = {}) {
  return {
    ...state,
    updatedAt: new Date().toISOString(),
    journal: [
      ...(state?.journal || []),
      { at: new Date().toISOString(), event: String(event || "updated"), ...detail },
    ].slice(-200),
  };
}

export async function getOutreachState(candidateUserId, { kvImpl = kv } = {}) {
  return parse(await kvImpl(["GET", stateKey(candidateUserId)]), null);
}

export async function createOutreachState(candidateUserId, seed = {}, { kvImpl = kv } = {}) {
  const now = new Date().toISOString();
  const state = {
    version: 1,
    candidateUserId: String(candidateUserId),
    revision: 0,
    createdAt: now,
    updatedAt: now,
    matches: {},
    outbox: {},
    followup: null,
    journal: [{ at: now, event: "candidate_created" }],
    ...seed,
  };
  const script = `
    local existing = redis.call('GET', KEYS[1])
    if existing then
      redis.call('ZADD', KEYS[2], ARGV[3], ARGV[4])
      return {0, existing}
    end
    redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
    redis.call('ZADD', KEYS[2], ARGV[3], ARGV[4])
    return {1, ARGV[1]}
  `;
  const id = outreachCandidateHash(candidateUserId);
  const result = await kvImpl([
    "EVAL", script, 2, stateKey(candidateUserId), INDEX_KEY,
    JSON.stringify(state), String(STATE_TTL_SECONDS),
    String(Date.parse(now)), id,
  ]);
  return parse(result?.[1], state);
}

export async function saveOutreachState(state, expectedRevision, { kvImpl = kv } = {}) {
  if (!state?.candidateUserId) throw new Error("candidateUserId required");
  const next = {
    ...state,
    revision: Number(expectedRevision) + 1,
    updatedAt: new Date().toISOString(),
  };
  const script = `
    local raw = redis.call('GET', KEYS[1])
    if not raw then return -1 end
    local current = cjson.decode(raw)
    if tonumber(current.revision or 0) ~= tonumber(ARGV[1]) then return 0 end
    redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
    redis.call('ZADD', KEYS[2], ARGV[4], ARGV[5])
    return 1
  `;
  const result = await kvImpl([
    "EVAL", script, 2, stateKey(state.candidateUserId), INDEX_KEY,
    String(expectedRevision), JSON.stringify(next), String(STATE_TTL_SECONDS),
    String(Date.parse(next.updatedAt) || Date.now()),
    outreachCandidateHash(state.candidateUserId),
  ]);
  if (Number(result) === 0) {
    const error = new Error("outreach state changed; retry from a fresh read");
    error.code = "OUTREACH_REVISION_CONFLICT";
    throw error;
  }
  if (Number(result) !== 1) {
    const error = new Error("outreach state no longer exists");
    error.code = "OUTREACH_STATE_NOT_FOUND";
    throw error;
  }
  return next;
}

export async function listOutreachStates(limit = 500, {
  kvImpl = kv,
  pipelineImpl = pipeline,
} = {}) {
  const capped = Math.max(1, Math.min(1000, Number(limit) || 500));
  const ids = await kvImpl(["ZREVRANGE", INDEX_KEY, 0, capped - 1]);
  if (!Array.isArray(ids) || !ids.length) return [];
  const rows = await getMany(ids.map((id) => `paraai:outreach:candidate:${id}`), pipelineImpl);
  return rows.map((row) => parse(row, null)).filter(Boolean);
}

export async function getOutreachStatesByIds(candidateUserIds = [], {
  pipelineImpl = pipeline,
} = {}) {
  const unique = [...new Set(
    (candidateUserIds || [])
      .map((id) => String(id || "").trim())
      .filter(Boolean),
  )];
  if (!unique.length) return [];
  const rows = await getMany(unique.map((id) => stateKey(id)), pipelineImpl);
  return rows.map((row) => parse(row, null)).filter(Boolean);
}

export async function recordOutreachException(
  {
    request,
    code = "OUTREACH_FAILED",
    discovery = null,
    stage = null,
    retryable = false,
  },
  {
    kvImpl = kv,
    pipelineImpl = pipeline,
  } = {},
) {
  if (!request?.id) throw new Error("request id required");
  const now = new Date().toISOString();
  const key = exceptionKey(request.id);
  const previous = parse(await kvImpl(["GET", key]), null);
  const record = {
    version: 1,
    requestId: String(request.id),
    candidateUserId: String(request.candidateUserId || ""),
    candidateName: String(request.candidateName || ""),
    roleName: String(request.roleName || ""),
    companyName: String(request.companyName || ""),
    code: String(code || "OUTREACH_FAILED"),
    status: "open",
    firstSeenAt: previous?.firstSeenAt || now,
    lastSeenAt: now,
    attempts: Number(previous?.attempts || 0) + 1,
    stage: stage ? String(stage).slice(0, 80) : null,
    retryable: retryable === true,
    discovery: discovery ? {
      confidence: String(discovery.confidence || "unresolved"),
      gmailEmails: Array.isArray(discovery.gmailEmails) ? discovery.gmailEmails : [],
      calendarEmails: Array.isArray(discovery.calendarEmails) ? discovery.calendarEmails : [],
      suggestedEmails: Array.isArray(discovery.suggestedEmails)
        ? discovery.suggestedEmails
        : [],
      gmailError: discovery.gmailError || null,
      calendarError: discovery.calendarError || null,
    } : null,
    resolvedAt: null,
  };
  await pipelineImpl([
    ["SET", key, JSON.stringify(record), "EX", EXCEPTION_TTL_SECONDS],
    ["ZADD", EXCEPTION_INDEX_KEY, String(Date.parse(now)), exceptionHash(request.id)],
  ]);
  return record;
}

export async function resolveOutreachException(
  requestId,
  {
    resolution = "email_available",
    onlyCodes = null,
    kvImpl = kv,
  } = {},
) {
  if (!String(requestId || "").trim()) return null;
  const key = exceptionKey(requestId);
  const previous = parse(await kvImpl(["GET", key]), null);
  if (!previous || previous.status === "resolved") return previous;
  const allowed = Array.isArray(onlyCodes)
    ? new Set(onlyCodes.map((code) => String(code || "").trim()).filter(Boolean))
    : null;
  if (allowed && !allowed.has(String(previous.code || "").trim())) return previous;
  const now = new Date().toISOString();
  const record = {
    ...previous,
    status: "resolved",
    resolution: String(resolution),
    resolvedAt: now,
    lastSeenAt: now,
  };
  await kvImpl(["SET", key, JSON.stringify(record), "EX", EXCEPTION_TTL_SECONDS]);
  return record;
}

export async function listOutreachExceptions(
  limit = 200,
  {
    includeResolved = false,
    kvImpl = kv,
    pipelineImpl = pipeline,
  } = {},
) {
  const capped = Math.max(1, Math.min(1000, Number(limit) || 200));
  const ids = await kvImpl(["ZREVRANGE", EXCEPTION_INDEX_KEY, 0, capped - 1]);
  if (!Array.isArray(ids) || !ids.length) return [];
  const rows = await getMany(ids.map((id) => `paraai:outreach:exception:${id}`), pipelineImpl);
  return rows
    .map((row) => parse(row, null))
    .filter((row) => row && (includeResolved || row.status === "open"));
}

// The contact-discovery path learns whether the Calendar half of the corroboration
// is usable every time it runs, and before 2026-07-29 it threw that knowledge away
// while health reported green. Single writer: the discovery call site in
// outreach.mjs (plus the explicit health probe).
const CONTACT_CAPABILITY_KEY = "paraai:outreach:contact-capability";
const CONTACT_CAPABILITY_TTL_SECONDS = 30 * 24 * 60 * 60;

export async function recordContactCapability(
  {
    calendarOk,
    calendarCode = null,
    gmailOk = null,
    gmailCode = null,
    source = "discovery",
  },
  { kvImpl = kv } = {},
) {
  const record = {
    version: 1,
    calendarOk: calendarOk === true,
    calendarCode: calendarCode ? String(calendarCode) : null,
    gmailOk: gmailOk == null ? null : gmailOk === true,
    gmailCode: gmailCode ? String(gmailCode) : null,
    source: String(source),
    observedAt: new Date().toISOString(),
  };
  await kvImpl([
    "SET",
    CONTACT_CAPABILITY_KEY,
    JSON.stringify(record),
    "EX",
    CONTACT_CAPABILITY_TTL_SECONDS,
  ]);
  return record;
}

export async function getContactCapability({ kvImpl = kv } = {}) {
  return parse(await kvImpl(["GET", CONTACT_CAPABILITY_KEY]), null);
}

// The last time the Mailroom refused a candidate as outside the lane's
// recipient scope (ENQUEUE_RECIPIENT_OUT_OF_SCOPE). It belongs to the lane,
// not to a request, so it is one record per lane revision: a later refusal on
// the same revision only counts, and a reconfigured lane starts a new record.
// Read by outreachHealth(). Single writer: noteMailroomRecipientScope().
const MAILROOM_SCOPE_REFUSAL_KEY = "paraai:outreach:mailroom-scope-refusal";
const MAILROOM_SCOPE_REFUSAL_TTL_SECONDS = 7 * 24 * 60 * 60;

export async function recordMailroomScopeRefusal(
  {
    lane,
    laneRevision = null,
    source,
    requestId = null,
    laneReasonAfter = null,
  },
  { kvImpl = kv, now = new Date() } = {},
) {
  const previous = parse(await kvImpl(["GET", MAILROOM_SCOPE_REFUSAL_KEY]), null);
  const revision = laneRevision == null ? null : Number(laneRevision);
  const sameConfig = previous?.lane === String(lane) && previous?.laneRevision === revision;
  const at = now.toISOString();
  const record = {
    version: 1,
    lane: String(lane),
    laneRevision: revision,
    firstAt: sameConfig ? previous.firstAt : at,
    lastAt: at,
    refusals: sameConfig ? (Number(previous.refusals) || 0) + 1 : 1,
    lastSource: String(source),
    lastRequestId: requestId ? String(requestId) : null,
    laneReasonAfter: laneReasonAfter ? String(laneReasonAfter) : null,
  };
  await kvImpl([
    "SET",
    MAILROOM_SCOPE_REFUSAL_KEY,
    JSON.stringify(record),
    "EX",
    MAILROOM_SCOPE_REFUSAL_TTL_SECONDS,
  ]);
  return record;
}

export async function getMailroomScopeRefusal({ kvImpl = kv } = {}) {
  return parse(await kvImpl(["GET", MAILROOM_SCOPE_REFUSAL_KEY]), null);
}

// Fleet-wide Gmail stand-down. INCIDENT 2026-08-10: the mailbox's per-user
// Gmail bucket was continuously exhausted (429 with a sliding Retry-After),
// and because a pre-claim GMAIL_REQUEST_FAILED correctly leaves a request
// retryable, every ~45-90s outreach pass re-attempted the same requests with
// 6-10 Gmail calls each — the lane itself kept the bucket drained, starving
// every other lane that mails as this mailbox (reminders, human-handoff,
// interview invites). One observed 429 now arms this breaker: passes skip all
// Gmail work until it expires (KV TTL is the timer), requests simply stay
// eligible. Per-request retryability is untouched.
const GMAIL_BACKOFF_KEY = "paraai:outreach:gmail-backoff";

// THE TTL MUST EXCEED GOOGLE'S PENALTY, AND MUST NOT BE A ROUND MULTIPLE OF IT.
// Gmail answers a throttled user with `Retry after <now + 15 min>`, and ANY
// request inside that window re-quotes it. The original 15-minute TTL expired
// at exactly the moment the quoted deadline did, so this lane's recovery probe
// landed on the boundary, 429'd, and re-armed — forever. Measured live on
// 2026-08-10: armed 18:20:54Z, expired 18:35:54Z, retried 18:36:12Z, re-armed
// to 18:51:15Z. The lane was structurally incapable of recovering on its own,
// and its retries helped hold the whole mailbox down for 37 hours.
//
// 20 minutes clears the window with margin; the jitter stops a fleet of lanes
// (or repeated arms) from resynchronising onto a single probing instant, which
// is the same burst-alignment problem that caused the outage.
const GMAIL_BACKOFF_BASE_SECONDS = 20 * 60;
const GMAIL_BACKOFF_JITTER_SECONDS = 180;

export function gmailBackoffTtlSeconds(random = Math.random) {
  return GMAIL_BACKOFF_BASE_SECONDS
    + Math.floor(random() * GMAIL_BACKOFF_JITTER_SECONDS);
}

export async function armGmailBackoff({
  ttlSeconds = gmailBackoffTtlSeconds(),
  kvImpl = kv,
} = {}) {
  const until = new Date(Date.now() + Math.max(60, ttlSeconds) * 1000).toISOString();
  await kvImpl([
    "SET",
    GMAIL_BACKOFF_KEY,
    until,
    "EX",
    Math.max(60, Math.floor(ttlSeconds)),
  ]);
  return until;
}

export async function getGmailBackoff({ kvImpl = kv } = {}) {
  const raw = await kvImpl(["GET", GMAIL_BACKOFF_KEY]);
  return raw ? String(raw) : null;
}

// ── Reply-scan watermark ─────────────────────────────────────────────────────
// Where the last successful reply scan reached, so the next pass can ask Gmail
// only what changed since. Also carries when the last full sweep ran: the
// delta is a fast path, never the only path.
const REPLY_WATERMARK_KEY = "paraai:reply:history-watermark";

export async function getReplyWatermark({ kvImpl = kv } = {}) {
  const raw = await kvImpl(["GET", REPLY_WATERMARK_KEY]);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(String(raw));
    if (!parsed?.historyId) return null;
    return {
      historyId: String(parsed.historyId),
      fullScanAt: parsed.fullScanAt ? String(parsed.fullScanAt) : null,
      updatedAt: parsed.updatedAt ? String(parsed.updatedAt) : null,
    };
  } catch {
    return null;
  }
}

export async function setReplyWatermark(
  { historyId, fullScanAt = null },
  { kvImpl = kv, now = new Date() } = {},
) {
  if (!historyId) return null;
  const value = {
    historyId: String(historyId),
    fullScanAt: fullScanAt ? String(fullScanAt) : null,
    updatedAt: now.toISOString(),
  };
  // No TTL: losing this key silently would mean a full scan forever, which is
  // safe but expensive, and the value is tiny.
  await kvImpl(["SET", REPLY_WATERMARK_KEY, JSON.stringify(value)]);
  return value;
}

export async function clearReplyWatermark({ kvImpl = kv } = {}) {
  await kvImpl(["DEL", REPLY_WATERMARK_KEY]);
}

export async function claimOutreachExceptionAlert(
  requestId,
  {
    ttlSeconds = 24 * 60 * 60,
    kvImpl = kv,
  } = {},
) {
  const result = await kvImpl([
    "SET",
    exceptionAlertKey(requestId),
    new Date().toISOString(),
    "NX",
    "EX",
    Math.max(60, Number(ttlSeconds) || 24 * 60 * 60),
  ]);
  return result === "OK";
}

export async function releaseOutreachExceptionAlert(
  requestId,
  {
    kvImpl = kv,
  } = {},
) {
  return Number(await kvImpl(["DEL", exceptionAlertKey(requestId)])) > 0;
}

// What the tick remembers between runs (outreach-tick-watch.mjs): requests tried
// with no exception recorded, and since when requests have been waiting. Written
// only under the poll lock. A TTL, so a lane switched off leaves nothing stale.
const TICK_WATCH_KEY = "paraai:outreach:tick-watch";

export async function getOutreachWatch({ kvImpl = kv } = {}) {
  return parse(await kvImpl(["GET", TICK_WATCH_KEY]), null);
}

export async function saveOutreachWatch(watch, { kvImpl = kv } = {}) {
  await kvImpl(["SET", TICK_WATCH_KEY, JSON.stringify(watch), "EX", 24 * 60 * 60]);
}

export async function acquireOutreachLock(candidateUserId, {
  ttlSeconds = LOCK_TTL_SECONDS,
  kvImpl = kv,
} = {}) {
  const token = `v1:${randomUUID()}`;
  const result = await kvImpl([
    "SET",
    lockKey(candidateUserId),
    token,
    "NX",
    "EX",
    Math.max(30, Math.min(300, Number(ttlSeconds) || LOCK_TTL_SECONDS)),
  ]);
  return result === "OK" ? token : null;
}

export async function releaseOutreachLock(candidateUserId, token, { kvImpl = kv } = {}) {
  if (!token) return false;
  const script = `
    if redis.call('GET', KEYS[1]) == ARGV[1] then
      return redis.call('DEL', KEYS[1])
    end
    return 0
  `;
  return Number(await kvImpl([
    "EVAL", script, 1, lockKey(candidateUserId), token,
  ])) === 1;
}

export async function acquireOutreachPollSlot({
  ttlSeconds = 45,
  kvImpl = kv,
} = {}) {
  const token = `v1:${randomUUID()}`;
  const result = await kvImpl([
    "SET",
    POLL_LOCK_KEY,
    token,
    "NX",
    "EX",
    Math.max(15, Math.min(300, Number(ttlSeconds) || 45)),
  ]);
  return result === "OK" ? token : null;
}

export async function releaseOutreachPollSlot(token, { kvImpl = kv } = {}) {
  if (!token) return false;
  const script = `
    if redis.call('GET', KEYS[1]) == ARGV[1] then
      return redis.call('DEL', KEYS[1])
    end
    return 0
  `;
  return Number(await kvImpl([
    "EVAL", script, 1, POLL_LOCK_KEY, token,
  ])) === 1;
}

// ── Rating-protected subs (David, 2026-11-04) ────────────────────────────────
// Paraform staff email David "Rating-protected sub" notes; outreach-protected.mjs
// reads them from Gmail. One hash holds the notes by Paraform request id, one
// the Gmail message ids already read, one small bookkeeping fields (senders
// seen, one-time alerts, the scan slot).
const PROTECTED_SUBS_KEY = "paraai:outreach:protected:subs";
const PROTECTED_SEEN_KEY = "paraai:outreach:protected:seen";
const PROTECTED_META_KEY = "paraai:outreach:protected:meta";
const PROTECTED_SCAN_SLOT_KEY = "paraai:outreach:protected:scan-slot";
const PROTECTED_MATCH_KEY = "paraai:outreach:protected:last-match";
const PROTECTED_LOOKUP_KEY = "paraai:outreach:protected:lookup";
// Staff picks (2026-11-06): who a held note is about, chosen by a person on
// protected-subs.html. A hash of its own, so a tick saving a lookup can never
// overwrite a pick.
const PROTECTED_PICKS_KEY = "paraai:outreach:protected:picks";

function hashPairs(raw) {
  if (!raw) return {};
  if (!Array.isArray(raw)) return typeof raw === "object" ? raw : {};
  const out = {};
  for (let i = 0; i + 1 < raw.length; i += 2) out[raw[i]] = raw[i + 1];
  return out;
}

export async function listProtectedSubs({ kvImpl = kv } = {}) {
  const pairs = hashPairs(await kvImpl(["HGETALL", PROTECTED_SUBS_KEY]));
  return Object.values(pairs).map((value) => parse(value)).filter((row) => row?.requestId);
}

export async function saveProtectedSub(record, { kvImpl = kv } = {}) {
  const requestId = String(record?.requestId || "").trim();
  if (!requestId) throw new Error("requestId required");
  await kvImpl(["HSET", PROTECTED_SUBS_KEY, requestId, JSON.stringify(record)]);
  return record;
}

export async function protectedSeenMessageIds({ kvImpl = kv } = {}) {
  return new Set(Object.keys(hashPairs(await kvImpl(["HGETALL", PROTECTED_SEEN_KEY]))));
}

export async function markProtectedMessageSeen(messageId, { kvImpl = kv } = {}) {
  await kvImpl(["HSET", PROTECTED_SEEN_KEY, String(messageId), new Date().toISOString()]);
}

export async function getProtectedMeta({ kvImpl = kv } = {}) {
  return hashPairs(await kvImpl(["HGETALL", PROTECTED_META_KEY]));
}

// HSETNX: true only for the first writer, so a one-time alert fires once.
export async function claimProtectedMeta(field, value = new Date().toISOString(), { kvImpl = kv } = {}) {
  return Number(await kvImpl(["HSETNX", PROTECTED_META_KEY, String(field), String(value)])) === 1;
}

// What the last scanned tick's request read held for the stored protected
// subs (ids, status and markers only), kept two days for diagnosis.
export async function recordProtectedMatch(record, { kvImpl = kv } = {}) {
  await kvImpl(["SET", PROTECTED_MATCH_KEY, JSON.stringify(record), "EX", "172800"]);
}

// Who each note is about (outreach-protected-lookup.mjs), by request id.
export async function getProtectedLookups({ kvImpl = kv } = {}) {
  const out = {};
  for (const [requestId, raw] of Object.entries(hashPairs(await kvImpl(["HGETALL", PROTECTED_LOOKUP_KEY])))) {
    try { out[requestId] = JSON.parse(raw); } catch { /* skip a torn value */ }
  }
  return out;
}

export async function saveProtectedLookup(record, { kvImpl = kv } = {}) {
  const requestId = String(record?.requestId || "").trim();
  if (!requestId) throw new Error("requestId required");
  await kvImpl(["HSET", PROTECTED_LOOKUP_KEY, requestId, JSON.stringify(record)]);
}

export async function pruneProtectedLookups(requestIds, { kvImpl = kv } = {}) {
  const ids = (requestIds || []).map((id) => String(id || "").trim()).filter(Boolean);
  if (ids.length) await kvImpl(["HDEL", PROTECTED_LOOKUP_KEY, ...ids]);
}

// Every stored staff pick by request id; a torn value is skipped. Throws when
// the store cannot be read, so a caller can tell "no picks" from "unreadable".
export async function getProtectedPicks({ kvImpl = kv } = {}) {
  const out = {};
  for (const [requestId, raw] of Object.entries(hashPairs(await kvImpl(["HGETALL", PROTECTED_PICKS_KEY])))) {
    try {
      const value = JSON.parse(raw);
      if (value && typeof value === "object" && ["send", "skip"].includes(value.action)) out[requestId] = value;
    } catch { /* skip a torn value */ }
  }
  return out;
}

// One note's pick, read again by the send path just before it claims the
// email (2026-11-06 review). null when there is none; throws when unreadable.
export async function getProtectedPick(requestId, { kvImpl = kv } = {}) {
  const raw = await kvImpl(["HGET", PROTECTED_PICKS_KEY, String(requestId || "")]);
  if (raw == null) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && ["send", "skip"].includes(value.action) ? value : null;
  } catch {
    return null;
  }
}

// Replaces a pick only while the stored one is still the one the caller read.
const REPLACE_PICK_SCRIPT = "if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then redis.call('HSET', KEYS[1], ARGV[1], ARGV[3]) return 1 end return 0";

// One pick. `onlyIfAbsent` writes it only when the note has no pick yet
// (HSETNX), so two people picking at once cannot both win; `expected` (the
// pick the caller read, as getProtectedPicks returned it) replaces only that
// pick, so two people replacing one at once cannot both win either
// (2026-11-06 review). Returns whether it was written.
export async function saveProtectedPick(record, { kvImpl = kv, onlyIfAbsent = false, expected = null } = {}) {
  const requestId = String(record?.requestId || "").trim();
  if (!requestId) throw new Error("requestId required");
  if (!["send", "skip"].includes(record?.action)) throw new Error("action must be send or skip");
  if (record.action === "send" && !String(record.candidateUserId || "").trim()) {
    throw new Error("candidateUserId required for a send pick");
  }
  const value = JSON.stringify({ ...record, requestId });
  if (onlyIfAbsent) {
    return Number(await kvImpl(["HSETNX", PROTECTED_PICKS_KEY, requestId, value])) === 1;
  }
  if (expected) {
    // Stored values are JSON.stringify output, so the parsed pick written
    // back the same way is byte for byte the stored string.
    return Number(await kvImpl(["EVAL", REPLACE_PICK_SCRIPT, "1", PROTECTED_PICKS_KEY, requestId, JSON.stringify(expected), value])) === 1;
  }
  await kvImpl(["HSET", PROTECTED_PICKS_KEY, requestId, value]);
  return true;
}

export async function pruneProtectedPicks(requestIds, { kvImpl = kv } = {}) {
  const ids = (requestIds || []).map((id) => String(id || "").trim()).filter(Boolean);
  if (ids.length) await kvImpl(["HDEL", PROTECTED_PICKS_KEY, ...ids]);
  return ids.length;
}

export async function acquireProtectedScanSlot({ ttlSeconds = 300, kvImpl = kv } = {}) {
  const result = await kvImpl([
    "SET", PROTECTED_SCAN_SLOT_KEY, new Date().toISOString(), "NX", "EX", Math.max(30, Number(ttlSeconds) || 300),
  ]);
  return result === "OK";
}
