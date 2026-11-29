'use strict';

/**
 * Canonical unit ordering for every report surface.
 *
 * A registered unit is a tenant/unit record (tenants.tenant_code, with
 * tenants.unit_label as an optional display alias). houses.total_units is only
 * a configured expectation. This module NEVER creates, renames, merges or
 * deletes a unit — it only orders complete records and reports exceptions for
 * management verification.
 *
 * Ordering rules:
 *   1. property (house name), naturally ordered;
 *   2. established block/floor group for that property;
 *   3. ascending natural numeric unit number (B2 before B10);
 *   4. a documented exact sequence where the property has one.
 */

const range = (prefix, from, to, width = 0) => {
  const out = [];
  for (let i = from; i <= to; i++) {
    out.push(prefix + String(i).padStart(width, '0'));
  }
  return out;
};

const floors = (prefix, width = 2) => [0, 1, 2, 3, 4, 5, 6, 7, 8]
  .flatMap((floor) => range(`${prefix}${floor}`, 1, floor === 8 && prefix === 'EX' ? 2 : 6, width));

const EXACT_SEQUENCES = {
  'BLUE HOUSE': range('B', 1, 44),
  'BLUEGUM APARTMENTS': range('BH', 1, 49),
  'SUNRISE APARTMENT': [
    ...range('SA', 1, 8),
    ...range('SB', 1, 7),
    'SB8(STAIRS)',
    'SB8',
    ...range('SB', 9, 12),
    'SB12-R',
    ...range('SS', 1, 8),
  ],
  'LUXURY APARTMENT': [
    'GA01', 'GA02',
    'A101', 'A102', 'A201', 'A202', 'A301', 'A302', 'A401', 'A402',
    'A501', 'A502', 'A601', 'A602',
    'GB01', 'GB02',
    'B101', 'B102', 'B201', 'B202', 'B301', 'B302', 'B401', 'B402',
    'B501', 'B502', 'B601', 'B602',
    'GC01', 'GC02',
    'C101', 'C102', 'C201', 'C202', 'C301', 'C302', 'C401', 'C402',
    'C501', 'C502', 'C601', 'C602',
  ],
  'EXECUTIVE APARTMENTS': floors('EX'),
  'MARIANA HOUSE': [
    ...range('MA', 1, 9),
    ...range('MB', 1, 10),
    ...range('MC', 1, 10),
    ...range('MD', 1, 10),
    ...range('ME', 1, 7),
    'SHOP1', 'SHOP2',
  ],
  // 102/104 is one registered combined unit; the numbering gap is expected.
  'CREAM HOUSE': [
    '101', '102/104', '103',
    ...range('', 105, 119),
    ...range('', 121, 123),
  ],
  'MATANGI JUNCTION SHOPS': range('MSHOP', 1, 12),
  'MUGUTHA RESIDENCY': range('DMK', 1, 4, 3),
  'SUNVIEW APARTMENTS': [
    'A2',
    ...range('C', 1, 9),
    ...range('D', 1, 9),
    ...range('E', 1, 9),
    ...range('F', 1, 7),
    'SUNB2', 'SUNB3',
  ],
};

// Labels that are optional until actually registered. C602 must never be
// invented; if a future registration adds it, it naturally sorts after C601.
const OPTIONAL_SEQUENCE_UNITS = new Set(['C602']);

// Formatting-only aliases: same unit, different punctuation/spacing.
const FORMATTING_ALIASES = new Set(['SB8(STAIRS)', 'SB8STAIRS', 'MSHOP5', 'MSHOP6', 'SHOP1', 'SHOP2', '102/104']);

// Registered but outside the canonical unit sequence. These records are kept
// and ordered with their block, but flagged for management verification.
const EXTRA_SEQUENCE_UNITS = new Set(['SB12-R']);

// Non-unit accounts that must stay visible without displacing the final
// registered unit from its established position.
const NON_UNIT_LABELS = new Set(['MANAGEMENT']);

// Material label variations: order them in their intended slot but flag for
// management verification (GAO1 uses a letter O where the register expects 0).
const VARIATION_ALIASES = new Map([['GAO1', 'GA01'], ['GAO2', 'GA02']]);

function normaliseProperty(value) {
  return String(value || '').trim().toUpperCase().replace(/\s+/g, ' ');
}

function rawUnitToken(value) {
  return String(value ?? '').trim().toUpperCase().replace(/\s+/g, '');
}

