// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, readFile, unlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { resolve } from 'node:path';

export const windowsControllerPipe = (configPath, identity) =>
  '\\\\.\\pipe\\jinka-' + createHash('sha256').update(`${resolve(configPath)}:${identity}`).digest('hex').slice(0, 24);

export const controllerProof = (details, nonce) => createHmac('sha256', details.Token)
  .update(JSON.stringify(['jinka-controller-proof-v1', details.PID, details.InstanceIdentity, details.StartedAt, nonce]))
  .digest('hex');

const pidPresent = (pid) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
};

const absent = (address) => new Promise((done, reject) => {
  const socket = createConnection(address);
  socket.setTimeout(1500, () => socket.destroy(new Error('Controller pipe probe timed out')));
  socket.once('connect', () => { socket.destroy(); done(false); });
  socket.once('error', (error) => { if (error.code === 'ENOENT') done(true); else reject(error); });
});

export const verifyWindowsController = async (socket, details) => {
  const nonce = randomBytes(32).toString('hex');
  const expected = controllerProof(details, nonce);
  const result = await new Promise((done, reject) => {
    let buffer = '';
    const finish = (error, proof) => {
      clearTimeout(timer);
      socket.off('data', receive);
      socket.off('error', finish);
      socket.off('close', onClose);
      if (error) reject(error); else done(proof);
    };
    const onClose = () => finish(new Error('Controller pipe closed before ownership was verified'));
    const receive = (chunk) => {
      buffer += chunk;
      if (buffer.length > 4096) return finish(new Error('Invalid Controller ownership response'));
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        const reply = JSON.parse(buffer.slice(0, newline));
        finish(null, reply.id === nonce ? reply.result : null);
      } catch { finish(new Error('Invalid Controller ownership response')); }
    };
    const timer = setTimeout(() => finish(new Error('Controller ownership probe timed out')), 1500);
    socket.on('data', receive);
    socket.once('error', finish);
    socket.once('close', onClose);
    socket.write(`${JSON.stringify({ id: nonce, method: 'health_proof', params: { nonce } })}\n`);
  });
  if (typeof result !== 'string' || !/^[a-f0-9]{64}$/.test(result) ||
      !timingSafeEqual(Buffer.from(result, 'hex'), Buffer.from(expected, 'hex'))) {
    throw new Error('Controller pipe ownership could not be verified');
  }
};

export const readWindowsController = async ({ metadata, address, legacyAddresses }, identity) => {
  const entry = await lstat(metadata).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  if (!entry) return null;
  if (!entry.isFile() || entry.size > 16384) throw new Error(`Invalid Controller metadata file: ${metadata}`);
  const raw = await readFile(metadata, 'utf8');
  let details;
  try { details = JSON.parse(raw); } catch { throw new Error(`Invalid Controller metadata JSON: ${metadata}`); }
  if (!details || !Number.isInteger(details.PID) || details.PID <= 0 || details.PID > 0x7fffffff ||
      ![address, ...legacyAddresses].includes(details.Address) || details.InstanceIdentity !== identity ||
      typeof details.StartedAt !== 'string' || !Number.isFinite(Date.parse(details.StartedAt)) ||
      typeof details.Token !== 'string' || !/^[a-f0-9]{64}$/.test(details.Token)) {
    throw new Error(`Controller metadata does not match this installation: ${metadata}`);
  }
  return { details, raw };
};

export const inspectWindowsController = async (location, identity) => {
  const marker = await readWindowsController(location, identity);
  if (!marker) {
    for (const address of new Set([location.address, ...location.legacyAddresses])) {
      if (!(await absent(address))) throw new Error('Controller pipe is occupied without an ownership marker');
    }
    return { State: 'STOPPED', Metadata: location.metadata };
  }
  const { PID, Address, StartedAt } = marker.details;
  if (!pidPresent(PID)) {
    for (const address of new Set([Address, location.address, ...location.legacyAddresses])) {
      if (!(await absent(address))) throw new Error('Controller pipe is occupied despite the recorded PID being absent');
    }
    return { State: 'STALE', PID, Metadata: location.metadata };
  }
  const socket = createConnection(Address);
  try {
    await new Promise((done, reject) => {
      socket.setTimeout(1500, () => socket.destroy(new Error('Controller connection timed out')));
      socket.once('connect', done);
      socket.once('error', reject);
    });
    await verifyWindowsController(socket, marker.details);
  } catch (error) {
    throw new Error(`Controller PID ${PID} is present but cannot be authenticated: ${error.message}`, { cause: error });
  } finally { socket.destroy(); }
  return { State: 'RUNNING', PID, Address, StartedAt, Metadata: location.metadata };
};

export const recoverWindowsController = async (location, identity) => {
  const before = await readWindowsController(location, identity);
  const status = await inspectWindowsController(location, identity);
  if (status.State === 'STOPPED' && !before) return;
  if (status.State !== 'STALE' || !before) throw new Error('Controller ownership changed during startup');
  const { PID, Address, InstanceIdentity, StartedAt } = before.details;
  const diagnostic = `${location.metadata}.stale-${randomUUID()}.diagnostic.json`;
  await writeFile(diagnostic, `${JSON.stringify({ PID, Address, InstanceIdentity, StartedAt,
    ObservedAt: new Date().toISOString(), Reason: 'PID_AND_PIPE_ABSENT' }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  const current = await readWindowsController(location, identity);
  if (current?.raw !== before.raw || pidPresent(PID)) throw new Error('Controller ownership changed during recovery');
  for (const address of new Set([Address, location.address])) {
    if (!(await absent(address))) throw new Error('Controller pipe became occupied during recovery');
  }
  await unlink(location.metadata);
};

const startupPipe = (metadata) => windowsControllerPipe(metadata.toLowerCase(), 'startup');
export const windowsControllerStarting = async (metadata) => !(await absent(startupPipe(metadata)));

const lockPipe = async (address) => {
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.destroy();
  });
  await new Promise((done, reject) => { server.once('error', reject); server.listen(address, done); });
  return () => new Promise((done) => server.close(done));
};

export const lockWindowsControllerStartup = (metadata) => lockPipe(startupPipe(metadata));

export const lockWindowsControllerLaunch = (metadata) => lockPipe(windowsControllerPipe(metadata.toLowerCase(), 'launch'));
