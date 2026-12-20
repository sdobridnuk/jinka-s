// SPDX-License-Identifier: MIT

import { createConnection } from 'node:net';

export const requestModelBroker = (address, message, signal, errorCode = code => code) => new Promise((resolve, reject) => {
  const socket = createConnection(address);
  // The model turn has its own admission deadline and interrupt grace period.
  const turn = ['startExecution', 'terminal'].includes(message.Action) && signal instanceof AbortSignal;
  socket.setTimeout(turn ? 605000 : 24000, () => socket.destroy(new Error(errorCode('MODEL_BROKER_TIMEOUT'))));
  const stop = () => socket.destroy(new Error(errorCode('MODEL_CONTROLLER_DISCONNECTED')));
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  socket.on('error', reject);
  socket.on('close', () => {
    signal?.removeEventListener('abort', stop);
    reject(new Error(errorCode('MODEL_BROKER_CONNECTION_LOST')));
  });
  socket.on('connect', () => socket.write(`${JSON.stringify(message)}\n`));
  socket.setEncoding('utf8');
  let response = '';
  socket.on('data', chunk => {
    response += chunk;
    if (response.length > 70000) socket.destroy(new Error(errorCode('MODEL_BROKER_RESPONSE_LIMIT')));
    if (!response.endsWith('\n')) return;
    try { resolve(JSON.parse(response)); }
    catch (error) { reject(error); }
    finally { socket.end(); }
  });
});
