// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
const identifier = value => value!=='UNKNOWN' && typeof value === 'string' && /^[a-z\d][a-z\d._/:@+-]{0,127}$/iu.test(value) &&
  !/(?:sk-|gh[pousr]_|github_pat_|xox[bap]-|bearer|password|secret|credential|api[_-]?key|:\/\/|eyJ[\w-]+\.)/iu.test(value) ? value : null;
const effort = value => typeof value === 'string' && /^(?:none|off|minimal|low|medium|high|xhigh|max|ultra|default|auto)$/iu.test(value) ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0;
const usage = raw => {
  const input = raw?.input_tokens ?? raw?.Input, output = raw?.output_tokens ?? raw?.Output;
  return count(input) && count(output) ? { input, output } : null;
};
const billed = record => {
  const cost = record.ActualBilledCost, currency = record.Currency;
  return Number.isFinite(cost) && cost >= 0 && /^[A-Z]{3}$/u.test(currency ?? '') ? cost + ' ' + currency : null;
};

export function recordedIdentity(record = {}) {
  return {
    Provider: identifier(record.Provider), ProfileID: identifier(record.ProfileID ?? record.AssignedProfileID),
    RequestedModel: identifier(record.RequestedModel ?? record.SelectorModelID ?? record.RequestedModelID),
    RuntimeModel: identifier(record.RuntimeModel ?? record.ServedModelID ??
      ((record.ModelIdentityConfidence ?? record.IdentityConfidence) === 'RUNTIME_CONFIRMED' ?
        record.RuntimeResolvedModelID ?? record.ResolvedModelID : null)),
    ModelSource: record.RuntimeModel ? 'runtime report' : record.ServedModelID ? 'provider report' :
      (record.ModelIdentityConfidence ?? record.IdentityConfidence) === 'RUNTIME_CONFIRMED' &&
      (record.RuntimeResolvedModelID ?? record.ResolvedModelID) ? 'runtime resolution' : null,
    RequestedVariant: effort(record.RequestedVariant ?? (record.SelectorModelID ? record.VariantID : null)),
    RuntimeVariant: (record.ModelIdentityConfidence ?? record.IdentityConfidence) === 'RUNTIME_CONFIRMED' ? effort(record.RuntimeVariant) : null,
    RequestedReasoning: effort(record.RequestedReasoningEffort ?? record.ReasoningEffort),
    EffectiveReasoning: record.ReasoningConfidence === 'PROVIDER_CONFIRMED' || record.ReasoningSource === 'provider' ?
      effort(record.EffectiveReasoningEffort) : null,
    Runtime: identifier(record.Runtime), Tokens: usage(record.TokenUsage ?? { Input: record.InputTokens, Output: record.OutputTokens }), Billed: billed(record)
  };
}

export function modelObservation(event) {
  const raw = event.Payload;
  const envelope = event.Provenance === 'provider' || event.Provenance === 'stdout' && (event.RuntimeModel ||
    ['provider.model','turn.completed'].includes(raw?.type));
  if (!envelope) return null;
  const model = identifier(event.RuntimeModel);
  const reasoning = (event.Provenance === 'provider' || raw?.reasoning_source === 'provider') ?
    effort(event.EffectiveReasoningEffort ?? raw?.effective_reasoning_effort) : null;
  const tokens = event.EventType === 'TURN_COMPLETED' ? usage(raw?.usage) : null;
  const cost = event.Provenance === 'provider' ? billed(event) : null;
  const profileID = identifier(event.ProfileID), requested = identifier(event.RequestedModel);
  const requestedVariant = effort(event.RequestedVariant);
  return model || reasoning || tokens || cost || profileID || requested ?
    { model, reasoning, tokens, cost, provider: identifier(event.Provider), profileID, requested, requestedVariant } : null;
}

