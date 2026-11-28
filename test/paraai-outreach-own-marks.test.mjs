import assert from "node:assert/strict";
import test from "node:test";

import { retryOwnReachedOutMarks } from "../api/paraai/_lib/outreach.mjs";

const SENT = "2026-11-25T00:00:00.000Z";
const row = (id, extra = {}) => ({ id, status: "pending", ownRequest: true, reachedOut: false, ...extra });
const person = (id, record = {}, extra = {}) => ({
  candidateUserId: `c-${id}`,
  revision: 1,
  matches: { [id]: { requestId: id, sentAt: SENT, ...record } },
  ...extra,
});

function store(...people) {
  const states = new Map(people.map((state) => [state.candidateUserId, state]));
  return {
    states,
    deps: {
      states: people,
      env: {},
      lockImpl: async () => "lock",
      unlockImpl: async () => {},
      getStateImpl: async (id) => states.get(id),
      saveStateImpl: async (state) => {
        states.set(state.candidateUserId, state);
        return state;
      },
    },
  };
}

test("writes the missing marker once, then confirms it from a later read", async () => {
  const { states, deps } = store(person("r1", {}, { reachedOutMarkPending: { requestId: "r1" } }));
  const written = [];
  const writeImpl = async (id) => { written.push(id); };
  const first = await retryOwnReachedOutMarks({ ...deps, history: [row("r1")], writeImpl });
  assert.deepEqual(first, [{ requestId: "r1", action: "written" }]);
  assert.equal(states.get("c-r1").reachedOutMarkPending, null);
  const second = await retryOwnReachedOutMarks({
    ...deps, states: [...states.values()], history: [row("r1", { reachedOut: true })], writeImpl,
  });
  assert.deepEqual(second, [{ requestId: "r1", action: "verified" }]);
  assert.deepEqual(written, ["r1"]);
  assert.ok(states.get("c-r1").matches.r1.reachedOutVerifiedAt);
});

test("leaves closed, teammate, synthetic, bounced, unsent, marked and spent rows alone", async () => {
  const { deps } = store(
    person("closed"), person("mate"), person("syn"), person("bounced", {}, { bounce: { address: "x" } }),
    person("unsent", { sentAt: null }), person("done", { reachedOutMarkedAt: SENT }),
    person("spent", { reachedOutRetries: 3 }), person("unread"),
  );
  const results = await retryOwnReachedOutMarks({
    ...deps,
    history: [
      row("closed", { status: "dismissed" }), row("mate", { ownRequest: false }), row("syn", { synthetic: true }),
      row("bounced"), row("unsent"), row("done"), row("spent"),
    ],
    writeImpl: async () => assert.fail("no write expected"),
  });
  assert.deepEqual(results, []);
});

test("writes at most the limit, and a pace refusal stops without spending a try", async () => {
  const history = [row("a"), row("b"), row("c")];
  const written = [];
  await retryOwnReachedOutMarks({
    ...store(person("a"), person("b"), person("c")).deps,
    history,
    limit: 2,
    writeImpl: async (id) => { written.push(id); },
  });
  assert.deepEqual(written, ["a", "b"]);

  const paced = store(person("a"), person("b"));
  const results = await retryOwnReachedOutMarks({
    ...paced.deps,
    history,
    writeImpl: async () => {
      throw Object.assign(new Error("pace"), { code: "PARAFORM_REQUEST_LANES_RATE_LIMITED" });
    },
  });
  assert.deepEqual(results, [{ requestId: "a", action: "deferred", code: "PARAFORM_REQUEST_LANES_RATE_LIMITED" }]);
  assert.equal(paced.states.get("c-a").matches.a.reachedOutRetries, 0);
});

test("any other failure counts a try, and the off switch does nothing", async () => {
  const { states, deps } = store(person("a"));
  const writeImpl = async () => { throw Object.assign(new Error("no"), { code: "HTTP_400" }); };
  await retryOwnReachedOutMarks({ ...deps, history: [row("a")], writeImpl });
  assert.equal(states.get("c-a").matches.a.reachedOutRetries, 1);
  assert.deepEqual(await retryOwnReachedOutMarks({
    ...deps, env: { PARAAI_REACHED_OUT_RETRY: "off" }, history: [row("a")], writeImpl,
  }), []);
});

test("a bounced Mailroom send is never ticked; unreadable status and just-sent rows wait", async () => {
  const mail = (id) => person(id, {}, { outbox: { [`match:${id}`]: { mailroomDedupeKey: `k-${id}` } } });
  const { states, deps } = store(mail("bad"), mail("blind"), person("now"));
  const results = await retryOwnReachedOutMarks({
    ...deps,
    history: [row("bad"), row("blind"), row("now")],
    sentThisTick: ["now"],
    statusImpl: async (key) => {
      if (key === "k-blind") throw new Error("down");
      return { deliveryEvents: [{ event_type: "bounce" }] };
    },
    writeImpl: async () => assert.fail("no write expected"),
  });
  assert.deepEqual(results, [{ requestId: "bad", action: "bounced" }]);
  assert.equal(states.get("c-bad").matches.bad.reachedOutBounced, true);
});

test("a cooldown refusal counts a try and stops; a late tick writes nothing", async () => {
  const { states, deps } = store(person("a"), person("b"));
  const history = [row("a"), row("b")];
  const results = await retryOwnReachedOutMarks({
    ...deps,
    history,
    writeImpl: async () => {
      throw Object.assign(new Error("401"), { code: "PARAFORM_REQUEST_LANES_COOLING_DOWN" });
    },
  });
  assert.equal(results.length, 1);
  assert.equal(states.get("c-a").matches.a.reachedOutRetries, 1);
  assert.deepEqual(await retryOwnReachedOutMarks({
    ...store(person("a")).deps,
    history,
    startedAt: Date.now() - 120_000,
    writeImpl: async () => assert.fail("too late to write"),
  }), []);
});
