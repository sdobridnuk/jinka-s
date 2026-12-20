// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { renameRetrying, writeSynced } from './mission-durable-io.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const sha = /^[a-f0-9]{64}$/;
const subject = /^[a-z][a-z0-9_]*(?:[.-][a-z0-9_]+)*$/;
const missionID = /^mission-[a-zA-Z0-9-]{1,100}$/;
const kinds = ['TASK', 'DEFECT', 'OBSERVATION', 'HYPOTHESIS'];
const priorities = ['P0', 'P1', 'P2', 'P3'];
const sources = ['AI_QUALITY_LAB', 'VISUAL_DESIGN_LAB', 'OPERATOR'];
const matches = (value, grammar) => typeof value === 'string' && grammar.test(value);
const fields = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key));
const projectKey = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const itemID = (kind, key) => digest(JSON.stringify([kind, key]));
const ordered = (a, b) => priorities.indexOf(a.Priority) - priorities.indexOf(b.Priority) ||
  a.CreatedAt.localeCompare(b.CreatedAt) || a.ItemID.localeCompare(b.ItemID);
const goalPromotion = (item, projectID) => {
  if (item?.ProjectID !== projectID) return { State: 'FINDING_UNVERIFIED' };
  if (!['TASK', 'DEFECT'].includes(item.Kind)) return { State: 'REVIEW_ONLY' };
  if (item.State !== 'OPEN') return { State: 'NOT_OPEN' };
  if (item.MissionID) return { State: 'MISSION_LINKED' };
  const FindingSHA256 = item.History.findLast(event => event.Type === 'FINDING')?.EvidenceSHA256;
  return matches(FindingSHA256, sha) ? { State: 'ELIGIBLE', FindingSHA256 } : { State: 'FINDING_UNVERIFIED' };
};
const currentFinding = (item, projectID, findingSHA256) =>
  matches(findingSHA256, sha) && goalPromotion(item, projectID).FindingSHA256 === findingSHA256;

const commit = async (directory, record) => {
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  try {
    await writeSynced(temporary, `${JSON.stringify(record)}\n`, 'wx');
    await renameRetrying(temporary, join(directory, `${record.ItemID}.json`));
    if (process.platform !== 'win32') {
      const handle = await open(directory, 'r');
      try { await handle.sync(); } finally { await handle.close(); }
    }
  } finally { await rm(temporary, { force: true }); }
};

