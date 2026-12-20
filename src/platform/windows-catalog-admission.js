// SPDX-License-Identifier: MIT
import { digestOf } from '../agent-commitment.js';
import { readAiTeamConnectionCatalog } from '../ai-team-connection-catalog.js';
import { checkConnectionAdmission } from '../ai-team-connection-contract.js';
import { profileFromGrant } from '../v3-execution-route.js';

const roles = { SUPERVISOR: 'SUPERVISOR', WORKER: 'WORKER', REVIEWER: 'REVIEW' };
const activeStates = new Set(['RESERVED', 'DISPATCHING', 'SENT', 'UNKNOWN']);
const signedFields = new Set(['ProfileSHA256', 'GrantPolicyRef', 'TaskGroup', 'RequiredCapabilities']);
export const windowsCatalogAdapterRevision = 1;

export function resolveWindowsProfileCredential(env, connection, ref, catalog) {
  if (catalog) return Object.hasOwn(env, ref) ? env[ref] : undefined;
  return env[ref] ?? env['JINKA_CONNECTION_' + connection.toUpperCase()];
}

function requireScope(condition) {
  if (!condition) throw Error('WINDOWS_CATALOG_ROUTE_MISMATCH');
}

function connectionFor(entries, grant, cliVersion) {
  const pin = grant.ConnectionProfile;
  const link = grant.ConnectionCatalog;
  const entry = entries.find(({ Profile }) => Profile.ProfileID === grant.ProfileID);
  const role = Object.hasOwn(roles, grant.Role) && roles[grant.Role];
  requireScope(entry && role && pin && link && !Array.isArray(link) &&
    Object.keys(link).every(key => signedFields.has(key)) && Array.isArray(link.RequiredCapabilities));
  const profile = entry.Profile;
  const native = pin.Protocol === 'native';
  requireScope(native || pin.Protocol === 'responses');
  requireScope(profile.CLIKind === 'CODEX_CLI' && pin.Runtime === 'CodexCLI' &&
    profile.CLIVersion === pin.CLIVersion && cliVersion === pin.CLIVersion &&
    profile.AdapterRevision === windowsCatalogAdapterRevision && profile.Revision === pin.Revision &&
    profile.ModelID === grant.ModelID && profile.ModelID === pin.ModelID &&
    profile.Protocol === 'OPENAI_RESPONSES' && profile.Mode === (native ? 'DIRECT' : 'PROXY'));
  requireScope(native ? profile.AuthKind === 'OFFICIAL_LOGIN' && profile.EndpointRef == null &&
    profile.CredentialRef == null && pin.CredentialRef == null && pin.BaseURL == null :
    profile.AuthKind === 'PROXY_API_KEY' && profile.EndpointRef === 'endpoint:' + pin.Connection &&
    typeof pin.CredentialRef === 'string' && profile.CredentialRef === 'env:' + pin.CredentialRef &&
    typeof pin.BaseURL === 'string');
  return { profile, receipt: entry.Receipt, role, link };
}

function priorAdmission(readLedger, goal, grant) {
  let activeCount = 0, priorState = 'NEW';
  for (const row of readLedger().values()) {
    if (!activeStates.has(row.State) || (goal.Lease && row.ExecutionID === goal.Lease.ExecutionID)) continue;
    if (row.GoalID === goal.GoalID || row.MissionID === grant.MissionID) priorState = 'UNKNOWN';
    if (row.ProfileID === grant.ProfileID) activeCount += 1;
  }
  return { activeCount, priorState };
}

export function windowsCatalogAdmission({ file, readLedger, readCatalog = readAiTeamConnectionCatalog, now = Date.now }) {
  if (!file) return null;
  let active;
  const keyFor = (goal, grant) => [
    goal.GoalID, goal.Lease?.ExecutionID, goal.Lease?.AdmissionSHA256, digestOf(grant)
  ].join(':');

  const verify = async (goal, grant, cliVersion) => {
    const key = keyFor(goal, grant);
    if (active?.key === key && active.cliVersion === cliVersion) return active.admission;
    requireScope(!active);
    requireScope(profileFromGrant(grant)?.ModelID && grant.ControllerAuthenticated === true && grant.OwnerApproved === true &&
      goal.GoalID === grant.GoalID && goal.ProjectID === grant.ProjectID && goal.Stage === grant.Stage &&
      Number.isSafeInteger(grant.ExpiresAt) &&
      (!goal.Lease || goal.Lease.AdmissionSHA256 === digestOf(grant)));
    const { profile, receipt, role, link } = connectionFor(await readCatalog(file), grant, cliVersion);
    const normalized = { ProfileSHA256: link.ProfileSHA256, GrantPolicyRef: link.GrantPolicyRef, TaskGroup: link.TaskGroup,
      Role: role, ExpiresAt: new Date(grant.ExpiresAt).toISOString() };
    const check = () => checkConnectionAdmission(profile, {
      receipt, grant: normalized, verifyGrant: candidate => candidate === normalized,
      role, taskGroup: link.TaskGroup, requiredCapabilities: link.RequiredCapabilities,
      durationMs: grant.Bounds?.TimeoutMs, now: now(), ...priorAdmission(readLedger, goal, grant)
    });
    const binding = check();
    return { binding, beforeTurn: check };
  };

  return {
    verify,
    async pin(goal, grant, cliVersion) {
      requireScope(goal.Lease?.ExecutionID && !active);
      const admission = await verify(goal, grant, cliVersion);
      requireScope(!active);
      const pinned = { key: keyFor(goal, grant), cliVersion, admission };
      active = pinned;
      return {
        beforeTurn: admission.beforeTurn,
        release: () => { if (active === pinned) active = undefined; }
      };
    }
  };
}
