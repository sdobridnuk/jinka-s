// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { availableParallelism, totalmem } from 'node:os';
import { resolve } from 'node:path';

export const workerCapacity = (config, { cpus = availableParallelism(), memoryBytes = totalmem() } = {}) => {
  const limits = config.multiMission ?? {};
  const host = limits.WorkerResources ?? {};
  const slots = Math.min(limits.GlobalMaxWorkers ?? 16,
    host.CPUsPerWorker ? Math.floor(cpus / host.CPUsPerWorker) : Infinity,
    host.MemoryMiBPerWorker ? Math.floor(memoryBytes / (1048576 * host.MemoryMiBPerWorker)) : Infinity);
  const profiles = new Map((config.profiles ?? []).map(profile => [profile.ProfileID, profile]));
  const running = new Set();
  return { slots, acquire(task) {
    const profile = profiles.get(task.AssignedProfileID);
    const model = profile && profile.Provider + '/' + profile.ModelID;
    const maximum = model && Object.hasOwn(limits.ModelWorkerSlots ?? {}, model) ? limits.ModelWorkerSlots[model] : Infinity;
    const path = task.GitWorktree && resolve(task.GitWorktree);
    const tree = process.platform === 'win32' ? path?.toLowerCase() : path;
    const active = [...running];
    if (running.size >= slots || active.filter(entry => entry.model === model).length >= maximum ||
        (tree && active.some(entry => entry.tree === tree))) return null;
    const entry = { model, tree };
    running.add(entry);
    return () => running.delete(entry);
  } };
};

export const missionScheduler = (config, run, capacity = workerCapacity(config), { retainFinished = true } = {}) => {
  const queued = [];
  const active = new Map();
  const finished = new Map();
  let paused = false;
  let sequence = 0;
  const orderQueue = () => queued.sort((a, b) => b.priority - a.priority || a.sequence - b.sequence);
  const limits = config.multiMission;
  const running = (projectID) => [...active.values()].filter((item) => item.project.ProjectID === projectID);
  const totalWorkers = () => [...active.values()].reduce((sum, item) => sum + item.workers, 0);
  const pump = () => {
    if (paused) return;
    for (let index = 0; index < queued.length;) {
      if (active.size >= limits.GlobalMaxConcurrentMissions) break;
      const item = queued[index];
      const project = item.project;
      const siblings = running(project.ProjectID);
      const availableGlobal = capacity.slots - totalWorkers();
      const availableProject = project.MaxWorkers - siblings.reduce((sum, sibling) => sum + sibling.workers, 0);
      if (siblings.length >= project.MaxConcurrentMissions || Math.min(availableGlobal, availableProject) < 1) { index += 1; continue; }
      queued.splice(index,1);
      clearTimeout(item.expiry);
      item.workers = Math.min(item.requestedWorkers, limits.MissionMaxWorkers, availableGlobal, availableProject);
      item.controller = new AbortController();
      item.release = Promise.withResolvers();
      active.set(item.missionID, item);
      const release = () => { active.delete(item.missionID); item.release.resolve(); pump(); };
      Promise.resolve().then(() => run(item, { workers: item.workers, signal: item.controller.signal }))
        .then((result) => {
          if (retainFinished) finished.set(item.missionID, { status: result?.Status ?? 'SUCCESS', result });
          release();
          item.resolve(result);
        }, (error) => {
          if (retainFinished) finished.set(item.missionID, { status: 'FAILED', reason: error.message });
          release();
          item.reject(error);
        });
    }
  };
  return Object.freeze({
    submit: (missionID, project, requestedWorkers = 1, options = {}) => {
      if (capacity.slots < 1) throw new Error('RESOURCE_PRESSURE: insufficient host capacity for one Worker');
      if (!project?.Enabled) throw new Error(`Project unavailable: ${project?.ProjectID}`);
      if (!Number.isInteger(requestedWorkers) || requestedWorkers < 1) throw new Error('Requested workers must be positive');
      if (active.has(missionID) || queued.some((item) => item.missionID === missionID)) throw new Error(`Mission already submitted: ${missionID}`);
      finished.delete(missionID);
      return new Promise((resolve,reject)=>{
        const item={missionID,project:{...project},requestedWorkers,taskID:options.taskID ?? null,resume:options.resume===true,
          followUp:options.followUp===true,priority:options.priority ?? 0,sequence:++sequence,
          controlResumeID:options.controlResumeID,resolve,reject};
        queued.push(item);
        if (options.onQueueTimeout && Number.isFinite(options.deadline)) {
          item.expiry=setTimeout(()=>{
            const index=queued.indexOf(item);
            if (index<0) return;
            queued.splice(index,1);
            Promise.resolve().then(options.onQueueTimeout).then(result=>{
              if (retainFinished) finished.set(missionID,{status:result.Status,result});
              resolve(result);
            },reject).finally(pump);
          },Math.max(0,options.deadline-Date.now()));
          item.expiry.unref();
        }
        orderQueue();
        pump();
      });
    },
    waitForRelease: (missionID) => active.get(missionID)?.release.promise ?? Promise.resolve(),
    reprioritize: (missionID, priority) => {
      const item = queued.find((entry) => entry.missionID === missionID);
      if (item) { item.priority = priority; orderQueue(); }
    },
    pause: () => { paused = true; },
    resume: () => { paused = false; pump(); },
    stop: (missionID, reason = 'OWNER_PAUSE') => {
      const item = active.get(missionID);
      if (!item) return false;
      item.controller.abort(new Error(reason));
      return true;
    },
    status: () => ({ paused, ActiveMissions: [...active.keys()], QueuedMissions: queued.map((item) => item.missionID),
      ActiveWorkers: totalWorkers(), FinishedMissions: [...finished.entries()].map(([MissionID, result]) => ({ MissionID, ...result })) })
  });
};
