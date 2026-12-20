// SPDX-License-Identifier: MIT

export function modelBrokerClient({ rpc, evidence, account, executionOnly = false }) {
  const operations = Object.fromEntries(['createSession', 'startExecution', 'interruptExecution',
    'collectEvidence', 'getUsage', 'closeSession'].map(action => [action, async (request, context) => {
    const reply = await rpc(action, { Request:request, Binding:context.worker }, context.signal);
    if (executionOnly && reply?.Status === 'HOLD' &&
        ['CODEX_PROVIDER_RATE_LIMITED','CODEX_PROVIDER_REQUEST_FAILED'].includes(reply.Reason)) throw Error(reply.Reason);
    return reply;
  }]));
  return { evidence, operations, account,
    authorize: (goal, { signal }) => rpc('authorize', { GoalID: goal.GoalID, Stage: goal.Stage,
      ProjectID: goal.ProjectID, RegistrationSHA256: goal.RegistrationSHA256, TaskID: goal.Lease?.TaskID }, signal),
    async withWorker(goal, grant, { signal }, run) {
      const scope = { Lease: goal.Lease, GoalID: goal.GoalID, Grant: grant };
      const binding = await rpc('acquire', scope, signal);
      if (binding?.Status === 'HOLD') throw new Error('MODEL_WORKER_ACQUISITION_HELD');
      try {
        return await run({ binding,
          inspectWorker: (Binding, context) => rpc('inspect', { ...scope, Binding }, context.signal),
          verify: ({ request, evidence, signal }) => rpc('verify', { ...scope, Request: request, Evidence: evidence }, signal)
        });
      } finally {
        const outcome = await rpc('release', scope, AbortSignal.timeout(5000));
        if (outcome?.Empty !== true) throw new Error('MODEL_WORKER_RELEASE_UNCERTAIN');
      }
    }
  };
}
