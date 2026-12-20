// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { assertModelExecution } from './model-execution-policy.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { readFile, writeFile, readdir, mkdir, lstat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { timeLimitSignal } from './mission-budget-limits.js';
import { agent } from './agent.js';
import { readDeepSeekDpapi } from './platform/deepseek-dpapi.js';
import { directApiTransport } from './api-transport.js';
import { budgetDispatch } from './mission-budget-ledger.js';
import { authorizeShellCommand, authorizeTool, inspectShellCommand } from './mission-agent-authority.js';
import { isCredentialPath } from './mission-project-memory.js';

const defaults = Object.freeze({
  openai: { url: 'https://api.openai.com/v1', key: 'OPENAI_API_KEY', model: 'gpt-4.1-mini' },
  kimi: { url: 'https://api.moonshot.ai/v1', key: 'MOONSHOT_API_KEY', model: 'kimi-k3.1-pro' },
  deepseek: { url: 'https://api.deepseek.com', key: 'DEEPSEEK_API_KEY', model: 'deepseek-flash' },
  gigachat: { url: 'https://api.giga.chat/v1', key: 'GIGACHAT_ACCESS_TOKEN', model: 'GigaChat' }
});

const functions = [
  { name: 'read_file', description: 'Read a UTF-8 file by absolute path.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'write_file', description: 'Write a UTF-8 file by absolute path, creating parent directories.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'list_files', description: 'List files and directories at an absolute path.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'run_command', description: 'Run a local shell command in the assigned temporary working directory.', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }
];

const controlTools = [
  { name: 'mission_query', description: 'Read your scoped mission and attempt status.',
    parameters: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'mission_signal', description: 'Send task data to your task or a direct dependent.',
    parameters: { type: 'object', properties: {
      messageID: { type: 'string' }, taskID: { type: 'string' }, type: { enum: ['PROGRESS', 'FINDING', 'BLOCKER'] },
      text: { type: 'string' }
    }, required: ['messageID', 'taskID', 'type', 'text'], additionalProperties: false } },
  { name: 'mission_update', description: 'Report a blocker on your active attempt.',
    parameters: { type: 'object', properties: {
      updateID: { type: 'string' }, type: { enum: ['REPORT_BLOCKER'] }, change: { type: 'object', properties: {
        taskID: { type: 'string' }, blocked: { type: 'boolean' }
      }, required: ['taskID', 'blocked'], additionalProperties: false }
    }, required: ['updateID', 'type', 'change'], additionalProperties: false } }
];

const shellEnvironmentKeys = new Set(['path', 'pathext', 'systemroot', 'windir', 'comspec', 'temp', 'tmp',
  'tmpdir', 'lang', 'lc_all', 'systemdrive', 'number_of_processors', 'processor_architecture']);

const command = (line, dir, signal, options) => new Promise((resolveResult, reject) => {
  const env = options.toolActor ? Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => shellEnvironmentKeys.has(key.toLowerCase()))) : undefined;
  const child = agent(line, { shell: true, processContainment: options.processContainment, env })
    .start([], signal, dir, options.executionID);
  child.stdin.end();
  const chunks = [];
  let size = 0;
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => {
    size += chunk.length;
    if (size <= 65536) chunks.push(chunk);
    else child.kill();
  });
  child.on('error', reject);
  child.on('close', (code) => resolveResult(JSON.stringify({ exitCode: code, output: Buffer.concat(chunks).toString('utf8') })));
});

const within = (base, target) => {
  const rel = relative(resolve(base), resolve(target));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};
