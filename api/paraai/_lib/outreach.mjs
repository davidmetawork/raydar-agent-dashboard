import {
  firstEmail,
  normalizeEmail,
  notifySlack,
} from "./core.mjs";
// The interview-request lanes' own Paraform calls ride a narrower brake than
// the shared adapter's classifyThrottle (see request-lane-throttle.mjs for
// the 2026-09-26 incident this exists to stop): one attempt, a shared
// persisted cooldown on the first 429/401, and a combined <=10/min pace.
// Every other Para AI lane keeps using core.mjs's trpcGet/trpcPost directly.
import { readContact } from "./contact-check.mjs";
import {
  acquireRequestLaneCadenceSlot,
  boundRequestLaneTrpc,
  requestLaneTrpcGet,
  REQUEST_LANE_COOLDOWN_CODE,
  REQUEST_LANE_RATE_LIMITED_CODE,
  requestLaneAuthStatus,
  requestLaneCadenceSeconds,
  requestLaneCooldownStatus,
  requestLaneCounters,
  requestLaneRatePerMinute,
} from "./request-lane-throttle.mjs";
import {
  reportParaformWriteAuthFailure,
  reportParaformWriteAuthSuccess,
} from "./auth-probe.mjs";
import {
  additionalMatchCopy,
  followupCopy,
  initialMatchCopy,
  initialSubject,
  matchBundleCopy,
  protectedSubCopy,
  roleShareUrl,
} from "./outreach-copy.mjs";
import {
  PROTECTED_SUB_DELIVERY_MODE,
  PROTECTED_WATCH_WINDOW_MS,
  protectedSubsEnabled,
  scanProtectedNotes,
  watchUnsentProtectedSubs,
} from "./outreach-protected.mjs";
import {
  canonicalAddress,
  candidateRepliedAfter,
  createReviewDraft,
  deliverMessage,
  deterministicActionId,
  deterministicMessageId,
  findDigestThread,
  firstDeliveredInternalDate,
  getSignatureHtml,
  getThread,
  gmailConfigured,
  hardBounceAfter,
  headerAddresses,
  headerValue,
  inboundMessagesAfter,
  outreachMailbox,
  probeGmail,
  searchThreads,
  threadDigestAnchorStatus,
  threadReplyContext,
} from "./outreach-gmail.mjs";
import {
  activeOffMarketHold,
  classifyInboundIntent,
  intentGateDisabled,
  intentMessagesFromThread,
  INTENT_DO_NOT_CONTACT,
  INTENT_OFF_MARKET,
  INTENT_OPEN,
  lapsedOffMarketHold,
  newestInternalDate,
  offMarketHold,
  OFF_MARKET_HOLD_DAYS,
} from "./outreach-intent.mjs";
import {
  classifyDeclinedRoles,
  declinableRoles,
  mergeDeclinedRoles,
  roleDeclined,
} from "./outreach-decline.mjs";
import { discoverCandidateContact, probeCalendarAccess } from "./outreach-contact.mjs";
import {
  deliverViaMailroomOutreach,
  deliverViaMailroomRelief,
  mailroomBounceFromStatus,
  mailroomDispatchWindowOpen,
  mailroomOutreachDedupeKey,
  mailroomOutreachLaneReady,
  mailroomReliefConfig,
  MAILROOM_SCOPE_NOT_READY_REASONS,
  outreachTransportMode,
  readMailroomOutreachStatus,
  resetMailroomOutreachLaneCache,
} from "./outreach-mailroom.mjs";
import { replyPassConfig, runReplyPassStep } from "./outreach-reply-pass.mjs";
import {
  outreachScopeConfig,
  recruiterDirectory,
  recruiterShapeHint,
  requestScope,
  summarizeScope,
  teammateRowScope,
  teammateUserIds,
} from "./outreach-scope.mjs";
import { requestLaneKv } from "./request-lane-store.mjs";
import { recordPendingSnapshot } from "./pending-snapshot.mjs";
import {
  alertStall,
  codeCounts,
  fairBatch,
  laneFaultsDropped,
  lastTriedAt,
  nextWatch,
  settledIds,
  tickBlocked,
  tickLogLine,
} from "./outreach-tick-watch.mjs";
import {
  getProtectedLookupsSafe,
  protectedPickStillSends,
  runProtectedLookups,
  syntheticProtectedRequests,
} from "./outreach-protected-lookup.mjs";
import { staleProtectedPicks } from "./outreach-protected-picks.mjs";
import { protectedRecruiterForRoleTitle } from "../../seq/_lib/protected.mjs";
import { paraformBackgroundPauseState } from "../../_lib/paraform-background-pause.mjs";
import {
  acquireOutreachLock,
  acquireOutreachPollSlot,
  appendOutreachJournal,
  armGmailBackoff,
  getGmailBackoff,
  claimOutreachExceptionAlert,
  createOutreachState,
  getContactCapability,
  getMailroomScopeRefusal,
  getOutreachState,
  getOutreachStatesByIds,
  getProtectedPick,
  getProtectedPicks,
  listOutreachExceptions,
  listOutreachStates,
  probeOutreachStore,
  pruneProtectedPicks,
  recordContactCapability,
  recordProtectedMatch,
  recordMailroomScopeRefusal,
  recordOutreachException,
  releaseOutreachLock,
  releaseOutreachExceptionAlert,
  releaseOutreachPollSlot,
  resolveOutreachException,
  saveOutreachState,
  storeConfigured,
  getOutreachWatch,
  saveOutreachWatch,
} from "./outreach-store.mjs";

const { trpcGet, trpcPost } = boundRequestLaneTrpc("outreach");

const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
const EXCEPTION_RETRY_MS = 5 * 60 * 1000;
const EXCEPTION_RETRY_MEDIUM_MS = 15 * 60 * 1000;
const EXCEPTION_RETRY_LONG_MS = 60 * 60 * 1000;
const CONTACT_EXCEPTION_CODES = new Set([
  "OUTREACH_EMAIL_BOUNCED",
  "OUTREACH_NO_EMAIL",
]);

// Stepped backoff for persistent contact exceptions (2026-12-17 starvation
// incident). Fresh failures retry at 5 minutes so immediate fixes heal quickly;
// persistent bounced or missing addresses step back to 15 minutes and then
// hourly instead of burning thousands of attempts, Paraform quota, and
// candidate journal entries every 5 minutes for a week. Transient / lane-fault
// codes stay on the 5-minute interval so outages recover promptly and stall
// alerts see fresh error codes.
export function exceptionRetryDelayMs(row) {
  const attempts = Math.max(0, Number(row?.attempts) || 0);
  const code = clean(row?.code);
  if (CONTACT_EXCEPTION_CODES.has(code)) {
    if (attempts > 12) return EXCEPTION_RETRY_LONG_MS;
    if (attempts > 3) return EXCEPTION_RETRY_MEDIUM_MS;
  }
  return EXCEPTION_RETRY_MS;
}
// Paraform expires a submission request seven days after `created_at`
// (SUBMISSION_REQUEST_CONFIG, captured 2026-07-28). A blocked request is racing
// this clock, so the deadline has to be a first-class number here rather than
// something a human is expected to work out from the board.
export const SUBMISSION_REQUEST_EXPIRY_DAYS = 7;
const HOUR_MS = 60 * 60 * 1000;
// Escalation rungs, in hours before expiry. One alert per rung per request, so a
// blocked request gets louder as it dies instead of repeating the same daily line.
const EXPIRY_ESCALATION_HOURS = [48, 12];
const EXPIRY_ALERT_TTL_SECONDS = 30 * 24 * 60 * 60;
// Exception codes that a later tick may legitimately retry on its own. A bounced
// address behaves exactly like a missing one: the moment David fixes it in
// Paraform the request becomes sendable again, so it self-heals.
const RECOVERABLE_EXCEPTION_CODES = new Set([
  "AUTH_EXPIRED",
  // Every Mailroom failure short of a parked row converges on the same
  // deterministic dedupe key when retried, so a retry can never send twice.
  "OUTREACH_MAILROOM_RETRY",
  // A definite refusal with no row: the claim was released, nothing was sent.
  "OUTREACH_MAILROOM_REFUSED",
  "OUTREACH_NO_EMAIL",
  "OUTREACH_EMAIL_BOUNCED",
  "OUTREACH_THREAD_NOT_FOUND",
  "OUTREACH_DIGEST_NOT_VISIBLE",
]);
// Codes that park a request for a human and must never re-enter the tick on
// their own. OUTREACH_CANDIDATE_REPLIED is the retired 2026-07-26 code, kept here
// so pre-existing held records stay parked until the release action re-judges
// them under the intent rule.
const HUMAN_HELD_EXCEPTION_CODES = new Set([
  "OUTREACH_CANDIDATE_REPLIED",
  "OUTREACH_CANDIDATE_OFF_MARKET",
  "OUTREACH_CANDIDATE_DO_NOT_CONTACT",
  // The candidate declined this specific role. Their decision, so it never
  // re-enters the tick on its own — and unlike the codes above it is scoped to
  // one role, leaving every other role for this candidate free to send.
  "OUTREACH_ROLE_DECLINED",
]);
// A delivery with an uncertain Gmail outcome must never retry automatically.
// It stays parked until an operator reconciles the deterministic message ID.
const SYSTEM_HELD_EXCEPTION_CODES = new Set([
  "GMAIL_SEND_UNKNOWN",
  "GMAIL_AUTH_FAILED",
  // The Mailroom parked the row for review (an ambiguous provider outcome). The
  // Mailroom owns that row now; only a human reconciles it.
  "OUTREACH_MAILROOM_PARKED",
]);
// INCIDENT 2026-07-31. An attempt that dies BEFORE the outbox is claimed cannot
// have sent anything, so retrying it is safe. Classifying retryability by code
// alone did not know that: outreach-gmail maps every non-404 to the unlisted
// GMAIL_REQUEST_FAILED, so one transient 429 on a thread READ wrote
// `retryable: false`, and the `systemHeld` catch-all in eligibleNewRequests then
// parked the request permanently — never retried, attempts frozen at 1, no
// second alert, and (because escalateNearExpiry only runs on a processed
// failure) no deadline warning either. One candidate sat unemailed for 12h.
// The boundary is the outbox claim, not the code: from the claim onward the send
// outcome may be uncertain, which is exactly what SYSTEM_HELD protects. Never
// widen this set past `thread_anchor`.
const PRE_SEND_STAGES = new Set([
  "contact_discovery",
  "exception_resolution",
  "state_load",
  "state_create",
  "candidate_safety",
  "digest_mutation",
  "pending_digest_reverification",
  "thread_anchor",
]);
export const PENDING_DIGEST_UNAVAILABLE_VENDOR_MESSAGE =
  "None of the selected matches are eligible for a digest. Only pending, dismissed, or expired matches can be added.";
export const PENDING_DIGEST_UNAVAILABLE_REASON = "pending_digest_unavailable";
export const OPERATOR_CONFIRMED_NO_DIGEST_REASON =
  "operator_confirmed_without_digest";
export const PARAFORM_CANDIDATE_PREMARK_MAX_MS = 60_000;
const REQUEST_STATUSES = new Set(["pending"]);
const clean = (value) => String(value || "").trim();
const lower = (value) => clean(value).toLowerCase();

// The one Paraform contradiction the no-digest recovery exists for:
// matchDigest.createOrAddRoles rejects a request that
// matchDigest.getRequestIdsByStatus reports as pending AND digestable. Matched
// on the exact code AND the exact message on purpose — any other -32600 is a
// real rejection and must keep failing closed.
export function isPendingDigestUnavailableError(error) {
  return String(error?.code || "") === "-32600" &&
    clean(error?.message) === PENDING_DIGEST_UNAVAILABLE_VENDOR_MESSAGE;
}

// The single definition of "may this failure re-enter the tick on its own".
// Explicit classification always wins over the stage, so a human hold and an
// uncertain send stay parked no matter where they were raised; only an
// UNCLASSIFIED code falls through to the pre-send test. That fall-through is
// the fix: an unrecognised failure used to be treated as permanently held.
export function retryableFailure(code, stage) {
  const key = clean(code);
  if (RECOVERABLE_EXCEPTION_CODES.has(key)) return true;
  if (SYSTEM_HELD_EXCEPTION_CODES.has(key)) return false;
  if (HUMAN_HELD_EXCEPTION_CODES.has(key)) return false;
  return PRE_SEND_STAGES.has(clean(stage));
}

