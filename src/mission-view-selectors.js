// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { displayValue, Known, NotApplicable, NotConfigured, numberValue, Unknown } from './mission-display-value.js';
import { projectHeaderParts, resolveProjectContext } from './mission-project-context.js';
import { missionWorkspaceDetails } from './mission-workspace.js';

import { clipParts, fieldParts, plainText, separatorPart, statePart, textPart, textWidth } from './mission-tui-theme.js';

const statesOf = (states) => states instanceof Map ? [...states.values()] : [...(states ?? [])];
const knownCount = (value) => numberValue(value, 'COUNTER_UNAVAILABLE');
const ratio = (used, limit) => {
  if (used.Kind !== 'Known') return Unknown('USAGE_UNAVAILABLE');
  if (limit.Kind === 'Known') return Known(`${used.Value}/${limit.Value}`);
  if (limit.Kind === 'NotConfigured') return Known(`${used.Value}/no limit`);
  return Unknown('LIMIT_UNAVAILABLE');
};

export const selectHeader = (snapshot = {}, clientContext = null, requestedWidth = 100) => {
  const { current = null, activeProject = null, projects = [], sidebarProject = null,
    width = 100 } = clientContext === null ? snapshot : {
    current: clientContext.current ?? snapshot.Projects?.find((item) => item.ProjectID === clientContext.projectID) ?? null,
    projects: snapshot.Projects ?? [], sidebarProject: clientContext.sidebarProject ?? null,
    width: requestedWidth };
  const context = resolveProjectContext({ current, activeProject, projects, sidebarProject });
  const Parts = projectHeaderParts(context, width);
  return Object.freeze({ Context: context, Text: plainText(Parts), Parts });
};

export const selectMissionCard = (snapshot = {}, selectedMissionID = undefined, clientContext = {}) => {
  const options = selectedMissionID === undefined ? snapshot : {
    mission: snapshot.MissionStates?.find((item) => item.MissionID === selectedMissionID) ?? null,
    project: snapshot.Projects?.find((item) => item.ProjectID === snapshot.ProjectID) ?? null,
    originalPrompt: snapshot.History?.find((item) => item.PromptID ===
      snapshot.MissionStates?.find((state) => state.MissionID === selectedMissionID)?.PromptID)?.OriginalPrompt ?? null,
    ...clientContext };
  const { mission = null, project = null, originalPrompt = null, tab = 'OVERVIEW', profiles = [],
  events = [], messages = [], diff = null, selectedExecution = 0, spinner = 0, connected = true, formatParts, timeZone,
  now = mission?.StartedAt ?? mission?.CreatedAt ?? '1970-01-01T00:00:00.000Z' } = options;
  const tasks = mission?.Tasks ?? [];
  const integration = tasks.filter((task) => task.Kind === 'integration');
  const integrationValue = !mission ? Unknown('MISSION_NOT_SELECTED') : integration.length ?
    Known(integration.map((task) => task.Status).join(', ')) : NotApplicable;
  const workers = mission ? Known(new Set(tasks.map((task) => task.WorkerID).filter(Boolean)).size) :
    Unknown('MISSION_NOT_SELECTED');
  return Object.freeze({ MissionID: mission?.MissionID ?? null, Status: mission ? Known(mission.Status) :
    Unknown('MISSION_NOT_SELECTED'), Prompt: originalPrompt, TaskCount: tasks.length,
    Workers: workers, Integration: integrationValue,
    Lines: missionWorkspaceDetails({ mission, project, originalPrompt, tab, profiles, events, messages, diff,
      selectedExecution, spinner, connected, now, formatParts, timeZone }) });
};

