// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { goalSubscriptionAdmission, checkGoalResources } from './goal-resource-accounting.js';
import { telemetryState } from './subscription-telemetry.js';
import { sealedWorkerResult } from './independent-assessment.js';
import { assessmentStage, assessmentScope, assessmentTerminal, collectAssessment,
  assessmentReceipt } from './v3-assessment.js';
import { supervisorTerminal, supervisorReceipt } from './goal-supervisor-receipt.js';
import { createServer } from 'node:net';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { digestOf } from './agent-commitment.js';
import { codexGoalWorkerRPC } from './codex-goal-worker-rpc.js';
import { attestedCodexWorker, codexBrokerScope } from './codex-broker-binding.js';
import { executionNetworkAllowed, profileFromGrant } from './v3-execution-route.js';
import { writeSynced } from './mission-durable-io.js';
import { executionWorkerDeadline, interruptedCaptureMs } from './execution-worker-deadline.js';
import { setTimeout as delay } from 'node:timers/promises';

const requireState = (ok, code = 'MODEL_BROKER_SCOPE_DENIED') => {
  if (!ok) throw new Error(code);
};
const equal = (a, b) => digestOf(a) === digestOf(b);
const pass = Object.freeze({ Status: 'PASS' });
const graceExpired = Symbol('turn deadline');

async function workerTerminalWithGrace(row, turn, deadline, signal, now) {
  const graceEnd = Math.min(row.timing.turnEnd + 2500, row.timing.hardEnd - 11000);
  const grace = AbortSignal.any([signal, row.lifetime.signal, AbortSignal.timeout(Math.max(0, graceEnd - now()))]);
  const terminal = row.worker.terminal(row.session, turn, grace);
  const timer = new AbortController();
  try {
    const outcome = await Promise.race([terminal, delay(Math.max(0, row.timing.turnEnd - now()), graceExpired,
      { signal: timer.signal })]);
    if (outcome !== graceExpired && !deadline.aborted) return outcome;
    if (outcome === graceExpired && !grace.aborted) row.rpc.interruptTurn(grace).catch(() => {});
    await row.rpc.recordTerminal(outcome === graceExpired ? await terminal : outcome, { retainLocal: true });
    throw Error('MODEL_WORKER_TURN_DEADLINE');
  } finally { timer.abort(); }
}

