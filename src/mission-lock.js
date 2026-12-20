// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const alive = (pid) => {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
};

export const missionLock = (missionDirectory, name = '.owner') => {
  const path = join(missionDirectory, name);
  const ownerFile = join(path, 'owner.json');
  return Object.freeze({
    acquire: async () => {
      const token = randomUUID();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await mkdir(path);
          await writeFile(ownerFile, JSON.stringify({ PID: process.pid, Token: token, StartedAt: new Date().toISOString() }));
          return async () => {
            const current = JSON.parse(await readFile(ownerFile, 'utf8'));
            if (current.Token !== token) throw new Error('Mission lock ownership changed');
            await rm(path, { recursive: true });
          };
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          let owner;
          try { owner = JSON.parse(await readFile(ownerFile, 'utf8')); }
          catch (readError) {
            if (readError.code !== 'ENOENT' && !(readError instanceof SyntaxError)) throw readError;
            const info = await stat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
            if (!info) continue;
            if (Date.now() - info.mtimeMs < 5000) throw Object.assign(
              new Error('Mission lock is being initialized', { cause: readError }), { code: 'MISSION_LOCK_INITIALIZING' });
            owner = { PID: null };
          }
          if (alive(owner.PID)) throw Object.assign(new Error(`Mission already owned by PID ${owner.PID}`, { cause: error }),
            { code: 'MISSION_OWNED', ownerPID: owner.PID });
          const stale = `${path}.stale-${randomUUID()}`;
          try { await rename(path, stale); await rm(stale, { recursive: true }); }
          catch (moveError) { if (moveError.code !== 'ENOENT') throw moveError; }
        }
      }
      throw new Error('Could not acquire mission lock');
    }
  });
};
