// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

export const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

export const processRegistry = ({ alive = pidAlive } = {}) => {
  const entries = new Map();
  const live = () => {
    for (const [executionID, entry] of entries) if (!alive(entry.pid)) entries.delete(executionID);
    return [...entries.entries()].map(([executionID, entry]) => ({ ExecutionID: executionID, ...entry }));
  };
  return Object.freeze({
    add: (executionID, { pid, missionID = null, taskID = null, jobID = null, createdAt = null }) => {
      if (Number.isInteger(pid) && pid > 0) entries.set(executionID, { pid, missionID, taskID, jobID, createdAt, since: new Date().toISOString() });
    },
    remove: (executionID) => { entries.delete(executionID); },
    running: live
  });
};
