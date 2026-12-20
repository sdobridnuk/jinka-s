// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

// Select a route both before claim and after beginDispatch. Never reinterpret
// an offline-only Goal or independent test as a subscription request.
export function candidateGoalRouting({ local, models, budgetStatus, independent, repositoryHealth, profileExecution = false, compatibility }) {
  const offline = goal => !profileExecution && compatibility?.offline?.(goal) === true;
  const missingTest = async (goal, context) => !profileExecution && compatibility?.requiresTest?.(goal) === true &&
    (!independent || independent.ready && !(await independent.ready(goal, context?.signal)));
  const enrolled = goal => independent && (!independent.applies || independent.applies(goal));
  const unavailable = async reason => {
    const status = await budgetStatus().catch(() => null);
    const Reason = !status || status.PolicyMismatch ? 'BUDGET_SOURCE_UNVERIFIED' :
      status.RemainingWorkerRuns === 0 ? 'BUDGET_WORKER_RUN_CAP' : reason;
    return { Allowed: false, State: Reason === reason ? 'WAITING_PROVIDER' : 'WAITING_OWNER', Reason };
  };
  return {
    async admit(goal, context) {
      if (!profileExecution && compatibility?.calibration?.(goal) === true) return { Allowed: false, State: 'WAITING_OWNER', Reason: 'CALIBRATION_ROUTE_NOT_ENROLLED' };
      if (offline(goal) && repositoryHealth) return repositoryHealth.admit(goal, context);
      if (offline(goal)) return unavailable('PROJECT_OFFLINE_EXECUTOR_REQUIRED');
      if (await missingTest(goal, context)) return unavailable('INDEPENDENT_TEST_EXECUTOR_REQUIRED');
      if (!profileExecution && local?.applies(goal)) return local.admit(goal, context);
      if (goal.Stage === 'VERIFYING') return enrolled(goal) ?
        independent.admit(goal, context) : unavailable('INDEPENDENT_TEST_EXECUTOR_REQUIRED');
      return models.admit(goal, context);
    },
    async execute(goal, context) {
      if (!profileExecution && compatibility?.calibration?.(goal) === true) throw new Error('CALIBRATION_ROUTE_NOT_ENROLLED');
      if (offline(goal) && repositoryHealth) return repositoryHealth.execute(goal, context);
      if (offline(goal)) throw new Error('PROJECT_OFFLINE_EXECUTOR_REQUIRED');
      if (await missingTest(goal, context)) throw new Error('INDEPENDENT_TEST_EXECUTOR_REQUIRED');
      if (!profileExecution && local?.applies(goal)) {
        try { return await local.execute(goal, context); }
        catch (error) {
          console.error(JSON.stringify({ DeterministicWorker: 'HOLD',
            Reason: /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'V3_DETERMINISTIC_EXECUTION_FAILED' }));
          throw error;
        }
      }
      if (goal.Stage === 'VERIFYING') {
        if (!enrolled(goal) || goal.Lease?.Mode !== 'DETERMINISTIC' || goal.Lease.AdapterID !== 'local-deterministic') {
          throw new Error('INDEPENDENT_TEST_EXECUTOR_REQUIRED');
        }
        return independent.execute(goal, context);
      }
      return models.execute(goal, context);
    }
  };
}
