// SPDX-License-Identifier: MIT
import { dirname, join, resolve } from 'node:path';
import { engineeringGoals } from '../engineering-goals.js';
import { goalReservationPending, goalReservationSettled } from '../goal-resource-accounting.js';
import { effectiveQuotaControl } from '../v3-quota-control.js';
import { editorConnectionProfiles } from '../cli-connection-profiles.js';

import { windowsEvidence } from './windows-independent-test.js';

export function windowsControllerGoals(config, file, app, runtime = {}) {
  const state = resolve(dirname(file), config.runtime.projectData);
  const store = windowsEvidence(state);
  const ledgerFor = observation => observation.goal.Lease.Mode === 'DETERMINISTIC' ? runtime.testLedger : runtime.ledger;
  const registry = engineeringGoals(join(state, 'goals'), {
    project(id) {
      if (!app.projects.get(id)?.Enabled) throw Error('GOAL_PROJECT_NOT_REGISTERED');
    },
    verifyReservation:observation => ledgerFor(observation) && goalReservationPending(ledgerFor(observation),observation),
    verifySettlement:observation => ledgerFor(observation) && goalReservationSettled(ledgerFor(observation),observation),
    verifyTestEvidence:store.test, verifyReviewEvidence:store.review,
    getBacklogSource:app.backlog.goalSource,
    resolveBacklogGoal:app.backlog.resolveCompletedGoal
  });
  return {...registry, action:registry.ownerAction,
    quota:async () => ({QuotaControl:effectiveQuotaControl(config.controller.quotaControl, {legacy:true})}),
    capabilities:async () => {
      const broker = runtime.broker ?? null;
      const scheduler = runtime.scheduler ?? null;
      const host = runtime.workerHost ?? null;
      return {
      Editor: editorConnectionProfiles(runtime.editorRoute,
        effectiveQuotaControl(config.controller.quotaControl, {legacy:true}), app.projects.list().filter(project => project.Enabled)),
      ModelExecution: broker && scheduler && host ? 'READY' : 'HOLD',
      Broker: broker ? 'READY' : 'UNAVAILABLE',
      Scheduler: scheduler ? 'READY' : 'UNAVAILABLE',
      WorkerHost: host ? 'READY' : 'UNAVAILABLE',
      Reason: broker && scheduler && host ? null : 'WINDOWS_MODEL_RUNTIME_INCOMPLETE'
      };
    }};
}
