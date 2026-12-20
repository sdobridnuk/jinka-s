// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Ajv from 'ajv';
import { aiTeamSnapshot } from '../../src/ai-team.js';
import { connectionCatalog, readAiTeamConnectionCatalog } from '../../src/ai-team-connection-catalog.js';
import { checkConnectionAdmission, connectionCompatibility, connectionIdentity, connectionInWindow,
  connectionLaunchContract, validateTeamConnection } from '../../src/ai-team-connection-contract.js';

const now = Date.parse('2026-03-08T07:15:00Z');
const CLI = {
  CODEX_CLI: ['0.178.0', 'OPENAI_RESPONSES', 'OPENAI_RESPONSES'],
  CLAUDE_CODE: ['2.1.0', 'ANTHROPIC_MESSAGES', 'ANTHROPIC_MESSAGES'],
  DEEPSEEK_HARNESS: ['0.1.0', 'DEEPSEEK_CHAT', 'OPENAI_CHAT_COMPLETIONS'],
  OPENCODE: ['2.0.0', 'OPENAI_RESPONSES', 'OPENAI_CHAT_COMPLETIONS']
};
const fixture = (kind = 'CODEX_CLI', mode = 'DIRECT') => {
  const [CLIVersion, direct, proxy] = CLI[kind];
  const id = `${kind.toLowerCase()}-${mode.toLowerCase()}`;
  return {
    ProfileID: id, Revision: 3, DisplayName: `Synthetic ${kind} ${mode}`, CLIKind: kind, CLIVersion,
    AdapterRevision: 7, Mode: mode, Protocol: mode === 'PROXY' ? proxy : direct,
    AuthKind: mode === 'PROXY' ? 'PROXY_API_KEY' : 'OFFICIAL_LOGIN',
    ...(mode === 'PROXY' ? { EndpointRef: 'endpoint:' + id, CredentialRef: 'secret:' + id } : {}),
    GrantPolicyRef: 'policy:external-fixture', ModelID: 'fixture-model', ModelRevision: 'fixture-r8',
    Roles: ['WORKER', 'SUPERVISOR'], TaskGroups: ['code', 'tests'], Capabilities: ['edit', 'read'], RiskClass: 'LOW',
    Schedule: { TimeZone: 'America/New_York', Windows: [{ Days: ['Sun'], Start: '03:00', End: '04:00' }],
      EffectiveFrom: '2026-01-01T00:00:00Z', EffectiveUntil: '2026-12-01T00:00:00Z', MaxDurationMs: 120000,
      TimeoutMs: 60000, MaxConcurrency: 1, RetryPolicy: 'EXPLICIT_AFTER_RECONCILIATION' }
  };
};
const receipt = profile => ({ ProfileSHA256: connectionIdentity(profile), CLIVersion: profile.CLIVersion,
  AdapterRevision: profile.AdapterRevision, Protocol: profile.Protocol, Status: 'VERIFIED', EvidenceSHA256: 'a'.repeat(64) });
const catalog = (...profiles) => ({
  Schema: 1, Profiles: profiles.map(Profile => ({ Profile, Compatibility: receipt(Profile) }))
});
const authority = profile => ({
  receipt: receipt(profile),
  grant: { ProfileSHA256: connectionIdentity(profile), Role: 'WORKER', TaskGroup: 'code',
    GrantPolicyRef: profile.GrantPolicyRef, ExpiresAt: new Date(now + 60000).toISOString() },
  verifyGrant: () => true, role: 'WORKER', taskGroup: 'code', requiredCapabilities: ['edit'],
  durationMs: 30000, activeCount: 0, priorState: 'NEW', now
});

test('public schema accepts the published example and the eight fixture configurations', async () => {
  const load = async name => JSON.parse(await readFile(new URL('../../config/' + name, import.meta.url), 'utf8'));
  const validate = new Ajv().compile(await load('ai-team-connections.schema.json'));
  const profiles = Object.keys(CLI).flatMap(kind => ['DIRECT', 'PROXY'].map(mode => fixture(kind, mode)));
  assert.ok(validate(catalog(...profiles)), JSON.stringify(validate.errors));
  const example = await load('ai-team-connections.example.json');
  assert.ok(validate(example), JSON.stringify(validate.errors));
  assert.equal(connectionCatalog(example).length, 2);
  assert.equal(validate({ Schema: 1, Profiles: [{ Profile: { ...fixture(), CredentialRef: 'literal-key' } }] }), false);
});

