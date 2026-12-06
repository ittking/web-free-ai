export const json = (body, status = 200) => Response.json(body, {
  status, headers: { "Cache-Control": "no-store" },
});

const encoder = new TextEncoder();

export function digest(value) {
  return crypto.subtle.digest("SHA-256", encoder.encode(value));
}

export function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function matchesSecret(value, expected) {
  if (!value || value.length > 1024) return false;
  const [actual, reference] = await Promise.all([digest(value), digest(expected)]);
  return crypto.subtle.timingSafeEqual(actual, reference);
}

export async function readBody(request, limit) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let total = 0;
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new RangeError("Request body too large");
    }
    text += decoder.decode(value, { stream: true });
  }
}
