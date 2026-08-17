import type { ProviderResult } from "../schemas";
import { OCR_PROMPT, parseOcrJson } from "../prompt";
import { OCR_RESPONSE_SCHEMA } from "../response-schema";

const GEMINI_MODEL = "gemini-2.5-flash";

// Gemini returns 5xx transiently when the model is overloaded — retry the
// SAME model with a short backoff (resilience, not a fallback model, so it
// stays within the single-provider decision). 429 (rate limit) is
// deliberately NOT retried: it won't clear within one request, and retrying
// immediately just burns more quota and amplifies the limit — fail fast so
// the caller retries after a beat.
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;

export async function geminiProvider(
  imageBase64: string,
  mime: string,
  apiKey: string,
  timeoutMs: number,
): Promise<ProviderResult> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: ac.signal,
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  { text: OCR_PROMPT },
                  { inline_data: { mime_type: mime, data: imageBase64 } },
                ],
              },
            ],
            generationConfig: {
              responseMimeType: "application/json",
              // Constrained decoding — without it Flash drops a closing brace
              // on long line arrays (~5/6 runs on a real 10-item bill) and
              // the whole parse fails. See response-schema.ts.
              responseSchema: OCR_RESPONSE_SCHEMA,
              temperature: 0.1,
              // Gemini 2.5 models think by default; OCR is structured
              // extraction with no reasoning upside, so disable thinking to
              // avoid paying for (and waiting on) thinking tokens.
              thinkingConfig: { thinkingBudget: 0 },
            },
          }),
        },
      );
      clearTimeout(timer);
      if (!r.ok) throw new Error(`gemini_http_${r.status}`);
      const j = (await r.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
      };
      const text = j.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
      return parseOcrJson(text);
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      // Retry only transient failures: an aborted (timed-out) attempt, or a
      // retryable HTTP status. Parse/format errors are not retried.
      const status =
        err instanceof Error && err.message.startsWith("gemini_http_")
          ? Number(err.message.slice("gemini_http_".length))
          : null;
      const isAbort = err instanceof Error && err.name === "AbortError";
      const retryable = isAbort || (status !== null && RETRYABLE_STATUS.has(status));
      if (!retryable || attempt === MAX_ATTEMPTS) throw err;
      await new Promise((res) => setTimeout(res, 300 * attempt));
    }
  }
  throw lastErr;
}
