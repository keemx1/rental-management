'use strict';

/**
 * Deterministic reconciliation-instruction interpreter.
 *
 * Reads management's free-text reconciliation instructions and proposes how the
 * unit's EXISTING payments should be allocated. It never writes, never saves and
 * never invents a payment: it can only suggest filling allocation cells that the
 * manager then reviews on the preview and approves.
 *
 * Why deterministic and not an LLM: this is financial data under a strict safety
 * regime (immutable receipts, no invented payment details, evidence-gated
 * adjustments). A rule-based parser is reproducible, unit-testable, auditable and
 * keeps tenant financial text on the server. Every phrase it consumed is echoed
 * back in `interpretations` so management can see exactly how their words were
 * read and correct the proposal by hand if the reading is wrong.
 *
 * The contract (requirement 2):
 *   - interpret instructions against ACTUAL payment records,
 *   - propose the appropriate allocations,
 *   - request clarification when the instruction is unclear or when amounts and
 *     transaction references do not match the records,
 *   - do not automatically save or overwrite existing records.
 *
 * Month convention: the reconciled month is the anchor. A month mentioned in the
 * instruction resolves against a candidate window (the reconciled month and the
 * three before it), so "October rent" inside a November reconciliation resolves
 * to 2026-10 and is backed by the arrears bucket (see reconciliationEngine).
 */

const CAT_SYNONYMS = [
  { key: 'security_deposit', re: /\b(?:refundable\s+)?security\s+deposit\b|\bsec(?:urity)?\.?\s*dep(?:osit)?\b/i },
  { key: 'water_deposit', re: /\b(?:refundable\s+)?water\s+deposit\b/i },
  { key: 'garbage', re: /\bgarbage\b|\brefuse\b|\bwaste\s+(?:fee|charge)s?\b/i },
  { key: 'water', re: /\bwater\s+(?:charge|charges|consumption|bill|invoice|usage)s?\b|\bwater\s+consumption\b/i },
  { key: 'penalty', re: /\bpenalt(?:y|ies)\b|\bfine\b/i },
  { key: 'agreement', re: /\bagreement\s+(?:fee|charge)s?\b|\bcontract\s+fee\b/i },
  { key: 'arrears', re: /\barrears?\b|\bbrought\s+forward\b|\bb\s*\/\s*f\b/i },
  { key: 'advance', re: /\badvance(?:d)?\b|\boverpay(?:ment)?\b|\bexcess\b|\bcredit\b/i },
  { key: 'rent', re: /\brent\b/i },
  { key: 'other', re: /\bother\s+(?:charge|charges|item|items|fee|fees)\b/i },
];

const MONTH_NAMES = {
  jan: '01', january: '01', feb: '02', february: '02', mar: '03', march: '03',
  apr: '04', april: '04', may: '05', jun: '06', june: '06', jul: '07', july: '07',
  aug: '08', august: '08', sep: '09', sept: '09', september: '09',
  oct: '10', october: '10', nov: '11', november: '11', dec: '12', december: '12',
};

