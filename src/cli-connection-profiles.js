// SPDX-License-Identifier: MIT
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { assertModelExecution } from './model-execution-policy.js';

const id = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const model = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;
export const connectionRoles = Object.freeze(['Supervisor', 'Worker', 'TEST', 'REVIEW']);
const fields = ['ProfileID', 'Revision', 'Runtime', 'ModelID', 'Effort', 'Connection', 'Enabled'];
function check(condition, code) {
  if (!condition) throw new Error(code);
}
function shape(obj, allowed) {
  check(obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).every(k => allowed.includes(k)), 'PROFILE_SCHEMA_INVALID');
}
export async function readConnectionProfiles(file) {
  const registry = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  shape(registry, ['Version', 'profiles', 'roles']);
  check(registry.Version === 1 && Array.isArray(registry.profiles), 'PROFILE_SCHEMA_INVALID');
  const ids = new Set();
  for (const p of registry.profiles) {
    shape(p, fields);
    check(typeof p.ProfileID === 'string' && id.test(p.ProfileID) && !ids.has(p.ProfileID) &&
      Number.isSafeInteger(p.Revision) && p.Revision > 0 && typeof p.Enabled === 'boolean' &&
      typeof p.ModelID === 'string' && model.test(p.ModelID) &&
      typeof p.Connection === 'string' && id.test(p.Connection), 'PROFILE_SCHEMA_INVALID');
    check(p.Runtime === 'CodexCLI' && ['low','medium','high','xhigh'].includes(p.Effort), 'UNSUPPORTED');
    assertModelExecution(p.ModelID, p.ProfileID);
    ids.add(p.ProfileID);
  }
  shape(registry.roles, connectionRoles);
  for (const role of Object.keys(registry.roles)) check(ids.has(registry.roles[role]), 'PROFILE_UNKNOWN');
  return registry;
}
// The host supplies route policy independently of the editable registry.
// Only the host can bind an auth source, an endpoint, or an approved model.
export function pinConnection(registry, role, policy, cliVersion) {
  check(connectionRoles.includes(role), 'ROLE_UNSUPPORTED');
  const p = registry.profiles.find(row => row.ProfileID === registry.roles[role]);
  check(p?.Enabled, 'PROFILE_UNAVAILABLE');
  const route = Object.hasOwn(policy.connections, p.Connection) && policy.connections[p.Connection];
  check(route && route.roles.includes(role) && route.models.includes(p.ModelID) &&
    route.efforts.includes(p.Effort) && route.cliVersions.includes(cliVersion), 'PROFILE_NOT_APPROVED');
  const native = route.protocol === 'native';
  check(native || route.protocol === 'responses', 'UNSUPPORTED');
  if (native) check(!route.baseURL && !route.credentialRef, 'NATIVE_ROUTE_INVALID');
  else {
    const url = new URL(route.baseURL);
    check(!url.username && !url.password && !url.search && !url.hash &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')), 'ENDPOINT_INVALID');
    check(typeof route.credentialRef === 'string' && id.test(route.credentialRef), 'CREDENTIAL_BINDING_INVALID');
  }
  const descriptor = { ProfileID:p.ProfileID, Revision:p.Revision, Runtime:p.Runtime, ModelID:p.ModelID,
    Effort:p.Effort, Role:role, Connection:p.Connection, Protocol:route.protocol, CLIVersion:cliVersion,
    BaseURL:route.baseURL ?? null, CredentialRef:route.credentialRef ?? null };
  return Object.freeze({ ...descriptor, Digest:createHash('sha256').update(JSON.stringify(descriptor)).digest('hex') });
}
export const qualifiedWindowsCLI = '0.178.0';

export function missionConnectionPins({Registry, HostPolicy}, version = qualifiedWindowsCLI) {
  check(version === qualifiedWindowsCLI, 'CLI_VERSION_UNQUALIFIED');
  check(!Registry.roles.TEST, 'TEST_REQUIRES_INDEPENDENT_LOCAL');
  const pins = ['Supervisor', 'Worker', 'REVIEW'].map(role => pinConnection(Registry,role,HostPolicy,version));
  check(pins[1].ProfileID !== pins[2].ProfileID, 'REVIEWER_MUST_BE_INDEPENDENT');
  return pins;
}

export function editorConnectionProfiles(route, quota, projects) {
  if (route?.Version !== 2 || quota?.supervisor !== 'EXTERNAL' || quota?.workers !== 'EXTERNAL') return null;
  const Profiles = missionConnectionPins(route.ConnectionPolicy).filter(pin => pin.Role !== 'REVIEW')
    .map(({Role, ProfileID, Revision, Digest, Connection, ModelID, Effort}) =>
      ({Role, ProfileID, Revision, Digest, Connection, ModelID, Effort}));
  return { Profiles, ProjectIDs: projects.map(project => project.ProjectID), ExpiresAt: route.ExpiresAt };
}

export function editorProfilesMatch(goal, policy) {
  if (!goal.EditorSubmission) return true;
  return policy?.Version === 2 && missionConnectionPins(policy.ConnectionPolicy)
    .filter(pin => pin.Role !== 'REVIEW').every(pin => goal.EditorSubmission[pin.Role] === pin.Digest);
}

export function codexConnectionLaunch(pin, { home, authDirectory, resolveCredential, systemEnv = process.env }) {
  const env = { CODEX_HOME:home, HOME:home, USERPROFILE:home };
  for (const k of ['SystemRoot','WINDIR','TEMP','TMP','PATH','PATHEXT']) if (systemEnv[k]) env[k] = systemEnv[k];
  const args = ['-c', 'features.multi_agent=false', '-c', 'features.goals=false'];
  let provider = 'openai';
  if (pin.Protocol === 'native') {
    check(authDirectory, 'NATIVE_AUTH_UNAVAILABLE');
    env.CODEX_HOME = authDirectory;
    args.push('-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"');
  } else {
    provider = 'jinka_connection';
    const credential = resolveCredential(pin.Connection, pin.CredentialRef);
    check(typeof credential === 'string' && credential.length > 0, 'CREDENTIAL_UNAVAILABLE');
    env.JINKA_CONNECTION_TOKEN = credential;
    const settings = { name:'Jinka connection', base_url:pin.BaseURL, wire_api:'responses',
      env_key:'JINKA_CONNECTION_TOKEN', requires_openai_auth:false, request_max_retries:0, stream_max_retries:0 };
    args.push('-c', 'model_provider="jinka_connection"');
    for (const [key,value] of Object.entries(settings)) {
      args.push('-c', 'model_providers.jinka_connection.' + key + '=' + JSON.stringify(value));
    }
  }
  args.push('-c', 'model=' + JSON.stringify(pin.ModelID), '-c', 'model_reasoning_effort=' + JSON.stringify(pin.Effort));
  return { env, args, provider };
}