const bool = (value, fallback = false) => {
  if (value == null || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
};

const finiteDate = (value) => {
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : null;
};

function protectedSendFrom(env) {
  if (!protectedSubsEnabled(env)) return null;
  const switchOn = finiteDate(env.PARAAI_PROTECTED_SUBS_NOT_BEFORE);
  if (switchOn == null) return null;
  const backlog = finiteDate(env.PARAAI_PROTECTED_SUBS_BACKLOG_FROM);
  return backlog != null && backlog < switchOn ? backlog : switchOn;
}

export function outreachConfig(env = process.env) {
  const notBeforeMs = finiteDate(env.PARAAI_OUTREACH_NOT_BEFORE);
  const candidateRecipientNotBeforeMs = finiteDate(
    env.PARAAI_OUTREACH_CANDIDATE_RECIPIENT_NOT_BEFORE,
  );
  return {
    approved: bool(env.PARAAI_OUTREACH_APPROVED),
    dryRun: !("PARAAI_OUTREACH_DRY_RUN" in env) || bool(env.PARAAI_OUTREACH_DRY_RUN, true),
    sendApproved: bool(env.PARAAI_OUTREACH_SEND_APPROVED),
    notBeforeMs,
    candidateRecipientNotBeforeMs,
    // Rating-protected subs (2026-11-04): notes received at or after this time
    // are emailed. Unset, or PARAAI_PROTECTED_SUBS=off, leaves them alone.
    protectedNotBeforeMs: protectedSubsEnabled(env)
      ? finiteDate(env.PARAAI_PROTECTED_SUBS_NOT_BEFORE)
      : null,
    // The backlog (David, 2026-11-05: "send the older ones asap"): notes from
    // PARAAI_PROTECTED_SUBS_BACKLOG_FROM on are looked up and sent too. The
    // unsent-note page stays on the switch-on, so the backlog pages nobody.
    protectedSendFromMs: protectedSendFrom(env),
    protectedWindowMs: Math.max(1, Math.min(21, Number(env.PARAAI_PROTECTED_SUBS_WINDOW_DAYS ?? 7) || 7)) * 24 * 60 * 60 * 1000,
    protectedMaxLookups: Math.max(1, Math.min(3, Number(env.PARAAI_PROTECTED_LOOKUPS_PER_SCAN ?? 1) || 1)),
    // Notes never to send (comma-separated request ids), e.g. already emailed by hand.
    protectedSkip: new Set(String(env.PARAAI_PROTECTED_SUBS_SKIP || "").split(",").map((id) => id.trim()).filter(Boolean)),
    // Earlier notes looked up once each, recorded only and never sent, so the
    // lookup's accuracy is measured before the first new note (2026-11-04).
    protectedLookupBackfill: Math.max(0, Math.min(50, Number(env.PARAAI_PROTECTED_LOOKUP_BACKFILL ?? 12) || 0)),
    mailbox: outreachMailbox(env),
    // Where a NEW conversation starts (David, 2026-09-28): "mailroom" unless
    // PARAAI_OUTREACH_TRANSPORT=gmail. It only takes effect while the Mailroom
    // lane is ready; otherwise new conversations start in Gmail as before.
    transport: outreachTransportMode(env),
    gmailConfigured: gmailConfigured(env),
    storeConfigured: storeConfigured(),
    batchSize: Math.max(1, Math.min(10, Number(env.PARAAI_OUTREACH_BATCH || 3))),
    pollLockSeconds: Math.max(15, Math.min(300, Number(env.PARAAI_OUTREACH_POLL_SECONDS || 45))),
  };
}
// INCIDENT 2026-07-20 — during triage of the Kyra "Corporate Counsel" outreach
// incident this was set true as a precautionary full halt. Root cause was the
// LinkedIn-cohort Paraform SEQUENCE, not this Para AI outreach path (which is
// recruiter-scoped to David and never touched Kyra's candidates), so David
// authorized lifting the halt. Kept as a documented one-flip kill switch: set
// true to instantly close every outreach send path (tick/send-request/backfill).
export const OUTREACH_INCIDENT_HALT = false;

export function outreachExecutionEnabled(config = outreachConfig()) {
  if (OUTREACH_INCIDENT_HALT) return false;
  return Boolean(
    config.approved &&
    config.sendApproved &&
    config.dryRun === false &&
    config.notBeforeMs != null &&
    config.gmailConfigured &&
    config.storeConfigured,
  );
}

// `scope` is teammateRowScope()'s verdict for a teammate's row. Without one the
// row is David's own, which is what every caller saw before the agency read.
export function normalizeSubmissionRequest(request, scope = null) {
  const candidate = request?.candidate || {};
  const role = request?.role || {};
  return {
    id: clean(request?.id),
    ownRequest: scope ? scope.own === true : true,
    recruiterKey: scope ? (scope.own ? "david" : scope.key || null) : "david",
    status: lower(request?.status),
    // Paraform marks expiry in `state` (EXPIRED) on some rows; expired-match
    // actioning reads both (expired-actions.mjs isExpiredRow).
    state: clean(request?.state).toUpperCase() || null,
    reachedOut: request?.reached_out_to_candidate === true,
    reachedOutAt: clean(request?.reached_out_to_candidate_at) || null,
    reachedOutAtMs: finiteDate(request?.reached_out_to_candidate_at),
    recipientTypes: [...new Set(
      (Array.isArray(request?.recipient_types) ? request.recipient_types : [])
        .map((value) => clean(value).toUpperCase())
        .filter(Boolean),
    )],
    createdAt: clean(request?.created_at),
    createdAtMs: finiteDate(request?.created_at),
    candidateId: clean(candidate?.id || request?.candidate_id),
    candidateUserId: clean(candidate?.candidate_user_id || request?.candidate_user_id),
    candidateName: clean(candidate?.name || request?.candidate_name),
    // Paraform stores this on every row (326/326 in the request history). It is
    // the only identity token strong enough to resolve a candidate whose display
    // name is abbreviated — see outreach-contact.mjs.
    linkedinUser: clean(candidate?.linkedin_user || request?.linkedin_user),
    roleId: clean(role?.id || request?.role_id),
    roleName: clean(role?.name || request?.role_name),
    companyName: clean(role?.company?.name || request?.company_name),
  };
}

// Paraform can address a request to both the recruiter and the candidate. In
// that shape it writes reached_out_to_candidate in the SAME transaction that
// creates the request, before Raydar has had any opportunity to send the
// approved Para AI email. A later reached-out timestamp remains valid evidence
// of a hand send, so this classification is intentionally limited to the
// candidate-recipient marker and a tight creation-time window.
export function paraformCandidateRecipientPremark(request) {
  const createdAtMs = Number(request?.createdAtMs);
  const reachedOutAtMs = Number(request?.reachedOutAtMs);
  const deltaMs = reachedOutAtMs - createdAtMs;
  return Boolean(
    request?.reachedOut === true &&
    Array.isArray(request?.recipientTypes) &&
    request.recipientTypes.includes("CANDIDATE") &&
    Number.isFinite(createdAtMs) &&
    Number.isFinite(reachedOutAtMs) &&
    deltaMs >= 0 &&
    deltaMs <= PARAFORM_CANDIDATE_PREMARK_MAX_MS
  );
}

function candidateRecipientPremarkArmed(request, config) {
  return Boolean(
    paraformCandidateRecipientPremark(request) &&
    config?.candidateRecipientNotBeforeMs != null &&
    request.createdAtMs >= config.candidateRecipientNotBeforeMs
  );
}

function automaticRequestMarkerEligible(request, config) {
  if (
    request?.createdAtMs == null ||
    config?.notBeforeMs == null ||
    request.createdAtMs < config.notBeforeMs
  ) return false;
  if (request?.reachedOut !== true) return true;
  return candidateRecipientPremarkArmed(request, config);
}

// A rating-protected sub (outreach-protected.mjs) is a Paraform request a
// Paraform staff member picked for us, so it is admitted on the note instead
// of PARAAI_OUTREACH_NOT_BEFORE. Its reached-out marker may be Paraform's own,
// written as the request was created; a marker written later is a person's
// hand send and still blocks it.
export function protectedSubAdmissible(request, config) {
  const receivedMs = finiteDate(request?.protectedSub?.receivedAt);
  // The backlog cutoff when set (2026-11-05), else the switch-on.
  const fromMs = config?.protectedSendFromMs ?? config?.protectedNotBeforeMs;
  if (
    receivedMs == null ||
    fromMs == null ||
    receivedMs < fromMs
  ) return false;
  if (request?.reachedOut !== true) return true;
  const deltaMs = Number(request?.reachedOutAtMs) - Number(request?.createdAtMs);
  return Number.isFinite(deltaMs) && deltaMs >= 0 && deltaMs <= PARAFORM_CANDIDATE_PREMARK_MAX_MS;
}

// Rows of this tick's history read that a stored protected-sub note names.
export function attachProtectedSubs(history, subs) {
  if (!subs?.size) return history;
  return (history || []).map((request) => {
    const sub = subs.get(request.id);
    if (!sub) return request;
    return {
      ...request,
      protectedSub: {
        submitUrl: sub.submitUrl,
        ctarId: sub.ctarId || null,
        receivedAt: sub.receivedAt,
        sender: sub.sender || null,
        noteThreadId: sub.noteThreadId || null,
      },
    };
  });
}

// How this tick's request read lines up with the stored protected subs: how
// many it holds, their status, reached-out marker and recipient types, and how
// many the lane would admit. Ids and markers only, no names.
export function protectedSubMatch({ subs, history = [], config, now = Date.now() } = {}) {
  const byId = new Map((history || []).map((request) => [request.id, request]));
  const count = (bag, key) => { bag[key] = (bag[key] || 0) + 1; };
  const out = {
    at: new Date(now).toISOString(),
    known: subs?.size || 0,
    inRead: 0,
    missing: 0,
    status: {},
    reachedOut: 0,
    premarked: 0,
    recipientTypes: {},
    admissible: 0,
    rows: [],
  };
  for (const sub of subs?.values?.() || []) {
    const request = byId.get(sub.requestId);
    if (!request) {
      out.missing += 1;
      if (out.rows.length < 60) out.rows.push({ requestId: sub.requestId, inRead: false, receivedAt: sub.receivedAt || null });
      continue;
    }
    out.inRead += 1;
    count(out.status, request.status || "unknown");
    const deltaMs = Number(request.reachedOutAtMs) - Number(request.createdAtMs);
    const premarked = request.reachedOut === true && Number.isFinite(deltaMs) && deltaMs >= 0
      && deltaMs <= PARAFORM_CANDIDATE_PREMARK_MAX_MS;
    if (request.reachedOut === true) out.reachedOut += 1;
    if (premarked) out.premarked += 1;
    for (const type of request.recipientTypes?.length ? request.recipientTypes : ["none"]) count(out.recipientTypes, type);
    const admissible = protectedSubAdmissible({ ...request, protectedSub: { receivedAt: sub.receivedAt } }, config);
    if (admissible) out.admissible += 1;
    if (out.rows.length < 60) {
      out.rows.push({
        requestId: sub.requestId,
        inRead: true,
        status: request.status || null,
        reachedOut: request.reachedOut === true,
        reachedOutAfterS: Number.isFinite(deltaMs) ? Math.round(deltaMs / 1000) : null,
        recipientTypes: request.recipientTypes || [],
        ownRequest: request.ownRequest !== false,
        receivedAt: sub.receivedAt || null,
      });
    }
  }
  return out;
}

export function expiredNoDigestOverrideEligible(request) {
  return lower(request?.status) === "expired";
}

export function pendingNoDigestConfirmation(requestId) {
  return `SEND PENDING WITHOUT DIGEST ${clean(requestId)}`;
}

export function pendingNoDigestOverrideEligible(
  request,
  vendorError,
  status,
  digest,
) {
  const requestId = clean(request?.id);
  const candidateUserId = clean(request?.candidateUserId);
  const roleId = clean(request?.roleId);
  const pendingIds = Array.isArray(status?.pendingIds) ? status.pendingIds.map(clean) : [];
  const digestableIds = Array.isArray(status?.digestableIds)
    ? status.digestableIds.map(clean)
    : [];
  return Boolean(
    requestId &&
    candidateUserId &&
    roleId &&
    lower(request?.status) === "pending" &&
    (request?.reachedOut !== true || paraformCandidateRecipientPremark(request)) &&
    String(vendorError?.code || "") === "-32600" &&
    clean(vendorError?.message) === PENDING_DIGEST_UNAVAILABLE_VENDOR_MESSAGE &&
    pendingIds.includes(requestId) &&
    digestableIds.includes(requestId) &&
    !clean(digest?.digestId) &&
    (!Array.isArray(digest?.roles) || digest.roles.length === 0),
  );
}

export function normalizeExternalDeliveryEvidence(evidence, now = Date.now()) {
  const gmailMessageId = clean(evidence?.gmailMessageId);
  const threadId = clean(evidence?.threadId);
  const sentAtMs = finiteDate(evidence?.sentAt);
  const validGmailId = (value) => /^[a-f0-9]{16,32}$/i.test(value);
  if (!validGmailId(gmailMessageId) || !validGmailId(threadId)) {
    const error = new Error("exact Gmail message and thread IDs are required");
    error.code = "OUTREACH_EXTERNAL_DELIVERY_INVALID";
    throw error;
  }
  if (
    sentAtMs == null ||
    sentAtMs > now + 5 * 60_000 ||
    sentAtMs < now - 24 * 60 * 60_000
  ) {
    const error = new Error("external delivery time must be within the last 24 hours");
    error.code = "OUTREACH_EXTERNAL_DELIVERY_INVALID";
    throw error;
  }
  return {
    gmailMessageId,
    threadId,
    sentAt: new Date(sentAtMs).toISOString(),
  };
}

const HISTORY_PROC = "submissionRequest.getRecruiterSubmissionRequestHistory";
const usableRequest = (request) => request.id && request.candidateUserId && request.roleId;
const TEAMMATE_READ_SLOT_KEY = "paraai:outreach:teammate-read-slot";
const LAST_SCOPE_KEY = "paraai:outreach:last-scope";
const TEAMMATE_WRITES_REFUSED_KEY = "paraai:outreach:teammate-writes-refused";
const TEAMMATE_WRITES_REFUSED_SECONDS = 6 * 60 * 60;

// The errors that stop a tick whatever is being read: a throttle, a dead
// session, the lanes' own cooldown or pace cap. Any other failure of the
// teammates' read only leaves teammates out of this tick.
function stopsTheTick(error) {
  const code = String(error?.code || "");
  return (
    code === "PARAFORM_THROTTLED" ||
    code === "AUTH_EXPIRED" ||
    code === "HTTP_429" ||
    Number(error?.status) === 429 ||
    code === REQUEST_LANE_COOLDOWN_CODE ||
    code === REQUEST_LANE_RATE_LIMITED_CODE
  );
}

// David's own requests: the read this lane has always made, unchanged.
async function readOwnHistory(trpcGetImpl) {
  const result = await trpcGetImpl(HISTORY_PROC, { agencyView: false, recruiterFilter: [] });
  const rows = Array.isArray(result) ? result : (result?.requests || []);
  return rows.map((row) => normalizeSubmissionRequest(row)).filter(usableRequest);
}

// At most one teammates' read per interval for the tick (KV slot).
async function claimTeammateReadSlot(scope, kvImpl) {
  const claimed = await kvImpl([
    "SET", TEAMMATE_READ_SLOT_KEY, String(Date.now()), "EX", scope.teammateReadSeconds, "NX",
  ]).catch(() => null);
  return Boolean(claimed);
}

// The request history the lane acts on (2026-10-12, "cover the whole
// agency"). David's own read is exactly the one the lane always made. The
// named teammates' requests come from a second, small read: the agency view
// filtered to their Paraform user ids (outreach-scope.mjs). Kyra's seat is
// never in that filter, so her requests are never fetched, and every returned
// row is checked against the id and name it was asked for. The tick reads
// teammates at most every PARAAI_OUTREACH_TEAMMATE_READ_SECONDS (default 10
// minutes); on other ticks it sees David's requests only, and teammates'
// nudges wait (teammateNudgeUnseen). Operator routes read both.
// Measured 2026-10-12: the whole agency view is 1,558 rows, about 3.2 MB and
// 11 to 20+ s (it timed out once at 20 s); the filtered read is 416 rows,
// about 0.84 MB and 5 s.
export async function readSubmissionRequestHistoryWithScope({
  scope = outreachScopeConfig(),
  teammates = true,
  // false: teammates' rows only (a teammate read-back has no use for David's).
  ownRead = true,
  trpcGetImpl = trpcGet,
  kvImpl = requestLaneKv,
} = {}) {
  const own = ownRead ? await readOwnHistory(trpcGetImpl) : [];
  const ids = scope.agencyView ? teammateUserIds(scope) : [];
  const base = { agencyView: scope.agencyView, teammates: scope.teammates, teammatesRead: false };
  if (!ids.length || teammates === false) return { requests: own, scope: base };
  if (teammates === "due" && !(await claimTeammateReadSlot(scope, kvImpl))) {
    return { requests: own, scope: { ...base, reason: "teammate_read_not_due" } };
  }
  let result;
  try {
    result = await trpcGetImpl(HISTORY_PROC, {
      agencyView: true,
      recruiterFilter: ids.map((entry) => entry.userId),
    });
  } catch (error) {
    // The pace cap refuses the call before it is sent: David's tick goes on
    // with his requests, and the slot is freed so teammates try again soon.
    if (String(error?.code || "") === REQUEST_LANE_RATE_LIMITED_CODE) {
      if (teammates === "due") await kvImpl(["DEL", TEAMMATE_READ_SLOT_KEY]).catch(() => null);
      return { requests: own, scope: { ...base, reason: "teammate_read_rate_limited" } };
    }
    if (stopsTheTick(error)) throw error;
    return {
      requests: own,
      scope: { ...base, reason: "teammate_read_failed", cause: clean(error?.code || error?.name || "error").slice(0, 60) },
    };
  }
  const rows = Array.isArray(result) ? result : (Array.isArray(result?.requests) ? result.requests : []);
  const currentUserId = clean(result?.currentUserId);
  const ownIds = new Set(own.map((request) => request.id));
  const entries = rows.map((row) => ({
    row,
    scope: teammateRowScope(row, { scope, ids, currentUserId }),
    status: lower(row?.status),
  }));
  const requests = [
    ...own,
    ...entries
      .filter((entry) => entry.scope.covered && !ownIds.has(clean(entry.row?.id)))
      .map((entry) => normalizeSubmissionRequest(entry.row, entry.scope))
      .filter(usableRequest),
  ];
  return {
    requests,
    scope: { ...base, teammatesRead: true, byRecruiter: summarizeScope(entries) },
  };
}

// Operator routes and read-backs see teammates' requests too, unless asked
// not to (a read-back of David's own request needs only his read).
export async function readSubmissionRequestHistory({ teammates = true, ownRead = true } = {}) {
  return (await readSubmissionRequestHistoryWithScope({ teammates, ownRead })).requests;
}

// Operator-only measurement (2026-10-12): the first live agency read timed
// out at the shared 20 s limit. One read, through the lanes' own throttle and
// pace cap, with a long limit, reporting how long it took, how big it was,
// how its rows split by recruiter, and the staff user ids it saw, so a
// recruiter-filtered read can be tried next. No candidate data is returned.
export async function measureAgencyRead({
  recruiterFilter = [],
  timeoutMs = 100_000,
  scope = outreachScopeConfig(),
  readImpl = (json, options) => requestLaneTrpcGet(HISTORY_PROC, json, { lane: "outreach", kind: "status", ...options }),
  clock = Date.now,
} = {}) {
  const startedAt = clock();
  let result;
  try {
    result = await readImpl({ agencyView: true, recruiterFilter }, { timeoutMs });
  } catch (error) {
    return {
      ok: false,
      ms: clock() - startedAt,
      code: clean(error?.code || error?.name || "error").slice(0, 60),
      status: Number(error?.status) || null,
    };
  }
  const ms = clock() - startedAt;
  const rows = Array.isArray(result) ? result : (Array.isArray(result?.requests) ? result.requests : []);
  const currentUserId = clean(result?.currentUserId);
  const directory = recruiterDirectory(result);
  const entries = rows.map((row) => ({
    row,
    scope: requestScope(row, { scope, currentUserId, directory }),
    status: lower(row?.status),
  }));
  const userIds = {};
  for (const entry of entries) {
    const label = entry.scope.own ? "david" : (entry.scope.key || "unknown");
    if (!entry.scope.userId) continue;
    (userIds[label] ||= new Set()).add(entry.scope.userId);
  }
  return {
    ok: true,
    ms,
    approxBytes: JSON.stringify(result ?? null).length,
    rows: rows.length,
    resultKeys: result && typeof result === "object" && !Array.isArray(result) ? Object.keys(result).sort() : [],
    currentUserIdKnown: Boolean(currentUserId),
    unidentifiableRows: entries.filter((entry) => entry.scope.unidentifiable).length,
    byRecruiter: summarizeScope(entries),
    userIds: Object.fromEntries(Object.entries(userIds).map(([label, ids]) => [label, [...ids]])),
    shape: rows.length ? recruiterShapeHint(rows[0]) : null,
  };
}

// What the last tick's read covered, for health (best effort, a day).
export async function recordLastOutreachScope(scope, { now = Date.now(), kvImpl = requestLaneKv } = {}) {
  // Keep the last teammates' read (or its failure) visible between reads.
  if (!scope || scope.reason === "teammate_read_not_due") return;
  await kvImpl([
    "SET",
    LAST_SCOPE_KEY,
    JSON.stringify({ at: new Date(now).toISOString(), ...scope }),
    "EX",
    24 * 60 * 60,
  ]).catch(() => null);
}

// What the latest tick that read teammates did with each request (actions
// and codes only), for health: a teammate request that is eligible but never
// sent leaves no exception when it stops on the pace cap or a busy lock.
const LAST_TEAMMATE_TICK_KEY = "paraai:outreach:last-teammate-tick";
export async function recordLastTeammateTick(summary, { kvImpl = requestLaneKv } = {}) {
  await kvImpl(["SET", LAST_TEAMMATE_TICK_KEY, JSON.stringify(summary), "EX", 24 * 60 * 60]).catch(() => null);
}

async function readLastTeammateTick({ kvImpl = requestLaneKv } = {}) {
  const raw = await kvImpl(["GET", LAST_TEAMMATE_TICK_KEY]).catch(() => null);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function readLastOutreachScope({ kvImpl = requestLaneKv } = {}) {
  const raw = await kvImpl(["GET", LAST_SCOPE_KEY]).catch(() => null);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// Paraform refusing David's seat a step on a teammate's request (a 400, 403 or
// 404 anywhere before the send). The known "pending digest unavailable" vendor
// shape has its own recovery and is not a refusal of the seat.
const PARAFORM_PRE_SEND_STAGES = new Set([
  "contact_discovery",
  "digest_mutation",
  "pending_digest_reverification",
]);
export function teammateWriteRefused(error) {
  return (
    [400, 403, 404].includes(Number(error?.status)) &&
    PARAFORM_PRE_SEND_STAGES.has(clean(error?.outreachStage)) &&
    // Gmail, Calendar and the lane's own codes carry statuses too; only a
    // Paraform vendor error (a tRPC code or HTTP_nnn) is the seat being refused.
    !/^(GMAIL|CALENDAR|GOOGLE|OUTREACH|MAILROOM)_/.test(clean(error?.code)) &&
    !isPendingDigestUnavailableError(error)
  );
}

// While set, teammates' requests are left alone so failed attempts on them
// cannot spend the lane's 10-a-minute Paraform budget David's own requests
// need. Clears itself after six hours; one Slack line when it trips.
export async function teammateWritesPaused({ kvImpl = requestLaneKv } = {}) {
  return Boolean(await kvImpl(["GET", TEAMMATE_WRITES_REFUSED_KEY]).catch(() => null));
}

async function pauseTeammateWrites(error, request, { kvImpl = requestLaneKv } = {}) {
  const reason = clean(error?.code || `HTTP_${Number(error?.status) || ""}`).slice(0, 60);
  const set = await kvImpl([
    "SET", TEAMMATE_WRITES_REFUSED_KEY, reason, "EX", TEAMMATE_WRITES_REFUSED_SECONDS, "NX",
  ]).catch(() => null);
  if (set) {
    await notifySlack(
      `Para AI outreach: Paraform refused David's seat on a teammate's interview request (${clean(request?.recruiterKey) || "teammate"}, ${clean(error?.outreachStage) || "before send"}, ${reason}). Nothing was emailed for it. Teammates' requests are paused for 6 hours; David's own are unaffected.`,
    ).catch(() => false);
  }
}

// requestId -> status for every request Paraform shows with a known status
// that is no longer open (expired, dismissed, submitted, ...). A row with no
// status is left out, so only positive evidence closes a request.
// Among new requests David's own go first; a teammate's wait their turn,
// and sit out entirely while Paraform is refusing them (teammateWritesPaused).
// Requests already tried and not sent (`tried`) share one place while new ones
// wait, so they can never fill the batch (2026-12-16, outreach-tick-watch.mjs).
export function outreachBatch(eligible, { teammatesPaused = false, batchSize = 3, tried = new Map(), settled = new Set() } = {}) {
  const own = (eligible || []).filter((request) => request.ownRequest !== false);
  const teammates = teammatesPaused
    ? []
    : (eligible || []).filter((request) => request.ownRequest === false);
  return fairBatch([...own, ...teammates], { tried, settled, batchSize });
}

// Candidate IDs referenced by open pending requests or active protected-sub
// notes whose states were not included in the top-500 listOutreachStates read.
// Hydrating these prevents an already-delivered request whose candidate fell
// past the recency cap from re-entering syntheticProtectedRequests, stealing a
// batch slot, counting as waiting, or firing a false unsent alert (2026-12-17).
export function missingStateCandidateIds({
  readHistory = [],
  subs = null,
  lookups = {},
  picks = {},
  states = [],
  now = Date.now(),
  windowMs = PROTECTED_WATCH_WINDOW_MS,
} = {}) {
  const have = new Set(
    (states || []).map((state) => clean(state?.candidateUserId)).filter(Boolean),
  );
  const missing = new Set();
  const add = (id) => {
    const cleaned = clean(id);
    if (cleaned && !have.has(cleaned)) missing.add(cleaned);
  };
  for (const row of readHistory || []) {
    if (REQUEST_STATUSES.has(row?.status)) add(row?.candidateUserId);
  }
  const activeWindowMs = Math.max(Number(windowMs) || 0, PROTECTED_WATCH_WINDOW_MS);
  for (const sub of subs?.values?.() || []) {
    const receivedMs = Date.parse(sub?.receivedAt || "");
    if (!Number.isFinite(receivedMs) || receivedMs < now - activeWindowMs) continue;
    const pick = picks?.[sub.requestId];
    if (pick?.action === "send") add(pick.candidateUserId);
    const lookup = lookups?.[sub.requestId];
    if (lookup?.status === "resolved") add(lookup.candidateUserId);
  }
  return [...missing];
}

function mergeStatesByCandidate(primary = [], extra = []) {
  if (!extra?.length) return primary || [];
  const seen = new Set(
    (primary || []).map((state) => clean(state?.candidateUserId)).filter(Boolean),
  );
  const merged = [...(primary || [])];
  for (const state of extra) {
    const id = clean(state?.candidateUserId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push(state);
  }
  return merged;
}

export function teammateNudgeUnseen(state, visibleRequestIds) {
  const ownerMatchId = clean(state?.followup?.ownerMatchId);
  return Boolean(
    visibleRequestIds &&
    ownerMatchId &&
    state?.matches?.[ownerMatchId]?.ownRequest === false &&
    !visibleRequestIds.has(ownerMatchId)
  );
}

export function closedRequestStatuses(history) {
  const closed = new Map();
  for (const request of history || []) {
    const id = clean(request?.id);
    const status = lower(request?.status);
    if (id && status && !REQUEST_STATUSES.has(status)) closed.set(id, status);
  }
  return closed;
}

// Which of the candidate's requests this one is, which picks the first-email
// or another-request copy. David's own rows count as they always did. A
// teammate's row (agency view, 2026-10-12) counts only once this lane has
// emailed about it, so a candidate whose earlier requests sat on Vanessa's or
// Alzen's seat unanswered still gets a first email, not "another request".
export function requestOrdinal(request, history, state = null) {
  const counted = (row) => (
    row.id === request.id ||
    row.ownRequest !== false ||
    Boolean(state?.matches?.[row.id]?.sentAt)
  );
  const visible = (history || [])
    .filter((row) => row.candidateUserId === request.candidateUserId && counted(row));
  // A teammate's request we already emailed about still counts when its row is
  // missing from this read (a fallback read, the agency view switched off, a
  // teammate taken off the list), so David's next request is not sent as a
  // first email into a conversation that already exists.
  const seen = new Set((history || []).map((row) => row.id));
  const emailedTeammateRows = Object.entries(state?.matches || {})
    .filter(([id, match]) => (
      id !== request.id && !seen.has(id) && match?.ownRequest === false && match?.sentAt
    ))
    .map(([id, match]) => ({ id, createdAtMs: finiteDate(match.requestCreatedAt) ?? finiteDate(match.sentAt) }));
  const rows = [...visible, ...emailedTeammateRows]
    .sort((left, right) => (
      (left.createdAtMs ?? Number.MAX_SAFE_INTEGER) - (right.createdAtMs ?? Number.MAX_SAFE_INTEGER)
      || left.id.localeCompare(right.id)
    ));
  const index = rows.findIndex((row) => row.id === request.id);
  return index >= 0 ? index + 1 : rows.length + 1;
}

export function eligibleNewRequests(
  history,
  config = outreachConfig(),
  states = [],
  exceptions = [],
  { now = Date.now() } = {},
) {
  const delivered = new Set();
  for (const state of states || []) {
    for (const [requestId, record] of Object.entries(state?.matches || {})) {
      if (record?.sentAt) delivered.add(requestId);
    }
  }
  // Accepted by the Mailroom but not yet sent (the dispatch window is closed or
  // a brake is armed). reconcileQueuedMailroomMatches finishes these from the
  // Mailroom's status alone; re-running the whole send path every tick would
  // spend Paraform and Gmail reads to learn nothing.
  const inFlight = queuedMailroomMatchIds(states);
  // While a candidate has a Mailroom send queued, their other roles wait too:
  // otherwise a second role would open its own conversation before the first
  // exists to thread onto.
  const inFlightCandidates = queuedMailroomCandidateIds(states, { now });
  // Exceptions are keyed by request id. A protected note's row names whoever
  // the lookup or a staff pick says it is about, so a hold recorded for one
  // person (a first, wrong pick) never holds the row for another (2026-11-06
  // second review): staff re-picking B after A was held off-market or
  // do-not-contact would otherwise never email B.
  const syntheticCandidate = new Map((history || [])
    .filter((request) => request?.synthetic)
    .map((request) => [clean(request.id), clean(request.candidateUserId)]));
  exceptions = (exceptions || []).filter((row) => {
    const candidate = syntheticCandidate.get(clean(row?.requestId));
    return !(candidate && clean(row?.candidateUserId) && clean(row.candidateUserId) !== candidate);
  });
  const recoverable = (exceptions || []).filter((row) => (
    row?.status === "open" && (
      row?.retryable === true ||
      RECOVERABLE_EXCEPTION_CODES.has(clean(row?.code))
    )
  ));
  const retryDue = (row) => (
    finiteDate(row?.lastSeenAt) == null ||
    finiteDate(row?.lastSeenAt) <= now - exceptionRetryDelayMs(row)
  );
  const retryAuthorized = new Set(
    recoverable
      // Only a recoverable exception may re-enter the queue. A missing email
      // becomes sendable the moment David adds it; a candidate-replied hold
      // never does.
      .filter(retryDue)
      .map((row) => clean(row?.requestId))
      .filter(Boolean),
  );
  // INCIDENT 2026-07-29. The retry interval above used to be reachable only
  // through `retryAuthorized`, i.e. only for a request whose Paraform reached-out
  // marker was already set. A still-unreached request satisfied the plain
  // eligibility test on its own, so a known-blocked request was re-attempted on
  // EVERY tick: one live case logged 1,361 attempts in 9h39m (one per ~26s), each
  // burning a Gmail search, up to twenty thread reads, a Calendar query, and one
  // of only three batch slots. Three such requests at once would have starved
  // every new request. The interval now applies to both admission paths.
  const retryThrottled = new Set(
    recoverable
      .filter((row) => !retryDue(row))
      .map((row) => clean(row?.requestId))
      .filter(Boolean),
  );
  // An off-market hold is a human decision, not a transient failure. Without this
  // the request stays pending and unreached forever, so every tick would
  // re-process it, re-throw, and burn a batch slot — starving real work.
  const humanHeld = new Set(
    (exceptions || [])
      .filter((row) => (
        row?.status === "open" &&
        HUMAN_HELD_EXCEPTION_CODES.has(clean(row?.code))
      ))
      .map((row) => clean(row?.requestId))
      .filter(Boolean),
  );
  const systemHeld = new Set(
    (exceptions || [])
      .filter((row) => (
        row?.status === "open" &&
        (
          SYSTEM_HELD_EXCEPTION_CODES.has(clean(row?.code)) ||
          (
            row?.retryable !== true &&
            !RECOVERABLE_EXCEPTION_CODES.has(clean(row?.code)) &&
            !HUMAN_HELD_EXCEPTION_CODES.has(clean(row?.code))
          )
        )
      ))
      .map((row) => clean(row?.requestId))
      .filter(Boolean),
  );
  return (history || []).filter((request) => (
    REQUEST_STATUSES.has(request.status) &&
    // GUARDRAIL: never outreach a protected recruiter's role (e.g. Kyra's).
    !protectedRecruiterForRoleTitle(request.roleName) &&
    !humanHeld.has(request.id) &&
    !systemHeld.has(request.id) &&
    !retryThrottled.has(request.id) &&
    !inFlight.has(request.id) &&
    !inFlightCandidates.has(request.candidateUserId) &&
    (
      (
        retryAuthorized.has(request.id) &&
        (
          !paraformCandidateRecipientPremark(request) ||
          candidateRecipientPremarkArmed(request, config)
        )
      ) ||
      automaticRequestMarkerEligible(request, config) ||
      protectedSubAdmissible(request, config)
    ) &&
    !delivered.has(request.id)
  )).sort((left, right) => left.createdAtMs - right.createdAtMs || left.id.localeCompare(right.id));
}

export function queuedMailroomMatchIds(states = []) {
  const ids = new Set();
  for (const state of states || []) {
    for (const [key, record] of Object.entries(state?.outbox || {})) {
      if (
        key.startsWith("match:") &&
        record?.status === "queued" &&
        record?.transport === "mailroom-sendgrid" &&
        clean(record?.mailroomDedupeKey)
      ) {
        ids.add(clean(record.requestId) || key.slice("match:".length));
      }
    }
  }
  return ids;
}

// A candidate's other roles wait for a queued Mailroom send only while it is
// fresh. A row can stay queued indefinitely (the lane switched off, a brake),
// and one stuck row must not silently hold every other role until expiry.
const MAILROOM_SIBLING_HOLD_MS = 12 * HOUR_MS;

export function openMailroomMatch(state, { excludeRequestId = null, now = Date.now() } = {}) {
  for (const [key, record] of Object.entries(state?.outbox || {})) {
    if (!key.startsWith("match:") || record?.transport !== "mailroom-sendgrid") continue;
    if (!clean(record?.mailroomDedupeKey) || !["queued", "claimed"].includes(record?.status)) continue;
    const requestId = clean(record.requestId) || key.slice("match:".length);
    if (excludeRequestId && requestId === clean(excludeRequestId)) continue;
    const since = finiteDate(record.queuedAt) ?? finiteDate(record.claimedAt);
    if (since != null && now - since > MAILROOM_SIBLING_HOLD_MS) continue;
    return { requestId, status: record.status };
  }
  return null;
}

export function queuedMailroomCandidateIds(states = [], { now = Date.now() } = {}) {
  const ids = new Set();
  for (const state of states || []) {
    if (openMailroomMatch(state, { now }) && clean(state?.candidateUserId)) {
      ids.add(clean(state.candidateUserId));
    }
  }
  return ids;
}

export function pendingBackfillRequests(history, states = []) {
  const delivered = new Set();
  for (const state of states || []) {
    for (const [requestId, record] of Object.entries(state?.matches || {})) {
      if (record?.sentAt) delivered.add(requestId);
    }
  }
  return (history || []).filter((request) => (
    REQUEST_STATUSES.has(request.status) &&
    // GUARDRAIL: never backfill outreach for a protected recruiter's role.
    !protectedRecruiterForRoleTitle(request.roleName) &&
    !delivered.has(request.id)
  )).sort((left, right) => (
    (left.createdAtMs ?? Number.MAX_SAFE_INTEGER) -
      (right.createdAtMs ?? Number.MAX_SAFE_INTEGER)
    || left.id.localeCompare(right.id)
  ));
}

// Operator read (2026-10-15, David: "email the expired ones too"): requests
// Paraform shows as expired that this lane never delivered. On Paraform's
// Expired tab these are the rows nobody has actioned yet; each is sent, if
// at all, one at a time through send-expired-without-digest.
export function expiredUnsentRequests(history, states = []) {
  const delivered = new Set();
  for (const state of states || []) {
    for (const [requestId, record] of Object.entries(state?.matches || {})) {
      if (record?.sentAt) delivered.add(requestId);
    }
  }
  return (history || []).filter((request) => (
    (lower(request.status) === "expired" || request.state === "EXPIRED") &&
    !protectedRecruiterForRoleTitle(request.roleName) &&
    !delivered.has(request.id)
  )).sort((left, right) => (
    (left.createdAtMs ?? Number.MAX_SAFE_INTEGER) - (right.createdAtMs ?? Number.MAX_SAFE_INTEGER)
    || left.id.localeCompare(right.id)
  ));
}

function displayName(name) {
  return clean(name).replace(/^[^\p{L}\p{N}]+/u, "").trim();
}

function firstName(name) {
  return displayName(name).split(/\s+/)[0] || "there";
}

export function normalizeOperatorContactOverride(request, override) {
  if (!override) return null;
  const email = normalizeEmail(override.email);
  if (!email) {
    const error = new Error("operator contact override requires a valid email");
    error.code = "OUTREACH_OPERATOR_EMAIL_INVALID";
    throw error;
  }
  return {
    name: displayName(override.name || request?.candidateName),
    email,
    source: "operator_paraform_profile",
    discovery: null,
  };
}

export function candidateEmailFromRecord(record) {
  const existing = firstEmail(record);
  if (existing) return existing;
  const candidates = [
    record,
    record?.candidate_user,
    record?.candidateUser,
    record?.candidate,
    record?.item,
  ].filter((value) => value && typeof value === "object");
  for (const candidate of candidates) {
    for (const key of [
      "email",
      "emails",
      "candidate_email",
      "to_use_email",
      "user_email",
      "user_emails",
    ]) {
      const values = Array.isArray(candidate[key])
        ? candidate[key]
        : [candidate[key]];
      for (const value of values) {
        const email = normalizeEmail(
          typeof value === "object"
            ? value?.value || value?.email || value?.address
            : value,
        );
        if (email) return email;
      }
    }
  }
  return "";
}

export async function candidateEmailFromParaformSources(
  candidateUserId,
  batchRecord,
  { trpcGetImpl = trpcGet } = {},
) {
  const batchEmail = candidateEmailFromRecord(batchRecord);
  if (batchEmail) return { email: batchEmail, snapshot: null };

  // Paraform's current profile header merges candidate-user data with this
  // candidate snapshot. The batch record can have an empty emails[] even when
  // the profile visibly has an address, so check the same snapshot before
  // falling through to the existing Gmail + Calendar corroboration path.
  const id = clean(candidateUserId);
  const snapshot = id
    ? await trpcGetImpl("candidates.getCandidateByCandidateUserId", id)
      .catch(() => null)
    : null;
  return {
    email: candidateEmailFromRecord(snapshot),
    snapshot,
  };
}

export async function candidateContact(
  request,
  config,
  override = null,
  { trpcGetImpl = trpcGet } = {},
) {
  const rows = await trpcGetImpl("candidateUser.getCandidateUsersByIds", {
    candidate_user_ids: [request.candidateUserId],
  });
  const record = (Array.isArray(rows) ? rows : [rows]).find(
    (row) => clean(row?.id) === clean(request.candidateUserId),
  ) || (Array.isArray(rows) ? rows[0] : rows);
  // Paraform's candidate batch read returns several source-dependent shapes.
  // The detail UI already uses the recursive contact shape; reading only the
  // two top-level fields made real profile emails look absent.
  const { email, snapshot } = await candidateEmailFromParaformSources(
    request.candidateUserId,
    record,
    { trpcGetImpl },
  );
  const name = displayName(
    record?.name ||
    record?.candidate?.name ||
    snapshot?.name ||
    snapshot?.candidate?.name ||
    request.candidateName,
  );
  const operatorContact = normalizeOperatorContactOverride(
    { ...request, candidateName: name || request.candidateName },
    override,
  );
  if (operatorContact) return operatorContact;
  if (email) {
    return {
      name,
      email,
      source: "paraform",
      discovery: null,
    };
  }
  const discovery = await discoverCandidateContact({
    candidateName: name,
    mailbox: config.mailbox,
    linkedinUser:
      request.linkedinUser ||
      record?.linkedin_user ||
      record?.candidate?.linkedin_user ||
      snapshot?.linkedin_user ||
      snapshot?.candidate?.linkedin_user ||
      "",
  });
  // Every discovery call already knows whether both halves are usable. Latch it so
  // health can stop guessing (2026-07-29 incident).
  await recordContactCapability({
    calendarOk: !discovery.calendarError,
    calendarCode: discovery.calendarError || null,
    gmailOk: !discovery.gmailError,
    gmailCode: discovery.gmailError || null,
    source: "discovery",
  }).catch(() => null);
  if (discovery.email) {
    return {
      name,
      email: discovery.email,
      source: discovery.confidence,
      discovery,
    };
  }
  if (!email) {
    const error = new Error("candidate has no deliverable email");
    error.code = "OUTREACH_NO_EMAIL";
    error.discovery = discovery;
    throw error;
  }
}

async function paraformOutreachWrite(stage, operation) {
  try {
    const result = await operation();
    // The write itself is the recovery canary. Clearing is generation-safe:
    // an older success cannot erase a newer AUTH_EXPIRED report.
    await reportParaformWriteAuthSuccess({
      lane: "paraai_outreach",
      stage,
    }).catch(() => null);
    return result;
  } catch (error) {
    if (error?.code === "AUTH_EXPIRED") {
      error.outreachStage ||= stage;
      // Never let an observability-store problem mask the original 401.
      await reportParaformWriteAuthFailure({
        lane: "paraai_outreach",
        stage,
      }).catch(() => null);
    }
    throw error;
  }
}

export async function ensureMatchDigest(request) {
  let digest = await trpcGet("matchDigest.getDigestForCandidate", {
    candidateUserId: request.candidateUserId,
  });
  const visible = () => (digest?.roles || []).some(
    (role) => clean(role?.roleId) === request.roleId,
  );
  if (!visible()) {
    await paraformOutreachWrite("digest_mutation", () => trpcPost(
      "matchDigest.createOrAddRoles",
      {
        candidateUserId: request.candidateUserId,
        submissionRequestIds: [request.id],
      },
      1,
    ));
    digest = await trpcGet("matchDigest.getDigestForCandidate", {
      candidateUserId: request.candidateUserId,
    });
  }
  if (!digest?.digestId || !visible()) {
    const error = new Error("match digest write did not read back");
    error.code = "OUTREACH_DIGEST_NOT_VISIBLE";
    throw error;
  }
  return {
    digestId: digest.digestId,
    digestUrl: `https://www.paraform.com/digest/${digest.digestId}`,
    roles: digest.roles || [],
  };
}

export async function verifyPendingDigestUnavailable(
  request,
  {
    ensureDigestImpl = ensureMatchDigest,
    readStatusImpl = (candidateUserId) => trpcGet(
      "matchDigest.getRequestIdsByStatus",
      { candidateUserId },
    ),
    readDigestImpl = (candidateUserId) => trpcGet(
      "matchDigest.getDigestForCandidate",
      { candidateUserId },
    ),
    // The tick calls this having ALREADY watched the mutation fail inside the
    // candidate lock. Re-firing it would be a second pointless write against a
    // vendor that just refused. An operator call passes nothing and still
    // re-proves the failure itself, exactly as before.
    observedError = null,
  } = {},
) {
  let vendorError = observedError || undefined;
  if (!vendorError) {
    try {
      await ensureDigestImpl(request);
    } catch (error) {
      vendorError = error;
    }
  }
  if (!vendorError) {
    const error = new Error("the Paraform digest is now available; use the normal send path");
    error.code = "OUTREACH_DIGEST_NOW_AVAILABLE";
    throw error;
  }
  if (!isPendingDigestUnavailableError(vendorError)) {
    throw vendorError;
  }
  // One read after the other, never together (2026-10-15). Both go through the
  // request lanes' cross-lane mutex, which waits only 400 ms: the second of two
  // parallel reads always found the first still holding it and failed as
  // PARAFORM_REQUEST_LANES_COOLING_DOWN. Every teammate's request lands here
  // (Paraform will not add it to David's digest), so none of them could send:
  // one Vanessa request was retried 196 times until it expired.
  const status = await readStatusImpl(request.candidateUserId);
  const digest = await readDigestImpl(request.candidateUserId);
  if (!pendingNoDigestOverrideEligible(request, vendorError, status, digest)) {
    const error = new Error(
      "pending no-digest recovery was not re-verified against current Paraform state",
    );
    error.code = "OUTREACH_PENDING_NO_DIGEST_UNVERIFIED";
    throw error;
  }
  return {
    eligible: true,
    reason: PENDING_DIGEST_UNAVAILABLE_REASON,
    requestId: request.id,
    pending: true,
    digestable: true,
    digestAbsent: true,
  };
}

function copyForMatch({ request, ordinal, contact, digest, roleUrl, signatureFollows }) {
  const input = {
    firstName: firstName(contact.name || request.candidateName),
    roleName: request.roleName,
    companyName: request.companyName,
    roleUrl,
    digestUrl: digest?.digestUrl || null,
  };
  return ordinal === 1
    ? initialMatchCopy(input)
    : additionalMatchCopy({
        ...input,
        ordinal,
        variationSeed: request.id,
        signatureFollows,
      });
}

async function threadForMatch({ state, request, mailbox, digestUrl }) {
  // The explicitly confirmed expired-request override has no Paraform digest.
  // It must start a standalone Gmail conversation, never attach itself to some
  // older outreach thread just because the candidate is the same.
  if (!clean(digestUrl)) {
    return { thread: null, context: null, anchorStatus: "none" };
  }
  if (state?.threadId) {
    try {
      const thread = await getThread(mailbox, state.threadId);
      const anchorStatus = threadDigestAnchorStatus(thread, digestUrl);
      if (anchorStatus === "delivered") {
        const context = threadReplyContext(thread);
        if (context) return { thread, context, anchorStatus };
      }
      if (anchorStatus === "draft") {
        return { thread, context: null, anchorStatus };
      }
    } catch {
      // A stale state thread must not prevent exact digest-anchor discovery.
    }
  }
  const found = await findDigestThread(mailbox, state?.candidateEmail, digestUrl);
  if (found?.context) {
    return {
      thread: found.thread,
      context: found.context,
      anchorStatus: "delivered",
    };
  }
  return { thread: null, context: null, anchorStatus: "none" };
}

// A protected sub replies on the candidate's live Gmail conversation, whatever
// role started it, as long as we actually sent something on it (a thread that
// holds only a draft is not a conversation the candidate has seen).
async function protectedSubThread({ state, mailbox, getThreadImpl = getThread }) {
  if (!state?.threadId) return { thread: null, context: null, anchorStatus: "none" };
  try {
    const thread = await getThreadImpl(mailbox, state.threadId);
    const delivered = (thread?.messages || []).some((message) => (
      (message?.labelIds || []).includes("SENT") &&
      !(message?.labelIds || []).includes("DRAFT")
    ));
    const context = delivered ? threadReplyContext(thread) : null;
    if (context) return { thread, context, anchorStatus: "delivered" };
  } catch {
    // An unreadable thread starts a new conversation rather than guessing.
  }
  return { thread: null, context: null, anchorStatus: "none" };
}

// ── Mailroom conversations (David, 2026-09-28) ───────────────────────────────
// A conversation the Mailroom started has no Gmail thread: SendGrid delivers it
// and nothing lands in Gmail Sent. The state carries the conversation instead,
// as the RFC-822 Message-IDs the Mailroom stamped on each email we sent, so a
// later role or a nudge can reply on it with In-Reply-To/References exactly the
// way the candidate's mail client threads it. At most one conversation is
// active: starting a Mailroom conversation clears `threadId`, and any Gmail
// delivery clears `mailroomConversation`.
const MAX_MAILROOM_REFERENCES = 20;
const MAX_MAILROOM_IDS_KEPT = 40;
const MAILROOM_REPLY_SEARCH_LIMIT = 10;
const DAY_MS = 24 * HOUR_MS;

// Same shape as threadReplyContext() for a Gmail thread, or null. A later role
// replies on the conversation only when it was started with this candidate's
// exact digest, mirroring the Gmail digest-anchor rule; follow-ups pass no
// digest and always reply on the active conversation.
export function mailroomConversationContext(state, digestUrl = undefined) {
  const conversation = state?.mailroomConversation;
  const ids = (conversation?.messageIds || []).map(clean).filter(Boolean);
  const subject = clean(conversation?.subject);
  if (!ids.length || !subject) return null;
  if (digestUrl !== undefined) {
    if (!clean(digestUrl) || clean(conversation.digestUrl) !== clean(digestUrl)) return null;
  }
  const recent = ids.slice(-MAX_MAILROOM_REFERENCES);
  return {
    threadId: null,
    originalSubject: subject,
    replySubject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
    inReplyTo: recent[recent.length - 1],
    references: recent.join(" "),
    transport: "mailroom-sendgrid",
  };
}

export function nextMailroomConversation(state, {
  start = false,
  messageId = null,
  subject = null,
  digestUrl = null,
  dedupeKey = null,
  sentAt = null,
} = {}) {
  const id = clean(messageId);
  if (start) {
    // Without the Message-ID nothing can ever reply on it, so do not pretend a
    // conversation exists; the next role simply starts a new one.
    if (!id) return null;
    return {
      subject: clean(subject),
      digestUrl: clean(digestUrl) || null,
      startedAt: sentAt,
      messageIds: [id],
      dedupeKeys: [clean(dedupeKey)].filter(Boolean),
    };
  }
  const current = state?.mailroomConversation;
  if (!current) return null;
  return {
    ...current,
    messageIds: [...(current.messageIds || []), id].filter(Boolean).slice(-MAX_MAILROOM_IDS_KEPT),
    dedupeKeys: [...(current.dedupeKeys || []), clean(dedupeKey)]
      .filter(Boolean)
      .slice(-MAX_MAILROOM_IDS_KEPT),
  };
}

const gmailSearchPhrase = (value) => `"${clean(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

// A SendGrid email leaves no copy in Gmail, so there is no thread to read. The
// candidate's reply still lands in the mailbox. Find it by who wrote it, or by
// the candidate-unique digest URL their client quotes back, and keep inbound
// messages that are from the candidate or that reference one of our Mailroom
// Message-IDs. Returns a synthetic { id, messages } thread so every existing
// reader (inboundMessagesAfter, candidateRepliedAfter, the intent classifier)
// runs unchanged. It fails SAFE like the Gmail reader: any mail from the
// candidate after the conversation began counts as a reply. A Gmail error
// propagates, so a failed read is never mistaken for silence.
export async function mailroomReplyThread(state, {
  mailbox,
  searchImpl = searchThreads,
  threadImpl = getThread,
} = {}) {
  const conversation = state?.mailroomConversation;
  const startedMs = finiteDate(conversation?.startedAt);
  const email = lower(state?.candidateEmail);
  if (!conversation || startedMs == null || !email) return null;
  const ours = new Set(
    (conversation.messageIds || []).map((id) => lower(id)).filter(Boolean),
  );
  const candidate = canonicalAddress(email);
  const terms = [`from:${gmailSearchPhrase(email)}`];
  if (clean(conversation.digestUrl)) terms.push(gmailSearchPhrase(conversation.digestUrl));
  const who = terms.length > 1 ? `{${terms.join(" ")}}` : terms[0];
  // One minute of slack: Gmail's after: is second-granular and clocks differ.
  const afterSeconds = Math.max(0, Math.floor(startedMs / 1000) - 60);
  const refs = await searchImpl(
    mailbox,
    `${who} after:${afterSeconds} -in:sent -in:drafts`,
    MAILROOM_REPLY_SEARCH_LIMIT,
  );
  const messages = [];
  let replyThreadId = null;
  for (const ref of refs || []) {
    const thread = await threadImpl(mailbox, ref.id);
    for (const message of thread?.messages || []) {
      const labels = message?.labelIds || [];
      if (labels.includes("SENT") || labels.includes("DRAFT")) continue;
      if (Number(message?.internalDate || 0) <= startedMs) continue;
      const fromCandidate = headerAddresses(message, "From").includes(candidate);
      const referenced = [
        ...(String(headerValue(message, "In-Reply-To") || "").match(/<[^<>\s]+>/g) || []),
        ...(String(headerValue(message, "References") || "").match(/<[^<>\s]+>/g) || []),
      ].some((id) => ours.has(id.toLowerCase()));
      if (!fromCandidate && !referenced) continue;
      messages.push(message);
      replyThreadId ||= clean(thread?.id || ref.id) || null;
    }
  }
  messages.sort((left, right) => Number(left?.internalDate || 0) - Number(right?.internalDate || 0));
  return { id: replyThreadId, messages, synthetic: true };
}

// SendGrid bounces never reach Gmail; the Mailroom records them from signed
// delivery events. Newest send first, bounded.
export async function mailroomConversationBounce(state, {
  statusImpl = readMailroomOutreachStatus,
} = {}) {
  const keys = (state?.mailroomConversation?.dedupeKeys || []).slice(-6).reverse();
  const current = canonicalAddress(state?.candidateEmail);
  for (const key of keys) {
    const status = await statusImpl(key).catch(() => null);
    // A bounce for an address the candidate has since replaced is history,
    // not a reason to hold the new address.
    if (current && clean(status?.to_email) && canonicalAddress(status.to_email) !== current) continue;
    const bounce = mailroomBounceFromStatus(status);
    if (bounce) return bounce;
  }
  return null;
}

export function messageForMatch({
  mailbox,
  request,
  copy,
  context,
  draftThreadId,
  signatureHtml,
}) {
  const actionKey = `match:${request.id}`;
  return {
    actionKey,
    from: `David Phillips <${mailbox}>`,
    to: request.candidateEmail,
    subject: context?.replySubject || initialSubject(request.companyName),
    messageId: deterministicMessageId(actionKey),
    ...(context ? {
      threadId: context.threadId,
      inReplyTo: context.inReplyTo,
      references: context.references,
    } : draftThreadId ? { threadId: draftThreadId } : {}),
    bodyText: copy.text,
    // The full signature belongs on every email that starts a conversation
    // and never on a reply within an existing one.
    bodyHtml: !context && signatureHtml
      ? `${copy.html}<br>\n${signatureHtml}`
      : copy.html,
  };
}

function matchRecord({
  request,
  ordinal,
  roleUrl,
  digest,
  copy,
  sent,
  sentAt,
  deliveryMode,
  transport = "gmail",
}) {
  const providerMessageId = sent?.providerMessageId || sent?.id || null;
  return {
    requestId: request.id,
    ordinal,
    roleId: request.roleId,
    roleName: request.roleName,
    companyName: request.companyName,
    roleUrl,
    digestId: digest?.digestId || null,
    digestOmitted: !digest?.digestId,
    deliveryMode,
    transport,
    sentAt,
    gmailMessageId: transport === "gmail" ? sent?.id || null : null,
    providerMessageId: transport === "gmail" ? null : providerMessageId,
    mailroomRowId: sent?.mailroomRowId || null,
    copyVariant: copy.variant,
    ...(deliveryMode === PROTECTED_SUB_DELIVERY_MODE ? { protectedSub: true } : {}),
    // A teammate's request (agency view, 2026-10-12); David's records are unchanged.
    ...(request.ownRequest === false
      ? {
        ownRequest: false,
        recruiterKey: request.recruiterKey || null,
        requestCreatedAt: request.createdAt || null,
      }
      : {}),
  };
}

export function planDeliveredMatch(state, {
  request,
  ordinal,
  roleUrl,
  digest,
  copy,
  sent,
  sentAt,
  messageId,
  deliveryMode = "digest",
  transport = "gmail",
  armFollowup = true,
  // Set only by the automatic Mailroom path: { start, messageId, dedupeKey }.
  // Relief and bundle sends pass nothing and keep their exact old behaviour.
  mailroom = null,
}) {
  const previousFollowup = state.followup;
  // Every rating-protected sub gets the two generic nudges an initial request
  // gets (David, 2026-11-04), whichever role number it is for this person.
  const protectedSub = deliveryMode === PROTECTED_SUB_DELIVERY_MODE;
  const remaining = ordinal === 1 || protectedSub ? 2 : 1;
  const mailroomConversation = mailroom
    ? nextMailroomConversation(state, {
        start: mailroom.start === true,
        messageId: mailroom.messageId,
        // Later-request copy carries no subject of its own (the message does),
        // so the caller passes the subject that actually went out.
        subject: mailroom.subject || copy.subject,
        digestUrl: digest?.digestUrl || null,
        dedupeKey: mailroom.dedupeKey,
        sentAt,
      })
    // A Gmail delivery makes Gmail the active conversation again.
    : transport === "gmail" ? null : state.mailroomConversation || null;
  const next = {
    ...state,
    threadId: mailroom ? null : sent?.threadId || state.threadId || null,
    threadSubject: mailroom?.start === true
      ? mailroom.subject || copy.subject || null
      : state.threadSubject || copy.subject || null,
    mailroomConversation,
    ...(digest?.digestId ? {
      digestId: digest.digestId,
      digestUrl: digest.digestUrl,
    } : {}),
    latestMatchId: request.id,
    lastOutboundAt: sentAt,
    // Written once: the conversation anchor the reply window is measured from.
    firstOutboundAt: state.firstOutboundAt || sentAt,
    matches: {
      ...(state.matches || {}),
      [request.id]: matchRecord({
        request, ordinal, roleUrl, digest, copy, sent, sentAt, deliveryMode, transport,
      }),
    },
    outbox: {
      ...(state.outbox || {}),
      [`match:${request.id}`]: {
        ...(state.outbox?.[`match:${request.id}`] || {}),
        status: "delivered",
        messageId,
        gmailMessageId: transport === "gmail" ? sent?.id || null : null,
        threadId: transport === "gmail"
          ? sent?.threadId || state.threadId || null
          : null,
        deliveredAt: sentAt,
        deliveryMode,
        transport,
        providerMessageId: transport === "gmail"
          ? null
          : sent?.providerMessageId || sent?.id || null,
        mailroomRowId: sent?.mailroomRowId || null,
        ...(mailroom ? {
          mailroomDedupeKey: mailroom.dedupeKey || null,
          rfc822MessageId: mailroom.messageId || null,
        } : {}),
      },
    },
    // A candidate who has already replied never gets a re-armed nudge ladder,
    // even when an operator explicitly overrides the send for a new role.
    followup: (!armFollowup || state.repliedAt || state.stoppedReason) ? null : {
      ownerMatchId: request.id,
      ordinal: protectedSub ? 1 : ordinal,
      number: 1,
      remaining,
      dueAt: new Date(Date.parse(sentAt) + TWO_DAYS_MS).toISOString(),
      roleId: request.roleId,
      roleName: request.roleName,
      companyName: request.companyName,
      roleUrl,
    },
  };
  return appendOutreachJournal(next, "match_delivered", {
    requestId: request.id,
    ordinal,
    deliveryMode,
    transport,
    ...(armFollowup ? {} : { followupSuppressed: true }),
    ...(previousFollowup ? {
      supersededFollowupFor: previousFollowup.ownerMatchId,
    } : {}),
  });
}

async function writeReachedOut(requestId) {
  await paraformOutreachWrite("mark_reached_out", () => trpcPost(
    "submissionRequest.markReachedOutToCandidate",
    { id: requestId },
    1,
  ));
}

async function markReachedOut(requestId, { teammates = false } = {}) {
  await writeReachedOut(requestId);
  const history = await readSubmissionRequestHistory(
    teammates ? { teammates: true, ownRead: false } : { teammates: false },
  );
  const visible = history.find((request) => request.id === requestId);
  if (!visible?.reachedOut) {
    const error = new Error("Paraform reached-out marker did not read back");
    error.code = "OUTREACH_REACHED_OUT_NOT_VISIBLE";
    throw error;
  }
  return visible;
}

async function saveUncertainOutbox(
  state,
  actionKey,
  messageId,
  error,
  { transport = "gmail" } = {},
) {
  const uncertain = appendOutreachJournal({
    ...state,
    outbox: {
      ...(state.outbox || {}),
      [actionKey]: {
        ...(state.outbox?.[actionKey] || {}),
        status: "uncertain",
        messageId,
        errorCode: clean(error?.code || "GMAIL_SEND_UNKNOWN"),
        uncertainAt: new Date().toISOString(),
        transport,
      },
    },
  }, `${transport === "gmail" ? "gmail" : "mailroom"}_delivery_uncertain`, {
    actionKey,
    transport,
  });
  return saveOutreachState(uncertain, state.revision).catch(() => uncertain);
}

// What a failed Mailroom hand-off allows next. A row the Mailroom parked for
// review is the one outcome a human must reconcile, so it is recorded as
// uncertain and held. Every other failure (unreachable, refused, lost
// response) leaves the claim on the Mailroom transport and retries on the same
// deterministic dedupe key, which the Mailroom accepts at most once.
async function mailroomDeliveryFailure(state, message, error) {
  if (error?.provablyUnsent) {
    // A definite refusal with no Mailroom row: nothing was sent, so release
    // the claim. The next attempt routes afresh (Gmail, if the lane is off).
    const current = state.outbox?.[message.actionKey] || {};
    await saveOutreachState(appendOutreachJournal({
      ...state,
      outbox: {
        ...(state.outbox || {}),
        [message.actionKey]: {
          ...current,
          status: "released",
          releasedAt: new Date().toISOString(),
          releaseCode: clean(error.code),
          releaseDetail: clean(error.detail || error.message).slice(0, 160) || null,
        },
      },
    }, "mailroom_delivery_refused", {
      actionKey: message.actionKey,
      status: Number(error.status) || null,
    }), state.revision).catch(() => null);
    const refused = new Error(
      `Mailroom refused the send and holds no row; nothing was sent (${clean(error.detail || error.message).slice(0, 120)})`,
    );
    refused.code = "OUTREACH_MAILROOM_REFUSED";
    refused.cause = error;
    refused.outreachStage = "mailroom_delivery";
    refused.provablyUnsent = true;
    return refused;
  }
  if (error?.code === "OUTREACH_MAILROOM_PARKED") {
    await saveUncertainOutbox(state, message.actionKey, message.messageId, error, {
      transport: "mailroom-sendgrid",
    });
    return error;
  }
  const retry = new Error(
    `Mailroom delivery retries on the same outbox key: ${clean(error?.code || error?.message) || "unknown"}`,
  );
  retry.code = "OUTREACH_MAILROOM_RETRY";
  retry.cause = error;
  retry.outreachStage = "mailroom_delivery";
  return retry;
}

// Read a candidate's conversation and decide what it authorizes, WITHOUT writing
// anything. The send path and the held-backlog review share this so a reported
// verdict and an acted-on verdict can never disagree.
export async function assessOutreachThread({
  state,
  config = outreachConfig(),
  history = [],
  threadImpl = getThread,
  classifyImpl = classifyInboundIntent,
  declineImpl = classifyDeclinedRoles,
  mailroomThreadImpl = mailroomReplyThread,
  mailroomBounceImpl = mailroomConversationBounce,
} = {}) {
  // A Mailroom conversation has no Gmail thread; its replies are found by search
  // and its bounces come from the Mailroom's delivery events.
  const mailroomActive = !state?.threadId && Boolean(state?.mailroomConversation);
  if (!state?.threadId && !mailroomActive) return { checked: false };
  const thread = mailroomActive
    ? await mailroomThreadImpl(state, { mailbox: config.mailbox }).catch(() => null)
    : await threadImpl(config.mailbox, state.threadId).catch(() => null);
  if (!thread) return { checked: false };
  const anchor = mailroomActive
    ? finiteDate(state.mailroomConversation.startedAt) ?? 0
    : finiteDate(state.firstOutboundAt)
      ?? firstDeliveredInternalDate(thread)
      ?? 0;
  const bounce = mailroomActive
    ? await mailroomBounceImpl(state).catch(() => null)
    : hardBounceAfter(thread, anchor);
  const inbound = inboundMessagesAfter(thread, config.mailbox, anchor);
  const newestInboundMs = newestInternalDate(inbound);
  const result = {
    checked: true,
    replied: inbound.length > 0,
    ...(mailroomActive && thread.id ? { mailroomReplyThreadId: thread.id } : {}),
    bounce,
    newestInboundMs,
    verdict: null,
    intent: null,
    hold: null,
    declined: null,
    declinableRoles: [],
  };
  // An undeliverable address settles the question before intent matters.
  if (bounce || !inbound.length) return result;
  // Never re-judge messages already judged: same answer, no repeat model spend.
  if (Number(state.intentCheckedThrough || 0) >= newestInboundMs) {
    result.verdict = state.intentVerdict || null;
    result.hold = activeOffMarketHold(state);
    result.cached = true;
    return result;
  }
  const messages = intentMessagesFromThread(inbound);
  const roles = declinableRoles(state, history);
  // Availability and per-role interest are two different questions about the same
  // sentences, so they are judged independently and neither can veto the other:
  // "yes to Roger Healthcare, no to Toku" is OPEN *and* a decline of Toku.
  const [intent, declined] = await Promise.all([
    classifyImpl(messages),
    declineImpl(messages, roles),
  ]);
  result.intent = intent;
  result.verdict = intent.verdict;
  result.declined = declined;
  result.declinableRoles = roles;
  result.hold = offMarketHold({
    verdict: intent.verdict,
    // Anchor the six months at what the candidate SAID, not at when we read it,
    // so an old decline surfaced late does not restart the clock.
    detectedAt: new Date(newestInboundMs || Date.now()).toISOString(),
    reason: intent.reason,
    source: intent.source,
    model: intent.model || null,
  });
  return result;
}

// Turn an assessment into the exact state change it justifies. Shared by the send
// path and the backlog review so that what David is shown and what the worker
// later acts on are produced by one piece of code.
export function assessmentPatch(assessment, {
  requestId = null,
  address = null,
  repliedAt = null,
  stoppedReason = null,
  state = null,
} = {}) {
  if (!assessment?.checked) return { patch: {}, event: null };
  const patch = {};
  let event = "intent_checked";
  if (assessment.replied) {
    // Written whenever anyone wrote back: this is what keeps a previously engaged
    // candidate off the nudge ladder even when the new role is cleared to send.
    // An existing timestamp is never overwritten — the first reply is the anchor.
    patch.repliedAt = repliedAt || new Date().toISOString();
    patch.stoppedReason = stoppedReason || "candidate_replied";
    patch.followup = null;
    event = "reply_cleared_for_new_role";
    // The Gmail thread holding the candidate's reply to a Mailroom email, so
    // the Slack reply notification can quote it (it reads threadId otherwise).
    if (assessment.mailroomReplyThreadId && state?.mailroomConversation) {
      patch.mailroomConversation = {
        ...state.mailroomConversation,
        replyThreadId: assessment.mailroomReplyThreadId,
      };
    }
  }
  if (assessment.newestInboundMs) {
    patch.intentCheckedThrough = assessment.newestInboundMs;
    patch.intentVerdict = assessment.verdict;
  }
  // Latched independently of the reply/hold branches below: a candidate who says
  // "yes to A, no to B" is neither blocked nor silent, and B must still stick.
  if (assessment.declined?.roleIds?.length) {
    const merged = mergeDeclinedRoles(state?.declinedRoles, assessment.declined.roleIds, {
      roles: assessment.declinableRoles || [],
      detectedAt: new Date(assessment.newestInboundMs || Date.now()).toISOString(),
      evidenceMessageId: assessment.declined.evidenceMessageId || null,
      source: assessment.declined.source || "model",
    });
    // Only write when something is actually new, so a re-read cannot churn the
    // revision or re-fire the journal for declines we already knew about.
    if (Object.keys(merged).length !== Object.keys(state?.declinedRoles || {}).length) {
      patch.declinedRoles = merged;
      event = "roles_declined";
    }
  }
  if (assessment.bounce) {
    patch.bounce = {
      ...assessment.bounce,
      address: address || null,
      detectedAt: new Date().toISOString(),
    };
    event = "match_blocked_on_bounce";
  } else if (assessment.hold) {
    patch.offMarket = { ...assessment.hold, requestId };
    event = "match_blocked_off_market";
  }
  return { patch, event };
}

export function assessmentBlockCode(assessment) {
  if (assessment?.bounce) return "OUTREACH_EMAIL_BOUNCED";
  if (assessment?.hold?.verdict === INTENT_DO_NOT_CONTACT) {
    return "OUTREACH_CANDIDATE_DO_NOT_CONTACT";
  }
  if (assessment?.hold?.verdict === INTENT_OFF_MARKET) return "OUTREACH_CANDIDATE_OFF_MARKET";
  return null;
}

export async function processMatchRequest(
  request,
  history,
  {
    mode = "send",
    config = outreachConfig(),
    allowAfterReply = false,
    allowWithoutDigest = false,
    allowWithoutDigestReason = null,
    transport = "gmail",
    deliveryImpl = null,
    contactOverride = null,
    // Automatic Mailroom path seams (tests inject these).
    mailroomDeliveryImpl = deliverViaMailroomOutreach,
    mailroomReadyImpl = mailroomOutreachLaneReady,
    mailroomThreadImpl = mailroomReplyThread,
    mailroomBounceImpl = mailroomConversationBounce,
    mailroomStatusImpl = readMailroomOutreachStatus,
    // A protected row's pick, read again just before the claim.
    protectedPickReadImpl = getProtectedPick,
  } = {},
) {
  // INCIDENT 2026-07-20 defense-in-depth: refuse any live candidate send while
  // the outreach halt is active, regardless of caller. Drafts remain allowed.
  if (mode === "send" && OUTREACH_INCIDENT_HALT) {
    const error = new Error("Para AI outreach sending is halted (2026-07-20 Kyra incident)");
    error.code = "OUTREACH_HALTED";
    throw error;
  }
  const noDigestReason = clean(allowWithoutDigestReason);
  const reliefTransport = clean(transport) === "mailroom-relief";
  if (!new Set(["gmail", "mailroom-relief"]).has(clean(transport))) {
    const error = new Error("unsupported Para AI outreach transport");
    error.code = "OUTREACH_TRANSPORT_INVALID";
    throw error;
  }
  if (contactOverride && (mode !== "send" || !reliefTransport)) {
    const error = new Error(
      "operator contact overrides are restricted to confirmed Mailroom relief sends",
    );
    error.code = "OUTREACH_OPERATOR_EMAIL_OVERRIDE_INVALID";
    throw error;
  }
  if (allowWithoutDigest) {
    const expiredAllowed = expiredNoDigestOverrideEligible(request) &&
      (!noDigestReason || noDigestReason === "expired_without_digest");
    const pendingAllowed =
      noDigestReason === PENDING_DIGEST_UNAVAILABLE_REASON &&
      lower(request?.status) === "pending" &&
      (request?.reachedOut !== true || paraformCandidateRecipientPremark(request));
    const operatorReliefAllowed =
      noDigestReason === OPERATOR_CONFIRMED_NO_DIGEST_REASON &&
      reliefTransport &&
      lower(request?.status) === "pending" &&
      (request?.reachedOut !== true || paraformCandidateRecipientPremark(request)) &&
      Boolean(contactOverride);
    if (
      mode !== "send" ||
      (!expiredAllowed && !pendingAllowed && !operatorReliefAllowed)
    ) {
      const error = new Error(
        "no-digest delivery requires an approved expired or re-verified pending recovery",
      );
      error.code = pendingAllowed
        ? "OUTREACH_NO_DIGEST_SEND_ONLY"
        : "OUTREACH_NO_DIGEST_OVERRIDE_INVALID";
      throw error;
    }
  }
  const lockToken = await acquireOutreachLock(request.candidateUserId);
  if (!lockToken) {
    const error = new Error("candidate outreach is already being processed");
    error.code = "OUTREACH_BUSY";
    throw error;
  }
  let attemptStage = "contact_discovery";
  let state = null;
  try {
    const contact = await candidateContact(request, config, contactOverride);
    attemptStage = "exception_resolution";
    await resolveOutreachException(request.id, {
      resolution: contact.source,
      // Contact discovery proves only these two failures recovered. It must
      // never erase an auth/digest failure merely because an email exists.
      onlyCodes: ["OUTREACH_NO_EMAIL", "OUTREACH_EMAIL_BOUNCED"],
    }).catch(() => {});
    attemptStage = "state_load";
    state = await getOutreachState(request.candidateUserId);
    if (!state) {
      attemptStage = "state_create";
      state = await createOutreachState(request.candidateUserId, {
        candidateName: contact.name || request.candidateName,
        candidateEmail: contact.email,
        candidateEmailSource: contact.source,
      });
    }
    state = {
      ...state,
      candidateName: contact.name || request.candidateName,
      candidateEmail: contact.email,
      candidateEmailSource: contact.source,
    };
    const existingMatch = state.matches?.[request.id];
    if (existingMatch?.sentAt) return { action: "existing", state, request, match: existingMatch };

    // The tick computes eligibility once, so two of a candidate's roles can
    // both be admitted in one pass, and operator sends skip eligibility. While
    // a fresh Mailroom send for another role is still open, this one waits
    // for that conversation to exist instead of opening a second one.
    if (mode === "send" && !reliefTransport) {
      const sibling = openMailroomMatch(state, { excludeRequestId: request.id });
      if (sibling) {
        const error = new Error(`another role's Mailroom send is still ${sibling.status}; this role waits for it`);
        error.code = "OUTREACH_MAILROOM_RETRY";
        error.outreachStage = "candidate_safety";
        throw error;
      }
    }

    // INCIDENT 2026-07-26 → REVISED 2026-07-28. The 07-26 fix made ANY inbound
    // message a permanent block on every future match. It was right about nudges
    // and wrong about new roles: a candidate who wrote "not this one, thanks" is
    // exactly who a brand-new role should reach. A reply still kills the nudge
    // ladder (see planDeliveredMatch), but the SEND is blocked only by an explicit
    // off-market statement, an explicit stop-contacting request, or a hard bounce.
    // PARAAI_OUTREACH_INTENT_DISABLED restores the 07-26 block-on-any-reply rule.
    const blockFor = (code, message, detail = null) => {
      const error = new Error(message);
      error.code = code;
      error.candidateName = state.candidateName;
      error.detail = detail;
      return error;
    };
    const legacyReplyGate = intentGateDisabled();
    const gated = mode === "send" && !allowAfterReply;
    attemptStage = "candidate_safety";

    // A bounce recorded against an address we no longer use is stale: the whole
    // point of surfacing it was to get the address fixed in Paraform.
    if (state.bounce && contact.email && state.bounce.address &&
        canonicalAddress(state.bounce.address) !== canonicalAddress(contact.email)) {
      state = await saveOutreachState(appendOutreachJournal({
        ...state,
        bounce: null,
      }, "bounce_cleared_on_new_address", { requestId: request.id }), state.revision)
        .catch(() => ({ ...state, bounce: null }));
    }

    if (gated) {
      // Cheapest gate first, and the only one that is role-specific: a decline
      // we already latched blocks this role before Gmail or a model is touched.
      const declined = roleDeclined(state, request.roleId);
      if (declined) {
        throw blockFor(
          "OUTREACH_ROLE_DECLINED",
          "candidate has declined this role; automatic match send is blocked",
          declined,
        );
      }
      const hold = activeOffMarketHold(state);
      if (hold) {
        throw blockFor(
          hold.verdict === INTENT_DO_NOT_CONTACT
            ? "OUTREACH_CANDIDATE_DO_NOT_CONTACT"
            : "OUTREACH_CANDIDATE_OFF_MARKET",
          "candidate is on an outreach hold; automatic match send is blocked",
          hold,
        );
      }
      if (state.bounce) {
        throw blockFor(
          "OUTREACH_EMAIL_BOUNCED",
          "candidate email hard-bounced; automatic match send is blocked",
          state.bounce,
        );
      }
      if (legacyReplyGate && (state.repliedAt || state.stoppedReason)) {
        throw blockFor(
          "OUTREACH_CANDIDATE_REPLIED",
          "candidate has replied; automatic match send is blocked (intent gate disabled)",
        );
      }
      // A six-month hold that has run out resumes sending — but never silently.
      const lapsed = lapsedOffMarketHold(state);
      if (lapsed) {
        state = await saveOutreachState(appendOutreachJournal({
          ...state,
          offMarket: { ...lapsed, lapseNotifiedAt: new Date().toISOString() },
        }, "off_market_hold_lapsed", { requestId: request.id }), state.revision)
          .catch(() => state);
        await notifySlack(
          `⏰ Para AI outreach: ${displayName(state.candidateName) || "a candidate"}'s off-market hold has lapsed after ${OFF_MARKET_HOLD_DAYS} days. New roles auto-send again, starting with ${clean(request.roleName) || "this role"} @ ${clean(request.companyName) || "this company"}.`,
        ).catch(() => false);
      }
    }

    // Live thread read. Candidates who replied BEFORE any of this shipped carry no
    // stored flag — their ladder had already finished, so the follow-up gate will
    // never run again to record one. Reading the thread here is what makes the
    // guard real for exactly the people it most needs to protect.
    if (gated && (state.threadId || state.mailroomConversation)) {
      const assessment = await assessOutreachThread({
        state,
        config,
        history,
        mailroomThreadImpl,
        mailroomBounceImpl,
      });
      if (assessment.checked) {
        const { patch, event } = assessmentPatch(assessment, {
          requestId: request.id,
          address: state.candidateEmail || contact.email || null,
          repliedAt: state.repliedAt,
          stoppedReason: state.stoppedReason,
          state,
        });
        if (Object.keys(patch).length) {
          state = await saveOutreachState(
            appendOutreachJournal({ ...state, ...patch }, event, {
              requestId: request.id,
              verdict: assessment.verdict || null,
              intentSource: assessment.intent?.source || null,
            }),
            state.revision,
          ).catch(() => ({ ...state, ...patch }));
        }
        // Re-checked against the state we just latched. The decline that blocks
        // this send is very often the one we learned in THIS read: the candidate
        // replies naming a role while its request is still pending, which is
        // exactly the 07-31 shape. Checking only before the read would send it.
        const declinedNow = roleDeclined(state, request.roleId);
        if (declinedNow) {
          throw blockFor(
            "OUTREACH_ROLE_DECLINED",
            "candidate has declined this role; automatic match send is blocked",
            declinedNow,
          );
        }
        const blockCode = assessmentBlockCode(assessment);
        if (blockCode) {
          throw blockFor(
            blockCode,
            blockCode === "OUTREACH_EMAIL_BOUNCED"
              ? "candidate email hard-bounced; automatic match send is blocked"
              : "candidate is on an outreach hold; automatic match send is blocked",
            assessment.bounce ? patch.bounce : assessment.hold,
          );
        }
        if (assessment.replied && legacyReplyGate) {
          throw blockFor(
            "OUTREACH_CANDIDATE_REPLIED",
            "candidate has replied; automatic match send is blocked (intent gate disabled)",
          );
        }
      }
    }

    attemptStage = "digest_mutation";
    const ordinal = requestOrdinal(request, history, state);
    let digest = null;
    let deliveryMode = "digest";
    let autoRecoveredNoDigest = false;
    // A teammate's request never goes in David's digest (2026-10-15): Paraform
    // refuses every one with the "None of the selected matches are eligible"
    // error (4 of 4 candidates measured), and the pending no-digest proof
    // cannot pass either, because David's seat does not list another
    // recruiter's request as pending. The teammates' read already showed it
    // pending and not reached out, so it goes without a digest, spending none
    // of the 10-a-minute Paraform pace cap on a write that always fails.
    const teammateNoDigest = mode === "send" &&
      !allowWithoutDigest &&
      request?.ownRequest === false &&
      lower(request?.status) === "pending" &&
      (request?.reachedOut !== true || paraformCandidateRecipientPremark(request));
    // A rating-protected sub (2026-11-04) has no digest either: Paraform staff
    // picked the person, so there is no "the team reviewed you" page to link.
    const protectedSub = mode === "send" &&
      !allowWithoutDigest &&
      !reliefTransport &&
      Boolean(clean(request?.protectedSub?.submitUrl)) &&
      lower(request?.status) === "pending" &&
      protectedSubAdmissible(request, { protectedNotBeforeMs: 0 });
    if (protectedSub) {
      deliveryMode = PROTECTED_SUB_DELIVERY_MODE;
    } else if (teammateNoDigest) {
      deliveryMode = PENDING_DIGEST_UNAVAILABLE_REASON;
    } else if (allowWithoutDigest) {
      if (noDigestReason === PENDING_DIGEST_UNAVAILABLE_REASON) {
        attemptStage = "pending_digest_reverification";
        await verifyPendingDigestUnavailable(request);
        deliveryMode = PENDING_DIGEST_UNAVAILABLE_REASON;
      } else if (noDigestReason === OPERATOR_CONFIRMED_NO_DIGEST_REASON) {
        deliveryMode = OPERATOR_CONFIRMED_NO_DIGEST_REASON;
      } else {
        deliveryMode = "expired_without_digest";
      }
    } else {
      // A protected-sub row is not a request David's digest can hold: no
      // digest write on its id, ever.
      if (request?.synthetic) {
        throw blockFor(
          "OUTREACH_PROTECTED_ROW_NOT_SENDABLE",
          "protected-sub row is not admissible as a protected send; no digest write",
        );
      }
      try {
        digest = await ensureMatchDigest(request);
      } catch (error) {
        // 2026-08-05: the operator-only escape hatch was the wrong altitude.
        // Twice in a week Paraform rejected a digest write for a request its own
        // status read called pending AND digestable, and both times the tick
        // retried into a wall until a human noticed — 85 attempts over 7h50m for
        // the Exiger request, and nobody is watching at 02:00. The recovery
        // re-proves EVERY gate the manual override demands, against live vendor
        // state, under this candidate's lock. When that proof holds, take it
        // here. Every other digest failure still fails closed.
        if (mode !== "send" || !isPendingDigestUnavailableError(error)) throw error;
        attemptStage = "pending_digest_reverification";
        await verifyPendingDigestUnavailable(request, { observedError: error });
        deliveryMode = PENDING_DIGEST_UNAVAILABLE_REASON;
        autoRecoveredNoDigest = true;
      }
    }
    const roleUrl = roleShareUrl(request);
    request = { ...request, candidateEmail: contact.email };
    const actionKey = `match:${request.id}`;
    const previousOutbox = state.outbox?.[actionKey] || {};
    const previousThreadId = state.threadId || null;
    attemptStage = "thread_anchor";
    // ROUTE (David, 2026-09-28): a NEW conversation starts in the Mailroom on
    // SendGrid; a conversation already open in Gmail finishes in Gmail; a
    // Mailroom conversation continues in the Mailroom. An action already
    // claimed on one transport is only ever finished on that same transport,
    // because switching mid-claim is the one way to send an email twice.
    let priorMailroomClaim = previousOutbox.transport === "mailroom-sendgrid" &&
      Boolean(clean(previousOutbox.mailroomDedupeKey)) &&
      ["claimed", "queued", "uncertain"].includes(previousOutbox.status);
    // Any other open claim (Gmail, or a relief send that never finished) keeps
    // the exact pre-Mailroom behaviour: Gmail reconciliation only, never a
    // fresh send. A reviewed Gmail draft is also sent as that draft.
    const priorGmailClaim = !priorMailroomClaim && (
      ["claimed", "uncertain"].includes(previousOutbox.status) || Boolean(previousOutbox.draftId)
    );
    const mailroomCandidate = mode === "send" && !reliefTransport && !priorGmailClaim &&
      (priorMailroomClaim || config.transport === "mailroom");
    const laneReady = mailroomCandidate
      ? await mailroomReadyImpl().catch(() => ({ ready: false, reason: "lanes_unreadable" }))
      : { ready: false, reason: "not_applicable" };
    if (mailroomCandidate && MAILROOM_SCOPE_NOT_READY_REASONS.has(clean(laneReady.reason))) {
      // Routed exactly like a switched-off lane (Gmail for a new
      // conversation), but a switched-on lane whose scope shuts candidates out
      // is a misconfiguration, not a rollback, so it pages once per revision.
      await noteMailroomRecipientScope({
        source: "lane_read",
        lane: laneReady,
        requestId: request.id,
      }).catch(() => null);
    }
    if (priorMailroomClaim && (mode !== "send" || reliefTransport)) {
      const error = new Error("this request already has a Mailroom send open; drafts and relief must wait for it");
      error.code = "OUTREACH_MAILROOM_CLAIM_OPEN";
      throw error;
    }
    if (priorMailroomClaim && !laneReady.ready) {
      // A claim that never reached the Mailroom (it holds no row) sent
      // nothing, so it is released and routes afresh, through Gmail while the
      // lane is off. The claim must be old enough that no enqueue from it can
      // still be in flight.
      const claimedAt = finiteDate(previousOutbox.claimedAt);
      const settled = previousOutbox.status === "claimed" &&
        claimedAt != null && Date.now() - claimedAt > 2 * 60_000;
      const status = settled
        ? await mailroomStatusImpl(previousOutbox.mailroomDedupeKey).catch(() => null)
        : null;
      if (status?.ok === true && status.found === false) {
        state = await saveOutreachState(appendOutreachJournal({
          ...state,
          outbox: {
            ...(state.outbox || {}),
            [actionKey]: {
              ...previousOutbox,
              status: "released",
              releasedAt: new Date().toISOString(),
              releaseCode: `lane_not_ready:${clean(laneReady.reason)}`,
            },
          },
        }, "mailroom_claim_released", { requestId: request.id, reason: laneReady.reason || null }), state.revision);
        previousOutbox.status = "released";
        priorMailroomClaim = false;
      } else {
        const error = new Error(`claimed Mailroom action waits for the lane (${laneReady.reason})`);
        error.code = "OUTREACH_MAILROOM_RETRY";
        throw error;
      }
    }
    const mailroomActive = !state.threadId && Boolean(state.mailroomConversation);
    // A Gmail draft cannot join a Mailroom conversation, and writing its thread
    // id would point every later reply check at a thread holding only the draft.
    if (mode === "draft" && mailroomActive) {
      const error = new Error("this candidate's conversation is in the Mailroom; review drafts are Gmail-only");
      error.code = "OUTREACH_DRAFT_UNAVAILABLE_MAILROOM";
      throw error;
    }
    // A Mailroom blip must not move a live Mailroom conversation to a new Gmail
    // thread (its replies would stop being watched). Only a deliberate lane
    // switch-off, a definite answer, sends it to Gmail. A narrowed recipient
    // scope on a switched-on lane is a misconfiguration, not a switch-off, so
    // the conversation waits for the fix too (the lane already paged above).
    const scopeNarrowed = MAILROOM_SCOPE_NOT_READY_REASONS.has(clean(laneReady.reason));
    if (mailroomCandidate && mailroomActive && !laneReady.ready && (laneReady.transient || scopeNarrowed)) {
      const error = new Error(laneReady.transient
        ? `Mailroom lane unreadable (${laneReady.reason}); the conversation waits`
        : `Mailroom lane recipient scope is not open (${laneReady.reason}); the conversation waits`);
      error.code = "OUTREACH_MAILROOM_RETRY";
      throw error;
    }
    let route = reliefTransport ? "mailroom-relief" : "gmail";
    let context = null;
    let anchorStatus = "none";
    // A teammate's role has no digest to anchor on, so it continues whatever
    // Mailroom conversation the candidate already has rather than opening a
    // new thread per role (one teammate candidate had six pending requests).
    // A protected sub does the same (David, 2026-11-04: a later request
    // follows up on the same conversation, Mailroom or Gmail).
    const mailroomContext = laneReady.ready
      ? mailroomConversationContext(
        state,
        teammateNoDigest || protectedSub ? undefined : digest?.digestUrl || null,
      )
      : null;
    if (reliefTransport) {
      // Relief always opens a fresh conversation.
    } else if (priorMailroomClaim || mailroomContext) {
      route = "mailroom";
      context = mailroomContext;
      anchorStatus = mailroomContext ? "mailroom" : "none";
    } else if (protectedSub) {
      ({ context, anchorStatus } = await protectedSubThread({ state, mailbox: config.mailbox }));
      if (!context && laneReady.ready) route = "mailroom";
    } else {
      ({ context, anchorStatus } = await threadForMatch({
        state,
        request,
        mailbox: config.mailbox,
        digestUrl: digest?.digestUrl || null,
      }));
      if (!context && anchorStatus !== "draft" && laneReady.ready) route = "mailroom";
    }
    const viaMailroom = route === "mailroom";
    const mailroomDedupeKey = viaMailroom ? mailroomOutreachDedupeKey(actionKey) : null;
    const claimTransport = viaMailroom || reliefTransport ? "mailroom-sendgrid" : "gmail";
    const replaceExistingDraft = Boolean(
      mode === "draft" &&
      previousOutbox.draftId &&
      anchorStatus === "none"
    );
    const signatureHtml = reliefTransport
      ? ""
      : context
        ? ""
        : await getSignatureHtml(config.mailbox).catch(() => "");
    let copy = protectedSub
      ? protectedSubCopy({
        firstName: firstName(contact.name || request.candidateName),
        roleName: request.roleName,
        companyName: request.companyName,
        roleUrl,
        existingConversation: Boolean(context),
        signatureFollows: Boolean(signatureHtml),
      })
      : copyForMatch({
        request,
        ordinal,
        contact,
        digest,
        roleUrl,
        // If the signature fetch failed, keep the baked-in "David" sign-off
        // rather than sending a thread-starting email with no name at all.
        signatureFollows: Boolean(signatureHtml),
      });
    if (
      deliveryMode === PENDING_DIGEST_UNAVAILABLE_REASON ||
      deliveryMode === OPERATOR_CONFIRMED_NO_DIGEST_REASON
    ) {
      copy = {
        ...copy,
        variant: clean(copy.variant).replace(
          "_expired_no_digest",
          deliveryMode === PENDING_DIGEST_UNAVAILABLE_REASON
            ? "_pending_digest_unavailable"
            : "_operator_confirmed_no_digest",
        ),
      };
    }
    const message = messageForMatch({
      mailbox: config.mailbox,
      request,
      copy,
      context,
      draftThreadId: anchorStatus === "draft" ? previousThreadId : null,
      signatureHtml,
    });
    const anchoredThreadId = context?.threadId
      || (anchorStatus === "draft" ? previousThreadId : null);
    // A staff skip or a new pick can land while this tick works from the
    // picks it read at its start (2026-11-06 review), so a protected row
    // reads its note's pick again here, under the candidate's lock, just
    // before the claim, and sends nothing unless the pick still says so. An
    // unreadable pick sends nothing. Every row a note names, not only a
    // looked-up one (2026-11-06 second review): a note whose request is in
    // Paraform's own read was emailed after a staff skip. skipProtectedSub
    // takes this same lock, so a skip and this claim never interleave.
    if (mode === "send" && clean(request?.protectedSub?.submitUrl) &&
        !["claimed", "queued", "uncertain"].includes(previousOutbox.status)) {
      const currentPick = await protectedPickReadImpl(request.id).catch(() => undefined);
      if (!protectedPickStillSends(request, currentPick)) {
        return { action: "protected_pick_changed", request, state };
      }
    }
    const claimed = appendOutreachJournal({
      ...state,
      ...(digest?.digestId ? {
        digestId: digest.digestId,
        digestUrl: digest.digestUrl,
      } : {}),
      // A Mailroom claim leaves the active conversation alone until delivery
      // (planDeliveredMatch switches it), so a queued overnight start does not
      // strand a Gmail ladder that is still running.
      threadId: viaMailroom ? state.threadId || null : anchoredThreadId,
      threadSubject: viaMailroom
        ? state.threadSubject || null
        : context?.originalSubject
          || (anchorStatus === "draft" ? state.threadSubject : message.subject),
      outbox: {
        ...(state.outbox || {}),
        [message.actionKey]: {
          ...previousOutbox,
          status: mode === "draft" ? "drafting" : "claimed",
          messageId: message.messageId,
          requestId: request.id,
          claimedAt: previousOutbox.claimedAt || new Date().toISOString(),
          deliveryMode,
          transport: claimTransport,
          ...(viaMailroom ? {
            mailroomDedupeKey,
            // Everything needed to finish the delivery from the Mailroom's
            // status alone if the row is still queued when this call returns.
            pendingDelivery: {
              ordinal,
              roleUrl,
              ...(request.ownRequest === false
                ? {
                  ownRequest: false,
                  recruiterKey: request.recruiterKey || null,
                  requestCreatedAt: request.createdAt || null,
                }
                : {}),
              roleId: request.roleId,
              roleName: request.roleName,
              companyName: request.companyName,
              digestId: digest?.digestId || null,
              digestUrl: digest?.digestUrl || null,
              copySubject: context?.originalSubject || message.subject,
              copyVariant: copy.variant,
              deliveryMode,
              conversationStart: !context,
            },
          } : {}),
        },
      },
    }, mode === "draft"
      ? "review_draft_claimed"
      : claimTransport === "mailroom-sendgrid"
        ? "mailroom_delivery_claimed"
        : "gmail_delivery_claimed", {
      requestId: request.id,
      ordinal,
      anchorStatus,
      deliveryMode,
      transport: claimTransport,
      // Self-healing must stay legible: a send that only happened because the
      // vendor contradicted itself has to be distinguishable, forever, from a
      // send that took the normal digest path.
      ...(autoRecoveredNoDigest ? { autoRecoveredNoDigest: true } : {}),
    });
    attemptStage = "outbox_claim";
    state = await saveOutreachState(claimed, state.revision);

    if (mode === "draft") {
      const draft = await createReviewDraft({
        mailbox: config.mailbox,
        existingDraftId: previousOutbox.draftId || null,
        replaceExistingDraft,
        message,
      });
      const drafted = appendOutreachJournal({
        ...state,
        threadId: draft.threadId || anchoredThreadId,
        threadSubject: context?.originalSubject || message.subject,
        outbox: {
          ...(state.outbox || {}),
          [message.actionKey]: {
            ...state.outbox[message.actionKey],
            status: "drafted",
            draftId: draft.id,
            gmailDraftMessageId: draft.messageId,
            gmailDraftRfc822MessageId: draft.rfc822MessageId,
            threadId: context?.threadId || draft.threadId || null,
            draftedAt: new Date().toISOString(),
            copyVariant: copy.variant,
          },
        },
      }, "review_draft_created", {
        requestId: request.id,
        ordinal,
        anchorStatus,
        draftAction: draft.draftAction,
      });
      state = await saveOutreachState(drafted, state.revision);
      return {
        action: "drafted",
        request,
        ordinal,
        digest,
        roleUrl,
        copy,
        message,
        draft,
        state,
      };
    }

    attemptStage = claimTransport === "mailroom-sendgrid" ? "mailroom_delivery" : "gmail_delivery";
    let sent;
    if (viaMailroom) {
      try {
        sent = await mailroomDeliveryImpl({
          message,
          actionKey: message.actionKey,
          candidateName: contact.name || request.candidateName,
        });
      } catch (error) {
        const failure = await mailroomDeliveryFailure(state, message, error);
        // The lane configuration this send was routed under, so a scope page
        // is charged to the right revision.
        if (failure.provablyUnsent) failure.routedLaneRevision = laneReady.laneRevision ?? null;
        throw failure;
      }
      if (sent?.queued) {
        state = await saveOutreachState(appendOutreachJournal({
          ...state,
          outbox: {
            ...(state.outbox || {}),
            [message.actionKey]: {
              ...state.outbox[message.actionKey],
              status: "queued",
              queuedAt: state.outbox[message.actionKey]?.queuedAt || new Date().toISOString(),
              mailroomRowId: sent.mailroomRowId || null,
              mailroomState: sent.mailroomState || null,
            },
          },
        }, "mailroom_delivery_queued", {
          requestId: request.id,
          mailroomState: sent.mailroomState || null,
        }), state.revision);
        attemptStage = "complete";
        return { action: "queued", request, ordinal, state, transport: "mailroom-sendgrid" };
      }
    }
    if (!viaMailroom) {
      try {
        if (reliefTransport) {
          const send = deliveryImpl || deliverViaMailroomRelief;
          sent = await send({
            message,
            requestId: request.id,
            candidateName: contact.name || request.candidateName,
          });
        } else {
          const send = deliveryImpl || deliverMessage;
          sent = await send({
            mailbox: config.mailbox,
            draftId: previousOutbox.draftId || null,
            draftRfc822MessageId: previousOutbox.gmailDraftRfc822MessageId || null,
            message,
            // A process can die after Gmail accepts the email and before Redis
            // records delivery. A previous claim must reconcile by action marker;
            // it must never become authorization for a second send.
            reconcileOnly: ["claimed", "uncertain"].includes(previousOutbox.status),
          });
        }
      } catch (error) {
        await saveUncertainOutbox(
          state,
          message.actionKey,
          message.messageId,
          error,
          { transport: claimTransport },
        );
        throw error;
      }
    }
    const sentAt = viaMailroom && sent?.sentAt ? sent.sentAt : new Date().toISOString();
    state = await saveOutreachState(planDeliveredMatch(state, {
      request,
      ordinal,
      roleUrl,
      digest,
      copy,
      sent,
      sentAt,
      messageId: message.messageId,
      deliveryMode,
      transport: claimTransport,
      // Relief opens a fresh conversation the reply readers never watch, so it
      // arms no nudges. The automatic Mailroom path is watched by
      // mailroomReplyThread and arms the normal ladder.
      armFollowup: !reliefTransport,
      mailroom: viaMailroom ? {
        start: !context,
        messageId: sent?.rfc822MessageId || null,
        dedupeKey: sent?.dedupeKey || mailroomDedupeKey,
        subject: context?.originalSubject || message.subject,
      } : null,
    }), state.revision);

    await resolveOutreachException(request.id, {
      resolution: "sent",
    }).catch(() => {});

    attemptStage = "mark_reached_out";
    state = await markRequestReachedOut(state, request);
    attemptStage = "complete";
    return {
      action: "sent",
      request,
      ordinal,
      digest,
      roleUrl,
      copy,
      sent,
      state,
      deliveryMode,
      transport: claimTransport,
      autoRecoveredNoDigest,
    };
  } catch (error) {
    const stage = clean(error?.outreachStage || attemptStage || "unknown");
    error.outreachStage ||= stage;
    // The exception ledger below is the cross-request durable record. Also
    // attach a stage/code journal event to the candidate state when one exists,
    // so operators can reconstruct how far this exact attempt progressed.
    const current = await getOutreachState(request.candidateUserId).catch(() => null);
    if (current) {
      const failed = appendOutreachJournal(
        current,
        "match_attempt_failed",
        {
          requestId: request.id,
          code: clean(error?.code || "OUTREACH_FAILED"),
          stage,
        },
      );
      await saveOutreachState(failed, current.revision).catch(() => null);
    }
    throw error;
  } finally {
    await releaseOutreachLock(request.candidateUserId, lockToken).catch(() => {});
  }
}

