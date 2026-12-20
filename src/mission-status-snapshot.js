// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { setTimeout as delay } from 'node:timers/promises';

const CLIENT_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const CACHE_MS = 1000;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MAX_HISTORY = 200;
const MAX_MISSIONS = 500;
const MAX_LOADED_MISSIONS = 64;

const disconnected = () => new Error('Client disconnected');
const withAbort = async (promise, signal) => {
  if (!signal) return promise;
  if (signal.aborted) throw disconnected();
  let reject;
  const aborted = new Promise((_, no) => { reject = () => no(disconnected()); });
  signal.addEventListener('abort', reject, { once: true });
  try { return await Promise.race([promise, aborted]); }
  finally { signal.removeEventListener('abort', reject); }
};

const bounded = (snapshot) => {
  const result = { ...snapshot, Truncated: false };
  const size = () => Buffer.byteLength(JSON.stringify(result));
  if (size() <= MAX_SNAPSHOT_BYTES) return result;
  result.Truncated = true;
  const collections = ['OutputReplay', 'Chat', 'History', 'MissionStates', 'Worktrees'];
  for (const name of collections) {
    if (name === 'OutputReplay') result.OutputReplay = { ...result.OutputReplay, events: [] };
    else result[name] = [];
    if (size() <= MAX_SNAPSHOT_BYTES) return result;
  }
  return {
    Health: result.Health, ProjectID: result.ProjectID, SelectedMissionID: result.SelectedMissionID,
    Status: { ActiveMissions: result.Status?.ActiveMissions ?? [], QueuedMissions: result.Status?.QueuedMissions ?? [] },
    Projects: [], ProjectStatus: null, Agents: [], AiTeam: null, PromptTemplates: [], CouncilIDs: [],
    History: [], MissionStates: [], Worktrees: [], Chat: [],
    OutputReplay: { events: [], lastSequence: 0, gap: true }, AgentInbox: [], AgentInboxAgentID: null,
    Truncated: true
  };
};

