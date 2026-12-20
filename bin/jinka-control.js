#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { readFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadJinkaConfig } from '../src/jinka-config.js';
import { jinkaApplication } from '../src/mission-app.js';
import { missionControllerClient } from '../src/mission-controller.js';
import { missionClientApplication, missionClientSession } from '../src/mission-client-app.js';
import { platformRuntime } from '../src/platform/index.js';
import { listOpenCodeModels } from '../src/platform/opencode.js';
import { providerReadiness } from '../src/platform/provider-readiness.js';
import { engineeringGoalCommand, engineeringGoalView } from '../src/engineering-goal-console.js';
import { buildIdentity, buildLabel } from '../src/build-identity.js';

export const capabilityReport = (config, runtime = platformRuntime(), discovery = {}) => {
  const providers = providerReadiness(config, {
    hasCommand: (name) => runtime.environment.has(name),
    store: runtime.secrets,
    models: discovery.models ?? (() => listOpenCodeModels())
  });
  return {
    Platform: runtime.platform,
    Architectures: ['windows-x64', 'ubuntu-x64', 'macos-arm64', 'macos-x64'],
    Containment: runtime.containment(),
    Services: runtime.services.capabilities(),
    Terminal: runtime.terminal,
    Providers: providers,
    Available: ['cli', 'tui', 'mcp-stdio', 'controller', 'project-registration', 'budget-ledger',
      'checkpoints', 'council', 'direct-api', 'read-only-workspace-inspection'],
    Limited: [runtime.platform === 'windows' ? 'process-containment:job-object'
      : 'process-containment:process-group'],
    Unavailable: ['automatic-provider-fallback', ...(runtime.platform === 'windows' ? [] :
      ['autonomous-worker:mandatory-process-isolation'])]
  };
};

