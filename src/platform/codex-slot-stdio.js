// SPDX-License-Identifier: MIT
import { EventEmitter, once } from 'node:events';
import { writeSynced } from '../mission-durable-io.js';
import { digestOf, sha256 } from '../agent-commitment.js';
import { codexPurchasedCreditsStatus } from '../codex-pro-quota.js';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';

const check = ok => { if (!ok) throw new Error('CODEX_SLOT_UNCERTAIN'); };
const terminalStatuses = new Set(['completed', 'failed', 'interrupted']);

async function writeReceipt(directory, name, receipt) {
  await writeSynced(join(directory, name), JSON.stringify(receipt), 'wx');
  if (process.platform === 'linux') {
    const dir = await open(directory, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  }
}

// A protected directory belongs to a single grant and role. Keep the claim
// even on disconnect or an ambiguous write. Never replay a turn on recovery.
export async function claimTurn(directory, scope, threadId, params) {
  const receipt = { ScopeSHA256: digestOf(scope), threadId, RequestSHA256: digestOf(params) };
  await writeReceipt(directory, 'turn.claim', receipt);
  return receipt;
}

// Keep App Server termination separate from successful output and settlement.
export async function journalAppServerTerminal(directory, scope, invocation, claim, event) {
  const stat = await lstat(directory);
  const scopeSHA256 = digestOf(scope);
  check(await realpath(directory) === directory && stat.isDirectory() &&
    (process.platform === 'win32' || stat.uid === process.getuid() && !(stat.mode & 0o077)) &&
    /^(?!0{32}$)[a-f0-9]{32}$/.test(invocation ?? '') && claim?.ScopeSHA256 === scopeSHA256 &&
    claim.threadId === event.ThreadID && /^[a-f0-9]{64}$/.test(claim.RequestSHA256 ?? '') &&
    /^[a-zA-Z0-9][a-zA-Z0-9-]{0,100}$/.test(event.TurnID ?? '') && terminalStatuses.has(event.Outcome));
  await writeReceipt(directory, 'app-server-terminal.json', {
    Kind: 'CODEX_APP_SERVER_TERMINAL_V1', ExecutionID: scope.ExecutionID, InvocationID: invocation,
    ScopeSHA256: scopeSHA256, ClaimSHA256: digestOf(claim),
    ThreadID: event.ThreadID, TurnID: event.TurnID, Outcome: event.Outcome, ObservedAt: event.ObservedAt
  });
}

// Dedicated stdio connection. Only slotConnector constructs thread/turn parameters.
// A terminal notification never proves provider billing.
export function appServerSlot(child, { claim, authorize, journalTerminal, deadline, accountSHA256,
  metadataOnly = false, executionOnly = false, connectionProfile }) {
  check(Number.isSafeInteger(deadline) && deadline > Date.now() && deadline <= Date.now() + 900000);
  let total = 0, sequence = 0, bytes = '', dead = false, started = false, completed = false, claimed = false;
  let dispatchedThread, observedTurn, acknowledgedTurn, turnClaim, terminalEvent, terminalWrite;
  const notifications = [], pending = new Map(), changed = new EventEmitter();
  const close = () => {
    if (dead) return;
    dead = true;
    clearTimeout(watch);
    for (const reject of pending.values()) reject.fail();
    pending.clear();
    changed.emit('change');
    child.stdin.destroy();
    child.kill('SIGKILL');
  };
  const persistTerminal = () => {
    if (!journalTerminal || terminalWrite || !terminalEvent || !acknowledgedTurn) return;
    check(terminalEvent.TurnID === acknowledgedTurn);
    terminalWrite = journalTerminal(turnClaim, terminalEvent);
    terminalWrite.catch(close);
  };
  const watch = setTimeout(close, deadline - Date.now());
  child.once('close', close);
  child.once('error', close);
  child.stdin.on('error', close);
  child.stdout.on('error', close);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    try {
      total += Buffer.byteLength(chunk);
      check(total <= 16 * 1024 ** 2);
      bytes += chunk;
      check(Buffer.byteLength(bytes) <= 2097152);
      while (bytes.includes('\n')) {
        const pos = bytes.indexOf('\n');
        const row = JSON.parse(bytes.slice(0, pos));
        bytes = bytes.slice(pos + 1);
        if ('id' in row) {
          const entry = pending.get(row.id);
          check(entry && !row.method);
          if (executionOnly && row.error) {
            pending.delete(row.id);
            entry.fail(row.error.code === 429 || row.error.data?.httpStatusCode === 429 ?
              'CODEX_PROVIDER_RATE_LIMITED' : 'CODEX_PROVIDER_REQUEST_FAILED');
            close();
            return;
          }
          check(!row.error && row.result != null);
          if (entry.method === 'turn/start') {
            const turn = row.result.turn?.id;
            check(typeof turn === 'string' && turn && (!observedTurn || observedTurn === turn));
            acknowledgedTurn = turn;
            persistTerminal();
          }
          pending.delete(row.id);
          entry.ok(row.result);
          continue;
        }
        if (row.method === 'account/updated' && (!authenticated || executionOnly)) continue;
        check(typeof row.method === 'string' && !['model/rerouted','account/updated','thread/closed'].includes(row.method));
        if (row.method === 'turn/started') {
          const { threadId, turn } = row.params;
          check(!metadataOnly && dispatchedThread && threadId === dispatchedThread && !started &&
            typeof turn?.id === 'string' && turn.id && (!acknowledgedTurn || acknowledgedTurn === turn.id));
          observedTurn = turn.id;
          started = true;
        }
        if (row.method === 'error') check(journalTerminal && !completed && typeof row.params?.willRetry === 'boolean');
        if (['turn/started','turn/completed','error'].includes(row.method) ||
            row.method === 'item/completed' && row.params.item?.type === 'agentMessage') {
          check(started && notifications.length < 4096 && row.params.threadId === dispatchedThread &&
            (['item/completed','error'].includes(row.method) ? row.params.turnId : row.params.turn.id) === observedTurn);
          if (row.method === 'turn/completed') {
            check(!completed && terminalStatuses.has(row.params.turn.status));
            completed = true;
            terminalEvent = { ThreadID: dispatchedThread, TurnID: observedTurn, Outcome: row.params.turn.status,
              ObservedAt: new Date().toISOString() };
            persistTerminal();
          }
          if (row.method === 'item/completed') check(!completed && Buffer.byteLength(row.params.item.text) <= 32768);
          notifications.push(row);
          changed.emit('change');
        }
      }
    } catch { close(); }
  });
  const send = (method, params, signal) => new Promise((ok, reject) => {
    check(!dead && !signal.aborted && Date.now() < deadline);
    const id = ++sequence;
    const abort = () => close();
    const clean = () => signal.removeEventListener('abort', abort);
    pending.set(id, { method, ok(value) { clean(); ok(value); },
      fail(reason = 'CODEX_SLOT_UNCERTAIN') { clean(); reject(new Error(reason)); } });
    signal.addEventListener('abort', abort, { once: true });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
  let nativeAccount;
  const checkNativeSubscription = async signal => {
    const { account } = await send('account/read', { refreshToken: false }, signal);
    check(account?.type === 'chatgpt');
    const identity = digestOf(account);
    nativeAccount ??= identity;
    check(nativeAccount === identity);
    const quota = await send('account/rateLimits/read', {}, signal);
    if (codexPurchasedCreditsStatus(quota) !== 'NONE') throw Error('CODEX_PURCHASED_CREDITS_HOLD');
    const limits = [quota.rateLimits, ...Object.values(quota.rateLimitsByLimitId ?? {})];
    if (!limits.some(row => [row?.primary, row?.secondary].some(window => Number.isFinite(window?.usedPercent))) ||
        limits.some(row => row?.rateLimitReachedType != null || row?.spendControlReached === true ||
          [row?.primary, row?.secondary].some(window => window?.usedPercent >= 100))) throw Error('CODEX_SUBSCRIPTION_QUOTA_HOLD');
  };
  let initialized = false, authenticated = false, attached = false;
  return {
    close,
    async initialize(signal) {
      check(!initialized);
      initialized = true;
      const identity = await send('initialize', { clientInfo: { name: 'jinka-slot', version: '1' },
        capabilities: { experimentalApi: true } }, signal);
      child.stdin.write('{"method":"initialized"}\n');
      if (connectionProfile) {
        check(executionOnly && !metadataOnly && typeof identity.userAgent === 'string' &&
          identity.userAgent.split(' ')[0].split('/').at(-1) === connectionProfile.CLIVersion);
        const { config } = await send('config/read', { includeLayers: false }, signal);
        const pin = connectionProfile;
        check(config.model === pin.ModelID && config.model_reasoning_effort === pin.Effort);
        if (pin.Protocol === 'native') {
          check(config.model_provider === 'openai' && config.forced_login_method === 'chatgpt' &&
            !config.model_providers?.openai && !config.openai_base_url);
          await checkNativeSubscription(signal);
        } else {
          const provider = config.model_providers?.jinka_connection;
          check(pin.Protocol === 'responses' && config.model_provider === 'jinka_connection' &&
            provider?.base_url === pin.BaseURL && provider.wire_api === 'responses' &&
            provider.env_key === 'JINKA_CONNECTION_TOKEN' && provider.requires_openai_auth === false &&
            provider.request_max_retries === 0 && provider.stream_max_retries === 0);
        }
      }
      if (executionOnly) {
        authenticated = true;
        return { Route:'CODEX_APP_SERVER' };
      }
      const account = await send('account/read', { refreshToken: false }, signal);
      const confirmation = await send('account/read', { refreshToken: false }, signal);
      check(digestOf(account) === digestOf(confirmation));
      check(account.account?.type === 'chatgpt' && account.account.planType === 'pro');
      if (claim || authorize || metadataOnly) {
        const { email, workspaceName } = account.account;
        check(typeof email === 'string' && email.trim() && sha256(JSON.stringify(['openai/chatgpt',
          email.trim().toLowerCase(), workspaceName ?? null])) === accountSHA256);
      }
      authenticated = true;
      return { Route: 'CHATGPT_SUBSCRIPTION', Plan: 'pro' };
    },
    async catalog(signal) {
      check(authenticated && !attached);
      const data = [];
      let cursor;
      do {
        check(data.length < 400 && sequence < 12);
        const page = await send('model/list', { limit: 50, includeHidden: false, ...(cursor ? { cursor } : {}) }, signal);
        data.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
      const models = connectionProfile ? [connectionProfile.ModelID] : ['gpt-6.3-astra','gpt-6.2-sol'];
      return models.map(ModelID => {
        const rows = data.filter(x => (x.model ?? x.id) === ModelID);
        check(rows.length === 1);
        return { ModelID, Listed: true, ...(connectionProfile && {Efforts:rows[0].supportedReasoningEfforts.map(x => x.reasoningEffort)}), Medium: rows[0].supportedReasoningEfforts.some(x => x.reasoningEffort === 'medium'),
          Image: rows[0].inputModalities?.includes('image') ?? null };
      });
    },
    async attach(environmentId, port, authBearerToken, signal) {
      check(authenticated && !attached && Number.isInteger(port) && port > 0 && port <= 65535 &&
        typeof authBearerToken === 'string' && authBearerToken.length >= 32);
      check(metadataOnly || typeof claim === 'function' && typeof authorize === 'function');
      const reply = await send('environment/add', { environmentId, execServerUrl: 'ws://127.0.0.1:' + port, authBearerToken }, signal);
      attached = true;
      return reply;
    },
    async request(method, params, { signal }) {
      check(!metadataOnly || !method.startsWith('turn/'));
      check(attached && ['environment/info','environment/status','thread/start','turn/start','turn/interrupt'].includes(method));
      if (method === 'turn/start') {
        check(!metadataOnly && !claimed);
        claimed = true;
        // A durable claim prevents replay, but it does not mean we sent a request.
        // Pin the bytes before waiting on any asynchronous admission checks.
        const request = structuredClone(params);
        const requestHash = digestOf(request);
        check(typeof request.threadId === 'string' && request.threadId);
        if (connectionProfile?.Protocol === 'native') await checkNativeSubscription(signal);
        turnClaim = await claim(request.threadId, request);
        check(!dead && !signal.aborted && requestHash === digestOf(request));
        check(await authorize(request, signal) === true);
        check(!dead && !signal.aborted && requestHash === digestOf(request));
        dispatchedThread = request.threadId;
        const result = await send(method, request, signal);
        check(!dead && result.turn.id === acknowledgedTurn);
        return result;
      }
      return send(method, metadataOnly && method === 'thread/start' ? { ...params, ephemeral: true } : params, signal);
    },
    async events(threadId, turnId, signal) {
      while (!dead && !completed) await once(changed, 'change', { signal });
      check(!dead && completed && threadId === dispatchedThread && turnId === acknowledgedTurn &&
        turnId === observedTurn && notifications.every(({ params }) => params.threadId === threadId &&
        (params.turn?.id ?? params.turnId) === turnId));
      await terminalWrite;
      signal.throwIfAborted();
      return notifications;
    }
  };
}