const target = (dir, value) => {
  const path = isAbsolute(value) ? resolve(value) : resolve(dir, value);
  if (!within(dir, path)) throw new Error('Tool path escapes worktree');
  return path;
};
const denyTool = async (options, Tool, Reason) => {
  await options.onToolDenial?.({ Tool, Reason, ProjectID: options.toolActor?.ProjectID ?? null,
    TaskID: options.toolActor?.TaskID ?? null });
  throw new Error(`TOOL_DENIED:${Reason}`);
};
const authorizeApiTool = async (call, args, dir, options) => {
  const actor = options.toolActor;
  const scope = { ProjectID: options.toolScope?.ProjectID ?? actor?.ProjectID,
    TaskID: options.toolScope?.TaskID ?? actor?.TaskID, Worktree: dir };
  if (actor && options.toolScope?.Worktree && resolve(options.toolScope.Worktree) !== resolve(dir)) {
    await denyTool(options, call.name, 'WORKTREE_SCOPE_MISMATCH');
  }
  if (call.name === 'run_command') {
    const decision = actor ? authorizeShellCommand(actor, args.command, scope) : inspectShellCommand(args.command);
    if (!decision.Allowed) await denyTool(options, call.name, decision.Reason);
  } else if (actor) {
    const decision = authorizeTool(actor, call.name, scope);
    if (!decision.Allowed) await denyTool(options, call.name, decision.Reason);
  }
  if (['read_file', 'write_file', 'list_files'].includes(call.name)) {
    const path = target(dir, args.path);
    const parts = relative(dir, path).split(sep).filter(Boolean);
    if (isCredentialPath(parts.join('/'))) {
      const decision = actor ? authorizeTool(actor, 'read_credentials', scope) : { Allowed: false, Reason: 'CREDENTIAL_EXPOSURE_DENIED' };
      if (!decision.Allowed) await denyTool(options, call.name, decision.Reason);
    }
    let current = resolve(dir);
    for (const part of parts) {
      current = resolve(current, part);
      const entry = await lstat(current).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (entry?.isSymbolicLink()) await denyTool(options, call.name, 'LINKED_TOOL_PATH');
      if (!entry) break;
    }
    return path;
  }
};
const tool = async (call, dir, signal, options) => {
  const args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments;
  if (options.agentControl && controlTools.some(({ name }) => name === call.name)) {
    return JSON.stringify(await options.agentControl(call.name, args));
  }
  const path = await authorizeApiTool(call, args, dir, options);
  switch (call.name) {
    case 'read_file': return JSON.stringify({ content: await readFile(path, 'utf8') });
    case 'write_file':
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, args.content, 'utf8');
      return JSON.stringify({ written: true });
    case 'list_files': return JSON.stringify({ files: await readdir(path, { withFileTypes: true }).then((files) => files.map((f) => ({ name: f.name, directory: f.isDirectory() }))) });
    case 'run_command': return command(args.command, dir, signal, options);
    default: throw new Error(`Unknown tool: ${call.name}`);
  }
};

