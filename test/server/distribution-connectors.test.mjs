// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { releaseFixture } from './distribution-fixture.mjs';

const product = process.env.JINKA_TEST_PRODUCT_ROOT ?
  resolve(process.env.JINKA_TEST_PRODUCT_ROOT) : fileURLToPath(new URL('../..', import.meta.url));
const load = name => import(pathToFileURL(join(product, 'src', name)).href);
const [
  { connectorFile, connectorHost, connectorOptions, defineConnector },
  { localHostConnector, localStorageConnector, officialCodexConnector, trackerConnector },
  { productConnectors, qualifiedCodexLaunch },
  { engineeringGoals }, { engineeringGoalScheduler }, { nextGoalMissionTask },
  { missionBudgetLedger }, { goalReservationPending, goalReservationSettled },
  { deterministicGoalAdapter }, { executeGoalAdapter }, { providerNeutralCheckpoint }
] = await Promise.all([
  'connector-sdk.js', 'connectors.js', 'product-connectors.js',
  'engineering-goals.js', 'engineering-goal-scheduler.js', 'engineering-goal-plan.js',
  'mission-budget-ledger.js', 'goal-resource-accounting.js',
  'goal-adapters.js', 'engineering-goal-adapter.js', 'provider-neutral-goal-checkpoint.js'
].map(load));

const hash = value => createHash('sha256').update(value).digest('hex');
const now = Date.now();
const head = 'a'.repeat(40);
const runBounds = Object.freeze({ TimeoutMs: 2000, MaxConcurrent: 1, MaxSubagents: 0,
  DiskBytes: 1024 * 1024, DiskReserved: true, Network: 'PRIVATE', PaidAPIBudgetUSD: '0.00',
  PaidAPIFallback: false, CPUPercent: 25, MemoryBytes: 32 * 1024 * 1024, ContainmentQualified: true });
const model = Object.freeze({ Provider: 'local', Runtime: 'Local', ProfileID: 'fixture', ModelID: 'fixture' });
const tasks = [
  ['code', 'coding', [], 'test'],
  ['test', 'test', ['code'], 'test'],
  ['review', 'review', ['test'], 'review']
].map(([TaskID, Kind, Dependencies, criterion]) => ({
  TaskID, Title: TaskID, Description: 'Check the fixture', Kind, Dependencies, CriterionIDs: [criterion],
  Acceptance: { artifacts: ['result.json'], tests: Kind === 'test' ? [{ command: 'node', args: ['--test', 'check.test.cjs'] }] : [] }
}));