const inventory = (team) => {
  if (!team || !Array.isArray(team.workers)) return { value: Unknown('AI_TEAM_NOT_LOADED'), profiles: [] };
  const profiles = team.workers;
  const readiness = (profile) => profile.ConfiguredAvailability !== undefined ? profile.Availability :
    profile.Enabled === false || profile.Disabled === true ? 'DISABLED' :
    profile.Eligible === false || profile.AuthStatus && profile.AuthStatus !== 'CONFIRMED' &&
    !['UNKNOWN', 'UNVERIFIED'].includes(profile.AuthStatus) ||
    profile.Availability && profile.Availability !== 'AVAILABLE' &&
    !['UNKNOWN', 'UNVERIFIED'].includes(profile.Availability) ? 'BLOCKED' :
      profile.Eligible === true && profile.AuthStatus !== 'REJECTED' &&
      profile.Availability !== 'UNAVAILABLE' ? 'READY' : 'UNKNOWN';
  const ready = profiles.filter((profile) => readiness(profile) === 'READY').length;
  const blocked = profiles.filter((profile) => readiness(profile) === 'BLOCKED').length;
  const disabled = profiles.filter((profile) => readiness(profile) === 'DISABLED').length;
  const tiers = { L1: 0, L2: 0, L3: 0, UNRATED: 0, PROVISIONAL: 0 };
  for (const profile of profiles) {
    const tier = profile.Rating === 'PROVISIONAL' ? 'PROVISIONAL' : profile.BenchmarkStatus === 'VERIFIED' &&
      ['L1', 'L2', 'L3'].includes(profile.ConfirmedTier) ? profile.ConfirmedTier : 'UNRATED';
    tiers[tier] += 1;
  }
  return { value: Known({ Total: profiles.length, Ready: ready, Blocked: blocked, Disabled: disabled,
    Unknown: Math.max(0, profiles.length - ready - blocked - disabled), ...tiers }), profiles };
};

const supervisor = (team) => {
  const primary = team?.primary;
  if (!primary) return Unknown('SUPERVISOR_NOT_CONFIGURED');
  return Known({ ID: primary.ProfileID, Runtime: primary.Runtime ?? null, Model: primary.ModelID ?? null,
    Readiness: primary.ConfiguredAvailability !== undefined ? primary.Availability :
      primary.Eligible === true ? 'READY' : primary.Eligible === false ? 'BLOCKED' : 'UNKNOWN',
    Benchmark: primary.Rating ?? primary.BenchmarkStatus ?? 'UNKNOWN', Tier: primary.ConfirmedTier ?? null });
};

const apiQuota = (quota) => {
  if (!quota) return { Requests: Unknown('QUOTA_NOT_REPORTED'), Limit: Unknown('QUOTA_NOT_REPORTED'),
    Usage: Unknown('QUOTA_NOT_REPORTED'), Tokens: Unknown('TOKEN_USAGE_NOT_REPORTED') };
  const requests = numberValue(quota.DirectApiRequests, 'DIRECT_API_COUNTER_UNAVAILABLE');
  const limit = quota.MaxDirectApiRequests === null ? NotConfigured : numberValue(quota.MaxDirectApiRequests);
  const usage = ratio(requests, limit);
  const tokens = quota.TokenUsage && typeof quota.TokenUsage === 'object' ?
    Known(`${quota.TokenUsage.input_tokens ?? 'UNKNOWN'} in / ${quota.TokenUsage.output_tokens ?? 'UNKNOWN'} out`) :
    Unknown('TOKEN_USAGE_NOT_REPORTED');
  return { Requests: requests, Limit: limit, Usage: usage, Tokens: tokens };
};

const budgetValue = (quota) => {
  const ledger = quota?.BudgetLedger;
  if (!ledger) return Unknown('BUDGET_NOT_REPORTED');
  if (ledger.Budget === 'NOT_CONFIGURED') return Known('B:NOT CONFIGURED');
  const available = ledger.Global?.Available?.Cost;
  const left = available === undefined || available === 'NOT_CONFIGURED' ? null : available;
  if (ledger.SubscriptionCostStatus === 'UNKNOWN') {
    return Known('B:' + ledger.Budget + ' ' + (ledger.RemainingWorkerRuns ?? '?') + ' runs left');
  }
  const unknown = ledger.UnknownExposure ? ` !${ledger.UnknownExposure}` : '';
  return Known(`B:${ledger.Budget}${ledger.EstimatedCost === undefined ? '' : ` ${ledger.EstimatedCost}${left ? `/${left}` : ''}`}${unknown}`);
};
const row = (prefix, segments, width) => {
  const parts = [...prefix];
  let used = textWidth(plainText(prefix));
  for (const segment of segments) {
    const size = textWidth(plainText(segment)) + 3;
    if (used + size <= width) {
      parts.push(separatorPart(), ...segment);
      used += size;
    }
  }
  return clipParts(parts, width);
};

const tally = (first, second) => [statePart(first), separatorPart('/'), statePart(second)];
const valueParts = (value) => statePart(displayValue(value),
  value.Kind === 'NotConfigured' ? 'NOT CONFIGURED' : displayValue(value));

