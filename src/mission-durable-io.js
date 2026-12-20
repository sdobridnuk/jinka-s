// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { open, rename } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const transientRename = new Set(['EPERM', 'EBUSY', 'EACCES']);

export const renameRetrying = async (from, to) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!transientRename.has(error.code) || attempt >= 5) throw error;
      await delay(10 * (attempt + 1));
    }
  }
};

export const appendSynced = async (path, text) => {
  const file = await open(path, 'a');
  try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
};

export const writeSynced = async (path, text, flags = 'w') => {
  const file = await open(path, flags);
  try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
};