async function observeUpgrade(root, registry) {
  const { releaseManager } = await load('distribution/manager.js');
  const { missionController, missionControllerClient } = await load('mission-controller.js');
  const { product: first } = await releaseFixture(join(root, 'release-n'), '4.0.0', 'a'.repeat(40));
  const next = await releaseFixture(join(root, 'release-next'), '4.0.1', 'b'.repeat(40));
  const home = join(root, 'managed');
  const configPath = join(home, 'shared', 'config.json');
  const approvalPath = join(root, 'activation.json');
  const environment = {};
  const manager = releaseManager({ root: first, managedHome: home, environment, checkHealth: async ({ manifest }) => ({
    Result: 'PASS', Version: manifest.Version, SourceSHA: manifest.SourceSHA
  }) });
  assert.equal(await manager.launch('jinka', ['prepare-fixture']), 0);
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const controller = missionController(config, configPath, {
    goals: registry,
    scheduler: { status: () => ({ ActiveMissions: [] }) },
    pauseAll: async () => ({ Active: [], Queued: [] })
  });
  const client = missionControllerClient(config, configPath);
  const stop = async () => { client.close(); await controller.stop(); };
  let health;
  try {
    const { PID } = await controller.start();
    health = await client.request('health');
    assert.equal(health.PID, PID);
    assert.equal(health.InstanceIdentity, config.controller.instanceIdentity);
  } catch (error) {
    await stop();
    throw error;
  }
  let staged;
  return {
    async duringDispatch(goal, ledger, stateFiles) {
      const readGoal = () => client.request('goal_show', { goalID: goal.GoalID });
      const dispatched = await readGoal();
      const execution = dispatched.Lease.ExecutionID;
      assert.equal(dispatched.Stage, 'RUNNING');
      assert.ok(dispatched.Lease.DispatchAuthorizedAt);
      assert.equal(execution, goal.Lease.ExecutionID);
      assert.ok([...ledger.replay().values()].some(record => record.State === 'SENT' && record.ExecutionID === execution));
      const before = await Promise.all(stateFiles.map(file => readFile(file)));
      const candidate = await manager.update(join(root, 'release-next'), next.digest);
      assert.equal(candidate.Version, '4.0.1');
      staged = await manager.status();
      assert.equal(staged.Active.Version, '4.0.0');
      await assert.rejects(manager.activate(next.digest, staged.Revision, approvalPath), /trusted JINKA_RELEASE_APPROVAL_SHA256/u);
      const approval = JSON.stringify({ Schema: 1, Action: 'activate', InstallationID: staged.InstallationID,
        ManifestSHA256: next.digest, ExpectedRevision: staged.Revision, ExpiresAt: new Date(Date.now() + 60000).toISOString() });
      await writeFile(approvalPath, approval);
      environment.JINKA_RELEASE_APPROVAL_SHA256 = hash(approval);
      await assert.rejects(manager.activate(next.digest, staged.Revision, approvalPath), /registered Controller.*stopped/u);
      assert.equal((await manager.status()).Revision, staged.Revision);
      assert.equal((await readGoal()).Lease.ExecutionID, execution);
      assert.deepEqual(await client.request('health'), health);
      assert.deepEqual(await Promise.all(stateFiles.map(file => readFile(file))), before);
    },
    async afterCompletion(goal, stateFiles) {
      assert.ok(staged);
      const controllerGoal = await client.request('goal_show', { goalID: goal.GoalID });
      assert.equal(controllerGoal.CurrentStatus, 'COMPLETED');
      assert.equal(controllerGoal.LastCheckpoint.SHA256, goal.LastCheckpoint.SHA256);
      await stop();
      const paths = [...stateFiles, configPath];
      const before = await Promise.all(paths.map(file => readFile(file)));
      const receipt = await manager.activate(next.digest, staged.Revision, approvalPath);
      assert.equal(receipt.PreviousReleaseID, staged.Active.Version);
      assert.equal(receipt.DrainState, 'STOPPED');
      assert.equal((await manager.status()).Active.Version, '4.0.1');
      assert.deepEqual(await Promise.all(paths.map(file => readFile(file))), before);
      console.log(JSON.stringify({ Kind: 'SYNTHETIC_UPGRADE_WITNESS', Controller: 'IPC', CandidateHealth: 'FIXTURE',
        RunningActivation: 'DENIED', DrainState: receipt.DrainState, GoalStatus: controllerGoal.CurrentStatus,
        PreviousVersion: receipt.PreviousReleaseID, NewVersion: receipt.NewReleaseID,
        RegistryLedgerAndConfigUnchangedByActivation: true, Platform: process.platform }));
    },
    stop
  };
}

async function coreDigest() {
  const aggregate = createHash('sha256');
  const collect = async (directory, prefix = '') => {
    const files = await readdir(directory, { withFileTypes: true });
    files.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
    for (const entry of files) {
      const file = join(directory, entry.name);
      const path = prefix + entry.name;
      if (entry.isDirectory()) await collect(file, path + '/');
      else if (entry.isFile()) aggregate.update(path + '\0' + hash(await readFile(file)) + '\n');
    }
  };
  await collect(join(product, 'src'));
  return aggregate.digest('hex');
}

