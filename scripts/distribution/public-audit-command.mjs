// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function auditCommand(name) {
  const command = process.env.JINKA_AUDIT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const script = fileURLToPath(new URL(name, import.meta.url));
  const result = spawnSync(command, [script, ...process.argv.slice(2)], { stdio: 'inherit' });
  if (result.error) {
    console.error('Jinka S archive audit requires Python 3.');
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status ?? 1;
}