// Paraform's reached-out marker, written once after delivery and read back.
// Shared by the send path and the queued-Mailroom reconcile pass.
async function markRequestReachedOut(state, request) {
  // A protected-sub row is not in David's request list, so the marker could
  // never be read back; Paraform staff set the request up themselves.
  if (request?.synthetic) return state;
  if (request.reachedOut) {
    state = await saveOutreachState(appendOutreachJournal({
      ...state,
      matches: {
        ...state.matches,
        [request.id]: {
          ...state.matches[request.id],
          reachedOutVerifiedAt: new Date().toISOString(),
        },
      },
    }, "paraform_reached_out_already_visible", { requestId: request.id }), state.revision);
  } else {
    try {
      await markReachedOut(request.id, { teammates: request.ownRequest === false });
      state = await saveOutreachState(appendOutreachJournal({
        ...state,
        matches: {
          ...state.matches,
          [request.id]: {
            ...state.matches[request.id],
            reachedOutMarkedAt: new Date().toISOString(),
          },
        },
      }, "paraform_reached_out_verified", { requestId: request.id }), state.revision);
    } catch (error) {
      state = await saveOutreachState(appendOutreachJournal({
        ...state,
        reachedOutMarkPending: {
          requestId: request.id,
          errorCode: clean(error?.code || "REACHED_OUT_MARK_FAILED"),
          ...(request.ownRequest === false ? { teammate: true, attempts: 1 } : {}),
        },
      }, "paraform_reached_out_pending", { requestId: request.id }), state.revision)
        .catch(() => state);
    }
  }
  return state;
}

