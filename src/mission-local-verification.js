// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { setTimeout as delay } from 'node:timers/promises';
import { recordOperation } from './mission-evidence.js';

const backoff = [75, 150];
const transientNativeErrors = new Set([32, 33, 1450]);
const undispatched = (outcome) => outcome?.ProtocolVersion === 1 && outcome?.State === 'EXITED' &&
  outcome.TerminationReason === 'START_FAILED' && outcome.FailureStage === 'PROCESS_CREATE' &&
  outcome.CleanupVerified === true && outcome.RecoveryRequired === false && outcome.ProcessID === null;

export const localVerification = async ({ directory, missionID, taskID, executionID, signal, launch, watch = () => {}, activity = () => {} }) => {
  for (let index = 0; ; index += 1) {
    signal.throwIfAborted();
    const attemptID = index ? executionID + '-retry-' + index : executionID;
    const operation = { OperationID: 'local-test:' + attemptID, OperationType: 'LOCAL_TEST_PROCESS', MissionID: missionID,
      TaskID: taskID, ExecutionID: attemptID, Attempt: index + 1, StartedAt: new Date().toISOString() };
    const record = (fields) => directory ? recordOperation(directory, { ...operation, ...fields }) : null;
    await record({ State: 'STARTED' });
    let code;
    let launched = false;
    try {
      signal.throwIfAborted();
      launched = true;
      const child = launch(attemptID, signal);
      const closed = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (result) => resolve(result ?? 1));
      });
      closed.catch(() => {});
      watch(child, signal);
      child.stdin.on('error', () => {});
      child.stdin.end();
      child.stdout.on('data', activity);
      child.stderr.on('data', activity);
      code = await closed;
      if (signal.aborted) throw Object.assign(new Error('Local verification was interrupted'),
        { cause: signal.reason, processOutcome: child.processOutcome });
    } catch (error) {
      const outcome = error.processOutcome;
      const knownSafe = !launched || undispatched(outcome);
      await record({ State: knownSafe ? 'FAILED' : 'UNCERTAIN',
        Reason: knownSafe ? 'LOCAL_TEST_NOT_DISPATCHED' : 'LOCAL_TEST_EFFECT_UNCERTAIN', FinishedAt: new Date().toISOString() });
      if (!signal.aborted && undispatched(outcome) && transientNativeErrors.has(outcome.NativeErrorCode) && index < backoff.length) {
        await delay(backoff[index], undefined, { signal });
        continue;
      }
      throw error;
    }
    await record({ State: code === 0 ? 'SUCCEEDED' : 'FAILED', ExitCode: code, FinishedAt: new Date().toISOString() });
    return code;
  }
};
