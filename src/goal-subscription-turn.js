// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { setTimeout as delay } from 'node:timers/promises';
import { addAbortListener } from 'node:events';

export async function boundedSubscriptionOperation(run, milliseconds, reason) {
  const timer = new AbortController();
  const transport = new AbortController();
  try {
    return await Promise.race([
      Promise.resolve().then(() => run(transport.signal)),
      delay(milliseconds, null, { signal: timer.signal }).then(() => { throw new Error(reason); })
    ]);
  } finally {
    timer.abort();
    transport.abort();
  }
}

export async function watchGoalSubscriptionTurn({
  signal, timeoutMs, checkQuota, checkWorker, run, interrupt, pollMs = 15_000, probeMs = 5_000, graceMs = 5_000
}) {
  const lifecycle = new AbortController();
  const transport = new AbortController();
  let wake = new AbortController();
  let revision = 0;
  const quotaChanged = () => {
    if (lifecycle.signal.aborted) return;
    revision += 1;
    wake.abort();
  };
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(timeoutMs);
  const stopped = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const finished = Promise.resolve().then(() => run(transport.signal, quotaChanged))
    .then(value => ({ value }), error => ({ error }));
  let listener;
  const cancellation = new Promise(resolve => {
    listener = addAbortListener(stopped, () => resolve({
      stop: deadline.aborted ? 'GOAL_SUBSCRIPTION_EXECUTION_DEADLINE' : 'GOAL_SUBSCRIPTION_EXECUTION_CANCELLED'
    }));
  });
  const watch = async () => {
    let checkedRevision = revision;
    while (!lifecycle.signal.aborted) {
      try {
        if (checkedRevision === revision) {
          await delay(pollMs, null, { signal: AbortSignal.any([lifecycle.signal, wake.signal]) }).catch(error => {
            if (!wake.signal.aborted || lifecycle.signal.aborted) throw error;
          });
        }
        wake = new AbortController();
        checkedRevision = revision;
        const probe = new AbortController();
        const probeSignal = AbortSignal.any([lifecycle.signal, probe.signal]);
        try {
          const quota = Promise.race([
            Promise.resolve().then(() => checkQuota(probeSignal)),
            delay(probeMs, null, { signal: probeSignal }).then(() => { throw new Error('GOAL_QUOTA_REFRESH_TIMEOUT'); })
          ]);
          if (checkWorker) {
            const worker = Promise.race([
              Promise.resolve().then(() => checkWorker(probeSignal)),
              delay(probeMs, null, { signal: probeSignal }).then(() => { throw new Error('CODEX_WORKER_PREFLIGHT_TIMEOUT'); })
            ]).catch(error => { throw new Error('GOAL_SUBSCRIPTION_EXECUTION_WORKER_HOLD', { cause: error }); });
            await Promise.all([quota, worker]);
          } else await quota;
        } finally { probe.abort(); }
      } catch (error) {
        return lifecycle.signal.aborted ? {} : { stop: error.message === 'GOAL_SUBSCRIPTION_EXECUTION_WORKER_HOLD' ?
          error.message : 'GOAL_SUBSCRIPTION_EXECUTION_QUOTA_HOLD' };
      }
    }
    return {};
  };
  try {
    const outcome = await Promise.race([finished, cancellation, watch()]);
    if (outcome.stop) {
      lifecycle.abort();
      const interruptDeadline = new AbortController();
      const requested = Promise.resolve().then(() => interrupt(outcome.stop, interruptDeadline.signal)).catch(() => undefined);
      try {
        await Promise.race([
          Promise.all([requested, finished]),
          delay(graceMs, null, { signal: interruptDeadline.signal })
        ]);
      } finally {
        interruptDeadline.abort();
        transport.abort(new Error(outcome.stop));
      }
      throw new Error(outcome.stop);
    }
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  } finally {
    listener[Symbol.dispose]();
    lifecycle.abort();
  }
}