export const control = async (argv, output = console.log, { cwd = process.cwd() } = {}) => {
  const args = [...argv];
  const json = args.includes('--json');
  if (json) args.splice(args.indexOf('--json'), 1);
  const option = (name, fallback) => {
    const index = args.indexOf(name);
    if (index < 0) return fallback;
    const value = args[index + 1];
    if (!value) throw new Error(`${name} requires a value`);
    args.splice(index, 2);
    return value;
  };
  if (args[0] === 'about' || args[0] === '--build-info' || args[0] === '--version') {
    output(json || args[0] === '--build-info' ? JSON.stringify(buildIdentity) : buildLabel());
    return buildIdentity;
  }
  const file = resolve(option('--config', 'config/jinka.json'));
  const requestedProject = option('--project', null);
  const editor = args[0] === 'mission' && args[1] === 'edit' ?
    { project: requestedProject, draft: option('--draft', 'current'), files: option('--files', undefined),
      threshold: option('--paste-threshold', 512) } : null;
  const missionOption = option('--mission', null);
  const config = await loadJinkaConfig(file);
  const [earlyGroup] = args;
  if (earlyGroup === 'capability' || earlyGroup === 'platform') {
    const report = capabilityReport(config);
    output(json ? JSON.stringify(report) : JSON.stringify(report, null, 2));
    return report;
  }
  const client = config.controller.enabled ? missionControllerClient(config, file) : null;
  const application = client ? missionClientApplication(client, config, { cwd }) :
    jinkaApplication(config, file, { commitments: config.commitments });
  const app = client ? application : missionClientSession(application, { cwd });
  try {
  if (editor) {
    if (!client || args.length !== 2) throw new Error('Use mission edit --project ID with the shared Controller');
    const { launchMissionEditor } = await import('../src/mission-editor-v2.js');
    const result = await launchMissionEditor(app, config, { ...editor, installation: file });
    output(JSON.stringify(result));
    return result;
  }
  if (!['engineering', 'goals'].includes(earlyGroup)) {
    if (requestedProject) await app.selectProject(requestedProject); else await app.restoreProject(cwd);
  }
  const selectedProject = (value) => value ?? app.projects.current()?.ProjectID;
  const [group, action, ...rest] = args;
  let result;
  if (group === 'budget' && ['usage','governance'].includes(action)) {
    if (!client || !missionOption) throw new Error('Select a shared Controller and --mission ID');
    if (action === 'usage' && !rest.length) result = client.request('budget_usage',{missionID:missionOption});
    else if (action === 'governance' && rest.length===2 && /^\d+$/u.test(rest[0])) {
      const policy=JSON.parse(await readFile(resolve(rest[1]),'utf8'));
      result=client.request('budget_governance_save',{missionID:missionOption,version:Number(rest[0]),policy});
    } else throw new Error('Use budget usage or budget governance CURRENT_VERSION POLICY.json');
  }
  else if (group === 'goals') result = engineeringGoalCommand(client ? app.goals : null, action, rest, requestedProject ?? undefined);
  else if (group === 'engineering') {
    if (!client || !requestedProject) throw new Error('Engineering backlog requires a shared Controller and --project');
    if (action === 'list' && rest.length <= 1) result = app.backlog.list(requestedProject, { offset: Number(rest[0] ?? 0) });
    else if (action === 'show' && rest.length === 1) result = app.backlog.show(requestedProject, rest[0]);
    else if (action === 'ingest' && rest.length === 1) {
      result = app.backlog.ingest(requestedProject, JSON.parse(await readFile(rest[0], 'utf8')));
    } else if (action === 'update' && rest.length === 2) {
      result = app.backlog.update(requestedProject, rest[0], JSON.parse(await readFile(rest[1], 'utf8')));
    } else throw new Error('Use engineering list [offset], show <itemID>, ingest <finding.json> or update <itemID> <update.json>');
  } else if (group === 'project' && action === 'list') result = app.projects.list();
  else if (group === 'project' && action === 'select') result = await app.selectProject(rest[0]);
  else if (group === 'project' && action === 'status') result = app.projects.status();
  else if (group === 'project' && action === 'register') {
    const project = JSON.parse(await readFile(resolve(rest[0]), 'utf8'));
    result = { ...(await app.registerProject(project)), Registered: true };
  } else if (group === 'memory' && action === 'list') result = await app.inspectProjectMemory(selectedProject());
  else if (group === 'memory' && action === 'search') {
    result = await app.retrieveProjectMemory(selectedProject(), { query: rest.join(' ') });
  } else if (group === 'memory' && ['record', 'amend'].includes(action)) {
    if (!client) throw new Error('Project memory changes require the shared Controller');
    const change = JSON.parse(await readFile(resolve(rest[0]), 'utf8'));
    const projectID = selectedProject();
    result = action === 'record' ? await app.recordProjectMemory(projectID, change) :
      await app.amendProjectMemory(projectID, change);
  } else if (group === 'mission' && action === 'create') {
    const prompt = rest.join(' ');
    const created = await app.submit(prompt, { projectID: selectedProject() });
    result = { MissionID: created.MissionID, PromptID: created.PromptID, ProjectID: created.ProjectID,
      Completion: await created.completion };
  } else if (group === 'mission' && action === 'status') result = await app.missionStatus(rest[0]);
  else if (group === 'mission' && action === 'query') result = await app.missionQuery(rest[0], selectedProject());
  else if (group === 'mission' && ['signal', 'cancel-signal', 'update'].includes(action)) {
    if (!client) throw new Error('Mission control updates require the shared Controller');
    const [missionID, operationID, typeOrTask, ...payload] = rest;
    const projectID = selectedProject();
    if (action === 'update') {
      const change = JSON.parse(payload.join(' ') || '{}');
      result = await app.missionUpdate(missionID, { ...change, projectID, updateID: operationID, type: typeOrTask });
    } else {
      result = await app.missionSignal(missionID, { projectID, messageID: operationID, taskID: typeOrTask,
        action: action === 'signal' ? 'send' : 'cancel', text: payload.join(' ') });
    }
  }
  else if (group === 'mission' && action === 'tree') result = await app.missionTree(rest[0], { color: !json });
  else if (group === 'mission' && action === 'pause') result = { Stopped: await app.scheduler.stop(rest[0]) };
  else if (group === 'mission' && action === 'resume') result = await app.resume(rest[0]);
  else if (group === 'mission' && action === 'retry') result = await app.retry(rest[0], rest[1], rest[2] ?? null);
  else if (group === 'mission' && action === 'merge') result = await app.merge(rest[0], rest[1]);
  else if (group === 'history' && action === 'list') result = await app.history(selectedProject(rest[0])).list();
  else if (group === 'history' && action === 'search') result = await app.history(selectedProject(rest[0])).search(rest.slice(1).join(' '));
  else if (group === 'history' && action === 'show') result = await app.history(selectedProject(rest[0])).show(rest[1]);
  else if (group === 'history' && action === 'reuse') {
    const created = await app.reuse(selectedProject(rest[0]), rest[1]);
    result = { MissionID: created.MissionID, Completion: await created.completion };
  } else if (group === 'agent' && action === 'list') result = app.agents();
  else if (group === 'worktree' && action === 'list') result = await app.worktrees(selectedProject(rest[0]));
  else if (group === 'council' && action === 'prepare') result = await app.council.prepare(rest.join(' '),
    config.council.participants, { missionID: missionOption, projectID: selectedProject() });
  else if (group === 'council' && action === 'result') result = await app.council.result(rest[0]);
  else if (group === 'council' && action === 'approve') result = await app.council.approve(rest[0],
    { maxCalls: Number(rest[1]), maxSpendRub: Number(rest[2]) });
  else if (group === 'council' && action === 'decide') result = await app.council.decide(rest[0], rest[1], rest.slice(2).join(' '));
  else if (group === 'council' && action === 'start') result = await app.council.start(rest[0]);
  else if (group === 'capability' || group === 'platform') result = capabilityReport(config);
  else if (group === 'status') result = app.status();
  else if (group === 'controller' && action === 'status') result = client ? client.request('health') : { Mode: 'standalone' };
  else if (group === 'controller' && action === 'stop') {
    if (!client) throw new Error('No shared controller is configured');
    result = client.request('shutdown');
  }
  else throw new Error('Usage: jinka-control [--config file] [--json] project|mission|goals|memory|history|agent|worktree|council|budget|capability|status ...');
  result = await result;
  output(json ? JSON.stringify(result) : group === 'goals' ? engineeringGoalView(result, action ?? 'list') : typeof result === 'string' ? result : JSON.stringify(result, null, 2));
  return result;
  } finally { client?.close(); }
};

const invoked = process.argv[1] && resolve(process.argv[1]);
if (invoked && existsSync(invoked) && realpathSync(invoked) === fileURLToPath(import.meta.url)) {
  control(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
