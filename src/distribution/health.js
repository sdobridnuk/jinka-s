// SPDX-License-Identifier: MIT

import { execFile, spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { validateListedFiles, verifiedPlatform } from './installed.js';

const execute = promisify(execFile);

function isolatedEnvironment() {
  const allowed = new Set(['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'SYSTEMDRIVE', 'SystemDrive', 'WINDIR',
    'TEMP', 'TMP', 'TMPDIR', 'PATHEXT', 'COMSPEC', 'LANG', 'LC_ALL']);
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key)));
}

export async function makeDefaultConfig(product, file) {
  const config = JSON.parse(await readFile(join(product, 'config', 'jinka.portable.example.json'), 'utf8'));
  const paths = { wishes: 'wishes', archive: 'archive', logs: 'logs', memory: 'memory', temp: 'temp',
    protocol: 'protocols/jinka.txt', pid: 'jinka.pid', stop: 'stop.request', missions: 'missions',
    worktrees: 'worktrees', projectData: 'projects' };
  config.runtime = { ...config.runtime, ...Object.fromEntries(Object.entries(paths)
    .map(([key, path]) => [key, `state/${path}`])) };
  config.controller = { ...config.controller, enabled: true, metadata: 'state/controller.json',
    instanceIdentity: 'jinka-local', maxWorkerRuns: 0, maxDirectApiRequests: 0 };
  config.projects = [];
  await writeFile(file, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return config;
}

export async function installedHealth({ node, product, config }) {
  const { release, platform } = verifiedPlatform(product);
  validateListedFiles(product, release.Files);
  const env = isolatedEnvironment();
  const cwd = dirname(config);
  const cli = join(product, 'bin', 'jinka.js');
  const controller = join(product, 'bin', 'jinka-controller.js');
  const control = join(product, 'bin', 'jinka-control.js');
  const run = (args, timeout = 10000) => execute(node, args, { env, cwd, windowsHide: true, timeout });
  const started = Date.now();
  const { stdout } = await run([cli, '--build-info']);
  const build = JSON.parse(stdout);
  if (build.SourceCommitSha !== release.SourceSHA || build.CoreSHA256 !== release.CoreSHA256)
    throw new Error('Installed CLI build identity does not match the release');
  await run([cli, '--config', config, '--validate-config']);
  if (platform === 'win32-x64') {
    const { assetRoot } = verifiedPlatform(product);
    const { stdout: native } = await execute(join(assetRoot, 'runtime', 'bin', 'JinkaJobHost.exe'), ['probe'],
      { env, cwd, windowsHide: true, timeout: 5000 });
    if (native.trim() !== 'JINKA_JOBHOST/1 x64') throw new Error('Installed JobHost protocol probe failed');
  }
  const child = spawn(node, [controller, '--config', config], { env, cwd, windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'] });
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-4096); });
  let launchError;
  child.once('error', error => { launchError = error; });
  const ended = new Promise(done => child.once('close', done));
  const command = action => [control, '--config', config, '--json', 'controller', action];
  try {
    let health;
    for (let attempt = 0; attempt < 30; attempt++) {
      if (launchError || child.exitCode !== null) throw new Error('Installed Controller could not start: ' + (launchError?.message ?? diagnostics));
      try { health = JSON.parse((await run(command('status'), 2000)).stdout); break; }
      catch { await delay(150); }
    }
    if (!health || health.PID !== child.pid || health.BuildIdentity?.SourceCommitSha !== release.SourceSHA ||
        health.BuildIdentity?.CoreSHA256 !== release.CoreSHA256)
      throw new Error('Installed Controller health identity mismatch: ' + diagnostics);
    return { Result: 'PASS', Version: release.Version, SourceSHA: release.SourceSHA, CoreSHA256: release.CoreSHA256,
      Platform: platform, Controller: 'PASS', RuntimeMilliseconds: Date.now() - started };
  } finally {
    if (child.exitCode === null && !launchError) {
      try { await run(command('stop'), 3000); }
      catch { child.kill(); }
      const closed = await Promise.race([ended.then(() => true), delay(5000, false, { ref: false })]);
      if (!closed) {
        child.kill();
        await ended;
        throw new Error('Isolated Controller shutdown timed out');
      }
    }
  }
}
