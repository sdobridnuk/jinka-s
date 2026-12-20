// SPDX-License-Identifier: MIT
import { readConnectionProfiles, pinConnection, missionConnectionPins } from './cli-connection-profiles.js';
import { readFile } from 'node:fs/promises';
export async function inspectConnections([action, registryPath, ...options]) {
  if (!registryPath || !['list','show','validate','preflight'].includes(action)) {
    throw Error('Usage: jinka profiles list|validate FILE; show FILE ID; preflight FILE ROLE HOST_POLICY CLI_VERSION');
  }
  const registry = await readConnectionProfiles(registryPath);
  if (action === 'validate') return { Status:'VALID', Count:registry.profiles.length };
  if (action === 'list') return { profiles:registry.profiles.map(p => p.ProfileID), roles:registry.roles };
  if (action === 'show') {
    const profile = registry.profiles.find(p => p.ProfileID === options[0]);
    if (!profile) throw Error('PROFILE_UNKNOWN');
    return profile;
  }
  const [role, policyPath, version] = options;
  const policy = JSON.parse(await readFile(policyPath,'utf8'));
  if (role === 'mission') {
    const pins = missionConnectionPins({Registry:registry,HostPolicy:policy},version);
    return {ProfileIDs:pins.map(pin=>pin.ProfileID),TEST:'INDEPENDENT_LOCAL',Inference:'NOT_STARTED'};
  }
  const pin = pinConnection(registry, role, policy, version);
  return { ProfileID:pin.ProfileID, Revision:pin.Revision, Digest:pin.Digest, Schema:'VALID',
    Route:'POLICY_MATCH', CLIVersionSource:'CALLER_SUPPLIED', Credential:'NOT_PROBED', Inference:'NOT_STARTED' };
}
