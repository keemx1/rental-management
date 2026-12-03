# Reconciliation Desk — property-based finalized-month reconciliation

Management-only module (Reconcile in the sidebar). It is the system for
reconciling a **closed reporting month property by property and unit by unit**
from the original receipts, and the saved results are the authoritative source
of the Enhanced Monthly Report.

## End-to-end workflow

**SELECT FINALIZED MONTH → SELECT PROPERTY → ENTER UNIT → RETRIEVE ORIGINAL
RECORDS → VERIFY → EDIT WHERE NECESSARY → PASTE INSTRUCTIONS → READ & PROPOSE
ALLOCATION → CHECK → APPROVE & SAVE UNIT → BACK TO THE PROPERTY DASHBOARD →
NEXT UNIT → CONFIRM CORRECT UNITS → CLOSE PROPERTY → NEXT PROPERTY → MONTHLY
REVIEW → FINAL APPROVAL → REPORTS REGENERATED.**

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
8. **Management verification checklist** — automatic checks plus the three
   essential hand-ticked attestations (no extra payments / artificial receipts,
   no water charge wrongly added or removed, correction preview reviewed). The
   **integrity** checks must pass (all receipts retrieved, allocations equal
   receipts, nothing left unallocated) and the attestations must be ticked before
   saving. The **target-state** figures (outstanding 0 / overpayment 0 / status
   CLEARED) are disclosed but never refuse a correct allocation that legitimately
   leaves an advance or a partial payment. There is no separate "explanation
   recorded" box and no verification note.
9. **Approve & Save** — needs `confirmed`, one short correction reason (10+ chars)
   and the ticked checklist. Nothing else is typed and no second signing or extra
   screen is required. It writes, in ONE transaction and fully automatically: the
   corrected per-receipt allocations (payment history), the tenant counters
   (account + rent / advance / arrears / deposit balances), and audited
   `reconciliation_allocation` + `reconciliation_correction` rows. Each unit is
   saved independently; the module then returns to the same property's dashboard
   with the month and property retained.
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

## Management instructions (Dec 2026 enhancement)

**Requirement:** management should be able to *explain* how a tenant's existing
payments should be allocated, in ordinary written words, and have the system work
out the allocations — instead of only clicking numbers into a grid.

A dedicated **Reconciliation instructions** box sits before the allocation editor.
Management pastes or types instructions, for example:

> The system has incorrectly recorded an overpayment of KES 16,000 for this
> tenant. This is not an overpayment. The KES 16,000 comprises KES 2,000 garbage
> fee, KES 7,000 security deposit and KES 7,000 October rent. The additional
> KES 7,000 payment is for November rent. Recalculate the November balance.

**Read instructions & propose allocation** interprets those words and fills the
allocation table for review. The interpreter is **deterministic and server-side**
(`backend/services/reconciliationInterpreter.js`) — no external service, no
tenant financial text ever leaves the machine, and the same words always give the
same reading. Every phrase it consumed is echoed back as *How your words were
read*, so management can see the reading and correct it by hand.

Safety contract:

- **Instructions never write.** They can only fill the editable allocation cells.
  Nothing is saved until Approve & Save.
- **Nothing is invented.** An amount that matches no receipt, a receipt number
  that does not exist, or figures that do not add up are answered with a specific
  clarification question — never guessed.
- **A receipt is only allocated to a real payment of the unit.** References are
  matched against the actual `payments` rows.

Understood phrasings include `X comprises A, B and C`, `KES n garbage fee`,
`KES n October rent`, `the additional KES n payment is for …`, `receipt 003208`,
`transaction SGH7X2`, and `this is not an overpayment` (which clears the
overpayment rather than allocating it).

## Month-labelled rent

Rent is allocated to a **named month** — `Rent – October 2026`, `Rent – November
2026` — rather than to a single anonymous rent bucket. The editor shows one rent
column per month, and the preview lists each month as its own row.

Storage keeps the report's existing two buckets, so the report maths is untouched:

| Allocated to | Lands in | Meaning |
|---|---|---|
| the reconciled month or later | `rentSettled` | this month's rent |
| an **earlier** month | `arrearsSettled` | settles brought-forward arrears |

That mapping is deliberate: brought-forward arrears *are* earlier-month unpaid
rent, so "Rent – October" is the management-facing name for the arrears bucket.
`allocation_breakdown.rentByMonth` is stored alongside so a later reconciliation
and the audit trail can still see which month each allocation settled.

