# Reconciliation Desk — per-receipt allocation workflow

Management-only module (Reconcile in the sidebar). It is the tool for fixing a
unit's monthly figures **from the original receipts**, and the saved result is
the authoritative source of the Enhanced Monthly Report.

## Workflow

1. **Scope** — pick the reporting month and the property, then load the unit
   list. The property dashboard shows each unit's received / outstanding /
   overpayment figures and whether it is `RECONCILED – SAVED` for that month.
2. **Original report** — the unit's current report row, labelled
   `ORIGINAL <month> REPORT — NOT YET CORRECTED`. Retrieval never changes data.
3. **Charges & opening balances** — confirm rent, refundable security deposit,
   refundable water deposit, garbage, water consumption, penalties, agreement
   fee and the B/F (brought-forward) arrears/advance/credit. Water consumption
   comes from the recorded water invoice when one exists (edit the invoice in
   the water register instead of the field).
4. **Payment allocation** — allocate every receipt across the nine categories
   (rent, security deposit, water deposit, garbage, water, penalty, arrears,
   agreement fee, advance/overpayment). Receipt numbers, dates, amounts and
   M-Pesa/bank references are locked and can never be altered.
5. **Consolidated allocation** — live category totals and the balance check
   (`allocations must equal receipts`, genuine excess goes under
   "Advance / overpayment").
6. **Correction preview** — original vs corrected side by side, computed by the
   **real report builder** with the proposed values, so the preview and the
   saved report cannot disagree. Flags disclose anything management must decide
   (e.g. an unsettled water invoice, or the evidence rule that clears a
   balance).
7. **Management verification checklist** — automatic checks plus hand-ticked
   attestations. Every item must pass/tick before saving.
8. **Final Approval & Save** — needs `confirmed`, a reason (10+ chars), a
   management explanation (20+ chars) and the ticked checklist. It writes, in
   ONE transaction: the corrected allocations, the tenant ledgers (deposit /
   water deposit / recurring charge slots), and an audited
   `reconciliation_allocation` row with the full before/after of every receipt,
   the previous counters, the explanation and a fingerprint. A
   `reconciliation_correction` row keeps the signed-counter surfaces consistent.

## Guarantees

- **Idempotent** — saving the identical reconciliation twice is refused
  (`already_saved`); receipts are never duplicated or renumbered.
- **Preview == saved report** — `tests/test_reconciliation_allocation.js`
  asserts the previewed row equals the row the report shows after saving.
- **No messages, no documents** — the workflow never notifies a tenant.
- **Cycle safety** — counters that describe the LIVE rent cycle
  (`rent_paid_this_month`, `garbage_fee_paid`) are only written when the
  reconciled month is the tenant's current cycle. A past-month reconciliation
  can never mark the current month as paid.

## Refundable water deposit

A refundable WATER deposit is a separate category from the refundable security
deposit (`tenants.water_deposit_amount` / `water_deposit_paid`, allocation key
`waterDepositSettled`). The report's Refundable Deposits column shows the
**combined** figure while the records keep the split (row fields
`deposit_security` / `deposit_water`). When a deposit was mis-recorded as a
recurring water charge, clear BOTH recurring fields ("Recurring water charge"
and "… — paid"): leaving the paid value behind silently hides a real water
invoice.

Migration: `node backend/scripts/migrate-water-deposits.js` (also in schema.sql
for fresh installs).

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

This skips the Baileys connection and the queue worker. The regression suite
(`tests/`) expects a local server on `http://127.0.0.1:3003` for its HTTP
sections — start it with this flag first.
