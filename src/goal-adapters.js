// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { agentAdapter } from './agent-adapter-contract.js';

export function codexSubscriptionGoalAdapter(quota, route) {
  const capability = route ? { State: 'QUALIFIED', EvidenceSHA256: route.evidence } : { State: 'DISCOVERED' };
  const eligible = async () => {
    if (route?.executionOnly === true) return route.enabled ?
      { Status:'PASS' } : { Status:'HOLD', Reason:'CODEX_EXECUTION_ROUTE_UNAVAILABLE' };
    const status = await quota();
    if (status.Allowed !== true || status.PurchasedCredits !== 'NONE' || !route) {
      return { Status: 'HOLD', Reason: status.HoldReason ?? 'CODEX_LIVE_EXECUTION_UNQUALIFIED' };
    }
    return { Status: 'PASS' };
  };
  return agentAdapter({ ID: 'codex-subscription', Provenance: route?.synthetic === true ? 'SYNTHETIC_QUALIFICATION' : 'SERVER_RUNTIME',
    Modes: ['NATIVE_GOAL', 'AGENT_SESSION', 'MANAGED_LOOP'],
    Capabilities: {
      NATIVE_GOAL: { State: 'BLOCKED' }, SESSION_RESUME: { State: 'DISCOVERED' },
      VISION: { State: 'DISCOVERED' }, STRUCTURED_OUTPUT: { State: 'DISCOVERED' },
      STREAMING: { State: 'DISCOVERED' }, INTERRUPT: capability,
      USAGE_TELEMETRY: { State: 'DISCOVERED' }, QUOTA_TELEMETRY: { State: 'DISCOVERED' },
      COST_TELEMETRY: { State: 'UNSUPPORTED' }, CHECKPOINT: capability,
      SUBAGENTS: { State: 'BLOCKED' }, CONTEXT_LIMIT: { State: 'UNKNOWN' }
    },
    Operations: {
      ...route?.operations,
      validateConfiguration: eligible,
      checkAvailability: eligible,
      getQuota: async () => route?.executionOnly === true ? {Status:'UNSUPPORTED'} :
        { Status:'PASS', Quota: await quota() }
    }
  });
}

export function deterministicGoalAdapter({ verifySHA256, verifier }) {
  return agentAdapter({ ID: 'local-deterministic', Provenance: 'DETERMINISTIC_RUNTIME', Modes: ['DETERMINISTIC'],
    Capabilities: { LOCAL_EXECUTION: { State: 'QUALIFIED', EvidenceSHA256: verifySHA256 },
      CHECKPOINT: { State: 'QUALIFIED', EvidenceSHA256: verifySHA256 },
      COST_TELEMETRY: { State: 'UNSUPPORTED' }, QUOTA_TELEMETRY: { State: 'UNSUPPORTED' },
      NATIVE_GOAL: { State: 'UNSUPPORTED' }, USAGE_TELEMETRY: { State: 'UNSUPPORTED' } },
    Operations: {
      validateConfiguration: async () => ({ Status: 'PASS' }),
      checkAvailability: async () => ({ Status: 'PASS' }),
      createSession: async request => ({ Status: 'PASS', SessionID: request.ExecutionID }),
      startExecution: async (request, context) => ({ Status: 'SUCCESS', ExecutionID: request.ExecutionID,
        Result: await verifier(request, context) }),
      collectEvidence: async request => ({ Status: 'PASS', Data: request.Result?.Result }),
      closeSession: async () => ({ Status: 'PASS' })
    }
  });
}
