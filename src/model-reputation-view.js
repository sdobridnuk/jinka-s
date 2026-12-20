// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

const number = value => value===null || value===undefined ? 'UNKNOWN' : String(value);
const signed = value => value>0 ? '+'+value : number(value);
const graph = points => points.map(value=>Number.isFinite(value)?'▁▂▃▄▅▆▇█'[Math.min(7,Math.floor(value*8/100))]:'?').join('');
const values = row => [row.ModelID,row.ReasoningEffort,number(row.ExternalBaselineScore),number(row.InternalAdjustedScore),
  signed(row.ReputationDelta),number(row.ScoreConfidence===0?null:row.ScoreConfidence)];

export function reputationView(report) {
  const {Mode,Profiles,Snapshot,Rules}=report;
  if (Mode==='rules') return ['REPUTATION RULES '+Rules.Version,
    ...Object.entries(Rules.Weights).map(([event,points])=>event+' '+signed(points)),
    'Adjustment limit ±'+Rules.MaxAdjustment,'L1 positive cap '+Rules.L1BonusCap,'Confidence samples '+Rules.ConfidenceSamples];
  if (Mode==='history') return ['MODEL REPUTATION HISTORY',...Profiles.flatMap(profile=>[
    profile.ProfileID+'  '+graph(profile.History.map(item=>item.NewScore))+'  '+
      profile.History.map(item=>number(item.NewScore)).join(' → '),
    ...profile.History.map(item=>item.Timestamp+' '+item.TaskID+' '+item.EventType+' '+signed(item.DeltaPoints)+
       ' '+item.Points.map(point=>point.EventType).join(', '))
  ])];
  const table = ['MODEL REPUTATION TABLE','Model | Reasoning | External | Internal | Delta | Confidence',
    ...Profiles.map(row=>values(row).join(' | ')), 'Frozen snapshot '+Snapshot.ID];
  if (!['compare','reasoning','reputation'].includes(Mode)) return table;
  return [...table,...Profiles.flatMap(row=>[
    row.ProfileID+'  tasks '+row.EvidenceCount+'  observed '+number(row.ObservedQualityScore)+'  bonus '+Math.round(row.BonusPoints*100)/100+'  penalty '+Math.round(row.PenaltyPoints*100)/100,
    ...Object.entries(row.ByDifficulty).filter(([,tier])=>tier.EvidenceCount).map(([tier,score])=>
      tier+'  tasks '+score.EvidenceCount+'  observed '+number(score.ObservedQualityScore)),
    ...row.ExternalMeasurements.map(item=>item.Benchmark+' '+item.Version+' '+item.OriginalScore+' '+item.Unit)
  ])];
}
