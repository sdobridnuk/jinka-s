#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 Yegor Bugayenko
// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { Command, Option, InvalidArgumentError } from 'commander';
import { readFile } from 'node:fs/promises';
import { existsSync, rmSync } from 'node:fs';
import { resolve, join, dirname, parse } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { jinka } from '../src/jinka.js';
import { wishes } from '../src/wishes.js';
import { agent } from '../src/agent.js';
import { assertModelExecution } from '../src/model-execution-policy.js';
import { codex } from '../src/codex.js';
import { api } from '../src/api.js';
import { opencode } from '../src/opencode.js';
import { gemini } from '../src/gemini.js';
import { genie } from '../src/genie.js';
import { disk } from '../src/disk.js';
import { temp } from '../src/temp.js';
import { tty } from '../src/tty.js';
import { colorless } from '../src/colorless.js';
import { log } from '../src/log.js';
import { pile } from '../src/pile.js';
import { status } from '../src/status.js';
import { quota } from '../src/quota.js';
import { rollouts } from '../src/rollouts.js';
import { recorded } from '../src/recorded.js';
import { model } from '../src/model.js';
import { meters } from '../src/meters.js';
import { freeze } from '../src/freeze.js';
import { frozen } from '../src/frozen.js';
import { limited } from '../src/limited.js';
import { throttled } from '../src/throttled.js';
import { keys } from '../src/keys.js';
import { wheel } from '../src/wheel.js';
import { legend } from '../src/legend.js';
import { release } from '../src/release.js';
import { tokens } from '../src/tokens.js';
import { crew } from '../src/crew.js';
import { jobs } from '../src/jobs.js';
import { summary } from '../src/summary.js';
import { summarized } from '../src/summarized.js';
import { semaphore } from '../src/semaphore.js';
import { hello } from '../src/hello.js';
import { teed } from '../src/teed.js';
import { appended } from '../src/appended.js';
import { loadJinkaConfig, selectJinkaProfile } from '../src/jinka-config.js';
import { assertLegacyApiAllowed } from '../src/mission-budget-guard.js';
import { buildIdentity, buildLabel } from '../src/build-identity.js';

