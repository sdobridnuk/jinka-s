// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { runProfessionalTui } from './mission-tui-ui.js';
import { missionClientApplication } from './mission-client-app.js';
import { conferenceView } from './screenplay-conference.js';
import { recordingFor, playRecording } from './showcase-replay.js';
import { rendered, visualTerminal } from './mission-terminal.js';
import { scenarioByID } from './showcase-catalog.js';
import { councilApproval, pendingCouncil } from './council-approval-view.js';

export const routeWindow = (options, command, argv, binding) => options.view !== 'none' && visualTerminal(command, argv, binding);
const readMethods = new Set(['health','project_list','project_status','status_snapshot','mission_status','history_list',
  'history_show','output_replay','output_wait','worktree_list','worktree_diff','task_log','agent_inbox','recovery_list',
  'agent_list','ai_team','status','chat_history','prompt_templates','council_list','council_result','budget_limits','mission_tree']);


async function display(args) {
  if (args.options.view === 'screenplay') return conferenceView(args);
  const { app, config, binding, observe, signal, exitSignal, cancelRead, complete } = args;
  const ready = Promise.withResolvers();
  let widget, result, observationError;
  const ui = runProfessionalTui({ ...app, close: () => {} }, process.stdin, process.stdout, {
    config, presentationLabel: binding.Source.toUpperCase(),
    onWidgetReady(w) {
      widget = w;
      setImmediate(async () => {
        try {
          await w.choose({ type: 'mission', id: binding.MissionID });
          await rendered(w.screen, binding);
          ready.resolve();
        } catch (error) { ready.reject(error); w.close(); }
      });
    }
  });
  const stop = () => widget?.close();
  exitSignal.addEventListener('abort', stop, { once: true });
  try {
    await Promise.race([ready.promise, ui.then(() => { throw new Error('TUI closed before mission selection'); })]);
    const work = observe(() => {}).then(value => { result = value; complete(); }).catch(error => {
      observationError = signal.aborted ? signal.reason : error;
      complete();
      stop();
    });
    await Promise.race([work, ui]);
    if (result || observationError) await ui;
    if (observationError) throw observationError;
    if (!result) cancelRead();
    return result ?? { Detached: true };
  } finally {
    widget?.close(); exitSignal.removeEventListener('abort', stop);
    await ui.catch(() => {});
  }
}
export async function presentMission({ client, config, options, binding, observe, interrupt, signal, exitSignal, complete }) {
  const reader = options.view === 'screenplay' ? { request(method, params) {
    if (!readMethods.has(method)) return Promise.reject(new Error('Screenplay is read-only'));
    return client.request(method, params);
  } } : client;
  const app = missionClientApplication(reader, config);
  await app.selectProject(binding.ProjectID);
  let identityHistory = [];
  if (options.view === 'screenplay' && options.after > 0) {
    const page = await reader.request('output_replay', { missionID: binding.MissionID, projectID: binding.ProjectID, after: 0 });
    const history = page.events.filter(event => event.Sequence <= options.after);
    if (!page.gap && history.length === options.after && history.every((event, i) =>
      event.Sequence === i + 1 && event.MissionID === binding.MissionID)) identityHistory = history;
  }
  const reviewEvents = identityHistory.filter(event => event.EventType.startsWith('COUNCIL_OWNER_'));
  const observeApproval = options.view === 'screenplay' && binding.Source === 'live' ?
    (receive, connection) => observe(async frame => {
      reviewEvents.push(...frame.events.filter(event => event.EventType.startsWith('COUNCIL_OWNER_')));
      const councilID = pendingCouncil(reviewEvents, binding.MissionID);
      let approval = null;
      if (councilID) {
        const mission = await app.missionStatus(binding.MissionID).catch(() => null);
        const council = await app.council.result(councilID).catch(() => null);
        if (mission?.MissionID === binding.MissionID && mission.ProjectID === binding.ProjectID)
          approval = councilApproval(mission, council, councilID);
      }
      return receive({ ...frame, approval });
    }, connection) : observe;
  return display({ app, config, options, binding, identityHistory, observe: observeApproval, signal, exitSignal, cancelRead: interrupt, complete });
}
export async function replayMission(options, story, argv, config) {
  const data = await recordingFor(story, options);
  if (await routeWindow(options, options.command, argv)) return 0;
  const binding = { Source: 'replay', ScenarioID: data.ScenarioID, MissionID: data.MissionID, ProjectID: data.ProjectID };
  const cancel = new AbortController(), timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error('Replay observation timed out')), options.timeout * 1000);
  const complete = () => clearTimeout(timer);
  const signal = AbortSignal.any([cancel.signal, timeout.signal]);
  const interrupt = () => cancel.abort();
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  try {
    let state = { ...binding, Status: 'PLANNED', Tasks: [] };
    const events = [], project = { ProjectID: binding.ProjectID, DisplayName: 'REPLAY · ' + scenarioByID(data.ScenarioID).DisplayName, Enabled: true };
    const app = { projects: { current: () => project, list: async () => [project] },
      agents: async () => [], worktrees: async () => [], councilParticipants: [],
      status: async () => ({ FinishedMissions: [{ MissionID: binding.MissionID, status: state.Status }] }),
      missionStatus: async () => state,
      outputReplay: async (_, {after}) => ({ events: events.filter(e => e.Sequence > after), lastSequence: events.at(-1)?.Sequence ?? 0 }) };
    const observe = callback => playRecording(data, options, signal, async frame => {
      state = frame.state; events.push(...frame.events);
      if (options.view === 'none') for (const event of frame.events) console.log(JSON.stringify({ ...binding, Type: 'EVENT', Event: event }));
      await callback?.(frame);
    });
    const result = options.view === 'none' ? await observe() :
      await display({ app, config, options, binding, observe, signal, cancelRead: interrupt, exitSignal: cancel.signal, complete });
    if (options.view === 'none') console.log(JSON.stringify({ ...binding, ...result, Type: 'RESULT', Provenance: data.Provenance }));
    return result.Status === 'SUCCESS' || result.Detached ? 0 : 1;
  } catch (error) {
    if (signal.aborted) return timeout.signal.aborted ? 124 : 130;
    throw error;
  } finally { complete(); process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt); }
}