function bundleActionKeyFor(requests) {
  const requestIds = requests.map((request) => clean(request?.id)).sort();
  return `match-bundle:${requestIds.join(",")}`;
}

export function planDeliveredMatchBundle(state, {
  requests,
  history,
  digest,
  copy,
  sent,
  sentAt,
  messageId,
  bundleActionKey,
}) {
  const bundleRequestIds = requests.map((request) => request.id).sort();
  let next = state;
  for (const request of requests) {
    next = planDeliveredMatch(next, {
      request,
      ordinal: requestOrdinal(request, history, state),
      roleUrl: roleShareUrl(request),
      digest,
      copy,
      sent,
      sentAt,
      messageId,
      deliveryMode: "digest_bundle",
      transport: "mailroom-sendgrid",
      armFollowup: false,
    });
  }
  const providerMessageId = sent?.providerMessageId || sent?.id || null;
  const matchPatch = {};
  const outboxPatch = {};
  for (const requestId of bundleRequestIds) {
    matchPatch[requestId] = {
      ...next.matches?.[requestId],
      bundleActionKey,
      bundleRequestIds,
      reachedOutVerifiedAt: sentAt,
    };
    outboxPatch[`match:${requestId}`] = {
      ...next.outbox?.[`match:${requestId}`],
      bundleActionKey,
      bundleRequestIds,
    };
  }
  next = {
    ...next,
    matches: { ...(next.matches || {}), ...matchPatch },
    outbox: {
      ...(next.outbox || {}),
      ...outboxPatch,
      [bundleActionKey]: {
        ...(next.outbox?.[bundleActionKey] || {}),
        status: "delivered",
        requestIds: bundleRequestIds,
        messageId,
        deliveredAt: sentAt,
        deliveryMode: "digest_bundle",
        transport: "mailroom-sendgrid",
        providerMessageId,
        mailroomRowId: sent?.mailroomRowId || null,
        copyVariant: copy.variant,
      },
    },
    followup: null,
  };
  next = appendOutreachJournal(next, "match_bundle_delivered", {
    requestIds: bundleRequestIds,
    deliveryMode: "digest_bundle",
    transport: "mailroom-sendgrid",
    providerMessageId,
    mailroomRowId: sent?.mailroomRowId || null,
    followupSuppressed: true,
  });
  for (const requestId of bundleRequestIds) {
    next = appendOutreachJournal(next, "paraform_reached_out_already_visible", {
      requestId,
      bundleActionKey,
    });
  }
  return next;
}

