#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadJinkaConfig } from '../src/jinka-config.js';
import { productConnectors } from '../src/product-connectors.js';
import { jinkaApplication } from '../src/mission-app.js';
import { controllerLocation, missionController } from '../src/mission-controller.js';
import { inspectWindowsController, lockWindowsControllerLaunch, windowsControllerStarting } from '../src/windows-controller-ownership.js';

const args = process.argv.slice(2);
const index = args.indexOf('--config');
const file = resolve(index < 0 ? 'config/jinka.json' : args[index + 1]);
const config = await loadJinkaConfig(file);
const location = controllerLocation(config, file);
const inspect = () => inspectWindowsController(location, config.controller.instanceIdentity);

const launchWindows = async () => {
  const logs = resolve(dirname(file), config.runtime.logs);
  await mkdir(logs, { recursive: true });
  const name = `controller-${Date.now()}-${randomUUID()}`;
  const stdout = resolve(logs, `${name}.stdout.log`);
  const stderr = resolve(logs, `${name}.stderr.log`);
  const output = await open(stdout, 'wx', 0o600);
  try {
    const errors = await open(stderr, 'wx', 0o600);
    try {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--config', file], {
        cwd: fileURLToPath(new URL('../', import.meta.url)), detached: true, windowsHide: true,
        stdio: ['ignore', output.fd, errors.fd]
      });
      await new Promise((done, reject) => { child.once('spawn', done); child.once('error', reject); });
      child.unref();
    } finally { await errors.close(); }
  } finally { await output.close(); }
  return { Config: file, Stdout: stdout, Stderr: stderr };
};

const ensureWindows = async () => {
  const deadline = Date.now() + 20000;
  let unlock;
  while (Date.now() < deadline) {
    try { unlock = await lockWindowsControllerLaunch(location.metadata); break; }
    catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
    await delay(100);
  }
  if (!unlock) throw new Error(`Controller launch lock remained busy: ${location.metadata}`);
  let launch;
  try {
    while (Date.now() < deadline) {
      if (!(await windowsControllerStarting(location.metadata))) {
        try {
          const status = await inspect();
          if (status.State === 'RUNNING') return { Config: file, ...launch, ...status };
          launch ??= await launchWindows();
        } catch (error) {
          if (!(await windowsControllerStarting(location.metadata))) throw error;
        }
      }
      await delay(100);
    }
    throw new Error(`Controller did not become ready. Inspect ${launch?.Stderr ?? location.metadata}`);
  } finally { await unlock(); }
};

try {
  if (!config.controller.enabled) throw new Error('Shared controller disabled by configuration');
  if (args.includes('--ensure') || args.includes('--inspect')) {
    if (process.platform !== 'win32') throw new Error('This launcher command requires Windows');
    const state = args.includes('--ensure') ? await ensureWindows() : await inspect();
    process.stdout.write(`${JSON.stringify(state)}\n`);
  } else {
    const connectors = await productConnectors(file, config);
    const app = jinkaApplication(config, file, { commitments: config.commitments, connectors });
    let runtime = app;
    let connected;
    if (process.platform === 'win32') {
      const { windowsControllerGoals } = await import('../src/platform/windows-controller-goals.js');
      const { windowsRuntime } = await import('../src/platform/windows-runtime.js');
      const runtimeState = {};
      const goals = windowsControllerGoals(config, file, app, runtimeState);
      connected = await windowsRuntime(config, file, { ...app, goals, runtimeState });
      runtime = { ...app, goals,
        recoverSessions:async () => { await app.recoverSessions(); await connected.recover?.(); },
        pauseAll:async reason => { await connected.close(); return app.pauseAll(reason); }
      };
    }
    const controller = missionController(config, file, runtime);
    const details = await controller.start().catch(async error => { await connected?.close(); throw error; });
    connected?.start?.();
    process.stderr.write(`Jinka controller PID=${details.PID} metadata=${details.Metadata}\n`);
    const stop = () => controller.stop().catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
} catch (error) {
  process.stderr.write(`Jinka Controller: ${error.message}\n`);
  process.exitCode = 1;
}
