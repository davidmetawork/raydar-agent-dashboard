// Never send a reminder on an unreadable decision. Only send the current
// request's identifiers and clock, never a thread or its message body.
export async function readContact(input, { key = process.env.PARAAI_CONTACT_READ_KEY, fetchImpl = fetch } = {}) {
  if (!key || key.length < 32 || !input.since) return "unknown";
  const response = await fetchImpl("https://app.raydar.xyz/api/internal/paraai-contact", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return response.ok ? (await response.json()).reason : "unknown";
}