export const selectStatusBar = (snapshot = {}, clientContext = null, requestedWidth = 100, now = null) => {
  let { status = {}, team = null, connected = true, width = 100,
    spinner = 0, mode = 'MISSION', inputMode = null, recipient = null, viewAgent = null } =
    clientContext === null ? snapshot : { status: snapshot.Status, team: snapshot.AiTeam,
      connected: clientContext.connected ?? true, width: requestedWidth, spinner: clientContext.spinner ?? 0,
      mode: clientContext.mode ?? 'MISSION', inputMode: clientContext.inputMode ?? null,
      recipient: clientContext.recipient ?? null, viewAgent: clientContext.viewAgent ?? null };
  void now;
  status ??= {};
  const activeMissions = knownCount(status.ActiveMissions?.length);
  const queuedMissions = knownCount(status.QueuedMissions?.length);
  const runningProcesses = numberValue(status.RunningProcesses, 'WORKER_COUNT_NOT_REPORTED');
  const maxWorkers = status.PoolSize === null || status.MaxWorkers === null ? NotConfigured :
    numberValue(status.PoolSize ?? status.MaxWorkers, 'WORKER_LIMIT_NOT_REPORTED');
  const reservedSlots = numberValue(status.ReservedSlots, 'RESERVED_SLOTS_NOT_REPORTED');
  const runningTasks = numberValue(status.RunningTasks, 'RUNNING_TASK_COUNTER_NOT_REPORTED');
  const queuedTasks = numberValue(status.QueuedTasks, 'QUEUED_TASK_COUNTER_NOT_REPORTED');
  const workers = ratio(runningProcesses, maxWorkers);
  const pool = inventory(team);
  const primary = supervisor(team);
  const api = apiQuota(status.Quota);
  const budget = budgetValue(status.Quota);
  const domain = status.Quota?.BudgetLedger?.SecurityDomain ?? null;
  const domainText = domain ? fieldParts('Domain', statePart(domain), ':') : null;
  const ledger = status.Quota?.BudgetLedger;
  const missionBudget = ledger?.MissionBudgets?.[status.ActiveMissions?.[0]] ?? snapshot.MissionStates?.find((mission) =>
    mission.MissionID === status.ActiveMissions?.[0])?.MissionBudget;
  const limit = missionBudget ? missionBudget.LimitUSD : ledger?.DefaultMissionBudgetUSD ?? status.Quota?.DefaultMissionBudgetUSD;
  const admission = (clientContext ?? snapshot).admission ??
    (ledger?.Budget === 'NOT_CONFIGURED' ? 'NOT_CONFIGURED' : connected ? 'PENDING' : 'UNKNOWN');
  const budgetText = fieldParts('Budget', limit != null && Number.isFinite(Number(limit)) ?
    '$' + Number(limit).toFixed(2) : statePart('NOT SET'));
  const admissionText = fieldParts('Admission', statePart(String(admission).replaceAll('_', ' ')));
  const exposure = ledger?.UnknownExposure > 0 ? fieldParts('Exposure', statePart('!' + ledger.UnknownExposure)) : null;
  const attention = Boolean(team?.primaryError || status.RecoveryRequired || status.HeldQueuedMissions?.length ||
    status.ShuttingDown);
  const runtime = !connected ? 'OFFLINE' : attention ? 'ATTENTION' :
    activeMissions.Kind === 'Known' && activeMissions.Value > 0 ? 'RUNNING' :
      activeMissions.Kind === 'Known' ? 'IDLE' : 'UNKNOWN';
  const state = runtime === 'RUNNING' ? 'WORKING' : runtime;
  const indicator = runtime === 'RUNNING' ? ['◐', '◓', '◑', '◒'][spinner % 4] : runtime === 'OFFLINE' ? '×' :
    ['DEGRADED', 'ATTENTION'].includes(runtime) ? '!' : '○';
  const workerText = workers.Kind === 'Known' ?
    (maxWorkers.Kind === 'NotConfigured' ?
      [textPart(runningProcesses.Value), separatorPart('/'), statePart('no limit', 'NOT CONFIGURED')] :
      tally(runningProcesses.Value, maxWorkers.Value)) :
    maxWorkers.Kind === 'Known' ? tally('?', maxWorkers.Value) : [statePart('?')];
  const activeText = displayValue(activeMissions);
  const queuedText = displayValue(queuedMissions);
  const runningText = displayValue(runningTasks);
  const queuedTaskText = displayValue(queuedTasks);
  const compact = width < 100;
  const firstParts = row([statePart(`${indicator} ${runtime}`, runtime), separatorPart(),
    ...fieldParts(compact ? 'C' : 'Ctl', statePart(connected ? (compact ? 'ON' : 'ONLINE') :
      (compact ? 'OFF' : 'OFFLINE')), ':')], compact ? [
    fieldParts('W', workerText, ':'), fieldParts('M', tally(activeText, queuedText), ':'),
    fieldParts('T', tally(runningText, queuedTaskText), ':'), fieldParts('Slots', valueParts(reservedSlots), ':')
  ] : [
    fieldParts('Workers', workerText),
    fieldParts('Missions', [statePart(activeText), textPart(' active ', 'label'), statePart(queuedText), textPart(' queued', 'label')]),
    fieldParts('Tasks', [statePart(runningText), textPart(' running ', 'label'), statePart(queuedTaskText), textPart(' queued', 'label')]),
    fieldParts('Reserved', valueParts(reservedSlots))
  ], width);
  const recipients = inputMode === 'AGENT' ? [recipient] : recipient ?? [];
  const modeParts = inputMode === 'AGENT' || inputMode === 'BROADCAST' ?
    [textPart(inputMode === 'AGENT' ? 'MISSION' : 'BROADCAST'), separatorPart(' → '),
      ...recipients.flatMap((entry, index) => [...(index ? [separatorPart(', ')] : []),
        entry ? textPart(entry, 'identifier') : statePart('SELECT AGENT', 'UNKNOWN')])] : [textPart(mode)];
  const counts = pool.value.Value;
  const poolText = fieldParts('Pool', counts ?
    [textPart(counts.Total), textPart(' '), statePart('ready'), textPart(` ${counts.Ready} `),
      statePart('blocked'), textPart(` ${counts.Blocked} `), textPart('disabled', 'label'), textPart(` ${counts.Disabled}`)] :
    valueParts(pool.value));
  const tierText = counts ? [...fieldParts('L1', counts.L1, ':'), textPart(' '),
    ...fieldParts('L2', counts.L2, ':'), textPart(' '), ...fieldParts('L3', counts.L3, ':'), textPart(' '),
    statePart('UNRATED'), separatorPart(':'), textPart(counts.UNRATED),
    ...(counts.PROVISIONAL ? [textPart(' '), statePart('PROVISIONAL'), separatorPart(':'), textPart(counts.PROVISIONAL)] : [])] :
    fieldParts('Confirmed', statePart('UNKNOWN'));
  const supervisorText = fieldParts('Supervisor', primary.Kind === 'Known' ?
    [textPart(primary.Value.ID, 'identifier'), textPart(' '), statePart(primary.Value.Readiness),
      textPart(' '), statePart(primary.Value.Benchmark)] : valueParts(primary));
  const viewText = viewAgent ? fieldParts('VIEW', textPart(viewAgent, 'identifier'), ':') : null;
  const apiText = fieldParts('API', valueParts(api.Usage));
  const optional = width >= 160 ? [budgetText, admissionText, exposure, viewText, domainText, supervisorText, tierText, poolText, apiText, fieldParts('Tokens', valueParts(api.Tokens))] :
    width >= 120 ? [budgetText, admissionText, exposure, viewText, supervisorText, poolText, apiText, tierText] :
      width >= 100 ? [budgetText, admissionText, exposure, viewText, supervisorText, poolText, apiText] :
        [budgetText, admissionText, viewText, fieldParts('SUP', primary.Kind === 'Known' ? textPart(primary.Value.ID, 'identifier') :
          statePart('UNKNOWN'), ':'), poolText, fieldParts('API', valueParts(api.Usage), ':')];
  const secondParts = row(clipParts(modeParts, Math.max(8, Math.floor(width / 3))), optional.filter(Boolean), width);
  const first = plainText(firstParts);
  const second = plainText(secondParts);
  return Object.freeze({ Runtime: runtime, Controller: connected ? Known('ONLINE') : Known('OFFLINE'),
    ActiveMissions: activeMissions, QueuedMissions: queuedMissions, RunningProcesses: runningProcesses,
    ReservedSlots: reservedSlots,
    MaxWorkers: maxWorkers, Workers: workers, RunningTasks: runningTasks, QueuedTasks: queuedTasks,
    Pool: pool.value, Supervisor: primary, Api: api, Budget: budget, Domain: domain,
    Rows: Object.freeze([first, second]), RowParts: Object.freeze([firstParts, secondParts]),
    state, first, second });
};

