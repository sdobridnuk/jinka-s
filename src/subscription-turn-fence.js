// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { writeSynced } from './mission-durable-io.js';
import { missionLock } from './mission-lock.js';
import { digestOf } from './agent-commitment.js';

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,100}$/;
const valid = value => typeof value === 'string' && identifier.test(value);
const terminal = new Set(['completed', 'failed', 'interrupted']);
const inflight = 'jinka-subscription-turn.inflight.json';
const receipts = 'jinka-turn-receipts';

async function sync(directory) {
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function validateDirectory(directory, reason) {
  const info = await lstat(directory);
  if (!info.isDirectory() || process.platform !== 'win32' && (info.uid !== process.getuid() || info.mode & 0o077)) {
    throw new Error(reason);
  }
}

async function validateAuthority(directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory) || await realpath(directory) !== directory) {
    throw new Error('CODEX_TURN_FENCE_SCOPE_DENIED');
  }
  await validateDirectory(directory, 'CODEX_TURN_FENCE_AUTHORITY_INVALID');
}

const readOptional = path => readFile(path, 'utf8').then(JSON.parse).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

export async function recoverTerminatedTurnFence(directory, identity, verifyContainment) {
  const { ExecutionID, ThreadID, TurnID, Token, EvidenceSHA256 } = identity;
  if (![ExecutionID, ThreadID, TurnID, Token].every(valid) || !/^[a-f0-9]{64}$/.test(EvidenceSHA256 ?? '') ||
      typeof verifyContainment !== 'function') throw Error('CODEX_TURN_RECOVERY_SCOPE_DENIED');
  await validateAuthority(directory);
  const store = join(directory, receipts);
  await validateDirectory(store, 'CODEX_TURN_RECEIPT_AUTHORITY_INVALID');
  const unlock = await missionLock(directory, '.turn-recovery').acquire();
  try {
    const releasePath = join(store, ExecutionID + '.local-release.json');
    const claimPath = join(directory, inflight);
    const [existing, ack, claim] = await Promise.all([readOptional(releasePath),
      readOptional(join(store, ExecutionID + '.accepted.json')), readOptional(claimPath)]);
    const matchesClaim = row => row?.ExecutionID === ExecutionID && row.ThreadID === ThreadID && row.Token === Token;
    if (!matchesClaim(ack) || ack.TurnID !== TurnID || existing &&
        (existing.AckSHA256 !== digestOf(ack) || existing.EvidenceSHA256 !== EvidenceSHA256 ||
          !matchesClaim(existing.Claim)) || !existing && !matchesClaim(claim)) {
      throw Error('CODEX_TURN_RECOVERY_IDENTITY_MISMATCH');
    }
    if (existing && claim?.ExecutionID !== ExecutionID) return existing;
    if (!matchesClaim(claim) || await verifyContainment() !== true) throw Error('CODEX_TURN_RECOVERY_CONTAINMENT_UNVERIFIED');
    const receipt = existing ?? { Kind: 'CODEX_LOCAL_TURN_RELEASE_V1', ExecutionID, ThreadID, TurnID,
      Claim: claim, AckSHA256: digestOf(ack), EvidenceSHA256, ReleasedAt: new Date().toISOString() };
    if (existing && digestOf(claim) !== digestOf(existing.Claim)) throw Error('CODEX_TURN_RECOVERY_IDENTITY_MISMATCH');
    if (!existing) {
      const temporary = join(store, '.release-' + randomUUID());
      await writeSynced(temporary, JSON.stringify(receipt), 'wx');
      try { await link(temporary, releasePath); } finally { await unlink(temporary); }
      await sync(store);
    }
    if (digestOf(await readOptional(claimPath)) !== digestOf(claim)) throw Error('CODEX_TURN_FENCE_OWNERSHIP_CHANGED');
    await unlink(claimPath);
    await sync(directory);
    return receipt;
  } finally { await unlock(); }
}

