// The New Year line on Para AI email sent straight from Gmail (Mailroom adds its own).

import test from "node:test";
import assert from "node:assert/strict";

import { deliverMessage } from "../api/paraai/_lib/outreach-gmail.mjs";

const message = {
  actionKey: "followup:m1:1", to: "sam@example.test", subject: "Re: hello", messageId: "<m1@example.test>",
  bodyText: "Hey Sam,\n\nAny thoughts?", bodyHtml: "<p>Hey Sam,</p><p>Any thoughts?</p>",
};

async function sentOn(day, extra = {}) {
  const sent = [];
  await deliverMessage({
    mailbox: "mailbox@example.test", message,
    findMessageByActionIdImpl: async () => null, findMessageByRfc822IdImpl: async () => null,
    sendMessageImpl: async (_mailbox, m) => { sent.push(m); return { id: "1" }; },
    sendDraftImpl: async (_mailbox, id) => { sent.push(id); return { id: "1" }; },
    ...extra,
  });
  return sent[0];
}

test("the line follows the greeting on New Year's Eve and Day only", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  for (const [at, line] of [
    ["2026-12-31T07:59:00Z", null], ["2026-12-31T20:00:00Z", "Happy New Year's Eve!"],
    ["2027-01-01T20:00:00Z", "Happy New Year's Day!"], ["2027-01-02T08:00:00Z", null],
  ]) {
    t.mock.timers.setTime(Date.parse(at));
    const m = await sentOn(at);
    assert.equal(m.bodyText, line ? `Hey Sam,\n\n${line}\n\nAny thoughts?` : message.bodyText, at);
    assert.equal(m.bodyHtml, line ? `<p>Hey Sam,</p><p>${line}</p><p>Any thoughts?</p>` : message.bodyHtml, at);
    assert.equal(m.messageId, message.messageId);
  }
  t.mock.timers.setTime(Date.parse("2026-12-31T20:00:00Z"));
  assert.equal(await sentOn("draft", { draftId: "d1" }), "d1", "a saved draft goes out as saved");
});