The preview's allocation table shows **every** category even at zero and keeps
refundable deposits, one-time charges, recurring monthly charges and
previous-month settlements visibly distinguished. Per receipt it shows the
receipt number, transaction code / bank reference, payment date, original amount,
the allocation of that transaction and the reporting month each allocation
settles. A final panel reports total received, total allocated, unallocated,
opening arrears / advance / credit, the remaining rent balance and the final
tenant position.

Validation: the per-month rent split must equal the rent total.

## Edit / Reopen a saved reconciliation

A saved reconciliation is **never permanently locked**. `EDIT / REOPEN this
reconciliation` reopens it for correction. The reopen is explicit, requires a
reason and `confirmed`, and is itself audited (`reconciliation_reopened`). The
original saved version is preserved — a second save writes a second
`reconciliation_allocation` row, never an overwrite.

Reopening a unit of a **closed property** also voids that closure
(`reconciliation_property_reopened`), so the month cannot stay approved on figures
that are being changed.

Once the month is **MONTH RECONCILED – APPROVED**, an approved month must not
drift silently:

- `POST /units/:code/save` is refused (409, `requires_reopen`) unless the unit is
  currently `REOPENED – CORRECTION REQUIRED`.
- `POST /units/:code/reopen` demands a **separately-named override** with its own
  reason of 20+ characters (409, `requires_override`), and records
  `reconciliation_month_reopened` — an explicit, audited act. Reopening voids the
  month's approval until it is approved again.

## Streamlined approval (Dec 2026 simplification)

The correction process is deliberately short:

**READ INSTRUCTIONS → PROPOSE ALLOCATION → CHECK → APPROVE & SAVE.**

1. Paste the management instructions and click **Read instructions & propose
   allocation** — the interpreter fills the allocation and the proposed figures.
2. Management checks the proposed figures and allocation (the preview).
3. Click **Approve & Save** — everything downstream is applied automatically.

Management types **one** short correction reason and ticks the verification
checkboxes. There is no separate management explanation (the correction reason is
the single recorded explanation; the instructions are kept as audit context), no
verification note, no second signed correction, and no extra correction screen.

Every approved correction permanently captures exactly three approval records —
the **correcting user**, the **date & time**, and the **correction reason** —
alongside the full original & corrected figures. The instructions and the ticked
checklist are stored as context when present, but are never a required extra step.

After **Approve & Save** the system automatically: saves the approved allocation,
updates the tenant's authoritative account and Payment History, updates the rent /
advance / arrears / deposit balances and every Enhanced Monthly Report sheet,
re-runs the reconciliation validation, records the complete before/after audit
history, and shows a success confirmation. No additional manual application is
needed; a genuine validation error names the exact error and blocks the save.

**Open Case is always available** — including for approved and closed cases. A
case can be reopened, its history reviewed, and another correction previewed and
approved. Every new correction writes a separate audit entry; previous approved
corrections are never deleted or overwritten.

The old parallel "signed-counter correction" (`/tenants/:code/correct` and its
patch what-if preview) was **removed** so Approve & Save is the single correction
write path. The read-only Open Case preview (current counters + audit history) is
unchanged. Per-tenant isolation is unchanged: opening a unit clears the
instruction and reason fields.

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
- **Validation gates only genuine errors** — an unallocated amount, an imbalanced
  allocation or an error-level flag blocks the save and names the exact problem;
  the target-state figures (outstanding 0 / overpayment 0 / status CLEARED) are
  disclosed but never refuse a correct allocation that legitimately leaves an
  advance, overpayment or partial payment (Dec 2026 simplification).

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

- `tests/test_reconciliation_instructions.js` — the Dec 2026 enhancements: the
  written-instruction interpreter against the worked example above (including the
  clarification paths: unclear text, unknown receipt, figures that do not add up),
  month-labelled rent and the complete preview table, the bucket mapping (earlier
  month → arrears), edit / reopen with the original preserved, and the
  approved-month guard with its named override, and month-label hygiene (a
  cleared rent split must not leave stale labels behind in the stored
  allocation). **75 checks.**
- `tests/test_reconciliation_allocation.js` — the BH23 November 2026 case
  (receipts 17,000/14,000/2,200, the mis-classified KES 3,000 refundable water
  deposit, a live KES 800 water invoice): preview read-only, save guards,
  receipt identity immutability, preview/report fidelity, idempotency.
- `tests/test_reconciliation_workflow.js` — the property workflow: finalized
  months only, five progress counters, scoped unit lookup, independent saves,
  confirm-no-changes, complete vs exceptional property closure, monthly review
  and approval with report regeneration, isolation between properties and
  months, and completed work surviving a session.

