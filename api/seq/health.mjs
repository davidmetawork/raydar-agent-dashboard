import { timingSafeEqual } from "node:crypto";

import {
  cors,
  ensureParaformSession,
  hasCookie,
  paraformHealth,
  PARAFORM_SESSION_HEALTH_TIMEOUT_MS,
} from "./_lib/core.mjs";
import { withParaformTelemetrySource } from "../_lib/paraform-telemetry-context.mjs";
import {
  raydarWebhookProofStatus,
  sweepStaleness,
} from "./_lib/booking-stop.mjs";
import { bookingStopPolicyHealthValid, parseBookingStopColdExclusions } from "./_lib/booking-stop-policy.mjs";
import {
  raydarSchedulerBookingStopEnabled,
  raydarSchedulerIndexConfigured,
} from "./_lib/raydar-booking-index.mjs";
import {
  loadLiveSet,
  liveSetUnverifiedSequences,
  liveSetUsable,
  LIVESET_MAX_AGE_MS,
} from "./_lib/booking-protection-liveset.mjs";
import { pendingQueueSummary } from "./_lib/booking-protection-queue.mjs";
import {
  LITE_KEYS,
  kvGet as liteKvGet,
  kvConfigured as liteKvConfigured,
} from "./_lib/booking-protection-store.mjs";
import { alsoPauseIfBookedBeforeJoining } from "./_lib/booking-protection-policy.mjs";

/**
 * The lightweight design's own health block (docs/research/
 * booking-protection-minimum-2026-09-26.md). Additive alongside the legacy
 * `bookingStop.*` fields below, which now report the RETIRED 10-minute
 * sweep/membership-refresh as increasingly stale by design — that is
 * expected, not a fault, until it is removed entirely. See "supersedes PR
 * 231" in the PR description for what replaced it.
 */
async function bookingProtectionLiteHealth(authenticated, now = Date.now()) {
  if (!liteKvConfigured()) return { configured: false };
  const [liveSet, liveSetAttempt, catchupAttempt, queue] =
    await Promise.all([
      loadLiveSet({}).catch(() => null),
      liteKvGet(LITE_KEYS.liveSetAttempt).catch(() => null),
      liteKvGet(LITE_KEYS.catchupAttempt).catch(() => null),
      pendingQueueSummary(now).catch(() => null),
    ]);
  const minutes = (ms) => (ms == null ? null : Math.round(ms / 60000));
  const liveSetAgeMs = liveSet?.builtAt ? now - Date.parse(liveSet.builtAt) : null;
  return {
    configured: true,
    liveSet: {
      ...(authenticated ? { bookingStopPolicy: verifiedIndexPolicy(liveSet) } : {}),
      usable: liveSetUsable(liveSet, now),
      ageMinutes: liveSetAgeMs == null ? null : Math.round(liveSetAgeMs / 60000),
      maxAgeMinutes: Math.round(LIVESET_MAX_AGE_MS / 60000),
      indexedEmails: liveSet?.indexedEmails ?? null,
      leadsIndexed: liveSet?.leadsIndexed ?? null,
      sequencesWithActiveLeads: liveSet?.sequencesWithActiveLeads ?? null,
      incomplete: liveSet?.incomplete ?? null,
      // Count only: this endpoint is public, and the names are in Slack.
      unverifiedSequences: liveSet ? liveSetUnverifiedSequences(liveSet).length : null,
      lastAttemptStatus: liveSetAttempt?.status ?? null,
      lastAttemptAt: liveSetAttempt?.at ?? null,
    },
    pendingQueue: {
      depth: queue?.depth ?? null,
      oldestPendingAgeMinutes: minutes(queue?.oldestPendingAgeMs),
      // Held: checked against an index that could not read a sequence they
      // might be in, so kept for a later index rather than resolved.
      held: queue?.held ?? null,
      oldestHeldAgeMinutes: minutes(queue?.oldestHeldAgeMs),
    },
    catchup: {
      lastAttemptStatus: catchupAttempt?.status ?? null,
      lastAttemptAt: catchupAttempt?.at ?? null,
    },
    interviewChasePauseBeforeJoin: alsoPauseIfBookedBeforeJoining(),
  };
}

const HEALTH_READ_KEY_PATTERN = /^\S{32,}$/u;
const CONTRACT_REVISION_PATTERN = /^[a-f0-9]{40}$/iu;

// Return only the bounded policy summary from the published index. Never
// expose the catalog, memberships, or any other fields in stored data.
export function verifiedIndexPolicy(liveSet) {
  const value = liveSet?.bookingStopPolicy;
  return bookingStopPolicyHealthValid(value)
    && typeof value.policyDigest === "string" ? value : null;
}

export function bookingStopPolicyConfigStatus(env = process.env) {
  try {
    const policy = parseBookingStopColdExclusions(
      env?.BOOKING_STOP_COLD_EXCLUSIONS_JSON ?? "",
    );
    return {
      valid: true,
      active: policy.active,
      schema: policy.schema,
      mode: policy.mode,
      policyDigest: policy.policyDigest,
      configuredCampaigns: policy.campaigns.length,
    };
  } catch {
    return {
      valid: false,
      active: false,
      schema: null,
      mode: null,
      policyDigest: null,
      configuredCampaigns: null,
    };
  }
}

