// SPDX-License-Identifier: MIT

import { inputDigest } from './mission-cli-input.js';
import { s01PlanningAttempts, recoveredS01 } from './s01-planning-contract.js';

export function s01RunEnvelope(config, story, grant, participants) {
  const profile=id=>{
    const row=config.profiles.find(entry=>entry.ProfileID===id);
    if (!row || row.Enabled===false || row.Availability!=='AVAILABLE' || row.AuthStatus!=='CONFIRMED')
      throw Error('S01 assigned model profile unavailable: '+id);
    return {ProfileID:id,Provider:row.Provider,ModelID:row.ModelID,ReasoningEffort:row.ReasoningEffort,
      Runtime:row.Runtime,EndpointProfile:row.EndpointProfile,BillingClass:row.BillingClass};
  };
  const Planning=recoveredS01(grant.MissionID) ? 0 : s01PlanningAttempts(grant.MissionID);
  return {MissionID:grant.MissionID,ProjectID:grant.ProjectID,CandidateBranch:grant.CandidateBranch,
    BaseSHA:grant.BaseSHA,OwnerPromptSHA256:grant.PromptSHA256,IntegrationPolicy:'ONE_TIME_CANDIDATE',
    ...(recoveredS01(grant.MissionID) ? {RecoveredPlanSHA256:grant.RecoveredPlanSHA256,CouncilStage:"BEFORE_WORKERS"} : {}),
    Supervisor:profile(config.supervisor.profileID),Planning,FinalReview:1,
    Workers:Object.entries(story.WorkerProfiles).map(([TaskID,id])=>({TaskID,...profile(id)})),
    Council:{CouncilID:grant.CouncilID,Participants:participants.map(member=>({ID:member.ID,Role:member.Role,
      ...profile(member.ProfileID)}))}};
}

export const s01ExecutionPlanDigest=(...args)=>inputDigest(JSON.stringify(s01RunEnvelope(...args)));
