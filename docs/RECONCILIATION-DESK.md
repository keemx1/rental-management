# Reconciliation Desk — property-based finalized-month reconciliation

Management-only module (Reconcile in the sidebar). It is the system for
reconciling a **closed reporting month property by property and unit by unit**
from the original receipts, and the saved results are the authoritative source
of the Enhanced Monthly Report.

## End-to-end workflow

**SELECT FINALIZED MONTH → SELECT PROPERTY → ENTER UNIT → RETRIEVE ORIGINAL
RECORDS → VERIFY → EDIT WHERE NECESSARY → CORRECT ALLOCATIONS → PREVIEW →
MANAGEMENT APPROVAL → SAVE UNIT → BACK TO THE PROPERTY DASHBOARD → NEXT UNIT →
CONFIRM CORRECT UNITS → CLOSE PROPERTY → NEXT PROPERTY → MONTHLY REVIEW →
FINAL APPROVAL → REPORTS REGENERATED.**

1. **Scope** — reporting month (only closed / finalized months are offered) and
   property. The selection is kept for the whole session (survives leaving the
   module, changing screens and logging out) and is shown as a session chip on
   every panel.
2. **Property reconciliation dashboard** — every registered unit of that
   property/month with its state, and the five progress counters:
   *Total registered units · Corrected & saved · Confirmed (no changes) · Needs
   verification · Pending*. Unit lookup by unit number is scoped to the selected
   property and month — a unit of another property is refused, never opened.
3. **Original report** — the unit's report row for the selected month, labelled
   `ORIGINAL <month> REPORT — NOT YET CORRECTED`, plus every receipt (number,
   date, amount, M-Pesa/bank reference), its allocation, water invoices,
   penalties and the tenancy record. Original figures are always distinguished
   from current live account counters.
4. **Charges & opening balances** — rent, refundable security deposit,
   refundable water deposit, garbage, water consumption, penalties, agreement
   fee, other applicable charges and the B/F arrears / advance / credit.
5. **Payment allocation** — every receipt split across the categories. Receipt
   numbers, dates, amounts and references are locked and can never be altered.
6. **Consolidated allocation** — category totals and the balance check
   (`allocations must equal receipts`; genuine excess goes under "Advance /
   overpayment").
7. **Correction preview** — original vs corrected side by side, computed by the
   **real report builder** with the proposed values, so the preview and the
   saved report cannot disagree. Flags disclose anything management must decide.
8. **Management verification checklist** — automatic checks plus hand-ticked
   attestations. Every item must pass/tick before saving.
9. **Final Approval & Save** — needs `confirmed`, a reason (10+ chars), a
   management explanation (20+ chars) and the ticked checklist. It writes, in
   ONE transaction: the corrected allocations, the tenant ledgers, and audited
   `reconciliation_allocation` + `reconciliation_correction` rows (full
   before/after of every receipt, previous counters, explanation, fingerprint).
   Each unit is saved independently; the module then returns to the same
   property's dashboard with the month and property retained.
10. **CONFIRM RECORDS CORRECT — NO CHANGES REQUIRED** — for units whose records
    are already right. It is an attestation: no payment, receipt, allocation or
    financial record is created or changed. It is tracked **separately** from
    corrected units and cannot be applied to a unit that already has a saved
    correction (and never duplicates).
11. **CLOSE PROPERTY RECONCILIATION** — shows the summary and the exact unit
    numbers still outstanding. *Complete* mode is refused while anything is
    unresolved. *Exceptional* mode needs a reason and an explicit acknowledgement
    of every outstanding unit, and is recorded as `CLOSED WITH EXCEPTIONS` —
    never as full completion.
12. **Final monthly reconciliation** — all properties of the month with their
    progress and closure state. **Final Monthly Approval** requires every
    property closed, records management's approval, and regenerates the month's
    report documents from the approved corrected records (the Enhanced Monthly
    Report, its Executive Summary and all dependent sheets are computed live
    from those records, so every download reflects them).

## Guarantees

- **Idempotent** — saving the identical reconciliation twice is refused; the
  same unit is never confirmed twice; a month is never approved twice.
- **Preview == saved report** — `tests/test_reconciliation_allocation.js`
  asserts the previewed row equals the row the report shows after saving.
- **No messages, no documents from corrections** — the workflow never notifies
  a tenant; only final monthly approval regenerates report documents.
- **Cycle safety** — counters describing the LIVE rent cycle
  (`rent_paid_this_month`, `garbage_fee_paid`) are written only when the
  reconciled month is the tenant's current cycle. A past-month reconciliation
  can never mark the live month as paid, and payment dates are never moved
  (October payments covering November keep their October dates).
- **Scope isolation** — corrections in one property never touch another; the
  property dashboard and monthly totals only include that property's units.
- **Never silently complete** — unchecked units stay visible in the closure
  summary and block a complete closure.

## Refundable water deposit

A refundable WATER deposit is a separate category from the refundable security
deposit (`tenants.water_deposit_amount` / `water_deposit_paid`, allocation key
`waterDepositSettled`). The report's Refundable Deposits column shows the
**combined** figure while the records keep the split (row fields
`deposit_security` / `deposit_water`). Actual water bills stay separate from
refundable deposits. When a deposit was mis-recorded as a recurring water
charge, clear BOTH recurring fields ("Recurring water charge" and "… — paid"):
leaving the paid value behind silently hides a real water invoice.

Migration: `node backend/scripts/migrate-water-deposits.js` (also in schema.sql
for fresh installs).

## Reconciliation states

| State | Meaning | Record |
|---|---|---|
| `PENDING` | not processed yet | — |
| `FLAGGED – NEEDS VERIFICATION` | pending with data flags (unallocated money, evidence-gated adjustments, unexplained overpayment) | — |
| `RECONCILED – SAVED` | audited correction applied | `reconciliation_allocation` |
| `CONFIRMED – NO CHANGES` | management attested the records | `reconciliation_confirmed` |
| `CLOSED` / `CLOSED WITH EXCEPTIONS` | property processed | `reconciliation_property_closed` |
| `MONTH RECONCILED – APPROVED` | month approved, reports regenerated | `reconciliation_month_approved` |

## Reserved correction reasons

These exact texts unlock evidence-gated report adjustments and are rejected as
reconciliation reasons (use your own words):
`deposit shortfall is not rent arrears`, `correct water charge to signed
invoice…`, `counters authoritative…`.

## Running the stack without seizing the WhatsApp session

Only ONE running server may hold the WhatsApp session. For tests or a
non-live machine:

```
SKIP_WHATSAPP_CONNECT=1 node backend/server.js
```

This skips the Baileys connection and the queue worker. The regression suites
(`tests/`) expect a local server on `http://127.0.0.1:3003` for their HTTP
sections — start it with this flag first.

## Tests

- `tests/test_reconciliation_allocation.js` — the BH23 November 2026 case
  (receipts 17,000/14,000/2,200, the mis-classified KES 3,000 refundable water
  deposit, a live KES 800 water invoice): preview read-only, save guards,
  receipt identity immutability, preview/report fidelity, idempotency.
- `tests/test_reconciliation_workflow.js` — the property workflow: finalized
  months only, five progress counters, scoped unit lookup, independent saves,
  confirm-no-changes, complete vs exceptional property closure, monthly review
  and approval with report regeneration, isolation between properties and
  months, and completed work surviving a session.

