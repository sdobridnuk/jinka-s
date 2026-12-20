// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { isIP } from 'node:net';
import { constants } from 'node:os';

const dns = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NONAME', 'ENODATA']);
const tcp = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL']);
const tls = new Set(['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_SIGNATURE_FAILURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE',
  'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', 'ERR_TLS_REQUIRED_SERVER_NAME', 'EPROTO']);
const proxy = new Set(['UND_ERR_PRX_TLS', 'UND_ERR_PROXY', 'ERR_PROXY_CONNECTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED']);
const timeout = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'BUDGET_TIME_CAP']);
const codes = new Set([...Object.keys(constants.errno), ...dns, ...tcp, ...tls, ...proxy, ...timeout,
  'UND_ERR_SOCKET', 'UND_ERR_ABORTED', 'UND_ERR_INVALID_ARG', 'UND_ERR_DESTROYED', 'UND_ERR_CLOSED',
  'UND_ERR_RES_CONTENT_LENGTH_MISMATCH', 'ABORT_ERR', 'HTTP_ERROR']);
const names = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AggregateError', 'SystemError',
  'NetworkError', 'SocketError', 'ConnectTimeoutError', 'HeadersTimeoutError', 'BodyTimeoutError',
  'RequestAbortedError', 'AbortError', 'TimeoutError']);
const syscalls = new Set(['connect', 'getaddrinfo', 'getnameinfo', 'read', 'write', 'lookup']);
const safeMessages = new Set(['fetch failed', 'terminated', 'other side closed', 'socket hang up',
  'self-signed certificate', 'self-signed certificate in certificate chain', 'certificate has expired',
  'unable to verify the first certificate', 'unable to get local issuer certificate',
  'The operation was aborted', 'This operation was aborted', 'The operation was aborted due to timeout',
  'Proxy response (407) !== 200 when HTTP Tunneling']);

export const serializeTransportError = (error, hostname) => {
  const seen = new WeakSet();
  let remaining = 10;
  const visit = (value, depth) => {
    if (depth > 4 || remaining-- <= 0) return { truncated: true };
    if (value === null || typeof value !== 'object') return { message: '[redacted]' };
    if (seen.has(value)) return { circular: true };
    seen.add(value);
    const result = { name: names.has(value.name) ? value.name : 'Error' };
    const code = value.code === 'BUDGET_TIME_CAP: remaining 0 seconds' ? 'BUDGET_TIME_CAP' : value.code;
    if (codes.has(code)) result.code = code;
    if (Number.isSafeInteger(value.errno)) result.errno = value.errno;
    if (syscalls.has(value.syscall)) result.syscall = value.syscall;
    const address = value.address ?? value.hostname;
    if (typeof address === 'string' && address.length <= 253 && ((!address.includes('%') && isIP(address)) || address === hostname)) result.address = address;
    if (Number.isInteger(value.port) && value.port > 0 && value.port <= 65535) result.port = value.port;
    const message = value.message;
    const systemMessage = result.syscall && result.code ? result.syscall + ' ' + result.code : null;
    const endpoint = result.address && (result.port ? result.address + ':' + result.port : result.address);
    const httpMessage = result.code === 'HTTP_ERROR' && Number.isInteger(value.status) && value.status >= 100 && value.status <= 599;
    result.message = safeMessages.has(message) || (systemMessage && message === systemMessage) ||
      (systemMessage && endpoint && message === systemMessage + ' ' + endpoint) ? message :
      httpMessage ? 'HTTP ' + value.status : systemMessage ?? '[redacted]';
    if (value.cause !== undefined) result.cause = visit(value.cause, depth + 1);
    if (Array.isArray(value.errors)) {
      result.errors = value.errors.slice(0, 4).map(item => visit(item, depth + 1));
      if (value.errors.length > 4) result.truncated = true;
    }
    return result;
  };
  try { return visit(error, 0); }
  catch { return { name: 'Error', message: '[redacted]' }; }
};