test('two explicitly approved connector profiles complete one synthetic Goal each on identical installed core bytes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'jinka-connector-'));
  let upgrade;
  t.after(async () => {
    try { await upgrade?.stop(); }
    finally { await rm(root, { force: true, recursive: true, maxRetries: 5 }); }
  });
  const core = await coreDigest();
  const receipts = new Map();
  const mock = defineConnector({ apiVersion: 1, kind: 'provider', id: 'fixture',
    validateOptions: options => connectorOptions(options, ['value']) && Number.isSafeInteger(options.value),
    run(operation, request, { options, signal }) {
      assert.equal(operation, 'launch');
      assert.deepEqual(request, {});
      signal.throwIfAborted();
      return options.value;
    } });
  const host = connectorHost({ connectors: [mock, localHostConnector(), localStorageConnector(root)] });
  const completed = [];
  for (const [id, value] of [['one', 23], ['two', 37]]) {
    const witness = id === 'one' && !process.env.JINKA_TEST_PRODUCT_ROOT;
    const fixturePath = witness ? 'managed/shared/state/one' : id;
    const directory = join(root, fixturePath);
    await mkdir(directory, { recursive: true });
    const checkScript = join(directory, 'check.test.cjs');
    const checkSource = [
      "const { test } = require('node:test');",
      "const assert = require('node:assert/strict');",
      "const fs = require('node:fs');",
      "test('expected output', () => assert.equal(JSON.parse(fs.readFileSync('result.json')), " + value + "));"
    ].join('\n');
    await writeFile(checkScript, checkSource);

    const profile = { id, revision: 1, enabled: true, bindings: {
      provider: { connector: 'fixture', options: { value } },
      storage: { connector: 'local-files', options: {} },
      host: { connector: 'local-os', options: {} }
    } };
    const permissions = ['provider:launch', 'storage:read', 'host:inspect'];
    const profileDigest = host.digest(profile);
    const session = host.authorize(profile, { profileDigest, permissions });
    assert.equal((await session.run('host', 'inspect', {})).platform, process.platform);
    assert.throws(() => host.authorize({ ...profile, revision: 2 }, { profileDigest, permissions }), /APPROVAL_REQUIRED/);
    assert.throws(() => host.digest({ ...profile, bindings: { provider: { connector: 'fixture', options: { value, unexpected: true } } } }), /OPTIONS_INVALID/);
    await assert.rejects(session.run('provider', 'publish', {}), /PERMISSION_DENIED/);
    await assert.rejects(connectorFile(root, '../elsewhere'), /PATH_OUTSIDE_ROOT/);
    const deadline = new Date(now + 120000).toISOString();
    const ledgerPath = join(directory, 'ledger.jsonl');
    const stateFiles = [join(directory, 'goals', id + '.json'), ledgerPath];
    const ledger = missionBudgetLedger(ledgerPath, { BudgetID: id, maxRequests: 0,
      maxInputTokens: 0, maxOutputTokens: 0, maxCostUsd: 0, maxOutputTokensPerRequest: 1,
      inputTokensPerByteCeiling: 1, maxWorkerRuns: 4 });
    const check = ({ proof, checkpoint }) => receipts.get(proof.ReceiptSHA256) === checkpoint.State.WorktreeStateSHA256;
    const registry = engineeringGoals(join(directory, 'goals'), {
      project(project) { assert.equal(project, 'example'); },
      now: () => now,
      verifyReservation: row => goalReservationPending(ledger, row),
      verifySettlement: row => goalReservationSettled(ledger, row),
      verifyTestEvidence: check,
      verifyReviewEvidence: check
    });
    const created = await registry.create({ GoalID: id, ProjectID: 'example', Owner: 'LOCAL_OWNER',
      Title: 'Verify the packaged Goal Engine', Objective: 'Verify the result in an isolated fixture', Priority: 'P1',
      Deadline: deadline, TimeZone: 'UTC', Dependencies: [], Constraints: [],
      AcceptanceCriteria: [{ Kind: 'TEST', ID: 'test', Description: 'Confirm the output value' },
        { Kind: 'REVIEW', ID: 'review', Description: 'Check the accepted test evidence' }] });
    await registry.ownerAction(id, 'READY', created.Revision);
    if (witness) upgrade = await observeUpgrade(root, registry);
    const activeUpgrade = id === 'one' ? upgrade : null;
    const missionID = 'fixture-' + id;
    const worktree = hash(id + '-worktree');
    let executionFailure;
    const scheduler = engineeringGoalScheduler(registry, {
      now: () => now,
      admit: async goal => {
        const task = nextGoalMissionTask(goal.MissionPlan, goal.MissionTaskReceipts);
        return { Allowed: true, Stage: goal.Stage, Revision: goal.Revision, ExpiresAt: now + 90000,
          AdmissionSHA256: hash(session.digest + ':' + goal.Stage + ':' + goal.Revision),
          AdapterID: 'local-deterministic', Mode: 'DETERMINISTIC',
          ...(task && { TaskID: task.TaskID, PlanSHA256: goal.MissionPlan.PlanSHA256 }) };
      },
      execute: async (goal, { signal, persistObservation }) => {
        const adapter = deterministicGoalAdapter({ verifySHA256: hash('synthetic adapter'), verifier: async () => {
          if (goal.Stage === 'RUNNING') {
            await activeUpgrade?.duringDispatch(goal, ledger, stateFiles);
            const answer = await session.run('provider', 'launch', {}, signal);
            await writeFile(join(directory, 'result.json'), JSON.stringify(answer), { flag: 'wx' });
          }
          return { Stage: goal.Stage };
        } });
        const taskID = goal.Lease.TaskID ?? 'plan';
        const result = await executeGoalAdapter({ adapter, mode: 'DETERMINISTIC', goal, ledger,
          missionID, taskID, role: 'WORKER', profile: model,
          bounds: activeUpgrade && goal.Stage === 'RUNNING' ? { ...runBounds, TimeoutMs: 20000 } : runBounds, signal,
          persistObservation, now: () => now,
          async verify({ evidence, reservation }) {
            assert.equal(evidence.Data.Stage, goal.Stage);
            const observed = { Outcome: 'SUCCESS', MissionID: missionID,
              ObservationSHA256: hash(session.digest + ':' + goal.Stage) };
            const proof = [];
            if (goal.Stage === 'PLANNING') observed.Plan = tasks;
            if (goal.Stage === 'VERIFYING') {
              const contents = await session.run('storage', 'read', { path: fixturePath + '/result.json' }, signal);
              assert.equal(JSON.parse(contents), value);
              const { NODE_TEST_CONTEXT: _testParent, ...env } = process.env;
              const result = execFileSync(process.execPath, ['--test', '--test-reporter=tap', checkScript], { cwd: directory, env });
              assert.match(result.toString('utf8'), /# pass 1\b/u);
              const ReceiptSHA256 = hash('test:' + session.digest + ':' + hash(result));
              receipts.set(ReceiptSHA256, worktree);
              proof.push({ CriterionID: 'test', Kind: 'TEST', ReceiptSHA256, CommitSHA: head });
            }
            if (goal.Stage === 'REVIEWING') {
              const independentTest = goal.Evidence.find(row => row.Kind === 'TEST');
              assert.ok(independentTest);
              assert.equal(receipts.get(independentTest.ReceiptSHA256), worktree);
              const ReceiptSHA256 = hash('review:' + independentTest.ReceiptSHA256 + ':' + session.digest);
              receipts.set(ReceiptSHA256, worktree);
              proof.push({ CriterionID: 'review', Kind: 'REVIEW', ReceiptSHA256, CommitSHA: head });
            }
            const ContextCheckpoint = providerNeutralCheckpoint({
              GoalID: goal.GoalID, MissionID: missionID, TaskID: taskID, ExecutionID: goal.Lease.ExecutionID,
              ContextSummary: 'Synthetic local fixture', GitHead: head, WorktreeStateSHA256: worktree,
              ArtifactSHA256: [hash('artifact:' + goal.Stage)], EvidenceSHA256: proof.map(row => row.ReceiptSHA256),
              BudgetReservationID: reservation.RequestID, Decision: 'Verified in local fixture',
              NextAction: 'Follow the Goal stage'
            });
            return { Status: 'PASS', Observation: { ...observed, Proof: proof, ContextCheckpoint,
              CheckpointSHA256: ContextCheckpoint.SHA256 } };
          } }).catch(error => { executionFailure = error; throw error; });
        return result.Observation;
      }
    });
    try {
      for (let step = 0; step < 4; step += 1) await scheduler.tick();
      if (executionFailure) throw executionFailure;
      const final = await registry.show(id);
      assert.equal(final.CurrentStatus, 'COMPLETED', final.BlockedReason);
      assert.deepEqual(final.Evidence.map(row => row.Kind), ['TEST', 'REVIEW']);
      assert.ok(final.LastCheckpoint.SHA256);
      assert.equal((await ledger.status()).Requests, 0);
      assert.deepEqual([...ledger.replay().values()].map(row => row.State), ['SETTLED', 'SETTLED', 'SETTLED', 'SETTLED']);
      await activeUpgrade?.afterCompletion(final, stateFiles);
      completed.push({ ProfileID: id, ProfileSHA256: session.digest, GoalID: final.GoalID,
        Status: final.CurrentStatus, CheckpointSHA256: final.LastCheckpoint.SHA256 });
    } finally { await scheduler.shutdown(); }
    assert.equal(await coreDigest(), core);
  }
  assert.notEqual(completed[0].ProfileSHA256, completed[1].ProfileSHA256);
  console.log(JSON.stringify({ Kind: 'SYNTHETIC_QUALIFICATION', CoreSHA256: core, Completed: completed }));
});

