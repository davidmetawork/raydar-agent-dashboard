// Fair turns, one log line and one stall alert for the Para AI outreach tick.
//
// INCIDENT 2026-12-16. The lane handed the Mailroom nothing for six hours. The
// queue was oldest first with three places, and a request that cannot be sent
// yet (bounced address, no email found) comes back every five minutes until it
// expires. Ticks ran about every 135 seconds, so each came back every third
// tick: nine places a cycle. Eight such requests were retrying, all older than
// the new ones. Separately, an outcome with no exception record (a busy lock,
// an already-emailed row, a refused Paraform call) had no retry interval at
// all and kept its place on every tick. Nothing recorded either.
import { mailroomDispatchWindowOpen } from "./outreach-mailroom.mjs";
import { REQUEST_LANE_COOLDOWN_CODE, REQUEST_LANE_RATE_LIMITED_CODE } from "./request-lane-throttle.mjs";

export const OUTREACH_STALL_MS = 45 * 60 * 1000;
const STALL_ALERT_TTL_SECONDS = 7 * 24 * 60 * 60;
// How long a teammate count stands without a newer read (normally ten minutes).
// Well past OUTREACH_STALL_MS: failing reads can be the stall itself.
const TEAMMATE_COUNT_KEEP_MS = 2 * 60 * 60 * 1000;
const UNRECORDED_KEEP_MS = 6 * 60 * 60 * 1000;
const UNRECORDED_MAX = 200;

// Outcomes that leave no exception behind. The pace cap is left out on
// purpose: it says the minute is spent, not that the request is stuck.
const UNRECORDED_CODES = new Set([
  REQUEST_LANE_COOLDOWN_CODE,
  "OUTREACH_BUSY",
  "OUTREACH_MAILROOM_CLAIM_OPEN",
]);
// Nothing is owed to these: already emailed, or staff changed the pick.
const SETTLED_ACTIONS = new Set(["existing", "protected_pick_changed"]);
// An open exception that is the lane's fault, not the request's, so the request
// still counts as waiting. Every other code already alerts per request.
const LANE_FAULT_CODES = new Set(["OUTREACH_MAILROOM_RETRY", "AUTH_EXPIRED"]);
// Early returns that mean "the lane could not work", as opposed to "not due"
// or "switched off on purpose".
const BLOCKED_REASONS = new Set([
  "request_lane_cooldown",
  "request_lane_rate_limited",
  "gmail_rate_limited",
]);

const text = (value) => String(value ?? "").trim();
const ms = (value) => {
  const parsed = Date.parse(text(value));
  return Number.isFinite(parsed) ? parsed : 0;
};

// requestId -> when it was last tried, for every request already tried and not
// sent. A request that is not in it is new.
export function lastTriedAt(exceptions = [], watch = {}) {
  const tried = new Map();
  for (const row of exceptions || []) {
    if (row?.status === "open" && text(row.requestId)) tried.set(text(row.requestId), ms(row.lastSeenAt));
  }
  for (const [id, entry] of Object.entries(watch?.unrecorded || {})) {
    tried.set(id, Math.max(tried.get(id) || 0, ms(entry?.at)));
  }
  return tried;
}

// Requests already emailed or re-picked. They hold up nobody else's turn.
export function settledIds(watch = {}) {
  return new Set(Object.entries(watch?.unrecorded || {})
    .filter(([, entry]) => entry?.settled).map(([id]) => id));
}

// Splits eligible requests over the tick's places. New requests go first, and
// one place is kept for those already tried, least recently tried first, so
// neither group can shut the other out. Either group uses what the other leaves.
// One person's requests keep their order, because the first email to them is
// worded as the first: a newer one waits its turn with the older one it follows.
export function fairBatch(requests, { tried = new Map(), settled = new Set(), batchSize = 3 } = {}) {
  const fresh = [];
  const retries = [];
  const turn = new Map();
  const personTurn = new Map();
  for (const request of requests || []) {
    const person = text(request.candidateUserId);
    const at = (person ? personTurn.get(person) : undefined) ?? tried.get(request.id);
    if (at === undefined) { fresh.push(request); continue; }
    turn.set(request.id, at);
    retries.push(request);
    if (person && !settled.has(request.id)) personTurn.set(person, at);
  }
  retries.sort((left, right) => turn.get(left.id) - turn.get(right.id));
  const kept = retries.length && batchSize > 1 ? 1 : 0;
  const first = fresh.slice(0, batchSize - kept);
  return [...first, ...retries.slice(0, batchSize - first.length)];
}

export function laneFaultsDropped(exceptions = []) {
  return (exceptions || []).filter((row) => !LANE_FAULT_CODES.has(text(row?.code)));
}

const sendResults = (results) => (results || []).filter((row) => row.requestId && !row.reconciled && !row.followup);
const handedOver = (results) => sendResults(results)
  .filter((row) => row.action === "sent" || row.action === "queued").length;

