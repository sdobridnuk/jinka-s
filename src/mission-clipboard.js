// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { spawn } from 'node:child_process';

export const normalizePaste = (text) => String(text).replace(/\r\n?/g, '\n');

const powershell = (script, input = null) => new Promise((resolve, reject) => {
  if (process.platform !== 'win32') { reject(new Error('Windows clipboard is unavailable on this platform')); return; }
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
    { stdio: 'pipe', windowsHide: true, signal: AbortSignal.timeout(5000) });
  const chunks = []; const errors = [];
  child.stdout.on('data', (chunk) => chunks.push(chunk));
  child.stderr.on('data', (chunk) => errors.push(chunk));
  child.on('error', reject);
  child.on('close', (code) => code === 0 ? resolve(Buffer.concat(chunks).toString('utf8')) :
    reject(new Error(Buffer.concat(errors).toString('utf8').trim() || `Clipboard access failed: ${code}`)));
  child.stdin.on('error', reject);
  child.stdin.end(input ?? '');
});

export const windowsClipboard = Object.freeze({
  read: async () => normalizePaste(await powershell('[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); Add-Type -AssemblyName System.Windows.Forms; [Console]::Out.Write([Windows.Forms.Clipboard]::GetText())')),
  write: async (value) => { await powershell('[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false); Add-Type -AssemblyName System.Windows.Forms; $value = [Console]::In.ReadToEnd(); [Windows.Forms.Clipboard]::SetText($value)', String(value)); }
});

export const insertPaste = (editor, text) => {
  const normalized = normalizePaste(text);
  if (!normalized) return false;
  editor.insert(normalized);
  return true;
};
