// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { fieldParts, plainText, separatorPart, statePart, textPart } from './mission-tui-theme.js';

const localRuntimes = new Set(['LOCAL', 'MOCK', 'OFFLINE', 'IN_PROCESS']);
const externalRuntimes = new Set(['DIRECTAPI', 'CODEXCLI', 'KIMICLI', 'GIGACHAT']);
const unique = (values) => [...new Set(values.filter(Boolean))];

export const executionBoundary = (runtime) => {
  const value = String(runtime ?? 'UNKNOWN').toUpperCase();
  if (localRuntimes.has(value)) return 'LOCAL_PROCESS';
  if (externalRuntimes.has(value)) return 'EXTERNAL_PROVIDER';
  return 'UNKNOWN';
};

export const missionDataFlow = ({ mission = null, profiles = [] } = {}) => {
  if (!mission?.MissionID) return Object.freeze({ Known: false, Reason: 'MISSION_NOT_SELECTED',
    Routes: [], DataClasses: [], Filters: [] });
  const catalog = new Map((profiles ?? []).map((profile) => [profile.ProfileID, profile]));
  const attempts = [
    ...(mission.SupervisorExecutions ?? []).map((attempt) => ({ ...attempt, TaskID: null, Role: 'SUPERVISOR' })),
    ...(mission.Tasks ?? []).flatMap((task) => (task.Attempts ?? []).map((attempt) =>
      ({ ...attempt, TaskID: task.TaskID, AssignedProfileID: task.AssignedProfileID, Role: 'WORKER' })))
  ];
  const routeMap = new Map();
  for (const attempt of attempts) {
    const profileID = attempt.ProfileID ?? attempt.AssignedProfileID ?? null;
    const profile = profileID ? catalog.get(profileID) : null;
    const provider = attempt.Provider ?? profile?.Provider ?? 'UNKNOWN';
    const runtime = attempt.Runtime ?? profile?.Runtime ?? 'UNKNOWN';
    const boundary = executionBoundary(runtime);
    const key = JSON.stringify([profileID, provider, runtime, boundary, attempt.Role]);
    const current = routeMap.get(key) ?? { ProfileID: profileID, Provider: provider, Runtime: runtime,
      Execution: boundary, Role: attempt.Role, Executions: 0, Retention: 'UNKNOWN', RequestedModels: [] };
    current.Executions += 1;
    current.RequestedModels = unique([...current.RequestedModels, attempt.RequestedModel ?? null]);
    routeMap.set(key, current);
  }
  const Routes = [...routeMap.values()].sort((left, right) =>
    left.Role.localeCompare(right.Role) || String(left.ProfileID).localeCompare(String(right.ProfileID)));
  const tasks = mission.Tasks ?? [];
  const DataClasses = unique([
    mission.Wish || mission.OriginalPrompt ? 'OWNER_PROMPT' : null,
    tasks.some((task) => task.SourcePaths?.length) ? 'REPOSITORY_SOURCE' : null,
    attempts.length ? 'AGENT_OUTPUT' : null,
    tasks.some((task) => task.LogPath) ? 'TASK_LOGS' : null,
    tasks.some((task) => task.ResultArtifacts?.length) ? 'ARTIFACTS' : null,
    tasks.some((task) => task.GitWorktree) ? 'WORKTREE_METADATA' : null
  ]);
  const Filters = ['CREDENTIAL_PATH_EXCLUSION', 'SECRET_VALUE_FILTER'];
  return Object.freeze({ Known: true, MissionID: mission.MissionID, ProjectID: mission.ProjectID ?? null,
    Routes: Routes.length ? Routes : [{ ProfileID: null, Provider: 'UNKNOWN', Runtime: 'UNKNOWN',
      Execution: 'UNKNOWN', Role: 'UNKNOWN', Executions: 0, Retention: 'UNKNOWN', RequestedModels: [] }],
    DataClasses, Filters,
    Unresolved: [
      ...(Routes.some((route) => route.Execution !== 'LOCAL_PROCESS') ? ['PROVIDER_RETENTION_UNKNOWN'] : []),
      ...(Routes.some((route) => route.Execution === 'UNKNOWN') ? ['EXECUTION_BOUNDARY_UNKNOWN'] : []),
      ...(!Routes.length ? ['NO_EXECUTION_RECORDED'] : [])
    ] });
};

export const dataFlowLines = (flow, { formatParts = plainText } = {}) => {
  if (!flow?.Known) return [formatParts([statePart('DATA FLOW UNKNOWN', 'UNKNOWN'), separatorPart(' · '),
    textPart(flow?.Reason ?? 'NO_MISSION')])];
  const routes = flow.Routes.map((route) => formatParts([
    statePart(route.Execution, route.Execution === 'LOCAL_PROCESS' ? 'success' :
      route.Execution === 'UNKNOWN' ? 'warning' : 'warning'),
    textPart(` ${route.ProfileID ?? 'profile?'} `), separatorPart('/'), textPart(` ${route.Provider}/${route.Runtime} `),
    separatorPart('·'), textPart(` retention ${route.Retention}`)
  ]));
  return [
    ...routes,
    formatParts(fieldParts('Data classes', statePart(flow.DataClasses.join(', ') || 'UNKNOWN'), ': ')),
    formatParts(fieldParts('Filters', statePart(flow.Filters.join(', ')), ': ')),
    formatParts(fieldParts('Unresolved', statePart(flow.Unresolved.join(', ') || 'none'), ': ')),
    formatParts([statePart('No legal-compliance conclusion is implied.', 'UNKNOWN')])
  ];
};
