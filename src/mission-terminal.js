// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export async function visualTerminal(command, argv, binding) {
  if (process.stdin.isTTY && process.stdout.isTTY && (process.platform !== 'win32' || process.env.WT_SESSION)) return false;
  if (process.platform !== 'win32' || process.env.JINKA_WINDOW_TICKET) throw new Error('An interactive terminal is required for this view');
  const directory = await mkdtemp(join(tmpdir(), 'jinka-window-'));
  const deadline = Date.now() + 90000;
  try {
    await writeFile(join(directory, 'request.json'), JSON.stringify({ command, argv, binding, cwd: process.cwd(), deadline }), { flag: 'wx', mode: 0o600 });
    const child = spawn('wt.exe', ['-w','new','new-tab','--title','Jinka Community Lab','--suppressApplicationTitle',
      process.execPath, fileURLToPath(new URL('../bin/jinka-window.js', import.meta.url)), directory], { stdio: 'ignore', windowsHide: true });
    await new Promise((ok, fail) => { child.once('error', fail); child.once('spawn', ok); });
    child.unref();
    while (Date.now() < deadline) {
      const receipt = await readFile(join(directory, 'ready.json'), 'utf8').catch(() => null);
      if (receipt) {
        const result = JSON.parse(receipt);
        if (!result.FullScreen || !result.WTSession) throw new Error(result.Error || 'Terminal did not enter full screen');
        console.log(JSON.stringify({ Type: 'TUI_READY', ...result }));
        return true;
      }
      await delay(100);
    }
    throw new Error('Timed out waiting for the TUI. Inspect mission history before submitting again.');
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Windows Terminal (wt.exe) unavailable. Open Windows Terminal or use --view none.', { cause: error });
    throw error;
  } finally { await rm(directory, { recursive: true, force: true }); }
}
export async function rendered(screen, binding) {
  if (!screen.program.isAlt || !screen.renders) throw new Error('Full-screen rendering unconfirmed');
  const receipt = { FullScreen: true, WTSession: process.env.WT_SESSION, Columns: screen.width, Rows: screen.height, ...binding };
  if (process.env.JINKA_WINDOW_TICKET) await publishReceipt(process.env.JINKA_WINDOW_TICKET, receipt);
}
export async function publishReceipt(directory, result) {
  const { rename } = await import('node:fs/promises');
  await writeFile(join(directory,'pending.json'), JSON.stringify(result), { flag: 'wx' });
  await rename(join(directory,'pending.json'), join(directory,'ready.json'));
}
