import { deriveSubtotals } from "./bill-math";
import { ocrFieldsSchema, type ProviderResult } from "./schemas";

// The venue runs TWO branches on TWO different POS vendors, so a customer
// photo arrives in one of two thermal-receipt layouts:
//
//   'template_a' — itemized receipt: separate hours/goods tables, printed
//                  subtotals, "Bill no: N — print #K" line, member phone on a
//                  dedicated card line.
//   'template_b' — one combined service table, NO printed subtotals, and the
//                  member phone shares its line with non-phone card codes
//                  ("KL" = walk-in, short club codes like "8386").
//
// THE most important lesson in this file: the model TRANSCRIBES the card line
// verbatim and never decides whether it is a phone — `evaluateBillPhone` +
// `normalizePhone` do that, in code we can unit-test.
//
// We learned this the expensive way. An earlier prompt told the model to
// return the card value "only when it is a phone number" and showed one
// example with the most common mobile prefix. The model then read numbers
// with OTHER valid prefixes off the paper correctly — and still answered
// null, because they didn't look like the example. An entire prefix class of
// members could never earn points on one branch's bills. Rewording the
// examples only moved the failure between bills; moving the judgment out of
// the prompt and into tested code fixed it 6/6.
//
// Rule of thumb that fell out of the incident:
//   LLM = eyes (transcription) · code = judgment (validation, classification).
//
// The production prompt is written in Vietnamese (matching the receipts) and
// encodes the two real layouts field-by-field: which line holds the bill
// number, which printed total to trust (pay-total vs pre-VAT total vs
// cash-tendered), how to convert "2h54 × 39,000/hour" into minutes and a
// per-minute rate, and which header values must NEVER be extracted (the
// shop's own phone). The version below is an abridged English rendering with
// the same structure; the field semantics are identical.
export const OCR_PROMPT = `You read thermal POS receipts (Vietnamese). There are exactly two layouts, TEMPLATE A and TEMPLATE B. Extract EXACTLY and return ONLY one JSON object matching the response schema — no other text.

STEP 1 — IDENTIFY THE TEMPLATE (bill_type)
- 'template_a' when the header shows the branch-A merchant name AND a "payment receipt" title line.
- 'template_b' when the header shows the branch-B merchant name AND the grand-total line reads "Total (T+V-G)".
- Anything else (VAT invoice, other venue, other POS) → 'other' with confidence < 0.5.

STEP 2A — TEMPLATE A
- bill_no: from "No: <digits> print #K" → digits only; print_count = K.
- customer_phone: COPY VERBATIM the value of the member-card line. The "Customer" line is a NAME — never take it. NEVER take the shop's own phone in the header.
- zone/table: "Table ZONE A - A-17" → zone='ZONE A', table='A-17'.
- check_in_at / printed_at: combine the printed date and times into ISO 'YYYY-MM-DDTHH:mm'.
- Hours table → hour_lines (convert "X hr Y min" to minutes; rate is per minute). Goods table → goods_lines. A bill may have only one table — return [] for the missing one.
- subtotal_goods / subtotal_hours: the printed subtotal lines. total: the number after the bold "PAY" line — NOT the tender lines (cash / transfer).

STEP 2B — TEMPLATE B
- bill_no: "Receipt: <digits>" in the header corner. print_count = 1 (this POS prints no reprint counter).
- customer_phone: COPY VERBATIM the value of the card line, even when it is not a phone ("KL", "8386"). DO NOT judge whether it is a phone — the system checks that. No card line → null.
- table: from the title "RECEIPT - B.09" → 'B.09'. zone = null.
- The single service table: rows whose name starts with the hourly-service prefix → hour_lines (the quantity cell '2h54" x 39,000' means 174 minutes at 39,000/hour → rate_per_min = round(39000/60)); every other row → goods_lines. The discount column → discount_pct; the row amount column is line_total (post-discount, may be 0).
- This template prints NO subtotals — sum the line totals yourself for subtotal_hours / subtotal_goods.
- total: the "Total (T+V-G)" line — NOT the pre-VAT total, NOT cash tendered / change.

GENERAL RULES
- Strip thousands separators (149,000 → 149000). All amounts are integer VND.
- Read ONLY printed text. Handwriting (pen) on the bill → ignore entirely.
- confidence is your overall certainty; when blurry/missing → null + low confidence, NEVER guess.`;

/**
 * Parse a model's JSON answer into a ProviderResult. Accepts either the flat
 * shape ({...fields, confidence}) or a nested {fields, confidence} shape, and
 * coerces via the zod schema (fills defaults for missing optional fields).
 *
 * Subtotals are derived from the lines when the bill doesn't print them
 * (template B) or the model left them out — the loyalty split needs both.
 */
export function parseOcrJson(text: string): ProviderResult {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("ocr_no_json");
  const raw = JSON.parse(m[0]) as Record<string, unknown>;

  const hasNested = raw.fields && typeof raw.fields === "object";
  const fieldsObj = (hasNested ? raw.fields : raw) as Record<string, unknown>;

  const confRaw = typeof raw.confidence === "number" ? raw.confidence : fieldsObj.confidence;
  const confidence = typeof confRaw === "number" ? Math.max(0, Math.min(1, confRaw)) : 0.5;

  const fields = deriveSubtotals(ocrFieldsSchema.parse(fieldsObj));
  const raw_text = typeof raw.raw_text === "string" ? raw.raw_text : undefined;

  return { fields, confidence, raw_text };
}
