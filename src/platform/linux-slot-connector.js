// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { isDeepStrictEqual } from 'node:util';
import { sha256 } from '../agent-commitment.js';
import { containsCredentialMarker } from '../mission-project-memory.js';
import { connectorMetadata } from '../codex-connector-metadata.js';
import { profileFromGrant } from '../v3-execution-route.js';
import { appServerSlot, claimTurn, journalAppServerTerminal } from './codex-slot-stdio.js';
import { slotEndpoint } from './linux-slot-endpoint.js';

const check = ok => { if (!ok) throw new Error('CODEX_SLOT_UNCERTAIN'); };
const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9-]{0,100}$/.test(value);

export function slotTurnParams(grant, binding, threadId, input) {
  const { ModelID:model, ReasoningEffort:effort } = profileFromGrant(typeof grant === 'string' ? {ProfileID:grant} : grant);
  const cwd = binding.WorkspaceURI.slice(7);
  return { threadId, model, effort, serviceTierForTurn:'default', approvalPolicy:'never', cwd,
    environments:[{environmentId:binding.EnvironmentID,cwd,runtimeWorkspaceRoots:[cwd]}],
    input:[{type:'text',text:input.text,text_elements:[]}],
    ...(input.outputSchema ? {outputSchema:input.outputSchema} : {}) };
}

// Events come from one dedicated App Server connection, never Worker output.
// Completion is a transport receipt only. Billing needs separate finality.
export function completedOutput(events, threadId, turnId, model, effort = 'medium') {
  check(id(threadId) && id(turnId) && Array.isArray(events) && events.length <= 4096);
  let text, done = false;
  for (const { method, params } of events) {
    check(!['model/rerouted', 'account/updated', 'error'].includes(method));
    if (method === 'turn/completed') {
      check(!done && text && params.threadId === threadId && params.turn?.id === turnId &&
        params.turn.status === 'completed' && !params.turn.error);
      done = true;
    }
    if (method === 'item/completed' && params.item?.type === 'agentMessage') {
      check(!done && params.threadId === threadId && params.turnId === turnId);
      if (params.item.phase === 'commentary') continue;
      check(!text && params.item.phase === 'final_answer');
      text = params.item.text;
      check(typeof text === 'string' && Buffer.byteLength(text) <= 32768 && text.trim() && !containsCredentialMarker(text));
    }
  }
  check(done);
  return { threadId, turn: { id: turnId, status: 'completed' }, ModelID: model, ReasoningEffort: effort,
    Rerouted: false, FinalOutput: text, OutputSHA256: sha256(text) };
}

// Root host supplies a private App Server child and a pinned loopback relay.
// No bearer or caller-selected destination is accepted on the Connector RPC.
export async function protectedSlotConnector(options, signal) {
  const { child, directory, scope, invocation, accountSHA256, deadline, authorize, lifecycle, relay, token, profileID,
    metadataOnly = false, executionOnly = false } = options;
  check((metadataOnly === true || typeof authorize === 'function') && typeof options.attest === 'function' && deadline > Date.now());
  const pin = options.connectionProfile;
  check(isDeepStrictEqual(pin, options.grant?.ConnectionProfile));
  const transport = appServerSlot(child, { deadline, accountSHA256, authorize, metadataOnly, executionOnly,
    connectionProfile:pin,
    claim: (thread, params) => claimTurn(directory, scope, thread, params),
    ...(!metadataOnly && { journalTerminal: (claim, event) => journalAppServerTerminal(directory, scope, invocation, claim, event) }) });
  try {
    await transport.initialize(signal);
    const models = await transport.catalog(signal);
    const profile = profileFromGrant(options.grant ?? {ProfileID:profileID});
    check(models.some(row => row.ModelID === profile.ModelID && (options.grant?.ConnectionProfile
      ? row.Efforts.includes(profile.ReasoningEffort) : row.Medium)));
    const server = slotConnector({ ...options, transport, currentScope: async abort => {
      const current = await options.currentScope(abort);
      check(isDeepStrictEqual(current, scope) && Date.now() < deadline);
      return current;
    }, lifecycle: {
      async attach(binding, unit, abort) {
        const receipt = await lifecycle.attach(binding, unit, abort);
        check(receipt.Ready === true && receipt.InvocationID === binding.InvocationID);
        await transport.attach(binding.EnvironmentID, await relay(binding, unit, abort), token, abort);
        return receipt;
      },
      usage: (...args) => lifecycle.usage(...args),
      collect: (...args) => lifecycle.collect(...args),
      async close(abort) { transport.close(); return lifecycle.close(abort); },
      async release(abort) { transport.close(); return lifecycle.release(abort); }
    } });
    server.once('close', transport.close);
    if (pin) server.profileDigest = pin.Digest;
    return server;
  } catch (error) { transport.close(); throw error; }
}

