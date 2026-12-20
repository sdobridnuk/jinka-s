// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const percent = value => Math.round(value * 10000) / 100;
const known = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const key = event => JSON.stringify([event.ProfileID,event.MissionID,event.TaskID,event.AttemptID]);
const outcome = event => event.Verified === true && ['PASS','FAIL'].includes(event.Outcome) &&
  Number.isInteger(event.Attempt) && event.Attempt > 0 && Boolean(event.Evidence?.length);

export const activeEvaluations = history => {
  const events = new Map();
  for (const event of history) {
    if (event.Corrects && events.get(key(event))?.ID !== event.Corrects) continue;
    if (!event.Corrects && events.has(key(event))) continue;
    events.set(key(event),event);
  }
  return [...events.values()];
};

export function pointsFor(event,rules) {
  if (!outcome(event)) return [];
  const passed = event.Outcome==='PASS';
  const types = passed ? [] : ['TASK_FAILED'];
  if (passed && event.Attempt===1) types.push('TASK_FIRST_PASS');
  if (passed && event.Difficulty==='L3') types.push('L3_VERIFIED_SUCCESS');
  const comparison = event.Comparison;
  if (passed && comparison?.Verified && event.TaskKey && event.Environment && comparison.Task === event.TaskKey && comparison.Environment === event.Environment) {
    if (known(event.DurationMs) && known(comparison.DurationMs) && event.DurationMs < comparison.DurationMs) types.push('FASTER_THAN_BASELINE');
    if (event.Cost?.Confirmed && comparison.Cost?.Confirmed && event.Cost.Currency === comparison.Cost.Currency &&
        known(event.Cost.Amount) && known(comparison.Cost.Amount) && event.Cost.Amount < comparison.Cost.Amount) types.push('COST_EFFICIENT_SUCCESS');
  }
  if (!passed && event.RetryRequired) types.push('MODEL_RETRY_REQUIRED');
  if (!passed && event.IntegrationFailed) types.push('INTEGRATION_FAILURE');
  if (!passed && event.ContractViolation) types.push('CONTRACT_VIOLATION');
  if (!passed && event.RollbackVerified) types.push('CRITICAL_ROLLBACK');
  return types.map(EventType=>({EventType,Points:rules.Weights[EventType]}));
}

export function reputationScore(external,history,rules) {
  const rows = activeEvaluations(history).filter(outcome);
  const count = new Set(rows.map(event=>JSON.stringify([event.MissionID,event.TaskID]))).size;
  let bonus = 0, penalty = 0, basicBonus = 0;
  const awarded = new Set();
  for (const row of rows) for (const {EventType,Points} of pointsFor(row,rules)) {
    const award = JSON.stringify([row.MissionID,row.TaskID,EventType]);
    if (Points>0 && awarded.has(award)) continue;
    if (Points>0) awarded.add(award);
    if (Points<0) penalty -= Points;
    else if (row.Difficulty==='L1' || row.Difficulty==='UNKNOWN') basicBonus += Points;
    else bonus += Points;
  }
  bonus += Math.min(basicBonus,rules.L1BonusCap);
  const confidence = clamp(count/rules.ConfidenceSamples,0,1);
  const rawBonus = bonus, rawPenalty = penalty;
  bonus *= confidence;
  penalty *= confidence;
  if (bonus-penalty>rules.MaxAdjustment) bonus=penalty+rules.MaxAdjustment;
  if (penalty-bonus>rules.MaxAdjustment) penalty=bonus+rules.MaxAdjustment;
  const numeric = Number.isFinite(external) && external>=0 && external<=100;
  const internal = numeric ? Math.round(clamp(external+bonus-penalty,0,100)*100)/100 : null;
  const successes = new Map();
  for (const row of rows) successes.set(JSON.stringify([row.MissionID,row.TaskID]),row.Outcome==='PASS');
  return { ExternalBaselineScore:numeric?external:null, ObservedQualityScore:count?percent([...successes.values()].filter(Boolean).length/count):null,
    InternalAdjustedScore:internal, ReputationDelta:internal===null?null:Math.round((internal-external)*100)/100,
    BonusPoints:bonus, PenaltyPoints:penalty, RawBonusPoints:rawBonus, RawPenaltyPoints:rawPenalty, ScoreConfidence:confidence, EvidenceCount:count, ScoreVersion:rules.Version,
    LastInternalEvaluationAt:history.at(-1)?.Timestamp ?? null };
}

export function taskFit(profile,history,{kind,difficulty,largeRepository,tools=[],maxDurationMs,maxCost}={}) {
  const matches = activeEvaluations(history).filter(row=>outcome(row) && row.Kind===kind && row.Difficulty===difficulty &&
    (!largeRepository || row.LargeRepository===true) && tools.every(tool=>row.Tools?.includes(tool)) &&
    (maxDurationMs===undefined || known(row.DurationMs) && row.DurationMs<=maxDurationMs) &&
    (maxCost===undefined || row.Cost?.Confirmed && row.Cost.Currency===maxCost.Currency && known(row.Cost.Amount) && row.Cost.Amount<=maxCost.Amount));
  if (!matches.length) return null;
  const success = percent(matches.filter(row=>row.Outcome==='PASS').length/matches.length);
  return Number.isFinite(profile.ReliabilityScore) ? (success*3+profile.ReliabilityScore)/4 : success;
}
