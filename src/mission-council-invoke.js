// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { api } from './api.js';

export const councilApiInvoke = ({ timeoutMs = 60000, synthesisTimeoutMs = timeoutMs, panelOutputTokens = null, fetcher = fetch, env = process.env,
  beforeRequest = null, dispatch = null, maxOutputTokens = undefined, requestIDPrefix = null, onTransportDiagnostic = null } = {}) =>
  async ({ profile, prompt, councilID = null, participantID = null, round = null,
    missionID = null, projectID = null, executionID = null, callID = null, signal = null }) => {
    if (profile.Runtime !== 'DirectAPI') throw new Error(`Text-only Council runtime unsupported: ${profile.Runtime}`);
    if (profile.AuthStatus !== 'CONFIRMED' || profile.Availability !== 'AVAILABLE') throw new Error(`Council profile unavailable: ${profile.ProfileID}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), round === 3 ? synthesisTimeoutMs : timeoutMs);
    const identity = executionID ?? (councilID ? `council:${councilID}:${participantID}:${round}` : null);
    const admitted = beforeRequest ? (request) => beforeRequest({ ...request, MissionID: missionID,
      ExecutionID: identity, ProjectID: projectID, ProfileID: profile.ProfileID, ...(participantID ? {AgentID:participantID} : {}),
      BillingClass: profile.BillingClass ?? null }) : null;
    try {
      const engine = api(profile.Provider, profile.ModelID, { endpointProfile: profile.EndpointProfile,
        reasoningEffort: profile.ReasoningEffort, textOnly: true, maxTurns: 1,
        maxOutputTokens: round !== 3 && panelOutputTokens !== null ? Math.min(maxOutputTokens, panelOutputTokens) : maxOutputTokens,
        beforeRequest: admitted, dispatch,
        requestIDPrefix: requestIDPrefix ?? identity ?? undefined },
      fetcher, env);
      const child = engine.start([], signal ? AbortSignal.any([signal, controller.signal]) : controller.signal, process.cwd(), callID ?? identity);
      const chunks = [];
      let stderr = '';
      child.stdout.on('data', (chunk) => chunks.push(chunk));
      child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
      child.stdin.end(prompt);
      const code = await new Promise((resolve, reject) => { child.on('close', resolve); child.on('error', reject); });
      const events = Buffer.concat(chunks).toString('utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
      const diagnostics = events.filter(event => event.type === 'api.transport');
      for (const event of diagnostics) await onTransportDiagnostic?.(event);
      if (code !== 0) throw Object.assign(new Error(stderr.trim() || `Council API exit ${code}`),
        { TransportDiagnostics: diagnostics });
      const text = events.findLast((event) => event.type === 'item.completed')?.item?.text;
      if (typeof text !== 'string') throw new Error('Council API returned no text');
      const turns = events.filter((event) => event.type === 'turn.completed');
      const served = events.findLast((event) => typeof event.served_model === 'string')?.served_model;
      return { text, EffectiveModel: served ?? 'UNKNOWN', ModelIdentityConfidence: served ? 'PROVIDER_CONFIRMED' : 'REQUESTED_ONLY',
        TokenUsage: turns.at(-1)?.usage ?? 'UNKNOWN', QuotaUsage: 'UNKNOWN',
        ...(diagnostics.length ? { TransportDiagnostics: diagnostics } : {}) };
    } finally { clearTimeout(timer); }
  };
