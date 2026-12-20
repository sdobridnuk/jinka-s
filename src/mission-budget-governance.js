// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

const modes = ['INTERNAL', 'STRICT', 'EXTERNAL', 'HYBRID'];
export const tracksExternally = mode => mode === 'EXTERNAL' || mode === 'HYBRID';

export function normalizeGovernance(input, normalizeAmount) {
  if (!input || !modes.includes(input.Mode)) throw new Error('BUDGET_GOVERNANCE_MODE_REQUIRED');
  if (Object.keys(input).some(k => !['Mode','LimitUSD','WarnAtUSD','AcknowledgeNoInternalLimit'].includes(k)))
    throw new Error('BUDGET_GOVERNANCE_UNSUPPORTED_FIELD');
  if (input.Mode === 'EXTERNAL' && input.AcknowledgeNoInternalLimit !== true)
    throw new Error('BUDGET_EXTERNAL_ACKNOWLEDGEMENT_REQUIRED');
  if (tracksExternally(input.Mode) && input.LimitUSD != null) throw new Error('BUDGET_ADVISORY_MODE_HAS_NO_LIMIT');
  if (input.WarnAtUSD !== undefined && (!Array.isArray(input.WarnAtUSD) || input.Mode !== 'HYBRID'))
    throw new Error('BUDGET_INVALID_WARNING_THRESHOLDS');
  const thresholds = Array.from(new Set((input.WarnAtUSD ?? []).map(normalizeAmount)));
  if (input.Mode === 'HYBRID' && !thresholds.length) throw new Error('BUDGET_WARNING_THRESHOLD_REQUIRED');
  return {Mode:input.Mode, LimitUSD:input.LimitUSD == null ? null : normalizeAmount(input.LimitUSD),
    WarnAtUSD:thresholds, AcknowledgeNoInternalLimit:input.AcknowledgeNoInternalLimit === true};
}

export function requiresSubscriptionLogin(policy, missionID, profile) {
  if (policy?.SubscriptionProfileIDs || ownerUnlimitedModel(policy,profile) === 'openai/gpt-6.2-sol/medium') return true;
  const routes = policy?.ProviderRoutes;
  return Boolean(routes && Object.hasOwn(routes, missionID) && routes[missionID].some(route =>
    route.Route === 'SUBSCRIPTION_ROUTE' && route.ProfileID === profile.ProfileID &&
    route.Provider === profile.Provider && route.ModelID === profile.ModelID));
}

export function normalizeProviderRoutes(routes) {
  if (!routes || typeof routes !== 'object' || Array.isArray(routes)) throw new Error('BUDGET_INVALID_PROVIDER_ROUTES');
  return Object.fromEntries(Object.entries(routes).map(([missionID, entries]) => {
    if (!/^[a-zA-Z0-9_-]{1,160}$/u.test(missionID) || !Array.isArray(entries) || !entries.length)
      throw new Error('BUDGET_INVALID_PROVIDER_ROUTES');
    return [missionID,entries.map(({Route,Provider,ModelID,ProfileID}) => {
      if (!['METERED_API_ROUTE','SUBSCRIPTION_ROUTE'].includes(Route) ||
          ![Provider,ModelID,ProfileID].every(s=>typeof s==='string' && /^[\w/:.-]{1,160}$/u.test(s)))
        throw new Error('BUDGET_INVALID_PROVIDER_ROUTE');
      return {Route,Provider,ModelID,ProfileID};
    })];
  }));
}

const ownerRoutes = Object.freeze({
  'deepseek/deepseek-v4-pro': { Provider:'deepseek', ModelID:'deepseek-v4-pro', Runtime:'DirectAPI',
    EndpointProfile:'deepseek_chat' },
  'openai/gpt-6.2-sol/medium': { Provider:'openai', ModelID:'gpt-6.2-sol', Runtime:'CodexCLI',
    EndpointProfile:'codex_chatgpt', ReasoningEffort:'medium' }
});

export function normalizeOwnerUnlimitedModels(value) {
  if (!Array.isArray(value) || new Set(value).size !== value.length ||
      value.some(model => !Object.hasOwn(ownerRoutes,model))) throw new Error('BUDGET_INVALID_OWNER_MODEL_AUTHORIZATION');
  return [...value].sort();
}

export function ownerUnlimitedModel(policy, profile) {
  return (policy?.OwnerUnlimitedModels ?? []).find(model =>
    profile && Object.entries(ownerRoutes[model]).every(([key,value]) => profile[key] === value)) ?? null;
}

