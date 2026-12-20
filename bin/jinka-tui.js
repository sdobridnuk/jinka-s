#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import {stat} from 'node:fs/promises';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {loadJinkaConfig} from '../src/jinka-config.js';
import {missionControllerClient} from '../src/mission-controller.js';
import {missionClientApplication} from '../src/mission-client-app.js';
import {discoverProject, onboardingProject} from '../src/mission-onboarding.js';
import {showSplash} from '../src/jinka-splash.js';
import {runMissionTui} from '../src/mission-tui.js';
import {buildIdentity, buildLabel} from '../src/build-identity.js';
import {windowsLauncherConfig} from '../src/windows-launcher-config.js';

async function main() {
  const {values: args} = parseArgs({options:{
    result:{type:'string'},'result-sha256':{type:'string'},
    editor:{type:'boolean'},files:{type:'string'},draft:{type:'string'},'paste-threshold':{type:'string'},
    config:{type:'string'},project:{type:'string'},onboard:{type:'string'},'no-color':{type:'boolean'},
    'project-path':{type:'string'},'no-tui':{type:'boolean'},register:{type:'boolean'},
    'launcher-config':{type:'boolean'},'build-info':{type:'boolean'},version:{type:'boolean'}
  }});
  if (args.result !== undefined || args['result-sha256'] !== undefined) {
    if (!args.result || !args['result-sha256'] ||
        Object.keys(args).some(key => !['result','result-sha256','no-color','no-tui'].includes(key)))
      throw new Error('Usage: jinka-tui --result DIR --result-sha256 TRUSTED_REPORT_DIGEST [--no-color] [--no-tui]');
    const { readMissionResult, viewMissionResult } = await import('../src/mission-result-viewer.js');
    const report = await readMissionResult(args.result, args['result-sha256']);
    return viewMissionResult(report, { plain: args['no-tui'], noColor: args['no-color'] });
  }
  if (args.version || args['build-info']) {
    console.log(args.version ? buildLabel() : JSON.stringify(buildIdentity));
    return;
  }
  const launching = args['project-path'] !== undefined;
  let directory;
  if (launching) {
    directory = resolve(args['project-path']);
    if (!args['project-path'] || !(await stat(directory).catch(()=>null))?.isDirectory())
      throw new Error('Project directory does not exist or cannot be opened: ' + args['project-path']);
    if (!args['no-tui'] && !args['launcher-config'] && (!process.stdin.isTTY || !process.stdout.isTTY))
      throw new Error('Interactive launch requires a terminal. Use -NoTui for a connection check.');
  }
  const file = launching || args['launcher-config'] ? await windowsLauncherConfig(args.config) :
    resolve(args.config ?? 'config/jinka.json');
  const config = await loadJinkaConfig(file);
  if (!config.controller.enabled) throw new Error('Mission TUI requires the shared Controller');
  if (args['launcher-config']) { console.log(file); return; }
  const client = missionControllerClient(config,file);
  try {
    const app = missionClientApplication(client,config);
    if (args.editor) {
      const { launchMissionEditor } = await import('../src/mission-editor-v2.js');
      console.log(await launchMissionEditor(app, config, { project: args.project, files: args.files,
        draft: args.draft, threshold: args['paste-threshold'], installation: file }));
      return;
    }
    const editorProjects = async () => {
      const [listed, capabilities] = await Promise.all([app.projects.list(), app.goals.capabilities().catch(() => null)]);
      const eligible = new Set(capabilities?.Editor?.ProjectIDs ?? []);
      return listed.filter(project => project.Enabled || eligible.has(project.ProjectID)).map(project => project.ProjectID);
    };
    let selected = args.project ? await app.selectProject(args.project).catch(async error => {
      if (!(await editorProjects()).includes(args.project)) throw error;
      return null;
    }) : await app.restoreProject(directory);
    let onboarding = args.onboard;
    if (launching && !selected && (args.register || config.projectOnboarding?.enabled)) {
      const discovery = await discoverProject(directory);
      if (args.register) {
        const project = onboardingProject(discovery,config);
        await app.registerProject(project);
        selected = await app.selectProject(project.ProjectID);
      } else if (discovery.IsGitRepository) onboarding = discovery.RootDirectory;
    }
    if (args['no-tui']) {
      console.log(selected ? 'Jinka project: '+selected.ProjectID+' ('+selected.RootDirectory+')' :
        'Jinka Controller is ready. Select a registered project in the TUI.');
      return;
    }
    const [health] = await Promise.all([
      app.health().catch(() => null),
      showSplash(process.stdin, process.stdout, { noColor: args['no-color'] })
    ]);
    const controllerIdentity = health?.BuildIdentity ?? null;
    await runMissionTui(app,process.stdin,process.stdout,{onboarding,noColor:args['no-color'],config,
      buildIdentity,controllerIdentity,editorProjects,editorProject:args.project,
      async openEditor(project, input, output) {
        const { launchMissionEditor } = await import('../src/mission-editor-v2.js');
        return launchMissionEditor(app, config, { project, input, output, installation: file,
          files: args.files, draft: args.draft, threshold: args['paste-threshold'] });
      }});
  } finally { client.close(); }
}

try { await main(); }
catch (error) { console.error('Jinka: ' + error.message); process.exitCode = 1; }