// Operator-only recovery for multiple requests that Paraform premarked as
// reached-out in the creation transaction. One deterministic Mailroom row is
// the delivery truth; every request is linked to that same receipt and no
// automatic follow-up is armed because Mailroom does not ingest replies.
export async function processMatchRequestBundleViaMailroom(
  requests,
  history,
  {
    config = outreachConfig(),
    contactOverride = null,
    deliveryImpl = deliverViaMailroomRelief,
  } = {},
) {
  if (OUTREACH_INCIDENT_HALT) {
    const error = new Error("Para AI outreach sending is halted (2026-07-20 Kyra incident)");
    error.code = "OUTREACH_HALTED";
    throw error;
  }
  const rows = Array.isArray(requests) ? requests : [];
  const requestIds = rows.map((request) => clean(request?.id));
  const candidateUserIds = new Set(rows.map((request) => clean(request?.candidateUserId)));
  if (
    rows.length < 2 ||
    rows.length > 5 ||
    requestIds.some((id) => !id) ||
    new Set(requestIds).size !== rows.length ||
    candidateUserIds.size !== 1 ||
    rows.some((request) => (
      lower(request?.status) !== "pending" ||
      !paraformCandidateRecipientPremark(request) ||
      protectedRecruiterForRoleTitle(request.roleName)
    ))
  ) {
    const error = new Error(
      "bundle recovery requires 2-5 unique pending candidate-recipient premarks for one candidate",
    );
    error.code = "OUTREACH_BUNDLE_INVALID";
    throw error;
  }
  if (!contactOverride) {
    const error = new Error("bundle recovery requires an operator-confirmed recipient");
    error.code = "OUTREACH_OPERATOR_EMAIL_OVERRIDE_INVALID";
    throw error;
  }

  const candidateUserId = rows[0].candidateUserId;
  const bundleActionKey = bundleActionKeyFor(rows);
  const bundleDeliveryRequestId = deterministicActionId(bundleActionKey);
  const messageId = deterministicMessageId(bundleActionKey);
  const lockToken = await acquireOutreachLock(candidateUserId);
  if (!lockToken) {
    const error = new Error("candidate outreach is already being processed");
    error.code = "OUTREACH_BUSY";
    throw error;
  }
  let state = null;
  let attemptStage = "contact_discovery";
  try {
    const contact = await candidateContact(rows[0], config, contactOverride);
    attemptStage = "exception_resolution";
    await Promise.all(rows.map((request) => resolveOutreachException(request.id, {
      resolution: contact.source,
      onlyCodes: ["OUTREACH_NO_EMAIL", "OUTREACH_EMAIL_BOUNCED"],
    }).catch(() => {})));

    attemptStage = "state_load";
    state = await getOutreachState(candidateUserId);
    if (!state) {
      attemptStage = "state_create";
      state = await createOutreachState(candidateUserId, {
        candidateName: contact.name || rows[0].candidateName,
        candidateEmail: contact.email,
        candidateEmailSource: contact.source,
      });
    }
    state = {
      ...state,
      candidateName: contact.name || rows[0].candidateName,
      candidateEmail: contact.email,
      candidateEmailSource: contact.source,
    };
    const conflicting = rows.find((request) => {
      const match = state.matches?.[request.id];
      return match?.sentAt && match.bundleActionKey !== bundleActionKey;
    });
    if (conflicting) {
      const error = new Error(`request ${conflicting.id} already has a different delivery`);
      error.code = "OUTREACH_ALREADY_DELIVERED";
      throw error;
    }
    // A single-request send still open on any transport (claimed, queued in the
    // Mailroom overnight, or uncertain) may yet deliver. Bundling it too would
    // email that role twice.
    const open = rows.find((request) => (
      ["claimed", "queued", "uncertain"].includes(state.outbox?.[`match:${request.id}`]?.status)
    ));
    if (open) {
      const error = new Error(`request ${open.id} already has a send in flight`);
      error.code = "OUTREACH_ALREADY_IN_FLIGHT";
      throw error;
    }
    const deliveredMatches = rows.filter((request) => state.matches?.[request.id]?.sentAt);
    if (deliveredMatches.length === rows.length) {
      return {
        action: "existing",
        requests: rows,
        state,
        match: state.matches[rows[0].id],
        transport: "mailroom-sendgrid",
        deliveryMode: "digest_bundle",
      };
    }

    attemptStage = "digest_mutation";
    const digests = [];
    for (const request of rows) digests.push(await ensureMatchDigest(request));
    const digestIds = new Set(digests.map((digest) => clean(digest?.digestId)));
    if (digestIds.size !== 1 || digestIds.has("")) {
      const error = new Error("bundle requests did not resolve to one visible digest");
      error.code = "OUTREACH_BUNDLE_DIGEST_MISMATCH";
      throw error;
    }
    const digest = digests[0];
    const copy = matchBundleCopy({
      firstName: firstName(contact.name || rows[0].candidateName),
      requests: rows.map((request) => ({ ...request, roleUrl: roleShareUrl(request) })),
      digestUrl: digest.digestUrl,
    });
    const message = {
      actionKey: bundleActionKey,
      from: `David Phillips <${config.mailbox}>`,
      to: contact.email,
      subject: copy.subject,
      messageId,
      bodyText: copy.text,
      bodyHtml: copy.html,
    };
    const previousOutbox = state.outbox?.[bundleActionKey] || {};
    const claimed = appendOutreachJournal({
      ...state,
      digestId: digest.digestId,
      digestUrl: digest.digestUrl,
      threadSubject: state.threadSubject || message.subject,
      outbox: {
        ...(state.outbox || {}),
        [bundleActionKey]: {
          ...previousOutbox,
          status: "claimed",
          requestIds: [...requestIds].sort(),
          messageId,
          claimedAt: previousOutbox.claimedAt || new Date().toISOString(),
          deliveryMode: "digest_bundle",
          transport: "mailroom-sendgrid",
        },
      },
    }, "mailroom_bundle_delivery_claimed", {
      requestIds: [...requestIds].sort(),
      deliveryMode: "digest_bundle",
      transport: "mailroom-sendgrid",
    });
    attemptStage = "outbox_claim";
    state = await saveOutreachState(claimed, state.revision);

    attemptStage = "mailroom_delivery";
    let sent;
    try {
      sent = await deliveryImpl({
        message,
        requestId: bundleDeliveryRequestId,
        candidateName: contact.name || rows[0].candidateName,
      });
    } catch (error) {
      await saveUncertainOutbox(
        state,
        bundleActionKey,
        messageId,
        error,
        { transport: "mailroom-sendgrid" },
      );
      throw error;
    }
    const sentAt = sent?.sentAt || new Date().toISOString();
    state = await saveOutreachState(planDeliveredMatchBundle(state, {
      requests: rows,
      history,
      digest,
      copy,
      sent,
      sentAt,
      messageId,
      bundleActionKey,
    }), state.revision);

    await Promise.all(rows.map((request) => resolveOutreachException(request.id, {
      resolution: "sent",
    }).catch(() => {})));
    attemptStage = "complete";
    return {
      action: "sent",
      requests: rows,
      digest,
      copy,
      message,
      sent,
      state,
      bundleActionKey,
      bundleDeliveryRequestId,
      deliveryMode: "digest_bundle",
      transport: "mailroom-sendgrid",
    };
  } catch (error) {
    const stage = clean(error?.outreachStage || attemptStage || "unknown");
    error.outreachStage ||= stage;
    const current = await getOutreachState(candidateUserId).catch(() => null);
    if (current) {
      await saveOutreachState(appendOutreachJournal(
        current,
        "match_bundle_attempt_failed",
        {
          requestIds: [...requestIds].sort(),
          code: clean(error?.code || "OUTREACH_FAILED"),
          stage,
        },
      ), current.revision).catch(() => null);
    }
    throw error;
  } finally {
    await releaseOutreachLock(candidateUserId, lockToken).catch(() => {});
  }
}

export async function recordExpiredExternalDelivery(
  request,
  history,
  evidence,
  { config = outreachConfig() } = {},
) {
  if (!expiredNoDigestOverrideEligible(request)) {
    const error = new Error("external no-digest delivery is restricted to an expired request");
    error.code = "OUTREACH_REQUEST_NOT_EXPIRED";
    throw error;
  }
  const verified = normalizeExternalDeliveryEvidence(evidence);
  const lockToken = await acquireOutreachLock(request.candidateUserId);
  if (!lockToken) {
    const error = new Error("candidate outreach is already being processed");
    error.code = "OUTREACH_BUSY";
    throw error;
  }
  try {
    const contact = await candidateContact(request, config);
    let state = await getOutreachState(request.candidateUserId);
    if (!state) {
      state = await createOutreachState(request.candidateUserId, {
        candidateName: contact.name || request.candidateName,
        candidateEmail: contact.email,
        candidateEmailSource: contact.source,
      });
    }
    const existingMatch = state.matches?.[request.id];
    if (existingMatch?.sentAt) {
      if (
        existingMatch.gmailMessageId === verified.gmailMessageId &&
        state.threadId === verified.threadId
      ) {
        return { action: "existing", state, request, match: existingMatch };
      }
      const error = new Error("request already has a different delivered message");
      error.code = "OUTREACH_EXTERNAL_DELIVERY_CONFLICT";
      throw error;
    }
    const actionKey = `match:${request.id}`;
    if (state.outbox?.[actionKey]) {
      const error = new Error("request already has an outbox record");
      error.code = "OUTREACH_EXTERNAL_DELIVERY_CONFLICT";
      throw error;
    }

    const ordinal = requestOrdinal(request, history, state);
    const roleUrl = roleShareUrl(request);
    request = { ...request, candidateEmail: contact.email };
    const copy = copyForMatch({
      request,
      ordinal,
      contact,
      digest: null,
      roleUrl,
    });
    const messageId = deterministicMessageId(actionKey);
    let next = planDeliveredMatch({
      ...state,
      candidateName: contact.name || request.candidateName,
      candidateEmail: contact.email,
      candidateEmailSource: contact.source,
    }, {
      request,
      ordinal,
      roleUrl,
      digest: null,
      copy,
      sent: {
        id: verified.gmailMessageId,
        threadId: verified.threadId,
      },
      sentAt: verified.sentAt,
      messageId,
      deliveryMode: "expired_without_digest",
    });
    next = appendOutreachJournal({
      ...next,
      matches: {
        ...next.matches,
        [request.id]: {
          ...next.matches[request.id],
          deliverySource: "gmail_ui_verified",
          ...(request.reachedOut ? { reachedOutVerifiedAt: new Date().toISOString() } : {}),
        },
      },
      outbox: {
        ...next.outbox,
        [actionKey]: {
          ...next.outbox[actionKey],
          deliverySource: "gmail_ui_verified",
        },
      },
    }, "external_delivery_recorded", {
      requestId: request.id,
      deliveryMode: "expired_without_digest",
    });
    if (request.reachedOut) {
      next = appendOutreachJournal(
        next,
        "paraform_reached_out_already_visible",
        { requestId: request.id },
      );
    }
    state = await saveOutreachState(next, state.revision);
    await resolveOutreachException(request.id, {
      resolution: "external_delivery_recorded",
    }).catch(() => {});
    return { action: "recorded", state, request, ordinal, roleUrl, copy };
  } finally {
    await releaseOutreachLock(request.candidateUserId, lockToken).catch(() => {});
  }
}

export function planDeliveredFollowup(state, { sent, sentAt, messageId, mailroom = null }) {
  const current = state.followup;
  if (!current) return state;
  const hasAnother = Number(current.remaining) > 1;
  const nextFollowup = hasAnother ? {
    ...current,
    number: Number(current.number) + 1,
    remaining: Number(current.remaining) - 1,
    dueAt: new Date(Date.parse(sentAt) + TWO_DAYS_MS).toISOString(),
  } : null;
  const actionKey = `followup:${current.ownerMatchId}:${current.number}`;
  return appendOutreachJournal({
    ...state,
    threadId: mailroom ? null : sent?.threadId || state.threadId,
    ...(mailroom ? {
      mailroomConversation: nextMailroomConversation(state, {
        messageId: mailroom.messageId,
        dedupeKey: mailroom.dedupeKey,
      }),
    } : {}),
    lastOutboundAt: sentAt,
    followup: nextFollowup,
    outbox: {
      ...(state.outbox || {}),
      [actionKey]: {
        ...(state.outbox?.[actionKey] || {}),
        status: "delivered",
        messageId,
        gmailMessageId: mailroom ? null : sent?.id || null,
        threadId: mailroom ? null : sent?.threadId || state.threadId || null,
        deliveredAt: sentAt,
        ...(mailroom ? {
          transport: "mailroom-sendgrid",
          providerMessageId: sent?.providerMessageId || null,
          mailroomRowId: sent?.mailroomRowId || null,
          mailroomDedupeKey: mailroom.dedupeKey || null,
          rfc822MessageId: mailroom.messageId || null,
        } : {}),
      },
    },
  }, "followup_delivered", {
    ownerMatchId: current.ownerMatchId,
    followupNumber: current.number,
    ...(mailroom ? { transport: "mailroom-sendgrid" } : {}),
  });
}


// Only fresh handoffs. Already accepted messages still need reconciliation.
// Never set the candidate-wide reply flag for contact about this role.
async function contactStop(state, followup, check, now) {
  const match = followup.ownerMatchId;
  const since = state.matches?.[match]?.sentAt ?? state.outbox?.[`match:${match}`]?.deliveredAt;
  let reason;
  try {
    reason = await check({ candidate: state.candidateUserId, email: state.candidateEmail, match, since });
  } catch {
    reason = "unknown";
  }
  if (reason === "clear") return null;
  const confirmed = ["booking", "call", "text"].includes(reason);
  // Move a failed lookup behind other due candidates without changing the
  // original due date used by the stale-message checks.
  const next = confirmed ? null : { ...followup, contactRetryAt: new Date(now + 15 * 60000).toISOString() };
  const action = confirmed ? "stopped_on_contact" : "deferred_contact_unknown";
  const saved = await saveOutreachState(appendOutreachJournal({ ...state, followup: next },
    action, { ownerMatchId: match, reason: confirmed ? reason : "unknown" }), state.revision);
  return { action, state: saved };
}

// One nudge on a Mailroom conversation. Runs inside processDueFollowup's
// candidate lock. The reply and bounce checks run only inside the Mailroom's
// dispatch window, immediately before the enqueue, so a nudge is never queued
// overnight behind a reply that arrives before it leaves.
async function processDueMailroomFollowup(state, followup, {
  config,
  now,
  contactImpl,
  readyImpl,
  deliveryImpl,
  threadImpl,
  bounceImpl,
  statusImpl,
}) {
  const actionKey = `followup:${followup.ownerMatchId}:${followup.number}`;
  const previousOutbox = state.outbox?.[actionKey] || {};
  const onMailroom = previousOutbox.transport === "mailroom-sendgrid";
  const stopLadder = async (event, detail = {}) => {
    state = await saveOutreachState(appendOutreachJournal({
      ...state,
      followup: null,
    }, event, { ownerMatchId: followup.ownerMatchId, ...detail }), state.revision);
    return state;
  };
  // Parked by the Mailroom: alerted once when it happened. The ladder stops
  // so this nudge never re-enters (or holds a slot) again; the parked row is
  // the Mailroom's to reconcile.
  if (onMailroom && previousOutbox.status === "uncertain") {
    await stopLadder("followup_held_mailroom_parked");
    return { action: "mailroom_parked", state };
  }
  // In flight only when the Mailroom already holds the row. A claim left by a
  // failed hand-off (nothing enqueued) re-runs the window, reply and bounce
  // checks, so a nudge is never enqueued after a reply that came meanwhile.
  let inFlight = false;
  let routedLaneRevision = null;
  if (onMailroom && clean(previousOutbox.mailroomDedupeKey)) {
    if (previousOutbox.status === "queued") inFlight = true;
    else if (previousOutbox.status === "claimed") {
      const status = await statusImpl(previousOutbox.mailroomDedupeKey).catch(() => null);
      if (!status) {
        const error = new Error("Mailroom status unreadable for a claimed nudge");
        error.code = "OUTREACH_MAILROOM_RETRY";
        throw error;
      }
      inFlight = status.found === true;
    }
  }
  if (!inFlight) {
    if (!mailroomDispatchWindowOpen(new Date(now))) {
      return { action: "mailroom_window_closed", state };
    }
    const ready = await readyImpl().catch(() => ({ ready: false, reason: "lanes_unreadable" }));
    routedLaneRevision = ready.laneRevision ?? null;
    if (!ready.ready) {
      if (MAILROOM_SCOPE_NOT_READY_REASONS.has(clean(ready.reason))) {
        await noteMailroomRecipientScope({
          source: "lane_read",
          lane: ready,
          requestId: followup.ownerMatchId,
        }).catch(() => null);
      }
      // A disabled lane is David's rollback lever. A nudge held more than a day
      // past due is stale; drop it rather than send it late.
      if (finiteDate(followup.dueAt) <= now - DAY_MS) {
        state = await saveOutreachState(appendOutreachJournal({
          ...state,
          followup: null,
        }, "followup_canceled_mailroom_unavailable", {
          ownerMatchId: followup.ownerMatchId,
          reason: ready.reason || null,
        }), state.revision);
        return { action: "canceled_mailroom_unavailable", state };
      }
      return { action: "mailroom_unavailable", state, reason: ready.reason || null };
    }
    const thread = await threadImpl(state, { mailbox: config.mailbox });
    const anchor = finiteDate(state.mailroomConversation?.startedAt) ?? 0;
    if (thread && candidateRepliedAfter(thread, config.mailbox, anchor)) {
      state = await saveOutreachState(appendOutreachJournal({
        ...state,
        followup: null,
        stoppedReason: "candidate_replied",
        repliedAt: new Date().toISOString(),
        mailroomConversation: thread.id
          ? { ...state.mailroomConversation, replyThreadId: thread.id }
          : state.mailroomConversation,
      }, "followups_stopped_on_reply", {
        ownerMatchId: followup.ownerMatchId,
        transport: "mailroom-sendgrid",
      }), state.revision);
      return { action: "stopped_on_reply", state };
    }
    const bounce = await bounceImpl(state).catch(() => null);
    if (bounce) {
      // Same effect as a Gmail bounce: no more nudges, and the next role is
      // held with OUTREACH_EMAIL_BOUNCED until the address is fixed.
      state = await saveOutreachState(appendOutreachJournal({
        ...state,
        followup: null,
        bounce: {
          ...bounce,
          address: state.candidateEmail || null,
          detectedAt: new Date().toISOString(),
        },
      }, "followups_stopped_on_bounce", {
        ownerMatchId: followup.ownerMatchId,
      }), state.revision);
      return { action: "stopped_on_bounce", state };
    }
  }
  const context = mailroomConversationContext(state);
  if (!context) {
    // Nothing to thread onto; a nudge that cannot reply is dropped, not retried.
    await stopLadder("followup_canceled_no_mailroom_conversation");
    return { action: "canceled_no_conversation", state };
  }
  if (!inFlight) {
    const stop = await contactStop(state, followup, contactImpl, now);
    if (stop) return stop;
  }
  const copy = followupCopy({
    firstName: firstName(state.candidateName),
    roleName: followup.roleName,
    companyName: followup.companyName,
    roleUrl: followup.roleUrl,
    ordinal: followup.ordinal,
    followupNumber: followup.number,
    variationSeed: `${followup.ownerMatchId}:${followup.number}`,
  });
  const message = {
    actionKey,
    from: `David Phillips <${config.mailbox}>`,
    to: state.candidateEmail,
    subject: context.replySubject,
    messageId: deterministicMessageId(actionKey),
    inReplyTo: context.inReplyTo,
    references: context.references,
    bodyText: copy.text,
    bodyHtml: copy.html,
  };
  const mailroomDedupeKey = mailroomOutreachDedupeKey(actionKey);
  state = await saveOutreachState(appendOutreachJournal({
    ...state,
    outbox: {
      ...(state.outbox || {}),
      [actionKey]: {
        ...previousOutbox,
        status: inFlight ? previousOutbox.status : "claimed",
        messageId: message.messageId,
        claimedAt: previousOutbox.claimedAt || new Date().toISOString(),
        transport: "mailroom-sendgrid",
        mailroomDedupeKey,
      },
    },
  }, "followup_claimed", {
    ownerMatchId: followup.ownerMatchId,
    followupNumber: followup.number,
    transport: "mailroom-sendgrid",
  }), state.revision);
  let sent;
  try {
    sent = await deliveryImpl({ message, actionKey, candidateName: state.candidateName, reconcileOnly: inFlight });
  } catch (error) {
    const failure = await mailroomDeliveryFailure(state, message, error);
    if (failure.provablyUnsent) {
      // A refused nudge is not worth chasing: stop the ladder quietly. A scope
      // refusal is the lane's problem, though, and pages once per revision.
      if (mailroomScopeRefusal(error)) {
        await noteMailroomRecipientScope({
          source: "followup",
          requestId: followup.ownerMatchId,
          routedRevision: routedLaneRevision,
          readyImpl,
        }).catch(() => null);
      }
      state = await getOutreachState(state.candidateUserId);
      await stopLadder("followup_canceled_mailroom_refused", { code: clean(error?.code) });
      return { action: "canceled_mailroom_refused", state };
    }
    throw failure;
  }
  if (sent?.queued) {
    state = await saveOutreachState(appendOutreachJournal({
      ...state,
      outbox: {
        ...(state.outbox || {}),
        [actionKey]: {
          ...state.outbox[actionKey],
          status: "queued",
          queuedAt: state.outbox[actionKey]?.queuedAt || new Date().toISOString(),
          mailroomRowId: sent.mailroomRowId || null,
          mailroomState: sent.mailroomState || null,
        },
      },
    }, "mailroom_delivery_queued", {
      ownerMatchId: followup.ownerMatchId,
      followupNumber: followup.number,
    }), state.revision);
    return { action: "queued", state };
  }
  state = await saveOutreachState(planDeliveredFollowup(state, {
    sent,
    sentAt: sent?.sentAt || new Date(now).toISOString(),
    messageId: message.messageId,
    mailroom: {
      messageId: sent?.rfc822MessageId || null,
      dedupeKey: sent?.dedupeKey || mailroomDedupeKey,
    },
  }), state.revision);
  return { action: "sent", copyVariant: copy.variant, state, transport: "mailroom-sendgrid" };
}

