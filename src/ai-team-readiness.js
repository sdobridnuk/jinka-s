// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { ownerUnlimitedModel } from './mission-budget-governance.js';
import { profileDisabled } from './model-execution-policy.js';
import { constants, accessSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import spawn from 'cross-spawn';
import { api } from './api.js';
import { deepSeekDpapiReadiness } from './platform/deepseek-dpapi.js';
import { environmentDiscovery } from './platform/environment.js';
import { parseOpenCodeModels } from './platform/opencode.js';
import { providerReadiness } from './platform/provider-readiness.js';

const probe = (command, args) => new Promise((resolve) => {
  const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const timer = setTimeout(() => { child.kill(); resolve(null); }, 8000);
  const collect = (chunk) => {
    output += chunk;
    if (output.length > 1024 * 1024) { child.kill(); resolve(null); }
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('error', () => { clearTimeout(timer); resolve(null); });
  child.on('close', (code) => { clearTimeout(timer); resolve({ code, output }); });
});

const commandExists = (name, discovery) => {
  if (!isAbsolute(name)) return discovery.has(name);
  try { accessSync(name, constants.X_OK); return true; } catch { return false; }
};

export const createAiTeamProbes = () => {
  let cache;
  return (config) => {
    const codexCommand = config.agent.executable || 'codex';
    const key = JSON.stringify([codexCommand, config.agent.executableArgs,
      config.profiles.some((profile) => profile.Runtime === 'CodexCLI'),
      config.profiles.some((profile) => profile.Runtime === 'OpenCodeCLI')]);
    if (cache?.key === key && Date.now() < cache.expires) return cache.pending;
    const discovery = environmentDiscovery();
    const commands = new Map([codexCommand, 'opencode'].map((name) => [name, commandExists(name, discovery)]));
    const pending = (async () => {
      const [codex, opencode] = await Promise.all([
        commands.get(codexCommand) && /^codex(?:\.exe|\.cmd)?$/i.test(basename(codexCommand)) &&
          !config.agent.executableArgs?.length && config.profiles.some((entry) => entry.Runtime === 'CodexCLI') ?
          probe(codexCommand, ['login', 'status']) : null,
        commands.get('opencode') && config.profiles.some((entry) => entry.Runtime === 'OpenCodeCLI') ?
          probe('opencode', ['models']) : null
      ]);
      const codexAuth = codex?.code === 0 ? (/using ChatGPT/i.test(codex.output) ? 'SUBSCRIPTION' : 'PRESENT') :
        /not logged in|expired/i.test(codex?.output ?? '') ? 'MISSING' : 'UNKNOWN';
      const models = opencode?.code === 0 ? parseOpenCodeModels(opencode.output) : null;
      return { codexCommand, codexAuth, hasCommand: (name) => commands.get(name),
        models: () => models,
        store: (config.controller?.budgetLedger?.DeepSeekApproval ||
          config.profiles.some(profile => ownerUnlimitedModel(config.controller?.budgetLedger,profile) === 'deepseek/deepseek-v4-pro')) &&
          deepSeekDpapiReadiness.has('DEEPSEEK_API_KEY') ?
          { backend: deepSeekDpapiReadiness.backend, has: (name) => name === 'DEEPSEEK_API_KEY' } : null,
        checkedAt: new Date().toISOString() };
    })();
    cache = { key, expires: Date.now() + 60000, pending };
    return pending;
  };
};

const unknownBlockers = new Set(['AUTH_NOT_CONFIRMED', 'PROFILE_UNAVAILABLE',
  'MODEL_CATALOG_UNAVAILABLE', 'AUTH_CHECK_UNAVAILABLE']);

export const aiTeamReadiness = (config, options, now) => {
  const routes = providerReadiness(config, options);
  return config.profiles.map((profile, index) => {
    const route = routes[index];
    const blockers = route.Blockers.map((code) => code === 'AUTH_NOT_CONFIRMED' && profile.AuthStatus === 'BLOCKED' ?
      'AUTH_BLOCKED' : code === 'PROFILE_UNAVAILABLE' && profile.Availability === 'UNAVAILABLE' ?
        'ROUTE_UNAVAILABLE' : code);
    if (profile.DisableReason && profile.DisableReason !== 'PROFILE_UNAVAILABLE') blockers.unshift(profile.DisableReason);
    if (Number.isFinite(Date.parse(profile.AuthExpiresAt)) && Date.parse(profile.AuthExpiresAt) <= now)
      blockers.unshift('AUTH_EXPIRED');
    if (profile.Runtime === 'CodexCLI' && options.codexAuth === 'PRESENT' && profile.BillingClass === 'cli_subscription')
      blockers.unshift('SUBSCRIPTION_LOGIN_REQUIRED');
    const direct = profile.Runtime === 'DirectAPI';
    if (direct) {
      if (profile.Provider === 'deepseek' && config.controller?.budgetLedger?.DeepSeekApproval &&
        config.controller.budgetLedger.maxRequests === 0 && !ownerUnlimitedModel(config.controller.budgetLedger,profile)) blockers.unshift('BUDGET_DIRECT_API_NOT_APPROVED');
      try {
        api(profile.Provider, profile.ModelID, { endpointProfile: profile.EndpointProfile,
          reasoningEffort: profile.ReasoningEffort });
      } catch {
        blockers.unshift('API_ROUTE_UNSUPPORTED');
      }
    } else if (!['CodexCLI', 'OpenCodeCLI'].includes(profile.Runtime)) blockers.unshift('RUNTIME_UNSUPPORTED');
    if (profileDisabled(profile)) blockers.unshift('ANTHROPIC_EXECUTION_DISABLED');
    const hardBlock = profile.AuthStatus === 'BLOCKED' || profile.Availability === 'UNAVAILABLE' ||
      blockers.some((blocker) => !unknownBlockers.has(blocker));
    const Availability = profile.Enabled === false ? 'DISABLED' :
      hardBlock ? 'BLOCKED' : blockers.length ? 'UNKNOWN' : 'READY';
    const roles = [];
    if (Availability === 'READY' && (direct || profile.Runtime === 'CodexCLI')) {
      roles.push('SUPERVISOR');
      if (profile.ProfileID !== config.supervisor.profileID && (profile.Tier !== 'L3' || config.workers.allowL3))
        roles.push('WORKER');
      if (direct) roles.push('COUNCIL');
    }
    const orderedBlockers = Availability === 'DISABLED' ? ['PROFILE_DISABLED', ...blockers] :
      [...blockers.filter((code) => !unknownBlockers.has(code)), ...blockers.filter((code) => unknownBlockers.has(code))];
    return { Availability, Blockers: [...new Set(orderedBlockers)], RoleEligibility: roles.length ? roles : ['NONE'],
      LastVerified: options.checkedAt ?? null, QuotaStatus: route.Quota,
      RoleNote: profile.Runtime === 'OpenCodeCLI' ? 'OpenCode route only. Jinka has no OpenCode role adapter.' : null };
  });
};
