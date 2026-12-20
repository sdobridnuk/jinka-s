// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { boundedSubscriptionOperation } from './goal-subscription-turn.js';
import { codexWorkerBinding } from './codex-worker-admission.js';
import { acquireSubscriptionTurnFence } from './subscription-turn-fence.js';

const id = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,100}$/;
const modelPattern = /^[a-z0-9][a-z0-9.-]{0,100}$/;
const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);

// One instance per admitted execution, owned by the Connector. No session adoption.
export function codexGoalWorkerRPC({ request, verifyWorker, binding, model, modelProvider = 'openai', effort, turnFenceDirectory, beforeTurn }) {
  if (typeof request !== 'function' || typeof verifyWorker !== 'function' ||
      (!['openai','jinka_connection'].includes(modelProvider) || !matches(model, modelProvider === 'openai' ? modelPattern : /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/)) || !efforts.has(effort)) {
    throw new Error('CODEX_WORKER_RPC_CONFIGURATION_INVALID');
  }
  const expected = codexWorkerBinding(binding);
  const cwd = expected.WorkspaceURI.slice('file://'.length);
  const selected = () => [{ environmentId: expected.EnvironmentID, cwd, runtimeWorkspaceRoots: [cwd] }];
  const dispatch = (method, params, signal) => {
    signal?.throwIfAborted();
    return request(method, params, { signal });
  };
  const checkBinding = async signal => {
    const observed = await verifyWorker(signal);
    if (Object.keys(expected).some(key => observed?.[key] !== expected[key])) {
      throw new Error('CODEX_WORKER_RPC_BINDING_CHANGED');
    }
  };
  const preflight = async signal => {
    await checkBinding(signal);
    await boundedSubscriptionOperation(async probe => {
      const readSignal = signal ? AbortSignal.any([signal, probe]) : probe;
      const params = { environmentId: expected.EnvironmentID };
      const status = await dispatch('environment/status', params, readSignal);
      if (status?.status !== 'ready') throw new Error('CODEX_WORKER_RPC_ENVIRONMENT_NOT_READY');
      const info = await dispatch('environment/info', params, readSignal);
      if (info?.cwd !== expected.WorkspaceURI) throw new Error('CODEX_WORKER_RPC_WORKSPACE_MISMATCH');
    }, 2_000, 'CODEX_WORKER_RPC_HEALTH_TIMEOUT');
    await checkBinding(signal);
  };

  let threadID;
  let turnID;
  let turnFence;
  let threadPending = false;
  let turnPending = false;
  return Object.freeze({
    async startThread(signal) {
      if (threadPending) throw new Error('CODEX_WORKER_RPC_THREAD_ALREADY_REQUESTED');
      await preflight(signal);
      if (threadPending) throw new Error('CODEX_WORKER_RPC_THREAD_ALREADY_REQUESTED');
      threadPending = true;
      const reply = await dispatch('thread/start', {
        model, modelProvider, config: { model_reasoning_effort: effort },
        cwd, environments: selected(), approvalPolicy: 'never', dynamicTools: []
      }, signal);
      if (!matches(reply?.thread?.id, id) || reply.model !== model || reply.modelProvider !== modelProvider ||
          reply.reasoningEffort !== effort || reply.approvalPolicy !== 'never' || reply.cwd !== cwd ||
          reply.runtimeWorkspaceRoots?.length !== 1 || reply.runtimeWorkspaceRoots[0] !== cwd) {
        throw new Error('CODEX_WORKER_RPC_THREAD_UNVERIFIED');
      }
      threadID = reply.thread.id;
      return threadID;
    },
    async startTurn({ text, outputSchema }, signal) {
      if (!threadID || turnPending) throw new Error('CODEX_WORKER_RPC_TURN_DENIED');
      if (typeof text !== 'string' || !text.trim()) throw new Error('CODEX_WORKER_RPC_TURN_INPUT_INVALID');
      await preflight(signal);
      if (turnPending) throw new Error('CODEX_WORKER_RPC_TURN_DENIED');
      if (typeof turnFenceDirectory !== 'string') throw new Error('CODEX_WORKER_RPC_DURABLE_FENCE_REQUIRED');
      turnPending = true;
      turnFence = await acquireSubscriptionTurnFence(turnFenceDirectory, {
        ExecutionID: expected.ExecutionID, ThreadID: threadID
      });
      try {
        await checkBinding(signal);
        if (beforeTurn && await beforeTurn(signal) !== true) throw new Error('CODEX_WORKER_TURN_PREFLIGHT_DENIED');
        signal?.throwIfAborted();
      } catch (error) {
        await turnFence.releaseUnsent();
        throw error;
      }
      turnFence.markDispatched();
      const reply = await dispatch('turn/start', {
        threadId: threadID, model, effort, serviceTierForTurn: 'default', approvalPolicy: 'never', cwd,
        environments: selected(), input: [{ type: 'text', text, text_elements: [] }],
        ...(outputSchema ? { outputSchema } : {})
      }, signal);
      if (!matches(reply?.turn?.id, id)) throw new Error('CODEX_WORKER_RPC_TURN_UNVERIFIED');
      await turnFence.bindTurn(reply.turn.id);
      turnID = reply.turn.id;
      return turnID;
    },
    async interruptTurn(signal) {
      if (!turnID) throw new Error('CODEX_WORKER_RPC_TURN_UNVERIFIED');
      return dispatch('turn/interrupt', { threadId: threadID, turnId: turnID }, signal);
    },
    async recordTerminal(notification, { retainLocal = notification?.turn?.status !== 'completed' } = {}) {
      if (!turnID || notification?.threadId !== threadID || notification.turn?.id !== turnID) {
        throw new Error('CODEX_WORKER_RPC_TERMINAL_UNVERIFIED');
      }
      await turnFence.releaseTerminal(notification, { retainLocal });
    }
  });
}