/** Canonical comparison token. The original label is always preserved. */
function unitToken(value) {
  let token = rawUnitToken(value);
  if (token === 'SB8STAIRS' || token === 'SB8(STAIRS)') return 'SB8(STAIRS)';
  for (const [variant, canonical] of VARIATION_ALIASES) {
    if (token === variant) return canonical;
  }
  return token;
}

function naturalText(value) {
  return String(value ?? '').replace(/\d+/g, (n) => '#' + String(n).padStart(12, '0') + '#');
}

function prefixOf(token) {
  const m = /^[A-Z]+/.exec(String(token || ''));
  return m ? m[0] : '';
}

function numericOf(token) {
  const m = /\d+/.exec(String(token || ''));
  return m ? Number(m[0]) : -1;
}

function groupOrderFor(propertyName) {
  const sequence = EXACT_SEQUENCES[normaliseProperty(propertyName)];
  if (!sequence) return null;
  const groups = [];
  for (const unit of sequence) {
    const prefix = prefixOf(unitToken(unit));
    if (prefix && !groups.includes(prefix)) groups.push(prefix);
  }
  return groups;
}

function compareUnitLabels(left, right, propertyName) {
  const a = unitToken(left);
  const b = unitToken(right);
  if (a === b) return 0;

  // A non-unit account is deliberately kept ahead of the block sequence so
  // the last genuine unit remains the last row on the report.
  const aNonUnit = NON_UNIT_LABELS.has(rawUnitToken(left));
  const bNonUnit = NON_UNIT_LABELS.has(rawUnitToken(right));
  if (aNonUnit !== bNonUnit) return aNonUnit ? -1 : 1;

  const property = normaliseProperty(propertyName);
  const sequence = EXACT_SEQUENCES[property];
  if (sequence) {
    const rankA = sequence.indexOf(a);
    const rankB = sequence.indexOf(b);
    if (rankA >= 0 && rankB >= 0) return rankA - rankB;

    // A genuine non-unit account (e.g. MANAGEMENT) is not a floor unit: keep
    // it visible before the block sequence so the last listed unit stays last.
    const groups = groupOrderFor(property);
    const groupA = groups.includes(prefixOf(a));
    const groupB = groups.includes(prefixOf(b));
    if (rankA >= 0 && !groupB) return 1;
    if (rankB >= 0 && !groupA) return -1;
    // A newly registered unit in an existing block (EX706, BH50) is ordered by
    // its natural number inside that block; it is never placed ahead of the
    // documented sequence just because it is not yet listed there.
    const gi = groups.indexOf(prefixOf(a));
    const gj = groups.indexOf(prefixOf(b));
    if (gi !== gj) return (gi < 0 ? groups.length : gi) - (gj < 0 ? groups.length : gj);
  }

  const pa = prefixOf(a);
  const pb = prefixOf(b);
  if (pa !== pb) return naturalText(pa).localeCompare(naturalText(pb));
  const na = numericOf(a);
  const nb = numericOf(b);
  if (na !== nb) return na - nb;
  return naturalText(a).localeCompare(naturalText(b));
}

function readProperty(record, explicitProperty) {
  if (typeof explicitProperty === 'function') return explicitProperty(record);
  if (explicitProperty != null) return explicitProperty;
  return record && (record.property_name || record.house_name || record.property || record.Property || '');
}

function readUnit(record, explicitLabel) {
  if (typeof explicitLabel === 'function') return explicitLabel(record);
  if (explicitLabel != null) return explicitLabel;
  if (!record) return '';
  return record.unit_number || record.unit_label || record.unit || record.Unit || record.tenant_code || '';
}

/**
 * Stable sort. Every sort of report data goes through here so Excel, PDF,
 * dashboards and the UI cannot drift into different orders.
 */
function sortUnitRecords(records, options = {}) {
  const propertyOf = options.propertyOf || (typeof options.property === 'function' ? options.property : (r) => readProperty(r, options.property));
  const unitOf = options.unitOf || (typeof options.label === 'function' ? options.label : (r) => readUnit(r, options.label));
  return (Array.isArray(records) ? records : [])
    .map((record, index) => ({ record, index, property: propertyOf(record), unit: unitOf(record) }))
    .sort((a, b) => {
      const byProperty = naturalText(normaliseProperty(a.property)).localeCompare(naturalText(normaliseProperty(b.property)));
      if (byProperty !== 0) return byProperty;
      const byUnit = compareUnitLabels(a.unit, b.unit, a.property);
      if (byUnit !== 0) return byUnit;
      return a.index - b.index;
    })
    .map((entry) => entry.record);
}

