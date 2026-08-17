// Runs the whole post-OCR decision pipeline on the bundled fixtures — no API
// key, no database, no network. The fixtures simulate what Gemini returns for
// the two fake sample bills in fixtures/*.txt; everything downstream of the
// model is the real logic.
//
//   npx tsx src/demo.ts

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseOcrJson } from "./prompt";
import { validateBillMath } from "./bill-math";
import { evaluateBillPhone } from "./phone-gate";
import { billIdempotencyKey } from "./bill-key";
import { evaluateEligibility, type AntiFraudThresholds } from "./eligibility";
import { checkRateLimit } from "./rate-limit";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const SHOP_PHONES = ["0900000001", "0900000002"];
const EXPECTED_MERCHANTS = ["Rack & Cue Billiards", "Rack & Cue Club"];
const THRESHOLDS: AntiFraudThresholds = {
  billMaxAgeHours: 0, // age gate off — de-dup already makes old bills single-claim
  lowConfidenceAction: "flag",
  minTotalVnd: 10_000,
  maxTotalVnd: 50_000_000,
  ocrConfidenceThreshold: 0.8,
};

// Fixed clock so the demo is deterministic: the fixtures are printed on
// 2026-08-18 (local +07), and "now" is that evening.
const NOW = new Date("2026-08-18T20:00:00+07:00");

const claimedKeys = new Set<string>();
const usedImageHashes = new Set<string>();

type Scenario = {
  name: string;
  fixture: string;
  loggedInPhone: string;
  imageHash: string;
  mutate?: (raw: Record<string, unknown>) => void;
};

function runScenario(s: Scenario) {
  console.log(`\n━━ ${s.name}`);
  const raw = JSON.parse(readFileSync(join(FIXTURES, s.fixture), "utf8")) as Record<string, unknown>;
  s.mutate?.(raw);

  // 1 · Parse + coerce (zod) + derive subtotals in code
  const { fields, confidence } = parseOcrJson(JSON.stringify(raw));
  console.log(
    `  parsed: ${fields.merchant} · bill_no=${fields.bill_no} · total=${fields.total.toLocaleString()}₫ · subtotals(goods/hours)=${fields.subtotal_goods.toLocaleString()}/${fields.subtotal_hours.toLocaleString()} (derived in code, not trusted from the model)`,
  );

  // 2 · Phone gate — bill must carry the logged-in member's phone
  const phoneGate = evaluateBillPhone({
    billPhoneRaw: fields.customer_phone,
    customerPhone: s.loggedInPhone,
    shopPhones: SHOP_PHONES,
  });
  if (!phoneGate.ok) {
    console.log(`  ✗ REJECTED at phone gate: ${phoneGate.code}`);
    return;
  }
  console.log(`  ✓ phone gate: bill phone matches account ${phoneGate.phone}`);

  // 3 · Arithmetic validation
  const math = validateBillMath(fields);
  console.log(`  ${math.ok ? "✓" : "⚠"} bill math: ${math.ok ? "consistent" : math.flags.join(",")}`);

  // 4 · Idempotency key + image-hash de-dup
  const key = billIdempotencyKey({
    merchant: fields.merchant,
    zone: fields.zone,
    table: fields.table,
    checkInAt: fields.check_in_at,
    billNo: fields.bill_no,
    billType: fields.bill_type,
  });

  // 5 · Rate limit (per customer per hour)
  const rl = checkRateLimit(`scan:${s.loggedInPhone}`, 5, 3_600_000);
  if (!rl.ok) {
    console.log(`  ✗ REJECTED by rate limit (retry in ${Math.round(rl.retryAfterMs / 1000)}s)`);
    return;
  }

  // 6 · Eligibility — hard rejects + soft flags → auto-approve or human review
  const verdict = evaluateEligibility(
    {
      total: fields.total,
      printedAt: fields.printed_at,
      checkInAt: fields.check_in_at,
      confidence,
      mathOk: math.ok,
      merchant: fields.merchant,
      expectedMerchants: EXPECTED_MERCHANTS,
      imageHashAlreadyUsed: usedImageHashes.has(s.imageHash),
      billKeyAlreadyClaimed: claimedKeys.has(key),
      now: NOW,
    },
    THRESHOLDS,
  );

  if (!verdict.ok) {
    console.log(`  ✗ REJECTED: ${verdict.code}`);
    return;
  }
  claimedKeys.add(key);
  usedImageHashes.add(s.imageHash);
  console.log(
    verdict.status === "approved"
      ? `  ✓ AUTO-APPROVED → points credited (idempotency key ${key.slice(0, 12)}…)`
      : `  ⚠ HELD FOR REVIEW: ${verdict.flags.join(",")} → admin queue, no auto-credit`,
  );
}

const scenarios: Scenario[] = [
  {
    name: "Happy path — template A, phone matches, math consistent",
    fixture: "ocr-output-template-a.json",
    loggedInPhone: "0900000015",
    imageHash: "img-a-1",
  },
  {
    name: "Happy path — template B (subtotals recomputed from lines)",
    fixture: "ocr-output-template-b.json",
    loggedInPhone: "0387000042",
    imageHash: "img-b-1",
  },
  {
    name: "Fraud: claiming someone else's bill (phone mismatch)",
    fixture: "ocr-output-template-a.json",
    loggedInPhone: "0912345678",
    imageHash: "img-a-2",
  },
  {
    name: "Fraud: same physical bill scanned again from a new photo",
    fixture: "ocr-output-template-a.json",
    loggedInPhone: "0900000015",
    imageHash: "img-a-3", // different photo — bill_no idempotency still catches it
  },
  {
    name: "Walk-in bill — card line holds 'KL', not a phone",
    fixture: "ocr-output-template-b.json",
    loggedInPhone: "0387000042",
    imageHash: "img-b-2",
    mutate: (raw) => {
      raw.customer_phone = "KL";
    },
  },
  {
    name: "OCR misread the total → flagged for human review, not auto-credited",
    fixture: "ocr-output-template-b.json",
    loggedInPhone: "0387000042",
    imageHash: "img-b-3",
    mutate: (raw) => {
      raw.bill_no = "197556"; // a different physical bill
      raw.total = 1_730_000; // decimal-place misread: 173,000 → 1,730,000
    },
  },
];

console.log("Receipt-OCR fraud-control pipeline — demo over fake fixtures");
for (const s of scenarios) runScenario(s);
console.log("\nDone. Every decision above was made by deterministic, unit-tested code — the LLM only transcribed the paper.");