export const globalRuntimeStatus = ({ status = {}, states = new Map(), project = null, selectedMission = null,
  team = null, connected = true, now = new Date().toISOString(), width = 100, spinner = 0,
  viewAgent = null, mode = 'MISSION', inputMode = null, recipient = null } = {}) => {
  const values = statesOf(states);
  const tasks = values.filter((mission) => (status.ActiveMissions ?? []).includes(mission.MissionID)).flatMap((mission) => mission.Tasks ?? []);
  const derivedStatus = { ...status,
    RunningTasks: status.RunningTasks ?? tasks.filter((task) => ['CLAIMED', 'RUNNING', 'REVIEW', 'INTEGRATION'].includes(task.Status)).length,
    QueuedTasks: status.QueuedTasks ?? tasks.filter((task) => task.Status === 'PLANNED').length };
  const view = selectStatusBar({ status: derivedStatus, states, team, connected, width, spinner, mode, inputMode,
    recipient, viewAgent });
  const running = view.RunningTasks.Kind === 'Known' ? view.RunningTasks.Value : 0;
  const queued = (view.QueuedTasks.Kind === 'Known' ? view.QueuedTasks.Value : 0) +
    (view.QueuedMissions.Kind === 'Known' ? view.QueuedMissions.Value : 0);
  const distribution = { L1: view.Pool.Value?.L1 ?? 'UNKNOWN', L2: view.Pool.Value?.L2 ?? 'UNKNOWN',
    L3: view.Pool.Value?.L3 ?? 'UNKNOWN' };
  const worktrees = new Set(tasks.map((task) => task.GitWorktree).filter(Boolean)).size;
  const activeProfiles = [...new Set(tasks.filter((task) => task.Status === 'RUNNING').map((task) => task.AssignedProfileID).filter(Boolean))];
  return { ...view, elapsed: 'UNKNOWN', running, queued, distribution, worktrees,
    api: displayValue(view.Api.Usage), activeProfiles, project, selectedMission, now, missionID: null };
};

