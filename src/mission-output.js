// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { eventSourceTimestamp } from './activity-timestamp.js';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { appendSynced } from './mission-durable-io.js';

export function runtimeTokenUsage(events) {
  const turns = events.filter(event => event.type === 'turn.completed' &&
    Number.isSafeInteger(event.usage?.input_tokens) && event.usage.input_tokens >= 0 &&
    Number.isSafeInteger(event.usage?.output_tokens) && event.usage.output_tokens >= 0);
  if (!turns.length) return null;
  const counts = {};
  for (const key of ['input_tokens', 'output_tokens', 'reasoning_tokens']) {
    const amounts = turns.map(({usage}) => key === 'reasoning_tokens' ?
      usage.reasoning_tokens ?? usage.reasoning_output_tokens : usage[key]);
    if (!amounts.every(amount => Number.isSafeInteger(amount) && amount >= 0)) continue;
    const total = amounts.reduce((sum, amount) => sum + amount, 0);
    if (Number.isSafeInteger(total)) counts[key] = total;
  }
  return counts;
}

const stores = new Map();
const eventType = (event) => {
  if (event.type === 'item.completed' && event.item?.type === 'agent_message') return 'AGENT_MESSAGE';
  if (event.type === 'item.started' && event.item?.type === 'command_execution') return 'TOOL_STARTED';
  if (event.type === 'item.completed' && event.item?.type === 'command_execution') return 'COMMAND_EXECUTION';
  if (event.type === 'item.completed' && event.item?.type === 'file_change') return 'FILE_CHANGED';
  if (event.type === 'item.completed' && event.item?.type === 'file_read') return 'FILE_READ';
  if (event.type === 'item.completed' && event.item?.type === 'tool_result') return 'TOOL_COMPLETED';
  if (event.type === 'api.transport') return 'TRANSPORT_DIAGNOSTIC';
  if (event.type === 'turn.completed') return 'TURN_COMPLETED';
  if (event.type === 'error' || event.type === 'turn.failed') return 'ERROR';
  return event.type === 'item.started' ? 'TOOL_STARTED' : event.type === 'item.completed' ? 'TOOL_COMPLETED' : 'WARNING';
};

export const normalizeAgentEvent = (raw, meta) => ({ ...meta, EventType: eventType(raw),
  RuntimeModel: raw.served_model ?? null, Payload: raw, Provenance: 'stdout' });

export const missionOutputStore = (file) => {
  if (stores.has(file)) return stores.get(file);
  let chain = Promise.resolve(); let sequence = 0; const listeners = new Set();
  const ready = readFile(file, 'utf8').then((raw) => {
    for (const line of raw.split(/\r?\n/).filter(Boolean)) sequence = Math.max(sequence, JSON.parse(line).Sequence);
  }, (error) => { if (error.code !== 'ENOENT') throw error; });
  const replay = async ({ after = 0, taskID = null, workerID = null } = {}) => {
    let raw;
    try { raw = await readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return { events: [], gap: false, lastSequence: 0 }; throw error; }
    const all = raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    const newer = all.filter((event) => event.Sequence > after);
    return { events: newer.filter((event) => (!taskID || event.TaskID === taskID) &&
      (workerID === null || event.WorkerID === workerID)),
    gap: newer.length > 0 && newer[0].Sequence !== after + 1,
    lastSequence: all.at(-1)?.Sequence ?? 0 };
  };
  const append = (event) => {
    const operation = chain.then(async () => {
      await ready;
      await mkdir(dirname(file), { recursive: true });
      const sourceTime = eventSourceTimestamp(event) ?? event.Timestamp;
      const record = { ...event, ...(typeof sourceTime === 'string' ? { SourceTimestamp: sourceTime } : {}), Sequence: ++sequence, Timestamp: new Date().toISOString() };
      await appendSynced(file, `${JSON.stringify(record)}\n`);
      for (const listener of listeners) listener(record);
      return record;
    });
    chain = operation.catch(() => {});
    return operation;
  };
  const wait = async (options = {}) => {
    const initial = await replay(options);
    if (initial.events.length || initial.gap) return initial;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { listeners.delete(wake); replay(options).then(resolve); }, 20000);
      const wake = () => { clearTimeout(timer); listeners.delete(wake); replay(options).then(resolve); };
      listeners.add(wake);
    });
  };
  const store = Object.freeze({ append, replay, wait, subscribe: (listener) => {
    listeners.add(listener); return () => listeners.delete(listener);
  }, flush: () => chain });
  stores.set(file, store);
  return store;
};

export const agentLineParser = (meta, append, provenance = 'stdout') => {
  let pending = ''; const decoder = new StringDecoder('utf8');
  const consume = (text) => {
    pending += text;
    const tasks = [];
    for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
      const line = pending.slice(0, end).replace(/\r$/, ''); pending = pending.slice(end + 1);
      if (!line) continue;
      if (provenance === 'stderr') tasks.push(append({ ...meta, EventType: 'WARNING', Payload: line, Provenance: 'stderr', RuntimeModel: null }));
      else {
        try { tasks.push(append(normalizeAgentEvent(JSON.parse(line), meta))); }
        catch { tasks.push(append({ ...meta, EventType: 'WARNING', Payload: line, Provenance: 'stdout', RuntimeModel: null })); }
      }
    }
    return Promise.all(tasks);
  };
  const feed = (chunk) => consume(decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  const end = () => { const tail = decoder.end(); return pending || tail ? consume(`${tail}\n`) : Promise.resolve([]); };
  return { feed, end };
};