for (const kind of Object.keys(CLI)) {
  for (const mode of ['DIRECT', 'PROXY']) {
    test(`${kind} ${mode}: pinned configuration and mutually exclusive credentials (mock)`, () => {
      const profile = fixture(kind, mode), capability = receipt(profile);
      assert.equal(connectionCompatibility(profile, capability), 'VERIFIED');
      const launch = connectionLaunchContract(profile, capability);
      assert.equal(launch.ProfileSHA256, capability.ProfileSHA256);
      assert.equal(launch.Protocol, profile.Protocol);
      assert.equal(launch.CLIVersion, profile.CLIVersion);
      assert.equal(launch.EndpointRef, profile.EndpointRef ?? null);
      assert.equal(launch.CredentialRef, profile.CredentialRef ?? null);
      assert.equal(launch.Mode, mode);
      assert.equal(connectionCompatibility({ ...profile, CLIVersion: '9.9.9' }, capability), 'UNKNOWN');
      assert.equal(connectionCompatibility({ ...profile, Protocol: 'INCOMPATIBLE' }, capability), 'UNSUPPORTED');
      assert.throws(() => connectionLaunchContract(profile, { ...capability, Status: 'UNSUPPORTED' }), /UNVERIFIED/u);
      assert.throws(() => validateTeamConnection({ ...profile,
        AuthKind: mode === 'DIRECT' ? 'PROXY_API_KEY' : 'PROVIDER_API_KEY' }), /AUTH_INVALID/u);
      assert.throws(() => validateTeamConnection({ ...profile, CredentialRef: 'sk-do-not-store-a-key' }),
        /AUTH_INVALID/u);
      if (kind === 'CLAUDE_CODE') {
        assert.throws(() => checkConnectionAdmission(profile, authority(profile)), /ANTHROPIC_EXECUTION_DISABLED/u);
      }
    });
  }
}

test('role, task, capability, duration, grant, schedule and unresolved attempt denials remain explicit', () => {
  const profile = fixture();
  const authorized = authority(profile);
  assert.equal(connectionInWindow(profile, now), true);
  assert.equal(connectionInWindow(profile, Date.parse('2026-03-08T06:59:00Z')), false);
  assert.equal(connectionInWindow(profile, Date.parse('2026-03-08T08:00:00Z')), false);
  const overnight = { ...profile, Schedule: { ...profile.Schedule,
    Windows: [{ Days: ['Sat'], Start: '22:00', End: '04:00' }] } };
  assert.equal(connectionInWindow(overnight, now), true);
  assert.equal(checkConnectionAdmission(profile, authorized).Mode, 'DIRECT');
  for (const change of [{ role: 'REVIEW' }, { taskGroup: 'deploy' }, { requiredCapabilities: ['network'] },
    { verifyGrant: undefined }, { verifyGrant: () => false }, { grant: { ...authorized.grant, ProfileSHA256: 'b'.repeat(64) } }]) {
    assert.throws(() => checkConnectionAdmission(profile, { ...authorized, ...change }), /GRANT_INVALID/u);
  }
  for (const change of [{ now: Date.parse('2026-03-08T06:59:00Z') }, { activeCount: 1 }, { durationMs: 90000 }]) {
    assert.throws(() => checkConnectionAdmission(profile, { ...authorized, ...change }), /HOLD/u);
  }
  for (const priorState of [undefined, 'UNKNOWN', 'SENT', 'DISPATCHING', 'RESERVED']) {
    assert.throws(() => checkConnectionAdmission(profile, { ...authorized, priorState }), /ATTEMPT_UNRESOLVED/u);
  }
  const proxy = fixture('CODEX_CLI', 'PROXY');
  assert.throws(() => checkConnectionAdmission(proxy, { ...authorized, receipt: receipt(proxy) }), /GRANT_INVALID/u);
});

