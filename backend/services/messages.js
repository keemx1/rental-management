/**
 * Payment and monthly reminder WhatsApp templates.
 */
const whatsapp = require('../config/whatsapp');

const store = require('../storage/store');

function formatKes(n) {
  return Number(n).toLocaleString('en-KE', { maximumFractionDigits: 0 });
}

function firstNameUpper(name) {
  return String(name || 'Tenant').trim().split(/\s+/)[0].toUpperCase();
}

function fullNameUpper(name) {
  return String(name || 'Tenant').trim().toUpperCase();
}

const FULL_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/**
 * Monthly rent reminder sent on the 3rd of every month.
 * Only sent to tenants with outstanding rent for the current month.
 */
function buildMonthlyInitialReminder(tenant) {
  const name = fullNameUpper(tenant.name);
  const houseName = tenant.property_name || '';
  const unitCode = tenant.tenant_code || '';
  const rentAmount = Number(tenant.rent_amount || 0);
  const formattedRent = formatKes(rentAmount);

  const now = new Date();
  const currentMonth = FULL_MONTHS[now.getMonth()];
  const currentYear = now.getFullYear();
  const dueDay = 5;
  const daysRemaining = dueDay - now.getDate();
  const daysLabel = daysRemaining <= 1 ? '1 day' : `${daysRemaining} days`;

  const dueDate = `${ordinalSuffix(dueDay)} ${currentMonth} ${currentYear}`;

  let paymentSection = '';
  const method = (tenant.payment_method) || 'paybill';
  if (method === 'till') {
    const till = tenant.till_number || '—';
    const tillName = tenant.till_name || '';
    paymentSection = `Payment Method: Buy Goods Till\nTill Number: ${till}${tillName ? ` (${tillName})` : ''}`;
  } else {
    const paybill = tenant.payment_paybill || '4186787';
    const accountFmt = tenant.account_number_format || '';
    const account = accountFmt ? accountFmt.replace(/\{\{tenant_code\}\}/g, unitCode) : unitCode;
    paymentSection = `Payment Method: M-PESA PayBill\nPayBill: ${paybill}\nAccount: ${account}`;
  }

  return (
    `Dear ${name},\n\n` +
    `This is a friendly reminder from GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS that the rent for ${houseName} – Unit ${unitCode} is due in ${daysLabel}, on ${dueDate}.\n\n` +
    `Amount Due: KES ${formattedRent}\n\n` +
    `Kindly make your payment using the payment details below:\n\n` +
    `${paymentSection}\n\n` +
    `Once payment has been made, kindly share your M-PESA confirmation message with us for prompt account updating. If you have already made the payment and have not yet shared the confirmation, please forward it to us.\n\n` +
    `If you require any clarification or assistance, kindly contact our office on 0725 934 615 / 0702 705 321.\n\n` +
    `Thank you for your continued cooperation.\n\n` +
    `GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS\n` +
    `Find a Home. Leave the Management to Us.`
  );
}

