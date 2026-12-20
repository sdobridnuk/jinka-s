// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createServer } from 'node:net';
import { digestOf } from '../agent-commitment.js';
import { codexWorkerBinding } from '../codex-worker-admission.js';
import { codexBrokerScope, verifyCodexBrokerRequest } from '../codex-broker-binding.js';

const requireSlot = ok => { if (!ok) throw new Error('CODEX_SLOT_REQUEST_DENIED'); };

// A slot is one execution. The caller supplies the independently registered
// scope, never an identity learned from an incoming socket message.
export function slotEndpoint({ role, currentScope, handle }) {
  requireSlot(['connector', 'verifier'].includes(role));
  const actions = role === 'connector' ? ['attach', 'request', 'terminal', 'collect', 'usage', 'close', 'release'] : ['verify'];
  let pinned, invocation, ready, attached, thread, turn, terminal, closed, released;
  const consumed = new Set();
  const dispatch = async (message, signal) => {
    const { Action, Scope, Binding } = message;
    requireSlot(!released && (Action === 'preflight' || actions.includes(Action)));
    const scope = codexBrokerScope(await currentScope(signal));
    verifyCodexBrokerRequest({ Action: 'inspect', Scope }, scope);
    const hash = digestOf(scope);
    signal.throwIfAborted();
    requireSlot(!released && (!closed || Action === 'release'));
    if (Action === 'preflight') {
      requireSlot(!pinned && Binding === undefined);
      pinned = hash;
    } else {
      requireSlot(pinned === hash && ready);
      const worker = codexWorkerBinding(Binding);
      requireSlot(digestOf(worker) === digestOf(codexWorkerBinding({ ...scope, InvocationID: worker.InvocationID })));
      if (Action === 'attach' || Action === 'verify' || Action === 'release' && !invocation) {
        requireSlot(!invocation);
        invocation = worker.InvocationID;
      }
      requireSlot(invocation === worker.InvocationID);
      if (Action === 'release') released = true;
    }
    const key = Action === 'request' ? message.Method : Action;
    if (Action === 'request') requireSlot(['environment/info', 'environment/status', 'thread/start',
      'turn/start', 'turn/interrupt'].includes(key));
    if (Action === 'request') requireSlot(attached);
    if (key === 'turn/start') requireSlot(thread && message.Params?.threadId === thread);
    if (key === 'turn/interrupt') requireSlot(turn && !terminal && message.Params?.threadId === thread &&
      message.Params?.turnId === turn);
    if (Action === 'terminal') requireSlot(turn && message.ThreadID === thread && message.TurnID === turn);
    if (['usage', 'collect'].includes(Action)) requireSlot(terminal);
    if (Action === 'close') closed = true;
    if (!['environment/info', 'environment/status'].includes(key)) {
      requireSlot(!consumed.has(key));
      consumed.add(key);
    }
    const Result = await handle(message, signal);
    signal.throwIfAborted();
    requireSlot(Action === 'release' || !released);
    if (Action === 'preflight') ready = Result?.Verified === true;
    if (Action === 'attach') attached = Result?.Ready === true && Result.InvocationID === invocation;
    if (key === 'thread/start') thread = Result?.thread?.id;
    if (key === 'turn/start') turn = Result?.turn?.id;
    if (Action === 'terminal') terminal = Result?.threadId === thread && Result?.turn?.id === turn &&
      Result.turn.status === 'completed';
    return { Status: 'PASS', ScopeSHA256: hash, Result };
  };
  const server = createServer(socket => {
    const stop = new AbortController();
    const timer = setTimeout(() => socket.destroy(), 5000);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { clearTimeout(timer); stop.abort(); });
    socket.setEncoding('utf8');
    let body = '', busy = false;
    socket.on('data', async chunk => {
      body += chunk;
      if (busy || Buffer.byteLength(body) > 70000) return socket.destroy();
      if (!body.endsWith('\n')) return;
      busy = true;
      try {
        const message = JSON.parse(body);
        clearTimeout(timer);
        socket.setTimeout(message.Action === 'terminal' ? 605000 : 24000, () => socket.destroy());
        const response = await dispatch(message, stop.signal);
        socket.end(JSON.stringify(response) + '\n', () => socket.destroy());
      } catch (error) {
        const Reason = ['CODEX_PROVIDER_RATE_LIMITED','CODEX_PROVIDER_REQUEST_FAILED'].includes(error?.message) ?
          error.message : 'CODEX_SLOT_REQUEST_DENIED';
        socket.end(JSON.stringify({Status:'HOLD',Reason}) + '\n', () => socket.destroy());
      }
    });
  });
  server.maxConnections = 6;
  return server;
}
