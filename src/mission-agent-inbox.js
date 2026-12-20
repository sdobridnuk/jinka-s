// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { appendSynced } from './mission-durable-io.js';

const safe = (value) => { if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value)) throw new Error(`Invalid agent ID: ${value}`); return value; };
const writes = new Map();
const allowed = { QUEUED: ['DISPATCHING', 'DELIVERED', 'FAILED', 'CANCELLED'],
  DISPATCHING: ['DELIVERED'], DELIVERED: ['ACKNOWLEDGED', 'FAILED'],
  ACKNOWLEDGED: [], FAILED: ['QUEUED'], CANCELLED: [] };

export const agentInbox = (missionDirectory, agentID) => {
  const file = join(missionDirectory, 'inboxes', `${safe(agentID)}.jsonl`);
  const flush = () => writes.get(file) ?? Promise.resolve();
  const history = async () => {
    let raw;
    try { raw = await readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const byID = new Map();
    for (const line of raw.split(/\r?\n/).filter(Boolean)) {
      const event = JSON.parse(line); byID.set(event.MessageID, { ...(byID.get(event.MessageID) ?? {}), ...event });
    }
    return [...byID.values()];
  };
  const write = (fn) => {
    const operation = flush().then(fn);
    const guarded = operation.catch(() => {});
    writes.set(file, guarded);
    guarded.then(() => { if (writes.get(file) === guarded) writes.delete(file); });
    return operation;
  };
  const append = async (record) => {
    await mkdir(join(missionDirectory, 'inboxes'), { recursive: true });
    await appendSynced(file, `${JSON.stringify(record)}\n`);
    return record;
  };
  const queue = ({ missionID, taskID = null, executionID = null, sender = 'OWNER', text, messageID = null,
    authorization = null, type = null, authorize }) => write(async () => {
    await authorize?.();
    if (typeof text !== 'string' || !text.trim()) throw new Error('Agent message is empty');
    const messages = await history();
    const prior = messageID && messages.find((item) => item.MessageID === messageID);
    if (prior) {
      if (prior.TaskID !== taskID || prior.MessageText !== text || prior.SenderIdentity !== sender ||
        prior.AuthorizationScope?.ProjectID !== authorization?.ProjectID ||
        prior.AuthorizationScope?.Role !== authorization?.Role ||
        prior.AuthorizationScope?.ExecutionID !== authorization?.ExecutionID || (prior.Type ?? null) !== type) throw new Error('MESSAGE_ID_CONFLICT');
      return prior;
    }
    return append({ MessageID: messageID ?? `message-${randomUUID()}`, MissionID: missionID, TaskID: taskID, AgentID: agentID,
      ...(authorization ? { SenderIdentity: sender, AuthorizationScope: authorization, Kind: 'SIGNAL',
        Sequence: (messages.at(-1)?.Sequence ?? 0) + 1, ...(type ? { Type: type } : {}) } : {}),
      ExecutionID: executionID, Sender: sender, Recipient: agentID, MessageText: text,
      CreatedAt: new Date().toISOString(), DeliveredAt: null, DeliveryStatus: 'QUEUED',
      Acknowledgement: null, FailureReason: 'WAITING_FOR_AGENT' });
  });
  const transition = (messageID, status, fields = {}) => write(async () => {
    const current = (await history()).find((item) => item.MessageID === messageID);
    if (!current) throw new Error(`Unknown agent message: ${messageID}`);
    if (!allowed[current.DeliveryStatus]?.includes(status)) throw new Error(`Invalid message transition: ${current.DeliveryStatus} -> ${status}`);
    const event = { MessageID: messageID, DeliveryStatus: status,
      ...(status === 'DELIVERED' ? { DeliveredAt: new Date().toISOString(), FailureReason: null } : {}), ...fields };
    await append(event);
    return { ...current, ...event };
  });
  const dispatch = (taskID, executionID, prepare) => write(async () => {
    const pending = (await history()).filter((message) => message.TaskID === taskID &&
      message.DeliveryStatus === 'QUEUED');
    const prepared = prepare?.(pending);
    for (const message of pending) await append({ MessageID: message.MessageID,
      DeliveryStatus: 'DISPATCHING', ExecutionID: executionID, DispatchStartedAt: new Date().toISOString() });
    return { pending, prepared };
  });
  return Object.freeze({ queue, history, transition, dispatch, pending: async () =>
    (await history()).filter((message) => message.DeliveryStatus === 'QUEUED'), flush });
};

export const runtimeMessageCapability = (runtime) => ({ Runtime: runtime,
  LiveInjection: false, Delivery: 'NEXT_EXECUTION_BOUNDARY' });