const classify = (details, undici, phase, signal) => {
  const nodes = [details, undici].filter(Boolean);
  for (const item of nodes) nodes.push(...(item.cause ? [item.cause] : []), ...(item.errors ?? []));
  if (signal?.aborted && (signal.reason?.name === 'TimeoutError' || (timeout.has(signal.reason?.code) || signal.reason?.code === 'BUDGET_TIME_CAP: remaining 0 seconds')) ||
      nodes.some(item => item.name === 'TimeoutError' || timeout.has(item.code))) return 'TIMEOUT';
  if (phase === 'http_status') return 'HTTP_ERROR';
  if (nodes.some(item => proxy.has(item.code) ||
    item.message === 'Proxy response (407) !== 200 when HTTP Tunneling')) return 'PROXY_ERROR';
  if (nodes.some(item => dns.has(item.code))) return 'DNS_ERROR';
  if (nodes.some(item => tls.has(item.code))) return 'TLS_ERROR';
  if (nodes.some(item => tcp.has(item.code) || (item.code === 'ECONNRESET' && item.syscall === 'connect')))
    return 'TCP_CONNECT_ERROR';
  return 'TRANSPORT_ERROR_UNKNOWN';
};

const context = new AsyncLocalStorage();
const requests = new WeakMap();
const sockets = new WeakMap();
const stamp = () => ({ At: new Date().toISOString(), MonotonicMs: performance.now() });
const mark = (trace, key) => { trace.timings[key] ??= stamp(); };
const tracked = (key, extra = null) => payload => {
  const trace = requests.get(payload.request);
  if (!trace || !trace.open) return;
  mark(trace, key);
  extra?.(trace, payload);
};
const handlers = {
  'undici:request:create': ({ request }) => {
    const trace = context.getStore();
    if (!trace?.open || trace.requestMatched || request.method !== 'POST' ||
      String(request.origin) !== trace.url.origin || request.path !== trace.url.pathname + trace.url.search) return;
    trace.requestMatched = true;
    requests.set(request, trace);
    mark(trace, 'RequestCreated');
  },
  'undici:client:connected': ({ socket }) => { if (socket) sockets.set(socket, stamp()); },
  'undici:client:sendHeaders': tracked('HeadersDispatchObserved', (trace, { socket }) => {
    if (sockets.has(socket)) trace.timings.SocketEstablished ??= sockets.get(socket);
  }),
  'undici:request:bodySent': tracked('RequestBodySent'),
  'undici:request:headers': tracked('ResponseHeadersObserved', (trace, { response }) => {
    if (Number.isInteger(response?.statusCode)) trace.status = response.statusCode;
  }),
  'undici:request:trailers': tracked('ResponseTransferCompleted'),
  'undici:request:error': tracked('RequestErrorObserved', (trace, { error }) => {
    trace.undiciError ??= serializeTransportError(error, trace.url.hostname);
  })
};
let active = 0;
const subscriptions = action => {
  for (const [name, handler] of Object.entries(handlers)) channel(name)[action](handler);
};

export const directApiTransport = async ({ url, init, fetcher, identity, admissionAt, emit }) => {
  const trace = { url: new URL(url), open: true, timings: {} };
  if (active++ === 0) subscriptions('subscribe');
  mark(trace, 'TransportStarted');
  let phase = 'fetch';
  let details;
  let category;
  try {
    const response = await context.run(trace, () => fetcher(url, init));
    mark(trace, 'FetchResponseReceived');
    if (Number.isInteger(response.status)) trace.status = response.status;
    if (!response.ok) {
      phase = 'http_status';
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error('HTTP ' + response.status), { code: 'HTTP_ERROR', status: response.status });
    }
    phase = 'response_body';
    const result = await response.json();
    mark(trace, 'ResponseBodyCompleted');
    return result;
  } catch (error) {
    mark(trace, 'Failed');
    details = serializeTransportError(error, trace.url.hostname);
    category = classify(details, trace.undiciError, phase, init.signal);
    throw Object.assign(new Error(details.message, { cause: details }), { name: details.name, transportCategory: category,
      httpStatus: phase === 'http_status' ? trace.status : null });
  } finally {
    trace.open = false;
    if (--active === 0) subscriptions('unsubscribe');
    emit({ type: 'api.transport', ...identity, EndpointOrigin: trace.url.origin, AdmissionAt: admissionAt ?? null,
      Timings: trace.timings, ElapsedMs: Math.round((performance.now() - trace.timings.TransportStarted.MonotonicMs) * 1000) / 1000,
      HTTPStatus: trace.status ?? null, Phase: details ? phase : 'complete',
      Category: category ?? null,
      Cancelled: Boolean(details && init.signal?.aborted),
      Error: details ?? null, UndiciError: trace.undiciError ?? null });
  }
};
