// SPDX-License-Identifier: MIT
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { buildIdentity } from '../build-identity.js';
import { chmod, cp, mkdir, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { startWindowsJob } from '../windows-job.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { codexBrokerScope, verifyCodexBrokerRequest } from '../codex-broker-binding.js';
import { claimTurn, journalAppServerTerminal } from './codex-slot-stdio.js';
import { completedOutput } from './linux-slot-connector.js';
import { verifySlotEvidence } from '../mission-slot-evidence.js';
import { checkpointMissionWorkerEdits, collectMissionWorkerEdits, verifyManifestBlobs } from '../mission-worker-checkpoint.js';
import { writeSynced } from '../mission-durable-io.js';
import { verifyMissionWorkerSource } from '../mission-worker-source.js';
import { digestOf, sha256 } from '../agent-commitment.js';
import { connectWindowsProfileBroker } from './windows-profile-broker.js';
import { engineeringGoalScheduler } from '../engineering-goal-scheduler.js';
import { candidateGoalRouting } from '../goal-routing.js';
import { codexSubscriptionGoalAdapter } from '../goal-adapters.js';
import { modelDispatch } from '../goal-model-dispatch.js';
import { executionLedgerForRoute, pickExecutionGrant, verifyExecutionRoute } from '../v3-execution-route.js';
import { startWindowsProfileSlot } from './windows-profile-slot.js';
import { resolveWindowsProfileCredential, windowsCatalogAdmission } from './windows-catalog-admission.js';
import { readConnectionProfiles } from '../cli-connection-profiles.js';

import { windowsIndependentTest, windowsEvidence } from './windows-independent-test.js';
import { independentReceipt, assessedWorker } from '../independent-assessment.js';
import { assessmentTerminal } from '../v3-assessment.js';
import { goalReviewTestReceipts } from '../goal-review-evidence.js';

const exec = promisify(execFile);
const routeFile = () => process.env.JINKA_WINDOWS_ROUTE_POLICY;
const profileFile = () => process.env.JINKA_WINDOWS_PROFILE_REGISTRY;
const issuerFile = () => process.env.JINKA_WINDOWS_PROFILE_ISSUER;
const hostPolicyFile = () => process.env.JINKA_WINDOWS_HOST_POLICY;

async function gitHead(root) {
  try { return (await exec('git', ['-C', root, 'rev-parse', 'HEAD'], { windowsHide: true })).stdout.trim(); }
  catch { return null; }
}

async function loadRoute(config, file) {
  const routePath = routeFile();
  const profilesPath = profileFile();
  const hostPath = hostPolicyFile();
  const issuerPath = issuerFile();
  if (!routePath || !profilesPath || !hostPath || !issuerPath) return null;
  const [route, registry, hostPolicy, issuer] = await Promise.all([
    readFile(routePath, 'utf8').then(JSON.parse), readConnectionProfiles(profilesPath),
    readFile(hostPath, 'utf8').then(JSON.parse), readFile(issuerPath, 'utf8')
  ]);
  const source = buildIdentity.SourceCommitSha ?? await gitHead(fileURLToPath(new URL('../../', import.meta.url)));
  if (!source) throw Error('WINDOWS_ROUTE_SOURCE_UNAVAILABLE');
  const configBytes = await readFile(file);
  verifyExecutionRoute(route, sha256(configBytes), source, Date.now(), issuer);
  if (route.Version !== 2 || digestOf(route.ConnectionPolicy.Registry) !== digestOf(registry) ||
      digestOf(route.ConnectionPolicy.HostPolicy) !== digestOf(hostPolicy)) {
    throw Error('WINDOWS_PROFILE_REGISTRY_MISMATCH');
  }
  return { route, registry, hostPolicy };
}

async function verifyCodexVersion(executable, version, signal) {
  if (!isAbsolute(executable)) throw Error('WINDOWS_CATALOG_CLI_UNVERIFIED');
  const env = Object.fromEntries(['SystemRoot','WINDIR','TEMP','TMP','PATH','PATHEXT']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  const actual = await exec(executable, ['--version'], { env, signal, encoding:'utf8', windowsHide:true,
    maxBuffer:4096, timeout:3000 }).then(({stdout}) => stdout.trim()).catch(() => null);
  if (actual !== 'codex-cli ' + version) throw Error('WINDOWS_CATALOG_CLI_UNVERIFIED');
}

export async function windowsRuntime(config, file, app) {
  const selected = await loadRoute(config, file);
  if (!selected) return { runtime: {}, close: async () => {} };
  const { route, registry, hostPolicy } = selected;
  if (app.runtimeState) app.runtimeState.editorRoute = route;
  if (route.StageGrantMode === 'SIGNED_STAGE') return { runtime: {}, close: async () => {} };
  const state = resolve(dirname(file), config.runtime.projectData);
  await mkdir(join(state, 'windows-slots'), { recursive: true });
  await mkdir(join(state, 'process-ownership'), { recursive: true });
  const ledger = executionLedgerForRoute(state, route);
  const catalog = windowsCatalogAdmission({file:process.env.JINKA_AI_TEAM_PROFILES, readLedger:ledger.replay});
  const currentGoal = id => runtimeGoals.show(id);
  const currentRoute = async () => {
    const current = await loadRoute(config,file);
    if (!current || digestOf(current.route) !== digestOf(route)) throw Error('WINDOWS_ROUTE_CHANGED');
  };
  const authorize = async goal => {
    await currentRoute();
    const grant = pickExecutionGrant(route, goal, config.controller.quotaControl, Date.now());
    if (catalog) await catalog.verify(goal, grant, process.env.JINKA_WINDOWS_CODEX_VERSION);
    const binding = await ledger.bindLimits(grant.MissionID,'0.00',{newMission:true});
    if (digestOf(binding?.Policy.SubscriptionProfileIDs) !== digestOf(ledger.policy().SubscriptionProfileIDs)) {
      throw Error('WINDOWS_MISSION_PROFILE_BINDING_MISMATCH');
    }
    return grant;
  };
  const evidenceStore = windowsEvidence(state);
  const independent = windowsIndependentTest({state,route,currentRoute,currentGoal,projects:app.projects,workerLedger:ledger,evidence:evidenceStore});
  const acquire = async (goal, grant, signal, controls) => {
    const executable = process.env.JINKA_WINDOWS_CODEX;
    const cliVersion = process.env.JINKA_WINDOWS_CODEX_VERSION;
    const home = process.env.JINKA_WINDOWS_CODEX_HOME;
    const authDirectory = process.env.JINKA_WINDOWS_CODEX_AUTH;
    if (!executable || !cliVersion || !home) throw Error('WINDOWS_CODEX_INSTALLATION_UNAVAILABLE');
    const scope = codexBrokerScope({...grant, ExecutionID:goal.Lease.ExecutionID, AdmissionSHA256:goal.Lease.AdmissionSHA256});
    const authority = join(state, 'windows-slots', scope.ExecutionID);
    const enrolled = join(state, 'windows-slots', grant.ExecutorSlotSHA256);
    const descriptor = JSON.parse(await readFile(join(enrolled, 'slot.json'), 'utf8'));
    if (digestOf(descriptor) !== grant.ExecutorSlotSHA256 || descriptor.InputSHA256 !== scope.InputSHA256 ||
        descriptor.ProfileID !== grant.ProfileID || descriptor.ProjectID !== goal.ProjectID) throw Error('WINDOWS_SLOT_SCOPE_CHANGED');
    const stage = join(enrolled, 'staged');
    const verifySource = () => verifyMissionWorkerSource(stage, {...scope, SourceSHA256:scope.InputSHA256});
    const manifest = await verifySource();
    const repository = app.projects.get(goal.ProjectID).RootDirectory;
    await verifyManifestBlobs({repository,manifest,signal});
    await mkdir(authority);
    const workspace = join(authority,'workspace');
    await cp(join(stage,'files'),workspace,{recursive:true,errorOnExist:true});
    for (const path of manifest.WritablePaths) await chmod(join(workspace,path),0o600);
    const lifetime = new AbortController();
    let invocation;
    if (catalog) {
      await currentRoute();
      await verifyCodexVersion(executable, cliVersion, signal);
    }
    const permit = catalog && await catalog.pin(goal, grant, cliVersion);
    const slot = await startWindowsProfileSlot({ grant, registry, hostPolicy,
      role: grant.Role === 'WORKER' ? 'Worker' : grant.Role === 'SUPERVISOR' ? 'Supervisor' : grant.Role === 'TEST_ENGINEER' ? 'TEST' : 'REVIEW',
      cliVersion, executable, launchContext: { home, authDirectory, resolveCredential: (connection, ref) =>
        resolveWindowsProfileCredential(process.env, connection, ref, catalog) },
      directory: workspace, executionID: goal.Lease.ExecutionID,
      ownershipDirectory: join(state, 'process-ownership'), controls: {
        executionOnly:controls.executionOnly, async authorize(_params, abort) {
          permit?.beforeTurn();
          const allowed = await controls.beforeTurn(abort);
          permit?.beforeTurn();
          return allowed;
        },
        claim:(thread, params) => claimTurn(authority, scope, thread, params),
        journalTerminal:(claim,event) => journalAppServerTerminal(authority,scope,invocation,claim,event)
      }, signal, lifetime:lifetime.signal }).catch(error => {
        if (error.message !== 'WINDOWS_PROFILE_SLOT_CLEANUP_UNCERTAIN') permit?.release();
        throw error;
      });
    invocation = slot.job.jobID.replaceAll('-', '');
    const binding = {...scope, InvocationID:invocation};

    let executor, output;
    const release = async () => {
      slot.slot.close();
      lifetime.abort();
      const outcomes = await Promise.all([slot.job.completed, executor?.completed].filter(Boolean));
      if (outcomes.some(record => !record.CleanupVerified || record.RecoveryRequired || record.ErrorCode)) {
        throw Error('WINDOWS_SLOT_CLEANUP_UNCERTAIN');
      }
      return {Empty:true};
    };
    const releaseWorker = async () => {
      const result = await release();
      permit?.release();
      return result;
    };
    try {
      const token = randomBytes(32).toString('hex');
      const env = Object.fromEntries(['SystemRoot','WINDIR','PATH','TEMP','TMP','PATHEXT'].map(key => [key,process.env[key]]));
      executor = startWindowsJob(executable,['exec-server','--listen','ws://127.0.0.1:0','--ws-auth','capability-token',
        '--ws-token-sha256',sha256(token)],lifetime.signal,workspace,scope.ExecutionID+'-executor',
        {env, ownershipDirectory:join(state,'process-ownership')});
      executor.on('error', () => {});
      const port = await new Promise((resolvePort,reject) => {
        const timer = setTimeout(() => finish(Error('WINDOWS_EXEC_SERVER_TIMEOUT')),5000);
        let log = '';
        function finish(error, port) {
          clearTimeout(timer);
          executor.stdout.off('data',observe);
          executor.stderr.off('data',observe);
          executor.off('close',ended);
          if (error) reject(error); else resolvePort(port);
        }
        function ended() { finish(Error('WINDOWS_EXEC_SERVER_EXITED')); }
        function observe(chunk) {
          log = (log + chunk.toString()).slice(-2048);
          const match = log.match(/ws:\/\/127\.0\.0\.1:(\d+)\b/);
          if (match) finish(null,Number(match[1]));
        }
        executor.stdout.on('data',observe);
        executor.stderr.on('data',observe);
        executor.once('close',ended);
      });
      executor.stderr.resume(); executor.stdout.resume();
      await executor.ready;
      await slot.slot.attach(binding.EnvironmentID,port,token,signal);
    } catch (error) {
      await releaseWorker();
      throw error;
    }
    const request = async (method, params, context) => {
      if (method === 'environment/info') {
        const info = await slot.slot.request(method,params,context);
        if (info.cwd !== pathToFileURL(workspace).href) throw Error('WINDOWS_EXEC_WORKSPACE_CHANGED');
        return {...info,cwd:binding.WorkspaceURI};
      }
      if (!['thread/start','turn/start'].includes(method)) return slot.slot.request(method,params,context);
      const logical = binding.WorkspaceURI.slice(7);
      if (params.cwd !== logical || params.environments?.length !== 1 ||
          params.environments[0].environmentId !== binding.EnvironmentID) throw Error('WINDOWS_EXEC_WORKSPACE_CHANGED');
      const writable = goal.Stage === 'RUNNING';
      const applied = await slot.slot.request(method,{...params,cwd:workspace,
        environments:[{environmentId:binding.EnvironmentID,cwd:workspace,runtimeWorkspaceRoots:[workspace]}],
        ...(method === 'thread/start' && {sandbox:writable ? 'workspace-write' : 'read-only',
          config:{...params.config,sandbox_workspace_write:{network_access:false,exclude_tmpdir_env_var:true,exclude_slash_tmp:true}}})},context);
      if (method === 'turn/start') return applied;
      if (applied.cwd !== workspace || applied.runtimeWorkspaceRoots?.length !== 1 ||
          applied.runtimeWorkspaceRoots[0] !== workspace || applied.sandbox?.networkAccess !== false ||
          applied.sandbox.type !== (writable ? 'workspaceWrite' : 'readOnly') ||
          applied.sandbox.writableRoots?.length) throw Error('WINDOWS_EXEC_WORKSPACE_CHANGED');
      return {...applied,cwd:logical,runtimeWorkspaceRoots:[logical]};
    };
    const checkpoint = goal.Stage === 'RUNNING' && {
      release,
      async capture(abort) {
        await release();
        const bundle = await collectMissionWorkerEdits({workspace,manifest,binding:scope,signal:abort});
        await writeSynced(join(authority,'worker-result.json'), JSON.stringify({invocation,binding:scope,...bundle}), 'wx');
        return bundle.SHA256;
      },
      async apply(captureSHA256, abort) {
        abort.throwIfAborted();
        const bundle = JSON.parse(await readFile(join(authority,'worker-result.json'),'utf8'));
        if (bundle.invocation !== invocation || digestOf(bundle.binding) !== digestOf(scope)) throw Error('WINDOWS_CAPTURE_SCOPE_CHANGED');
        const journalDirectory = join(authority,'git-journal');
        await mkdir(journalDirectory,{recursive:true});
        return checkpointMissionWorkerEdits({repository,worktreesDirectory:resolve(dirname(file),config.runtime.worktrees),
          journalDirectory, manifest:await verifySource(), binding:scope,bundle,captureSHA256});
      }
    };
    return {binding, paths:{scope,invocation,checkpoint}, profileDigest:slot.profileDigest, input:descriptor.Input,
      release:releaseWorker,
      async attest(request, abort) {
        verifyCodexBrokerRequest(request,scope);
        await controls.currentScope(abort);
        const record = slot.job.processOutcome;
        if (record?.State !== 'RUNNING' || record.JobID !== slot.job.jobID ||
            record.ExecutionID !== scope.ExecutionID || !record.ProcessID || slot.job.exitCode !== null) throw Error('WINDOWS_SLOT_NOT_RUNNING');
        return {State:'READY',Scope:scope,InvocationID:invocation,ObservedAt:Date.now()};
      },
      request,
      async terminal(thread, turn, abort) {
        output = completedOutput(await slot.slot.events(thread, turn, abort), thread, turn, grant.ModelID);
        return output;
      },
      async collect() {
        if (!output) throw Error('WINDOWS_SLOT_OUTPUT_UNAVAILABLE');
        const evidence = {Status:'PASS',OutputSHA256:output.OutputSHA256};
        if (goal.Stage === 'REVIEWING') {
          const review = assessmentTerminal(goal,grant,output);
          evidence.ReceiptSHA256 = [];
          await release();
          if (review.Verdict === 'ACCEPTED') {
            const worker = assessedWorker(goal);
            const diff = (await exec('git',['-C',repository,'diff-tree','--no-renames','--no-commit-id','--name-only','-r','-z',
              worker.SourceSHA,worker.ResultSHA])).stdout.split('\0').filter(Boolean).sort();
            await verifyManifestBlobs({repository,manifest,diff:{Parent:worker.SourceSHA,Paths:diff}});
            const TestReceipts = goalReviewTestReceipts(goal,worker.ResultSHA);
            for (const criterion of review.CriterionIDs) {
              evidence.ReceiptSHA256.push(await evidenceStore.save(independentReceipt({goal,missionID:scope.MissionID,criterion,
                executor:grant.ProfileID,execution:{State:'SUCCESS',Empty:true,ExitCode:0,ExecutionID:scope.ExecutionID,
                  InvocationID:invocation,Unit:'windows-review',Output:output.FinalOutput},sourceSHA256:grant.InputSHA256,
                completedAt:new Date().toISOString(),provenance:'INDEPENDENT_EXECUTOR',review:{...review,TestReceipts,ModifiedFiles:diff}})));
            }
          }
        }
        return evidence;
      },
      async verify({request,evidence,signal}) {
        if (request.Stage === 'PLANNING' && evidence.Planning?.OutputSHA256 !== output?.OutputSHA256) {
          throw Error('WINDOWS_SLOT_SOURCE_UNVERIFIED');
        }
        return verifySlotEvidence({ repository, manifest:await verifySource(), Scope:scope, Binding:binding,
          Request:request, Evidence:evidence, signal,
          readBundle:async () => JSON.parse(await readFile(join(authority,'worker-result.json'), {encoding:'utf8',signal})) });
      },
      usage:async () => ({Status:'UNSUPPORTED'}), close:async () => (await releaseWorker()).Empty
    };
  };
  const host = {policy:route, directory:state, currentGoal, authorize, acquire, readAssessment:evidenceStore.read,
    checkpointHost(paths,scope,invocation) {
      if (paths.invocation !== invocation || digestOf(paths.scope) !== digestOf(scope)) throw Error('WINDOWS_CAPTURE_SCOPE_CHANGED');
      return paths.checkpoint;
    },
    funding:{executionOnly:true, readLedger:async () => ({policy:ledger.policy(),replay:ledger.replay})}};
  const broker = await connectWindowsProfileBroker(host);
  if (!broker) throw Error('WINDOWS_MODEL_BROKER_UNAVAILABLE');
  const adapter = codexSubscriptionGoalAdapter(async () => ({ Allowed: true, PurchasedCredits: 'NONE' }), broker);
  const models = modelDispatch({ quota: async () => ({ Allowed: true, PurchasedCredits: 'NONE' }), adapter, broker,
    quotaControl: config.controller.quotaControl, executionLedger: ledger, ledger });
  const runtimeGoals = app.goals ?? (await import('./windows-controller-goals.js')).windowsControllerGoals(config, file, app);
  const automation = engineeringGoalScheduler(runtimeGoals, { ...candidateGoalRouting({ models, independent,
    budgetStatus: () => app.budgetStatus() }),
    scheduled:goal => independent.applies(goal) || route.Grants.some(g => g.GoalID === goal.GoalID && g.Stage === goal.Stage && g.RegistrationSHA256 === goal.RegistrationSHA256 && g.ExpiresAt > Date.now()), admissionTimeoutMs: 12000 });
  let wakeup;
  Object.assign(app.runtimeState ?? {}, { broker, ledger, testLedger:independent.ledger, scheduler: automation, workerHost: host });
  return { runtime: { broker, scheduler: automation, workerHost: host, goals: runtimeGoals },
    recover:() => automation.recover(),
    start() {
      const tick = () => automation.tick().catch(error => console.error('Windows Goal scheduler:',error.message));
      wakeup = setInterval(tick,2000);
      tick();
    }, close: async () => { clearInterval(wakeup); await automation.shutdown(); await broker.close(); } };
}
