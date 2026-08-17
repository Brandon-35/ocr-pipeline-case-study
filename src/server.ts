import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { ocrParseRequestSchema } from "./schemas";
import { hmacMiddleware, type HmacEnv } from "./middleware/hmac";
import { geminiProvider } from "./providers/gemini";
import { createHash } from "node:crypto";

// The OCR worker as it runs in production (Docker on a VPS): one POST
// endpoint, HMAC-authed, single provider. Scanning is asynchronous upstream
// (scan queue + cron), so nobody waits on this request — which is why the
// per-attempt timeout is generous (measured latency on real bills: 6–13.5s).

type Env = HmacEnv & {
  GEMINI_API_KEY?: string;
  PROVIDER_TIMEOUT_MS?: string;
};

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => c.json({ ok: true, provider: "gemini", ts: new Date().toISOString() }));

app.post("/ocr/parse", hmacMiddleware<{ Bindings: Env }>(), async (c) => {
  const t0 = Date.now();
  const json = await c.req.json().catch(() => null);
  const parsed = ocrParseRequestSchema.safeParse(json);
  if (!parsed.success) {
    return c.json({ ok: false, error: "VALIDATION_FAILED", issues: parsed.error.flatten() }, 400);
  }
  const { image_base64, mime } = parsed.data;

  const apiKey = c.env.GEMINI_API_KEY ?? process.env.GEMINI_API_KEY;
  // A missing key is a configuration error, not a runtime fallback — surface
  // it loudly so a misconfigured deploy never silently serves fake OCR.
  if (!apiKey) return c.json({ ok: false, error: "OCR_NO_API_KEY" }, 500);

  const timeout = Number(c.env.PROVIDER_TIMEOUT_MS ?? process.env.PROVIDER_TIMEOUT_MS ?? 30000);

  try {
    const result = await geminiProvider(image_base64, mime, apiKey, timeout);
    const image_hash = createHash("sha256").update(image_base64).digest("hex");
    return c.json({
      ok: true,
      fields: result.fields,
      confidence: result.confidence,
      provider_used: "gemini",
      latency_ms: Date.now() - t0,
      image_hash,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "unknown";
    return c.json({ ok: false, error: "OCR_PROVIDER_DOWN", detail: msg }, 503);
  }
});

const port = Number(process.env.PORT ?? 8787);
serve(
  {
    fetch: (request: Request) => app.fetch(request, process.env as unknown as Record<string, string>),
    port,
  },
  (info) => console.log(`[ocr-worker] listening on :${info.port}`),
);
