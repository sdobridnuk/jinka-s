// SPDX-License-Identifier: MIT
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { connectionCompatibility, connectionInWindow, validateTeamConnection } from './ai-team-connection-contract.js';
import { profileDisabled } from './model-execution-policy.js';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_PROFILES = 200;
const objectHasOnly = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => fields.includes(key));

export function connectionCatalog(document) {
  if (!objectHasOnly(document, ['Schema', 'Profiles']) || document.Schema !== 1 ||
      !Array.isArray(document.Profiles) || document.Profiles.length > MAX_PROFILES) {
    throw Error('CONNECTION_CATALOG_INVALID');
  }
  const ids = new Set(), credentials = new Map();
  return document.Profiles.map(row => {
    if (!objectHasOnly(row, ['Profile', 'Compatibility'])) throw Error('CONNECTION_CATALOG_ENTRY_INVALID');
    const profile = validateTeamConnection(row.Profile);
    if (ids.has(profile.ProfileID)) throw Error('CONNECTION_CATALOG_DUPLICATE_ID');
    ids.add(profile.ProfileID);
    if (profile.CredentialRef != null) {
      const previous = credentials.get(profile.CredentialRef);
      if (previous !== undefined && (previous.Mode !== profile.Mode || previous.EndpointRef !== profile.EndpointRef ||
          previous.CLIKind !== profile.CLIKind)) throw Error('CONNECTION_CREDENTIAL_ROUTE_REUSE');
      credentials.set(profile.CredentialRef, profile);
    }
    return { Profile: profile, Compatibility: connectionCompatibility(profile, row.Compatibility),
      Receipt: row.Compatibility };
  });
}

export async function readAiTeamConnectionCatalog(file) {
  if (!file) return [];
  if (!isAbsolute(file) || (process.platform === 'win32' && /^(?:\\\\|\/\/)/u.test(file))) {
    throw Error('CONNECTION_CATALOG_ABSOLUTE_PATH_REQUIRED');
  }
  let contents;
  try {
    const entry = await lstat(file);
    if (!entry.isFile() || entry.size > MAX_FILE_BYTES) throw Error();
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size === 0 || info.size > MAX_FILE_BYTES ||
          info.dev !== entry.dev || info.ino !== entry.ino ||
          (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0))) throw Error();
      const bytes = Buffer.alloc(info.size + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== info.size) throw Error();
      contents = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/u, ''));
    } finally { await handle.close(); }
  } catch {
    throw Error('CONNECTION_CATALOG_UNREADABLE');
  }
  return connectionCatalog(contents);
}

const ratingFor = (row, now) => row?.Count >= 3 && Date.parse(row.AsOf) <= now &&
  now - Date.parse(row.AsOf) < 90 * 86400000 ? row.Score : null;

export function connectionTeamProfile({ Profile: profile, Compatibility }, now) {
  const disabled = profileDisabled({ Provider: profile.CLIKind, Runtime: profile.CLIKind, ModelID: profile.ModelID,
    ProfileID: profile.ProfileID });
  const open = connectionInWindow(profile, now);
  return {
    ProfileID: profile.ProfileID,
    Provider: profile.DisplayName,
    ModelID: profile.ModelID,
    Runtime: profile.CLIKind,
    ConfiguredAvailability: 'EXTERNAL',
    Availability: disabled ? 'DISABLED' : 'BLOCKED',
    Eligible: false,
    Enabled: !disabled,
    RoleEligibility: [],
    ConnectionCatalogOnly: true,
    Blockers: [disabled ? 'PROFILE_DISABLED' : Compatibility !== 'VERIFIED' ? 'CONNECTION_COMPATIBILITY_' + Compatibility :
      open ? 'CONNECTION_EXTERNAL_AUTHORITY_REQUIRED' : 'CONNECTION_SCHEDULE_CLOSED'],
    Rating: 'UNRATED',
    Connection: {
      Revision: profile.Revision,
      CLIKind: profile.CLIKind,
      CLIVersion: profile.CLIVersion,
      AdapterRevision: profile.AdapterRevision,
      Mode: profile.Mode,
      Protocol: profile.Protocol,
      Compatibility,
      AuthKind: profile.AuthKind,
      EndpointRef: profile.EndpointRef ?? null,
      CredentialRef: profile.CredentialRef ?? null,
      GrantPolicyRef: profile.GrantPolicyRef,
      Roles: profile.Roles,
      TaskGroups: profile.TaskGroups,
      RiskClass: profile.RiskClass,
      Capabilities: profile.Capabilities,
      SupervisorRating: ratingFor(profile.Ratings?.SUPERVISOR, now),
      WorkerRating: ratingFor(profile.Ratings?.WORKER, now),
      Ratings: profile.Ratings ?? null,
      Budget: profile.Budget ?? null,
      Performance: profile.Performance ?? null,
      Schedule: profile.Schedule,
      InSchedule: open
    }
  };
}