// The protected host provides the authenticated transport, independent
// attestation and lifecycle. No executable, account or endpoint comes over RPC.
export function slotConnector({ currentScope, profileID, grant = profileID, deployment, input, transport, attest, lifecycle, metadataOnly = false, executionOnly = false }) {
  const { ModelID: model, ReasoningEffort: effort } = profileFromGrant(typeof grant === 'string' ? {ProfileID:grant} : grant);
  const pin = grant.ConnectionProfile;
  const provider = pin?.Protocol === 'responses' ? 'jinka_connection' : 'openai';
  const trusted = structuredClone(input);
  let metadata, threadId, turnId;
  return slotEndpoint({ role: 'connector', currentScope, async handle(message, signal) {
    const { Action, Binding, Method, Params } = message;
    if (['close', 'release'].includes(Action)) return lifecycle[Action](signal);
    if (metadataOnly) check(['preflight','attach'].includes(Action) || Action === 'request' &&
      ['thread/start','environment/status','environment/info'].includes(Method));
    if (Method === 'turn/interrupt' && Action === 'request') {
      check(turnId && isDeepStrictEqual(Params, { threadId, turnId }));
      return transport.request(Method, { threadId, turnId }, { signal });
    }
    const proof = await attest(message.Scope, Binding, signal);
    check(proof?.Verified === true && proof.VPN === (deployment?.Network.Interface ?? 'tun-ai') && proof.DirectFallback === false &&
      (executionOnly ? proof.ExecutionOnly === true :
        metadataOnly ? proof.MetadataOnly === true && proof.SubscriptionOnly === false : proof.SubscriptionOnly === true) &&
      proof.ProfileID === profileID &&
      proof.InputSHA256 === message.Scope.InputSHA256);
    signal.throwIfAborted();
    if (Action === 'preflight') return { Verified: true, VPN: proof.VPN, DirectFallback: false,
      ...(executionOnly ? { ExecutionOnly:true } : { SubscriptionOnly:!metadataOnly }), TokenSHA256:proof.TokenSHA256 };
    if (Action === 'attach') {
      const result = await lifecycle.attach(Binding, message.Unit, signal);
      metadata = connectorMetadata({ binding: Binding, model, effort, provider, readOnlyWorkspace:!!pin && pin.Role !== 'Worker', request: transport.request.bind(transport),
        writableWorkspace: executionOnly && grant.Role === 'WORKER' && grant.Stage === 'RUNNING' });
      return result;
    }
    if (Action === 'request' && Method === 'turn/start') {
      const expected = slotTurnParams(grant, Binding, threadId, trusted);
      check(id(threadId) && isDeepStrictEqual(expected, Params));
      const result = await transport.request(Method, expected, { signal });
      check(id(result?.turn?.id));
      turnId = result.turn.id;
      return { turn: { id: turnId } };
    }
    if (Action === 'request') {
      const result = await metadata(message, signal);
      if (Method === 'thread/start') {
        check(id(result.thread.id) && result.modelProvider === provider && result.model === model &&
          result.reasoningEffort === effort && result.approvalPolicy === 'never');
        threadId = result.thread.id;
      }
      return result;
    }
    if (Action === 'terminal') {
      const events = await transport.events(threadId, turnId, signal);
      const status = events.find(row => row.method === 'turn/completed')?.params.turn.status;
      if (['failed', 'interrupted'].includes(status)) {
        return { threadId, turn: { id: turnId, status } };
      }
      return completedOutput(events, threadId, turnId, model, effort);
    }
    check(['usage', 'collect'].includes(Action));
    return lifecycle[Action](threadId, turnId, signal);
  } });
}
