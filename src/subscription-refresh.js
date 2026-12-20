// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { monotonicMs, telemetryState } from './subscription-telemetry.js';

export const refreshIntervalMs = 6000;
export const activeCheckMs = 2000;

// Separate from the in-turn reader. Only the monitor can advance ObservedAt.
export function admissionReader({ read, account, wake = signalQuotaMonitor, now = Date.now,
  mono = monotonicMs, wait = delay }) {
  let next = 0;
  return async ({ signal } = {}) => {
    signal?.throwIfAborted();
    const prior = await read();
    const state = telemetryState(prior, now(), mono(), account);
    if (!account || state.State === 'UNAVAILABLE' || state.AgeMs < refreshIntervalMs ||
        prior.NextAttemptAt > now() || mono() < next) return prior;
    signal?.throwIfAborted();
    next = mono() + refreshIntervalMs;
    await wake();
    for (let i = 0; i < 32; i++) {
      await wait(250, undefined, { signal });
      const current = await read();
      if (telemetryState(current, now(), mono(), account).State === 'UNAVAILABLE' ||
          current.TransportHold || current.NextAttemptAt > now()) return null;
      if (current.LastGood.Raw.ObservedAt > prior.LastGood.Raw.ObservedAt) return current;
    }
    return null;
  };
}

// The path unit wakes the one existing writer. It never parses file contents.
export async function signalQuotaMonitor() {
  const file = await open('/run/jinka-goals-v3/quota-refresh.request',
    constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) throw new Error('QUOTA_WAKE_PATH_INVALID');
    await file.write(Buffer.from([1]), 0, 1, 0);
  } finally { await file.close(); }
}

export function activeSubscriptionReader({ read, wake = signalQuotaMonitor, account, now = Date.now, mono = monotonicMs }) {
  let nextWake = 0;
  let pending;
  return async ({ signal } = {}) => {
    signal?.throwIfAborted();
    const report = await read();
    signal?.throwIfAborted();
    const at = now();
    const tick = mono();
    const state = telemetryState(report, at, tick, account);
    if (!account || state.State === 'UNAVAILABLE' || report.TransportHold || report.NextAttemptAt > at ||
        report.PurchasedCredits !== 'NONE' || report.AutomaticPaidResetDisabled !== true ||
        report.AutomaticReloadDisabled !== true || state.AgeMs < refreshIntervalMs) return report;
    if (!pending && tick >= nextWake) {
      nextWake = tick + refreshIntervalMs;
      pending = Promise.resolve().then(wake).finally(() => { pending = null; });
    }
    if (pending) await pending;
    signal?.throwIfAborted();
    // Requesting a refresh provides no evidence. The governor checks this
    // unmodified measurement, including its original age, on every read.
    return report;
  };
}
