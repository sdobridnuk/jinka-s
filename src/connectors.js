// SPDX-License-Identifier: MIT

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { connectorFile, connectorOptions, defineConnector, localConnectorName } from './connector-sdk.js';

const modelID = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/u;
const repositoryID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)+$/u;
const commit = /^[a-f0-9]{40,64}$/u;

export function officialCodexConnector() {
  return defineConnector({
    apiVersion: 1, kind: 'provider', id: 'codex-cli',
    validateOptions: options => connectorOptions(options, ['executable', 'model', 'effort']) &&
      options.executable === 'codex' && typeof options.model === 'string' && modelID.test(options.model) &&
      ['low', 'medium', 'high', 'xhigh'].includes(options.effort),
    run(operation, request, { options }) {
      if (!connectorOptions(request, []) || operation !== 'launch') throw new Error('CODEX_CONNECTOR_REQUEST_INVALID');
      return Object.freeze({ executable: options.executable, model: options.model, effort: options.effort });
    }
  });
}

export function localStorageConnector(root) {
  if (!isAbsolute(root)) throw new Error('CONNECTOR_STORAGE_ROOT_INVALID');
  return defineConnector({
    apiVersion: 1, kind: 'storage', id: 'local-files',
    validateOptions: options => connectorOptions(options, []),
    async run(operation, request, { signal }) {
      if (!connectorOptions(request, ['path']) || operation !== 'read') throw new Error('STORAGE_REQUEST_INVALID');
      const path = await connectorFile(root, request.path);
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        signal.throwIfAborted();
        const size = 1024 * 1024;
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > size) throw new Error('STORAGE_RECORD_TOO_LARGE');
        const buffer = Buffer.alloc(size + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        signal.throwIfAborted();
        if (bytesRead !== stat.size) throw new Error('STORAGE_RECORD_CHANGED');
        return buffer.subarray(0, bytesRead);
      } finally { await file.close(); }
    }
  });
}

export function localHostConnector() {
  return defineConnector({
    apiVersion: 1, kind: 'host', id: 'local-os',
    validateOptions: options => connectorOptions(options, []),
    run(operation, request) {
      if (!connectorOptions(request, []) || operation !== 'inspect') throw new Error('HOST_REQUEST_INVALID');
      return Object.freeze({ platform: process.platform, arch: process.arch });
    }
  });
}

const trackers = Object.freeze({
  github: {
    origin: 'https://api.github.com',
    path: (repository, revision) => '/repos/' + repository.split('/').map(encodeURIComponent).join('/') + '/commits/' + revision,
    revision: value => value.sha
  },
  gitlab: {
    origin: 'https://gitlab.com',
    path: (repository, revision) => '/api/v4/projects/' + encodeURIComponent(repository) + '/repository/commits/' + revision,
    revision: value => value.id
  }
});

export function trackerConnector(name, { transport = fetch } = {}) {
  if (!Object.hasOwn(trackers, name)) throw new Error('TRACKER_CONNECTOR_UNSUPPORTED');
  const target = trackers[name];
  return defineConnector({
    apiVersion: 1, kind: 'tracker', id: name,
    validateOptions: options => connectorOptions(options, ['repository', 'credentialRef']) &&
      typeof options.repository === 'string' && repositoryID.test(options.repository) &&
      (options.credentialRef === undefined || localConnectorName(options.credentialRef)),
    async run(operation, request, { options, signal, resolveCredential }) {
      if (operation !== 'readCheckpoint' || !connectorOptions(request, ['revision']) ||
          typeof request.revision !== 'string' || !commit.test(request.revision)) throw new Error('TRACKER_REQUEST_INVALID');
      const headers = { accept: 'application/json' };
      if (options.credentialRef) {
        const value = await resolveCredential?.(options.credentialRef);
        if (!value || typeof value !== 'string') throw new Error('TRACKER_CREDENTIAL_UNAVAILABLE');
        headers.authorization = 'Bearer ' + value;
      }
      const response = await transport(new URL(target.path(options.repository, request.revision), target.origin),
        { headers, signal, redirect: 'error' });
      if (!response.ok) throw new Error('TRACKER_READ_FAILED');
      const value = await response.json();
      if (target.revision(value) !== request.revision) throw new Error('TRACKER_REVISION_MISMATCH');
      return Object.freeze({ repository: options.repository, revision: request.revision });
    }
  });
}
