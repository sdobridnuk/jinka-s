#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { runUnified } from '../src/unified-cli.js';
import { publishReceipt } from '../src/mission-terminal.js';
const directory = process.argv[2];
try {
  await rename(join(directory,'request.json'), join(directory,'claimed.json'));
  const request = JSON.parse(await readFile(join(directory,'claimed.json'), 'utf8'));
  if (Date.now() > request.deadline || !process.env.WT_SESSION) throw new Error('Expired or invalid terminal launch');
  process.chdir(request.cwd);
  process.env.JINKA_WINDOW_TICKET = directory;
  process.exitCode = await runUnified(request.command, request.argv, request.binding);
} catch (error) {
  console.error(error.message);
  await publishReceipt(directory, { Error: error.message }).catch(() => {});
  process.exitCode = 1;
}
