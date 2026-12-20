// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { digestOf } from '../../src/agent-commitment.js';
import { connectionCatalog } from '../../src/ai-team-connection-catalog.js';
import { connectionIdentity } from '../../src/ai-team-connection-contract.js';
import { missionConnectionPins, qualifiedWindowsCLI } from '../../src/cli-connection-profiles.js';
import { resolveWindowsProfileCredential, windowsCatalogAdapterRevision, windowsCatalogAdmission }
  from '../../src/platform/windows-catalog-admission.js';
import { pickExecutionGrant, signProfileRoute, verifyExecutionRoute } from '../../src/v3-execution-route.js';

const start = Date.parse('2026-03-08T07:59:30Z');
const config = 'a'.repeat(64), source = 'b'.repeat(40);
const { privateKey, publicKey } = generateKeyPairSync('ed25519');

function fixture(mode = 'DIRECT') {
  const native = mode === 'DIRECT';
  const profile = {
    ProfileID:'fixture-supervisor', Revision:2, DisplayName:'Synthetic fixture', CLIKind:'CODEX_CLI',
    CLIVersion:qualifiedWindowsCLI, AdapterRevision:windowsCatalogAdapterRevision,
    Mode:mode, Protocol:'OPENAI_RESPONSES', AuthKind:native ? 'OFFICIAL_LOGIN' : 'PROXY_API_KEY',
    ...(native ? {} : { CredentialRef:'env:QUALIFICATION_PROXY', EndpointRef:'endpoint:synthetic-proxy' }),
    GrantPolicyRef:'policy:fixture', ModelID:'sample-model', ModelRevision:'fixture-v1',
    Roles:['SUPERVISOR'], TaskGroups:['planning'], RiskClass:'LOW', Capabilities:['read'],
    Schedule:{ TimeZone:'America/New_York', Windows:[{Days:['Sun'], Start:'03:00', End:'04:00'}],
      EffectiveFrom:'2026-01-01T00:00:00Z', EffectiveUntil:'2026-12-01T00:00:00Z',
      MaxDurationMs:60000, TimeoutMs:30000, MaxConcurrency:1 }
  };
  const connection = native ? 'synthetic-direct' : 'synthetic-proxy';
  const Registry = { Version:1, roles:{Supervisor:profile.ProfileID,Worker:'fixture-worker',REVIEW:'fixture-reviewer'},
    profiles:[profile.ProfileID,'fixture-worker','fixture-reviewer'].map(ProfileID =>
      ({ProfileID,Revision:2,Runtime:'CodexCLI',ModelID:'sample-model',Effort:'medium',Connection:connection,Enabled:true})) };
  const HostPolicy = { connections: {[connection]:{ roles:['Supervisor','Worker','REVIEW'], models:['sample-model'],
    efforts:['medium'], cliVersions:[qualifiedWindowsCLI], protocol:native ? 'native' : 'responses',
    ...(native ? {} : { baseURL:'https://synthetic.invalid/v1', credentialRef:'QUALIFICATION_PROXY' }) }}};
  const goal = { GoalID:'fixture-goal', ProjectID:'fixture-project', Stage:'PLANNING', RegistrationSHA256:'e'.repeat(64),
    Revision:2, CurrentStatus:'READY', Deadline:new Date(start+130000).toISOString() };
  const policy = {Registry,HostPolicy};
  const pin = missionConnectionPins(policy)[0];
  const entry = {
    Kind:'V3_CODEX_EXECUTION', Role:'SUPERVISOR', GoalID:goal.GoalID, ProjectID:goal.ProjectID,
    Stage:goal.Stage, RegistrationSHA256:goal.RegistrationSHA256, Revision:goal.Revision, MissionID:'fixture-mission',
    ProfileID:profile.ProfileID, ModelID:profile.ModelID, ReasoningEffort:'medium', ConnectionProfile:pin,
    ControllerAuthenticated:true, OwnerApproved:true, AdapterID:'codex-subscription', Isolated:true,
    ExecutorSlotSHA256:'1'.repeat(64), ExpiresAt:start+100000, CycleExpiresAt:start+120000, PolicyDigest:digestOf(policy),
    Bounds:{ Network:'HOST_OS', TimeoutMs:15000 },
    ConnectionCatalog:{ ProfileSHA256:connectionIdentity(profile), GrantPolicyRef:profile.GrantPolicyRef,
      TaskGroup:'planning', RequiredCapabilities:['read'] }
  };
  const makeGrant = changes => {
    const policyDocument = signProfileRoute({Kind:'V3_CODEX_EXECUTION',Version:2,ConnectionPolicy:policy,
      Grants:[{...entry,...changes}],OwnerApproved:true,AdminUID:0,IssuanceSHA256:'f'.repeat(64),
      OwnerEvidenceSHA256:'9'.repeat(64),QualificationSHA256:'7'.repeat(64),
      ConfigSHA256:config,CandidateSHA:source,IssuedAt:start-1000,ExpiresAt:new Date(start+121000).toISOString()}, privateKey);
    verifyExecutionRoute(policyDocument, config, source, start, publicKey.export({type:'spki',format:'pem'}));
    return pickExecutionGrant(policyDocument, goal, {supervisor:'EXTERNAL',workers:'EXTERNAL'}, start);
  };
  const receipt = value => ({ProfileSHA256:connectionIdentity(value),CLIVersion:value.CLIVersion,
    AdapterRevision:value.AdapterRevision,Protocol:value.Protocol,Status:'VERIFIED',EvidenceSHA256:'6'.repeat(64)});
  const entries = value => connectionCatalog({Schema:1,Profiles:[{Profile:value,Compatibility:receipt(value)}]});
  const grant = makeGrant({});
  const leased = {...goal, Lease:{ExecutionID:'new-execution',AdmissionSHA256:digestOf(grant)}};
  const rows = new Map();
  let catalog = entries(profile), at = start;
  const gate = windowsCatalogAdmission({file:'synthetic-catalog',readLedger:() => rows,
    readCatalog:() => catalog,now:() => at});
  return { gate, grant, leased, goal, profile, makeGrant, rows,
    time: value => { at = value; }, replace: value => { catalog = value ? entries(value) : []; } };
}

