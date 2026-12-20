// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { activityText, sanitizedLine } from './mission-activity.js';

export function missionReport(state, tests = new Map()) {
  const tasks = state.Tasks ?? [];
  const workers = tasks.filter(task => task.Kind !== 'integration');
  const integration = tasks.find(task => task.Kind === 'integration');
  const outcome = state.ProductOutcome ?? integration?.ProductOutcome;
  const files = workers.flatMap(task => task.Artifacts ?? task.ResultArtifacts ?? [])
    .filter(file => typeof file === 'string').map(file => file.split(/[\\/]/u).at(-1));
  const completed = workers.filter(task => task.Status === 'SUCCESS').length;
  const verified = workers.filter(task => task.EvidenceSHA256 ?? task.VerifiedEvidence?.SHA256);
  const reasons = [...new Set([state.FailureReason,...tasks.map(task => task.FailureReason)].filter(Boolean))];
  const sentences = reasons.flatMap(reason => activityText(reason).split(/(?<=[.!?])\s+(?=[A-ZА-Я])/u));
  const warnings = sentences.filter(line => /unavailable|omit|incomplete|недоступ/iu.test(line));
  const ok = sentences.filter(line => /\bpassed\b|прошли/iu.test(line) && !/\b(?:no|none|not|zero|except|however|but)\b|fail|unavailable/iu.test(line));
  const errors = sentences.filter(line => !warnings.includes(line) && !ok.includes(line));
  const passed = [...tests.values()].filter(code => code === 0).length;
  const dependencies = (integration?.Dependencies ?? []).filter(id => tasks.find(task => task.TaskID === id)?.Status !== 'SUCCESS');
  return [
    ['MISSION', state.OriginalPrompt || state.Wish || 'Original request unavailable'],
    ['RESULT', [state.Status, files.length ? files.length + ' recorded artifacts (' + files.join(', ') + ')' : null].filter(Boolean).join(' · ')],
    ['OK', [completed + '/' + workers.length + ' Workers succeeded',...ok].join(' · ')],
    ['WARNING', warnings.join(' ') || (verified.length < workers.length ? 'Formal evidence incomplete' : !outcome ? 'Product acceptance unreported' : 'None recorded')],
    ['ERROR', errors.join(' ') || (state.Status === 'FAILED' ? reasons.join(' ') || 'Acceptance failed; reason unavailable' :
      tests.size > passed ? 'Failed test in journal' : 'None recorded')],
    ['RECOMMENDED NEXT ACTION', errors.length || warnings.length ? 'Review the reported mismatch and rerun the affected acceptance checks.' :
      state.Status === 'SUCCESS' ? 'Review delivered artifacts and verified checks.' : 'Review task evidence and unresolved dependencies.'],
    ['Test commands observed', tests.size ? passed + ' passed / ' + (tests.size - passed) + ' failed' : 'Unreported'],
    ['Formal task acceptance', workers.some(t=>t.AcceptedHead ?? t.VerifiedEvidence?.AcceptedHead) ?
      workers.filter(t=>t.AcceptedHead ?? t.VerifiedEvidence?.AcceptedHead).length + '/' + workers.length + ' recorded accepted commits' : 'Unreported'],
    ['Formal evidence', verified.length + '/' + workers.length + ' verified manifests'],
    ['Integration', [integration?.Status ?? 'Unreported',dependencies.length ? 'Open dependencies ' + dependencies.join(', ') : ''].filter(Boolean).join(' · ')],
    ['Product acceptance', outcome?.Status ?? 'Unreported'],
    ...(state.SupervisorExecutions ?? []).filter(t => t.RequestedModel).map(t => ['Supervisor: ' + t.RequestedModel,'requested']),
    ...workers.filter(t => t.Summary).map(t => ['Worker report ' + t.TaskID,t.Summary]),
    ...tasks.filter(t => t.FailureReason || dependencies.length && t.Status === 'SUCCESS' && t.Dependencies?.length === 0)
      .map(t => ['Task ' + t.TaskID,[t.Status,t.FailureReason,t.Dependencies?.length === 0 ? 'No dependencies' : null].filter(Boolean).join(' · ')]),
    ...reasons.map(reason => ['Controller verdict', reason]),
    ...verified.map(t => ['Evidence ' + t.TaskID, t.EvidenceSHA256 ?? t.VerifiedEvidence.SHA256]),
    ...(outcome?.Checks ?? []).map(check => ['Product check', typeof check === 'string' ? check : JSON.stringify(check)])
  ];
}