// Read the same monitor and Ledger again on the Broker side. A SENT record
// alone is insufficient if the subscription changed during session creation.
async function verifyFunding(funding, goal, grant, profile, signal, now, recheck, qualification) {
  const fail = 'MODEL_BROKER_FUNDING_HOLD';
  const { account, readSubscription, synthetic = false } = funding ?? {};
  const ledger = funding?.readLedger ? await funding.readLedger(signal) : funding?.ledger;
  if (grant.Kind === 'V3_CODEX_EXECUTION') {
    requireState(funding?.executionOnly === true && (!profile.ProfileBinding ||
      ledger?.policy.ExecutionProtocols?.[profile.ProfileID] === grant.ConnectionProfile.Protocol) && ledger?.policy.maxRequests === 0 && ledger.policy.ExecutionOnly === true &&
      ledger.policy.maxWorkerRuns === null, 'MODEL_EXECUTION_LEDGER_UNVERIFIED');
    await recheck();
    const execution = goal.Lease.ExecutionID;
    const row = ledger.replay().get('worker:' + execution);
    requireState(checkGoalResources({ profile, bounds: grant.Bounds,
      remainingMs: Date.parse(goal.Deadline) - now(), executionOnly: true, requiresNetwork: true }).Status === 'PASS' &&
      row?.State === 'SENT' && row.ResourceType === 'WORKER_RUN' && row.BillingClass === (profile.ProfileBinding ? profile.BillingClass.toUpperCase() : 'CLI_SUBSCRIPTION') &&
      (!profile.ProfileBinding || (row.ProfileBinding && equal(row.ProfileBinding,profile.ProfileBinding))) &&
      row.ExecutionID === execution && row.GoalID === goal.GoalID &&
      row.RequestID === 'worker:' + execution && row.ProjectID === goal.ProjectID &&
      row.MissionID === grant.MissionID && row.TaskID === grant.TaskID && row.ProfileID === grant.ProfileID &&
      row.RequestedModel === profile.ModelID && row.GoalQuotaCommitmentAt === undefined, 'MODEL_EXECUTION_RESERVATION_UNVERIFIED');
    return;
  }
  requireState(ledger && typeof readSubscription === 'function' && /^[a-f0-9]{64}$/.test(account), fail);
  const bootstrap = grant.Bootstrap == null ? undefined : {
    ApprovalSHA256: grant.Bootstrap.ApprovalSHA256, BoundReceiptSHA256: grant.Bootstrap.BoundReceiptSHA256,
    AccountSHA256: account, Role: grant.Role, ProfileID: grant.ProfileID, TaskID: grant.TaskID,
    Provenance: synthetic ? 'SYNTHETIC_QUALIFICATION' : 'PROVIDER_OBSERVATION'
  };
  let report;
  const readOnly = {
    policy: ledger.policy,
    replay: () => ledger.replay(),
    async quotaCommitments() {
      const rows = await ledger.quotaCommitments();
      const active = rows.find(row => row.State === 'ACTIVE' && row.MissionID === grant.MissionID);
      requireState(active && (!active.Fixture || synthetic === true) && active.Key === grant.CycleKey &&
        active.RegistrationSHA256 === goal.RegistrationSHA256 && goal.RegistrationSHA256 === grant.RegistrationSHA256 &&
        Date.parse(active.ExpiresAt) === grant.CycleExpiresAt, fail);
      return rows;
    }
  };
  const quotaAdmission = await goalSubscriptionAdmission({ ledger: readOnly, goal, readLiveBound: funding.readLiveBound, signal, missionID: grant.MissionID,
    timeoutMs: grant.Bounds.TimeoutMs, bootstrap, qualification, now,
    readSubscription: async () => (report = await readSubscription({ signal })) });
  const execution = goal.Lease.ExecutionID;
  const row = ledger.replay().get('worker:' + execution);
  await recheck();
  const at = now();
  requireState(telemetryState(report, at, undefined, account).Admission === 'CHECK_GOVERNOR' &&
    checkGoalResources({ profile, bounds: grant.Bounds, remainingMs: Date.parse(goal.Deadline) - at,
      quotaAdmission, requiresNetwork: true }).Status === 'PASS' &&
    row?.State === 'SENT' && row.ResourceType === 'WORKER_RUN' && row.BillingClass === 'CLI_SUBSCRIPTION' &&
    row.RequestID === 'worker:' + execution && row.ExecutionID === execution && row.ProjectID === goal.ProjectID &&
    row.MissionID === grant.MissionID && row.TaskID === grant.TaskID && row.ProfileID === grant.ProfileID &&
    row.RequestedModel === profile.ModelID && row.GoalQuotaCommitmentAt === quotaAdmission.CommitmentAt, fail);
}

