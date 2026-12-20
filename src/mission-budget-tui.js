// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { deepSeekModes } from './mission-deepseek-budget.js';
import { normalizeMissionLimits, scopeModes } from './mission-budget-limits.js';
import { fieldParts, separatorPart, statePart, textPart } from './mission-tui-theme.js';

const scopes = ['Mission', 'Supervisor', 'Worker'];
const fields = [
  ['Amount', 'Amount'],
  ['DurationSeconds', 'Seconds'],
  ['Executions', 'Executions']
];
const modeLabels = ['Amount limit', 'Time limit', 'Execution limit', 'Combined limits', 'No user-defined limits'];
const editableFields = (mode) => mode === 'COMBINED' ? fields : fields.slice(scopeModes.indexOf(mode), scopeModes.indexOf(mode) + 1);
const deepSeekFields = (mode) => {
  if (mode === 'UNLIMITED_USER_LIMITS') return [];
  const bounds = [['Requests', 'Request cap'], ['DurationSeconds', 'Wall-clock seconds'], ['RequestTimeoutSeconds', 'Per-request seconds']];
  if (mode === 'TIME_LIMITED') return [...bounds, ['AcknowledgeUnboundedSpend', 'No monetary cap (Space)']];
  return [['Amount', 'Amount'], ...bounds, ['InputTokens', 'Total input tokens'], ['OutputTokens', 'Total output tokens']];
};
const wrap = (value, count) => (value + count) % count;
const workerKey = (slot) => 'WORKER-' + slot;

export const createBudgetDraft = (defaults, hasDeepSeek = false, defaultUSD = null) => {
  const tabs = hasDeepSeek ? [...scopes, 'DeepSeek'] : scopes;
  const settings = normalizeMissionLimits(hasDeepSeek && !defaults?.DeepSeek ?
    { ...defaults, DeepSeek: { Mode: 'UNLIMITED_USER_LIMITS' } } : defaults);
  if (defaultUSD !== null) settings.DefaultMissionBudgetUSD ??= String(defaultUSD);
  let tab = 0; let row = 0; let slot = '';
  const scope = () => tabs[tab];
  const modes = () => scope() === 'DeepSeek' ? deepSeekModes : scopeModes;
  const override = () => scope() === 'Worker' && /^(?:0|[1-9]\d{0,3})$/.test(slot);
  const selected = () => override() ? settings.Workers[workerKey(slot)] ?? { Mode: 'UNLIMITED_USER_LIMITS' } : settings[scope()];
  const rows = () => [...(scope() === 'Worker' ? [['slot', 'Worker slot']] : []),
    ['Mode', 'Policy'], ...(scope() === 'DeepSeek' ? deepSeekFields(selected().Mode) : editableFields(selected().Mode)),
    ...(scope() === 'Mission' && defaultUSD !== null ? [['DefaultMissionBudgetUSD', 'Default mission budget (USD)']] : [])];
  const set = (name, value) => {
    const settingsForScope = { ...selected(), [name]: value };
    if (override()) settings.Workers[workerKey(slot)] = settingsForScope;
    else settings[scope()] = settingsForScope;
  };
  return Object.freeze({
    view: () => ({ tabs, scope: scope(), rows: rows(), row, values: selected(), slot, settings }),
    value: () => {
      const entries = (scopeSettings) => Object.fromEntries(Object.entries(scopeSettings)
        .filter(([, datum]) => datum !== '').map(([name, datum]) =>
          [name, ['Executions', 'DurationSeconds', 'Requests', 'RequestTimeoutSeconds', 'InputTokens', 'OutputTokens'].includes(name) ? Number(datum) : datum]));
      return normalizeMissionLimits({ ...Object.fromEntries(tabs.map((name) => [name, entries(settings[name])])),
        ...(defaultUSD === null ? {} : { DefaultMissionBudgetUSD: settings.DefaultMissionBudgetUSD }),
        Workers: Object.fromEntries(Object.entries(settings.Workers).map(([id, data]) => [id, entries(data)])) });
    },
    key: (character, key) => {
      const current = rows()[row]?.[0];
      const direction = key.name === 'left' ? -1 : key.name === 'right' ? 1 : 0;
      if (direction && (current === 'Mode' && key.shift)) {
        set('Mode', modes()[wrap(modes().indexOf(selected().Mode) + direction, modes().length)]);
      } else if (direction || key.name === 'tab') {
        tab = wrap(tab + (direction || (key.shift ? -1 : 1)), tabs.length); row = 0;
      } else if (key.name === 'down' || key.name === 'up') {
        row = wrap(row + (key.name === 'down' ? 1 : -1), rows().length);
      } else if (current === 'Mode' && ['enter', 'space'].includes(key.name)) {
        set('Mode', modes()[wrap(modes().indexOf(selected().Mode) + 1, modes().length)]);
      } else if (current === 'AcknowledgeUnboundedSpend') {
        if (key.name !== 'space') return false;
        set(current, selected()[current] !== true);
      } else if (current !== 'Mode' && !key.ctrl && !key.meta) {
        const defaultField = current === 'DefaultMissionBudgetUSD';
        const old = String(current === 'slot' ? slot : defaultField ? settings.DefaultMissionBudgetUSD : selected()[current] ?? '');
        const allowed = current === 'Amount' || defaultField ? /^[0-9.]$/ : /^[0-9]$/;
        const next = key.name === 'backspace' ? old.slice(0, -1) :
          key.name === 'delete' ? '' : allowed.test(character ?? '') ? old + character : old;
        if (next === old || next.length > (current === 'slot' ? 4 : 20)) return false;
        if (current === 'slot') slot = next;
        else if (defaultField) settings.DefaultMissionBudgetUSD = next;
        else set(current, next);
      } else return false;
      return true;
    }
  });
};

