// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const readDeepSeekDpapi = () => {
  if (process.platform !== 'win32' || !process.env.APPDATA || !process.env.SystemRoot ||
    !existsSync(join(process.env.APPDATA, 'DeepSeek', 'api-key.dpapi'))) return null;
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = [
    "$ErrorActionPreference='Stop'",
    "$file=Join-Path $env:APPDATA 'DeepSeek\\api-key.dpapi'",
    "$secret=(Get-Content -LiteralPath $file -Raw).Trim() | ConvertTo-SecureString",
    "$pointer=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)",
    "try { [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)) } " +
      "finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer); $secret.Dispose() }"
  ].join('; ');
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', command],
    { encoding: 'utf8', timeout: 4000, windowsHide: true, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'ignore'] });
  const key = result.stdout?.trim();
  return result.status === 0 && key && /^[\x21-\x7e]+$/.test(key) ? key : null;
};

export const deepSeekDpapiReadiness = Object.freeze({
  backend: 'windows-dpapi',
  has: (name) => name === 'DEEPSEEK_API_KEY' && Boolean(readDeepSeekDpapi())
});