export async function processDueFollowup(
  candidateUserId,
  {
    config = outreachConfig(),
    now = Date.now(),
    contactImpl = readContact,
    closedRequests = null,
    visibleRequestIds = null,
    mailroomReadyImpl = mailroomOutreachLaneReady,
    mailroomDeliveryImpl = deliverViaMailroomOutreach,
    mailroomThreadImpl = mailroomReplyThread,
    mailroomBounceImpl = mailroomConversationBounce,
    mailroomStatusImpl = readMailroomOutreachStatus,
  } = {},
) {
  // INCIDENT 2026-07-20 defense-in-depth: the halt must close this path on its
  // own, not only via runOutreachTick's gate.
  if (OUTREACH_INCIDENT_HALT) {
    const error = new Error("Para AI outreach sending is halted (2026-07-20 Kyra incident)");
    error.code = "OUTREACH_HALTED";
    throw error;
  }
  const lockToken = await acquireOutreachLock(candidateUserId);
  if (!lockToken) return { action: "busy" };
  try {
    let state = await getOutreachState(candidateUserId);
    const followup = state?.followup;
    if (!followup || finiteDate(followup.dueAt) > now) return { action: "not_due", state };
    // INCIDENT 2026-07-26: the stop is now STICKY. Once a reply has been seen it
    // is recorded durably and re-checked here before Gmail is even read, so no
    // later outbound can slide the window past it and un-see it.
    if (state.repliedAt || state.stoppedReason) {
      state = await saveOutreachState(appendOutreachJournal({
        ...state,
        followup: null,
      }, "followup_suppressed_after_reply", {
        ownerMatchId: followup.ownerMatchId,
        repliedAt: state.repliedAt || null,
      }), state.revision);
      return { action: "stopped_on_reply", state };
    }
    if (followup.ownerMatchId !== state.latestMatchId) {
      state = await saveOutreachState(appendOutreachJournal({
        ...state,
        followup: null,
      }, "stale_followup_canceled", {
        ownerMatchId: followup.ownerMatchId,
        latestMatchId: state.latestMatchId,
      }), state.revision);
      return { action: "canceled", state };
    }
    // A nudge only makes sense while its interview request is still open
    // (2026-09-25). Every follow-up queued when the 2026-09-16 background pause
    // began was days past a request Paraform had since expired, so resuming
    // would have chased candidates about roles the hiring manager can no
    // longer act on. Positive evidence only: Paraform showing the request as no
    // longer pending cancels the nudge; a request missing from the history
    // read keeps the old behaviour.
    const closedStatus = closedRequests?.get(clean(followup.ownerMatchId));
    if (closedStatus) {
      state = await saveOutreachState(appendOutreachJournal({
        ...state,
        followup: null,
      }, "followup_canceled_request_closed", {
        ownerMatchId: followup.ownerMatchId,
        requestStatus: closedStatus,
      }), state.revision);
      return { action: "canceled_request_closed", state };
    }
    // A teammate's request missing from this read (fallback read, agency view
    // off, teammate taken off the list) might have closed unseen: hold its
    // nudge rather than chase a role nobody can act on. Nothing is cancelled.
    if (teammateNudgeUnseen(state, visibleRequestIds)) {
      return { action: "deferred_request_unseen", state };
    }
    if (!state.threadId && state.mailroomConversation) {
      return await processDueMailroomFollowup(state, followup, {
        config,
        now,
        contactImpl, readyImpl: mailroomReadyImpl,
        deliveryImpl: mailroomDeliveryImpl,
        threadImpl: mailroomThreadImpl,
        bounceImpl: mailroomBounceImpl,
        statusImpl: mailroomStatusImpl,
      });
    }
    // A nudge claimed on the Mailroom is only ever finished there, even if a
    // Gmail thread became active meanwhile: the transport on its claim picks
    // the path, exactly as for a match.
    {
      const open = state.outbox?.[`followup:${followup.ownerMatchId}:${followup.number}`];
      if (open?.transport === "mailroom-sendgrid" && ["claimed", "queued", "uncertain"].includes(open.status)) {
        return await processDueMailroomFollowup(state, followup, {
          config,
          now,
          contactImpl, readyImpl: mailroomReadyImpl,
          deliveryImpl: mailroomDeliveryImpl,
          threadImpl: mailroomThreadImpl,
          bounceImpl: mailroomBounceImpl,
          statusImpl: mailroomStatusImpl,
        });
      }
    }
    if (!state.threadId) {
      const error = new Error("follow-up has no Gmail thread");
      error.code = "OUTREACH_THREAD_NOT_FOUND";
      throw error;
    }
    const thread = await getThread(config.mailbox, state.threadId);
    // Anchor the reply window at the START of the conversation, not at our most
    // recent send. The old `lastOutboundAt` cutoff meant a reply became
    // permanently invisible the moment any outbound followed it.
    const replyWindowStart = finiteDate(state.firstOutboundAt)
      ?? firstDeliveredInternalDate(thread)
      ?? 0;
    if (candidateRepliedAfter(thread, config.mailbox, replyWindowStart)) {
      state = await saveOutreachState(appendOutreachJournal({
        ...state,
        followup: null,
        stoppedReason: "candidate_replied",
        repliedAt: new Date().toISOString(),
      }, "followups_stopped_on_reply", {
        ownerMatchId: followup.ownerMatchId,
      }), state.revision);
      return { action: "stopped_on_reply", state };
    }
    const context = threadReplyContext(thread);
    if (!context) {
      const error = new Error("Gmail thread has no reply context");
      error.code = "OUTREACH_THREAD_NOT_FOUND";
      throw error;
    }
    const copy = followupCopy({
      firstName: firstName(state.candidateName),
      roleName: followup.roleName,
      companyName: followup.companyName,
      roleUrl: followup.roleUrl,
      ordinal: followup.ordinal,
      followupNumber: followup.number,
      variationSeed: `${followup.ownerMatchId}:${followup.number}`,
    });
    const actionKey = `followup:${followup.ownerMatchId}:${followup.number}`;
    const previousOutbox = state.outbox?.[actionKey] || {};
    if (!["claimed", "uncertain"].includes(previousOutbox.status)) {
      const stop = await contactStop(state, followup, contactImpl, now);
      if (stop) return stop;
    }
    const message = {
      actionKey,
      from: `David Phillips <${config.mailbox}>`,
      to: state.candidateEmail,
      subject: context.replySubject,
      messageId: deterministicMessageId(actionKey),
      threadId: context.threadId,
      inReplyTo: context.inReplyTo,
      references: context.references,
      bodyText: copy.text,
      bodyHtml: copy.html,
    };
    const claimed = appendOutreachJournal({
      ...state,
      outbox: {
        ...(state.outbox || {}),
        [actionKey]: {
          ...previousOutbox,
          status: "claimed",
          messageId: message.messageId,
          claimedAt: previousOutbox.claimedAt || new Date().toISOString(),
        },
      },
    }, "followup_claimed", {
      ownerMatchId: followup.ownerMatchId,
      followupNumber: followup.number,
    });
    state = await saveOutreachState(claimed, state.revision);
    let sent;
    try {
      sent = await deliverMessage({
        mailbox: config.mailbox,
        message,
        reconcileOnly: ["claimed", "uncertain"].includes(previousOutbox.status),
      });
    } catch (error) {
      await saveUncertainOutbox(state, actionKey, message.messageId, error);
      throw error;
    }
    const sentAt = new Date().toISOString();
    state = await saveOutreachState(planDeliveredFollowup(state, {
      sent,
      sentAt,
      messageId: message.messageId,
    }), state.revision);
    return { action: "sent", copyVariant: copy.variant, state };
  } finally {
    await releaseOutreachLock(candidateUserId, lockToken).catch(() => {});
  }
}

