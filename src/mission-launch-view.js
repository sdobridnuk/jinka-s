// SPDX-License-Identifier: MIT
import { textPart } from './mission-tui-theme.js';

export const budgetActions = ['Change mission budget', 'Request / approve temporary mission allowance',
  'Configure Budget Ledger', 'View provider readiness', 'Restore Factory Defaults'];

export function budgetMenuLines(state) {
  const snapshot = state.snapshot;
  const amount = value => value === 'NOT_CONFIGURED' ? 'NOT CONFIGURED' :
    value == null || value === '' || !Number.isFinite(Number(value)) ? 'UNKNOWN' : '$' + Number(value).toFixed(2);
  const spend = snapshot?.MissionBudget;
  const line = (label,value,role='value') => [textPart(label+'  ','label'),textPart(value,role)];
  const items = budgetActions.map((label,i)=>[textPart(i===state.index?'▶ ':'  ', 'focus'),textPart(label,i===state.index?'focus':'value')]);
  let lines;
  if (state.page === 'amount' || state.page === 'factory') {
    lines = [line('Scope','Future missions'),line('Current configured limit',amount(snapshot?.DefaultMissionBudgetUSD)),
      line(state.page==='factory'?'Factory mission limit':'New mission limit (USD)',state.page==='factory'?amount(snapshot.FactoryMissionBudgetUSD):state.value+'▏'),
      [textPart('Existing mission limits and spending approvals are preserved.','label')],
      [textPart('Enter  Confirm     Esc  Cancel'+(state.page==='amount'?'     Del  Clear value':''),'focus')]];
  } else if (state.page === 'readiness') {
    lines = Object.entries(snapshot?.ProviderReadiness ?? {}).map(([id,status])=>line(id,status));
    if (!lines.length) lines.push(line('Provider readiness','UNKNOWN'));
    lines.push([textPart('Esc  Back','focus')]);
  } else if (state.page === 'info') {
    lines = [[textPart(budgetActions[state.index],'focus')],[textPart(state.info,'warning')],[textPart('Esc  Back','focus')]];
  } else {
    lines = [...items,[],
      line('Budget Ledger',snapshot?.Configured===true?'configured':snapshot?.Configured===false?'NOT CONFIGURED':'UNKNOWN'),
      line('Configured mission limit',amount(spend ? spend.LimitUSD : snapshot?.DefaultMissionBudgetUSD)),
      line('Approved spending allowance',amount(snapshot?.ApprovedSpendingAllowanceUSD)),
      line('Reserved',amount(spend?.ReservedUSD)),line('Spent',amount(spend?.SpentUSD)),line('Available',amount(spend?.RemainingUSD)),
      line('Budget admission',state.preflight?.Admission ?? (snapshot?.Configured===false?'NOT_CONFIGURED':'UNKNOWN')),
      line('Supervisor planning',state.preflight?.SupervisorEnabled===true?'ENABLED':state.preflight?.SupervisorEnabled===false?'DISABLED':'UNKNOWN'),
      [textPart('↑/↓  Select    Enter  Open    Esc  Back'+(state.draft?'    Tab  Advanced limits':''),'focus')]];
  }
  if (state.error) lines.push([textPart(state.error,'error')]);
  if (state.busy) lines.push([textPart('Reading Controller…','warning')]);
  return {lines,selected:state.page==='menu'?state.index:-1};
}

export function launchDiagnosticLines(state) {
  const row = (text,role) => [textPart(text,role)];
  const pre = state.result ?? {};
  const lines = [row('MISSION CANNOT START','error'),
    row('Supervisor planning  '+(pre.SupervisorEnabled===true?'ENABLED':pre.SupervisorEnabled===false?'DISABLED':'UNKNOWN'),'warning'),
    row('Supervisor profile  '+(pre.ProfileID ?? 'UNKNOWN')+' · '+(pre.ProfileReady===true?'available':pre.ProfileReady===false?'unavailable':'unknown'),'label'),
    row('Budget Ledger  '+(pre.Configured===true?'configured':pre.Configured===false?'NOT CONFIGURED':'UNKNOWN'),'label'),
    row('Budget admission  '+(pre.Admission ?? 'UNKNOWN'),'warning')];
  if (pre.RestartPending) lines.push(row('Configuration saved. Restart the idle Controller to enable planning.','warning'));
  if (state.error) lines.push(row(state.error,'error'));
  if (state.confirm) return [...lines,row('Save supervisor.enabled=true for the next Controller start?','focus'),
    row('The running Controller keeps its current configuration. Restart it only when idle.','warning'),row('Enter  Save     Esc  Cancel','focus')];
  return [...lines,[],...['Configure Supervisor','Open Budget Settings [F4]','Cancel and keep mission draft'].map((s,i)=>
    row((i===state.index?'▶ ':'  ')+s,i===state.index?'focus':'value'))];
}