test('official CLI and tracker bindings hold when a requested route or repository differs', async () => {
  const revision = 'a'.repeat(40);
  const github = trackerConnector('github', { transport: async (url, options) => {
    assert.equal(url.href, 'https://api.github.com/repos/example/project/commits/' + revision);
    assert.equal(options.redirect, 'error');
    return { ok: true, json: async () => ({ sha: revision }) };
  } });
  const host = connectorHost({ connectors: [officialCodexConnector(), github] });
  const profile = { id: 'work', revision: 1, enabled: true, bindings: {
    provider: { connector: 'codex-cli', options: { executable: 'codex', model: 'example-model', effort: 'medium' } },
    tracker: { connector: 'github', options: { repository: 'example/project' } }
  } };
  const authorized = host.authorize(profile, { profileDigest: host.digest(profile),
    permissions: ['provider:launch', 'tracker:readCheckpoint'] });
  assert.equal((await qualifiedCodexLaunch(authorized, { ModelID: 'example-model', ReasoningEffort: 'medium' })).executable, 'codex');
  await assert.rejects(qualifiedCodexLaunch(authorized, { ModelID: 'other-model', ReasoningEffort: 'medium' }), /ROUTE_PROFILE_MISMATCH/);
  assert.deepEqual(await authorized.run('tracker', 'readCheckpoint', { revision }), { repository: 'example/project', revision });
  await assert.rejects(authorized.run('tracker', 'readCheckpoint', { revision, repository: 'foreign/project' }), /REQUEST_INVALID/);
  assert.throws(() => defineConnector({ apiVersion: 2, kind: 'provider', id: 'bad',
    validateOptions: () => true, run() {} }), /API_UNSUPPORTED/);
});

