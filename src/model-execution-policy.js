// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

export const anthropicDisabled = (...identities) => identities.some(value =>
  typeof value === 'string' && /(?:^|[^a-z0-9])(?:anthropic|claude(?:code|cli)?|sonnet|opus|haiku)(?:$|[^a-z0-9])/iu.test(value));

export const profileDisabled = profile => anthropicDisabled(profile.Provider, profile.ModelID, profile.Runtime,
  profile.ProfileID, profile.EndpointProfile, ...(Array.isArray(profile.Aliases) ? profile.Aliases : []));

export const assertModelExecution = (...identities) => {
  if (anthropicDisabled(...identities)) throw new Error('ANTHROPIC_EXECUTION_DISABLED');
};