// The watch record after a tick that read the queue. `waiting` is every
// request that could be sent were the lane working (eligibility with lane
// faults dropped); those with an open per-request exception are not waiting.
export function nextWatch(previous, {
  waiting = [], exceptions = [], results = [], teammatesRead = false, now = Date.now(),
} = {}) {
  const at = new Date(now).toISOString();
  const unrecorded = Object.fromEntries(Object.entries(previous?.unrecorded || {})
    .filter(([, entry]) => now - ms(entry?.at) < UNRECORDED_KEEP_MS));
  let cooled = false;
  for (const row of sendResults(results)) {
    // Once a cooldown is armed every later request meets it, so only the
    // first one is charged.
    const repeat = row.code === REQUEST_LANE_COOLDOWN_CODE && cooled;
    if (row.code === REQUEST_LANE_COOLDOWN_CODE) cooled = true;
    if (SETTLED_ACTIONS.has(row.action)) unrecorded[row.requestId] = { at, settled: true };
    else if (UNRECORDED_CODES.has(row.code) && !repeat) unrecorded[row.requestId] = { at };
    else if (!repeat) delete unrecorded[row.requestId];
  }
  const blocked = new Set(laneFaultsDropped(exceptions)
    .filter((row) => row?.status === "open").map((row) => text(row.requestId)));
  // Handled this tick: sent, or failed for a reason of its own, which the
  // exception ledger records and reports. `exceptions` was read before that.
  const stillWaits = (code) => UNRECORDED_CODES.has(code)
    || code === REQUEST_LANE_RATE_LIMITED_CODE || LANE_FAULT_CODES.has(code);
  const done = new Set(sendResults(results)
    .filter((row) => row.action !== "error" || !stillWaits(row.code)).map((row) => row.requestId));
  const left = waiting.filter((request) => (
    !blocked.has(request.id) && !done.has(request.id) && !unrecorded[request.id]?.settled
  ));
  const own = left.filter((request) => request.ownRequest !== false).length;
  // Teammates' requests are only read about every ten minutes; between reads
  // the last count stands, so an unread tick never ends a stall, but only for a
  // while: if the reads stop, an old count must not keep raising alerts.
  const teammatesReadAt = teammatesRead ? at : previous?.teammatesReadAt || null;
  const teammates = teammatesRead
    ? left.length - own
    : (now - ms(teammatesReadAt) < TEAMMATE_COUNT_KEEP_MS ? Number(previous?.waitingTeammates) || 0 : 0);
  const sent = handedOver(results);
  return {
    version: 1,
    unrecorded: Object.fromEntries(Object.entries(unrecorded)
      .sort(([, a], [, b]) => ms(b.at) - ms(a.at)).slice(0, UNRECORDED_MAX)),
    waiting: own + teammates,
    waitingTeammates: teammates,
    teammatesReadAt,
    waitingSince: own + teammates === 0 ? null : (sent ? at : previous?.waitingSince || at),
  };
}

// One Slack line per stall: requests waiting, nothing handed over for
// OUTREACH_STALL_MS, inside the Mailroom's send window. The claim is keyed on
// when the stall began, so it can never repeat for the same one.
export async function alertStall(watch, { now = Date.now(), codes = {}, reason = null, claimImpl, releaseImpl, notifyImpl } = {}) {
  const since = ms(watch?.waitingSince);
  if (!since || !(watch.waiting > 0)) return false;
  if (now - since < OUTREACH_STALL_MS || !mailroomDispatchWindowOpen(new Date(now))) return false;
  const key = `stall:${watch.waitingSince}`;
  if (!(await claimImpl(key, { ttlSeconds: STALL_ALERT_TTL_SECONDS }).catch(() => false))) return false;
  const why = reason || Object.entries(codes).map(([code, count]) => `${code} x${count}`).join(", ") || "no error recorded";
  const notified = await notifyImpl(
    `🚨 Para AI outreach has STALLED: ${watch.waiting} interview request(s) are ready to email and none has been handed over for ${Math.round((now - since) / 60_000)} minutes. Last tick: ${why}. Nothing is lost; check the paraai_outreach_tick lines in the dashboard's runtime log. This alert does not repeat for this stall.`,
  ).catch(() => false);
  if (!notified) await releaseImpl(key).catch(() => {});
  return Boolean(notified);
}

export const tickBlocked = (reason) => BLOCKED_REASONS.has(reason);

// Error codes only. Anything not shaped like a code (an id, an address, a
// message) is counted as OTHER, so nothing personal reaches the log.
export function codeCounts(results = []) {
  const counts = {};
  for (const row of results || []) {
    if (row?.action !== "error") continue;
    const code = /^(?:[A-Z][A-Z0-9_]{1,59}|-?\d{1,6})$/.test(text(row.code)) ? text(row.code) : "OTHER";
    counts[code] = (counts[code] || 0) + 1;
  }
  return counts;
}

export function tickLogLine(result, { error = null, durationMs = 0 } = {}) {
  const results = result?.results || [];
  const actions = {};
  for (const row of results) {
    const kind = `${row.followup ? "followup_" : row.reconciled ? "reconciled_" : ""}${row.action}`;
    actions[kind] = (actions[kind] || 0) + 1;
  }
  const queue = result?.queue || {};
  const reason = error ? "tick_failed" : result?.reason
    || (handedOver(results) ? "handed_over" : queue.eligible ? "none_handed_over" : "nothing_eligible");
  return JSON.stringify({
    event: "paraai_outreach_tick",
    reason,
    durationMs,
    ...queue,
    actions,
    codes: codeCounts(error ? [{ action: "error", code: error?.code }] : results),
  });
}