export const statusDetails = (view, context = null, format = plainText) => {
  const fields = (...items) => format(items.flatMap(([label, value], index) =>
    [...(index ? [separatorPart('  ')] : []), ...fieldParts(label, value, ': ')]));
  const heading = (title) => format([textPart(title, 'label')]);
  const { Supervisor, Pool, Api } = view;
  const counts = Pool.Value;
  const supervisor = Supervisor.Kind === 'Known' ? [
    textPart(Supervisor.Value.ID, 'identifier'), textPart(' '), statePart(Supervisor.Value.Readiness),
    textPart(' '), statePart(Supervisor.Value.Benchmark)
  ] : [valueParts(Supervisor)];
  const workers = counts ? [
    textPart(counts.Total), textPart(' total, ', 'label'), textPart(counts.Ready), statePart(' READY', 'READY'),
    separatorPart(', '), textPart(counts.Blocked), statePart(' BLOCKED', 'BLOCKED'),
    separatorPart(', '), textPart(counts.Disabled), textPart(' DISABLED', 'label'),
    separatorPart(', '), textPart(counts.Unknown), statePart(' UNKNOWN', 'UNKNOWN'),
    separatorPart(', '), ...fieldParts('L1', counts.L1, ':'), textPart(' '),
    ...fieldParts('L2', counts.L2, ':'), textPart(' '), ...fieldParts('L3', counts.L3, ':'), textPart(' '),
    statePart('UNRATED'), separatorPart(':'), textPart(counts.UNRATED), textPart(' '),
    statePart('PROVISIONAL'), separatorPart(':'), textPart(counts.PROVISIONAL)
  ] : [valueParts(Pool)];
  return [
    heading('GLOBAL RUNTIME'), fields(['Runtime', statePart(view.Runtime)], ['Controller', valueParts(view.Controller)]),
    fields(['Missions', [valueParts(view.ActiveMissions), textPart(' active ', 'label'), separatorPart('/ '),
      valueParts(view.QueuedMissions), textPart(' queued', 'label')]], ['Workers', valueParts(view.Workers)]),
    fields(['Running tasks', valueParts(view.RunningTasks)], ['Queued tasks', valueParts(view.QueuedTasks)]),
    '', heading('WORKING MODE'), fields(['Supervisor', supervisor]), fields(['Worker pool', workers]),
    fields(['Direct API requests', valueParts(Api.Requests)], ['cap', valueParts(Api.Limit)]),
    fields(['Tokens', valueParts(Api.Tokens)]),
    ...(context ? ['', heading('PROJECT DETAILS'), fields(['ProjectID', textPart(context.projectID ?? 'none', 'muted')]),
      fields(['DisplayName', context.displayName ?? 'none']), fields(['Repository', statePart(context.repository ?? 'UNKNOWN')]),
      fields(['Root', context.root ? textPart(context.root, 'path') : statePart('UNKNOWN')]),
      fields(['Base branch', statePart(context.baseBranch ?? 'UNKNOWN')])] : [])
  ];
};