export function taskArtifacts(task) {
  const proof = task?.VerifiedEvidence;
  return [
    ['Commit', task?.AcceptedHead ?? proof?.AcceptedHead ?? 'Unreported'],
    ['Formal evidence', task?.EvidenceSHA256 ?? proof?.SHA256 ?? 'Unreported'],
    ...(task?.ResultArtifacts ?? task?.Artifacts ?? []).map(file => ['Artifact', file])
  ];
}

export function taskDiffLines(detail,task) {
  if (detail.PatchOffset > 0) return ['COMMITTED DIFF  ' + detail.Commit,...(detail.Patch ?? detail.Error ?? '').split(/\r?\n/u).map(sanitizedLine)];
  const lines = [ 'GIT STATUS  ' + (detail.Status || 'clean'), 'Branch  ' + (detail.Branch ?? 'Unreported'),
    'Commit  ' + (detail.Commit ?? task?.VerifiedEvidence?.AcceptedHead ?? 'Unreported'),
    'Task execution  ' + (task?.Status ?? 'UNKNOWN'),
    'Formal acceptance  ' + (task?.AcceptedHead ?? task?.VerifiedEvidence?.AcceptedHead ?? 'Unreported'),
    'Formal evidence  ' + (task?.EvidenceSHA256 ?? task?.VerifiedEvidence?.SHA256 ?? 'Unreported') ];
  if (detail.Commit) lines.push('COMMITTED FILES', detail.Files || detail.Error || 'No paths in recorded range');
  lines.push('STAGED DIFF',detail.Staged || 'none','UNSTAGED DIFF',detail.Unstaged || 'none');
  if (detail.Patch || detail.PatchCommand) lines.push('COMMITTED DIFF',detail.PatchCommand ?? '',detail.Patch ?? detail.Error);
  lines.push(...taskArtifacts(task).filter(([label]) => label === 'Artifact').map(row => row.join('  ')));
  return lines.flatMap(line => String(line).split(/\r?\n/u).map(sanitizedLine));
}

export function workerTimeline(tasks, observedAt, width) {
  const runs = tasks.flatMap(task => (task.Attempts?.length ? task.Attempts : [task]).map(attempt => ({
    worker:attempt.WorkerID ?? (attempt.ExecutionID === task.ExecutionID ? task.WorkerID : null),
    task:task.TaskID, deps:task.Dependencies ?? [], status:attempt.Status ?? task.Status,
    start:attempt.StartedAt, end:attempt.FinishedAt, attempt:attempt.Attempt,
    reason:attempt.Status === 'FAILED' ? attempt.TerminationReason ?? attempt.FailureReason : null
  })));
  const start = Math.min(...runs.map(run => Date.parse(run.start)).filter(Number.isFinite));
  const endAt = run => Date.parse(run.end ?? (run.status === 'RUNNING' ? observedAt : null));
  const end = Math.max(...runs.map(endAt).filter(Number.isFinite));
  const pos = time => Math.max(0,Math.min(width-1,Math.floor((time-start)/Math.max(1,end-start)*(width-1))));
  return runs.flatMap(run => {
    const from = Date.parse(run.start), to = endAt(run);
    const span = Number.isFinite(from) && Number.isFinite(to) && to >= from ?
      '·'.repeat(pos(from)) + '━'.repeat(pos(to)-pos(from)+1) : 'Interval unreported';
    return [[run.status,[run.worker == null ? 'Unassigned' : String(run.worker),run.task,run.attempt == null ? null : 'attempt ' + run.attempt,run.status,run.reason].filter(Boolean).join(' · ')],
      [run.status,span],['META',[run.start ?? '?',run.end ?? (run.status === 'RUNNING' ? 'running at observation' : '?')].join(' → ')],
      ['META','Dependencies  ' + (run.deps.join(', ') || 'None recorded')]];
  });
}

// Goal reports use sealed independent evidence and never infer acceptance from task prose.
export { goalResult, renderGoalResult, exportGoalResult, goalResultSchema } from './goal-result.js';
