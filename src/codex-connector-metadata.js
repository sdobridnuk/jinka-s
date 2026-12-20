// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createServer } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { codexWorkerBinding } from './codex-worker-admission.js';

// Private Connector endpoint for a single execution. Reconstruct the permitted
// requests locally. No wire-supplied flags, tools, bearer, or turn are forwarded.
export function connectorMetadata({ binding, model, effort, provider = 'openai', request, writableWorkspace = false, readOnlyWorkspace = false }) {
  const expected = codexWorkerBinding(binding);
  const cwd = expected.WorkspaceURI.slice('file://'.length);
  const environment = { environmentId: expected.EnvironmentID };
  const thread = { model, modelProvider: provider, config: { model_reasoning_effort: effort },
    cwd, environments: [{ ...environment, cwd, runtimeWorkspaceRoots: [cwd] }], approvalPolicy: 'never', dynamicTools: [] };
  let opened = false;
  return async ({ Binding, Method, Params }, signal) => {
    const start = Method === 'thread/start';
    const allowed = start ? thread : ['environment/info', 'environment/status'].includes(Method) ? environment : null;
    if (!allowed || !isDeepStrictEqual(Binding, expected) || !isDeepStrictEqual(Params, allowed) || start && opened) {
      throw new Error('CODEX_CONNECTOR_METADATA_DENIED');
    }
    signal?.throwIfAborted();
    if (start) opened = true;
    const forwarded = structuredClone(allowed);
    if (start && readOnlyWorkspace) forwarded.sandbox = 'read-only';
    if (start && writableWorkspace) forwarded.sandbox = 'workspace-write';
    const result = await request(Method, forwarded, { signal });
    if (start) {
      const { model, modelProvider, reasoningEffort, approvalPolicy, cwd, runtimeWorkspaceRoots } = result;
      if (readOnlyWorkspace && (result.sandbox?.type !== 'readOnly' || result.sandbox.networkAccess !== false ||
          !isDeepStrictEqual(runtimeWorkspaceRoots, [cwd]) || cwd !== forwarded.cwd)) {
        throw new Error('CODEX_CONNECTOR_WORKSPACE_POLICY_DENIED');
      }
      if (writableWorkspace && (result.sandbox?.type !== 'workspaceWrite' ||
          result.sandbox.networkAccess !== false || !isDeepStrictEqual(runtimeWorkspaceRoots,[expected.WorkspaceURI.slice(7)]) ||
          !isDeepStrictEqual(result.sandbox.writableRoots,[]))) {
        throw new Error('CODEX_CONNECTOR_WORKSPACE_POLICY_DENIED');
      }
      return { thread: { id: result.thread?.id }, model, modelProvider, reasoningEffort, approvalPolicy, cwd, runtimeWorkspaceRoots };
    }
    return Method === 'environment/status' ? { status: result.status } : { cwd: result.cwd };
  };
}

export function connectorMetadataServer(options) {
  const dispatch = connectorMetadata(options);
  const server = createServer(socket => {
    const stop = new AbortController();
    const timer = setTimeout(() => socket.destroy(), 10000);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => { clearTimeout(timer); stop.abort(); });
    socket.setEncoding('utf8');
    let body = '';
    let busy = false;
    socket.on('data', async chunk => {
      body += chunk;
      if (busy || Buffer.byteLength(body) > 8192) return socket.destroy();
      if (!body.endsWith('\n')) return;
      busy = true;
      try {
        const response = await dispatch(JSON.parse(body), stop.signal);
        socket.end(JSON.stringify(response) + '\n');
      } catch {
        socket.end('{"Status":"HOLD","Reason":"CODEX_CONNECTOR_METADATA_DENIED"}\n');
      }
    });
  });
  server.maxConnections = 2;
  return server;
}
