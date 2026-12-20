// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { workerCapacity } from './mission-scheduler.js';
import { crew } from './crew.js';
import { selectJinkaProfile } from './jinka-config.js';
import { acceptancePlan } from './mission-executor.js';
import { workerSupervision } from './mission-worker-supervision.js';
import { worktreeState } from './mission-evidence.js';
import { classifyMissionFailure, failedDependencyIDs, missionRecoveryAction } from './mission-recovery-policy.js';

const observationFields = new Set(['ProcessID', 'JobID', 'ProcessCreatedAt', 'ProcessMetadataPath',
  'ProcessOutcome', 'Provider', 'RequestedModel', 'RequestedVariant', 'ReasoningEffort', 'CurrentStep']);
const failurePatch = (reason, fields = {}) => ({ ...fields, FailureReason: reason, Recovery: classifyMissionFailure(reason) });

export const verifyMissionResult = async (task, result, review = async () => true) => {
  const required = task.Acceptance ?? {};
  const artifacts = await Promise.all((required.artifacts ?? []).map(async (name) => {
    const path = result.artifacts?.[name];
    if (!path) return false;
    try { return (await stat(path)).isFile(); } catch { return false; }
  })).then((items) => items.every(Boolean));
  const tests = acceptancePlan(required,{contract:Boolean(task.Commitment)}).commands.every((entry) => result.tests?.[entry.name] === 0);
  const reviewer = artifacts && tests && await review(task, result);
  return { Artifacts: artifacts, Tests: tests, Reviewer: reviewer === true };
};

export const acceptanceAccepted = (verification, gate) =>
  Object.values(verification).every(Boolean) && gate?.Ok === true;