/**
 * The scheduler may bind cutover evidence to this exact deployed dashboard
 * revision. The public health response stays unchanged: proof fields are
 * returned only when both the private bearer and an exact deployed revision
 * validate. An explicit revision supports audited local uploads; Vercel's Git
 * SHA remains the fallback for connected deployments. Every other state fails
 * closed to the existing redacted shape.
 */
export function authenticatedSchedulerHealthFields(
  req,
  env = process.env,
) {
  if (req?.method !== "GET") return {};

  const key = env?.SCHEDULER_DASHBOARD_HEALTH_READ_KEY;
  const revision = env?.RAYDAR_DASHBOARD_CONTRACT_REVISION
    ?? env?.VERCEL_GIT_COMMIT_SHA;
  const provided = req?.headers?.authorization;
  if (
    typeof key !== "string"
    || !HEALTH_READ_KEY_PATTERN.test(key)
    || typeof provided !== "string"
  ) {
    return {};
  }

  const actual = Buffer.from(provided, "utf8");
  const expected = Buffer.from(`Bearer ${key}`, "utf8");
  if (
    actual.length !== expected.length
    || !timingSafeEqual(actual, expected)
  ) {
    return {};
  }
  if (
    typeof revision !== "string"
    || !CONTRACT_REVISION_PATTERN.test(revision)
  ) {
    return {};
  }

  return {
    authenticated: true,
    contractRevision: revision.toLowerCase(),
    currentBookingStopPolicy: bookingStopPolicyConfigStatus(env),
  };
}

