import {writeFile} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import {changes} from './fixtures.mjs';
const scenario=process.argv[2];
if(scenario==='IDEA_TO_CODE') await import('../sponsor-demo/WORKER.mjs');
else {
 let prompt='';for await(const data of process.stdin)prompt+=data;
 const {TaskID}=JSON.parse(prompt.split('\n')[1]);const files=changes[scenario]?.[TaskID];
 if(!files) throw new Error('Unknown fixture task');
 const emit=item=>console.log(JSON.stringify({type:'item.completed',item}));
 emit({type:'agent_message',text:'Local check started for '+TaskID});
 await wait(1200);
 if(scenario==='WORKER_FAILURE_RECOVERY' && TaskID==='fault') {console.error('Deliberate local Worker failure before artifact creation');process.exitCode=23;}
 else{
  for(const [name,contents] of Object.entries(files)){
   await writeFile(name,contents);
   emit({type:'file_change',changes:[{path:name,kind:'edit'}]});
  }
  emit({type:'agent_message',text:JSON.stringify({summary:'Completed '+TaskID,link:Object.keys(files)[0]})});
 }
}