function isCanonicalOrder(records, options = {}) {
  const input = Array.isArray(records) ? records : [];
  const sorted = sortUnitRecords(input, options);
  return input.length === sorted.length && input.every((r, i) => r === sorted[i]);
}

/**
 * Read-only sequence audit. It flags (never repairs) true gaps, duplicate
 * records, configured-count mismatches and non-standard labels.
 */
function auditUnitSequence(records, configuredByProperty = {}, options = {}) {
  const propertyOf = options.propertyOf || (typeof options.property === 'function' ? options.property : (r) => readProperty(r, options.property));
  const unitOf = options.unitOf || (typeof options.label === 'function' ? options.label : (r) => readUnit(r, options.label));
  const grouped = new Map();
  (records || []).forEach((record) => {
    const property = normaliseProperty(propertyOf(record));
    if (!grouped.has(property)) grouped.set(property, []);
    grouped.get(property).push(record);
  });

  const issues = [];
  const add = (issue) => issues.push({
    severity: 'warning',
    ...issue,
  });

  for (const [property, rows] of grouped) {
    const tokens = rows.map((r) => ({ raw: rawUnitToken(unitOf(r)), token: unitToken(unitOf(r)) }));
    const seen = new Map();
    for (const entry of tokens) {
      if (seen.has(entry.token)) {
        add({
          type: 'DUPLICATE_UNIT', property, unit: entry.raw,
          reason: `Unit ${entry.raw} has ${seen.get(entry.token) + 1} records in ${property} — verify before reporting.`,
        });
      }
      seen.set(entry.token, (seen.get(entry.token) || 0) + 1);
    }

    const configuredRaw = configuredByProperty[property] ?? configuredByProperty[property.toLowerCase()] ?? null;
    const configured = configuredRaw == null ? null : Number(configuredRaw);
    if (configured != null && Number.isFinite(configured) && configured !== rows.length) {
      add({
        type: 'UNIT_COUNT_MISMATCH', property, unit: `${rows.length} records / ${configured} configured`,
        reason: `${property} has ${rows.length} unit records but ${configured} configured units — verify the register (records are preserved).`,
      });
    }

    const sequence = EXACT_SEQUENCES[property];
    if (!sequence) continue;
    const present = new Set(tokens.map((t) => t.token));
    for (const expected of sequence) {
      const token = unitToken(expected);
      if (present.has(token)) continue;
      if (OPTIONAL_SEQUENCE_UNITS.has(token)) continue; // only present if registered
      add({
        type: 'MISSING_UNIT', property, unit: expected,
        reason: `Expected unit ${expected} is absent from the ${property} register — verify; no unit was created.`,
      });
    }
    for (const entry of tokens) {
      if (NON_UNIT_LABELS.has(entry.raw)) {
        add({
          type: 'NON_UNIT_RECORD', property, unit: entry.raw,
          reason: `${entry.raw} is a non-unit account. It was kept ahead of the unit sequence for verification — no unit was created or removed.`,
        });
        continue;
      }
      if (FORMATTING_ALIASES.has(entry.raw)) continue;
      if (EXTRA_SEQUENCE_UNITS.has(entry.raw)) {
        add({
          type: 'EXTRA_UNIT', property, unit: entry.raw,
          reason: `${entry.raw} is registered beyond the configured unit count. It was kept in its block slot for verification — no record was deleted.`,
        });
        continue;
      }
      const variation = VARIATION_ALIASES.get(entry.raw);
      if (variation) {
        add({
          type: 'LABEL_VARIATION', property, unit: entry.raw,
          reason: `Unit ${entry.raw} uses a non-standard label; expected ${variation}. The record was kept and ordered in its intended slot.`,
        });
      } else if (!sequence.includes(entry.token)) {
        add({
          type: 'UNSEQUENCED_UNIT', property, unit: entry.raw,
          reason: `${entry.raw} is registered but is not part of the documented ${property} sequence — verify; it was kept and ordered with its block.`,
        });
      }
    }
  }

  return { ok: issues.length === 0, issues };
}

module.exports = {
  EXACT_SEQUENCES,
  EXTRA_SEQUENCE_UNITS,
  FORMATTING_ALIASES,
  NON_UNIT_LABELS,
  OPTIONAL_SEQUENCE_UNITS,
  auditUnitSequence,
  compareUnitLabels,
  isCanonicalOrder,
  naturalText,
  normaliseProperty,
  rawUnitToken,
  sortUnitRecords,
  unitToken,
};