export const missionStatusSnapshots = (app, health) => {
  const clients = new Map();
  const cache = new Map();
  const worktreeCache = new Map();
  const waiters = new Set();
  let closed = false;
  let generation = 0;
  let builds = 0;
  let pendingBuilds = 0;
  const notify = () => {
    for (const wake of [...waiters]) wake();
    waiters.clear();
  };
  const invalidate = () => {
    generation += 1;
    cache.clear();
    for (const entry of worktreeCache.values()) entry.At = 0;
    notify();
  };
  const listWorktrees = async (projectID) => {
    if (!projectID) return [];
    const cached = worktreeCache.get(projectID);
    if (cached && Date.now() - cached.At < 5000) return cached.Value;
    const value = await app.worktrees(projectID);
    worktreeCache.set(projectID, { At: Date.now(), Value: value });
    return value;
  };
  const build = async ({ projectID = null, missionID = null, selectedAgent = null, outputAfter = 0 } = {}) => {
    const [status, projects, agents, aiTeam, promptTemplates, projectStatus, councils, history, worktrees, chat] =
      await Promise.all([
        app.status(), app.projects.list(), app.agents(), app.aiTeam(), app.promptTemplates(),
        app.projects.status(), app.council.list(),
        projectID ? app.history(projectID).list().then((items) => items.slice(-MAX_HISTORY)) : [],
        listWorktrees(projectID), projectID ? app.chatHistory(projectID).then((items) => items.slice(-MAX_HISTORY)) : []
      ]);
    const ids = [...new Set([...(status.ActiveMissions ?? []), ...(status.QueuedMissions ?? []),
      ...(missionID ? [missionID] : []),
      ...history.slice(-MAX_LOADED_MISSIONS).map((entry) => entry.MissionID).filter(Boolean)])]
      .slice(0, MAX_MISSIONS);
    const loaded = await Promise.all(ids.map(async (id) => {
      try { return await app.missionStatus(id); } catch { return null; }
    }));
    const activeTasks = loaded.filter((state) => state && (status.ActiveMissions ?? []).includes(state.MissionID))
      .flatMap((state) => state.Tasks ?? []);
    const runtimeStatus = { ...status,
      RunningTasks: activeTasks.filter((task) => ['CLAIMED', 'RUNNING', 'REVIEW', 'INTEGRATION'].includes(task.Status)).length,
      QueuedTasks: activeTasks.filter((task) => task.Status === 'PLANNED').length };
    const missionStates = loaded.filter((state) => state && (!projectID || state.ProjectID === projectID));
    const selected = missionStates.find((state) => state.MissionID === missionID) ??
      missionStates.find((state) => (status.ActiveMissions ?? []).includes(state.MissionID)) ??
      [...missionStates].sort((a, b) =>
        Date.parse(b.UpdatedAt ?? b.CreatedAt ?? 0) - Date.parse(a.UpdatedAt ?? a.CreatedAt ?? 0))[0] ?? null;
    const selectedMissionID = selected?.MissionID ?? null;
    const [outputReplay, agentInbox] = await Promise.all([
      selectedMissionID ? app.outputReplay(selectedMissionID, { after: Math.max(0, Number(outputAfter) || 0) }) :
        { events: [], lastSequence: 0, gap: false },
      selectedMissionID && /^(SUPERVISOR|WORKER-\d+)$/i.test(selectedAgent ?? '') ?
        app.agentInbox(selectedMissionID, selectedAgent) : []
    ]);
    const replay = outputReplay.gap && selectedMissionID ?
      { ...(await app.outputReplay(selectedMissionID, { after: 0 })), gap: true } : outputReplay;
    return bounded({
      Health: health(), Status: runtimeStatus, Projects: projects, ProjectStatus: projectStatus, Agents: agents,
      AiTeam: aiTeam, PromptTemplates: promptTemplates, CouncilIDs: councils.map((item) => item.CouncilID),
      ProjectID: projectID, History: history, MissionStates: missionStates, SelectedMissionID: selectedMissionID,
      Worktrees: worktrees, Chat: chat, OutputReplay: replay, AgentInbox: agentInbox,
      AgentInboxAgentID: selectedAgent
    });
  };
  const readShared = async (options) => {
    const key = JSON.stringify([options.projectID ?? null, options.missionID ?? null,
      options.selectedAgent ?? null, Math.max(0, Number(options.outputAfter) || 0)]);
    const cached = cache.get(key);
    if (cached?.Promise) {
      const value = await cached.Promise;
      if (closed) throw new Error('Controller is stopping');
      return cached.Generation === generation ? value : readShared(options);
    }
    if (cached && Date.now() - cached.At < CACHE_MS) return cached.Value;
    const builtAt = generation;
    builds += 1;
    pendingBuilds += 1;
    const pending = build(options);
    cache.set(key, { At: Date.now(), Promise: pending, Generation: builtAt });
    try {
      const value = await pending;
      if (closed) throw new Error('Controller is stopping');
      if (builtAt !== generation) return readShared(options);
      cache.set(key, { At: Date.now(), Value: value });
      return value;
    } catch (error) {
      if (cache.get(key)?.Promise === pending) cache.delete(key);
      throw error;
    } finally { pendingBuilds -= 1; }
  };
  const get = async ({ clientID, sinceRevision, timeoutMs = 1000, signal, ...options } = {}) => {
    if (closed) throw new Error('Controller is stopping');
    if (signal?.aborted) throw disconnected();
    if (typeof clientID !== 'string' || !CLIENT_PATTERN.test(clientID)) {
      throw new Error('status_snapshot requires a valid clientID');
    }
    if (!Object.hasOwn(options, 'projectID')) throw new Error('status_snapshot requires projectID');
    const now = Date.now();
    for (const [id, item] of clients) if (now - item.lastSeen > 600000) clients.delete(id);
    if (!clients.has(clientID) && clients.size >= 128) {
      const oldest = [...clients.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0];
      if (oldest) clients.delete(oldest[0]);
    }
    const entry = clients.get(clientID) ?? { revision: 0, fingerprint: null, snapshot: null, lastSeen: now };
    clients.set(clientID, entry);
    const read = async () => {
      const snapshot = await withAbort(readShared(options), signal);
      const fingerprint = JSON.stringify(snapshot);
      if (fingerprint !== entry.fingerprint) {
        entry.fingerprint = fingerprint;
        entry.snapshot = snapshot;
        entry.revision += 1;
      }
      entry.lastSeen = Date.now();
      return { ...entry.snapshot, Revision: entry.revision, TimedOut: false };
    };
    let current = await read();
    if (!Number.isInteger(sinceRevision) || sinceRevision !== current.Revision) return current;
    const timeout = Math.max(0, Math.min(15000, Number(timeoutMs) || 0));
    const deadline = Date.now() + timeout;
    while (!closed && Date.now() < deadline) {
      if (signal?.aborted) throw disconnected();
      let wake;
      const changed = new Promise((resolve) => { wake = resolve; waiters.add(wake); });
      try {
        await withAbort(Promise.race([changed, delay(Math.min(500, deadline - Date.now()))]), signal);
      } finally { waiters.delete(wake); }
      if (closed) break;
      current = await read();
      if (current.Revision !== sinceRevision) return current;
    }
    if (closed) throw new Error('Controller is stopping');
    if (signal?.aborted) throw disconnected();
    return { ...entry.snapshot, Revision: entry.revision, TimedOut: true };
  };
  const release = (clientID) => clients.delete(clientID);
  const close = () => { closed = true; notify(); clients.clear(); cache.clear(); worktreeCache.clear(); };
  const diagnostics = () => ({ Clients: clients.size, Waiters: waiters.size, CacheEntries: cache.size,
    Builds: builds, PendingBuilds: pendingBuilds });
  return Object.freeze({ get, invalidate, release, close, diagnostics });
};