export function usageEntry(record) {
  const subscription = ['CLI_SUBSCRIPTION','KIMI_CODE_SUBSCRIPTION'].includes(record.BillingClass);
  const metered = record.BillingClass === 'DIRECT_API';
  const trackingOnly = metered && record.ResourceType === 'WORKER_RUN';
  const cost = trackingOnly ? null : record.ActualCost;
  const status = cost != null ? (record.CostEvidence === 'PROVIDER' ? 'CONFIRMED' : 'ESTIMATED') :
    (subscription || trackingOnly || record.BillingClass === 'LOCAL') ? 'NOT_METERED' : 'UNKNOWN';
  return {MissionID:record.MissionID, AgentID:record.AgentID ?? record.ExecutionRole ?? null,
    RequestID:record.RequestID, LogicalRequestID:record.LogicalRequestID, AttemptID:record.AttemptID,
    ExecutionID:record.ExecutionID, At:record.At, State:record.State, ResourceType:record.ResourceType,
    Provider:record.Provider, RequestedModel:record.RequestedModel, EffectiveModel:record.RuntimeModel,
    Route:subscription?'SUBSCRIPTION_ROUTE':metered?'METERED_API_ROUTE':record.BillingClass,
    BudgetMode:record.BudgetMode ?? 'INTERNAL', GovernanceVersion:record.GovernanceVersion ?? 0,
    InputTokens:record.ActualInputTokens,OutputTokens:record.ActualOutputTokens,
    ReasoningTokens:record.ActualReasoningTokens ?? null, OwnerUnlimitedModel:record.OwnerUnlimitedModel ?? null,
    RequestedReasoning:record.RequestedReasoning ?? null,
    CostNanoUSD:record.Currency==='USD'?cost:null,Currency:record.Currency,
    EstimatedUpperNanoUSD:record.Currency==='USD'?(record.EstimatedUpperCost ?? record.ReservedCost):null,
    ReservedNanoUSD:['RESERVED','DISPATCHING','SENT','UNKNOWN'].includes(record.State) ? record.ReservedCost : null,
    EstimateStatus:record.EstimateStatus ?? (record.TariffVersion ? 'ESTIMATED' : 'ESTIMATE_UNAVAILABLE'),
    CostStatus:status, CostSource:status==='CONFIRMED'?'PROVIDER':status==='ESTIMATED'?record.PricingProvenance:null,
    UsageSource:record.ActualInputTokens!=null || record.ActualOutputTokens!=null?'RUNTIME':null};
}

export function governanceSummary(state, missionID, toUnits) {
  const decision = state.governance?.get(missionID);
  const binding = state.bindings?.get(missionID);
  const mode = decision?.Mode ?? binding?.BudgetControlMode ?? 'INTERNAL';
  const rows = [...state.records.values()].filter(r=>r.MissionID===missionID);
  const usd = n => (n/1000000000n).toString()+'.'+(n%1000000000n).toString().padStart(9,'0');
  let accounted=0n, warningsTotal=0n, estimated=0n, confirmed=0n, reserved=0n, unknownCount=0, confirmedCount=0, estimatedCount=0;
  let incomplete=false;
  for (const r of rows) {
    if (r.ResourceType !== 'API_REQUEST' || ['FAILED','RELEASED'].includes(r.State)) continue;
    if (r.State==='SETTLED' && r.ActualCost!=null && r.Currency==='USD') {
      if(r.CostEvidence==='PROVIDER') { confirmed+=BigInt(r.ActualCost); confirmedCount++; }
      else { estimated+=BigInt(r.ActualCost); estimatedCount++; }
    } else if (r.State==='UNKNOWN' || r.State==='SETTLED') unknownCount++;
    if ((['RESERVED','DISPATCHING','SENT','UNKNOWN'].includes(r.State) || r.State === 'SETTLED' && r.ActualCost == null) && r.ReservedCost!=null && r.Currency==='USD')
      reserved+=BigInt(r.ReservedCost);
    const value=r.ActualCost ?? r.EstimatedUpperCost ?? r.ReservedCost;
    if (value==null || r.Currency!=='USD') incomplete=true;
    else {
      warningsTotal+=BigInt(value);
      if (!r.OwnerUnlimitedModel && !tracksExternally(r.BudgetMode)) accounted+=BigInt(value);
    }
  }
  const limit = tracksExternally(mode)?null:decision?.LimitUSD ?? binding?.MissionBudgetUSD ??
    (state.policy?.Currency === 'USD' && state.policy.maxCost!=null ? usd(BigInt(state.policy.maxCost)) : null);
  return {ConfirmedUSD:confirmedCount?usd(confirmed):null, EstimatedUSD:estimatedCount?usd(estimated):null,
    ReservedUSD:usd(reserved), UnknownCostCalls:unknownCount, RemainingUSD:limit==null || incomplete?null:
      usd(BigInt(toUnits(limit))>accounted ? BigInt(toUnits(limit))-accounted : 0n),
    Mode:mode, Version:decision?.Version ?? 0, InternalMonetaryEnforcement:!tracksExternally(mode),
    LimitUSD:limit,
    WarningThresholdsUSD:decision?.WarnAtUSD ?? [], Warnings:(decision?.WarnAtUSD ?? []).filter(v=>warningsTotal>=BigInt(toUnits(v))),
    PricingIncomplete:incomplete || unknownCount > 0, Notice:mode==='EXTERNAL'?'Jinka does not limit monetary spend. Provider billing is owner-managed.':
      mode==='HYBRID'?'Jinka reports estimated costs and warnings without enforcing a monetary limit.':'Jinka enforces the configured spending limit.'};
}