if (process.argv[2] === 'profiles') {
  try {
    const { inspectConnections } = await import('../src/cli-connection-inspect.js');
    console.log(JSON.stringify(await inspectConnections(process.argv.slice(3))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}

if (['run', 'attach', 'showcase'].includes(process.argv[2])) {
  try {
    const { runUnified } = await import('../src/unified-cli.js');
    process.exitCode = await runUnified(process.argv[2], process.argv.slice(3));
  } catch (error) {
    process.stderr.write(JSON.stringify({ Type: 'ERROR', Message: error.message }) + '\n');
    process.exitCode = 1;
  }
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise(done => stream.write('', done))));
  process.exit(process.exitCode);
}

if (process.argv.length === 3 && process.argv[2] === '--build-info') {
  console.log(JSON.stringify(buildIdentity));
  process.exit(0);
}
const start = new Date();
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const positive = (text) => {
  const number = Number(text);
  if (!Number.isInteger(number) || number < 1) {
    throw new InvalidArgumentError(`A positive integer is expected, but got "${text}"`);
  }
  return number;
};
const percent = (text) => {
  const number = Number(text);
  if (!Number.isInteger(number) || number < 0 || number > 100) {
    throw new InvalidArgumentError(`An integer percent from 0 to 100 is expected, but got "${text}"`);
  }
  return number;
};
const natural = (text) => {
  const number = Number(text);
  if (!Number.isInteger(number) || number < 0) {
    throw new InvalidArgumentError(`A non-negative integer is expected, but got "${text}"`);
  }
  return number;
};
const limit = 16;
const bounded = (text) => {
  const number = positive(text);
  if (number > limit) {
    throw new InvalidArgumentError(`At most ${limit} threads are allowed, but got "${text}"`);
  }
  return number;
};
const program = new Command()
  .name('jinka')
  .description(`${pkg.description} (${pkg.version})`)
  .version(buildIdentity.BuildNumber === null ? pkg.version : buildLabel())
  .addHelpText('after', '\nMission commands: run, attach, showcase. Use jinka run --help for inputs, execution sources, views and pacing.')
  .configureHelp({ sortOptions: true })
  .showHelpAfterError('(add --help for additional information)')
  .addOption(new Option('--wishes <dir>', 'directory with wishes, one per Markdown file').default(join(homedir(), '.jinka', 'wishes'), '~/.jinka/wishes'))
  .option('--threads <n>', `how many wishes run at once, up to ${limit}, which the + and - keys change while running`, bounded, 6)
  .addOption(new Option('--archive <dir>', 'directory where finished wishes are moved instead of being deleted').default(join(homedir(), '.jinka', 'archive'), '~/.jinka/archive'))
  .addOption(new Option('--logs <dir>', 'directory where the output of every agent run is saved').default(join(homedir(), '.jinka', 'logs'), '~/.jinka/logs'))
  .addOption(new Option('--memory <dir>', 'directory where agents keep what they learn about repositories between runs').default(join(homedir(), '.jinka', 'memory'), '~/.jinka/memory'))
  .addOption(new Option('--skill <dir>', 'directory with the plugin of skills that the agent loads').default(join(root, 'plugin'), 'skills bundled with jinka'))
  .option('--slack <sec>', 'how many seconds a thread rests after a wish before it takes the next wish', natural, 5)
  .addOption(new Option('--temp <dir>', 'directory where every run of a wish gets its own temporary directory, deleted once the run ends').default(join(homedir(), '.jinka', 'temp'), '~/.jinka/temp'))
  .addOption(new Option('--engine <name>', 'kind of agent to run, guessed from the name of the agent executable when not given').choices(['codex', 'api', 'opencode', 'gemini']))
  .addOption(new Option('--provider <name>', 'direct API provider when engine is api').choices(['kimi', 'deepseek', 'gigachat', 'openai']))
  .option('--api-config <file>', 'JSON file with API provider, model, baseUrl and maxTurns; credentials stay in environment variables')
  .option('--config <file>', 'unified JSON configuration file')
  .option('--stop-file <file>', 'file whose creation requests a graceful stop')
  .option('--validate-config', 'validate the unified configuration and exit without starting agents')
  .option('--profile <id>', 'pin a configured model profile')
  .addOption(new Option('--tier <name>', 'select an attested worker tier').choices(['L1', 'L2', 'L3']))
  .addOption(new Option('--role <name>', 'configured role to select').choices(['worker', 'supervisor']))
  .option('--allow-l3', 'allow an attested L3 profile for a worker')
  .addOption(new Option('--agent <cmd>', 'agent executable to run').default('', 'the name of the engine'))
  .option('--interval <ms>', 'how often the wishes directory is scanned', positive, 5000)
  .option('--pause <ms>', 'how long a capitalized wish that was there at startup waits after a success before it runs again', positive, 60000)
  .addOption(new Option('--model <name>', 'model passed to the agent').default('', 'agent default'))
  .addOption(new Option('--effort <level>', 'reasoning effort passed to the agent, such as low, medium, high, xhigh, or max').default('', 'agent default'))
  .option('--throttle <percent>', 'how much of the agent quota, in percent, must be left in every window before a new job starts', percent, 15)
  .addOption(new Option('--protocol <file>', 'file where the entire protocol of the run is saved').default(join(homedir(), '.jinka', 'protocols', `${[start.getFullYear(), start.getMonth() + 1, start.getDate(), start.getHours(), start.getMinutes()].map((n) => String(n).padStart(2, '0')).join('-')}.txt`), '~/.jinka/protocols/YYYY-MM-DD-HH-MM.txt, the time of start'))
  .addOption(new Option('--pid <file>', 'file that exists while jinka runs, so that a second jinka refuses to start').default(join(homedir(), '.jinka', 'pid.txt'), '~/.jinka/pid.txt'))
  .option('--no-color', 'paint nothing in the terminal, which a non-empty NO_COLOR environment variable also does')
  .option('--no-tui', 'print only the protocol, without the status bars and the list of threads')
  .addOption(new Option('--limit <n>', 'how many jobs start before jinka waits for them to finish and quits').argParser(positive).default(Infinity, 'unlimited'))
  .parse();
const values = program.opts();
let configured = null;
let selected = null;
if (values.config) {
  const path = resolve(values.config);
  configured = await loadJinkaConfig(path);
  if (values.validateConfig) {
    process.stdout.write(`Jinka configuration valid: ${configured.profiles.length} profiles\n`);
    process.exit(0);
  }
  const configuredPath = (name) => resolve(dirname(path), configured.runtime[name]);
  const paths = ['wishes', 'archive', 'logs', 'memory', 'temp', 'protocol', 'pid', 'stop'];
  for (const name of paths) {
    const option = name === 'stop' ? 'stopFile' : name;
    if (program.getOptionValueSource(option) !== 'cli') values[option] = configuredPath(name);
  }
  const settings = { threads: 'threads', interval: 'intervalMs', pause: 'pauseMs', slack: 'slackSeconds', throttle: 'throttlePercent', tui: 'tui' };
  for (const [option, name] of Object.entries(settings)) if (program.getOptionValueSource(option) !== 'cli') values[option] = configured.runtime[name];
  if (program.getOptionValueSource('limit') !== 'cli' && configured.limits.maxCompletedJobs !== null) values.limit = configured.limits.maxCompletedJobs;
  const role = values.role || configured.agent.role;
  if (role === 'supervisor' && !configured.supervisor.enabled) throw new Error('Supervisor role is disabled in configuration');
  if (values.profile && values.tier) throw new Error('Choose --profile or --tier, not both');
  const manual = ['engine', 'provider', 'model', 'effort', 'agent'].some((name) => program.getOptionValueSource(name) === 'cli');
  const profileID = values.profile || (role === 'supervisor' ? configured.supervisor.profileID : configured.agent.profileID);
  if (values.profile || values.tier || !manual) selected = selectJinkaProfile(configured, {
    profileID: values.tier ? null : profileID, tier: values.tier, role, allowL3: values.allowL3 || configured.workers.allowL3
  });
  if (selected) {
    const engines = { CodexCLI: 'codex', DirectAPI: 'api' };
    if (!engines[selected.Runtime]) throw new Error(`Runtime ${selected.Runtime} is not connected to the release worker pool`);
    if (program.getOptionValueSource('engine') === 'cli' && values.engine !== engines[selected.Runtime]) {
      throw new Error(`Profile ${selected.ProfileID} requires engine ${engines[selected.Runtime]}`);
    }
    if (program.getOptionValueSource('provider') === 'cli' && engines[selected.Runtime] === 'api' && values.provider !== selected.Provider) {
      throw new Error(`Profile ${selected.ProfileID} requires provider ${selected.Provider}`);
    }
    if (program.getOptionValueSource('engine') !== 'cli') values.engine = engines[selected.Runtime];
    if (program.getOptionValueSource('provider') !== 'cli' && values.engine === 'api') values.provider = selected.Provider;
    if (program.getOptionValueSource('model') !== 'cli') values.model = selected.ModelID;
    if (program.getOptionValueSource('effort') !== 'cli') values.effort = selected.ReasoningEffort ?? '';
  }
  if (!selected && program.getOptionValueSource('engine') !== 'cli') values.engine = configured.agent.engine;
  if (program.getOptionValueSource('agent') !== 'cli' && values.engine === 'codex') values.agent = configured.agent.executable;
} else if (values.validateConfig || values.profile || values.tier) {
  throw new Error('--validate-config, --profile and --tier require --config');
}
const fileApi = values.apiConfig ? JSON.parse((await readFile(resolve(values.apiConfig), 'utf8')).replace(/^\uFEFF/, '')) : {};
const apiConfig = { ...(configured ? { maxTurns: configured.limits.maxToolTurns } : {}), ...fileApi,
  processContainment: configured?.agent.processContainment ?? fileApi.processContainment,
  ...(selected?.EndpointProfile ? { endpointProfile: selected.EndpointProfile } : {}),
  ...(values.effort ? { reasoningEffort: values.effort } : {}) };
await assertLegacyApiAllowed({ engine: values.engine, admitted: typeof apiConfig.beforeRequest === 'function',
  configPath: values.config ? resolve(values.config) : null,
  defaultConfigPath: join(root, 'config', 'jinka.json') });
const provider = values.provider || fileApi.provider;
if (values.engine === 'api' && !provider) {
  console.error('An API provider is required: --provider kimi|deepseek|gigachat|openai');
  process.exit(1);
}
const s = semaphore(resolve(values.pid));
await s.acquire().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
process.on('exit', () => s.release());
const dir = resolve(values.wishes);
const inferred = parse(values.agent).name;
const engine = values.engine ?? (['codex', 'opencode', 'gemini'].includes(inferred) ? inferred : 'codex');
const a = values.agent === '' ? engine : values.agent;
assertModelExecution(inferred,engine,provider,values.model);
const t = tokens();
const q = quota();
const c = crew(values.threads, limit, { warn: (text) => screen.notice().warn(text) });
const sessions = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
const localAgent = agent(a, { processContainment: configured?.agent.processContainment });
const e = engine === 'api' ? api(provider, values.model, apiConfig)
  : engine === 'gemini' ? gemini(localAgent, values.model, resolve(values.skill))
    : ({ codex, opencode })[engine](localAgent, values.model, values.effort, resolve(values.skill));
const d = disk(dir, resolve(values.logs), resolve(values.memory), c);
const j = jobs(genie(e, d, temp(resolve(values.temp)), meters([t, engine === 'codex' ? rollouts(q, sessions) : q]), engine === 'codex' ? () => recorded(model(), sessions) : model));
const f = freeze(c, { warn: (text) => screen.notice().warn(text) }, () => quit(0));
const r = release(pkg.version, 'https://registry.npmjs.org/@yegor256/jinka/latest');
const tui = process.stdout.isTTY && values.tui;
const screen = summarized(
  teed(
    tui
      ? tty(
        values.color && !process.env.NO_COLOR ? process.stdout : colorless(process.stdout),
        c,
        status(start.getTime(), pile(dir), j, a, values.model, t, q),
        legend(f, r)
      )
      : log(process.stdout),
    log(colorless(appended(resolve(values.protocol))))
  ),
  summary(start.getTime(), pkg.version, j, { agent: a, model: values.model, effort: values.effort, wishes: dir, tokens: t }),
  process.stdout
);
process.on('exit', () => screen.close());
if (tui) {
  r.check();
}
screen.notice().warn(`every agent starts as: ${e.command(d.args())}`);
const quit = (code) => {
  screen.close();
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
};
const controller = new AbortController();
if (values.stopFile) {
  rmSync(resolve(values.stopFile), { force: true });
  const poll = setInterval(() => {
    if (existsSync(resolve(values.stopFile))) {
      rmSync(resolve(values.stopFile), { force: true });
      controller.abort();
    }
  }, 500);
  process.on('exit', () => clearInterval(poll));
}
const interrupt = () => {
  if (controller.signal.aborted) {
    process.exit(130);
  }
  controller.abort();
};
process.on('SIGINT', interrupt);
keys(process.stdin, f, c, interrupt).listen();
wheel(process.stdin, screen).listen();
try {
  if (engine === 'codex') {
    await hello(e, screen.notice()).run(controller.signal);
  }
  await jinka(
    limited(frozen(throttled(wishes(dir, values.interval, values.archive === '' ? '' : resolve(values.archive), values.pause, { warn: (text) => screen.notice().warn(text) }), q, values.throttle, 15 * 60 * 1000, { warn: (text) => screen.notice().warn(text) }), f), values.limit, f),
    j,
    screen,
    c,
    values.slack
  ).run(controller.signal);
  quit(130);
} catch (e) {
  screen.close();
  console.error(e);
  quit(1);
}