export const missionWorkers = (store, config, { execute, review, size = config.runtime.threads,
  timeoutMs = config.mission?.taskTimeoutMs ?? 120000, onEvent = () => {}, processes = null,
  acceptance = null, deadlineFor = null, heartbeatMs = 0, afterTask = null, capacity = workerCapacity(config) }) => {
  const pool = crew(size, 16, { warn: onEvent });
  const next = async (index, signal) => {
    while (!signal.aborted) {
      let release;
      let waiting = false;
      try {
        const task = await store.claim(`worker-${index}`, candidate => {
          release = capacity.acquire(candidate);
          if (!release) waiting = true;
          return Boolean(release);
        });
        if (task) return { task, TaskID: task.TaskID, release };
      } catch (error) { release?.(); throw error; }
      const state = await store.load();
      const unfinished = state.Tasks.some((entry) => entry.Kind !== 'integration' &&
        ['CLAIMED', 'RUNNING', 'REVIEW'].includes(entry.Status));
      if (!unfinished && !waiting) return null;
      await setTimeout(25, undefined, { signal });
    }
    return null;
  };
  return Object.freeze({
    pool,
    run: async (signal) => {
      const executeTask = async (task, index, workerSignal) => {
        workerSignal.throwIfAborted();
        const executionID = randomUUID();
        const evidenceNonce = randomUUID();
        const logPath = `${store.directory()}/logs/${task.TaskID}-${task.Attempt + 1}.jsonl`;
        const deadlineMs=deadlineFor?.(task) ?? timeoutMs;
        await store.transition(task.TaskID, 'RUNNING', { ExecutionID: executionID, LogPath: logPath,
          WorkerDeadlineAt:new Date(Date.now()+deadlineMs).toISOString() });
        onEvent({ Type: 'WORKER_STARTED', TaskID: task.TaskID, WorkerID: index, ExecutionID: executionID,
          WorkerMaxWallTimeMs: deadlineMs, EstimatedDurationSeconds:task.WorkerEstimate?.EstimatedDurationSeconds??null });
        const healthOptions = config.mission?.workerHealth ?? {};
        const health = workerSupervision({ limits: { AGENT: healthOptions.agentSilenceMs, TEST: healthOptions.testSilenceMs },
          publish: (record) => store.observeWorkerHealth(task.TaskID, executionID, record) });
        const flushHealth = () => health.flush().catch((error) => onEvent({ Type: 'WORKER_HEALTH_FAILED',
          TaskID: task.TaskID, WorkerID: index, ExecutionID: executionID, Error: error.message }));
        const sample = setInterval(health.check, healthOptions.sampleMs ?? 2000);
        sample.unref();
        const heartbeat = heartbeatMs > 0 ? setInterval(() => onEvent({ Type: 'WORKER_HEARTBEAT', TaskID: task.TaskID,
          WorkerID: index, ExecutionID: executionID, At: new Date().toISOString() }), heartbeatMs) : null;
        heartbeat?.unref?.();
        const timeout = AbortSignal.timeout(deadlineMs);
        try {
          const profile = selectJinkaProfile(config, { profileID: task.AssignedProfileID });
          const result = await execute(task, profile, { workerID: index, executionID, evidenceNonce,
            signal: AbortSignal.any([workerSignal, timeout]), logPath,
            watchProcess: health.watch, observeActivity: health.activity,
            recordToolDenial: async (record) => onEvent({ Type: 'TOOL_DENIED', ...record,
              WorkerID: index, ExecutionID: executionID }),
            update: (fields) => store.patch(task.TaskID, fields, executionID),
            observe: async (fields) => {
              if (!fields || Object.keys(fields).some((key) => !observationFields.has(key))) {
                throw new Error('WORKER_OBSERVATION_FORBIDDEN');
              }
              const observation = await store.patch(task.TaskID, fields, executionID);
              if (Object.hasOwn(fields, 'ProcessID')) processes?.add(executionID,
                { pid: fields.ProcessID, jobID: fields.JobID, createdAt: fields.ProcessCreatedAt, missionID: store.missionID ?? null, taskID: task.TaskID });
              return observation;
            } });
          await flushHealth();
          if (result.code !== 0) {
            await store.transition(task.TaskID, 'FAILED', failurePatch(result.reason ?? 'WORKER_EXIT_NONZERO',
              { ExitCode: result.code ?? 1 }));
          } else {
            await store.transition(task.TaskID, 'REVIEW', { ExitCode: 0, ResultArtifacts: Object.values(result.artifacts ?? {}),
              Summary: result.summary ?? null });
            const currentTask = (await store.load()).Tasks.find((entry) => entry.TaskID === task.TaskID);
            const gate = acceptance ? await acceptance(currentTask, result, { evidenceNonce }) : { Ok: true, Reason: 'NOT_CONFIGURED' };
            const verification = await verifyMissionResult(currentTask, result,
              gate?.Ok === true ? review : async () => false);
            if (acceptanceAccepted(verification, gate)) {
              const proof = gate.Manifest;
              const seal = proof ? await worktreeState(currentTask.GitWorktree) : null;
              if (proof && seal?.Complete !== true) {
                await store.transition(task.TaskID, 'FAILED', failurePatch('ACCEPTED_WORKTREE_UNAVAILABLE',
                  { Verification: verification }));
              } else {
                await store.transition(task.TaskID, 'SUCCESS', { Verification: verification, ...(proof ? {
                  EvidenceManifest: proof, VerifiedEvidence: { ManifestID: proof.ManifestID, SHA256: proof.ManifestSHA256,
                    CodeSHA: proof.CodeSHA, WorktreeFingerprint: proof.WorktreeFingerprint,
                    AcceptedHead: seal.HEAD, AcceptedFingerprint: seal.Fingerprint }
                } : {}) });
              }
            } else {
              await store.transition(task.TaskID, 'FAILED', failurePatch(
                gate?.Ok === true ? 'ACCEPTANCE_FAILED' : gate?.Reason ?? 'ACCEPTANCE_GATE_DENIED',
                { Verification: verification, AcceptanceGate: gate }));
            }
          }
        } catch (error) {
          await flushHealth();
          if (error.processOutcome) await store.patch(task.TaskID, { ProcessOutcome: error.processOutcome });
          if (!workerSignal.aborted) await store.transition(task.TaskID, 'FAILED',
            failurePatch(timeout.aborted && error.name === 'TimeoutError' ? 'TASK_TIMEOUT' : error.message,
            { ExitCode: 1, ...(error.gitRecoveryRequired ? { GitRecoveryRequired: true } : {}) }));
        } finally {
          clearInterval(sample);
          await flushHealth();
          if (heartbeat) clearInterval(heartbeat);
          processes?.remove(executionID);
          onEvent({ Type: 'WORKER_FINISHED', TaskID: task.TaskID, WorkerID: index });
        }
      };
      await pool.dispatch({ next }, async ({ task, release }, index, workerSignal) => {
        try { await executeTask(task, index, workerSignal); } finally { release?.(); }
        await afterTask?.();
      }, signal);
      let state = await store.load();
      for (let changed = true; changed;) {
        changed = false;
        for (const task of state.Tasks.filter((entry) => entry.Status === 'PLANNED')) {
          const failed = failedDependencyIDs(task, state.Tasks);
          if (!failed.length) continue;
          await store.transition(task.TaskID, 'BLOCKED', { FailureReason: 'DEPENDENCY_FAILED',
            BlockedBy: failed, Recovery: missionRecoveryAction(state.Tasks) });
          changed = true;
        }
        if (changed) state = await store.load();
      }
      return store.load();
    }
  });
};
