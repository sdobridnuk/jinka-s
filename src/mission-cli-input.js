// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export const inputDigest = (text) => createHash('sha256').update(text).digest('hex');
export const readMissionInput = async ({ prompt, file, scenario }, catalog) => {
  if ([prompt, file, scenario].filter(v => v !== undefined).length !== 1) throw new Error('Choose exactly one of --prompt, --file or --scenario');
  const limit = 64 * 1024;
  let original = prompt;
  if (scenario !== undefined) original = catalog(scenario).MissionPrompt;
  if (file !== undefined) {
    const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > limit) throw new Error('Expected a regular UTF-8 file of at most 64 KiB');
      const bytes = Buffer.allocUnsafe(limit + 1);
      let length = 0;
      while (length <= limit) {
        const chunk = await handle.read(bytes, length, bytes.length - length, null);
        if (!chunk.bytesRead) break;
        length += chunk.bytesRead;
      }
      if (length > limit) throw new Error('Mission file exceeds 64 KiB');
      original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
    } finally { await handle.close(); }
  }
  if (typeof original !== 'string' || !original.trim() || Buffer.byteLength(original) > limit) throw new Error('Empty or oversized mission');
  return { OriginalPrompt: original, SHA256: inputDigest(original) };
};