const AMOUNT_RE = /(?:k(?:es|shs?|sh)?\.?\s*)?([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]{1,2})?)\s*(?:\/-|\/=)?/i;
const RECEIPT_FULL_RE = /\b(GEHPM-RCT-\d{6}-\d{6})\b/i;
const RECEIPT_NUM_RE = /\b(?:receipt|rcpt|no\.?|number)\s*#?\s*([0-9]{5,8})\b/i;
const BARE_RECEIPT_RE = /\b([0-9]{6})\b/;
const TXN_REF_RE = /\b(?:transaction|txn|mpesa|m-pesa|code|ref(?:erence)?|bank\s+ref(?:erence)?)\s*(?:code|no\.?|number|#|:)?\s*([A-Z0-9]{5,16})\b/i;

// English words the reference regex would otherwise swallow ("...transaction
// references." -> "references"). A real M-Pesa / bank reference never looks like
// a dictionary word.
const REF_STOPWORDS = new Set([
  'references', 'reference', 'number', 'numbers', 'payment', 'payments',
  'receipt', 'receipts', 'correct', 'category', 'month', 'original', 'using',
  'allocated', 'allocation', 'details', 'please', 'should', 'balance',
]);

const money = (v) => Math.round((Number(v) || 0) * 100) / 100;
const num = (v) => Number(v || 0);

/** "KES 16,000" / "16,000" / "16000" -> 16000 */
function parseAmount(text) {
  const raw = String(text || '').replace(/,/g, '');
  const n = Number(raw);
  return Number.isFinite(n) ? money(n) : null;
}

/** All month strings in a fragment -> [{ month, index, raw }] */
function findMonths(fragment, candidates) {
  const out = [];
  for (const [name, mm] of Object.entries(MONTH_NAMES)) {
    const re = new RegExp(`\\b${name}\\b`, 'i');
    const m = re.exec(fragment);
    if (!m) continue;
    // Prefer an explicit year next to the month name: "October 2026" / "Oct-2026".
    const after = fragment.slice(m.index, m.index + name.length + 8);
    const ym = after.match(new RegExp(`\\b${name}[\\s,–-]*(\\d{4})\\b`, 'i'));
    const year = ym ? ym[1] : null;
    out.push({ month: year ? `${year}-${mm}` : resolveMonthName(mm, candidates), index: m.index, raw: m[0] });
  }
  // Explicit ISO month.
  const iso = /\b(\d{4})-(\d{2})\b/g;
  let im;
  while ((im = iso.exec(fragment))) {
    out.push({ month: `${im[1]}-${im[2]}`, index: im.index, raw: im[0] });
  }
  // Relative months against the reconciled month.
  const rel = /\b(last|previous|prior|this|current|next)\s+month\b/gi;
  let rm;
  while ((rm = rel.exec(fragment))) {
    out.push({ month: resolveRelative(rm[1].toLowerCase(), candidates), index: rm.index, raw: rm[0] });
  }
  return out.sort((a, b) => a.index - b.index);
}

function resolveMonthName(mm, candidates) {
  // No year given: pick the candidate window month whose month-number matches and
  // which is closest to the reconciled month (the last candidate is the anchor).
  const anchor = candidates[candidates.length - 1];
  const anchorYear = Number(String(anchor).slice(0, 4));
  const exact = `${anchorYear}-${mm}`;
  if (candidates.includes(exact)) return exact;
  const prevYear = `${anchorYear - 1}-${mm}`;
  if (candidates.includes(prevYear)) return prevYear;
  return exact;
}

function resolveRelative(word, candidates) {
  const anchor = candidates[candidates.length - 1];
  const idx = candidates.indexOf(anchor);
  if (word === 'this' || word === 'current') return anchor;
  if (word === 'next') return shiftMonth(anchor, 1);
  return candidates[Math.max(0, idx - 1)] || shiftMonth(anchor, -1);
}

function shiftMonth(month, delta) {
  const d = new Date(`${month}-15T12:00:00`);
  d.setMonth(d.getMonth() + delta);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function candidateMonths(month) {
  return [shiftMonth(month, -3), shiftMonth(month, -2), shiftMonth(month, -1), month];
}

/** First category whose vocabulary matches the fragment. */
function findCategory(fragment) {
  for (const c of CAT_SYNONYMS) {
    const m = c.re.exec(fragment);
    if (m) return { key: c.key, index: m.index, raw: m[0] };
  }
  return null;
}

/** Split text into sentence-ish fragments, keeping the offsets for reporting. */
function splitClauses(text) {
  const out = [];
  const re = /[^.;;\n]+[.;;\n]?/g;
  let m;
  while ((m = re.exec(text))) {
    const raw = m[0].trim();
    if (raw) out.push({ text: raw, index: m.index });
  }
  return out;
}

/**
 * Split a sentence on list separators while keeping the leading subject.
 * The comma rule must NOT cut thousands separators: `,(?!\d{3}\b)` only splits
 * when the comma is not followed by a three-digit group.
 */
function splitList(fragment) {
  return fragment
    .split(/,(?!\d{3}\b)|;|\band\b|\bwith\b|\bplus\b/gi)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Match a directive to a real payment. Explicit receipt / transaction reference
 * wins; otherwise an amount match is used, and only when it is unambiguous.
 */
function resolvePayment(directive, receipts, clarifications) {
  // A decomposition's parts resolve against the SUBJECT payment, not their own
  // amounts — the 2,000 / 7,000 / 7,000 pieces all belong to the 16,000 receipt.
  const src = directive.resolution || directive;
  const { receiptRef, txnRef, amount } = src;
  if (receiptRef) {
    const hit = receipts.find((p) =>
      String(p.receipt_number || '').toLowerCase() === receiptRef.toLowerCase());
    if (hit) return hit;
    const tail = receiptRef.slice(-6);
    const byTail = receipts.filter((p) => String(p.receipt_number || '').endsWith(tail));
    if (byTail.length === 1) return byTail[0];
    clarifications.push({
      kind: 'receipt_not_found',
      fragment: directive.fragment,
      question: `Receipt "${receiptRef}" is not one of this unit's ${directive.month} receipts. Which receipt did you mean?`,
      payment_id: null,
    });
    return null;
  }
  if (txnRef) {
    const hit = receipts.find((p) =>
      [p.mpesa_reference, p.cheque_number, p.sender_account]
        .some((v) => String(v || '').toLowerCase() === txnRef.toLowerCase()));
    if (hit) return hit;
    clarifications.push({
      kind: 'transaction_not_found',
      fragment: directive.fragment,
      question: `Transaction reference "${txnRef}" does not match any receipt of this unit for ${directive.month}. Please give the receipt number.`,
      payment_id: null,
    });
    return null;
  }
  if (amount != null) {
    const hits = receipts.filter((p) => Math.abs(num(p.amount) - amount) < 0.01);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      clarifications.push({
        kind: 'amount_ambiguous',
        fragment: directive.fragment,
        question: `KES ${amount.toLocaleString('en-KE')} matches ${hits.length} receipts (${hits.map((p) => p.receipt_number || p.id).join(', ')}). Which receipt is this?`,
        payment_id: null,
      });
      return null;
    }
    clarifications.push({
      kind: 'amount_not_found',
      fragment: directive.fragment,
      question: `No receipt of ${directive.month} has the amount KES ${amount.toLocaleString('en-KE')}. The receipts available are ${receipts.map((p) => `${p.receipt_number || p.id} (KES ${num(p.amount).toLocaleString('en-KE')})`).join(', ')}. Which one did you mean?`,
      payment_id: null,
    });
    return null;
  }
  clarifications.push({
    kind: 'no_reference',
    fragment: directive.fragment,
    question: 'This instruction does not name a receipt, a transaction reference or an amount. Which payment does it apply to?',
    payment_id: null,
  });
  return null;
}

/** Capture a receipt / transaction reference from a fragment, filtering noise. */
function readRefs(fragment) {
  const receiptRef = (RECEIPT_FULL_RE.exec(fragment)
    || RECEIPT_NUM_RE.exec(fragment)
    || BARE_RECEIPT_RE.exec(fragment) || [])[1] || null;
  const txnRaw = (TXN_REF_RE.exec(fragment) || [])[1] || null;
  const txnRef = txnRaw && !REF_STOPWORDS.has(txnRaw.toLowerCase()) ? txnRaw : null;
  return { receiptRef, txnRef };
}

/**
 * Read one sentence into zero or more allocation directives.
 */
function readSentence(sentence, candidates) {
  const directives = [];
  const months = findMonths(sentence.text, candidates);
  const firstMonth = months.length ? months[0].month : null;

  // "the X comprises A, B and C" / "made up of" / "consists of" / "split as".
  const decomposition = /\b(?:comprises?|comprising|made\s+up\s+of|consists?\s+of|consisting\s+of|allocated?\s+as|split\s+as|broken\s+down\s+as|being)\b/i.exec(sentence.text);
  const isAdditional = /\badditional\b/i.test(sentence.text);

  // "This is not an overpayment" and "an overpayment of X was incorrectly
  // recorded" both mean: do NOT book this money as advance / overpayment.
  const isExplicitNegation = /\b(?:this|that|it)\s+(?:is|was)\s+not\s+(?:an?\s+)?(?:overpayment|advance|excess|credit)\b/i.test(sentence.text);
  const isRecordedInError = /\b(?:incorrectly|wrongly|erroneously|mistakenly)\s+(?:recorded|booked|shown|captured|entered)\b/i.test(sentence.text)
    && /\b(?:overpayment|advance|excess|credit)\b/i.test(sentence.text);

  // The decomposition's parts belong to the SUBJECT payment, not to their own
  // amounts: "the 16,000 comprises 2,000 garbage, 7,000 deposit and 7,000 rent"
  // allocates all three against the 16,000 receipt.
  let subjectResolution = null;
  if (decomposition) {
    const head = sentence.text.slice(0, decomposition.index);
    const subjectAmt = AMOUNT_RE.exec(head);
    subjectResolution = {
      amount: subjectAmt ? parseAmount(subjectAmt[1]) : null,
      ...readRefs(head),
    };
  }

  // Clause list: either the decomposition tail or the whole sentence.
  let parts;
  if (decomposition) {
    const tail = sentence.text.slice(decomposition.index + decomposition[0].length);
    parts = splitList(tail);
  } else {
    parts = splitList(sentence.text);
  }

  for (const part of parts) {
    const amtM = AMOUNT_RE.exec(part);
    if (!amtM) continue;
    const amount = parseAmount(amtM[1]);
    if (amount == null || amount <= 0) continue;
    const cat = findCategory(part);
    if (!cat) continue;
    const partMonths = findMonths(part, candidates);
    // Only a rent allocation inherits the sentence's month ("KES 7,000 October
    // rent"); a non-rent item without its own month belongs to the reconciled
    // month, never to a month merely mentioned nearby.
    const month = partMonths.length
      ? partMonths[0].month
      : (cat.key === 'rent' && firstMonth ? firstMonth : candidates[candidates.length - 1]);
    const refs = readRefs(part);
    directives.push({
      fragment: part.trim(),
      sentence: sentence.text,
      amount,
      category: cat.key,
      category_raw: cat.raw,
      month,
      receiptRef: refs.receiptRef,
      txnRef: refs.txnRef,
      resolution: subjectResolution,
      negated: false,
      additional: isAdditional,
      fromDecomposition: !!decomposition,
    });
  }

  const negation = isExplicitNegation || isRecordedInError;
  if (negation) {
    // The negation applies to the money this sentence (or the one before it)
    // talked about — never to the decomposition that follows it.
    for (const d of directives) {
      if (d.category === 'advance') d.negated = true;
    }
  }
  return { directives, negation, months, isRecordedInError };
}

/**
 * Interpret management's instructions against the unit's real payment records.
 *
 * @param {object}  input
 * @param {string}  input.text       the free-text instructions
 * @param {string}  input.month      reconciled month (YYYY-MM)
 * @param {Array}   input.receipts   the unit's period payments (id, amount, refs)
 * @param {object}  [input.current]  current allocation per payment (to clear "not an overpayment")
 * @returns {object} { interpretations, proposal, clarifications, notes, coverage }
 */
function interpretInstruction({ text, month, receipts = [], current = {} }) {
  const candidates = candidateMonths(month);
  const clarifications = [];
  const notes = [];
  const interpretations = [];
  const source = String(text || '').trim();

  if (!source) {
    return {
      interpretations, proposal: null, clarifications: [{
        kind: 'empty',
        fragment: '',
        question: 'Enter the reconciliation instructions first.',
        payment_id: null,
      }], notes, coverage: { receipts_covered: 0, receipts_total: receipts.length },
    };
  }

  const sentences = splitClauses(source);
  const allDirectives = [];
  let prevStart = 0;
  for (const sentence of sentences) {
    const r = readSentence(sentence, candidates);
    // "This is not an overpayment." carries no amount of its own — it negates the
    // advance directive of the sentence before it.
    if (r.negation && !r.directives.length) {
      for (let i = prevStart; i < allDirectives.length; i++) {
        if (allDirectives[i].category === 'advance') allDirectives[i].negated = true;
      }
    }
    prevStart = allDirectives.length;
    allDirectives.push(...r.directives);
    for (const d of r.directives) {
      interpretations.push({
        fragment: d.fragment,
        read_as: {
          amount: d.amount,
          category: d.category,
          month: d.month,
          receipt: (d.resolution || d).receiptRef,
          transaction: (d.resolution || d).txnRef,
          negated: d.negated,
          part_of: d.resolution ? d.resolution.amount : null,
        },
      });
    }
    if (r.isRecordedInError) {
      notes.push('Read as an error statement: the recorded overpayment is to be removed and re-allocated.');
    }
  }

  const allocating = allDirectives.filter((d) => !d.negated);
  const proposal = {
    month,
    receipts: (receipts || []).map((p) => ({
      payment_id: p.id,
      rent: 0,
      rentByMonth: {},
      security_deposit: 0,
      water_deposit: 0,
      garbage: 0,
      water: 0,
      penalty: 0,
      arrears: 0,
      agreement: 0,
      other: 0,
      advance: 0,
    })),
    charges: null,
    opening: null,
  };
  const byId = new Map(proposal.receipts.map((r) => [String(r.payment_id), r]));

  for (const d of allocating) {
    const payment = resolvePayment(d, receipts, clarifications);
    if (!payment) continue;
    const row = byId.get(String(payment.id));
    if (!row) continue;
    if (d.category === 'rent') {
      const target = d.month || month;
      row.rentByMonth[target] = money((row.rentByMonth[target] || 0) + d.amount);
      row.rent = money(row.rent + d.amount);
    } else {
      row[d.category] = money((row[d.category] || 0) + d.amount);
    }
  }

  // Coverage + arithmetic checks against the real receipts.
  let covered = 0;
  for (const p of receipts || []) {
    const row = byId.get(String(p.id));
    const allocated = row
      ? money(row.security_deposit + row.water_deposit + row.garbage + row.water
        + row.penalty + row.arrears + row.agreement + row.other + row.advance + row.rent)
      : 0;
    const diff = money(num(p.amount) - allocated);
    if (Math.abs(diff) < 0.01) { covered++; continue; }
    if (allocated > 0) {
      clarifications.push({
        kind: 'receipt_incomplete',
        fragment: '',
        question: `Receipt ${p.receipt_number || p.id} (KES ${num(p.amount).toLocaleString('en-KE')}) has KES ${diff.toLocaleString('en-KE')} not yet covered by the instructions. Where should it go?`,
        payment_id: p.id,
      });
    } else {
      clarifications.push({
        kind: 'receipt_untouched',
        fragment: '',
        question: `Receipt ${p.receipt_number || p.id} (KES ${num(p.amount).toLocaleString('en-KE')}) is not mentioned in the instructions. How should it be allocated?`,
        payment_id: p.id,
      });
    }
  }

  // A decomposition must add up to its subject amount.
  for (const s of sentences) {
    const dec = /\b(?:comprises?|made\s+up\s+of|consists?\s+of)\b/i.exec(s.text);
    if (!dec) continue;
    const subject = AMOUNT_RE.exec(s.text.slice(0, dec.index));
    const tail = s.text.slice(dec.index + dec[0].length);
    const sum = splitList(tail).reduce((acc, part) => {
      const m = AMOUNT_RE.exec(part);
      return m ? money(acc + (parseAmount(m[1]) || 0)) : acc;
    }, 0);
    if (subject) {
      const expected = parseAmount(subject[1]);
      if (expected != null && Math.abs(expected - sum) >= 0.01) {
        clarifications.push({
          kind: 'decomposition_mismatch',
          fragment: s.text,
          question: `The instruction says KES ${expected.toLocaleString('en-KE')} comprises the listed items, but those add up to KES ${sum.toLocaleString('en-KE')} (difference KES ${money(expected - sum).toLocaleString('en-KE')}). Please correct the figures.`,
          payment_id: null,
        });
      }
    }
  }

  // Clearing a recorded overpayment: tell management what is being undone.
  const negatedAmount = allDirectives.filter((d) => d.negated).reduce((s, d) => s + d.amount, 0);
  if (negatedAmount > 0) {
    notes.push(`KES ${negatedAmount.toLocaleString('en-KE')} is to be removed from "Advance / overpayment" and re-allocated to the categories above.`);
  }

  return {
    interpretations,
    proposal: allocating.length ? proposal : null,
    clarifications,
    notes,
    coverage: { receipts_covered: covered, receipts_total: receipts.length },
  };
}

module.exports = {
  interpretInstruction,
  candidateMonths,
  findCategory,
  findMonths,
  parseAmount,
  splitClauses,
  CAT_SYNONYMS,
};
