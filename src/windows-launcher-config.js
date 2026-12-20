// SPDX-License-Identifier: MIT
import {execFile} from 'node:child_process';
import {stat} from 'node:fs/promises';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {loadJinkaConfig} from './jinka-config.js';
import {controllerLocation} from './mission-controller.js';
import {inspectWindowsController, windowsControllerStarting} from './windows-controller-ownership.js';

const exec = promisify(execFile);
const sourceRoot = fileURLToPath(new URL('../', import.meta.url));

export async function windowsLauncherConfig(explicit, {root=sourceRoot, env=process.env}={}) {
  if (explicit || env.JINKA_CONFIG) return resolve(explicit || env.JINKA_CONFIG);
  const paths = [];
  if (env.LOCALAPPDATA) paths.push(join(env.LOCALAPPDATA,'Jinka','workstation','jinka.json'));
  if ((await stat(join(root,'.git')).catch(()=>null))?.isFile()) {
    const {stdout} = await exec('git',['-C',root,'rev-parse','--path-format=absolute','--git-common-dir'],{windowsHide:true});
    const common = stdout.trim();
    if (basename(common) === '.git') paths.push(join(dirname(common),'config','jinka.json'));
  }
  paths.push(resolve(root,'config','jinka.json'));
  const candidates = [];
  const live = new Map();
  for (const file of new Set(paths)) {
    const info = await stat(file).catch(error=>{if (error.code!=='ENOENT') throw error;});
    if (!info?.isFile()) continue;
    const config = await loadJinkaConfig(file);
    if (!config.controller.enabled) continue;
    candidates.push(file);
    const location = controllerLocation(config,file);
    const key = location.metadata.toLowerCase();
    if (await windowsControllerStarting(location.metadata)) {
      live.set(key,file);
      continue;
    }
    try {
      const state = await inspectWindowsController(location,config.controller.instanceIdentity);
      if (state.State==='RUNNING') live.set(key,file);
    } catch (error) {
      if (!await windowsControllerStarting(location.metadata)) throw error;
      live.set(key,file);
    }
  }
  if (live.size>1) throw new Error('Multiple Jinka Controllers are running. Select an installation with -Config.');
  if (live.size) return live.values().next().value;
  if (!candidates.length) throw new Error('No enabled Jinka Controller configuration found. Use -Config.');
  return candidates[0];
}