const oauth = async (transport, env, signal) => {
  if (env.GIGACHAT_ACCESS_TOKEN) return env.GIGACHAT_ACCESS_TOKEN;
  if (!env.GIGACHAT_AUTH_KEY) throw new Error('GIGACHAT_AUTH_KEY or GIGACHAT_ACCESS_TOKEN is required');
  const data = await transport('https://api.giga.chat/api/v2/oauth', {
    method: 'POST', signal,
    headers: { Authorization: `Basic ${env.GIGACHAT_AUTH_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded', RqUID: randomUUID() },
    body: new URLSearchParams({ scope: env.GIGACHAT_SCOPE || 'GIGACHAT_API_PERS' })
  });
  if (!data.access_token) throw new Error('GigaChat OAuth response has no access token');
  return data.access_token;
};

export const api = (provider, model, config = {}, fetcher = fetch, env = process.env) => {
  assertModelExecution(provider,model,config.model,config.endpointProfile,config.baseUrl);
  if (!Object.hasOwn(defaults, provider)) throw new Error(`Unknown API provider: ${provider}`);
  const selected = defaults[provider];
  const name = model || config.model || selected.model;
  const base = (config.baseUrl || (provider === 'kimi' && config.endpointProfile === 'kimi_code' ? 'https://api.kimi.ai/coding/v1' : selected.url)).replace(/\/$/, '');
  const maxTurns = config.maxTurns ?? 20;
  const endpoint = provider === 'kimi' ? (config.endpointProfile || (base.includes('/coding/') ? 'kimi_code' : 'kimi_platform')) : provider;
  const effort = config.reasoningEffort || '';
  if (provider === 'kimi' && !['', 'low', 'high', 'max'].includes(effort)) throw new Error(`Unsupported Kimi reasoning effort: ${effort}`);
  if (provider === 'deepseek' && !['', 'off', 'none', 'low', 'high', 'max'].includes(effort)) throw new Error(`Unsupported DeepSeek reasoning effort: ${effort}`);
  if (provider === 'gigachat' && effort && (!config.reasoningSupported || !['low', 'medium', 'high'].includes(effort))) throw new Error('GigaChat reasoning effort requires a confirmed supporting endpoint');
  if (provider === 'kimi' && !['kimi_code', 'kimi_platform'].includes(endpoint)) throw new Error(`Unknown Kimi endpoint profile: ${endpoint}`);
  if (provider === 'kimi' && (base.includes('/coding/') !== (endpoint === 'kimi_code'))) throw new Error('Kimi endpoint profile does not match base URL');
  const availableTools = config.agentControl ? [...functions, ...controlTools] : functions;
  let cachedToken = '';
  let tokenExpires = 0;
  const send = async (messages, signal, turn, output, executionID) => {
    const keyName = provider === 'kimi' ? (endpoint === 'kimi_code' ? 'KIMI_API_KEY' : 'MOONSHOT_API_KEY') : selected.key;
    const authority = config.dispatch == null ? null : budgetDispatch(config.dispatch);
    if (config.dispatch != null && !authority) throw new Error('BUDGET_DISPATCH_AUTHORITY_FORGED');
    if (config.admission) throw new Error('BUDGET_DISPATCH_AUTHORITY_REQUIRED');
    const officialDeepSeek = ['https://api.deepseek.com', 'https://api.deepseek.com/v1'].includes(base);
    if (authority?.info().DeepSeekOnly && (provider !== 'deepseek' || !officialDeepSeek))
      throw new Error('DEEPSEEK_OFFICIAL_ENDPOINT_REQUIRED');
    const useDpapi = provider === 'deepseek' && env === process.env && !env[keyName] &&
      officialDeepSeek && Boolean(authority);
    if (provider !== 'gigachat' && !env[keyName] && !useDpapi) throw new Error(`${keyName} is required for ${provider}`);
    if (provider === 'gigachat' && !env.GIGACHAT_ACCESS_TOKEN && !env.GIGACHAT_AUTH_KEY) {
      throw new Error('GIGACHAT_AUTH_KEY or GIGACHAT_ACCESS_TOKEN is required');
    }
    const thinking = provider === 'deepseek' ? { thinking: { type: ['off', 'none'].includes(effort) ? 'disabled' : 'enabled' } } : {};
    const body = provider === 'gigachat'
      ? { model: name, messages, ...(config.textOnly ? {} : { functions: availableTools, function_call: 'auto' }), ...(effort ? { reasoning_effort: effort } : {}) }
      : { model: name, messages, ...(config.textOnly ? {} : { tools: availableTools.map((f) => ({ type: 'function', function: f })), tool_choice: 'auto' }), ...(!config.textOnly && provider !== 'kimi' ? { response_format: { type: 'json_object' } } : {}), ...thinking, ...(effort && !['off', 'none'].includes(effort) ? { reasoning_effort: effort } : {}), ...(config.maxOutputTokens ? { max_tokens: config.maxOutputTokens } : {}) };
    const serialized = JSON.stringify(body);
    const logical = config.requestIDPrefix ? `${config.requestIDPrefix}:${turn}` : randomUUID();
    const attempt = randomUUID();
    const requestID = logical + ':' + attempt;
    const reservation = config.beforeRequest ? await config.beforeRequest({ provider, model: name, endpointProfile: config.endpointProfile,
      LogicalRequestID: logical, RequestID: requestID, AttemptID: attempt,
      bodyBytes: Buffer.byteLength(serialized, 'utf8'), maxTokens: body.max_tokens ?? null }) : null;
    const deadline = timeLimitSignal(reservation?.DeadlineAt ? Date.parse(reservation.DeadlineAt) : Infinity);
    if (deadline) signal = AbortSignal.any([signal, deadline]);
    const transport = (url, init, exchange = 'inference') => directApiTransport({ url, init, fetcher,
      admissionAt: reservation?.CreatedAt, identity: { RequestID: reservation?.RequestID ?? requestID,
        AttemptID: reservation?.AttemptID ?? attempt, ExecutionID: executionID ?? null,
        Provider: provider, RequestedModel: name, Exchange: exchange },
      emit: event => output.write(JSON.stringify(event) + '\n') });
    let dispatched = false;
    try {
      signal.throwIfAborted();
      await reservation?.sent?.();
      if (authority) authority.authorize(reservation, { Provider: provider, Model: name });
      if (provider === 'gigachat' && !env.GIGACHAT_ACCESS_TOKEN && Date.now() >= tokenExpires) {
        cachedToken = await oauth((url, init) => transport(url, init, 'oauth'), env, signal);
        tokenExpires = Date.now() + 25 * 60 * 1000;
      }
      const key = provider === 'gigachat' ? (env.GIGACHAT_ACCESS_TOKEN || cachedToken) :
        useDpapi ? readDeepSeekDpapi() : env[keyName];
      if (!key) throw new Error(keyName + ' is required for ' + provider);
      signal.throwIfAborted();
      dispatched = true;
      const result = await transport(`${base}/chat/completions`, {
        method: 'POST', signal, ...(useDpapi || authority?.info().DeepSeekOnly ? { redirect: 'error' } : {}),
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: serialized
      });
      await reservation?.settle?.(result.usage ? {
        input_tokens: result.usage.prompt_tokens, output_tokens: result.usage.completion_tokens,
        reasoning_tokens: result.usage.completion_tokens_details?.reasoning_tokens
      } : null, { RuntimeModel: typeof result.model === 'string' ? result.model : null });
      return result;
    } catch (error) {
      if (!dispatched) await reservation?.failed?.('ADMISSION_DENIED').catch(() => {});
      else {
        const reason = signal.aborted || error?.name === 'AbortError' || error?.transportCategory === 'TIMEOUT' ? 'NETWORK_TIMEOUT' :
          error.httpStatus === 429 ? 'PROVIDER_RATE_LIMIT' : 'PROVIDER_DISPATCH_FAILED';
        await reservation?.unknown?.(reason).catch(() => {});
      }
      throw error;
    }
  };
  const run = async (prompt, dir, signal, output, executionID) => {
    const messages = [{ role: 'user', content: prompt }];
    for (let turn = 0; turn < maxTurns; turn += 1) {
      signal.throwIfAborted();
      const result = await send(messages, signal, turn, output, executionID);
      if (result.usage) output.write(`${JSON.stringify({ type: 'turn.completed',
        usage: { input_tokens: result.usage.prompt_tokens ?? 0, output_tokens: result.usage.completion_tokens ?? 0,
          ...(Number.isSafeInteger(result.usage.completion_tokens_details?.reasoning_tokens) ?
            { reasoning_tokens: result.usage.completion_tokens_details.reasoning_tokens } : {}) },
        served_model: result.model ?? null })}\n`);
      else if (result.model) output.write(`${JSON.stringify({ type: 'provider.model', served_model: result.model })}\n`);
      const message = result.choices?.[0]?.message;
      if (!message) throw new Error(`${provider} API returned no message`);
      const calls = provider === 'gigachat'
        ? (message.function_call ? [{ id: randomUUID(), function: message.function_call }] : [])
        : (message.tool_calls ?? []);
      if (config.textOnly && calls.length) throw new Error(`${provider} returned a tool call in text-only mode`);
      if (calls.length === 0) {
        const content = typeof message.content === 'string' ? message.content : '';
        if (config.textOnly) {
          output.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: content } })}\n`);
          return;
        }
        const trimmed = content.trim();
        const fenced = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
        const answer = JSON.parse(fenced ? fenced[1] : trimmed);
        if (typeof answer?.summary !== 'string' || typeof answer?.link !== 'string') throw new Error(`${provider} API returned an invalid wish result`);
        output.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } })}\n`);
        return;
      }
      messages.push(message);
      for (const call of calls) {
        const outputArguments = ['run_command', 'write_file'].includes(call.function.name)
          ? JSON.stringify({ redacted: true }) : call.function.arguments;
        output.write(`${JSON.stringify({ type: 'item.started', item: { type: 'tool_call',
          name: call.function.name, arguments: outputArguments } })}\n`);
        const result = await tool(call.function, dir, signal, { processContainment: config.processContainment,
          agentControl: config.agentControl, toolActor: config.toolActor, toolScope: config.toolScope,
          onToolDenial: config.onToolDenial,
          executionID: `${executionID ?? randomUUID()}-tool-${turn}-${calls.indexOf(call)}` }).catch((error) => {
          if (error.processOutcome) throw error;
          return JSON.stringify({ error: error.message });
        });
        output.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'tool_result',
          name: call.function.name, result: String(result) } })}\n`);
        messages.push(provider === 'gigachat'
          ? { role: 'function', name: call.function.name, content: String(result) }
          : { role: 'tool', tool_call_id: call.id, content: String(result) });
      }
    }
    throw new Error(`Tool turn limit reached (${maxTurns})`);
  };
  return Object.freeze({
    lines: () => [],
    command: () => `API ${provider} model=${name}`,
    start: (_args, signal, dir, executionID) => {
      const child = new EventEmitter();
      child.spawnfile = `API ${provider}`;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      let prompt = '';
      child.stdin.on('data', (chunk) => { prompt += chunk.toString('utf8'); });
      child.stdin.on('end', async () => {
        try {
          await Promise.resolve();
          child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', model: name })}\n`);
          await run(prompt, dir, signal, child.stdout, executionID);
          child.stdout.end(); child.stderr.end(); child.emit('close', 0);
        } catch (error) {
          if (error.processOutcome) { child.processOutcome = error.processOutcome; child.emit('error', error); }
          child.stderr.write(`${error.message}\n`);
          child.stdout.end(); child.stderr.end(); child.emit('close', 1);
        }
      });
      return child;
    }
  });
};
