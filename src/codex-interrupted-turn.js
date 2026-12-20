// SPDX-License-Identifier: MIT
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { boundedSubscriptionOperation } from './goal-subscription-turn.js';
import { inspectSubscriptionTurnFence } from './subscription-turn-fence.js';

const terminal = new Set(['completed', 'interrupted', 'failed']);

export async function inspectArchivedCodexWorkerTurn(directory, request, signal) {
  const before = await inspectSubscriptionTurnFence(directory);
  if (before.State !== 'TURN_ACKNOWLEDGED') return before;
  signal?.throwIfAborted();
  const threadId = before.ThreadID;
  const read = async (method, params) => boundedSubscriptionOperation(transport =>
    request(method, { threadId, ...params }, { signal: signal ? AbortSignal.any([signal, transport]) : transport }),
  5000, 'CODEX_ARCHIVED_TURN_READ_TIMEOUT');
  const verifyThread = async () => {
    const { thread } = await read('thread/read', { includeTurns: false });
    if (thread?.id !== threadId || thread.status?.type !== 'notLoaded') {
      throw new Error('CODEX_ARCHIVED_THREAD_UNVERIFIED');
    }
  };
  await verifyThread();
  const page = await read('thread/turns/list', { limit: 2, itemsView: 'notLoaded' });
  const [turn] = Array.isArray(page?.data) ? page.data : [];
  if (page?.data?.length !== 1 || page.nextCursor != null || turn?.id !== before.TurnID ||
      !Array.isArray(turn.items) || turn.items.length || !terminal.has(turn.status)) {
    throw new Error('CODEX_ARCHIVED_TURN_UNVERIFIED');
  }
  await verifyThread();
  signal?.throwIfAborted();
  const after = await inspectSubscriptionTurnFence(directory);
  if (Object.keys(before).some(key => before[key] !== after[key])) {
    throw new Error('CODEX_ARCHIVED_TURN_FENCE_CHANGED');
  }
  return { ...before, State: 'ARCHIVED_TERMINAL_VERIFIED', TurnStatus: turn.status };
}

export async function readCodexInterruptedTurn(executable, threadID, expectedTurnID) {
  const child=spawn(executable,['app-server','--listen','stdio://'],{windowsHide:true,stdio:['pipe','pipe','ignore']});
  const pending=new Map();
  let id=0;
  const reader=createInterface({input:child.stdout});
  reader.on('line',line=>{
    try { const message=JSON.parse(line); pending.get(message.id)?.resolve(message); } catch { return; }
  });
  const stop = error => { for(const item of pending.values()) item.reject(error); };
  child.on('error',stop);
  child.stdin.on('error',stop);
  child.on('exit',()=>stop(new Error('Codex app-server closed before inspection completed')));
  const timer=setTimeout(()=>stop(new Error('Timed out reading the archived Codex turn')),15000);
  const request=async(method,params)=>{
    const key=++id;
    const result=await new Promise((resolve,reject)=>{
      pending.set(key,{resolve,reject});
      child.stdin.write(JSON.stringify({id:key,method,params})+'\n');
    }).finally(()=>pending.delete(key));
    if (result.error || !result.result) throw new Error('Codex inspection failed: '+method);
    return result.result;
  };
  try {
    await request('initialize',{clientInfo:{name:'jinka_recovery',version:'1.0.0'},capabilities:{experimentalApi:true}});
    child.stdin.write('{"method":"initialized"}\n');
    const {thread}=await request('thread/read',{threadId:threadID,includeTurns:true});
    const turns=thread?.turns?.filter(turn=>turn.id===expectedTurnID);
    if (thread?.id!==threadID || thread.status?.type!=='notLoaded' || turns?.length!==1 ||
        turns[0].status!=='interrupted') throw new Error('Codex did not confirm the exact interrupted turn');
    const {rateLimits}=await request('account/rateLimits/read',{});
    const windows=[rateLimits?.primary,rateLimits?.secondary].filter(Boolean);
    if (!windows.length || windows.some(window=>!Number.isFinite(window.usedPercent) || window.usedPercent>=100))
      throw new Error('Codex subscription availability not confirmed');
    return {ThreadID:threadID,TurnID:expectedTurnID,TurnStatus:'interrupted',RateLimitWindows:windows.map(window=>({
      UsedPercent:window.usedPercent,WindowMinutes:window.windowDurationMins,ResetsAt:window.resetsAt})),ObservedAt:new Date().toISOString()};
  } finally {
    clearTimeout(timer);
    reader.close();
    child.stdin.end();
    const exited=new Promise(resolve=>child.once('exit',resolve));
    if (child.exitCode===null && child.signalCode===null) {
      await Promise.race([exited,delay(1200)]);
      if (child.exitCode===null && child.signalCode===null) child.kill();
    }
  }
}

