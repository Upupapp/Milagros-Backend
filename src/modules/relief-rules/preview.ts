import type { z } from 'zod';
import { AppError } from '../../lib/errors.ts';
import { bodyHash } from '../relief-intake/service.ts';
import { atoms, positive } from '../relief/quantity.ts';
import * as S from './schemas.ts';
type Options = { eligibility: z.infer<typeof S.Eligibility>[]; cycles: z.infer<typeof S.Cycle>[]; items: z.infer<typeof S.Item>[] };
/** Parsing occurs only in preview/publication; the saved form itself is never normalized. */
export function preview(program: string, f: S.FormType, o: Options): z.infer<typeof S.Preview> {
  const issues: z.infer<typeof S.Preview>['issues'] = [],
    na: (keyof S.FormType)[] = [];
  const issue = (field: keyof S.FormType, detail: string) =>
    issues.push({ field, code: 'RULE_CONFIGURATION_REQUIRED', detail, severity: 'error' });
  const eligibility = o.eligibility.find((x) => x.key === f.eligibility_key),
    cycle = o.cycles.find((x) => x.id === f.cycle_id && x.active),
    item = o.items.find((x) => x.id === f.item_id && x.active);
  if (!eligibility) issue('eligibility_key', 'Select the current same-program eligibility source');
  if (!cycle) issue('cycle_id', 'Select a current scoped active cycle');
  if (!item) issue('item_id', 'Select a current scoped active item');
  if (cycle && item && cycle.office.id !== item.office.id) issue('item_id', 'Cycle and item offices must match');
  const required: (keyof S.FormType)[] = [
    'quantity_kind',
    'coverage_unit',
    'repeat_rule',
    'reservation_lifetime',
    'stock_expiry',
    'separate_approver_issuer',
    'separate_issuer_receiver',
    'receipt_mode',
    'distinct_delivery_required',
    'citizen_selectable',
  ];
  const period = f.allowance_period || '';
  // With an allowance (relief plan 4.3) the period decides how often; the old repeat rule follows from it.
  for (const field of required) if (f[field] === '' && !(field === 'repeat_rule' && period)) issue(field, 'Choose this policy explicitly');
  const quantity = f.quantity_raw.trim();
  if (item) {
    try {
      positive(atoms(quantity, item.unit.precision));
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      issue('quantity_raw', e.message);
    }
  } else if (!quantity) issue('quantity_raw', 'Enter an explicit positive quantity');
  let choices: string[] | null = null;
  if (f.citizen_selectable === 'yes') {
    if (!f.citizen_quantity_mode) issue('citizen_quantity_mode', 'Choose quantity selection mode explicitly');
    if (f.citizen_quantity_mode === 'explicit_choices') {
      choices = f.citizen_quantities_raw.split(/[,\n]/).map((x) => x.trim());
      if (choices.length > 20 || choices.some((x) => !x))
        issue('citizen_quantities_raw', 'Supply 1–20 complete comma/newline separated quantities');
      if (item) {
        const seen = new Set<string>();
        for (const q of choices) {
          try {
            const a = positive(atoms(q, item.unit.precision));
            if (seen.has(a.toString())) issue('citizen_quantities_raw', 'Duplicate quantity');
            seen.add(a.toString());
            if (quantity && a > atoms(quantity, item.unit.precision))
              issue('citizen_quantities_raw', 'Choice exceeds the published quantity');
            if (f.quantity_kind === 'exact' && a !== atoms(quantity, item.unit.precision))
              issue('citizen_quantities_raw', 'Choice must equal the exact quantity');
          } catch (e) {
            if (!(e instanceof AppError)) throw e;
            issue('citizen_quantities_raw', e.message);
          }
        }
      }
    } else na.push('citizen_quantities_raw');
  } else na.push('citizen_quantity_mode', 'citizen_quantities_raw');
  let seconds: number | null = null;
  if (f.reservation_lifetime === 'duration') {
    const s = f.reservation_seconds_raw.trim();
    if (!/^[1-9]\d*$/.test(s) || !Number.isSafeInteger(Number(s))) issue('reservation_seconds_raw', 'Enter positive safe-integer seconds');
    else seconds = Number(s);
  } else na.push('reservation_seconds_raw');
  let allowance: z.infer<typeof S.Allowance> | null = null;
  if (period) {
    const whole = (field: keyof S.FormType, min: number, max: number, need: boolean) => {
      const v = String(f[field] ?? '').trim();
      if (!v) {
        if (need) issue(field, 'Enter a whole number of days');
        return null;
      }
      if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) {
        issue(field, `Enter a whole number from ${min} to ${max}`);
        return null;
      }
      return Number(v);
    };
    const days = period === 'rolling_days' ? whole('allowance_days_raw', 1, 365, true) : null,
      evacuation = period === 'rolling_days' ? whole('allowance_evacuation_days_raw', 1, 365, false) : null,
      cap = period === 'once_per_operation' ? null : whole('allowance_cap_raw', 1, 100, false),
      min = whole('large_family_min_raw', 2, 30, false),
      extraRaw = String(f.large_family_extra_raw ?? '').trim();
    if (period !== 'rolling_days') na.push('allowance_days_raw', 'allowance_evacuation_days_raw');
    if (period === 'once_per_operation') na.push('allowance_cap_raw');
    if (days !== null && evacuation !== null && evacuation > days)
      issue('allowance_evacuation_days_raw', 'The evacuation centre period must not be longer than the usual one');
    let extra: string | null = null;
    if (min !== null || extraRaw) {
      if (min === null) issue('large_family_min_raw', 'Enter the family size that gets the extra');
      if (!extraRaw) issue('large_family_extra_raw', 'Enter the extra amount');
      else if (item)
        try {
          positive(atoms(extraRaw, item.unit.precision));
          extra = extraRaw;
        } catch (e) {
          if (!(e instanceof AppError)) throw e;
          issue('large_family_extra_raw', e.message);
        }
    } else na.push('large_family_min_raw', 'large_family_extra_raw');
    allowance = {
      period,
      days,
      evacuation_centre_days: evacuation,
      count_from: f.allowance_count_from || 'received',
      operation_cap: cap,
      large_family: min !== null && extra ? { min_members: min, extra_amount: extra } : null,
    };
  } else
    na.push(
      'allowance_days_raw',
      'allowance_evacuation_days_raw',
      'allowance_count_from',
      'allowance_cap_raw',
      'large_family_min_raw',
      'large_family_extra_raw',
    );
  if (issues.length || !eligibility || !cycle || !item) return { material: null, material_hash: null, issues, not_applicable_fields: na };
  const material = S.Material.parse({
    program_key: program,
    eligibility: {
      kind: 'published_program',
      service_version: eligibility.service_version,
      window_version: eligibility.window_version,
      subject: 'canonical_request_owner',
    },
    cycle_id: cycle.id,
    items: [
      {
        item_id: item.id,
        unit: item.unit,
        quantity_rule: { kind: f.quantity_kind, amount: quantity },
        citizen_selectable: f.citizen_selectable === 'yes',
        citizen_quantity_choices: choices,
      },
    ],
    coverage: {
      unit: f.coverage_unit,
      shared_family_centre_history_required: true,
      repeat: allowance ? (allowance.period === 'once_per_operation' ? 'once_per_cycle' : 'within_published_quantity_cap') : f.repeat_rule,
      ...(allowance ? { allowance } : {}),
    },
    reservation: {
      validity: f.reservation_lifetime === 'duration' ? { kind: 'duration', seconds } : { kind: 'no_auto_expiry' },
      pre_release_cancellation: 'assigned_staff',
      expiry_after_release: 'not_a_stock_return',
    },
    stock_expiry: { supported_lots: f.stock_expiry },
    actors: {
      separate_approver_issuer: f.separate_approver_issuer === 'yes',
      separate_issuer_receiver: f.separate_issuer_receiver === 'yes',
    },
    receipt: { mode: f.receipt_mode },
    delivery: { distinct_record_required: f.distinct_delivery_required === 'yes' },
    supporting_reference: f.supporting_reference_raw.trim() || null,
    source_note: f.source_note_raw.trim() || null,
  });
  return { material, material_hash: bodyHash(material), issues, not_applicable_fields: na };
}