test('operator installs an exact user connector without changing the product tree or exposing another credential', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jinka-connector-extension-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const before = await coreDigest();
  const moduleFile = join(directory, 'adapter.mjs');
  const manifestFile = join(directory, 'manifest.json');
  const profileFile = join(directory, 'profile.json');
  const approvalFile = join(directory, 'approval.json');
  const descriptor = { apiVersion: 1, kind: 'tracker', id: 'local-example',
    validateOptions: () => true, run() {} };
  const profile = { id: 'example', revision: 1, enabled: true, bindings: {
    tracker: { connector: descriptor.id, options: { credentialRef: 'FIXTURE_ALLOWED' } }
  } };
  const body = `export default {apiVersion:1,kind:'tracker',id:'local-example',
    validateOptions: options => options.credentialRef === 'FIXTURE_ALLOWED',
    run: async (_operation,_request,{resolveCredential}) => [
      await resolveCredential('FIXTURE_ALLOWED'),await resolveCredential('FIXTURE_DENIED') === undefined
    ]};`;
  const manifest = JSON.stringify({ schema: 1, modules: [{ path: 'adapter.mjs', sha256: hash(body) }] });
  await Promise.all([
    writeFile(moduleFile, body), writeFile(manifestFile, manifest), writeFile(profileFile, JSON.stringify(profile)),
    writeFile(approvalFile, JSON.stringify({ profileDigest: connectorHost({ connectors: [descriptor] }).digest(profile),
      permissions: ['tracker:readCheckpoint'] }))
  ]);
  const env = {
    JINKA_CONNECTOR_PROFILE: profileFile, JINKA_CONNECTOR_APPROVAL: approvalFile,
    JINKA_CONNECTOR_EXTENSION_ROOT: directory, JINKA_CONNECTOR_EXTENSION_MANIFEST: 'manifest.json',
    JINKA_CONNECTOR_EXTENSION_MANIFEST_SHA256: hash(manifest), FIXTURE_ALLOWED: 'sample', FIXTURE_DENIED: 'other'
  };
  const load = changes => productConnectors(join(directory, 'config.json'), { runtime: { projectData: 'project-data' } },
    { ...env, ...changes });
  await assert.rejects(load({ JINKA_CONNECTOR_EXTENSION_MANIFEST_SHA256: 'a'.repeat(64) }), /MANIFEST_MISMATCH/u);
  const session = await load();
  assert.deepEqual(await session.run('tracker', 'readCheckpoint', {}), ['sample', true]);
  await writeFile(moduleFile, body + '\n');
  await assert.rejects(load(), /EXTENSION_BYTES_MISMATCH/u);
  assert.equal(await coreDigest(), before);
});
