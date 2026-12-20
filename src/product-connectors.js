// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { connectorFile, connectorHost, connectorOptions, readConnectorDocument } from './connector-sdk.js';
import { localHostConnector, localStorageConnector, officialCodexConnector, trackerConnector } from './connectors.js';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const digest = /^[a-f0-9]{64}$/u;
const modulePath = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}\.mjs$/u;

async function operatorExtensions(env) {
  const { JINKA_CONNECTOR_EXTENSION_ROOT: root, JINKA_CONNECTOR_EXTENSION_MANIFEST: manifest,
    JINKA_CONNECTOR_EXTENSION_MANIFEST_SHA256: approved } = env;
  if (!root && !manifest && !approved) return [];
  if (!root || !manifest || !digest.test(approved ?? '')) throw new Error('CONNECTOR_EXTENSION_APPROVAL_REQUIRED');
  const bytes = await readFile(await connectorFile(resolve(root), manifest));
  if (bytes.length > 65536 || sha256(bytes) !== approved) throw new Error('CONNECTOR_EXTENSION_MANIFEST_MISMATCH');
  const record = JSON.parse(bytes.toString('utf8'));
  if (!connectorOptions(record, ['schema', 'modules']) || record.schema !== 1 ||
      !Array.isArray(record.modules) || record.modules.length === 0 || record.modules.length > 16) {
    throw new Error('CONNECTOR_EXTENSION_MANIFEST_INVALID');
  }
  const paths = new Set();
  const approvedModules = [];
  for (const entry of record.modules) {
    if (!connectorOptions(entry, ['path', 'sha256']) || !modulePath.test(entry.path ?? '') ||
        entry.path.split('/').some(part => !part || part === '.' || part === '..') ||
        !digest.test(entry.sha256 ?? '') || paths.has(entry.path)) throw new Error('CONNECTOR_EXTENSION_MANIFEST_INVALID');
    paths.add(entry.path);
    const body = await readFile(await connectorFile(resolve(root), entry.path));
    if (body.length > 1048576 || sha256(body) !== entry.sha256) throw new Error('CONNECTOR_EXTENSION_BYTES_MISMATCH');
    approvedModules.push(body);
  }
  // Load the bytes already verified against the operator-approved manifest.
  // Extensions are trusted local code. A data URL keeps the module self-contained.
  return Promise.all(approvedModules.map(async body => (await import('data:text/javascript;base64,' +
    body.toString('base64'))).default));
}

// This is the operator-owned composition root. Mission inputs and IPC never select it.
export async function productConnectors(configPath, config, env = process.env) {
  const profileFile = env.JINKA_CONNECTOR_PROFILE;
  const approvalFile = env.JINKA_CONNECTOR_APPROVAL;
  if (!profileFile && !approvalFile) return null;
  if (!profileFile || !approvalFile) throw new Error('CONNECTOR_APPROVAL_REQUIRED');
  const [profile, approval, connectors] = await Promise.all([
    readConnectorDocument(resolve(profileFile)), readConnectorDocument(resolve(approvalFile)), operatorExtensions(env)
  ]);
  const host = connectorHost({
    connectors: [officialCodexConnector(), trackerConnector('github'), trackerConnector('gitlab'),
      localStorageConnector(resolve(dirname(configPath), config.runtime.projectData)), localHostConnector(), ...connectors],
    resolveCredential: reference => Object.hasOwn(env, reference) ? env[reference] : undefined
  });
  return host.authorize(profile, approval);
}

export async function qualifiedCodexLaunch(session, profile, signal) {
  if (!session) return null;
  const launch = await session.run('provider', 'launch', {}, signal);
  if (!connectorOptions(launch, ['executable', 'model', 'effort']) || launch.executable !== 'codex' ||
      launch.model !== profile.ModelID || launch.effort !== profile.ReasoningEffort) {
    throw new Error('CONNECTOR_ROUTE_PROFILE_MISMATCH');
  }
  return launch;
}