const budgetField = (label, value, role = 'value') => fieldParts(label, textPart(value, role));
const amount = (value, currency) => value == null ? 'UNKNOWN' : currency + ' ' + value / 1_000_000_000;
const boundText = (value) => [value.Amount && 'amount ' + value.Amount,
  value.DurationSeconds != null && value.DurationSeconds + 's', value.Executions != null && value.Executions + ' runs']
  .filter(Boolean).join(', ') || 'no optional limits';
const remaining = (left) => textPart(left, left === 0 ? 'error' : left <= 2 ? 'warning' : 'success');

export const budgetDialogLines = ({ draft, snapshot, error, busy }, now, width) => {
  if (!snapshot) return { lines: [[error ? statePart(error, 'ERROR') : textPart('Reading Controller budget…')]], selected: -1 };
  const dollar = (value) => value == null ? 'UNKNOWN' : '$' + Number(value).toFixed(2);
  const budgetLines = snapshot.DefaultMissionBudgetUSD == null ? [] : [
    snapshot.DefaultBudgetControlMode==='EXTERNAL'?budgetField('Default budget control','EXTERNAL'):
      budgetField('Default mission budget',dollar(snapshot.DefaultMissionBudgetUSD)),
    fieldParts('Global budget status', statePart(snapshot.GlobalBudget ?? 'UNKNOWN')),
    budgetField('Provider readiness', Object.entries(snapshot.ProviderReadiness ?? {}).filter(([, state]) => state === 'READY').length +
      ' ready / ' + Object.keys(snapshot.ProviderReadiness ?? {}).length + ' configured'),
    ...Object.entries(snapshot.MissionBudget ?? {}).filter(([key])=>snapshot.BudgetPolicy?.Mode!=='EXTERNAL' ||
      !['LimitUSD','SpentUSD','RemainingUSD'].includes(key)).map(([field, value]) =>
      budgetField({ LimitUSD: 'Mission budget limit', SpentUSD: snapshot.BudgetPolicy?.Version ? 'Provider confirmed' : 'Spent', EstimatedUSD: 'Tariff estimate', ReservedUSD: 'Reserved',
        UnknownUSD: 'Unknown exposure bound', RemainingUSD: 'Remaining' }[field], dollar(value)))
  ];
  if (!snapshot.Configured) return { lines: [...budgetLines, [statePart('NOT CONFIGURED')],
    [textPart('Configure the Controller Budget Ledger to save limits.')]], selected: -1 };
  const view = draft?.view();
  const scope = view?.scope ?? 'Mission';
  const tabs = view?.tabs ?? scopes;
  const lines = [(width < (tabs.length === 4 ? 45 : 34) ? [scope] : tabs).flatMap((name, index) => [
    ...(index ? [separatorPart()] : []), textPart(name === 'Worker' ? 'WORKERS' : name.toUpperCase(), scope === name ? 'focus' : 'label')
  ])];
  if (error) lines.push([statePart(error, 'ERROR')]);
  if (busy) lines.push([textPart('Saving policy…', 'warning')]);
  const { Binding, Defaults, Currency, Usage, GlobalExecutionLimit, GlobalExecutionsUsed } = snapshot;
  const startRow = lines.length;
  if (view) for (const [index, [field, label]] of view.rows.entries()) {
    const value = field === 'Mode' ? scope === 'DeepSeek' ? view.values.Mode : modeLabels[scopeModes.indexOf(view.values.Mode)] :
      field === 'AcknowledgeUnboundedSpend' ? view.values[field] ? 'Acknowledged' : 'Not acknowledged' :
      field === 'DefaultMissionBudgetUSD' ? view.settings.DefaultMissionBudgetUSD :
      field === 'slot' ? view.slot || 'all (from 0)' : view.values[field] ?? '—';
    lines.push([textPart(index === view.row ? '› ' : '  ', 'focus'), ...budgetField(label, value)]);
  }
  lines.push(...budgetLines);
  if (snapshot.BudgetPolicy?.Mode==='EXTERNAL') {
    const policy=snapshot.BudgetPolicy;
    lines.push(budgetField('Budget','EXTERNAL'),budgetField('Internal spending cap','NOT ENFORCED'),
      budgetField('Actual cost',policy.PricingIncomplete?'UNKNOWN':dollar(policy.ConfirmedUSD)));
  } else if (snapshot.BudgetPolicy?.Version) {
    lines.push(budgetField('Monetary governance', snapshot.BudgetPolicy.Mode),[textPart(snapshot.BudgetPolicy.Notice,'warning')]);
    for(const threshold of snapshot.BudgetPolicy.Warnings) lines.push(budgetField('Cost warning (USD)',threshold));
  }
  lines.push(budgetField('Editing future defaults', Defaults ? 'v' + Defaults.Version : 'new policy'));
  if (scope === 'DeepSeek') {
    const direct = snapshot.DeepSeek;
    if (view?.values.Mode === 'TIME_LIMITED') {
      lines.push([textPart('TIME ONLY: no monetary maximum is guaranteed.', 'warning')]);
      if (!direct.AllowTimeOnly) lines.push([statePart('Time-only spending requires separate approval', 'BLOCKED')]);
    }
    if (direct.BudgetID) lines.push(budgetField('Budget ID', direct.BudgetID));
    lines.push(fieldParts('Authorized requests left', remaining(direct.RequestsRemaining)));
    lines.push(budgetField('Campaign seconds left', direct.RemainingSeconds ?? 'Starts at first reservation'));
    lines.push(budgetField('Maximum wall / request seconds', direct.MaxDurationSeconds + ' / ' + direct.MaxRequestTimeoutSeconds));
    lines.push(budgetField('Authorized amount ceiling', direct.AuthorizedMonetaryCeiling == null ? 'NO MONETARY CAP' :
      Currency + ' ' + direct.AuthorizedMonetaryCeiling, direct.AuthorizedMonetaryCeiling == null ? 'warning' : 'value'));
    lines.push(budgetField('Actual cost', direct.CostStatus, direct.CostStatus === 'UNKNOWN' ? 'warning' : 'value'));
    lines.push(fieldParts('Paid dispatch', statePart(snapshot.DirectAPIAllowed ? 'Subject to approval' : 'BLOCKED',
      snapshot.DirectAPIAllowed ? 'ATTENTION' : 'BLOCKED')));
    return { lines, selected: view ? startRow + view.row : -1 };
  }
  if (scope !== 'Mission' && view) {
    lines.push(budgetField('Inherits Mission', boundText(view.settings.Mission)));
    if (scope === 'Worker' && view.slot) lines.push(budgetField('Inherits Worker', boundText(view.settings.Worker)));
  }
  if (Binding) {
    const active = Binding.Policy.Limits;
    const slot = view?.slot ? workerKey(view.slot) : null;
    const activeScope = scope === 'Worker' && slot ? active.Workers[slot] ?? active.Worker : active[scope];
    const needsWorker = scope === 'Worker' && !slot;
    const usage = scope === 'Worker' ? Usage?.Workers?.[slot] : Usage?.[scope];
    lines.push(budgetField('Bound mission policy', 'v' + Binding.Policy.Version));
    lines.push(budgetField('Bound scope', boundText(activeScope)));
    if (scope !== 'Mission') lines.push(budgetField('Bound parent', boundText(active.Mission)));
    if (needsWorker) lines.push([textPart('Select a Worker slot to see remaining limits.', 'label')]);
    if (!needsWorker && activeScope.Executions != null) {
      const left = Math.max(0, activeScope.Executions - (usage?.Executions ?? 0));
      lines.push(fieldParts('Scope runs left', remaining(left)));
    }
    if (snapshot.BudgetPolicy?.InternalMonetaryEnforcement !== false && !needsWorker && activeScope.Amount != null) {
      const left = usage?.Cost === null ? null : Math.max(0, Number(activeScope.Amount) - (usage?.Cost ?? 0) / 1_000_000_000);
      lines.push(budgetField('Amount left', left == null ? 'UNKNOWN' : Currency + ' ' + left.toFixed(2), left == null ? 'warning' :
        left === 0 ? 'error' : 'success'));
    }
    const duration = active.Mission.DurationSeconds;
    if (duration != null) {
      const left = Math.max(0, Math.ceil((Date.parse(Binding.StartedAt) + duration * 1000 - now) / 1000));
      lines.push(fieldParts('Mission seconds left', remaining(left)));
    }
    if (usage?.NextDeadlineAt) {
      lines.push(fieldParts('Next execution seconds left', remaining(Math.max(0, Math.ceil((Date.parse(usage.NextDeadlineAt) - now) / 1000)))));
    }
    if (!needsWorker) lines.push(budgetField('Recorded cost',
      usage?.CostStatus === 'UNKNOWN' ? 'UNKNOWN' : amount(usage ? usage.Cost : 0, Currency),
      usage?.CostStatus === 'UNKNOWN' ? 'warning' : 'value'));
  } else lines.push(budgetField('Bound mission policy', 'no bound policy', 'warning'));
  lines.push(fieldParts('Global runs left', GlobalExecutionLimit == null ? statePart('NOT CONFIGURED') :
    remaining(Math.max(0, GlobalExecutionLimit - GlobalExecutionsUsed))));
  lines.push(fieldParts('Direct API', statePart(snapshot.DirectAPIAllowed ? 'Subject to approval' : 'BLOCKED',
    snapshot.DirectAPIAllowed ? 'ATTENTION' : 'BLOCKED')));
  lines.push(budgetField('Billing', snapshot.SubscriptionProfileIDs ? 'CodexCLI ChatGPT subscription' : 'Provider-specific'));
  lines.push(budgetField('Subscription cost', 'UNKNOWN', 'warning'));
  lines.push(budgetField('Unknown exposures', snapshot.UnknownExposures ?? Usage?.Mission?.Unknown ?? 0,
    (snapshot.UnknownExposures ?? Usage?.Mission?.Unknown ?? 0) ? 'warning' : 'value'));
  return { lines, selected: view ? startRow + view.row : -1 };
};
