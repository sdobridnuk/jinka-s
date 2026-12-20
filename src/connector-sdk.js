// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const CONNECTOR_API_VERSION = 1;

const operations = Object.freeze({
  provider: Object.freeze(['launch']),
  tracker: Object.freeze(['readCheckpoint']),
  storage: Object.freeze(['read']),
  host: Object.freeze(['inspect'])
});
const id = /^[a-z][a-z0-9.-]{0,63}$/u;
const localName = /^[a-zA-Z0-9._-]{1,80}$/u;
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const exact = (value, fields) => plain(value) && Object.keys(value).every(key => fields.includes(key));
const uuidLike = value => typeof value === 'string' && localName.test(value);
const fail = code => { throw new Error(code); };
const sha = value => createHash('sha256').update(value).digest('hex');

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (plain(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

function immutableData(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)) return value;
  if (Array.isArray(value)) return Object.freeze(value.map(immutableData));
  if (!plain(value) || Object.keys(value).some(key => ['__proto__', 'prototype', 'constructor'].includes(key))) {
    fail('CONNECTOR_DATA_INVALID');
  }
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, immutableData(item)])));
}

function connectorDescriptor(definition) {
  if (!exact(definition, ['apiVersion', 'kind', 'id', 'validateOptions', 'run']) ||
      definition.apiVersion !== CONNECTOR_API_VERSION || !Object.hasOwn(operations, definition.kind) ||
      !id.test(definition.id ?? '') || typeof definition.validateOptions !== 'function' || typeof definition.run !== 'function') {
    fail('CONNECTOR_API_UNSUPPORTED');
  }
  return Object.freeze({ ...definition });
}

export function defineConnector(definition) {
  return connectorDescriptor(definition);
}

// Credential resolution and module loading belong to the trusted composition root.
// Profiles cannot load modules, name executable paths outside the host, or grant access.
export function connectorHost({ connectors, resolveCredential } = {}) {
  const registry = new Map();
  for (const input of connectors ?? []) {
    const connector = connectorDescriptor(input);
    const key = connector.kind + ':' + connector.id;
    if (registry.has(key)) fail('CONNECTOR_DUPLICATE');
    registry.set(key, connector);
  }

  const normalize = profile => {
    if (!exact(profile, ['id', 'revision', 'enabled', 'bindings']) || !uuidLike(profile.id) ||
        !Number.isSafeInteger(profile.revision) || profile.revision < 1 || profile.enabled !== true ||
        !exact(profile.bindings, Object.keys(operations)) || !Object.keys(profile.bindings).length) {
      fail('CONNECTOR_PROFILE_INVALID');
    }
    const normalized = {};
    for (const [kind, binding] of Object.entries(profile.bindings)) {
      if (!exact(binding, ['connector', 'options']) || !id.test(binding.connector ?? '') || !plain(binding.options)) {
        fail('CONNECTOR_BINDING_INVALID');
      }
      const connector = registry.get(kind + ':' + binding.connector);
      if (!connector) fail('CONNECTOR_NOT_REGISTERED');
      const options = immutableData(binding.options);
      if (connector.validateOptions(options) !== true) fail('CONNECTOR_OPTIONS_INVALID');
      normalized[kind] = { connector: connector.id, options };
    }
    return immutableData({ apiVersion: CONNECTOR_API_VERSION, id: profile.id, revision: profile.revision, bindings: normalized });
  };

  return Object.freeze({
    digest(profile) { return sha(canonical(normalize(profile))); },
    authorize(profile, approval) {
      const current = normalize(profile);
      const digest = sha(canonical(current));
      if (!exact(approval, ['profileDigest', 'permissions']) || approval.profileDigest !== digest ||
          !Array.isArray(approval.permissions) || approval.permissions.some(permission => {
            if (typeof permission !== 'string') return true;
            const [kind, operation, extra] = permission.split(':');
            return extra !== undefined || !current.bindings[kind] || !operations[kind].includes(operation);
          })) fail('CONNECTOR_APPROVAL_REQUIRED');
      const permissions = new Set(approval.permissions);
      return Object.freeze({
        id: current.id, revision: current.revision, digest,
        async run(kind, operation, request, signal = new AbortController().signal) {
          if (!permissions.has(kind + ':' + operation)) fail('CONNECTOR_PERMISSION_DENIED');
          signal.throwIfAborted();
          const binding = current.bindings[kind];
          const connector = registry.get(kind + ':' + binding.connector);
          const credentialRef = binding.options.credentialRef;
          return connector.run(operation, immutableData(request), Object.freeze({
            options: binding.options, signal,
            resolveCredential: reference => credentialRef !== undefined && reference === credentialRef
              ? resolveCredential?.(reference) : undefined,
            profile: Object.freeze({ id: current.id, revision: current.revision, digest })
          }));
        }
      });
    }
  });
}

export function connectorOptions(options, fields) {
  return exact(options, fields);
}

export function localConnectorName(value) {
  return uuidLike(value);
}

export async function readConnectorDocument(path) {
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/u, ''));
}

function inside(base, path) {
  const suffix = relative(base, path);
  return suffix && !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep);
}

// Prevents reading a foreign path or following a symlink outside a configured directory.
export async function connectorFile(base, path) {
  if (typeof path !== 'string' || isAbsolute(path)) fail('CONNECTOR_PATH_OUTSIDE_ROOT');
  const root = await realpath(base);
  const target = resolve(root, path);
  if (!inside(root, target)) fail('CONNECTOR_PATH_OUTSIDE_ROOT');
  const canonicalPath = await realpath(target);
  if (!inside(root, canonicalPath) || canonicalPath !== target) fail('CONNECTOR_PATH_OUTSIDE_ROOT');
  if (!(await lstat(target)).isFile()) fail('CONNECTOR_FILE_REQUIRED');
  return target;
}
