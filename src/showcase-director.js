// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { TERMINAL_STATUSES } from './mission-duration.js';

const tabs = { INTRO: 'OVERVIEW', PLANNING: 'TASK TREE', WORKERS_RUNNING: 'AGENT TREE',
  TESTING: 'ACTIVITY', INTEGRATION: 'INTEGRATION', RESULT: 'RESULT', ERROR_OR_RECOVERY: 'DETAILS' };
export const sceneDuration = Object.freeze({ relaxed: 8000, normal: 4500, fast: 1800 });
export function showcaseDirector(pace = 'normal', now = Date.now) {
  const scenes = [{ name: 'INTRO', tab: tabs.INTRO }];
  const observed = new Set(['INTRO']);
  let index = 0, changed = now(), paused = false, latest = null, activeExecution = null, lastActivity = now();
  function add(name, executionID) {
    if (observed.has(name)) return;
    observed.add(name);
    scenes.push({ name, executionID, tab: tabs[name] });
  }
  function move(delta) {
    index = Math.max(0, Math.min(scenes.length - 1, index + delta));
    changed = now();
  }
  return {
    update(frame) {
      if (!latest || frame.events.length || latest.state.Status !== frame.state.Status) lastActivity = now();
      latest = frame;
      const active = frame.state.Tasks.filter(task => task.Status === 'RUNNING' && task.ExecutionID && task.Kind !== 'integration');
      if (!active.some(task => task.ExecutionID === activeExecution)) activeExecution = active[0]?.ExecutionID ?? null;
      if (frame.planning) add('PLANNING');
      for (const event of frame.events) {
        if (event.EventType === 'WORKER_STARTED') add('WORKERS_RUNNING', event.ExecutionID);
        if (event.EventType === 'TEST_STARTED' || event.EventType === 'TEST_COMPLETED') add('TESTING', event.ExecutionID);
      }
      if (frame.state.Tasks.some(t => t.Kind === 'integration' && ['RUNNING','SUCCESS','FAILED','INTEGRATION'].includes(t.Status))) add('INTEGRATION');
      if (TERMINAL_STATUSES.has(frame.state.Status)) add(frame.state.Status === 'SUCCESS' ? 'RESULT' : 'ERROR_OR_RECOVERY');
    },
    tick(ownerGate = false) {
      if (ownerGate) changed = now();
      const held = paused || ownerGate;
      if (!held && index < scenes.length - 1 && now() - changed >= sceneDuration[pace]) move(1);
      const scene = scenes[index];
      return { ...scene, executionID: scene.name === 'WORKERS_RUNNING' ? activeExecution ?? scene.executionID : scene.executionID,
        paused: held, waiting: !held && index === scenes.length - 1 && !TERMINAL_STATUSES.has(latest?.state.Status) &&
          now() - lastActivity >= sceneDuration[pace],
        final: ['RESULT','ERROR_OR_RECOVERY'].includes(scenes[index].name), latest };
    },
    key(name) {
      if (name === 'space') { paused = !paused; changed = now(); }
      if (name === 'right') move(1);
      if (name === 'left') { paused = true; move(-1); }
    }
  };
}