// The trusted host supplies the registered grant, current registry lease, sealed
// prompt and contained Worker. Nothing on the wire selects a program or path.
export function modelBrokerService({ evidence, directory, authorize, currentGoal, acquire, funding, provider, authenticatePeer, authenticateMessage,
  readAssessment, checkpointHost, qualification, planTerminal = supervisorTerminal, now = Date.now }) {
  requireState(/^[a-f0-9]{64}$/.test(evidence));
  let active;
  const shutdown = row => {
    row.closed = true;
    row.lifetime.abort();
    row.shutdown ??= (async () => {
      if (row.timing && row.host) {
        await row.normalCapture?.catch(() => {});
        const remaining = row.timing.hardEnd - now();
        if (row.started && !row.capture && remaining > 5000) {
          try {
            await row.host.captureInterrupted(AbortSignal.timeout(Math.min(interruptedCaptureMs, remaining - 5000)));
          } catch {
            console.error('MODEL_WORKER_INTERRUPTED_CAPTURE_UNVERIFIED');
          }
        }
        requireState((await row.worker.release(AbortSignal.timeout(6000)))?.Empty === true,
          'MODEL_WORKER_RELEASE_UNCERTAIN');
        return row.host.empty();
      }
      const signal = AbortSignal.timeout(5000);
      const results = await Promise.allSettled([Promise.resolve().then(() => row.host?.release(signal)),
        Promise.resolve().then(() => row.worker.release(signal))]);
      const result = results[1].value;
      if (row.host) requireState(results[0].value?.Empty === true, 'MODEL_WORKER_RELEASE_UNCERTAIN');
      requireState(result?.Empty === true, 'MODEL_WORKER_RELEASE_UNCERTAIN');
      return { Empty: true };
    })();
    return row.shutdown;
  };
  const dispose = async row => {
    const result = await shutdown(row);
    clearTimeout(row.timer);
    if (active === row) active = null;
    return result;
  };
  const verifyLease = async (scope, signal) => {
    const goal = await currentGoal(scope.GoalID, signal);
    const lease = goal?.Lease;
    requireState(lease?.DispatchAuthorizedAt && equal(lease, scope.Lease) && !goal.StopRequested &&
      goal.Stage === scope.Grant.Stage && goal.GoalID === scope.GoalID && goal.ProjectID === scope.Grant.ProjectID &&
      goal.CurrentStatus === goal.Stage && now() < Date.parse(goal.Deadline) &&
      lease.AdmissionSHA256 === digestOf(scope.Grant) && lease.AdapterID === 'codex-subscription' &&
      lease.Mode === 'MANAGED_LOOP' && (!lease.TaskID || lease.TaskID === scope.Grant.TaskID));
    return goal;
  };
  const handle = async (message, signal) => {
    const { Action, PolicySHA256, GoalID, Grant, Lease, Request, Binding } = message;
    requireState(PolicySHA256 === evidence);
    signal.throwIfAborted();
    if (Action === 'authorize') {
      const goal = await currentGoal(GoalID, signal);
      requireState(goal?.GoalID === GoalID && goal.ProjectID === message.ProjectID &&
        goal.RegistrationSHA256 === message.RegistrationSHA256 && goal.Stage === message.Stage);
      return authorize(goal, signal);
    }
    const scope = { GoalID, Grant, Lease };
    if (Action === 'acquire') {
      requireState(!active && Grant?.ControllerAuthenticated === true && Grant.OwnerApproved === true &&
        Grant.GoalID === GoalID && Grant.AdapterID === 'codex-subscription' && executionNetworkAllowed(Grant) && Grant.Isolated === true &&
        (Grant.Kind === 'V3_CODEX_EXECUTION' ? funding?.executionOnly === true : Grant.SubscriptionAuthenticated === true) &&
        Number.isSafeInteger(Grant.Bounds?.TimeoutMs) && Grant.Bounds.TimeoutMs > 0 && Grant.Bounds.TimeoutMs <= 600000 &&
        Grant.ExpiresAt === Lease?.AdmissionExpiresAt && now() < Grant.ExpiresAt);
      const goal = await verifyLease(scope, signal);
      const sourceScope = codexBrokerScope({ ...Grant, ExecutionID: Lease.ExecutionID, AdmissionSHA256: Lease.AdmissionSHA256 });
      const profile = profileFromGrant(Grant);
      requireState(profile?.ModelID && equal(Grant, await authorize(goal, signal)) && !active);
      if (assessmentStage(goal.Stage)) assessmentScope(goal, Grant);
      const timing = executionWorkerDeadline(goal, Grant);
      requireState(!timing || timing.turnEnd > now(), 'CODEX_WORKER_DEADLINE_UNVERIFIED');
      const row = { scope, sourceScope, profile, goal, timing, lifetime: new AbortController() };
      active = row;
      try {
        // Persist before the first side effect. A lost response or restart
        // cannot cause a second acquisition under the same authorization.
        await writeSynced(join(directory, 'lease-' + Lease.AdmissionSHA256 + '.json'),
          JSON.stringify({ ExecutionID: Lease.ExecutionID, GoalID, PolicySHA256 }), 'wx');
        if (process.platform !== 'win32') {
          const dir = await open(directory, 'r');
          try { await dir.sync(); } finally { await dir.close(); }
        }
        signal.throwIfAborted();
        const currentScope = async abort => {
          const latest = await verifyLease(scope, abort);
          requireState(active === row && !row.closed && now() < Grant.ExpiresAt &&
            equal(Grant, await authorize(latest, abort)));
          return sourceScope;
        };
        const beforeTurn = async turnSignal => {
          await currentScope(turnSignal);
          const latest = await verifyLease(scope, turnSignal);
          await verifyFunding(funding, latest, Grant, profile, turnSignal, now, () => currentScope(turnSignal), qualification);
          await verifyLease(scope, turnSignal);
          turnSignal.throwIfAborted();
          return active === row && !row.closed && now() < (timing?.turnEnd ?? Grant.ExpiresAt);
        };
        row.worker = await acquire(goal, Grant, signal, Grant.Kind === 'V3_CODEX_EXECUTION' ?
          { currentScope, beforeTurn, executionOnly:true } : provider && { currentScope, beforeTurn, provider });
        if (profile.ProfileBinding) requireState(row.worker.profileDigest === profile.ProfileBinding.ProfileDigest,
          'MODEL_WORKER_PROFILE_UNATTESTED');
        const lifetime = timing ? timing.hardEnd - now() :
          Math.min(Grant.Bounds.TimeoutMs + 5000, Date.parse(goal.Deadline) - now(), Grant.ExpiresAt - now());
        row.timer = setTimeout(() => {
          dispose(row).catch(() => console.error('MODEL_WORKER_RELEASE_UNCERTAIN'));
        }, Math.max(1, lifetime));
        row.timer.unref();
        requireState(lifetime > 0 && now() < Grant.ExpiresAt);
        Object.assign(row, attestedCodexWorker({ goal, grant: Grant, binding: row.worker.binding,
          attest: row.worker.attest, now }));
        if (goal.Stage === 'RUNNING') {
          row.host = await checkpointHost(row.worker.paths, sourceScope, row.binding.InvocationID);
          requireState(row.host && !row.closed && !signal.aborted);
        }
        row.rpc = codexGoalWorkerRPC({ binding: row.binding, model: profile.ModelID, effort: profile.ReasoningEffort,
          modelProvider: Grant.ConnectionProfile?.Protocol === 'responses' ? 'jinka_connection' : 'openai',
          turnFenceDirectory: directory, verifyWorker: row.check,
          beforeTurn,
          request: (method, params, context) => row.worker.request(method, params, context) });
        requireState(!signal.aborted && active === row);
        return row.binding;
      } catch (error) {
        if (row.worker) await dispose(row);
        else if (active === row) active = null;
        throw error;
      }
    }
    const row = active;
    requireState(row?.worker && !row.releasing);
    const { worker, binding, profile, rpc } = row;
    if (['inspect', 'release', 'verify'].includes(Action)) requireState(equal(scope, row.scope));
    if (Action === 'release') {
      row.releasing = true;
      return dispose(row);
    }
    if (Action === 'inspect') {
      requireState(equal(Binding, binding));
      return row.inspect(binding, { signal });
    }
    requireState(Request?.ExecutionID === binding.ExecutionID && Request.GoalID === row.goal.GoalID &&
      Request.MissionID === binding.MissionID && Request.TaskID === binding.TaskID &&
      Request.ModelID === profile.ModelID && Request.ReasoningEffort === profile.ReasoningEffort &&
      Request.Stage === row.goal.Stage && !row.closed);
    if (Action === 'verify') {
      requireState(row.evidence && equal(message.Evidence, row.evidence));
      await verifyLease(row.scope, signal);
      const receipt = await worker.verify({ request: Request, evidence: row.evidence, signal });
      if (row.assessment) {
        const latest = await verifyLease(row.scope, signal);
        assessmentScope(latest, row.scope.Grant);
        return assessmentReceipt(latest, row.sourceScope, binding, row.assessment, row.evidence, receipt);
      }
      if (row.planning) {
        await verifyLease(row.scope, signal);
        return supervisorReceipt(row.sourceScope, binding, row.planning, receipt);
      }
      if (row.host) {
        const state = receipt?.Observation?.ContextCheckpoint?.State;
        requireState(state?.GitHead === row.checkpoint.Commit && state.EvidenceSHA256?.includes(row.capture),
          'MODEL_WORKER_CHECKPOINT_MISMATCH');
        const WorkerResult = sealedWorkerResult(row.goal, row.scope.Grant, binding, receipt.Observation.ContextCheckpoint);
        return { ...receipt, Observation: { ...receipt.Observation, WorkerResult } };
      }
      return receipt;
    }
    requireState(equal(Binding, binding));
    if (Action === 'createSession') {
      requireState(!row.opening);
      row.opening = true;
      row.session = await rpc.startThread(signal);
      requireState(!row.goal.AgentSessions?.some(session => session.SessionID === row.session),
        'MODEL_BROKER_SESSION_REUSED');
      return { ...pass, SessionID: row.session };
    }
    requireState(row.session);
    if (Action === 'getUsage') {
      requireState(row.result);
      return worker.usage(signal);
    }
    if (Action === 'collectEvidence') {
      requireState(row.result && !row.collecting && equal(Request.Result, row.result));
      row.collecting = true;
      await verifyLease(row.scope, signal);
      const evidence = await worker.collect(signal);
      requireState(evidence?.Status === 'PASS', 'MODEL_WORKER_EVIDENCE_MISSING');
      if (row.host) {
        const captureSignal = AbortSignal.any([signal, row.lifetime.signal]);
        row.normalCapture = row.host.capture(captureSignal).then(result => (row.capture = result));
        await row.normalCapture;
        requireState(/^[a-f0-9]{64}$/.test(row.capture) && (await row.host.release(captureSignal))?.Empty === true);
        await verifyLease(row.scope, captureSignal);
        captureSignal.throwIfAborted();
        row.checkpoint = await row.host.apply(row.capture, captureSignal);
        requireState(/^[a-f0-9]{40}$/.test(row.checkpoint?.Commit));
      }
      requireState(!row.closed && active === row);
      if (row.assessment) {
        row.evidence = await collectAssessment(row.goal, row.scope.Grant, row.assessment, evidence, readAssessment, now, funding?.synthetic === true);
        return row.evidence;
      }
      if (row.planning) {
        requireState(evidence.OutputSHA256 === row.planning.proof.OutputSHA256, 'MODEL_SUPERVISOR_OUTPUT_CHANGED');
        row.evidence = { Status: 'PASS', Planning: row.planning.proof };
        return row.evidence;
      }
      row.evidence = row.host ? { ...evidence, GitHead: row.checkpoint.Commit, CaptureSHA256: row.capture } : evidence;
      return row.evidence;
    }
    requireState(Request.SessionID === row.session);
    if (Action === 'interruptExecution') {
      await rpc.interruptTurn(signal);
      return pass;
    }
    if (Action === 'closeSession') {
      if (row.timing && row.started && !row.checkpoint) {
        await shutdown(row);
        return pass;
      }
      row.closed = true;
      requireState(await worker.close(signal) === true, 'MODEL_BROKER_CLOSE_UNCERTAIN');
      // Ledger settlement is downstream of closeSession. Demand empty containment first.
      await shutdown(row);
      return pass;
    }
    requireState(Action === 'startExecution' && !row.started);
    const turnMs = row.timing ? row.timing.turnEnd - now() : row.scope.Grant.Bounds.TimeoutMs;
    requireState(turnMs > 0, 'CODEX_WORKER_DEADLINE_UNVERIFIED');
    row.started = true;
    const deadline = AbortSignal.timeout(turnMs);
    const turnSignal = AbortSignal.any([signal, deadline, row.lifetime.signal]);
    const abandon = () => {
      (row.timing ? shutdown(row) : dispose(row)).catch(() => console.error('MODEL_WORKER_RELEASE_UNCERTAIN'));
    };
    signal.addEventListener('abort', abandon, { once: true });
    try {
      const turn = await rpc.startTurn(worker.input, turnSignal);
      const notification = row.timing ? await workerTerminalWithGrace(row, turn, deadline, signal, now) :
        await worker.terminal(row.session, turn, turnSignal);
      if (row.timing && deadline.aborted) {
        await rpc.recordTerminal(notification, { retainLocal: true });
        throw Error('MODEL_WORKER_TURN_DEADLINE');
      }
      turnSignal.throwIfAborted();
      await rpc.recordTerminal(notification);
      requireState(notification.turn.status === 'completed' && notification.ModelID === profile.ModelID &&
        notification.Rerouted === false && !row.closed && active === row, 'MODEL_BROKER_TERMINAL_UNVERIFIED');
      if (assessmentStage(row.goal.Stage)) {
        row.assessment = assessmentTerminal(row.goal, row.scope.Grant, notification);
      }
      if (row.goal.Stage === 'PLANNING') {
        requireState(row.scope.Grant.Role === 'SUPERVISOR');
        row.planning = planTerminal(row.goal, row.sourceScope, binding, notification, row.scope.Grant);
      }
      row.result = { Status: 'SUCCESS', ModelID: notification.ModelID, ExecutionID: binding.ExecutionID };
      return row.result;
    } catch (error) {
      if (row.timing) {
        await shutdown(row);
        if (deadline.aborted) throw Error('MODEL_WORKER_TURN_DEADLINE');
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', abandon);
    }
  };

  return createServer({ pauseOnConnect: true }, socket => {
    const cancellation = new AbortController();
    socket.on('error', () => socket.destroy());
    socket.on('close', () => cancellation.abort());
    if (authenticatePeer) {
      const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(2000)]);
      Promise.resolve().then(() => authenticatePeer(socket, signal)).then(ok => {
        if (ok === true && !signal.aborted) socket.resume();
        else socket.destroy();
      }).catch(() => socket.destroy());
    } else socket.resume();
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => socket.destroy());
    let data = '';
    let handling = false;
    socket.on('data', async chunk => {
      data += chunk;
      if (handling || Buffer.byteLength(data) > 70000) return socket.destroy();
      if (!data.endsWith('\n')) return;
      handling = true;
      try {
        const message = JSON.parse(data);
        if (authenticateMessage) requireState(authenticateMessage(message), 'MODEL_BROKER_PEER_DENIED');
        socket.setTimeout(message.Action === 'startExecution' ? 605000 : 24000);
        const reply = await handle(message, cancellation.signal);
        socket.end(JSON.stringify(reply) + '\n');
      } catch (error) {
        const Reason = /^[A-Z0-9_]{1,100}$/.test(error.message) ? error.message : 'MODEL_BROKER_OPERATION_FAILED';
        socket.end(JSON.stringify({ Status: 'HOLD', Reason }) + '\n');
      }
    });
  });
}
