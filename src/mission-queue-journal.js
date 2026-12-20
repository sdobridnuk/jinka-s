// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { appendSynced } from './mission-durable-io.js';

export const foldQueueJournal = (events) => {
  const pending = new Map();
  for (const event of events) {
    if (event.Type === 'ENQUEUED') pending.set(event.MissionID, event);
    else if (event.Type === 'STARTED' || event.Type === 'REMOVED') pending.delete(event.MissionID);
  }
  return [...pending.values()];
};

export const missionQueueJournal = (file) => {
  let chain = Promise.resolve();
  const append = (event) => {
    const operation = chain.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      await appendSynced(file, `${JSON.stringify({ At: new Date().toISOString(), ...event })}\n`);
    });
    chain = operation.catch(() => {});
    return operation;
  };
  const events = async () => {
    try {
      return (await readFile(file, 'utf8')).split(/\r?\n/).filter(Boolean).flatMap((line) => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  return Object.freeze({
    enqueued: ({ MissionID, ProjectID, Workers = null, TaskID = null, Resume = false, FollowUp = false }) =>
      append({ Type: 'ENQUEUED', MissionID, ProjectID, Workers, TaskID, Resume, FollowUp }),
    started: (MissionID) => append({ Type: 'STARTED', MissionID }),
    removed: (MissionID, Reason) => append({ Type: 'REMOVED', MissionID, Reason }),
    pending: async () => foldQueueJournal(await events())
  });
};