for (const mode of ['DIRECT','PROXY']) {
  test('signed Windows ' + mode + ' pins the selected catalog profile until contained release', async () => {
    const {gate,grant,leased,goal,replace,time,rows} = fixture(mode);
    const lease = await gate.verify(goal, grant, qualifiedWindowsCLI);
    assert.equal(lease.binding.Mode, mode);
    const permit = await gate.pin(leased, grant, qualifiedWindowsCLI);
    rows.set('current', { State:'SENT', GoalID:goal.GoalID, ProfileID:grant.ProfileID, ExecutionID:leased.Lease.ExecutionID });
    replace();
    assert.equal((await gate.verify(leased, grant, qualifiedWindowsCLI)).binding.ProfileSHA256,
      grant.ConnectionCatalog.ProfileSHA256);
    assert.equal(permit.beforeTurn().Mode, mode);
    time(start+31000);
    assert.throws(() => permit.beforeTurn(), /CONNECTION_SCHEDULE_OR_LIMIT_HOLD/u);
    permit.release();
    rows.clear();
    await assert.rejects(gate.verify(goal, grant, qualifiedWindowsCLI), /WINDOWS_CATALOG_ROUTE_MISMATCH/u);
  });
}

test('Windows catalog admission holds wrong route, stale version, unapproved task groups and unresolved Ledger state', async () => {
  const {gate,grant,goal,profile,makeGrant,replace,rows} = fixture('PROXY');
  await assert.rejects(gate.verify(goal, grant, '0.999.0'), /WINDOWS_CATALOG_ROUTE_MISMATCH/u);
  await assert.rejects(gate.verify(goal, makeGrant({ConnectionCatalog:{...grant.ConnectionCatalog,
    TaskGroup:'unapproved'}}), qualifiedWindowsCLI), /CONNECTION_GRANT_INVALID/u);
  await assert.rejects(gate.verify(goal, makeGrant({ConnectionCatalog:{...grant.ConnectionCatalog,
    RequiredCapabilities:['outbound']}}), qualifiedWindowsCLI), /CONNECTION_GRANT_INVALID/u);
  await assert.rejects(gate.verify(goal, makeGrant({ConnectionCatalog:null}), qualifiedWindowsCLI), /WINDOWS_CATALOG_ROUTE_MISMATCH/u);
  replace({...profile,CredentialRef:'env:OTHER_FIXTURE_REFERENCE'});
  await assert.rejects(gate.verify(goal, grant, qualifiedWindowsCLI), /WINDOWS_CATALOG_ROUTE_MISMATCH/u);
  replace(profile);
  rows.set('old', { State:'UNKNOWN', GoalID:goal.GoalID, ProfileID:'previous-profile', ExecutionID:'previous-execution' });
  await assert.rejects(gate.verify(goal, grant, qualifiedWindowsCLI), /CONNECTION_ATTEMPT_UNRESOLVED/u);
  rows.set('old', { State:'SENT', GoalID:'other-goal', ProfileID:grant.ProfileID, ExecutionID:'other-execution' });
  await assert.rejects(gate.verify(goal, grant, qualifiedWindowsCLI), /CONNECTION_SCHEDULE_OR_LIMIT_HOLD/u);
});

test('catalog-only credential resolution rejects legacy fallback without changing legacy launches', () => {
  const env = { JINKA_CONNECTION_FIXTURE:'alternate-fixture' };
  assert.equal(windowsCatalogAdmission({}), null);
  assert.equal(resolveWindowsProfileCredential(env, 'fixture', 'EXACT_REF', false), 'alternate-fixture');
  assert.equal(resolveWindowsProfileCredential(env, 'fixture', 'EXACT_REF', true), undefined);
  assert.equal(resolveWindowsProfileCredential({ ...env, EXACT_REF:'selected-fixture' }, 'fixture', 'EXACT_REF', true),
    'selected-fixture');
});
