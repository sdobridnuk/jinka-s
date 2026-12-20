// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

export const agentOperations = Object.freeze(['discoverCapabilities', 'validateConfiguration', 'checkAvailability',
  'getQuota', 'estimateUsage', 'createSession', 'startExecution', 'continueExecution', 'observeExecution',
  'interruptExecution', 'resumeExecution', 'collectEvidence', 'getUsage', 'closeSession']);
export const agentCapabilities = Object.freeze(['NATIVE_GOAL', 'SESSION_RESUME', 'SUBAGENTS', 'VISION',
  'TOOL_CALLING', 'STRUCTURED_OUTPUT', 'STREAMING', 'INTERRUPT', 'USAGE_TELEMETRY', 'QUOTA_TELEMETRY',
  'COST_TELEMETRY', 'CHECKPOINT', 'MODEL_ROUTING', 'CONTEXT_LIMIT', 'LOCAL_EXECUTION']);
const states = new Set(['DECLARED', 'DISCOVERED', 'QUALIFIED', 'BLOCKED', 'UNSUPPORTED', 'UNKNOWN']);
const patterns = {
  NATIVE_GOAL: ['NATIVE_GOAL', 'CHECKPOINT', 'INTERRUPT'],
  AGENT_SESSION: ['SESSION_RESUME', 'CHECKPOINT', 'INTERRUPT'],
  MANAGED_LOOP: ['CHECKPOINT', 'INTERRUPT'],
  DETERMINISTIC: ['LOCAL_EXECUTION', 'CHECKPOINT']
};
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const sha = /^[a-f0-9]{64}$/;
export const unsupportedAgentOperation = name => Object.freeze({ Status: 'UNSUPPORTED', Operation: name });

export function agentAdapter({ ID, Modes, Capabilities = {}, Operations = {}, Provenance }) {
  if (typeof ID !== 'string' || !identifier.test(ID) || !Array.isArray(Modes) || !Modes.length ||
      new Set(Modes).size !== Modes.length || Modes.some(mode => !Object.hasOwn(patterns, mode)) ||
      !['SERVER_RUNTIME', 'DETERMINISTIC_RUNTIME', 'SYNTHETIC_QUALIFICATION'].includes(Provenance) ||
      Object.keys(Operations).some(name => !agentOperations.includes(name) || typeof Operations[name] !== 'function') ||
      Object.keys(Capabilities).some(name => !agentCapabilities.includes(name))) throw new Error('AGENT_ADAPTER_DEFINITION_INVALID');
  const capabilities = {};
  for (const name of agentCapabilities) {
    const row = Capabilities[name] ?? { State: 'UNKNOWN' };
    if (!states.has(row.State) || row.State === 'QUALIFIED' &&
      (typeof row.EvidenceSHA256 !== 'string' || !sha.test(row.EvidenceSHA256))) {
      throw new Error('AGENT_ADAPTER_CAPABILITY_INVALID');
    }
    capabilities[name] = Object.freeze({ State: row.State, EvidenceSHA256: row.EvidenceSHA256 ?? null });
  }
  const known = Object.freeze(capabilities);
  return Object.freeze({ ID, Modes: Object.freeze([...Modes]), Capabilities: known, Provenance,
    discoverCapabilities: async () => ({ Status: 'PASS', AdapterID: ID, Provenance, Capabilities: known }),
    requireMode(mode) {
      if (!Modes.includes(mode)) return { Status: 'UNSUPPORTED', Mode: mode };
      const missing = patterns[mode].filter(name => known[name].State !== 'QUALIFIED');
      return missing.length ? { Status: 'HOLD', Mode: mode, Missing: missing } : { Status: 'PASS', Mode: mode };
    },
    async call(operation, input, context) {
      if (!agentOperations.includes(operation)) throw new Error('AGENT_ADAPTER_OPERATION_INVALID');
      if (operation === 'discoverCapabilities') return this.discoverCapabilities();
      const handler = Operations[operation];
      return handler ? handler(input, context) : unsupportedAgentOperation(operation);
    } });
}
