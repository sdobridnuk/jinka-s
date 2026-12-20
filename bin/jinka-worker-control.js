#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { workerControllerClient } from '../src/mission-controller.js';

const method = process.argv[2];
const client = workerControllerClient(process.env.JINKA_WORKER_CONTROLLER_ADDRESS, process.env.JINKA_WORKER_CONTROLLER_TOKEN);
try {
  if (!['mission_signal', 'mission_update', 'mission_query'].includes(method)) throw new Error('WORKER_COMMAND_DENIED');
  let body = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    body += chunk;
    if (Buffer.byteLength(body) > 16 * 1024) throw new Error('WORKER_COMMAND_TOO_LARGE');
  }
  const params = body.trim() ? JSON.parse(body) : {};
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('WORKER_COMMAND_FIELDS_DENIED');
  const result = await client.request(method, { ...params, projectID: process.env.JINKA_WORKER_CONTROLLER_PROJECT,
    missionID: process.env.JINKA_WORKER_CONTROLLER_MISSION, policyVersion: Number(process.env.JINKA_WORKER_CONTROLLER_POLICY) });
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error instanceof SyntaxError ? 'INVALID_WORKER_COMMAND_JSON' : error.message);
  process.exitCode = 1;
} finally { client.close(); }