test('existing AI Teams presents independent ratings, estimates, schedule and performance without enabling catalog rows', () => {
  const direct = fixture(), proxy = fixture('CODEX_CLI', 'PROXY');
  const rating = (profile, Score, Count) => ({
    Score, Count, Mode: profile.Mode, Revision: profile.Revision, ModelRevision: profile.ModelRevision,
    TaskGroup: 'code', CohortID: profile.Mode.toLowerCase() + '-cohort', EvidenceRef: 'rating:fixture', AsOf: '2026-03-01T00:00:00Z'
  });
  direct.Ratings = { SUPERVISOR: rating(direct, 96, 7), WORKER: rating(direct, 65, 1) };
  proxy.Ratings = { WORKER: rating(proxy, 72, 4) };
  proxy.Budget = { Currency: 'USD', Unit: 'fixture-unit', Low: 1, High: 2, SourceRef: 'estimate:fixture',
    ExternalBudgetRef: 'external:fixture', AsOf: '2026-03-01T00:00:00Z' };
  proxy.Performance = { MedianLatencyMs: 450, P95LatencyMs: 980, Throughput: 22, ThroughputUnit: 'tokens-per-second',
    TimeoutRate: 0.1, RateLimitRate: 0.2, Reliability: 0.8, Count: 10, EvidenceRef: 'performance:fixture',
    AsOf: '2026-03-01T00:00:00Z' };
  assert.throws(() => validateTeamConnection({ ...proxy, Ratings: direct.Ratings }), /RATING_SCOPE_INVALID/u);
  const config = { profiles: [], workers: { poolConfigured: true, profileIDs: [] },
    supervisor: { enabled: false, profileID: 'none' }, council: { enabled: false, participants: [] } };
  const snapshot = aiTeamSnapshot(config, { now, connections: connectionCatalog(catalog(direct, proxy)) });
  const [first, second] = snapshot.profiles;
  assert.deepEqual([first.Connection.SupervisorRating, first.Connection.WorkerRating], [96, null]);
  assert.deepEqual([second.Connection.SupervisorRating, second.Connection.WorkerRating], [null, 72]);
  assert.equal(second.Connection.Budget.SourceRef, 'estimate:fixture');
  assert.equal(second.Connection.Performance.P95LatencyMs, 980);
  assert.equal(second.Connection.Schedule.TimeZone, 'America/New_York');
  assert.equal(second.Connection.InSchedule, true);
  assert.equal(second.Eligible, false);
  assert.equal(second.ConnectionCatalogOnly, true);
  assert.deepEqual(snapshot.workers, []);
  assert.deepEqual(snapshot.supervisors, []);
  assert.deepEqual(snapshot.councilCandidates, []);
});

test('local catalog rejects credential routing reuse, unsafe identifiers and invalid data without diagnostic disclosure', async t => {
  const direct = { ...fixture(), AuthKind: 'PROVIDER_API_KEY', CredentialRef: 'secret:shared-fixture' };
  const proxy = { ...fixture('CODEX_CLI', 'PROXY'), CredentialRef: direct.CredentialRef };
  assert.throws(() => connectionCatalog(catalog(direct, proxy)), /CREDENTIAL_ROUTE_REUSE/u);
  assert.throws(() => connectionCatalog(catalog(direct, direct)), /DUPLICATE_ID/u);
  assert.throws(() => validateTeamConnection({ ...proxy, EndpointRef: 'https://fixture.invalid/' }), /AUTH_INVALID/u);
  const directory = await mkdtemp(join(tmpdir(), 'jinka-ai-team-catalog-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'connections.json');
  await writeFile(file, JSON.stringify(catalog(proxy)), { mode: 0o600 });
  const [entry] = await readAiTeamConnectionCatalog(file);
  assert.equal(entry.Profile.ProfileID, proxy.ProfileID);
  assert.equal(entry.Compatibility, 'VERIFIED');
  await writeFile(file, '{broken fixture');
  await assert.rejects(readAiTeamConnectionCatalog(file), { message: 'CONNECTION_CATALOG_UNREADABLE' });
  await assert.rejects(readAiTeamConnectionCatalog('relative.json'), /ABSOLUTE_PATH_REQUIRED/u);
});
