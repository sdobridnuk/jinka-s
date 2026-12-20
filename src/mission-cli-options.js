// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT
import { s01Mission } from './s01-planning-contract.js';
import { parseArgs } from 'node:util';

export const cliHelp = `jinka run (--prompt TEXT | --file FILE | --scenario ID) [--source live|local|replay] [--view none|tui|screenplay]
jinka attach MISSION_ID [--project ID] [--after SEQUENCE] [--view none|tui|screenplay]
jinka showcase list
jinka showcase SCENARIO_ID --mode local|live|replay --autoplay [--pace relaxed|normal|fast]
Screenplay pacing: relaxed for teaching, normal for conferences (default), fast for short presentations.
S01_LIVE_V2: use --view screenplay --source replay for a read-only rehearsal or --source live for an authorized run.
Use --worker-profile TASK_ID=PROFILE_ID once per assigned task with jinka run --source live.
Options: --config PATH --project ID --timeout SECONDS --autoplay --pace relaxed|normal|fast --speed 0.5|1|1.5 --help
S01 IDEA_TO_CODE | S02 BUG_FIX_AND_PROOF | S03 PARALLEL_ENGINEERING | S04 WORKER_FAILURE_RECOVERY | S05 QUALITY_SECURITY_REVIEW`;

const speeds = new Map([['0.5','relaxed'], ['1','normal'], ['1.5','fast']]);
const options = Object.fromEntries(['prompt','file','scenario','source','mode','view','config','project','pace','speed',
  'timeout','after'].map(name => [name, { type: 'string' }]));
options['worker-profile'] = { type: 'string', multiple: true };
options.autoplay = { type: 'boolean' };
options.help = { type: 'boolean' };

export function parseMissionArgs(command, argv) {
  const { values, positionals, tokens } = parseArgs({ args: argv, options, tokens: true, allowPositionals: true });
  const keys = tokens.filter(t => t.kind === 'option').map(t => t.name).filter(name => name !== 'worker-profile');
  if (new Set(keys).size !== keys.length) throw new Error('Duplicate option');
  if (values.help) return { help: true };
  if (command === 'showcase' && positionals[0] === 'list' && positionals.length === 1 && !keys.length) return { list: true };
  if (positionals.length !== (command === 'run' ? 0 : 1)) throw new Error('Invalid positional arguments');
  if (command === 'showcase') {
    if (values.scenario !== undefined) throw new Error('Duplicate scenario');
    values.scenario = positionals[0];
  }
  const attach = command === 'attach';
  const count = ['prompt','file','scenario'].filter(key => values[key] !== undefined).length;
  if (count !== (attach ? 0 : 1)) throw new Error('Select exactly one input for run; attach takes only a mission ID');
  if (attach && !/^mission-[\w-]+$/u.test(positionals[0]) && !s01Mission(positionals[0])) throw new Error('Invalid MissionID');
  if (values.source !== undefined && values.mode !== undefined) throw new Error('Choose one execution source');
  const source = values.source ?? values.mode;
  const view = values.view ?? (command === 'showcase' ? 'screenplay' : 'none');
  if (!['none','tui','screenplay'].includes(view) || source !== undefined && !['local','live','replay'].includes(source)) throw new Error('Unknown view or execution source');
  if (view !== 'screenplay' && (values.autoplay || values.speed !== undefined || values.pace !== undefined)) throw new Error('Presentation options require --view screenplay');
  if (source === 'replay' && !values.scenario && !attach) throw new Error('Replay requires a recorded scenario');
  if (values.speed !== undefined && (!speeds.has(values.speed) || values.pace !== undefined)) throw new Error('Use one supported pacing option');
  const pace = values.pace ?? speeds.get(values.speed) ?? 'normal';
  if (!['relaxed','normal','fast'].includes(pace)) throw new Error('Use --pace relaxed, normal or fast');
  const timeout = Number(values.timeout ?? 180), after = Number(values.after ?? 0);
  if (!Number.isFinite(timeout) || timeout < 0.001 || timeout > 86400 || !Number.isSafeInteger(after) ||
      after < 0 || values.after !== undefined && !attach) throw new Error('Invalid timeout or journal cursor');
  const workerProfiles = {};
  for (const entry of values['worker-profile'] ?? []) {
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]{0,79})=([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/u.exec(entry);
    if (!match || Object.hasOwn(workerProfiles, match[1])) throw new Error('Expected a unique TASK_ID=PROFILE_ID assignment');
    if (command !== 'run' || source !== 'live') throw new Error('Worker assignments require run --source live');
    workerProfiles[match[1]] = match[2];
  }
  delete values['worker-profile'];
  return { ...values, ...(Object.keys(workerProfiles).length ? { workerProfiles } : {}), command, view, source, pace, timeout, after, missionID: attach ? positionals[0] : null };
}
