// SPDX-FileCopyrightText: Copyright (c) 2026 Jinka contributors
// SPDX-License-Identifier: MIT

import { assertModelExecution } from './model-execution-policy.js';
import { join } from 'node:path';
import { skills } from './skills.js';
import { prompted } from './prompted.js';

export const gemini = (agent, model, plugin) => {
  assertModelExecution(model);
  return prompted(
  agent,
  (prompt, _dir, args) => [
    '--prompt', prompt, '--output-format', 'stream-json', '--skip-trust', '--approval-mode', 'auto_edit',
    ...(model === '' ? [] : ['--model', model]),
    ...args.flatMap((arg, i) => arg === '--add-dir' && args[i + 1] ? ['--include-directories', args[i + 1]] : [])
  ],
  (line) => {
    try {
      const json = JSON.parse(line);
      if (json.type === 'message' && json.role === 'assistant') return String(json.content ?? '');
      if (json.type === 'result') return String(json.response ?? '');
      return '';
    } catch { return ''; }
  },
  model,
  async () => [
    'These are your skills, each with its name, path, and description:',
    ...(await skills(join(plugin, 'skills')).lines())
  ]
  );
};