// Next rent due comes from the SAME authoritative paid-up-to helper used by
// receipts, statements and dashboards. Never derive it from +1 calendar month.
function formatOrdinalDate(iso) {
  if (!iso) return null;
  const d = new Date(`${String(iso).slice(0, 10)}T12:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  const day = d.getDate();
  return `${day}${ordinalSuffix(day)} ${FULL_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

function authoritativeNextDue(tenant, paidUpTo = null) {
  const authoritative = paidUpTo || (tenant ? store.computeRentPaidUpTo(tenant, []) : null);
  return authoritative?.next_rent_due ? formatOrdinalDate(authoritative.next_rent_due) : null;
}

// C201 class: a receipt can settle Garbage KES 200 + Rent KES 29,800 while its
// allocation still shows a rent remainder and a deposit shortfall. The audit
// says the deposit shortfall is not rent arrears; the true outstanding is the
// allocation's remainingBalance. Keep the components explicit so KES 200 is
// never mistaken for the balance.
function auditedDepositShortfallPhrase(tenant, payment, allocation) {
  const num = (v) => Number(v || 0);
  const rent = num(allocation?.rentSettled);
  const garbage = num(allocation?.garbageFeeSettled);
  const rentLeft = num(allocation?.remainingRent);
  const depositLeft = num(allocation?.remainingDeposit);
  const outstanding = num(allocation?.remainingBalance);
  if (!(rent > 0 && garbage > 0 && rentLeft > 0 && depositLeft > 0 && outstanding > 0)) return null;
  if (Math.abs(outstanding - rentLeft - depositLeft) > 0.005) return null;
  if (num(tenant?.deposit_amount) <= num(tenant?.deposit_paid)) return null;
  return `Garbage KES ${formatKes(garbage)}, Rent KES ${formatKes(rent)}, Outstanding KES ${formatKes(outstanding)}`;
}

function buildPaymentConfirmation(tenant, payment, allocation, paidUpTo = null, finalContext = null) {
  const name = fullNameUpper(tenant.name);
  const amount = Number(payment.amount || 0);
  const formattedAmount = formatKes(amount);
  const houseNo = tenant.unit_label || tenant.tenant_code || '';
  const houseName = tenant.property_name || '';
  const ref = payment.mpesa_reference || '—';
  const receiptNo = payment.receipt_number || null;

  // Use billing_period for the rent month (not payment date).
  // Payment date = when money was received; billing period = which rent it covers.
  let billingMonth, billingYear;
  if (payment.billing_period) {
    const [by, bm] = payment.billing_period.split('-').map(Number);
    billingMonth = FULL_MONTHS[bm - 1] || 'Unknown';
    billingYear = by || new Date().getFullYear();
  } else {
    // Fallback to payment_date
    let now = new Date();
    if (payment.payment_date) {
      const raw = payment.payment_date instanceof Date
        ? payment.payment_date
        : new Date(String(payment.payment_date).includes('T') ? payment.payment_date : payment.payment_date + 'T12:00:00');
      if (!isNaN(raw.getTime())) now = raw;
    }
    billingMonth = FULL_MONTHS[now.getMonth()] || 'Unknown';
    billingYear = now.getFullYear() || new Date().getFullYear();
  }

  const nextDueMonth = new Date(billingYear, FULL_MONTHS.indexOf(billingMonth) + 1, 1);
  const nextDue = authoritativeNextDue(tenant, paidUpTo)
    || `5th ${FULL_MONTHS[nextDueMonth.getMonth()]} ${nextDueMonth.getFullYear()}`;

  const num = (v) => Number(v || 0);

  let msg = '';
  if (receiptNo) msg += `Receipt No.: ${receiptNo}\n\n`;
  msg += `Dear ${name}, your rent payment of KES ${formattedAmount} for the month of ${billingMonth} ${billingYear}`;
  if (houseNo) msg += ` for House No. ${houseNo}`;
  if (houseName) msg += `, ${houseName}`;
  msg += ` has been successfully received by GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS.`;

  if (!allocation) {
    msg += ` Your account is fully paid with no outstanding balance.`;
    msg += ` Transaction Ref: ${ref}. Next rent due: ${nextDue}. Thank you.`;
    return msg;
  }

  const {
    rentDue,
    rentAmount: rentAmountSnapshot,
    depositShortfallBefore,
    arrearsBefore,
    garbageFeeBefore,
    waterChargeBefore,
    penaltiesBefore,
    penaltyBefore,
    maintenanceBefore,
    otherBefore,
    agreementBefore,
    depositSettled,
    arrearsSettled,
    garbageFeeSettled,
    waterSettled,
    rentSettled,
    penaltySettled,
    maintenanceSettled,
    otherSettled,
    agreementSettled,
    remainingRent,
    remainingDeposit,
    remainingArrears,
    remainingPenalties,
    remainingMaintenance,
    remainingOther,
    remainingGarbage,
    remainingWater,
    remainingAgreement,
    remainingBalance,
  } = allocation;

  // "Rent Due for <month>" = the month's billing at FULL charge amounts (rent +
  // garbage + water billed with this month's rent), matching the tenant
  // statement and the parse preview - not what remains after earlier partial
  // payments this month.
  // Garbage display (management 2026-11-07): MONTHLY houses show the month's
  // fee; ONE-TIME houses (2,000) show only what is still outstanding - a paid
  // one-time fee must never re-appear in later months.
  const garbageFeeDue = String(tenant.garbage_fee_frequency || 'monthly') === 'one_time'
    ? num(garbageFeeBefore) : num(tenant.garbage_fee_amount || 0);
  const rentDueFull = num(rentAmountSnapshot || 0) > 0 ? num(rentAmountSnapshot) : num(rentDue);
  const totalDueBefore = num(depositShortfallBefore) + num(arrearsBefore) + num(penaltyBefore) + num(maintenanceBefore) + num(otherBefore) + garbageFeeDue + num(waterChargeBefore || 0) + rentDueFull + num(agreementBefore || 0);

  const dueParts = [];
  if (num(agreementBefore || 0) > 0) dueParts.push(`Agreement Fee: KES ${formatKes(agreementBefore)}`);
  if (num(depositShortfallBefore) > 0) dueParts.push(`Deposit: KES ${formatKes(depositShortfallBefore)}`);
  if (num(arrearsBefore) > 0) dueParts.push(`Arrears: KES ${formatKes(arrearsBefore)}`);
  if (num(penaltyBefore) > 0) dueParts.push(`Penalties: KES ${formatKes(penaltyBefore)}`);
  if (num(maintenanceBefore) > 0) dueParts.push(`Maintenance Invoices: KES ${formatKes(maintenanceBefore)}`);
  if (num(otherBefore) > 0) dueParts.push(`Other Charges: KES ${formatKes(otherBefore)}`);
  if (garbageFeeDue > 0) dueParts.push(`Garbage Fee: KES ${formatKes(garbageFeeDue)}`);
  if (num(waterChargeBefore || 0) > 0) dueParts.push(`Water Charges: KES ${formatKes(waterChargeBefore)}`);
  dueParts.push(`Monthly Rent: KES ${formatKes(rentDueFull)}`);
  msg += ` Rent Due for ${billingMonth} ${billingYear} was KES ${formatKes(totalDueBefore)} (${dueParts.join(', ')}).`;

  const allocParts = [];
  if (num(agreementSettled || 0) > 0) allocParts.push(`Agreement Fee: KES ${formatKes(agreementSettled)}`);
  if (num(depositSettled) > 0) allocParts.push(`Deposit: KES ${formatKes(depositSettled)}`);
  if (num(arrearsSettled) > 0) allocParts.push(`Arrears: KES ${formatKes(arrearsSettled)}`);
  if (num(penaltySettled) > 0) allocParts.push(`Penalties: KES ${formatKes(penaltySettled)}`);
  if (num(maintenanceSettled) > 0) allocParts.push(`Maintenance Invoices: KES ${formatKes(maintenanceSettled)}`);
  if (num(otherSettled) > 0) allocParts.push(`Other Charges: KES ${formatKes(otherSettled)}`);
  if (num(garbageFeeSettled) > 0) allocParts.push(`Garbage Fee: KES ${formatKes(garbageFeeSettled)}`);
  if (num(waterSettled || 0) > 0) allocParts.push(`Water Charges: KES ${formatKes(waterSettled)}`);
  if (num(rentSettled) > 0) allocParts.push(`Monthly Rent: KES ${formatKes(rentSettled)}`);
  if (allocParts.length > 0) {
    msg += ` Your payment has been allocated as follows: ${allocParts.join(' and ')}.`;
  }

  const displayBalance = finalContext && Number.isFinite(Number(finalContext.final_outstanding))
    ? Number(finalContext.final_outstanding) : num(remainingBalance);
  const auditedPhrase = displayBalance === num(remainingBalance)
    ? auditedDepositShortfallPhrase(tenant, payment, allocation) : null;
  if (auditedPhrase) {
    msg += ` Balance breakdown: ${auditedPhrase}. KES ${formatKes(num(garbageFeeSettled))} is only the garbage component and must not be shown as balance.`;
  } else if (displayBalance > 0) {
    const remParts = [];
    if (num(remainingAgreement || 0) > 0) remParts.push(`Agreement Fee: KES ${formatKes(remainingAgreement)}`);
    if (num(remainingDeposit) > 0) remParts.push(`Deposit: KES ${formatKes(remainingDeposit)}`);
    if (num(remainingArrears) > 0) remParts.push(`Arrears: KES ${formatKes(remainingArrears)}`);
    if (num(remainingPenalties) > 0) remParts.push(`Penalties: KES ${formatKes(remainingPenalties)}`);
    if (num(remainingMaintenance) > 0) remParts.push(`Maintenance Invoices: KES ${formatKes(remainingMaintenance)}`);
    if (num(remainingOther) > 0) remParts.push(`Other Charges: KES ${formatKes(remainingOther)}`);
    if (num(remainingGarbage) > 0) remParts.push(`Garbage Fee: KES ${formatKes(remainingGarbage)}`);
    if (num(remainingWater || 0) > 0) remParts.push(`Water Charges: KES ${formatKes(remainingWater)}`);
    if (num(remainingRent) > 0) remParts.push(`Monthly Rent: KES ${formatKes(remainingRent)}`);
    for (const adj of (finalContext?.adjustments || [])) {
      if (adj.kind === 'water_invoice' && num(adj.amount) > 0) {
        remParts.push(`Water Invoices: KES ${formatKes(adj.amount)}`);
      }
    }
    if (!remParts.length) remParts.push('Audited outstanding charges');
    msg += ` Your remaining balance is KES ${formatKes(displayBalance)} (${remParts.join(', ')}).`;
  } else {
    msg += ` Your account is fully paid with no outstanding balance.`;
  }

  msg += ` Transaction Ref: ${ref}. Next rent due: ${nextDue}. Thank you.`;
  return msg;
}

/**
 * New-tenancy confirmation sent on the FIRST payment after a unit is freshly
 * occupied (Mark Occupied) while the deposit is not yet fully paid. Payment was
 * allocated in onboarding order: Deposit -> Monthly Rent -> Garbage Fee -> Water.
 */
function buildNewTenancyConfirmation(tenant, payment, allocation) {
  const name = fullNameUpper(tenant.name);
  const firstName = firstNameUpper(tenant.name);
  const amount = Number(payment.amount || 0);
  const formattedAmount = formatKes(amount);
  const houseNo = tenant.unit_label || tenant.tenant_code || '';
  const houseName = tenant.property_name || '';
  const ref = payment.mpesa_reference || '—';
  const receiptNo = payment.receipt_number || null;
  let now = new Date();
  if (payment.payment_date) {
    const raw = payment.payment_date instanceof Date
      ? payment.payment_date
      : new Date(String(payment.payment_date).includes('T') ? payment.payment_date : payment.payment_date + 'T12:00:00');
    if (!isNaN(raw.getTime())) now = raw;
  }
  const fullMonth = FULL_MONTHS[now.getMonth()] || 'Unknown';
  const fullYear = now.getFullYear() || new Date().getFullYear();
  const nextDueMonth = new Date(now);
  nextDueMonth.setMonth(nextDueMonth.getMonth() + 1);
  const nextDue = `5th ${FULL_MONTHS[nextDueMonth.getMonth()]} ${nextDueMonth.getFullYear()}`;

  const num = (v) => Number(v || 0);
  const {
    agreementOutstanding,
    agreementSettled,
    depositShortfallBefore,
    rentDue,
    garbageFeeBefore,
    waterChargeBefore,
    depositSettled,
    rentSettled,
    garbageFeeSettled,
    waterSettled,
    otherSettled,
    remainingAgreement,
    remainingDeposit,
    remainingRent,
    remainingGarbage,
    remainingWater,
    remainingOther,
    remainingBalance,
    onboardingTotal,
  } = allocation || {};

  const dueOnOccupancy = num(onboardingTotal)
    || (num(depositShortfallBefore) + num(rentDue) + num(garbageFeeBefore) + num(waterChargeBefore));

  const dueParts = [];
  if (num(agreementOutstanding) > 0) dueParts.push(`Agreement Fee: KES ${formatKes(agreementOutstanding)}`);
  if (num(depositShortfallBefore) > 0) dueParts.push(`Deposit: KES ${formatKes(depositShortfallBefore)}`);
  dueParts.push(`Monthly Rent: KES ${formatKes(rentDue)}`);
  if (num(garbageFeeBefore) > 0) dueParts.push(`Garbage Fee: KES ${formatKes(garbageFeeBefore)}`);
  if (num(waterChargeBefore) > 0) dueParts.push(`Water Charges: KES ${formatKes(waterChargeBefore)}`);

  const allocParts = [];
  if (num(agreementSettled) > 0) allocParts.push(`Agreement Fee: KES ${formatKes(agreementSettled)}`);
  if (num(depositSettled) > 0) allocParts.push(`Deposit: KES ${formatKes(depositSettled)}`);
  if (num(rentSettled) > 0) allocParts.push(`Monthly Rent: KES ${formatKes(rentSettled)}`);
  if (num(garbageFeeSettled) > 0) allocParts.push(`Garbage Fee: KES ${formatKes(garbageFeeSettled)}`);
  if (num(waterSettled) > 0) allocParts.push(`Water Charges: KES ${formatKes(waterSettled)}`);
  if (num(otherSettled) > 0) allocParts.push(`Other Charges: KES ${formatKes(otherSettled)}`);

  let msg = '';
  if (receiptNo) msg += `Receipt No.: ${receiptNo}\n\n`;
  msg += `Dear ${name},\n\n`;
  msg += `WELCOME to GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS.`;
  if (houseNo) msg += ` Your tenancy at House No. ${houseNo}`;
  if (houseName) msg += `, ${houseName}`;
  msg += ` is now active.\n\n`;

  msg += `TOTAL DUE UPON OCCUPANCY: KES ${formatKes(dueOnOccupancy)}\n`;
  msg += `(${dueParts.join(', ')})\n\n`;

  msg += `Your payment of KES ${formattedAmount} for ${fullMonth} ${fullYear} has been successfully received.`;
  if (allocParts.length > 0) {
    msg += ` It has been allocated as follows: ${allocParts.join(' and ')}.`;
  }

  if (num(remainingBalance) > 0) {
    const remParts = [];
    if (num(remainingAgreement) > 0) remParts.push(`Agreement Fee: KES ${formatKes(remainingAgreement)}`);
    if (num(remainingDeposit) > 0) remParts.push(`Deposit: KES ${formatKes(remainingDeposit)}`);
    if (num(remainingRent) > 0) remParts.push(`Monthly Rent: KES ${formatKes(remainingRent)}`);
    if (num(remainingGarbage) > 0) remParts.push(`Garbage Fee: KES ${formatKes(remainingGarbage)}`);
    if (num(remainingWater) > 0) remParts.push(`Water Charges: KES ${formatKes(remainingWater)}`);
    msg += ` Your remaining balance is KES ${formatKes(remainingBalance)} (${remParts.join(', ')}).`;
  } else {
    msg += ` Your account is fully paid with no outstanding balance.`;
  }

  msg += `\n\nTransaction Ref: ${ref}. Next rent due: ${nextDue}.\n`;
  msg += `Welcome ${firstName}! We are delighted to have you. If you require any assistance, kindly contact our office on 0725 934 615 / 0702 705 321.\n\n`;
  msg += `GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS\nFind a Home. Leave the Management to Us.`;
  return msg;
}

async function sendNewTenancyConfirmation(tenant, payment, allocation) {
  return sendReceiptText(tenant, buildNewTenancyConfirmation(tenant, payment, allocation), 'New Tenancy Confirmation');
}

async function sendPaymentConfirmation(tenant, payment, allocation) {
  let paidUpTo = null;
  try { paidUpTo = await store.getRentPaidUpTo(tenant.tenant_code).catch(() => null); } catch (_) {}
  let finalContext = null;
  try { finalContext = await store.getReceiptFinalContext(tenant, payment, allocation).catch(() => null); } catch (_) {}
  let body = buildPaymentConfirmation(tenant, payment, allocation, paidUpTo, finalContext);
  // Overpayment transparency: append the CONSOLIDATED credit summary so the
  // acknowledgement shows previous overpayment(s) + this payment + how the
  // combined credit was allocated (receipts themselves stay unchanged).
  try {
    const cons = await store.getOverpaymentConsolidation(tenant.tenant_code);
    body = appendCreditConsolidation(body, cons, payment, allocation, paidUpTo);
  } catch (_) {}
  return sendReceiptText(tenant, body, 'Payment Confirmation');
}

// Consolidated overpayment summary appended to rent acknowledgements.
// Pure presentation: every figure comes from the original receipts
// (payments.overpayment_amount) and the recorded allocations
// (credit_allocations) — nothing is merged, double-counted or invented.
function appendCreditConsolidation(msg, cons, payment = null, allocation = null, paidUpTo = null) {
  if (!cons || !cons.has_activity || !cons.receipts.length) return msg;
  const fmt = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const currentOverpayment = Number((allocation && allocation.overpayment) ?? payment?.overpayment_amount ?? 0);
  // Applied vs available (EX402 fix 2026-11-05): the acknowledgement must never
  // present the lifetime accumulation of receipts as "the overpayment" -
  // previously utilized credits are excluded from the available balance and the
  // figures come from the reconciled tenant ledger, never re-accumulated here.
  const applied = Number(cons.applied_overpaid ?? 0);
  const available = Number(cons.available_overpaid ?? Math.max(0, Number(cons.total_overpaid || 0) - applied));
  const lines = ['', '', '— OVERPAYMENT & CREDIT SUMMARY —'];
  for (const r of cons.receipts) {
    const isCurrent = payment && Number(r.payment_id) === Number(payment.id);
    lines.push(`Overpayment from receipt ${r.receipt_number || '(no receipt)'}${r.payment_date ? ` dated ${r.payment_date}` : ''}: KES ${fmt(r.overpayment)} (payment KES ${fmt(r.payment_amount)})${isCurrent ? ' - this payment' : ''}`);
  }
  lines.push(`Current transaction overpayment: KES ${fmt(currentOverpayment)}`);
  lines.push(`Total overpaid across receipts (incl. KES ${fmt(applied)} already applied to rent/charges): KES ${fmt(cons.total_overpaid)}`);
  if (cons.allocations.length) {
    for (const a of cons.allocations) {
      lines.push(`Allocated to ${a.target}${a.reason ? ` (${a.reason})` : ''}: KES ${fmt(a.amount)}${a.applied_at ? ` on ${a.applied_at}` : ''}`);
    }
    lines.push(`Total allocated: KES ${fmt(cons.total_allocated)}`);
  }
  if (Number(cons.advance_rent_balance) > 0) {
    lines.push(`Advance rent: KES ${fmt(cons.advance_rent_balance)}${cons.advance_rent_until ? ` (paid up to ${cons.advance_rent_until})` : ''}`);
  }
  // Authoritative paid-up-to is shown only when supplied by the live helper.
  // Normal rent confirmations without credit activity keep their exact wording.
  if (paidUpTo && paidUpTo.paid_up_to) {
    const d = new Date(`${paidUpTo.paid_up_to}T12:00:00`);
    if (!Number.isNaN(d.getTime())) {
      lines.push(`Rent Paid Up To: ${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}`);
    }
  }
  lines.push(`Credit balance: KES ${fmt(cons.remaining_credit)}`);
  lines.push(`Overpayment available (reconciled): KES ${fmt(available)}`);
  return `${msg}\n${lines.join('\n')}`;
}

// Receipt delivery through the linked Baileys session (your own number).
// Honest result: failure when the session is down, never a false 'Sent'.
async function sendReceiptText(tenant, body, messageType) {
  let status = 'Sent';
  let failureReason = null;
  let whatsappMessageId = null;
  const logTag = `[${messageType}] ${tenant.tenant_code}:`;
  try {
    const sm = require('../whatsapp/session-manager');
    const sent = await sm.sendText(tenant.phone_number, body);
    whatsappMessageId = (sent && sent.id) || null;
  } catch (err) {
    status = 'Failed';
    failureReason = err.message;
    console.error(logTag, err.message);
  }
  await store.logMessage({
    tenantId: tenant.id,
    messageType,
    messageBody: body,
    status,
    whatsappMessageId,
    failureReason,
  });
  return { status, whatsappMessageId, failureReason };
}

async function sendMonthlyInitialReminder(tenant) {
  const body = buildMonthlyInitialReminder(tenant);
  let status = 'Sent';
  let failureReason = null;
  let whatsappMessageId = null;
  try {
    const result = await whatsapp.sendTextMessage(tenant.phone_number, body);
    status = result.status;
    whatsappMessageId = result.messageId;
    failureReason = result.failureReason || (result.status === 'Failed' ? 'ack_error' : null);
  } catch (err) {
    status = 'Failed';
    failureReason = err.message;
    console.error(`[Monthly Reminder] ${tenant.tenant_code}:`, err.message);
  }
  await store.logMessage({
    tenantId: tenant.id,
    messageType: 'Monthly Initial Reminder',
    messageBody: body,
    status,
    whatsappMessageId,
    failureReason,
  });
  return { status, whatsappMessageId, failureReason };
}

function ordinalSuffix(n) {
  if (n === 1 || n === 21 || n === 31) return 'st';
  if (n === 2 || n === 22) return 'nd';
  if (n === 3 || n === 23) return 'rd';
  return 'th';
}

function joinMonths(months) {
  if (months.length === 1) return months[0];
  if (months.length === 2) return `${months[0]} and ${months[1]}`;
  return months.slice(0, -1).join(', ') + ', and ' + months[months.length - 1];
}

function lastDayOfMonth(monthName, year) {
  const idx = FULL_MONTHS.indexOf(monthName);
  if (idx < 0) return 28;
  return new Date(year, idx + 1, 0).getDate();
}

function buildAdvanceRentConfirmation(tenant, payment, advanceResult) {
  const name = fullNameUpper(tenant.name);
  const amount = Number(payment.amount || 0);
  const formattedAmount = formatKes(amount);
  const ref = payment.mpesa_reference || '—';
  const receiptNo = payment.receipt_number || null;

  const now = new Date();
  const currentMonthName = FULL_MONTHS[now.getMonth()];
  const currentYear = now.getFullYear();

  let msg = '';
  if (receiptNo) msg += `Receipt No.: ${receiptNo}\n\n`;
  msg += `Dear ${name}, your rent payment of KES ${formattedAmount}`;
  msg += ` has been successfully received by GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS.`;
  msg += ` Your ${currentMonthName} ${currentYear} Rent Due had already been fully paid with no outstanding balance.`;

  if (advanceResult && advanceResult.allocation && advanceResult.allocation.length > 0) {
    const fullMonthNames = [];
    let partialMonthName = null;
    let partialDateStr = null;

    for (const entry of advanceResult.allocation) {
      const isPartial = entry.full === false
        || entry.status === 'PARTIAL'
        || String(entry.month).toLowerCase().includes('partial');
      if (isPartial) {
        const match = entry.month.match(/^(\w+)\s+(\d{4})/);
        if (match) {
          partialMonthName = `${match[1]} ${match[2]}`;
          if (advanceResult.advanceRentUntil) {
            const d = new Date(advanceResult.advanceRentUntil + 'T12:00:00');
            const day = d.getDate();
            partialDateStr = `${day}${ordinalSuffix(day)} ${FULL_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
          }
        }
      } else {
        fullMonthNames.push(entry.month);
      }
    }

    if (fullMonthNames.length > 0 && !partialMonthName) {
      msg += ` Your payment has been allocated as Advance Rent for ${joinMonths(fullMonthNames)}.`;
    } else {
      msg += ` Your payment has been allocated as Advance Rent.`;
    }

    if (fullMonthNames.length > 0 && partialMonthName) {
      const lastFull = fullMonthNames[fullMonthNames.length - 1];
      const parts = lastFull.split(' ');
      const lDay = lastDayOfMonth(parts[0], parseInt(parts[1]));
      msg += ` Your rent is fully paid up to ${lDay}${ordinalSuffix(lDay)} ${parts[0]} ${parts[1]} and partially paid up to ${partialDateStr}.`;
    } else if (fullMonthNames.length > 0) {
      const lastFull = fullMonthNames[fullMonthNames.length - 1];
      const parts = lastFull.split(' ');
      const lDay = lastDayOfMonth(parts[0], parseInt(parts[1]));
      msg += ` Your rent is now fully paid up to ${lDay}${ordinalSuffix(lDay)} ${parts[0]} ${parts[1]}.`;
    }
  } else {
    msg += ` Your payment has been allocated as Advance Rent.`;
  }

  msg += ` Transaction Ref: ${ref}.`;

  const authoritativeAdvanceDue = authoritativeNextDue(tenant);
  if (authoritativeAdvanceDue) {
    msg += ` Next Rent Due: ${authoritativeAdvanceDue}.`;
  }

  msg += ` Thank you.`;
  return msg;
}

function buildCreditBalanceConfirmation(tenant, payment, overpayment, creditResult) {
  const name = fullNameUpper(tenant.name);
  const amount = Number(payment.amount || 0);
  const formattedAmount = formatKes(amount);
  const houseNo = tenant.unit_label || tenant.tenant_code || '';
  const houseName = tenant.linked_house_name || tenant.property_name || '';
  const ref = payment.mpesa_reference || '—';
  const receiptNo = payment.receipt_number || null;

  const now = new Date();
  const currentMonthName = FULL_MONTHS[now.getMonth()];
  const currentYear = now.getFullYear();
  const nextDueMonth = new Date(now);
  nextDueMonth.setMonth(nextDueMonth.getMonth() + 1);
  const authoritativeDue = authoritativeNextDue(tenant)
    || `5th ${FULL_MONTHS[nextDueMonth.getMonth()]} ${nextDueMonth.getFullYear()}`;

  let msg = '';
  if (receiptNo) msg += `Receipt No.: ${receiptNo}\n\n`;
  msg += `Dear ${name}, your rent payment of KES ${formattedAmount} for the month of ${currentMonthName} ${currentYear}`;
  if (houseNo) msg += ` for House No. ${houseNo}`;
  if (houseName) msg += `, ${houseName}`;
  msg += ` has been successfully received by GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS.`;
  msg += ` Your account for ${currentMonthName} ${currentYear} is fully paid with no outstanding balance.`;
  msg += ` Transaction Ref: ${ref}. Next rent due: ${authoritativeDue}. Thank you.`;
  return msg;
}

/**
 * Basic confirmation sent when an overpayment is approved but skipped
 * (Skip / Resolve Later). Contains only the receipt number and transaction
 * reference — it never mentions pending overpayment, credit balance, or
 * advance rent (those remain internal until resolved).
 */
function buildSkipOverpaymentConfirmation(tenant, payment) {
  const name = fullNameUpper(tenant.name);
  const amount = Number(payment.amount || 0);
  const formattedAmount = formatKes(amount);
  const houseNo = tenant.unit_label || tenant.tenant_code || '';
  const houseName = tenant.linked_house_name || tenant.property_name || '';
  const ref = payment.mpesa_reference || '—';
  const receiptNo = payment.receipt_number || null;

  let msg = '';
  if (receiptNo) msg += `Receipt No.: ${receiptNo}\n\n`;
  msg += `Dear ${name}, your rent payment of KES ${formattedAmount}`;
  if (houseNo) msg += ` for House No. ${houseNo}`;
  if (houseName) msg += `, ${houseName}`;
  msg += ` has been successfully received by GUTENBERG ELITE HOME & PROPERTY MANAGEMENTS.`;
  msg += ` Transaction Ref: ${ref}. Thank you.`;
  return msg;
}

// Generic custom-text sender with the same Baileys-first delivery and
// honest status reporting as receipts (used e.g. for overpayment
// resolution confirmations, which were previously built but never sent).
async function sendCustomText(tenant, body, messageType) {
  return sendReceiptText(tenant, body, messageType || 'Custom Message');
}

module.exports = {
  buildMonthlyInitialReminder,
  buildPaymentConfirmation,
  appendCreditConsolidation,
  buildNewTenancyConfirmation,
  buildAdvanceRentConfirmation,
  buildCreditBalanceConfirmation,
  buildSkipOverpaymentConfirmation,
  sendMonthlyInitialReminder,
  sendPaymentConfirmation,
  sendNewTenancyConfirmation,
  sendCustomText,
};
