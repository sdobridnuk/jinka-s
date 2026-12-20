import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
const check = (file, body) => "import assert from 'node:assert/strict';\nimport * as lib from './" + file + "';\n" + body + '\n';
const page = 'export const pageCount = (count, size) => Math.ceil(count / size);\n';
const pageCheck = check('pages.mjs','assert.equal(lib.pageCount(20, 10), 2);\nassert.equal(lib.pageCount(21,10),3);');
const sanitizer = 'export const label = value => String(value).replace(/[\\u0000-\\u001f\\u007f]/gu, "");\n';
const conversions = Object.fromEntries([['minutes',60],['hours',3600],['days',86400],['weeks',604800]].map(([id,k]) =>
  [id,{[id+'.mjs']:'export const seconds = n => n * '+k+';\n',[id+'.test.mjs']:check(id+'.mjs','assert.equal(lib.seconds(2), '+2*k+');')}]));
export const changes = {
  BUG_FIX_AND_PROOF:{fix:{'pages.mjs':page},proof:{'boundary.test.mjs':pageCheck}},
  PARALLEL_ENGINEERING:conversions,
  WORKER_FAILURE_RECOVERY:{fault:{'expected.txt':'unreachable'},independent:{'result.txt':'independent work completed\n'}},
  QUALITY_SECURITY_REVIEW:{sanitize:{'labels.mjs':sanitizer},review:{'labels.test.mjs':check('labels.mjs','assert.equal(lib.label("safe title"), "safe title");\nassert.equal(lib.label("a"+String.fromCharCode(27)+"b"),"ab");')}}
};
export const taskPlan = (scenario, profileID) => Object.entries(changes[scenario]).map(([TaskID,files]) => {
  const artifact=Object.keys(files)[0];
  return {TaskID,Title:TaskID,Description:'Implement and verify '+Object.keys(files).join(', '),Kind:'coding',AssignedProfileID:profileID,Acceptance:{artifacts:Object.keys(files),tests:[{
    name:'check-'+TaskID,command:'node',args:artifact.endsWith('.mjs')?['--check',artifact]:['-e','require("node:fs").accessSync('+JSON.stringify(artifact)+')'] }]}};
});
export const seed = async (directory, m) => {
  await mkdir(directory,{recursive:true});
  const git=(...args)=>execFileSync('git',args,{cwd:directory,windowsHide:true,stdio:'pipe'});
  await writeFile(join(directory,'PROJECT.md'),'# Jinka Community Lab\n\n'+m.DisplayName+'\n',{flag:'wx'});
  if(m.ScenarioID==='BUG_FIX_AND_PROOF'){
    await writeFile(join(directory,'pages.mjs'),page.replace('Math.ceil(count / size)','Math.floor(count / size) + 1'));
    await writeFile(join(directory,'original.test.mjs'),pageCheck);
    const before=spawnSync(process.execPath,['--test','original.test.mjs'],{cwd:directory,encoding:'utf8',windowsHide:true});
    if(before.status!==1 || !before.stdout.includes('AssertionError')) throw new Error('Missing baseline failure');
    await writeFile(join(directory,'../baseline-test.txt'),before.stdout);
  }
  git('init','-b','main');git('add','.');git('-c','user.name=Community Lab','-c','user.email=lab@example.invalid','commit','-m','Seed isolated scenario');
  git('config','user.name','Community Lab');git('config','user.email','lab@example.invalid');
};