export async function inspectSubscriptionTurnFence(directory) {
  await validateAuthority(directory);
  const claim = await readFile(join(directory, inflight), 'utf8').then(JSON.parse).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (claim === undefined) return { State: 'AVAILABLE' };
  if (!valid(claim?.ExecutionID) || !valid(claim.ThreadID) || !valid(claim.Token)) {
    throw new Error('CODEX_TURN_FENCE_OWNERSHIP_CHANGED');
  }
  const { ExecutionID, ThreadID } = claim;
  const receiptDirectory = join(directory, receipts);
  await validateDirectory(receiptDirectory, 'CODEX_TURN_RECEIPT_AUTHORITY_INVALID');
  const accepted = await readFile(join(receiptDirectory, ExecutionID + '.accepted.json'), 'utf8').then(JSON.parse).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!accepted) return { State: 'OUTCOME_UNKNOWN', ExecutionID, ThreadID };
  if (accepted.Token !== claim.Token || accepted.ExecutionID !== ExecutionID ||
      accepted.ThreadID !== ThreadID || !valid(accepted.TurnID)) throw new Error('CODEX_TURN_FENCE_ACKNOWLEDGMENT_INVALID');
  return { State: 'TURN_ACKNOWLEDGED', ExecutionID, ThreadID, TurnID: accepted.TurnID };
}

export async function acquireSubscriptionTurnFence(directory, { ExecutionID, ThreadID }) {
  if (!valid(ExecutionID) || !valid(ThreadID)) throw new Error('CODEX_TURN_FENCE_SCOPE_DENIED');
  await validateAuthority(directory);
  const receiptDirectory = join(directory, receipts);
  await mkdir(receiptDirectory, { mode: 0o700, recursive: true });
  await validateDirectory(receiptDirectory, 'CODEX_TURN_RECEIPT_AUTHORITY_INVALID');
  const receipt = join(receiptDirectory, ExecutionID + '.json');
  const acknowledgment = join(receiptDirectory, ExecutionID + '.accepted.json');
  const path = join(directory, inflight);
  const claim = { Token: randomUUID(), ExecutionID, ThreadID, CreatedAt: new Date().toISOString() };
  try { await writeSynced(path, JSON.stringify(claim), 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('CODEX_TURN_FENCE_OUTSTANDING', { cause: error });
    throw error;
  }
  await sync(directory);
  const known = file => lstat(file).then(() => true).catch(error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  const [completed, accepted, recovered] = await Promise.all([known(receipt), known(acknowledgment),
    known(join(receiptDirectory, ExecutionID + '.local-release.json'))]);
  if (completed || accepted || recovered) {
    await unlink(path);
    await sync(directory);
    throw new Error(completed ? 'CODEX_TURN_FENCE_ALREADY_COMPLETED' : 'CODEX_TURN_FENCE_ALREADY_ACKNOWLEDGED');
  }
  let dispatched = false;
  let released = false;
  let boundTurnID;
  async function release() {
    if (released) throw new Error('CODEX_TURN_FENCE_ALREADY_RELEASED');
    const current = JSON.parse(await readFile(path, 'utf8'));
    if (current.Token !== claim.Token || current.ExecutionID !== ExecutionID || current.ThreadID !== ThreadID) {
      throw new Error('CODEX_TURN_FENCE_OWNERSHIP_CHANGED');
    }
    await unlink(path);
    await sync(directory);
    released = true;
  }
  return Object.freeze({
    markDispatched() {
      if (released || dispatched) throw new Error('CODEX_TURN_FENCE_DISPATCH_SCOPE');
      dispatched = true;
    },
    async bindTurn(turnID) {
      if (!dispatched || released || boundTurnID || !valid(turnID)) {
        throw new Error('CODEX_TURN_FENCE_ACKNOWLEDGMENT_INVALID');
      }
      await writeSynced(acknowledgment, JSON.stringify({ Token: claim.Token, ExecutionID, ThreadID, TurnID: turnID }), 'wx');
      await sync(receiptDirectory);
      boundTurnID = turnID;
    },
    async releaseUnsent() {
      if (dispatched) throw new Error('CODEX_TURN_FENCE_TURN_UNCERTAIN');
      await release();
    },
    async releaseTerminal({ threadId, turn }, { retainLocal = false } = {}) {
      if (!boundTurnID || threadId !== ThreadID || turn?.id !== boundTurnID || !terminal.has(turn.status)) {
        throw new Error('CODEX_TURN_FENCE_TERMINAL_UNVERIFIED');
      }
      await writeSynced(receipt, JSON.stringify({ ExecutionID, ThreadID, TurnID: turn.id,
        Outcome: turn.status, FinishedAt: new Date().toISOString() }), 'wx');
      await sync(receiptDirectory);
      if (!retainLocal) await release();
    }
  });
}
