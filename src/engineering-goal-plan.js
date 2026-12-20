// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { checkPlan } from './mission-supervisor.js';

const taskKeys = new Set(['TaskID', 'Title', 'Description', 'Kind', 'Dependencies', 'ParentTaskID', 'Acceptance', 'CriterionIDs']);
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const within = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
const phases = ['RUNNING', 'VERIFYING', 'REVIEWING'];
const stageFor = task => task.Kind === 'test' ? 'VERIFYING' : task.Kind === 'review' ? 'REVIEWING' : 'RUNNING';
export const goalCriterionStage = criterion => criterion.Kind === 'TEST' ? 'VERIFYING' : 'REVIEWING';
const binding = 'MISSION_TASKS_V1';

export function goalMissionPlan(goal, taskProposals) {
  const criteria = new Set(goal.AcceptanceCriteria.map(row => row.ID));
  if (!Array.isArray(taskProposals) || taskProposals.length > 12 || taskProposals.some(task =>
    !task || Object.keys(task).some(key => !taskKeys.has(key)) ||
    typeof task.TaskID !== 'string' || !identifier.test(task.TaskID) || !within(task.Title, 160) || !within(task.Description, 2000) ||
    !Array.isArray(task.Dependencies) || task.Dependencies.length > 12 ||
    !task.Dependencies.every(id => typeof id === 'string' && identifier.test(id)) ||
    task.ParentTaskID != null && !identifier.test(String(task.ParentTaskID)) ||
    !Array.isArray(task.CriterionIDs) || !task.CriterionIDs.length || task.CriterionIDs.some(id => !criteria.has(id)) ||
    !Array.isArray(task.Acceptance?.artifacts) || task.Acceptance.artifacts.length > 20 ||
    task.Acceptance.artifacts.some(path => typeof path !== 'string' || path.length > 240 ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(path) || path.split('/').some(part => part === '..' || part === '')) ||
    !Array.isArray(task.Acceptance?.tests) || task.Acceptance.tests.length > 20
  )) throw new Error('GOAL_MISSION_PLAN_INVALID');
  checkPlan(taskProposals, { maxTasks: 12, maxDepth: 3, contract: true });
  const covered = new Set(taskProposals.flatMap(task => task.CriterionIDs));
  if ([...criteria].some(id => !covered.has(id))) throw new Error('GOAL_MISSION_PLAN_CRITERION_MISSING');
  const Tasks = taskProposals.map(task => ({
    TaskID: task.TaskID, Title: task.Title, Description: task.Description, Kind: task.Kind,
    Dependencies: [...task.Dependencies].sort(), ParentTaskID: task.ParentTaskID ?? null,
    Acceptance: task.Acceptance, CriterionIDs: [...new Set(task.CriterionIDs)].sort()
  }));
  return { GoalID: goal.GoalID, PlanSHA256: createHash('sha256').update(JSON.stringify(Tasks)).digest('hex'),
    Validation: 'STRUCTURAL', Tasks };
}

export function bindGoalMissionPlan(goal, proposals) {
  const plan = goalMissionPlan(goal, proposals);
  const byID = new Map(plan.Tasks.map(task => [task.TaskID, task]));
  if (phases.some(phase => !plan.Tasks.some(task => stageFor(task) === phase)) || plan.Tasks.some(task =>
    task.Dependencies.some(id => phases.indexOf(stageFor(byID.get(id))) > phases.indexOf(stageFor(task))))) {
    throw new Error('GOAL_MISSION_PLAN_PHASE_ORDER');
  }
  const taskCovers = (task, criterion) => stageFor(task) === goalCriterionStage(criterion) && task.CriterionIDs.includes(criterion.ID);
  if (goal.AcceptanceCriteria.some(criterion => !plan.Tasks.some(task => taskCovers(task, criterion))) ||
      plan.Tasks.some(task => stageFor(task) !== 'RUNNING' && !goal.AcceptanceCriteria.some(criterion => taskCovers(task, criterion)))) {
    throw new Error('GOAL_MISSION_PLAN_CRITERION_PHASE');
  }
  return { ...plan, Binding: binding };
}

export function nextGoalMissionTask(plan, receipts = []) {
  if (plan?.Binding !== binding) return null;
  const completed = new Set(receipts.filter(row => row.PlanSHA256 === plan.PlanSHA256).map(row => row.TaskID));
  const remaining = plan.Tasks.filter(task => !completed.has(task.TaskID));
  if (!remaining.length) return null;
  const Stage = phases.find(phase => remaining.some(task => stageFor(task) === phase));
  const task = remaining.find(row => stageFor(row) === Stage && row.Dependencies.every(id => completed.has(id)));
  if (!task) throw new Error('GOAL_MISSION_PLAN_TASK_BLOCKED');
  return { Stage, TaskID: task.TaskID, CriterionIDs: task.CriterionIDs };
}
