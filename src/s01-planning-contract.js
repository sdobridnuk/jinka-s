// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

export const s01FirstMissionID = 'S01_LIVE_V2';
export const s01SecondMissionID = 'S01_LIVE_V2_ATTEMPT_2';
export const s01ThirdMissionID = 'S01_LIVE_V2_ATTEMPT_3';
export const s01FourthMissionID = 'S01_LIVE_V2_ATTEMPT_4';
export const s01FifthMissionID = 'S01_LIVE_V2_ATTEMPT_5';
export const s01SixthMissionID = 'S01_LIVE_V2_ATTEMPT_6';
export const s01SeventhMissionID = 'S01_LIVE_V2_ATTEMPT_7';
export const recoveredS01 = id => [s01FourthMissionID,s01FifthMissionID,s01SixthMissionID,s01SeventhMissionID].includes(id);
const roles = { architecture:'coding', coding:'coding', testing:'test', review:'review' };
export const s01Mission = missionID => [s01FirstMissionID,s01SecondMissionID,s01ThirdMissionID].includes(missionID) || recoveredS01(missionID);
export const s01PlanningAttempts = missionID => [s01SecondMissionID,s01ThirdMissionID].includes(missionID)?2:1;

export const s01RequiredRuns = (story,id) => recoveredS01(id) ?
  Object.keys(story.WorkerProfiles).length+1 : story.MaxWorkerRuns+s01PlanningAttempts(id)-1;

export function verifyS01Plan(tasks, workerProfiles, parseAcceptance) {
  const required = [...Object.keys(roles),'integration'];
  const byID = new Map(tasks.map(task=>[task.TaskID,task]));
  const failures = [];
  for (const taskID of required) {
    const task=byID.get(taskID);
    const expectedKind=roles[taskID] ?? 'integration';
    if (!task) { failures.push('Missing task '+taskID); continue; }
    if (task.Kind!==expectedKind) failures.push(taskID+' must have Kind '+expectedKind);
    if (expectedKind!=='integration' && (!workerProfiles[taskID] || task.AssignedProfileID!==workerProfiles[taskID]))
      failures.push(taskID+' must have AssignedProfileID '+workerProfiles[taskID]);
    if (task.OwnerQuotes!==undefined && (!Array.isArray(task.OwnerQuotes) || task.OwnerQuotes.length))
      failures.push(taskID+' must omit OwnerQuotes or leave it as []. Controller supplies the owner constraints from the original request.');
    const acceptance=parseAcceptance(task.Acceptance);
    if (!acceptance.commands.length) failures.push(taskID+' requires an executable acceptance check');
    if (acceptance.criteria.length || task.Acceptance.tests.some(test=>typeof test!=='object' || !Array.isArray(test?.args)))
      failures.push(taskID+' has an invalid acceptance command');
  }
  for (const id of byID.keys()) if (!required.includes(id)) failures.push('Unexpected task '+id);
  const dependenciesOf=id=>{
    const found=new Set();
    function visit(taskID) {
      if (found.has(taskID)) return;
      found.add(taskID);
      for (const dependency of byID.get(taskID)?.Dependencies ?? []) visit(dependency);
    }
    for (const dependency of byID.get(id)?.Dependencies ?? []) visit(dependency);
    return found;
  };
  for (const id of ['testing','review']) {
    if (byID.has(id) && !dependenciesOf(id).has('coding')) failures.push(id+' must depend on coding');
  }
  if (byID.has('integration')) {
    const coverage=dependenciesOf('integration');
    for (const taskID of Object.keys(roles)) if (!coverage.has(taskID))
      failures.push('integration must depend on '+taskID);
  }
  if (failures.length) throw new Error(failures.join('; '));
}
