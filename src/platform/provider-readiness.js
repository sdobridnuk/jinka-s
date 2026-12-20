// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

export const KIMI_CODE_OWNER_POLICY = 'ENABLED';

const credentials = Object.freeze({
  deepseek: ['DEEPSEEK_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  gigachat: ['GIGACHAT_ACCESS_TOKEN', 'GIGACHAT_AUTH_KEY'],
  kimi: ['KIMI_API_KEY']
});

const secretNames = (profile) => {
  if (profile.Provider === 'kimi' && profile.EndpointProfile !== 'kimi_code') return ['MOONSHOT_API_KEY'];
  return credentials[profile.Provider] ?? [`${String(profile.Provider).toUpperCase()}_API_KEY`];
};

const findSecret = (names, { env = process.env, store = null } = {}) => {
  for (const name of names) {
    if (env[name]) return { Source: 'environment', Name: name };
  }
  try {
    if (store?.has(names[0])) return { Source: store.backend, Name: names[0] };
  } catch {
    return null;
  }
  return null;
};

export const resolveSecret = (provider, options = {}) => findSecret(credentials[provider] ??
  [`${String(provider).toUpperCase()}_API_KEY`], options);

const readiness = (profile, extra = {}) => ({
  ProfileID: profile.ProfileID,
  Provider: profile.Provider,
  Runtime: profile.Runtime,
  BillingClass: profile.BillingClass ?? null,
  Enabled: profile.Enabled !== false,
  AuthStatus: profile.AuthStatus ?? 'UNKNOWN',
  Availability: profile.Availability ?? 'UNKNOWN',
  Quota: 'UNKNOWN',
  ...extra
});

const summarize = (entry, blockers, readyReason) => ({
  ...entry,
  Blockers: blockers,
  Status: blockers.length === 0 ? 'READY'
    : blockers[0] === 'PROFILE_DISABLED' ? 'DISABLED'
      : blockers[0] === 'MODEL_CATALOG_UNAVAILABLE' ? 'UNKNOWN' : 'UNAVAILABLE',
  Reason: blockers[0] ?? readyReason
});

const profileBlockers = (profile, options, credential) => {
  const blockers = [];
  if (profile.Enabled === false) blockers.push('PROFILE_DISABLED');
  if (profile.AuthStatus !== 'CONFIRMED') blockers.push('AUTH_NOT_CONFIRMED');
  if (profile.Availability !== 'AVAILABLE') blockers.push('PROFILE_UNAVAILABLE');
  if (profile.Runtime === 'CodexCLI' && !(options.hasCommand ?? (() => false))(options.codexCommand ?? 'codex')) blockers.push('CLI_MISSING');
  if (profile.Runtime === 'CodexCLI' && options.codexAuth === 'MISSING') blockers.push('AUTH_LOGIN_REQUIRED');
  if (profile.Runtime === 'CodexCLI' && options.codexAuth === 'UNKNOWN') blockers.push('AUTH_CHECK_UNAVAILABLE');
  if (credential === false) blockers.push('CREDENTIAL_MISSING');
  return blockers;
};

const openCodeReadiness = (profile, options) => {
    const cli = (options.hasCommand ?? (() => false))('opencode');
    const catalog = options.models ? options.models() : null;
    const supported = Array.isArray(catalog) ? catalog.includes(profile.ModelID) : null;
    const entry = readiness(profile, { CliInstalled: cli, ModelSupported: supported, CredentialPresent: null });
    const blockers = profileBlockers(profile, options, null);
    if (!cli) blockers.push('CLI_MISSING');
    if (supported === false) blockers.push('MODEL_UNSUPPORTED');
    if (supported === null) blockers.push('MODEL_CATALOG_UNAVAILABLE');
    return summarize(entry, blockers, profile.BillingClass?.includes('direct') ?
      'OPENCODE_API_ROUTE_CONFIRMED' : 'SUBSCRIPTION_ROUTE_CONFIRMED');
};

const directReadiness = (profile, options) => {
  const secret = findSecret(secretNames(profile), options);
  const entry = readiness(profile, { CredentialPresent: secret !== null, CredentialSource: secret?.Source ?? null });
  return summarize(entry, profileBlockers(profile, options, secret !== null),
    profile.Provider === 'kimi' && profile.EndpointProfile === 'kimi_platform' ?
      'PLATFORM_API_UNCHANGED' : 'CREDENTIAL_PRESENT');
};

export const providerReadiness = (config, options = {}) => (
  (config.profiles ?? []).map((profile) => {
    if (profile.Runtime === 'OpenCodeCLI') return openCodeReadiness(profile, options);
    if (profile.Runtime === 'DirectAPI') return directReadiness(profile, options);
    if (profile.Runtime === 'CodexCLI') {
      const entry = readiness(profile, { CliInstalled: (options.hasCommand ?? (() => false))(options.codexCommand ?? 'codex') });
      return summarize(entry, profileBlockers(profile, options, null), 'CLI_INSTALLED');
    }
    const blockers = profileBlockers(profile, options, null);
    return summarize(readiness(profile), blockers, 'HOST_MANAGED');
  })
);
