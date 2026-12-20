// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

export const missionQuota = (maxWorkerRuns = null, maxDirectApiRequests = null, deepseekBudget = null) => {
  if (deepseekBudget) {
    for (const name of ['maxSpendRub', 'maxRequests', 'maxInputBytes', 'maxOutputTokens',
      'inputTokensPerByteCeiling', 'peakInputUsdPerMillion', 'peakOutputUsdPerMillion', 'rubPerUsdCeiling']) {
      if (!Number.isFinite(deepseekBudget[name]) || deepseekBudget[name] <= 0) throw new Error(`Invalid DeepSeek budget: ${name}`);
    }
    if (maxDirectApiRequests === null || maxDirectApiRequests < deepseekBudget.maxRequests) {
      throw new Error('DeepSeek budget requires a finite global request cap');
    }
  }
  let calls = 0;
  let cappedCalls = 0;
  let requests = 0;
  const byProfile = new Map();
  let inputTokens = 0;
  let outputTokens = 0;
  let usageComplete = true;
  let recorded = 0;
  let deepseekRequests = 0;
  let deepseekReservedRub = 0;
  const reservation = deepseekBudget ? (deepseekBudget.maxInputBytes * deepseekBudget.inputTokensPerByteCeiling *
    deepseekBudget.peakInputUsdPerMillion + deepseekBudget.maxOutputTokens *
    deepseekBudget.peakOutputUsdPerMillion) * deepseekBudget.rubPerUsdCeiling / 1_000_000 : 0;
  return Object.freeze({
    reserve: (profileID, { unlimited = false } = {}) => {
      if (!unlimited && maxWorkerRuns !== null && cappedCalls >= maxWorkerRuns) throw new Error('GLOBAL_WORKER_RUN_LIMIT');
      if (!unlimited) cappedCalls += 1;
      calls += 1;
      byProfile.set(profileID, (byProfile.get(profileID) ?? 0) + 1);
      return calls;
    },
    reserveDirectRequest: ({ provider, model, bodyBytes, maxTokens } = {}) => {
      if (maxDirectApiRequests !== null && requests >= maxDirectApiRequests) throw new Error('GLOBAL_DIRECT_API_REQUEST_LIMIT');
      if (deepseekBudget && provider === 'deepseek') {
        if (model !== 'deepseek-flash' || !Number.isInteger(bodyBytes) || bodyBytes < 1 ||
          bodyBytes > deepseekBudget.maxInputBytes || maxTokens !== deepseekBudget.maxOutputTokens) {
          throw new Error('DEEPSEEK_BUDGET_REQUEST_OUTSIDE_ENVELOPE');
        }
        if (deepseekRequests >= deepseekBudget.maxRequests ||
          deepseekReservedRub + reservation > deepseekBudget.maxSpendRub) throw new Error('DEEPSEEK_RUB_BUDGET_EXHAUSTED');
        deepseekRequests += 1;
        deepseekReservedRub += reservation;
      }
      requests += 1;
      return requests;
    },
    record: (usage) => {
      recorded += 1;
      if (!usage || typeof usage.input_tokens !== 'number' || typeof usage.output_tokens !== 'number') {
        usageComplete = false; return;
      }
      inputTokens += usage.input_tokens;
      outputTokens += usage.output_tokens;
    },
    status: () => ({ WorkerRuns: calls, MaxWorkerRuns: maxWorkerRuns,
      DirectApiRequests: requests, MaxDirectApiRequests: maxDirectApiRequests,
      CallsByProfile: Object.fromEntries(byProfile), TokenUsage: usageComplete && calls > 0 && recorded === calls
        ? { input_tokens: inputTokens, output_tokens: outputTokens } : 'UNKNOWN',
      DeepSeekBudget: deepseekBudget ? { Requests: deepseekRequests, MaxRequests: deepseekBudget.maxRequests,
        ReservedUpperBoundRub: Number(deepseekReservedRub.toFixed(4)), MaxSpendRub: deepseekBudget.maxSpendRub,
        RemainingReservedRub: Number((deepseekBudget.maxSpendRub - deepseekReservedRub).toFixed(4)) } : null,
      ActualCost: 'UNKNOWN', QuotaUsage: 'UNKNOWN' })
  });
};
