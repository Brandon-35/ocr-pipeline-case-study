import type { MiddlewareHandler } from "hono";

// The OCR worker is an internal service: only the main app may call it. Auth
// is an HMAC-SHA256 signature over the raw request body (X-Signature header),
// verified with a constant-time comparison — a bearer token would leak in
// logs; a body signature also binds the payload.

async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type HmacEnv = {
  OCR_WORKER_HMAC_SECRET?: string;
};

export function hmacMiddleware<E extends { Bindings: HmacEnv }>(): MiddlewareHandler<E> {
  return async (c, next) => {
    const secret =
      c.env.OCR_WORKER_HMAC_SECRET ??
      (globalThis as { process?: { env?: Record<string, string> } }).process?.env
        ?.OCR_WORKER_HMAC_SECRET;
    if (!secret) {
      return c.json({ ok: false, error: "HMAC_NOT_CONFIGURED" }, 500);
    }
    const sig = c.req.header("x-signature");
    if (!sig) return c.json({ ok: false, error: "MISSING_SIGNATURE" }, 401);

    const raw = await c.req.raw.clone().text();
    const expected = await hmacSha256Hex(secret, raw);
    const provided = sig.toLowerCase().replace(/^sha256=/, "");
    if (!timingSafeEqualHex(expected, provided)) {
      return c.json({ ok: false, error: "INVALID_SIGNATURE" }, 401);
    }
    await next();
  };
}

export { hmacSha256Hex };
