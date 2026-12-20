// SPDX-FileCopyrightText: Copyright (c) 2026 Jinka contributors
// SPDX-License-Identifier: MIT

import { assertModelExecution } from './model-execution-policy.js';
import { join } from 'node:path';
import { skills } from './skills.js';
import { prompted } from './prompted.js';

export const opencode = (agent, model, effort, plugin) => {
  assertModelExecution(model);
  if (!model) throw new Error('OpenCode requires an explicit model');
  return prompted(
  agent,
  (prompt, dir) => ['run', '--format', 'json', '--dir', dir,
    ...(model === '' ? [] : ['--model', model]),
    ...(effort === '' ? [] : ['--variant', effort]), prompt],
  (line) => {
    try {
      const json = JSON.parse(line);
      return json.type === 'text' && typeof json.part?.text === 'string' ? json.part.text : '';
    } catch { return ''; }
  },
  model,
  async () => [
    'These are your skills, each with its name, path, and description:',
    ...(await skills(join(plugin, 'skills')).lines())
  ]
  );
};