async function handleSequenceHealth(req, res) {
  if (cors(req, res)) return; // health is open so the page can show status
  const currentBookingStopPolicy = bookingStopPolicyConfigStatus();
  // Booking-stop liveness is reported HERE, on the one unauthenticated endpoint,
  // deliberately. The sweep's own staleness alarm lives inside the sweep — which
  // is no use at all if the sweep stops being invoked, and that is precisely the
  // failure that went unnoticed for nine days. Exposing it here means liveness
  // can be checked from outside the cron's own auth path (counts only, no PII).
  let bookingStop = null;
  try {
    const [s, webhook] = await Promise.all([
      sweepStaleness(),
      raydarWebhookProofStatus(),
    ]);
    bookingStop = {
      currentBookingStopPolicy,
      lastSuccessfulSweep: s.lastAt,
      ageMinutes: s.ageMs == null ? null : Math.round(s.ageMs / 60000),
      stale: s.stale,
      activeLeadsLastPass: s.activeLeads ?? null,
      lastSweepMembershipSnapshotGeneration:
        s.lastSweepMembershipSnapshotGeneration ?? null,
      lastSweepMembershipCurrentMatch:
        s.lastSweepMembershipCurrentMatch ?? false,
      membershipSnapshot: {
        schema: s.membershipSnapshotSchema ?? null,
        generation: s.membershipSnapshotGeneration ?? null,
        current: s.membershipSnapshotCurrent ?? false,
        complete: s.membershipSnapshotComplete ?? false,
        oldestFetchedAt:
          s.membershipSnapshotOldestFetchedAt ?? null,
        ageMinutes: s.membershipSnapshotAgeMs == null
          ? null
          : Math.round(s.membershipSnapshotAgeMs / 60000),
        scopeSchema: s.membershipSnapshotScopeSchema ?? null,
        scopeDigest: s.membershipSnapshotScopeDigest ?? null,
        catalogSequenceCount:
          s.membershipSnapshotCatalogSequenceCount ?? null,
        selectedSequenceCount:
          s.membershipSnapshotSelectedSequenceCount ?? null,
        latestAttemptAt:
          s.membershipSnapshotLatestAttemptAt ?? null,
        latestAttemptStatus:
          s.membershipSnapshotLatestAttemptStatus ?? null,
        latestAttemptError:
          s.membershipSnapshotLatestAttemptError ?? null,
      },
      // Enough to tune BOOKING_STOP_PROFILE_BUDGET from outside the auth path.
      // durationMs against the budget shows headroom; profileCutShort says the
      // clock stopped the leg; coverage/rotor say how many passes the rotor
      // needs to reach every lead. Counts only, no candidate data.
      lastPassDurationMs: s.durationMs ?? null,
      profileCutShort: s.profileCutShort ?? null,
      profileCoverage: s.profileCoverage ?? null,
      profileRotorOf: s.profileRotorOf ?? null,
      lastPassLegMs: s.legMs ?? null,
      latestScopeClassification: s.latestScopeClassification == null
        ? null
        : {
          ...s.latestScopeClassification,
          ageMinutes: Math.round(
            s.latestScopeClassification.ageMs / 60000,
          ),
        },
      raydarScheduler: {
        enabled: raydarSchedulerBookingStopEnabled(),
        applyEnabled: process.env.BOOKING_STOP_APPLY !== "0",
        webhookConfigured: String(process.env.RAYDAR_SCHEDULER_WEBHOOK_SECRET || "").length >= 32,
        webhookVerified: webhook.verified,
        pauseCanaryConfigured: webhook.canaryConfigured,
        pauseCanaryVerified: webhook.pauseCanaryVerified,
        lastWebhookSuccess: webhook.lastAt,
        lastWebhookAgeMinutes: webhook.ageMs == null
          ? null
          : Math.round(webhook.ageMs / 60000),
        lastWebhookApply: webhook.apply,
        lastWebhookDeferred: webhook.deferred,
        lastWebhookMatched: webhook.matched,
        lastWebhookPaused: webhook.paused,
        latestWebhookSuccess: webhook.latestLastAt,
        latestWebhookAgeMinutes: webhook.latestAgeMs == null
          ? null
          : Math.round(webhook.latestAgeMs / 60000),
        latestWebhookApply: webhook.latestApply,
        latestWebhookDeferred: webhook.latestDeferred,
        latestWebhookMatched: webhook.latestMatched,
        latestWebhookPaused: webhook.latestPaused,
        indexConfigured: raydarSchedulerIndexConfigured(),
        lastSweepCalendlyComplete: s.calendlyComplete ?? false,
        lastSweepEnabled: s.raydarEnabled ?? false,
        lastSweepComplete: s.raydarComplete ?? false,
        bookingsLastPass: s.raydarBookings ?? null,
        lastSweepScopeSchema: s.scopeSchema ?? null,
        lastSweepScopeDigest: s.scopeDigest ?? null,
        lastSweepScopeCatalogFloor: s.scopeCatalogFloor ?? null,
        lastSweepSequenceCatalogCount: s.sequenceCatalogCount ?? null,
        lastSweepSequenceScopeScanned: s.sequenceScopeScanned ?? null,
        lastSweepDefinitionSequencesRead:
          s.definitionSequencesRead ?? null,
        lastSweepLinkSequences: s.linkSequences ?? null,
        lastSweepEnabledLinkSequences: s.enabledLinkSequences ?? null,
        lastSweepCoveredEnabledLinkSequences:
          s.coveredEnabledLinkSequences ?? null,
        lastSweepBookingStopPolicy: s.bookingStopPolicy ?? null,
        lastSweepLinkScopeComplete: s.linkScopeComplete ?? false,
        latestSweepAttemptAt: s.latestAttemptAt ?? null,
        latestSweepAttemptAgeMinutes: s.latestAttemptAgeMs == null
          ? null
          : Math.round(s.latestAttemptAgeMs / 60000),
        latestSweepAttemptStatus: s.latestAttemptStatus ?? null,
        latestSweepAttemptError: s.latestAttemptError ?? null,
        latestSweepAttemptBookingStopPolicy:
          s.latestAttemptBookingStopPolicy ?? null,
        latestSweepAttemptCurrent: s.latestAttemptCurrent ?? false,
        lastSweepMembershipSnapshotGeneration:
          s.lastSweepMembershipSnapshotGeneration ?? null,
        lastSweepMembershipCurrentMatch:
          s.lastSweepMembershipCurrentMatch ?? false,
        leadIndexAt: s.leadIndexAt ?? null,
        leadIndexAgeMinutes: s.leadIndexAgeMs == null
          ? null
          : Math.round(s.leadIndexAgeMs / 60000),
        leadIndexCurrent: s.leadIndexCurrent ?? false,
        ...authenticatedSchedulerHealthFields(req),
      },
    };
  } catch {
    bookingStop = { error: "unavailable", currentBookingStopPolicy };
  }

  let bookingProtectionLite = null;
  try {
    bookingProtectionLite = await bookingProtectionLiteHealth(
      bookingStop?.raydarScheduler?.authenticated === true,
    );
  } catch {
    bookingProtectionLite = { error: "unavailable" };
  }

  try {
    // Resolve the durable n8n-store session (falls back to the static env
    // value on any store failure) before the auth probe below, so a dead
    // static seal no longer reports "expired" while the shared store holds a
    // live, daily-renewed session. See api/_lib/paraform-session-store.mjs.
    //
    // BUDGETED: the Scheduler's probeSequenceStop gives this whole endpoint a
    // hard 10s timeout. A cache hit answers instantly regardless; on a cache
    // miss, cap the n8n read at PARAFORM_SESSION_HEALTH_TIMEOUT_MS (3s) and
    // fall back to the static env value for THIS response rather than ever
    // block health on a hung store — the in-flight read keeps running and
    // still populates the cache for the next tick.
    await ensureParaformSession({ timeoutMs: PARAFORM_SESSION_HEALTH_TIMEOUT_MS });
    const h = await paraformHealth();
    res.status(200).json({ ok: h.paraform === "live", cookieSet: hasCookie(), ...h, bookingStop, bookingProtectionLite });
  } catch (e) {
    res.status(200).json({ ok: false, cookieSet: hasCookie(), paraform: "error", detail: String(e.message || e).slice(0, 160), bookingStop, bookingProtectionLite });
  }
}

export default function handler(req, res) {
  return withParaformTelemetrySource("dashboard-health", () => handleSequenceHealth(req, res));
}
