import {realpathSync,readFileSync,readdirSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {scenarioByID} from '../../src/showcase-catalog.js';
export const dataRoot=fileURLToPath(new URL('./',import.meta.url));
export const projectFor=(id,base) => {
 const match=/^lab-(s\d\d)-([a-f\d-]{36})$/u.exec(id);
 if(!match) throw new Error('Invalid isolated project ID');
 const m=scenarioByID(match[1]), dir=join(dataRoot,'sessions',match[2]);
 const request=JSON.parse(readFileSync(join(dir,'request.json'),'utf8'));
 if(request.ProjectID!==id || request.ScenarioID!==m.ScenarioID) throw new Error('Project binding mismatch');
 const path=join(dir,'project');
 if(realpathSync.native(path).toLowerCase()!==resolve(path).toLowerCase())throw new Error('Unresolved project boundary');
 return {...base,ProjectID:id,DisplayName:'Jinka Community Lab · '+m.DisplayName,RootDirectory:path,GitRepository:path,AllowedWorkDirectories:[path]};
};
export const extendLab = (app,base) => {
 const register=p=>{
   const expected=projectFor(p.ProjectID,base);
   return app.projects.register(expected);
 };
 if(existsSync(join(dataRoot,'sessions'))) for(const dir of readdirSync(join(dataRoot,'sessions'))){
   const receipt=join(dataRoot,'sessions',dir,'request.json');
   if(!existsSync(receipt))continue;
   const request=JSON.parse(readFileSync(receipt,'utf8')); if(request.ProjectID)register(request);
 }
 const aiTeam=async()=>{
  const team=await app.aiTeam();
  const project=p=>p?.ProfileID==='DEMO_LOCAL_FIXTURE' && p.Runtime==='LocalFixture' && p.Enabled!==false &&
    p.Blockers?.length===1 && p.Blockers[0]==='RUNTIME_UNSUPPORTED' ?
    {...p,Availability:'LOCAL ADAPTER',RoleNote:'Controller has a deterministic local planning adapter; model pool and benchmark are separate.'}:p;
  const primary=project(team.primary);
  return {...team,primary,supervisors:team.supervisors.map(project),primaryError:primary!==team.primary?null:team.primaryError};
 };
 return {...app,aiTeam,registerProject:p=>p.ProjectID.startsWith('lab-')?register(p):app.registerProject(p)};
};