function htmlEscape(value) {
  return String(value || "").replace(
    /[&<>"']/g,
    (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[character],
  );
}

// INCIDENT 2026-07-29. This alert used to describe only the outcome ("not
// corroborated by both Gmail and Calendar") and always prescribe the same fix
// ("add the email in Paraform"). For nine days the real fault was that the
// Calendar half could not run at all — the exception record carried
// `calendarError` the whole time and the alert never said it — so four days of
// daily alerts pointed at a Paraform field that no edit would have unblocked.
// A lookup that CANNOT run and a lookup that ran and found nothing need different
// human actions, so they now read differently.
export function missingEmailAlertCopy(request, discovery = {}) {
  const suggestions = Array.isArray(discovery?.suggestedEmails)
    ? discovery.suggestedEmails.filter(Boolean)
    : [];
  const gmailError = clean(discovery?.gmailError) || null;
  const calendarError = clean(discovery?.calendarError) || null;
  const brokenHalves = [
    gmailError ? `Gmail lookup FAILED (${gmailError})` : null,
    calendarError ? `Calendar lookup FAILED (${calendarError})` : null,
  ].filter(Boolean);
  const suggestionText = suggestions.length
    ? `Google lookup found: ${suggestions.join(", ")}. This was not corroborated by both Gmail and Calendar, so no email was sent.`
    : "Gmail and Google Calendar did not produce one corroborated address.";
  const faultText = brokenHalves.length
    ? `${brokenHalves.join(" and ")} — corroboration was impossible, so this is a SYSTEM fault and no Paraform edit will clear it. Fix the Google access first.`
    : null;
  const remedy = brokenHalves.length
    ? "Once Google access is restored the worker retries automatically; adding the email in Paraform also unblocks it immediately."
    : "Add the correct email to the candidate's Paraform profile. The worker will retry automatically after the address is available.";
  const candidate = displayName(request?.candidateName) || "Unknown candidate";
  const role = clean(request?.roleName) || "Unknown role";
  const company = clean(request?.companyName) || "Unknown company";
  const lines = [
    `Para AI outreach is blocked for ${candidate}.`,
    `${role} @ ${company}`,
    suggestionText,
    ...(faultText ? [faultText] : []),
    remedy,
  ];
  return {
    subject: `Action needed: missing email for ${candidate}`,
    text: lines.join("\n\n"),
    html: lines
      .map((line) => `<div>${htmlEscape(line)}</div>`)
      .join("\n<div><br></div>\n"),
    slack: [
      `🚨 Para AI outreach blocked: ${candidate} has no deliverable email for ${role} @ ${company}.`,
      suggestionText,
      faultText,
      brokenHalves.length
        ? "Restore the Google access; adding the email in Paraform also unblocks it immediately."
        : "Add the correct email in Paraform; the worker will retry automatically.",
    ].filter(Boolean).join(" "),
  };
}

export function requestExpiresAtMs(request) {
  const created = request?.createdAtMs ?? finiteDate(request?.createdAt);
  return created == null
    ? null
    : created + SUBMISSION_REQUEST_EXPIRY_DAYS * 24 * HOUR_MS;
}

// The rung a request has just crossed, or null when it is not near the deadline.
// Rungs are ordered tightest-first so a request that jumps two rungs (a long tick
// gap, or a first failure discovered late) reports the more urgent one.
export function expiryEscalationRung(request, { now = Date.now() } = {}) {
  const expiresAt = requestExpiresAtMs(request);
  if (expiresAt == null) return null;
  const hoursLeft = (expiresAt - now) / HOUR_MS;
  if (hoursLeft <= 0) return null;
  for (const rung of [...EXPIRY_ESCALATION_HOURS].sort((left, right) => left - right)) {
    if (hoursLeft <= rung) return { rung, hoursLeft };
  }
  return null;
}

export function expiryEscalationCopy(request, code, { rung, hoursLeft }) {
  const candidate = displayName(request?.candidateName) || "a candidate";
  const role = clean(request?.roleName) || "Unknown role";
  const company = clean(request?.companyName) || "Unknown company";
  const hours = Math.max(1, Math.round(hoursLeft));
  // A deadline warning can now be raised by the tick-end sweep for a request
  // that has no exception at all, so "Blocked by an exception" is no longer a
  // safe default — saying it would send David hunting for a ledger entry that
  // does not exist. No code means nothing has reported a reason, which is
  // itself the more alarming case and must read that way.
  const why = clean(code)
    ? `Blocked by ${clean(code)}.`
    : "NOTHING has reported a reason for this one, so it is not in the exception ledger — check the request on Paraform directly.";
  return `⏳ Para AI outreach DEADLINE: ${candidate} has still not been emailed about ${role} @ ${company}, and the hiring manager's request expires in ~${hours}h (Paraform kills it ${SUBMISSION_REQUEST_EXPIRY_DAYS} days after the request). ${why} After expiry the match is dead and it counts toward the three expired matches that pause new Para AI matches.${rung <= 12 ? " This is the last warning." : ""}`;
}

export function expiredUnsentCopy(request) {
  const candidate = displayName(request?.candidateName) || "a candidate";
  const role = clean(request?.roleName) || "Unknown role";
  const company = clean(request?.companyName) || "Unknown company";
  return `💀 Para AI outreach EXPIRED UNSENT: ${candidate} was never emailed about ${role} @ ${company} and the hiring manager's request has now expired. Nothing will retry it. Recover it by hand with the expired-request override if the role is still worth pursuing.`;
}

// An exception outlives the work it describes. A blocked request used to leave the
// queue in silence the moment Paraform flipped it out of `pending`, so the only
// trace of a lost match was an unread alert from days earlier — and an exception
// whose request was answered some other way (submitted by hand, dismissed) stayed
// open forever, because only a successful send ever resolved one. This runs at the
// end of every tick and splits those two cases the way the alerting rule requires:
// a lost match is loud exactly once, and everything else closes silently, because
// self-healing must never page a human.
export async function sweepStaleOutreachExceptions({
  history,
  states = [],
  exceptions = [],
  claimImpl = claimOutreachExceptionAlert,
  notifyImpl = notifySlack,
  resolveImpl = resolveOutreachException,
} = {}) {
  const delivered = new Set();
  for (const state of states || []) {
    for (const [requestId, record] of Object.entries(state?.matches || {})) {
      if (record?.sentAt) delivered.add(requestId);
    }
  }
  const open = (exceptions || []).filter((row) => row?.status === "open");
  const expiredUnsent = [];
  const closed = [];
  for (const row of open) {
    const requestId = clean(row?.requestId);
    if (!requestId) continue;
    const request = (history || []).find((item) => item.id === requestId);
    // Absent from the history is ambiguous — withdrawn, filled, or simply outside
    // what the endpoint returned — so it is never grounds for closing anything.
    if (!request) continue;
    const status = lower(request.status);
    // Still pending means still real work: leave it alone.
    if (REQUEST_STATUSES.has(status)) continue;
    if (status === "expired" && !delivered.has(requestId)) {
      // The one case that costs a placement: the hiring manager asked, the
      // candidate was never emailed, and the window has closed.
      const claimed = await claimImpl(`${requestId}:expired-unsent`, {
        ttlSeconds: EXPIRY_ALERT_TTL_SECONDS,
      }).catch(() => false);
      if (!claimed) continue;
      await notifyImpl(expiredUnsentCopy({
        ...request,
        candidateName: row.candidateName || request.candidateName,
      })).catch(() => false);
      await resolveImpl(requestId, { resolution: "expired_unsent" }).catch(() => null);
      expiredUnsent.push(requestId);
      continue;
    }
    // Submitted, dismissed, or expired after we had already emailed them: the
    // request was resolved elsewhere, so the exception is stale bookkeeping, not
    // news. Close it quietly.
    await resolveImpl(requestId, {
      resolution: `no_longer_pending_${status || "unknown"}`,
    }).catch(() => null);
    closed.push({ requestId, status: status || "unknown" });
  }
  return { expiredUnsent, closed };
}

// INCIDENT 2026-07-31. The deadline ladder was unreachable for exactly the
// requests that needed it. All three escalateNearExpiry call sites live inside
// handleOutreachFailure, which only runs when a request is PROCESSED — so any
// request held out of the eligible set (an off-market hold, a role decline, an
// uncertain send, or a system-held code) escalated once at most, on the tick its
// failure was first raised, and then went silent until the post-mortem after
// Paraform expired it. The 12h "last warning" could never fire for a request
// parked on day one.
//
// This sweep closes that by keying on the REQUEST rather than on the exception.
// That is the stronger invariant and it deliberately covers a case nobody has
// diagnosed yet: a pending, un-emailed request with NO exception at all is
// warned about too, where the exception-driven ladder could not have seen it.
//
// Alerting is unchanged in volume: escalateNearExpiry claims one alert per
// (request, rung) with a 30-day TTL, so a request that also fails during the
// tick cannot produce two lines for the same rung.
export async function sweepExpiryEscalations({
  history = [],
  states = [],
  exceptions = [],
  sentThisTick = [],
  now = Date.now(),
  config = outreachConfig(),
  escalateImpl = escalateNearExpiry,
} = {}) {
  // `states` and `history` are both read at the START of the tick, so a request
  // this tick has just delivered still looks un-emailed in them. Warning about
  // one would be a straight falsehood, and the shape is real: a request blocked
  // for six days and finally sent has hours left on its clock when it lands.
  const delivered = new Set(sentThisTick || []);
  for (const state of states || []) {
    for (const [requestId, record] of Object.entries(state?.matches || {})) {
      if (record?.sentAt) delivered.add(requestId);
    }
  }
  const codeByRequest = new Map();
  for (const row of exceptions || []) {
    const requestId = clean(row?.requestId);
    if (row?.status === "open" && requestId) codeByRequest.set(requestId, clean(row?.code));
  }
  const escalated = [];
  for (const request of history || []) {
    const requestId = clean(request?.id);
    if (!requestId) continue;
    if (!REQUEST_STATUSES.has(lower(request?.status))) continue;
    // A teammate's request (2026-10-12) warns only once the lane has tried it
    // and been held: the first teammates' read finds a backlog the batch works
    // through over the next hour, and paging for each would be noise.
    if (request?.ownRequest === false && !codeByRequest.has(requestId)) continue;
    // Two independent proofs that the candidate already heard from us. Our own
    // delivery record is authoritative, but reached-out can also be set by a
    // hand-sent email, and "has still not been emailed" would be a false alarm
    // in that case. A deadline alert nobody needs is how alerting gets muted.
    const premarkNeedsRaydarEmail = candidateRecipientPremarkArmed(request, config);
    if (
      delivered.has(requestId) ||
      (request?.reachedOut === true && !premarkNeedsRaydarEmail)
    ) continue;
    const result = await escalateImpl(request, codeByRequest.get(requestId) || null, { now })
      .catch(() => null);
    if (result?.notified) {
      escalated.push({ requestId, rung: result.rung, code: codeByRequest.get(requestId) || null });
    }
  }
  return { escalated };
}

const HELD_ALERT_CODES = new Set([
  "OUTREACH_CANDIDATE_REPLIED",
  "OUTREACH_CANDIDATE_OFF_MARKET",
  "OUTREACH_CANDIDATE_DO_NOT_CONTACT",
  "OUTREACH_EMAIL_BOUNCED",
  // Actionable, so it alerts: the hiring manager's request is still pending and
  // will sit there until David dismisses it or the seven days run out.
  "OUTREACH_ROLE_DECLINED",
]);

// Slack only carries the verdict and the role, never the candidate's own words.
export function heldAlertCopy(code, request, error = null) {
  const candidate = displayName(error?.candidateName || request?.candidateName) || "a candidate";
  const role = clean(request?.roleName) || "Unknown role";
  const company = clean(request?.companyName) || "Unknown company";
  const match = `${role} @ ${company}`;
  if (code === "OUTREACH_EMAIL_BOUNCED") {
    return `📮 Para AI outreach bounced: email to ${candidate} is undeliverable, so ${match} was NOT sent. Fix the address on their Paraform profile and the worker retries automatically.`;
  }
  if (code === "OUTREACH_CANDIDATE_DO_NOT_CONTACT") {
    return `🛑 Para AI outreach stopped: ${candidate} asked us to stop emailing, so ${match} was NOT sent — and no future role will be until you clear the hold.`;
  }
  if (code === "OUTREACH_ROLE_DECLINED") {
    const when = clean(error?.detail?.declinedAt).slice(0, 10);
    return `🙅 Para AI outreach held: ${candidate} has already declined ${match}${when ? ` (${when})` : ""}, so it was NOT sent. Every other role for them still sends normally. The hiring manager's request stays pending until you dismiss it on Paraform.`;
  }
  if (code === "OUTREACH_CANDIDATE_OFF_MARKET") {
    const until = clean(error?.detail?.expiresAt).slice(0, 10);
    const window = until
      ? ` The hold lifts automatically on ${until}.`
      : ` The hold lifts automatically after ${OFF_MARKET_HOLD_DAYS} days.`;
    return `🛑 Para AI outreach held: ${candidate} said they are off the market, so ${match} was NOT sent.${window} Send it anyway from the Para AI tab if you disagree.`;
  }
  return `✋ Para AI outreach held: ${candidate} has already replied, so the ${match} match was NOT auto-sent. Review the thread and send manually if it still makes sense.`;
}

// One extra, louder line per escalation rung, on top of the daily alert. The daily
// alert answers "something is blocked"; this answers "and it dies in N hours",
// which is the fact that actually forces a decision. Claimed per rung with a
// 30-day TTL, so it fires at most once each and never becomes noise.
export async function escalateNearExpiry(request, code, { now = Date.now() } = {}) {
  if (!request?.id) return null;
  const escalation = expiryEscalationRung(request, { now });
  if (!escalation) return null;
  const claimed = await claimOutreachExceptionAlert(
    `${request.id}:expiry-${escalation.rung}`,
    { ttlSeconds: EXPIRY_ALERT_TTL_SECONDS },
  ).catch(() => false);
  if (!claimed) return null;
  const notified = await notifySlack(
    expiryEscalationCopy(request, code, escalation),
  ).catch(() => false);
  if (!notified) {
    await releaseOutreachExceptionAlert(`${request.id}:expiry-${escalation.rung}`)
      .catch(() => {});
  }
  return { ...escalation, notified };
}

// ── Mailroom recipient scope (INCIDENT 2026-09-28/29) ────────────────────────
// Lane paraai-outreach-relief was armed with its recipient pattern still
// "__disabled__". It read ready, so every new conversation went to the
// Mailroom, was refused ENQUEUE_RECIPIENT_OUT_OF_SCOPE, and retried every 5
// minutes for 18 hours; nine candidates got no email, and each request's own
// refusal line read like a one-off. Readiness now reads any pattern but "%" as
// not ready (new conversations go through Gmail), and a scope problem pages
// ONCE PER LANE REVISION, from whichever side sees it first: a lane read
// (switched on, scope narrowed) or a refusal. Fixing the lane bumps its
// revision, so a later relapse pages again.
export const MAILROOM_SCOPE_REFUSAL_CODE = "ENQUEUE_RECIPIENT_OUT_OF_SCOPE";
const MAILROOM_SCOPE_ALERT_TTL_SECONDS = 7 * 24 * 60 * 60;
// Without a revision (lane unreadable, or an /api/lanes without one) several
// causes share one key, so it re-arms sooner.
const MAILROOM_SCOPE_ALERT_UNKNOWN_TTL_SECONDS = 6 * 60 * 60;
// At most one Slack attempt per key per 15 minutes: the page runs inside a
// candidate's lock, and a failing Slack must not be retried on every request.
const MAILROOM_SCOPE_ALERT_ATTEMPT_SECONDS = 15 * 60;
// Refused sends retry every 5 minutes, so a refusal older than this is over.
const MAILROOM_SCOPE_REFUSAL_CURRENT_MS = 30 * 60 * 1000;

export function mailroomScopeRefusal(error) {
  return [error?.cause?.detail, error?.detail, error?.cause?.message, error?.message]
    .some((value) => clean(value).includes(MAILROOM_SCOPE_REFUSAL_CODE));
}

export function mailroomScopeAlertCopy({ laneId, lane, refused }) {
  const revision = lane?.laneRevision != null ? ` (revision ${lane.laneRevision})` : "";
  const reason = clean(lane?.reason);
  let what;
  if (refused) {
    what = `the Mailroom refused a candidate as outside the recipient scope of lane ${laneId}${revision}.`;
  } else if (reason === "recipient_scope_unknown") {
    what = `Mailroom lane ${laneId}${revision} is switched on, but the Mailroom did not report its recipient pattern.`;
  } else {
    what = `Mailroom lane ${laneId}${revision} is switched on, but its recipient pattern is not "%", so the Mailroom would refuse candidates outside it.`;
  }
  let next;
  if (lane?.ready) {
    next = `Yet the lane reads open ("%"), so these sends keep retrying on the Mailroom every 5 minutes and do not fall back to Gmail. Check the lane in the Mailroom Hub.`;
  } else if (MAILROOM_SCOPE_NOT_READY_REASONS.has(reason)) {
    next = `New conversations go out through Gmail until the lane's recipient pattern is set back to "%"; live Mailroom conversations and their nudges wait for that fix.`;
  } else if (lane?.transient || !reason) {
    next = `The lane could not be read to confirm; its recipient pattern must be "%".`;
  } else {
    next = `The lane now reads not ready (${reason}), so new conversations go out through Gmail.`;
  }
  return `📭 Para AI outreach: ${what} ${next}`;
}

// `source` is "lane_read" (an armed lane read narrowed; pass that answer as
// `lane`), "match" or "followup" (a refusal). A refusal proves the cached
// readiness answer stale, so the lane is read afresh before the page;
// `routedRevision` is the revision the refused send was routed under.
export async function noteMailroomRecipientScope({
  source,
  requestId = null,
  lane = null,
  routedRevision = null,
  readyImpl = mailroomOutreachLaneReady,
  notifyImpl = notifySlack,
} = {}) {
  const refused = source !== "lane_read";
  const laneId = mailroomReliefConfig().lane;
  let current = lane;
  if (!current) {
    resetMailroomOutreachLaneCache();
    current = await readyImpl().catch(() => ({ ready: false, reason: "lanes_unreadable", transient: true }));
  }
  if (
    refused && current?.ready && routedRevision != null &&
    current.laneRevision != null && current.laneRevision !== routedRevision
  ) {
    // Reconfigured since this send was routed, and open again: the retry
    // reads the lane afresh, so there is nothing to charge to the new revision.
    return { record: null, alerted: false, superseded: true };
  }
  const record = refused
    ? await recordMailroomScopeRefusal({
      lane: laneId,
      laneRevision: current?.laneRevision ?? null,
      source,
      requestId,
      laneReasonAfter: current?.ready ? "ready" : clean(current?.reason) || null,
    }).catch(() => null)
    : null;
  const revisionKnown = current?.laneRevision != null;
  const alertKey = `mailroom-scope:${laneId}:r${revisionKnown ? current.laneRevision : "unknown"}`;
  const attempt = await claimOutreachExceptionAlert(`${alertKey}:attempt`, {
    ttlSeconds: MAILROOM_SCOPE_ALERT_ATTEMPT_SECONDS,
  }).catch(() => false);
  if (!attempt) return { record, alerted: false };
  const claimed = await claimOutreachExceptionAlert(alertKey, {
    ttlSeconds: revisionKnown ? MAILROOM_SCOPE_ALERT_TTL_SECONDS : MAILROOM_SCOPE_ALERT_UNKNOWN_TTL_SECONDS,
  }).catch(() => false);
  if (!claimed) return { record, alerted: false };
  const notified = await notifyImpl(mailroomScopeAlertCopy({ laneId, lane: current, refused }))
    .catch(() => false);
  if (!notified) await releaseOutreachExceptionAlert(alertKey).catch(() => {});
  return { record, alerted: Boolean(notified) };
}

export async function handleOutreachFailure(
  error,
  request,
  {
    config = outreachConfig(),
    now = Date.now(),
  } = {},
) {
  const code = clean(error?.code || "OUTREACH_FAILED");
  // The request-lane cooldown already recorded itself (armRequestLaneCooldown)
  // and every later item this tick hits the same cooldown before it can reach
  // Paraform (request-lane-throttle.mjs's pre-call check). None of that is a
  // per-candidate fault, so — like OUTREACH_BUSY below — it is never recorded
  // as an exception and never pages: one cooldown, one clean stop, no
  // per-item spam.
  // REGRESSION (PR 234 final review): the shared 10/min pace cap
  // (admitRequestLaneRate) trips in ordinary operation — one candidate costs
  // 3-4 Paraform calls and PARAAI_OUTREACH_BATCH allows up to 10 — with no
  // 429/401 involved at all. Treated any other way, this fell to the generic
  // path below: recorded with retryable:false (the code is not in
  // RECOVERABLE_EXCEPTION_CODES), which eligibleNewRequests' systemHeld filter
  // then parks FOREVER, plus an alert per item. It is exactly as much "not a
  // per-candidate fault" as the cooldown above, so it gets the same clean,
  // silent stop: no exception record, no alert, eligible again next tick.
  if (code === REQUEST_LANE_COOLDOWN_CODE || code === REQUEST_LANE_RATE_LIMITED_CODE) return;
  // One observed Gmail 429 stands the whole lane down (see armGmailBackoff).
  // Alert at most once per 6h so the stand-down is visible without spamming.
  if (code === "GMAIL_REQUEST_FAILED" && Number(error?.status) === 429) {
    const until = await armGmailBackoff().catch(() => null);
    if (until) {
      const claimed = await claimOutreachExceptionAlert("gmail-429-backoff", { ttlSeconds: 6 * 60 * 60 }).catch(() => false);
      if (claimed) {
        await notifySlack(
          `Para AI outreach: Gmail answered 429 (per-user rate limit) — outreach is standing down until ${until} so the mailbox bucket can recover. Requests stay queued; nothing is lost.`,
        ).catch(() => {});
      }
    }
  }
  const tracked = new Set([
    "AUTH_EXPIRED",
    "OUTREACH_NO_EMAIL",
    "OUTREACH_CANDIDATE_REPLIED",
    "OUTREACH_CANDIDATE_OFF_MARKET",
    "OUTREACH_CANDIDATE_DO_NOT_CONTACT",
    "OUTREACH_EMAIL_BOUNCED",
    "OUTREACH_THREAD_NOT_FOUND",
    "OUTREACH_DIGEST_NOT_VISIBLE",
    "GMAIL_SEND_UNKNOWN",
    "GMAIL_AUTH_FAILED",
    "OUTREACH_MAILROOM_PARKED",
  ]);
  if (!request?.id) {
    if (tracked.has(code)) {
      await notifySlack(
        `🚨 Para AI outreach: ${code} for a scheduled follow-up. No duplicate email will be attempted; review the outreach ledger.`,
      ).catch(() => {});
    }
    return;
  }
  // A lock race is expected concurrency, not an attempt failure. The request
  // remains eligible for the next tick and no operator action is needed.
  // The two Mailroom refusals below answer an operator action (relief or a
  // draft on a Mailroom conversation); recording them would overwrite a real
  // hold on the request.
  if (
    code === "OUTREACH_BUSY" ||
    code === "OUTREACH_MAILROOM_CLAIM_OPEN" ||
    code === "OUTREACH_DRAFT_UNAVAILABLE_MAILROOM"
  ) return;
  // The Mailroom did not take (or has not yet confirmed) the hand-off. The
  // retry converges on the same outbox key, so it self-heals quietly; a request
  // that stays stuck still gets the 48h/12h deadline pages.
  // A definite Mailroom refusal released the claim (nothing was sent). It
  // retries on the normal throttle, through Gmail if the lane is off; say so
  // once, because a refusal that repeats (a bad recipient) needs a person.
  if (code === "OUTREACH_MAILROOM_REFUSED") {
    const record = await recordOutreachException({
      request,
      code,
      discovery: null,
      stage: error?.outreachStage || "mailroom_delivery",
      retryable: true,
    });
    const escalation = await escalateNearExpiry(request, code, { now });
    // Out of the lane's recipient scope: the lane's problem, not this
    // request's. One line per lane revision replaces the per-request line,
    // and the refusal is recorded for outreach health.
    if (mailroomScopeRefusal(error)) {
      const scope = await noteMailroomRecipientScope({
        source: "match",
        requestId: request?.id || null,
        routedRevision: error?.routedLaneRevision ?? null,
      }).catch(() => null);
      return { ...record, escalation, scope };
    }
    const claimed = await claimOutreachExceptionAlert(`${request.id}:mailroom-refused`).catch(() => false);
    if (claimed) {
      await notifySlack(
        `📭 Para AI outreach: the Mailroom refused ${clean(request.roleName) || "a role"} @ ${clean(request.companyName) || "a company"} for ${displayName(request.candidateName) || "a candidate"} (${clean(error?.cause?.detail || error?.message).slice(0, 120)}). Nothing was sent; it retries every 5 minutes, through Gmail if the Mailroom lane is off.`,
      ).catch(() => false);
    }
    return { ...record, escalation };
  }
  if (code === "OUTREACH_MAILROOM_RETRY") {
    const record = await recordOutreachException({
      request,
      code,
      discovery: null,
      stage: error?.outreachStage || "mailroom_delivery",
      retryable: true,
    });
    const escalation = await escalateNearExpiry(request, code, { now });
    return { ...record, escalation };
  }
  // A blocked match is a human decision, not a system fault: record it durably and
  // alert once, exactly like the missing-email path. Never silent.
  if (HELD_ALERT_CODES.has(code)) {
    const record = await recordOutreachException({
      request,
      code,
      discovery: null,
      stage: error?.outreachStage || null,
      retryable: RECOVERABLE_EXCEPTION_CODES.has(code),
    });
    const escalation = await escalateNearExpiry(request, code, { now });
    const alertClaimed = await claimOutreachExceptionAlert(request.id).catch(() => false);
    if (!alertClaimed) return { ...record, escalation };
    await notifySlack(heldAlertCopy(code, request, error)).catch(() => false);
    return { ...record, escalation };
  }
  if (code === "OUTREACH_NO_EMAIL") {
    const record = await recordOutreachException({
      request,
      code,
      discovery: error?.discovery || null,
      stage: error?.outreachStage || "contact_discovery",
      retryable: true,
    });
    const escalation = await escalateNearExpiry(request, code, { now });
    const alertClaimed = await claimOutreachExceptionAlert(request.id).catch(() => false);
    if (!alertClaimed) return record;
    const copy = missingEmailAlertCopy(request, error?.discovery);
    // Slack-only by David's order (2026-08-18): the old Gmail fallback emailed
    // the same contended mailbox this alert exists to protect. A failed Slack
    // post releases the claim below, so delivery is retried next tick, and the
    // blocked candidate stays durable in KV either way.
    const notified = await notifySlack(copy.slack).catch(() => false);
    if (!notified) {
      await releaseOutreachExceptionAlert(request.id).catch(() => {});
    }
    return { ...record, notified, escalation };
  }
  const record = await recordOutreachException({
    request,
    code,
    discovery: null,
    stage: error?.outreachStage || null,
    retryable: retryableFailure(code, error?.outreachStage),
  });
  const escalation = await escalateNearExpiry(request, code, { now });
  // AUTH_EXPIRED alerting is owned by the global auth latch. It deduplicates
  // the outage across all requests and carries the recapture runbook.
  if (code === "AUTH_EXPIRED") return { ...record, escalation };
  await notifySlack(
    `🚨 Para AI outreach: ${code} for ${request?.id || "scheduled follow-up"}. No duplicate email will be attempted; review the outreach ledger.`,
  ).catch(() => {});
  return { ...record, escalation };
}

// Finish Mailroom sends that were accepted but still queued when their tick
// ended (the dispatch window was closed, or a brake held them). Only the
// Mailroom's status is read; Paraform is touched only to write the reached-out
// marker once the email has actually gone. A parked row is recorded as
// uncertain and held for a human, exactly like an unreconcilable Gmail send.
// Paraform's reached-out marker for a teammate's request that was emailed
// while its row was out of sight (a queued Mailroom send that went out on a
// tick without the teammates' read) or whose marker write failed. Runs only
// on ticks that read teammates; at most three tries per request. David's own
// requests are not touched here.
const TEAMMATE_MARK_MAX_ATTEMPTS = 3;
export async function retryTeammateReachedOutMarks({
  history = [],
  states = [],
  markImpl = markRequestReachedOut,
  lockImpl = acquireOutreachLock,
  unlockImpl = releaseOutreachLock,
  getStateImpl = getOutreachState,
  saveStateImpl = saveOutreachState,
  limit = 3,
} = {}) {
  const rows = new Map((history || []).map((request) => [request.id, request]));
  const results = [];
  for (const listed of states || []) {
    if (results.length >= limit) break;
    const pending = listed?.reachedOutMarkPending;
    if (!pending?.teammate || Number(pending.attempts || 0) >= TEAMMATE_MARK_MAX_ATTEMPTS) continue;
    const row = rows.get(clean(pending.requestId));
    if (!row || row.ownRequest !== false) continue;
    const lockToken = await lockImpl(listed.candidateUserId).catch(() => null);
    if (!lockToken) continue;
    try {
      let state = await getStateImpl(listed.candidateUserId);
      if (clean(state?.reachedOutMarkPending?.requestId) !== row.id) continue;
      const attempts = Number(state.reachedOutMarkPending.attempts || 0);
      state = await saveStateImpl({ ...state, reachedOutMarkPending: null }, state.revision);
      if (!REQUEST_STATUSES.has(lower(row.status))) {
        results.push({ requestId: row.id, action: "closed" });
        continue;
      }
      state = await markImpl(state, row);
      if (clean(state?.reachedOutMarkPending?.requestId) === row.id) {
        await saveStateImpl({
          ...state,
          reachedOutMarkPending: { ...state.reachedOutMarkPending, teammate: true, attempts: attempts + 1 },
        }, state.revision).catch(() => null);
        results.push({ requestId: row.id, action: "mark_failed" });
      } else {
        results.push({ requestId: row.id, action: "marked" });
      }
    } catch (error) {
      results.push({ requestId: row.id, action: "error", code: clean(error?.code || "MARK_RETRY_FAILED") });
    } finally {
      await unlockImpl(listed.candidateUserId, lockToken).catch(() => {});
    }
  }
  return results;
}

// The same marker for David's own requests (2026-11-27). The send path writes it
// once, inside the lanes' shared pace cap, and a refused write was never tried
// again, so people we had emailed stayed unticked on Paraform. This works from
// the send records, so older misses are picked up too. A row Paraform already
// shows as reached out is only recorded (no Paraform call). Otherwise the one
// write is made and a later tick's own read confirms it, with no read-back here.
const OWN_MARK_MAX_ATTEMPTS = 3;
// The expired lane shares the pace cap and runs next, and the worker call has
// its own time limit: few writes, and none late in a tick.
const OWN_MARK_LATE_MS = 60_000;
const OWN_MARK_MAX_VERIFIED = 10;
export async function retryOwnReachedOutMarks({
  history = [],
  states = [],
  writeImpl = writeReachedOut,
  lockImpl = acquireOutreachLock,
  unlockImpl = releaseOutreachLock,
  getStateImpl = getOutreachState,
  saveStateImpl = saveOutreachState,
  statusImpl = readMailroomOutreachStatus,
  sentThisTick = [],
  startedAt = null,
  limit = 2,
  env = process.env,
} = {}) {
  if (lower(env.PARAAI_REACHED_OUT_RETRY) === "off") return [];
  const late = startedAt != null && Date.now() - startedAt > OWN_MARK_LATE_MS;
  // Sent this tick: this read is older than the send path's own write.
  const justSent = new Set(sentThisTick);
  const rows = new Map((history || [])
    .filter((row) => row.ownRequest !== false && !row.synthetic && REQUEST_STATUSES.has(lower(row.status)))
    .map((row) => [row.id, row]));
  const needsMark = (record) => Boolean(
    record?.sentAt && !record.reachedOutMarkedAt && !record.reachedOutVerifiedAt
      && !record.reachedOutBounced,
  );
  // Writable: tries left and no known bounce.
  const writable = (state, record) => (
    !state.bounce && Number(record.reachedOutRetries || 0) < OWN_MARK_MAX_ATTEMPTS
  );
  const results = [];
  let writes = 0;
  let verified = 0;
  for (const listed of states || []) {
    for (const [requestId, listedRecord] of Object.entries(listed?.matches || {})) {
      const row = rows.get(requestId);
      if (!row || !needsMark(listedRecord) || justSent.has(requestId)) continue;
      if (row.reachedOut && verified >= OWN_MARK_MAX_VERIFIED) continue;
      if (!row.reachedOut && (late || writes >= limit || !writable(listed, listedRecord))) continue;
      const lockToken = await lockImpl(listed.candidateUserId).catch(() => null);
      if (!lockToken) continue;
      try {
        const state = await getStateImpl(listed.candidateUserId);
        const record = state?.matches?.[requestId];
        if (!needsMark(record)) continue;
        const patched = (patch) => ({
          ...state,
          matches: { ...state.matches, [requestId]: { ...record, ...patch } },
        });
        const save = (patch, event) => saveStateImpl(appendOutreachJournal({
          ...patched(patch),
          ...(clean(state.reachedOutMarkPending?.requestId) === requestId
            ? { reachedOutMarkPending: null } : {}),
        }, event, { requestId }), state.revision);
        if (row.reachedOut) {
          await save({ reachedOutVerifiedAt: new Date().toISOString() }, "paraform_reached_out_already_visible");
          verified += 1;
          results.push({ requestId, action: "verified" });
          continue;
        }
        if (!writable(state, record)) continue;
        // A bounced email never reached them, and the person-wide bounce is
        // cleared once they have a new address: ask about this very send.
        const dedupeKey = clean(state.outbox?.[`match:${requestId}`]?.mailroomDedupeKey);
        if (dedupeKey) {
          const status = await statusImpl(dedupeKey).catch(() => null);
          if (!status) continue;
          if (mailroomBounceFromStatus(status)) {
            await save({ reachedOutBounced: true }, "paraform_reached_out_skipped_bounce");
            results.push({ requestId, action: "bounced" });
            continue;
          }
        }
        const tries = Number(record.reachedOutRetries || 0) + 1;
        writes += 1;
        // The try is saved before the write, so a refused or killed call can
        // never repeat without end.
        const claimed = await save({ reachedOutRetries: tries }, "paraform_reached_out_retried");
        try {
          await writeImpl(requestId);
        } catch (error) {
          const code = clean(error?.code || "MARK_RETRY_FAILED");
          // Our own pace cap refuses before anything is sent: no try spent.
          if (code === REQUEST_LANE_RATE_LIMITED_CODE) {
            await saveStateImpl({
              ...claimed,
              matches: { ...claimed.matches, [requestId]: { ...record, reachedOutRetries: tries - 1 } },
            }, claimed.revision);
            results.push({ requestId, action: "deferred", code });
            return results;
          }
          results.push({ requestId, action: "mark_failed", code });
          if (stopsTheTick(error)) return results;
          continue;
        }
        results.push({ requestId, action: "written" });
      } catch (error) {
        results.push({ requestId, action: "error", code: clean(error?.code || "MARK_RETRY_FAILED") });
      } finally {
        await unlockImpl(listed.candidateUserId, lockToken).catch(() => {});
      }
    }
  }
  return results;
}

export async function reconcileQueuedMailroomMatches({
  history = [],
  states = [],
  config = outreachConfig(),
  statusImpl = readMailroomOutreachStatus,
  reachedOutImpl = markRequestReachedOut,
  failureImpl = handleOutreachFailure,
  limit = 10,
  now = Date.now(),
} = {}) {
  const requests = new Map((history || []).map((request) => [request.id, request]));
  const results = [];
  for (const listed of states || []) {
    for (const [key, record] of Object.entries(listed?.outbox || {})) {
      if (results.length >= limit) return results;
      if (
        !key.startsWith("match:") ||
        record?.status !== "queued" ||
        record?.transport !== "mailroom-sendgrid" ||
        !clean(record?.mailroomDedupeKey)
      ) continue;
      const requestId = clean(record.requestId) || key.slice("match:".length);
      const status = await statusImpl(record.mailroomDedupeKey).catch(() => null);
      const mailroomState = lower(status?.state);
      if (!status?.found || !["sent", "review", "dead"].includes(mailroomState)) {
        results.push({ action: "queued", requestId, mailroomState: mailroomState || null, reconciled: true });
        continue;
      }
      const lockToken = await acquireOutreachLock(listed.candidateUserId).catch(() => null);
      if (!lockToken) continue;
      try {
        let state = await getOutreachState(listed.candidateUserId);
        const current = state?.outbox?.[key];
        if (!state) continue;
        if (current?.status !== "queued") continue;
        const snapshot = current.pendingDelivery || {};
        const request = requests.get(requestId) || {
          id: requestId,
          candidateUserId: listed.candidateUserId,
          candidateName: state.candidateName,
          roleId: snapshot.roleId || null,
          roleName: snapshot.roleName || null,
          companyName: snapshot.companyName || null,
          reachedOut: false,
          status: null,
          ...(snapshot.ownRequest === false
            ? {
              ownRequest: false,
              recruiterKey: snapshot.recruiterKey || null,
              createdAt: snapshot.requestCreatedAt || null,
            }
            : {}),
        };
        if (mailroomState !== "sent") {
          const error = new Error(`Mailroom parked the queued send (${mailroomState})`);
          error.code = "OUTREACH_MAILROOM_PARKED";
          error.outreachStage = "mailroom_delivery";
          await saveUncertainOutbox(state, key, current.messageId, error, {
            transport: "mailroom-sendgrid",
          });
          await failureImpl(error, request, { config, now }).catch(() => {});
          results.push({ action: "error", requestId, code: error.code, reconciled: true });
          continue;
        }
        const providerMessageId = clean(status.provider_message_id) || null;
        const sent = {
          id: providerMessageId,
          providerMessageId,
          rfc822MessageId: clean(status.rfc822_message_id) || null,
          mailroomRowId: status.id ?? current.mailroomRowId ?? null,
          dedupeKey: current.mailroomDedupeKey,
          threadId: null,
        };
        state = await saveOutreachState(planDeliveredMatch(state, {
          request,
          ordinal: Number(snapshot.ordinal) || 1,
          roleUrl: snapshot.roleUrl || null,
          digest: snapshot.digestId
            ? { digestId: snapshot.digestId, digestUrl: snapshot.digestUrl }
            : null,
          copy: { subject: snapshot.copySubject || null, variant: snapshot.copyVariant || null },
          sent,
          sentAt: clean(status.sent_at) || new Date(now).toISOString(),
          messageId: current.messageId,
          deliveryMode: snapshot.deliveryMode || "digest",
          transport: "mailroom-sendgrid",
          mailroom: {
            start: snapshot.conversationStart === true,
            messageId: sent.rfc822MessageId,
            dedupeKey: sent.dedupeKey,
            subject: snapshot.copySubject || null,
          },
        }), state.revision);
        await resolveOutreachException(requestId, { resolution: "sent" }).catch(() => {});
        // Paraform's marker is only written for a request that is still open.
        if (requests.has(requestId) && REQUEST_STATUSES.has(lower(request.status))) {
          state = await reachedOutImpl(state, request);
        } else if (!requests.has(requestId) && snapshot.ownRequest === false) {
          // A teammate's row is only in the history on a teammates' read, so
          // the marker waits for the next one (retryTeammateReachedOutMarks).
          state = await saveOutreachState(appendOutreachJournal({
            ...state,
            reachedOutMarkPending: { requestId, errorCode: "TEAMMATE_ROW_UNSEEN", teammate: true, attempts: 0 },
          }, "paraform_reached_out_pending", { requestId }), state.revision).catch(() => state);
        }
        results.push({ action: "sent", requestId, reconciled: true, transport: "mailroom-sendgrid" });
      } catch (error) {
        // One bad row must not hide the rest; it is retried next tick.
        results.push({
          action: "error",
          requestId,
          code: clean(error?.code || "OUTREACH_RECONCILE_FAILED"),
          reconciled: true,
        });
      } finally {
        await releaseOutreachLock(listed.candidateUserId, lockToken).catch(() => {});
      }
    }
  }
  return results;
}

// Every tick logs one line (outcome, counts and error codes only), and a tick
// that could not work still checks whether requests have waited too long.
export async function runOutreachTick({ logImpl = console.log, ...options } = {}) {
  const startedAt = Date.now();
  try {
    const result = await runOutreachTickOnce(options);
    if (tickBlocked(result.reason)) {
      await alertStall(await getOutreachWatch().catch(() => null), {
        now: options.now ?? startedAt,
        reason: result.reason,
        claimImpl: claimOutreachExceptionAlert,
        releaseImpl: releaseOutreachExceptionAlert,
        notifyImpl: options.stallNotifyImpl || notifySlack,
      }).catch(() => false);
    }
    logImpl(tickLogLine(result, { durationMs: Date.now() - startedAt }));
    return result;
  } catch (error) {
    logImpl(tickLogLine(null, { error, durationMs: Date.now() - startedAt }));
    throw error;
  }
}

async function runOutreachTickOnce({
  config = outreachConfig(),
  now = Date.now(),
  pauseState = () => paraformBackgroundPauseState("paraaiRequestLanes"),
  historyImpl = () => readSubmissionRequestHistoryWithScope({ teammates: "due" }),
  replyPassImpl = runReplyPassStep,
  teammatesPausedImpl = teammateWritesPaused,
  recordScopeImpl = recordLastOutreachScope,
  recordPendingImpl = recordPendingSnapshot,
  protectedScanImpl = scanProtectedNotes,
  protectedWatchImpl = watchUnsentProtectedSubs,
  protectedMatchRecordImpl = recordProtectedMatch,
  protectedLookupImpl = runProtectedLookups,
  protectedLookupsReadImpl = getProtectedLookupsSafe,
  protectedPicksReadImpl = getProtectedPicks,
  protectedPicksPruneImpl = pruneProtectedPicks,
  ownMarksImpl = retryOwnReachedOutMarks,
  processImpl = processMatchRequest,
  stallNotifyImpl = notifySlack,
  listStatesImpl = listOutreachStates,
  getStatesByIdsImpl = getOutreachStatesByIds,
} = {}) {
  const tickStartedAt = Date.now();
  if (!outreachExecutionEnabled(config)) {
    return {
      enabled: false,
      processed: 0,
      reason: "outreach_gates_closed",
    };
  }
  // This lane and expired-match actioning answer to their own brake
  // (2026-09-25), in both worker states. Unreadable fails closed, like every
  // other background brake.
  const lanePause = await pauseState().catch(() => ({ paused: true }));
  if (lanePause?.paused) return { enabled: true, processed: 0, reason: "request_lanes_paused" };
  // Self-throttle (2026-09-26 incident): a cooldown already armed by a 429/401
  // blocks every Paraform call this lane would make, so never even enter the
  // tick — and while cooling down, offer the rate-limited identity check its
  // one chance to prove or disprove a dead session (request-lane-throttle.mjs).
  const cooldown = await requestLaneCooldownStatus().catch(() => ({ active: false }));
  if (cooldown.active) {
    if (cooldown.reason === "401") {
      await requestLaneAuthStatus().catch(() => {});
    }
    return {
      enabled: true,
      processed: 0,
      reason: "request_lane_cooldown",
      until: cooldown.untilMs || null,
    };
  }
  // Moves the lane's Paraform work off the worker's 5s tick onto a 1-5 minute
  // cadence (default 2 min, PARAAI_REQUEST_LANE_CADENCE_SECONDS). The worker
  // itself keeps ticking fast for its non-Paraform bookkeeping.
  const cadenceAdmitted = await acquireRequestLaneCadenceSlot({ lane: "outreach" }).catch(() => false);
  if (!cadenceAdmitted) return { enabled: true, processed: 0, reason: "request_lane_cadence_not_due" };
  const pollToken = await acquireOutreachPollSlot({ ttlSeconds: config.pollLockSeconds });
  if (!pollToken) return { enabled: true, processed: 0, reason: "poll_not_due" };
  // Gmail-429 breaker (2026-08-10): while armed, run no Gmail work at all.
  // Requests stay eligible and are picked up when the breaker expires; without
  // this, the pass itself kept the mailbox's per-user bucket exhausted 24/7.
  const gmailBackoffUntil = await getGmailBackoff().catch(() => null);
  if (gmailBackoffUntil) {
    await releaseOutreachPollSlot(pollToken).catch(() => {});
    return { enabled: true, processed: 0, reason: "gmail_rate_limited", until: gmailBackoffUntil };
  }
  try {
    const [historyRead, listedStates, exceptions] = await Promise.all([
      historyImpl(),
      listStatesImpl(),
      listOutreachExceptions(),
    ]);
    // Rating-protected sub notes (2026-11-04): read new ones from Gmail at
    // most every five minutes, then mark the rows of this read they name. A
    // failed scan only means no protected sub is admitted this tick.
    const protectedScan = config.protectedNotBeforeMs != null
      ? await protectedScanImpl({ mailbox: config.mailbox, now, notifyImpl: notifySlack, windowMs: config.protectedWindowMs })
        .catch((error) => ({ subs: null, error: clean(error?.code || error?.message).slice(0, 120) || "scan_failed" }))
      : null;
    // Paraform's own rows, before any protected-sub row is added below.
    const readHistory = attachProtectedSubs(
      Array.isArray(historyRead) ? historyRead : historyRead.requests,
      protectedScan?.subs,
    );
    const scope = Array.isArray(historyRead) ? null : historyRead.scope;
    await recordScopeImpl(scope, { now }).catch(() => {});
    // A copy of the pending requests of this read, for readers that must not
    // call Paraform (pending-snapshot.mjs; the CRM Call List). Best effort:
    // it changes nothing the tick does next.
    await Promise.resolve()
      .then(() => recordPendingImpl(
        Array.isArray(historyRead) ? historyRead : historyRead.requests,
        { teammatesRead: scope?.teammatesRead === true, now },
      ))
      .catch(() => {});
    const protectedMatch = protectedScan?.scanned && protectedScan.subs
      ? protectedSubMatch({ subs: protectedScan.subs, history: readHistory, config, now })
      : null;
    if (protectedMatch) await protectedMatchRecordImpl(protectedMatch).catch(() => {});
    // Protected requests are not in that read (measured 2026-11-04), so the
    // note names the person (outreach-protected-lookup.mjs): each note looked
    // up and resolved becomes a row of this tick. New lookups run after the
    // sends, below. An unreadable lookup store only means no rows.
    const readIds = new Set(readHistory.map((request) => request.id));
    const storedLookups = protectedScan?.subs?.size ? await protectedLookupsReadImpl() : {};
    // Staff picks (2026-11-06, protected-subs.html): a "send" pick is a row
    // for the person picked, a "skip" pick no row. An unreadable picks store
    // makes NO protected rows this tick, not rows without picks: a note a
    // person skipped must never send because one read failed. The lookups
    // and the unsent watch below sit that tick out too (2026-11-06 review):
    // without picks they would re-look decided notes and page skipped ones.
    const protectedPicks = protectedScan?.subs?.size
      ? await protectedPicksReadImpl().catch(() => null)
      : {};
    const picksUnreadable = protectedPicks == null;
    const picks = protectedPicks || {};
    // Hydrate states for any pending candidate or active protected-sub candidate
    // that fell past the top-500 recency cap in listOutreachStates() (2026-12-17).
    const missingIds = missingStateCandidateIds({
      readHistory,
      subs: protectedScan?.subs,
      lookups: storedLookups,
      picks,
      states: listedStates,
      now,
      windowMs: config.protectedWindowMs,
    });
    const extraStates = missingIds.length
      ? await getStatesByIdsImpl(missingIds)
      : [];
    const states = mergeStatesByCandidate(listedStates, extraStates);
    const protectedRows = protectedScan?.subs?.size && !picksUnreadable
      ? syntheticProtectedRequests({
        subs: protectedScan.subs,
        lookups: storedLookups,
        picks,
        historyIds: readIds,
        notBeforeMs: config.protectedSendFromMs ?? config.protectedNotBeforeMs,
        windowMs: config.protectedWindowMs,
        skip: config.protectedSkip,
        states,
        now,
      })
      : [];
    const pickedRows = protectedRows.filter((request) => request.protectedSub?.via === "staff_pick").length;
    // Picks for notes no longer stored (or two windows old) go, with the scan.
    if (protectedScan?.scanned && !picksUnreadable) {
      const stalePicks = staleProtectedPicks({ picks, subs: protectedScan.subs, now, windowMs: config.protectedWindowMs });
      if (stalePicks.length) await protectedPicksPruneImpl(stalePicks).catch(() => {});
    }
    const history = protectedRows.length ? [...readHistory, ...protectedRows] : readHistory;
    const visibleRequestIds = new Set(history.map((request) => request.id));
    const teammatesPaused = history.some((request) => request.ownRequest === false)
      ? await teammatesPausedImpl().catch(() => true)
      : false;
    const candidatesWithNewMatch = new Set();
    // Queued Mailroom sends first: cheap status reads, no batch slot.
    const results = await reconcileQueuedMailroomMatches({ history, states, config, now })
      .catch(() => []);
    const teammateMarks = scope?.teammatesRead
      ? await retryTeammateReachedOutMarks({
        history,
        states: mergeStatesByCandidate(await listStatesImpl().catch(() => listedStates), extraStates),
      })
        .catch(() => [])
      : [];
    // A row of Paraform's own read that a note names, whose note staff
    // skipped (or picked someone else for), is not worked this tick
    // (2026-11-06 second review); the send path re-reads the pick anyway.
    const pickAllows = (request) => request.synthetic || !request.protectedSub
      || (!picksUnreadable && protectedPickStillSends(request, picks[request.id] ?? null));
    const eligibleRequests = eligibleNewRequests(history, config, states, exceptions, { now })
      .filter(pickAllows);
    // An unreadable watch record only costs this tick its memory of unrecorded
    // outcomes; it is not written back, so nothing stored is lost.
    const watch = await getOutreachWatch().catch(() => undefined);
    const tried = lastTriedAt(exceptions, watch);
    const teammateEligibleCount = eligibleRequests.filter((request) => request.ownRequest === false).length;
    const failedPeople = new Set();
    for (const request of outreachBatch(
      eligibleRequests,
      { teammatesPaused, batchSize: config.batchSize, tried, settled: settledIds(watch) },
    )) {
      // Their older request just failed: a newer one must not go out ahead of it.
      if (failedPeople.has(request.candidateUserId)) continue;
      candidatesWithNewMatch.add(request.candidateUserId);
      try {
        const result = await processImpl(request, history, { mode: "send", config });
        results.push({
          action: result.action,
          requestId: request.id,
          ...(request.ownRequest === false ? { teammate: true } : {}),
          ...(result.autoRecoveredNoDigest
            ? { deliveryMode: result.deliveryMode, autoRecoveredNoDigest: true }
            : {}),
        });
      } catch (error) {
        if (request.ownRequest === false && teammateWriteRefused(error)) {
          await pauseTeammateWrites(error, request).catch(() => {});
        }
        await handleOutreachFailure(error, request, { config, now }).catch(() => {});
        if (request.candidateUserId) failedPeople.add(request.candidateUserId);
        results.push({
          action: "error",
          requestId: request.id,
          code: clean(error?.code || "OUTREACH_FAILED"),
          ...(request.ownRequest === false ? { teammate: true } : {}),
        });
      }
    }

    // What is still waiting after this tick's sends, and whether that has gone
    // on too long. Its own failure never touches the tick.
    const queue = {
      eligible: eligibleRequests.length,
      retrying: eligibleRequests.filter((request) => tried.has(request.id)).length,
    };
    try {
      const next = nextWatch(watch, {
        waiting: eligibleNewRequests(history, config, states, laneFaultsDropped(exceptions), { now })
          .filter((request) => pickAllows(request) && !(teammatesPaused && request.ownRequest === false)),
        exceptions,
        results,
        teammatesRead: scope?.teammatesRead === true,
        now,
      });
      queue.waiting = next.waiting;
      queue.waitingMinutes = next.waitingSince
        ? Math.max(0, Math.round((now - Date.parse(next.waitingSince)) / 60_000))
        : 0;
      if (watch !== undefined) await saveOutreachWatch(next);
      queue.stallAlerted = await alertStall(next, {
        now,
        codes: codeCounts(results),
        claimImpl: claimOutreachExceptionAlert,
        releaseImpl: releaseOutreachExceptionAlert,
        notifyImpl: stallNotifyImpl,
      });
    } catch { /* the next tick looks again */ }

    // A teammate's new send never takes a slot David's due nudges need.
    // Settled no-ops (already emailed or re-picked) never take a follow-up slot either.
    const remaining = Math.max(
      0,
      config.batchSize - results.filter((result) => (
        !result.reconciled &&
        !result.teammate &&
        result.action !== "existing" &&
        result.action !== "protected_pick_changed"
      )).length,
    );
    if (remaining > 0) {
      const refreshedStates = mergeStatesByCandidate(await listStatesImpl(), extraStates);
      const closedRequests = closedRequestStatuses(history);
      const isClosed = (state) => closedRequests.has(clean(state.followup.ownerMatchId));
      // A Mailroom nudge only goes out inside the Mailroom's send window; while
      // it is closed those nudges must not take the slots Gmail nudges can use.
      const mailroomWindowOpen = mailroomDispatchWindowOpen(new Date(now));
      const waitsForWindow = (state) => (
        !mailroomWindowOpen && !state.threadId && Boolean(state.mailroomConversation) && !isClosed(state)
      );
      const dueAll = refreshedStates
        .filter((state) => (
          state?.followup &&
          finiteDate(state.followup.dueAt) <= now &&
          !(finiteDate(state.followup.contactRetryAt) > now) &&
          !candidatesWithNewMatch.has(state.candidateUserId) &&
          !waitsForWindow(state) &&
          !teammateNudgeUnseen(state, visibleRequestIds)
        ))
        .sort((left, right) => finiteDate(left.followup.dueAt) - finiteDate(right.followup.dueAt));
      // Cancelling a closed request's nudge sends nothing, so it does not spend
      // a batch slot that an open request's follow-up could use.
      const due = [
        ...dueAll.filter(isClosed),
        ...dueAll.filter((state) => !isClosed(state)).slice(0, remaining),
      ];
      for (const state of due) {
        try {
          const result = await processDueFollowup(state.candidateUserId, {
            config,
            now,
            closedRequests,
            visibleRequestIds,
          });
          results.push({ action: result.action, followup: true });
        } catch (error) {
          await handleOutreachFailure(error, null, { config }).catch(() => {});
          results.push({ action: "error", followup: true, code: clean(error?.code || "OUTREACH_FAILED") });
        }
      }
    }
    // A lost match must never be quieter than a blocked one, and an exception must
    // not outlive its request (2026-07-29 incident).
    const sweep = await sweepStaleOutreachExceptions({
      history: readHistory,
      states,
      exceptions,
    }).catch(() => ({ expiredUnsent: [], closed: [] }));
    // Deadline warnings for everything still pending and un-emailed, including
    // the held requests the failure path can never reach (2026-07-31 incident).
    // Deliberately separate from the sweep above and separately guarded: these
    // two answer different questions, and one failing must not silence the other.
    const expiry = await sweepExpiryEscalations({
      history: readHistory,
      states,
      exceptions,
      // history/states were read before this tick sent anything, so anything
      // delivered just now has to be excluded explicitly or it gets warned about.
      sentThisTick: results
        .filter((result) => result.action === "sent" && result.requestId)
        .map((result) => result.requestId),
      now,
      config,
    }).catch(() => ({ escalated: [] }));
    // At most one new protected-sub lookup, with the scan (every five minutes)
    // and after the sends, so it never takes the pace cap from them.
    const protectedLookup = protectedScan?.scanned && protectedScan.subs?.size && !picksUnreadable
      ? await protectedLookupImpl({
        subs: protectedScan.subs,
        historyIds: readIds,
        notBeforeMs: config.protectedSendFromMs ?? config.protectedNotBeforeMs,
        now,
        trpcGetImpl: trpcGet,
        backfill: config.protectedLookupBackfill,
        maxLookups: config.protectedMaxLookups,
        firstFromMs: config.protectedNotBeforeMs,
        windowMs: config.protectedWindowMs,
        skip: config.protectedSkip,
        picks,
      }).catch((error) => ({ lookups: storedLookups, error: clean(error?.code || error?.message).slice(0, 120) || "lookup_failed" }))
      : null;
    // A protected sub nobody emailed an hour after its note pages once, with
    // the reason this read shows (2026-11-04).
    // It runs with the scan, every five minutes, on the states read at the
    // top of this tick plus what this tick just sent.
    const watchLookups = protectedLookup?.lookups || storedLookups;
    const watchMissingIds = protectedScan?.scanned && protectedScan.subs && !picksUnreadable
      ? missingStateCandidateIds({
        subs: protectedScan.subs,
        lookups: watchLookups,
        picks,
        states,
        now,
        windowMs: config.protectedWindowMs,
      })
      : [];
    const watchStates = watchMissingIds.length
      ? mergeStatesByCandidate(states, await getStatesByIdsImpl(watchMissingIds))
      : states;
    const protectedUnsent = protectedScan?.scanned && protectedScan.subs && !picksUnreadable
      ? await protectedWatchImpl({
        subs: protectedScan.subs,
        history,
        states: watchStates,
        sentThisTick: results
          .filter((result) => result.action === "sent" && result.requestId)
          .map((result) => result.requestId),
        exceptions,
        lookups: watchLookups,
        picks,
        notBeforeMs: config.protectedNotBeforeMs,
        skip: config.protectedSkip,
        sendFromMs: config.protectedSendFromMs ?? config.protectedNotBeforeMs,
        now,
        notifyImpl: notifySlack,
      }).catch(() => [])
      : [];
    // Reply auto-pass (David, 2026-09-29): pass the pending requests whose
    // candidate said no, is off the market, or asked not to be contacted. It
    // runs last, under this tick's brake, cadence and Gmail breaker, and its
    // own failure never fails the tick (outreach-reply-pass.mjs).
    // Never a protected-sub row: a pass would dismiss Paraform staff's request.
    const replyPass = await replyPassImpl({
      history: readHistory,
      states: mergeStatesByCandidate(await listStatesImpl().catch(() => listedStates), extraStates),
      config,
      now,
      assessImpl: assessOutreachThread,
      assessmentPatchImpl: assessmentPatch,
      startedAt: tickStartedAt,
    }).catch((error) => ({
      enabled: true,
      error: clean(error?.code || error?.message).slice(0, 120) || "reply_pass_failed",
    }));
    // Last, so a missed tick-box never takes pace from a send or a pass.
    const ownMarks = await ownMarksImpl({
      history: readHistory,
      states: await listStatesImpl()
        .then((rows) => mergeStatesByCandidate(rows, extraStates))
        .catch(() => []),
      sentThisTick: results.map((result) => result.requestId).filter(Boolean),
      startedAt: tickStartedAt,
    }).catch(() => []);
    return {
      enabled: true,
      processed: results.filter((result) => result.action === "sent").length,
      queue,
      results,
      replyPass,
      ownMarks,
      expiredUnsent: sweep.expiredUnsent,
      closedStaleExceptions: sweep.closed,
      expiryEscalations: expiry.escalated,
      // Non-zero means Paraform's digest API contradicted itself this tick and
      // we routed around it. It costs nobody a placement, so it does not page,
      // but a rising count is the signal to take back to the vendor.
      autoRecoveredNoDigest: results.filter((result) => result.autoRecoveredNoDigest).length,
      // Whose requests this read covered (2026-10-12), and whether teammates'
      // are sitting out after a Paraform refusal.
      scope,
      teammatesPaused,
      teammateMarks,
      ...(protectedScan ? {
        protectedSubs: {
          scanned: protectedScan.scanned === true,
          known: protectedScan.subs?.size ?? null,
          added: protectedScan.added?.length || 0,
          unparsed: protectedScan.unparsed?.length || 0,
          unsentAlerts: protectedUnsent.length,
          ...(protectedMatch ? {
            inRead: protectedMatch.inRead,
            missing: protectedMatch.missing,
            admissible: protectedMatch.admissible,
          } : {}),
          rows: protectedRows.length,
          ...(pickedRows ? { pickedRows } : {}),
          ...(picksUnreadable ? { picksError: "picks_store_unreadable" } : {}),
          ...(protectedLookup ? {
            looked: protectedLookup.looked || 0,
            ...(protectedLookup.stopped ? { lookupStopped: protectedLookup.stopped } : {}),
            ...(protectedLookup.error ? { lookupError: protectedLookup.error } : {}),
          } : {}),
          ...(protectedScan.error ? { error: protectedScan.error } : {}),
        },
      } : {}),
    };
    if (scope?.teammatesRead) {
      await recordLastTeammateTick({
        at: new Date(now).toISOString(),
        eligibleTeammates: teammateEligibleCount,
        teammatesPaused,
        results: results.slice(0, 20).map((result) => ({
          action: result.action || null,
          code: result.code || null,
          requestId: result.requestId || null,
          teammate: result.teammate === true,
          ...(result.followup ? { followup: true } : {}),
          ...(result.reconciled ? { reconciled: true } : {}),
        })),
        teammateMarks,
      }).catch(() => {});
    }
  } catch (error) {
    // The FIRST Paraform call this tick (very often the history read above,
    // exactly the 2026-09-26 incident's failure point) hit a 429/401 and
    // armed the cooldown itself. Stop cleanly here — no alert, no per-item
    // noise — rather than let this surface as a generic worker failure.
    if (error?.code === REQUEST_LANE_COOLDOWN_CODE) {
      return {
        enabled: true,
        processed: 0,
        reason: "request_lane_cooldown",
        until: error.until || null,
      };
    }
    // Same clean stop for the shared per-minute pace cap (PR 234 final
    // review): the very first Paraform call of a tick can find the bucket
    // already spent by the other lane or a prior tick's tail, with no 429/401
    // at all. Never a generic worker failure either.
    if (error?.code === REQUEST_LANE_RATE_LIMITED_CODE) {
      return {
        enabled: true,
        processed: 0,
        reason: "request_lane_rate_limited",
      };
    }
    throw error;
  } finally {
    await releaseOutreachPollSlot(pollToken).catch(() => {});
  }
}

// THE 2026-07-26 BACKLOG. Every request parked by the old block-on-any-reply rule
// is re-judged under the intent rule. This reports and latches verdicts; it never
// sends. releaseHeldOutreach does the sending, and only after this has run.
export async function reviewHeldOutreach({
  config = outreachConfig(),
  limit = 50,
  requestId: onlyRequestId = null,
  assessImpl = assessOutreachThread,
} = {}) {
  const [history, exceptions] = await Promise.all([
    readSubmissionRequestHistory(),
    listOutreachExceptions(500),
  ]);
  const target = clean(onlyRequestId) || null;
  const held = (exceptions || [])
    .filter((row) => (
      row?.status === "open" &&
      HUMAN_HELD_EXCEPTION_CODES.has(clean(row?.code)) &&
      (!target || clean(row?.requestId) === target)
    ))
    .slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
  const rows = [];
  for (const record of held) {
    const requestId = clean(record.requestId);
    const request = (history || []).find((row) => row.id === requestId) || null;
    const row = {
      requestId,
      candidateName: clean(record.candidateName || request?.candidateName),
      roleName: clean(record.roleName || request?.roleName),
      companyName: clean(record.companyName || request?.companyName),
      heldCode: clean(record.code),
      heldSince: clean(record.firstSeenAt) || null,
      verdict: null,
      reason: null,
      source: null,
      wouldSend: false,
      blockedBy: null,
    };
    if (!request) {
      // Withdrawn, filled, or already reached out elsewhere — nothing to release.
      row.blockedBy = "REQUEST_NO_LONGER_PENDING";
      rows.push(row);
      continue;
    }
    // Presence in the history is NOT the same as still being open: the history
    // carries submitted, dismissed, and expired rows too. Without this check a
    // release would email an interview request for a role the candidate has
    // already been submitted to — one of the two held records on 2026-07-29 was
    // exactly that shape.
    if (!REQUEST_STATUSES.has(request.status)) {
      row.requestStatus = request.status;
      row.blockedBy = "REQUEST_NO_LONGER_PENDING";
      rows.push(row);
      continue;
    }
    row.requestStatus = request.status;
    row.expiresAt = new Date(requestExpiresAtMs(request)).toISOString();
    const candidateUserId = clean(record.candidateUserId || request.candidateUserId);
    const state = candidateUserId
      ? await getOutreachState(candidateUserId).catch(() => null)
      : null;
    // A latched decline outranks the intent verdict and must be checked BEFORE
    // the no-thread shortcut below. Intent answers "still on the market", and a
    // candidate who declined one role almost always still is — so without this
    // the review would report OPEN, releaseHeldOutreach would send, and the
    // decline memory would be undone by the very tool meant to review it.
    const latchedDecline = roleDeclined(state, request.roleId);
    if (latchedDecline) {
      row.verdict = INTENT_OPEN;
      row.reason = "candidate declined this specific role";
      row.source = "role_decline";
      row.blockedBy = "OUTREACH_ROLE_DECLINED";
      row.declinedAt = clean(latchedDecline.declinedAt) || null;
      row.wouldSend = false;
      rows.push(row);
      continue;
    }
    if (!state?.threadId) {
      row.verdict = INTENT_OPEN;
      row.reason = "no candidate conversation on record";
      row.source = "no_thread";
      row.wouldSend = true;
      rows.push(row);
      continue;
    }
    let assessment;
    try {
      assessment = await assessImpl({ state, config, history });
    } catch (error) {
      row.blockedBy = clean(error?.code || "OUTREACH_ASSESS_FAILED");
      rows.push(row);
      continue;
    }
    row.verdict = assessment.verdict || INTENT_OPEN;
    row.reason = clean(assessment.intent?.reason) || null;
    row.source = clean(assessment.intent?.source) || (assessment.cached ? "cached" : null);
    row.blockedBy = assessmentBlockCode(assessment);
    // A decline found in THIS read blocks it too, not just a previously latched
    // one — the review is often the first thing to read a reply.
    if (!row.blockedBy && assessment.declined?.roleIds?.includes(clean(request.roleId))) {
      row.blockedBy = "OUTREACH_ROLE_DECLINED";
      row.reason = "candidate declined this specific role";
      row.source = "role_decline";
    }
    row.wouldSend = !row.blockedBy;
    // Latch what we just learned so the send path agrees with this report.
    const { patch, event } = assessmentPatch(assessment, {
      requestId,
      address: state.candidateEmail || null,
      repliedAt: state.repliedAt,
      stoppedReason: state.stoppedReason,
      state,
    });
    if (Object.keys(patch).length) {
      await saveOutreachState(
        appendOutreachJournal({ ...state, ...patch }, event, {
          requestId,
          verdict: assessment.verdict || null,
          review: "held_backlog",
        }),
        state.revision,
      ).catch(() => null);
    }
    rows.push(row);
  }
  return {
    reviewed: rows.length,
    sendable: rows.filter((row) => row.wouldSend).length,
    held: rows.filter((row) => row.blockedBy).length,
    rows,
  };
}

export async function releaseHeldOutreach({
  config = outreachConfig(),
  limit = 5,
  requestId = null,
} = {}) {
  const review = await reviewHeldOutreach({ config, limit: 200, requestId });
  const batch = review.rows
    .filter((row) => row.wouldSend)
    .slice(0, Math.max(1, Math.min(10, Number(limit) || 5)));
  const history = await readSubmissionRequestHistory();
  const results = [];
  for (const row of batch) {
    const request = history.find((item) => item.id === row.requestId);
    if (!request || !REQUEST_STATUSES.has(request.status)) {
      results.push({ ...row, action: "skipped", code: "REQUEST_NO_LONGER_PENDING" });
      continue;
    }
    try {
      // allowAfterReply stays FALSE on purpose: the normal gate runs, so an
      // off-market verdict recorded between review and release still blocks.
      const result = await processMatchRequest(request, history, { mode: "send", config });
      results.push({ ...row, action: result.action });
    } catch (error) {
      await handleOutreachFailure(error, request, { config }).catch(() => {});
      results.push({ ...row, action: "error", code: clean(error?.code || "OUTREACH_FAILED") });
    }
  }
  return {
    reviewed: review.reviewed,
    sendable: review.sendable,
    processed: results.filter((result) => result.action === "sent").length,
    remaining: Math.max(0, review.sendable - batch.length),
    results,
  };
}

export async function discoverOutreachRequestContact(
  requestId,
  {
    config = outreachConfig(),
  } = {},
) {
  const history = await readSubmissionRequestHistory();
  const request = history.find((row) => row.id === clean(requestId));
  if (!request) {
    const error = new Error("submission request not found");
    error.code = "OUTREACH_REQUEST_NOT_FOUND";
    throw error;
  }
  const discovery = await discoverCandidateContact({
    candidateName: displayName(request.candidateName),
    mailbox: config.mailbox,
    // The diagnostic must take the same route as the send path, or it reports
    // a resolution the worker would never reach.
    linkedinUser: request.linkedinUser || "",
  });
  return { request, discovery };
}

export async function draftOutreachRequest(requestId, {
  config = outreachConfig(),
} = {}) {
  if (!config.gmailConfigured || !config.storeConfigured) {
    const error = new Error("Gmail or outreach state store is not configured");
    error.code = "OUTREACH_NOT_CONFIGURED";
    throw error;
  }
  const history = await readSubmissionRequestHistory();
  const request = history.find((row) => row.id === clean(requestId));
  if (!request) {
    const error = new Error("submission request not found");
    error.code = "OUTREACH_REQUEST_NOT_FOUND";
    throw error;
  }
  return processMatchRequest(request, history, { mode: "draft", config });
}

export async function outreachHealth({
  config = outreachConfig(),
  probe = false,
} = {}) {
  // INCIDENT 2026-07-29. `contactRecoveryConfigured` was literally
  // `config.gmailConfigured`, so it reported the recovery path green for nine days
  // while the Calendar half of the corroboration could not run at all and every
  // candidate without a Paraform email was silently unsendable. It now requires
  // BOTH halves: the Gmail configuration flag AND a calendar observation that is
  // not known-broken. The observation is written by the discovery path itself and
  // refreshed by an explicit probe, so this can no longer be true by assumption.
  const capability = config.storeConfigured
    ? await getContactCapability().catch(() => null)
    : null;
  const mailroomLane = config.transport === "mailroom"
    ? await mailroomOutreachLaneReady().catch(() => ({ ready: false, reason: "lanes_unreadable" }))
    : null;
  const scopeRefusal = config.storeConfigured
    ? await getMailroomScopeRefusal().catch(() => null)
    : null;
  const [lastScope, teammatesPausedNow, lastTeammateTick] = await Promise.all([
    readLastOutreachScope().catch(() => null),
    teammateWritesPaused().catch(() => null),
    readLastTeammateTick().catch(() => null),
  ]);
  const result = {
    approved: config.approved,
    dryRun: config.dryRun,
    sendApproved: config.sendApproved,
    notBeforePinned: config.notBeforeMs != null,
    candidateRecipientNotBeforePinned:
      config.candidateRecipientNotBeforeMs != null,
    gmailConfigured: config.gmailConfigured,
    storeConfigured: config.storeConfigured,
    mailroomReliefConfigured: mailroomReliefConfig().configured,
    // Where new conversations start (2026-09-28). "mailroom" only takes effect
    // while the lane reads ready; otherwise they start in Gmail.
    newConversationTransport: config.transport,
    // Whose requests the lane covers (2026-10-12): David's own plus the named
    // teammates' when the agency view is on; Kyra's seat never. `last` is what
    // the latest tick's read actually covered (a `fallback` there means it
    // read David's requests only); `teammatesPaused` is the refusal breaker.
    requestScope: {
      ...(({ agencyView, teammates, teammateReadSeconds }) => ({ agencyView, teammates, teammateReadSeconds }))(
        outreachScopeConfig(),
      ),
      last: lastScope,
      lastTeammateTick,
      teammatesPaused: teammatesPausedNow,
    },
    // Reply auto-pass (2026-09-29): on unless PARAAI_REPLY_PASS=off.
    replyPass: (({ enabled, recheckMs, assessLimit, passLimit }) => ({
      enabled,
      recheckMinutes: Math.round(recheckMs / 60_000),
      assessLimit,
      passLimit,
    }))(replyPassConfig()),
    mailroomLane,
    // The last ENQUEUE_RECIPIENT_OUT_OF_SCOPE refusal (2026-09-29 incident).
    // `current` while it is recent and the lane still has the revision it was
    // refused under (nobody has reconfigured the lane since).
    mailroomScopeRefusal: scopeRefusal
      ? {
        ...scopeRefusal,
        current: Date.now() - (Date.parse(scopeRefusal.lastAt) || 0) < MAILROOM_SCOPE_REFUSAL_CURRENT_MS &&
          (mailroomLane?.laneRevision == null || mailroomLane.laneRevision === scopeRefusal.laneRevision),
      }
      : null,
    mailbox: config.mailbox,
    executionReady: outreachExecutionEnabled(config),
    // Three-state on purpose: false when Gmail is not configured, null when the
    // calendar half has not been observed yet, and only true on evidence. The old
    // field could only ever be true, which is exactly how it lied.
    contactRecoveryConfigured: config.gmailConfigured
      ? (capability ? capability.calendarOk === true : null)
      : false,
    contactRecovery: {
      gmailConfigured: config.gmailConfigured,
      calendarOk: capability ? capability.calendarOk === true : null,
      calendarCode: capability?.calendarCode || null,
      observedAt: capability?.observedAt || null,
      observedBy: capability?.source || null,
    },
    gmail: probe && config.gmailConfigured ? "checking" : null,
    store: probe && config.storeConfigured ? "checking" : null,
    // Interview-request lanes' self-throttle (2026-09-26): cooldown state and
    // durable per-lane request counters, so the health route can show the
    // brake working instead of only its symptoms.
    requestLaneThrottle: {
      cooldown: await requestLaneCooldownStatus().catch(() => ({ active: false, configured: false })),
      counters: await requestLaneCounters().catch(() => ({ total: 0, byLane: {}, configured: false })),
      cadenceSeconds: requestLaneCadenceSeconds(),
      ratePerMinute: requestLaneRatePerMinute(),
    },
  };
  if (probe && config.gmailConfigured) {
    const calendar = await probeCalendarAccess(config.mailbox);
    result.contactRecovery = {
      ...result.contactRecovery,
      calendarOk: calendar.ok,
      calendarCode: calendar.code || null,
      calendarDetail: calendar.detail || null,
      observedAt: new Date().toISOString(),
      observedBy: "probe",
    };
    result.contactRecoveryConfigured = config.gmailConfigured && calendar.ok;
    if (config.storeConfigured) {
      await recordContactCapability({
        calendarOk: calendar.ok,
        calendarCode: calendar.code || null,
        source: "probe",
      }).catch(() => null);
    }
  }
  if (probe && config.gmailConfigured) {
    try {
      result.gmail = (await probeGmail(config.mailbox)).ok ? "live" : "wrong_mailbox";
    } catch (error) {
      result.gmail = "error";
      result.gmailError = clean(error?.code || "GMAIL_PROBE_FAILED");
    }
  }
  if (probe && config.storeConfigured) {
    try {
      result.store = await probeOutreachStore();
    } catch (error) {
      result.store = {
        ok: false,
        error: clean(error?.code || "OUTREACH_STORE_FAILED"),
        detail: clean(error?.message).slice(0, 180),
      };
    }
  }
  return result;
}
