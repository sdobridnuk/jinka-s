// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadJinkaConfig } from './jinka-config.js';
import { missionControllerClient } from './mission-controller.js';
import { projectForDirectory } from './mission-client-app.js';
import { cliHelp, parseMissionArgs } from './mission-cli-options.js';
import { readMissionInput } from './mission-cli-input.js';
import { scenarioByID, scenarios } from './showcase-catalog.js';
import { loadWalkthrough, walkthroughID } from './s01-walkthrough.js';
import { observeMission } from './mission-observer.js';

export const labRoot = fileURLToPath(new URL('../runtime/showcase/', import.meta.url));
async function localProject(client, story) {
  const { seed } = await import('../runtime/showcase/fixtures.mjs');
  const id = randomUUID(), directory = join(labRoot, 'sessions', id);
  const ProjectID = 'lab-' + story.Alias.toLowerCase() + '-' + id;
  await mkdir(directory, { recursive: true });
  await seed(join(directory, 'project'), story);
  await writeFile(join(directory, 'request.json'), JSON.stringify({ ProjectID, ScenarioID: story.ScenarioID,
    Version: story.Version }), { flag: 'wx' });
  const project = await client.request('project_register', { project: { ProjectID } });
  if (project?.ProjectID !== ProjectID) throw new Error('Isolated project registration failed');
  return ProjectID;
}
async function configPath(args) {
  if (args.config || process.env.JINKA_CONFIG) return resolve(args.config || process.env.JINKA_CONFIG);
  const candidate = fileURLToPath(new URL('../', import.meta.url));
  if (args.source === 'local' || args.source !== 'live' && (args.scenario || resolve(process.cwd()) === resolve(candidate))) {
    const connection = await readFile(join(labRoot, 'local/connection.json'), 'utf8').catch(() => null);
    if (connection) return JSON.parse(connection.trim()).Config;
  }
  return resolve('config/jinka.json');
}
export async function runUnified(command, argv, handoff) {
  const options = parseMissionArgs(command, argv);
  if (options.help) { console.log(cliHelp); return 0; }
  if (options.list) { for (const s of scenarios()) console.log(s.Alias, s.ScenarioID, s.DisplayName); return 0; }
  const isTour = options.scenario?.toUpperCase()===walkthroughID;
  const story = isTour ? await loadWalkthrough() : options.scenario ? scenarioByID(options.scenario) : null;
  const input = options.missionID ? null : await readMissionInput(options, () => story);
  if(isTour) {
    if(options.view!=='screenplay' || !['live','replay'].includes(options.source) ||
        (options.project && options.project!==story.ProjectID) || options.workerProfiles)
      throw new Error('S01_LIVE_V2 requires --view screenplay and explicit --source replay or live with its configured project and team');
    options.project=story.ProjectID;
    options.config??=process.env.JINKA_CONFIG??join(process.env.LOCALAPPDATA,'Jinka','CommunityLab','S01-LIVE','config','jinka.json');
    options.workerProfiles=story.WorkerProfiles;
  }
  if (handoff) {
    if (handoff.digest !== (input?.SHA256 ?? null)) throw new Error('Mission input changed during terminal launch');
    options.config = handoff.config;
    options.project = handoff.project;
    options.source = handoff.source;
  }
  const presenter = options.view === 'none' && options.source !== 'replay' ? null : await import('./mission-presentation.js');
  if (options.source === 'replay' && !isTour) {
    let config;
    if (options.view !== 'none') {
      try { config = await loadJinkaConfig(await configPath(options)); }
      catch (error) { if (error.code !== 'ENOENT' || options.config || process.env.JINKA_CONFIG) throw error; }
    }
    return presenter.replayMission(options, story, argv, config ? { runtime: { timeZone: config.runtime.timeZone } } : undefined);
  }
  const path = await configPath(options), config = await loadJinkaConfig(path);
  if (!config.controller.enabled) throw new Error('Unified CLI requires an enabled shared Controller');
  const client = missionControllerClient(config, path), rpc = client.request;
  const deadline = new AbortController(), cancel = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error('Observation timed out')), options.timeout * 1000);
  const complete = () => clearTimeout(timer);
  const signal = AbortSignal.any([deadline.signal, cancel.signal]);
  const interrupt = () => cancel.abort(new Error('Client detached'));
  const disconnect = () => client.close();
  signal.addEventListener('abort', disconnect, { once: true });
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  let missionID = options.missionID;
  try {
    const health = await rpc('health');
    if (health.InstanceIdentity !== config.controller.instanceIdentity || handoff && health.InstanceIdentity !== handoff.controller) throw new Error('Controller identity mismatch');
    if (options.workerProfiles && !health.WorkerTaskProfiles) throw new Error('This Controller does not support task-specific Worker assignments');
    const projects = (await rpc('project_list')).filter(p => p.Enabled);
    let projectID = options.project, fixture;
    const local = config.profiles.find(p => p.ProfileID === config.agent.profileID)?.Runtime === 'LocalFixture';
    let source = local ? 'local' : 'live';
    if (!missionID && !isTour && options.source && options.source !== source) throw new Error('Controller execution source differs from requested source');
    if(isTour && local) throw new Error('Expected the dedicated LIVE Controller');
    if(isTour) source=options.source;
    if (missionID) {
      const state = await rpc('mission_status', { missionID, projectID });
      if (state.MissionID !== missionID || !projects.some(p => p.ProjectID === state.ProjectID)) throw new Error('Mission project unavailable');
      projectID = state.ProjectID;
      const providers = state.Tasks.flatMap(task => task.Attempts ?? []).map(item => item.Provider).filter(Boolean);
      const sources = new Set(providers.map(provider => provider === 'local' ? 'local' : 'live'));
      if (sources.size) source = sources.size === 1 ? [...sources][0] : 'mixed';
      if (options.source && options.source !== source) throw new Error('Mission execution source differs from requested source');
    } else if (local) {
      fixture = story ?? scenarios().find(s => s.MissionPrompt.trim() === input.OriginalPrompt.trim());
      if (!fixture || projectID) throw new Error('LOCAL requires a documented fixture and a fresh isolated project');
      const team = await rpc('ai_team');
      if (team.primary?.Availability !== 'LOCAL ADAPTER' || config.controller.maxDirectApiRequests !== 0 ||
          fixture.WorkerRequirements > config.multiMission.GlobalMaxWorkers) throw new Error('Local adapter or Worker capacity unavailable');
    } else {
      if (story && !options.project) throw new Error('LIVE scenarios require an explicitly selected isolated project');
      projectID ??= projectForDirectory(projects, process.cwd())?.ProjectID ?? (projects.length === 1 ? projects[0].ProjectID : null);
      if (!projects.some(p => p.ProjectID === projectID)) throw new Error('Select an enabled project with --project');
      if (story || options.workerProfiles) {
        const team = await rpc('ai_team');
        if (options.workerProfiles && (!config.supervisor.enabled || !Object.values(options.workerProfiles).every(
          id => team.workers.some(worker => worker.ProfileID === id && worker.Eligible && worker.RoleEligibility?.includes('WORKER'))))) {
          throw new Error('LIVE Supervisor or assigned Worker unavailable');
        }
        if (!team.primary?.Eligible || !team.workers.some(worker => worker.Eligible) ||
            (story?.WorkerRequirements ?? story?.ConcurrentWorkers) > config.multiMission.GlobalMaxWorkers) throw new Error('LIVE scenario capacity unavailable');
      }
    }
    if (presenter && await presenter.routeWindow(options, command, argv, { config: path, project: projectID, source,
      controller: health.InstanceIdentity, digest: input?.SHA256 ?? null })) return 0;
    signal.throwIfAborted();
    if (fixture) projectID = await localProject(client, fixture);
    const emit = row => { if (options.view === 'none') console.log(JSON.stringify({ Source: source, ...row })); };
    const submit = () => rpc('mission_create', { projectID, prompt: input.OriginalPrompt, ...(options.workerProfiles ? { workerProfiles: options.workerProfiles } : {}), ...(local || story || options.workerProfiles ? { atomic: false } : {}) });
    if(isTour) {
      const { presentS01 } = await import('./s01-presentation.js');
      const result = await presentS01({client,config,path,options,story,input,signal,cancel,complete,submit});
      if(result.Report) console.log(JSON.stringify({Source:source,Report:result.Report,Status:result.Status}));
      return result.Status==='SUCCESS' || result.Detached ? 0 : 1;
    }
    if (!missionID) {
      const submission = await submit();
      missionID = submission.MissionID;
      if (submission.ProjectID !== projectID || !missionID) throw new Error('Controller returned an invalid mission binding');
    }
    const binding = { MissionID: missionID, ProjectID: projectID, Source: source, ScenarioID: (story ?? fixture)?.ScenarioID ?? null };
    emit({ Type: options.missionID ? 'ATTACHED' : 'MISSION_SUBMITTED', ...binding, InputSHA256: input?.SHA256 });
    const observe = (frame, connection) => observeMission({ rpc, missionID, projectID, after: options.after, signal, emit, frame, connection, includeLedger: source === 'live' });
    const result = presenter ? await presenter.presentMission({ client, config, options, binding, observe, interrupt, signal,
      exitSignal: cancel.signal, complete }) : await observe();
    return result?.Status === 'SUCCESS' ? 0 : result?.Detached ? 0 : 1;
  } catch (error) {
    if (!signal.aborted) throw error;
    console.error(JSON.stringify({ Type: deadline.signal.aborted ? 'TIMEOUT' : 'DETACHED', MissionID: missionID }));
    return deadline.signal.aborted ? 124 : 130;
  } finally {
    complete(); process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
    signal.removeEventListener('abort', disconnect); client.close();
  }
}
