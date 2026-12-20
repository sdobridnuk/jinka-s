// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { lstatSync, readFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const policy = fileURLToPath(new URL('./disk-reserve.conf', import.meta.url));
export const warningGiB = 35;
const hold = 'DISK_RESERVE_HOLD';

// The release carries its policy. No environment, CLI or Goal override.
export function diskReserveGiB() {
  if (process.platform === 'linux' && (process.getuid() === 0 || policy.startsWith('/opt/'))) {
    for (let path = policy; path !== '/'; path = dirname(path)) {
      const info = lstatSync(path);
      if (info.uid !== 0 || (info.mode & 0o022) ||
          !(path === policy ? info.isFile() : info.isDirectory())) throw new Error(hold);
    }
  }
  const match = /^MIN_FREE_DISK_GIB=([1-9]\d{0,5})\r?\n?$/.exec(readFileSync(policy, 'utf8'));
  if (!match) throw new Error(hold);
  return Number(match[1]);
}

function fits(available, additional, minimum) {
  return typeof available === 'bigint' && typeof additional === 'bigint' && additional >= 0n &&
    available >= BigInt(minimum) * 1024n ** 3n + additional;
}

export function meetsDiskReserve(available, additional = 0n) {
  return fits(available, additional, diskReserveGiB());
}

export function diskWarning(available, additional = 0n) {
  return !fits(available, additional, warningGiB);
}

export async function inspectDisk(paths, additional = 0n) {
  const volumes = [];
  try {
    if (!paths.length) throw new Error(hold);
    const minimum = diskReserveGiB();
    for (const path of new Set(paths)) {
      const { bavail, bsize } = await statfs(path, { bigint: true });
      const available = bavail * bsize;
      volumes.push({ Path: path, AvailableBytes: String(available), Warning: diskWarning(available, additional),
        Pass: fits(available, additional, minimum) });
    }
    return { MinimumFreeGiB: minimum, WarningBelowGiB: warningGiB, AdditionalBytes: String(additional), Volumes: volumes,
      Status: volumes.every(v => v.Pass) ? 'PASS' : 'HOLD' };
  } catch {
    return { Status: 'HOLD', Volumes: volumes, Reason: 'Disk policy or filesystem unavailable' };
  }
}

export async function requireDisk(paths, additional = 0n) {
  const report = await inspectDisk(paths, additional);
  if (report.Status !== 'PASS') throw new Error(hold);
  return report;
}
