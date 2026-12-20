// SPDX-FileCopyrightText: Copyright (c) 2026 Yegor Bugayenko
// SPDX-License-Identifier: MIT

import { assertModelExecution } from './model-execution-policy.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { skills } from './skills.js';

export const codexSubscriptionArgs = Object.freeze(['--config', 'forced_login_method="chatgpt"',
  '--config', 'model_provider="openai"', '--config', 'features.goals=false',
  '--config', 'features.multi_agent=false', '--config', 'features.multi_agent_v2=false']);

export const codex = (agent, model, effort, plugin, options = {}) => {
  assertModelExecution(model,...(options.prefix ?? []));
  const full = (args) => [
    ...(options.prefix ?? []), 'exec', '--json',
    ...(options.subscriptionOnly ? [...codexSubscriptionArgs, '--sandbox', 'workspace-write'] :
      options.workspaceWrite ? ['--sandbox', 'workspace-write'] : ['--dangerously-bypass-approvals-and-sandbox']),
    '--skip-git-repo-check',
    '--output-schema', fileURLToPath(new URL(options.signalAcknowledgements ? 'signal-answer.json' : 'answer.json', import.meta.url)),
    ...args,
    ...(model === '' ? [] : ['--model', model]),
    ...(effort === '' ? [] : ['--config', `model_reasoning_effort=${effort}`]),
    '-'
  ];
  return Object.freeze({
    start: (args, signal, dir, executionID) => agent.start(full(args), signal, dir, executionID),
    command: (args) => agent.command(full(args)),
    lines: async () => [
      'These are your skills, each with its name, the path of its SKILL.md file, and its description:',
      ...(await skills(join(plugin, 'skills')).lines()),
      'Whenever a skill fits your work, read its SKILL.md file and follow it; never list the directory of skills, since every skill is named above.'
    ]
  });
};