export function executionIdentities(missionID) {
  const observations = new Map();
  const key = (taskID, executionID) => JSON.stringify([taskID ?? null, executionID]);
  return {
    receive(event) {
      if (event.MissionID !== missionID || !event.ExecutionID || (!event.TaskID && event.AgentID !== 'SUPERVISOR')) return;
      const update = modelObservation(event);
      if (!update) return;
      const id = key(event.TaskID, event.ExecutionID), previous = observations.get(id);
      if (!Number.isSafeInteger(event.Sequence) || previous && previous.sequence >= event.Sequence) return;
      const changed = Boolean(previous && ['model', 'provider', 'profileID', 'requested'].some(field =>
        update[field] && previous[field] && previous[field] !== update[field]));
      observations.set(id, { sequence: event.Sequence, model: update.model ?? (changed ? null : previous?.model),
        provider: update.provider ?? previous?.provider, profileID: update.profileID ?? previous?.profileID,
        requested: update.requested ?? previous?.requested,
        requestedVariant: update.requestedVariant ?? (changed ? null : previous?.requestedVariant), reset: Boolean(previous?.reset || changed), reasoning: update.reasoning ?? (changed ? null : previous?.reasoning),
        tokens: update.tokens ?? (changed ? null : previous?.tokens), cost: update.cost ?? (changed ? null : previous?.cost) });
    },
    describe(agent = {}, profiles = [], mode) {
      const saved = agent.Identity ?? {}, seen = agent.SourceMissionID && agent.SourceMissionID!==missionID ? null : observations.get(key(agent.TaskID, agent.ExecutionID));
      const profileID = seen?.profileID ?? saved.ProfileID;
      const requested = seen?.requested ?? saved.RequestedModel;
      const providerID = seen?.provider ?? saved.Provider;
      const matches = profiles.filter(p => (profileID ? p.ProfileID === profileID : requested && providerID) &&
        (!providerID || p.Provider === providerID) && (!requested || p.ModelID === requested));
      const profile = matches.length === 1 ? matches[0] : null;
      const routed = Boolean(seen?.profileID && saved.ProfileID && seen.profileID !== saved.ProfileID ||
        seen?.requested && saved.RequestedModel && seen.requested !== saved.RequestedModel ||
        seen?.provider && saved.Provider && seen.provider !== saved.Provider);
      const runtime = (routed ? null : saved.Runtime) ?? identifier(profile?.Runtime);
      const provider = seen?.provider ?? saved.Provider ?? identifier(profile?.Provider);
      const fixture = runtime ? runtime === 'LocalFixture' : (mode === 'local' || mode === 'replay') &&
        provider === 'local' && requested === 'deterministic-fixture';
      return { fixture, provider, runtime: runtime ?? (fixture ? 'LocalFixture' : null),
        requested: requested ?? null, effective: fixture ? null : seen?.model ?? (seen?.reset || routed ? null : saved.RuntimeModel),
        modelSource: seen?.model ? 'execution journal' : seen?.reset ? null : saved.ModelSource,
        requestedVariant: seen?.requestedVariant ?? (routed ? null : saved.RequestedVariant) ?? null,
        runtimeVariant: seen?.reset || routed ? null : saved.RuntimeVariant ?? null,
        requestedEffort: (routed ? null : saved.RequestedReasoning) ?? null, effectiveEffort: fixture ? null : seen?.reasoning ?? (seen?.reset || routed || seen?.model && seen.model !== saved.RuntimeModel ? null : saved.EffectiveReasoning),
        tokens: seen?.tokens ?? saved.Tokens, tokenScope: seen?.tokens ? 'last turn' : 'attempt',
        cost: seen?.cost ?? saved.Billed };
    }
  };
}

export function modelLabel(identity, width) {
  const trim = (value, room) => value.length <= room ? value : room < 2 ? '…' : value.slice(0,room - 1) + '…';
  if (identity.fixture) return { model: 'LOCAL FIXTURE', reasoning: 'n/a' };
  const model = identity.effective ?? (identity.requested ? '~' + identity.requested : '?');
  const requestedLevel = identity.requestedVariant ?? identity.requestedEffort;
  const reasoning = identity.effectiveEffort ?? (requestedLevel ? '~' + requestedLevel : '?');
  const level = trim(reasoning, Math.max(2,Math.min(reasoning.length,Math.floor(width / 2))));
  return { model: trim(model,Math.max(1,width - level.length - 3)), reasoning: level };
}