export const engineeringBacklog = (base, { project, mission }) => {
  let pending = Promise.resolve();
  const serialize = handler => {
    const result = pending.then(handler);
    pending = result.catch(() => {});
    return result;
  };
  const directoryFor = projectID => {
    if (!matches(projectID, projectKey)) throw new Error('INVALID_BACKLOG_PROJECT');
    project(projectID);
    return join(base, projectID, 'engineering-backlog-v1');
  };
  const read = async (directory, id) => {
    if (!matches(id, sha)) throw new Error('INVALID_BACKLOG_ITEM_ID');
    try { return JSON.parse(await readFile(join(directory, `${id}.json`), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const all = async directory => {
    const names = (await readdir(directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    })).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
    const items = [];
    for (let offset = 0; offset < names.length; offset += 32) {
      const batch = await Promise.all(names.slice(offset, offset + 32).map(name => read(directory, name.slice(0, -5))));
      items.push(...batch.filter(Boolean));
    }
    return items;
  };
  return Object.freeze({
    ingest: (projectID, input) => serialize(async () => {
      const directory = directoryFor(projectID);
      if (!fields(input, ['Source', 'Kind', 'Subject', 'Priority', 'EvidenceSHA256', 'Dependencies']) ||
          !sources.includes(input.Source) || !kinds.includes(input.Kind) || !matches(input.Subject, subject) ||
          input.Subject.length > 120 || !priorities.includes(input.Priority) || !matches(input.EvidenceSHA256, sha)) {
        throw new Error('INVALID_BACKLOG_FINDING');
      }
      const { Source, Kind, Subject, Priority, EvidenceSHA256, Dependencies = [] } = input;
      if (!Array.isArray(Dependencies) || Dependencies.length > 20 ||
          !Dependencies.every(id => matches(id, sha)) || new Set(Dependencies).size !== Dependencies.length ||
          Source !== 'OPERATOR' && (Dependencies.length || !['DEFECT', 'OBSERVATION'].includes(Kind))) {
        throw new Error('INVALID_BACKLOG_DEPENDENCIES_OR_SOURCE');
      }
      const id = itemID(Kind, Subject);
      const current = await read(directory, id);
      const at = new Date().toISOString();
      const evidence = { Source, EvidenceSHA256 };
      if (current) {
        if (Dependencies.length && !Dependencies.every(dependency => current.Dependencies.includes(dependency))) {
          throw new Error('BACKLOG_DEPENDENCIES_ARE_FIXED');
        }
        if (current.History.some(event => event.Type === 'FINDING' &&
            event.Source === Source && event.EvidenceSHA256 === EvidenceSHA256)) {
          return { ItemID: id, Duplicate: true };
        }
        const autoPriority = current.State === 'OPEN' && !current.MissionID &&
          !current.History.some(event => event.Type === 'UPDATE' || event.Source === 'OPERATOR');
        const effectivePriority = autoPriority && priorities.indexOf(Priority) < priorities.indexOf(current.Priority)
          ? Priority : current.Priority;
        const updated = { ...current, Priority: effectivePriority, History: [...current.History, { Type: 'FINDING', At: at, Priority, ...evidence }] };
        await commit(directory, updated);
      } else {
        for (const dependency of Dependencies) {
          if (!await read(directory, dependency)) throw new Error('UNKNOWN_BACKLOG_DEPENDENCY');
        }
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await commit(directory, { ItemID: id, ProjectID: projectID, Kind, Subject, Priority, Dependencies: [...Dependencies].sort(),
          State: 'OPEN', CreatedAt: at, MissionID: null, History: [{ Type: 'FINDING', At: at, Priority, ...evidence }] });
      }
      return { ItemID: id, Duplicate: false };
    }),
    update: (projectID, id, update) => serialize(async () => {
      const directory = directoryFor(projectID);
      if (!fields(update, ['Priority', 'State', 'MissionID', 'EvidenceSHA256']) ||
          !matches(update.EvidenceSHA256, sha) || Object.keys(update).length < 2 ||
          (Object.hasOwn(update, 'Priority') && !priorities.includes(update.Priority)) ||
          (Object.hasOwn(update, 'State') && !['OPEN', 'RESOLVED', 'DISMISSED'].includes(update.State)) ||
          (Object.hasOwn(update, 'MissionID') && !matches(update.MissionID, missionID))) {
        throw new Error('INVALID_BACKLOG_UPDATE');
      }
      const current = await read(directory, id);
      if (!current) throw new Error('UNKNOWN_BACKLOG_ITEM');
      const { Priority = current.Priority, State = current.State, MissionID = current.MissionID, EvidenceSHA256 } = update;
      if (current.MissionID && MissionID !== current.MissionID) throw new Error('BACKLOG_MISSION_ALREADY_LINKED');
      if (current.History.some(event => event.Type === 'UPDATE' && event.EvidenceSHA256 === EvidenceSHA256 &&
          event.Priority === Priority && event.State === State && event.MissionID === MissionID)) return current;
      if (MissionID) {
        const linked = await mission(MissionID);
        if (linked.ProjectID !== projectID) throw new Error('BACKLOG_MISSION_PROJECT_MISMATCH');
        if (State === 'RESOLVED' && linked.Status !== 'SUCCESS') throw new Error('BACKLOG_MISSION_UNVERIFIED');
      }
      const next = { ...current, Priority, State, MissionID, History: [...current.History,
        { Type: 'UPDATE', At: new Date().toISOString(), Priority, State, MissionID, EvidenceSHA256 }] };
      await commit(directory, next);
      return next;
    }),
    show: (projectID, id) => read(directoryFor(projectID), id),
    goalSource: async (projectID, { ItemID, FindingSHA256 }) => {
      const directory = directoryFor(projectID);
      const item = await read(directory, ItemID);
      if (!currentFinding(item, projectID, FindingSHA256)) return null;
      const dependencies = await Promise.all(item.Dependencies.map(id => read(directory, id)));
      return dependencies.every(dependency => dependency?.State === 'RESOLVED') ? { Priority: item.Priority } : null;
    },
    resolveCompletedGoal: (projectID, resolution) => serialize(async () => {
      const { ItemID, FindingSHA256, GoalID, CompletionSHA256 } = resolution;
      if (!matches(GoalID, /^goal-b-[a-f0-9]{56}$/) || !matches(CompletionSHA256, sha)) {
        throw new Error('INVALID_BACKLOG_GOAL_RESOLUTION');
      }
      const directory = directoryFor(projectID);
      const item = await read(directory, ItemID);
      if (item?.History.some(event => event.Type === 'GOAL_RESOLVED' && event.GoalID === GoalID &&
          event.CompletionSHA256 === CompletionSHA256)) return 'RESOLVED';
      if (!currentFinding(item, projectID, FindingSHA256)) return 'SOURCE_CHANGED';
      const dependencies = await Promise.all(item.Dependencies.map(id => read(directory, id)));
      if (!dependencies.every(dependency => dependency?.State === 'RESOLVED')) return 'DEPENDENCY_REOPENED';
      await commit(directory, { ...item, State: 'RESOLVED', History: [...item.History, {
        Type: 'GOAL_RESOLVED', At: new Date().toISOString(), GoalID, FindingSHA256, CompletionSHA256
      }] });
      return 'RESOLVED';
    }),
    list: async (projectID, { offset = 0, limit = 50 } = {}) => {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new Error('INVALID_BACKLOG_PAGE');
      }
      const records = await all(directoryFor(projectID));
      const byID = new Map(records.map(item => [item.ItemID, item]));
      return { Total: records.length, Items: records.sort(ordered).slice(offset, offset + limit).map(item => {
        const { History, ...summary } = item;
        const dependenciesSatisfied = item.Dependencies.every(id => byID.get(id)?.State === 'RESOLVED');
        const promotion = goalPromotion(item, projectID);
        const GoalPromotion = promotion.State === 'ELIGIBLE' && !dependenciesSatisfied ?
          { State: 'WAITING_DEPENDENCY' } : promotion;
        return { ...summary, HistoryEvents: History.length, Ready: item.State === 'OPEN' && !item.MissionID && dependenciesSatisfied,
          GoalPromotion };
      }) };
    }
  });
};
