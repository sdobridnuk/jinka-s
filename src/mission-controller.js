// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, createConnection } from 'node:net';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { missionStatusSnapshots } from './mission-status-snapshot.js';
import { missionLock } from './mission-lock.js';
import { authorizeWorkerCommand } from './mission-agent-authority.js';
import { localOwner } from './mission-control-requests.js';
import { buildIdentity } from './build-identity.js';
import { processHost } from './platform/process-host.js';
import { controllerProof, lockWindowsControllerStartup, readWindowsController, recoverWindowsController,
  verifyWindowsController, windowsControllerPipe } from './windows-controller-ownership.js';

export const controllerLocation = (config, configPath) => {
  const metadata = resolve(dirname(configPath), config.controller.metadata);
  if (process.platform === 'win32') {
    const file = resolve(configPath);
    const canonical = file.toLowerCase();
    const identity = config.controller.instanceIdentity;
    return { metadata, address: windowsControllerPipe(canonical, identity),
      legacyAddresses: [file, canonical.replace(/^[a-z]:/, (drive) => drive.toUpperCase())]
        .map((path) => windowsControllerPipe(path, identity)) };
  }
  const digest = createHash('sha256').update(`${resolve(configPath)}:${config.controller.instanceIdentity}`).digest('hex').slice(0, 24);
  const socket = resolve(dirname(metadata), `jinka-${digest}.sock`);
  const address = Buffer.byteLength(socket) <= 103
    ? socket : resolve(`/tmp/jinka-${process.getuid()}`, `${digest}.sock`);
  return { metadata, address };
};

const lines = (socket, receive) => {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > 4 * 1024 * 1024) { socket.destroy(new Error('Controller message too large')); return; }
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      if (line) receive(line);
    }
  });
};

const removeStaleSocket = async (address) => {
  const entry = await lstat(address).catch((error) => { if (error.code !== 'ENOENT') throw error; return null; });
  if (!entry) return;
  if (!entry.isSocket() || entry.uid !== process.getuid()) throw new Error('Unsafe Controller socket path');
  const live = await new Promise((done, reject) => {
    const probe = createConnection(address);
    probe.once('connect', () => { probe.destroy(); done(true); });
    probe.once('error', (error) => {
      if (['ECONNREFUSED', 'ENOENT'].includes(error.code)) done(false); else reject(error);
    });
  });
  if (live) throw new Error('Controller endpoint already active');
  await rm(address, { force: true });
};

export const missionController = (config, configPath, app) => {
  const location = controllerLocation(config, configPath);
  const { metadata, address } = location;
  const token = randomBytes(32).toString('hex');
  const connections = new Set();
  let stopped = false;
  let releaseOwner;
  let started = false;
  let details;
  let shutdown = null;
  const statusSnapshots = missionStatusSnapshots(app, () => ({ PID: process.pid,
    InstanceIdentity: config.controller.instanceIdentity, BuildIdentity: buildIdentity }));
  const missionScoped = new Set(['status_snapshot', 'mission_status', 'task_log', 'output_replay', 'output_wait', 'agent_inbox',
    'agent_message', 'agent_followup', 'mission_tree', 'mission_stop', 'mission_resume', 'mission_resume_preview',
    'mission_retry', 'mission_merge', 'worktree_diff']);
  const mutatingMethods = new Set(['project_register', 'project_refresh', 'chat_send', 'chat_retry', 'mission_create',
    'agent_message', 'agent_followup', 'mission_signal', 'mission_update', 'mission_stop', 'mission_resume', 'mission_recover_worker_acceptance', 'mission_reconcile_interrupted_coding', 'mission_retry', 'mission_merge',
    'ai_team_update', 'goal_create', 'goal_from_backlog', 'goal_action', 'budget_governance_save', 'budget_limits_save', 'history_reuse', 'council_prepare', 'council_approve', 'council_start', 'council_decide']);
  const goalAccess = actor => {
    if (actor !== localOwner || !app.goals) throw new Error('ENGINEERING_GOALS_CONTROLLER_REQUIRED');
    return app.goals;
  };
  const methods = {
    goals_list: (params, actor) => goalAccess(actor).list(params),
    goal_show: ({ goalID }, actor) => goalAccess(actor).show(goalID),
    goal_create: async ({ goal }, actor) => {
      const goals = goalAccess(actor);
      if (goal?.EditorSubmission) {
        const { Editor } = await goals.capabilities();
        if (!Editor?.ProjectIDs.includes(goal.ProjectID) || Date.parse(Editor.ExpiresAt) <= Date.now() ||
            !Editor.Profiles.every(pin => goal.EditorSubmission[pin.Role] === pin.Digest)) {
          throw new Error('EDITOR_HOST_POLICY_REQUIRED');
        }
      }
      return goals.create(goal);
    },
    goal_from_backlog: (input, actor) => goalAccess(actor).createFromBacklog(input),
    goal_action: ({ goalID, action, revision }, actor) => goalAccess(actor).action(goalID, action, revision),
    goal_history: async ({ goalID }, actor) => (await goalAccess(actor).show(goalID)).History,
    goal_evidence: async ({ goalID }, actor) => {
      const row = await goalAccess(actor).show(goalID);
      return { GoalID: goalID, Evidence: row.Evidence, LastCheckpoint: row.LastCheckpoint, GitHubReferences: row.GitHubReferences };
    },
    goal_quota: (_, actor) => goalAccess(actor).quota(),
    goal_capabilities: (_, actor) => goalAccess(actor).capabilities(),
    goal_snapshot: ({ ids }, actor) => goalAccess(actor).snapshot(ids),
    health: () => ({ PID: process.pid, InstanceIdentity: config.controller.instanceIdentity, BuildIdentity: buildIdentity, WorkerTaskProfiles: true }),
    status: () => app.status(),
    budget_status: () => app.budgetStatus(),
    rc1_worker_qualification: (request, actor) => {
      if (actor !== localOwner || !app.rc1WorkerQualification) throw new Error('RC1_FIXTURE_ADMISSION_REQUIRED');
      return app.rc1WorkerQualification(request);
    },
    candidate_preflight: ({projectID}) => app.candidatePreflight(projectID),
    budget_route_preflight: ({missionID,profileIDs,runs}) => app.budgetRoutePreflight(missionID,profileIDs,runs),
    budget_usage: ({missionID}) => app.budgetUsage(missionID),
    budget_governance_save: ({missionID, policy, version}, actor) => {
      if (actor !== localOwner) throw new Error('BUDGET_GOVERNANCE_OWNER_REQUIRED');
      return app.configureGovernance(missionID,policy,version);
    },
    mission_launch_preflight: ({projectID}) => app.launchPreflight(projectID),
    budget_limits: ({ missionID }) => app.budgetLimits(missionID),
    budget_limits_save: ({ limits, version }) => app.saveBudgetLimits(limits, version),
    status_snapshot: (params) => statusSnapshots.get(params),
    project_list: () => app.projects.list(),
    project_register: ({ project }) => app.registerProject(project),
    project_status: () => app.projects.status(),
    engineering_backlog_list: ({ projectID, offset, limit }) => app.backlog.list(projectID, { offset, limit }),
    engineering_backlog_show: ({ projectID, itemID }) => app.backlog.show(projectID, itemID),
    engineering_backlog_ingest: ({ projectID, finding }) => app.backlog.ingest(projectID, finding),
    engineering_backlog_update: ({ projectID, itemID, update }) => app.backlog.update(projectID, itemID, update),
    project_context: ({ projectID }) => app.projectContext(projectID),
    project_refresh: ({ projectID }) => app.refreshProjectContext(projectID),
    project_memory: ({ projectID, query, paths }) => app.retrieveProjectMemory(projectID, { query, paths }),
    project_memory_inspect: ({ projectID }) => app.inspectProjectMemory(projectID),
    project_memory_record: ({ projectID, entry }) => app.recordProjectMemory(projectID, entry, localOwner),
    project_memory_amend: ({ projectID, amendment }) => app.amendProjectMemory(projectID, amendment, localOwner),
    prompt_templates: () => app.promptTemplates(),
    prompt_template: ({ templateID }) => app.promptTemplate(templateID),
    chat_history: ({ projectID }) => app.chatHistory(projectID),
    chat_send: ({ question, projectID, requestedProfile, meta }) => app.chatSend(question, { projectID, requestedProfile, meta }),
    chat_retry: ({ messageID, projectID, requestedProfile, meta }) => app.chatRetry(messageID, { projectID, requestedProfile, meta }),
    mission_create: async ({ prompt, projectID, workers, atomic, templateID, requestedProfile, budgetUsd, budgetPolicy, workerProfiles, resourceLimits }, actor) => {
      if (resourceLimits !== undefined && actor !== localOwner) throw new Error('MISSION_RESOURCE_OWNER_REQUIRED');
      if (budgetPolicy !== undefined && actor !== localOwner) throw new Error('BUDGET_GOVERNANCE_OWNER_REQUIRED');
      if (workerProfiles !== undefined) {
        const team = await app.aiTeam();
        if (!config.supervisor.enabled || !team.primary?.Eligible || !team.primary.RoleEligibility?.includes('SUPERVISOR') ||
            !workerProfiles || typeof workerProfiles !== 'object' || Array.isArray(workerProfiles) ||
            !Object.values(workerProfiles).every(id => team.workers.some(worker => worker.ProfileID === id &&
              worker.Eligible && worker.RoleEligibility?.includes('WORKER')))) throw new Error('LIVE Worker assignment unavailable');
      }
      const created = await app.submit(prompt, { projectID, workers, atomic, templateID, requestedProfile, budgetUsd, ...(budgetPolicy !== undefined ? {budgetPolicy} : {}), workerProfiles, resourceLimits });
      return { MissionID: created.MissionID, PromptID: created.PromptID, ProjectID: created.ProjectID };
    },
    mission_status: ({ missionID }) => app.missionStatus(missionID),
    mission_query: ({ missionID, projectID }, actor) => app.missionQuery(missionID, projectID, actor),
    mission_signal: ({ missionID, projectID, messageID, taskID, text, action, type }, actor) =>
      app.missionSignal(missionID, { projectID, messageID, taskID, text, action, type }, actor),
    mission_update: ({ missionID, projectID, updateID, type, change }, actor) =>
      app.missionUpdate(missionID, { ...change, projectID, updateID, type }, actor),
    task_log: ({ missionID, taskID }) => app.taskLog(missionID, taskID),
    output_replay: ({ missionID, after, taskID, workerID }) => app.outputReplay(missionID, { after, taskID, workerID }),
    output_wait: ({ missionID, after, taskID, workerID }) => app.outputWait(missionID, { after, taskID, workerID }),
    agent_inbox: ({ missionID, agentID }) => app.agentInbox(missionID, agentID),
    agent_message: ({ missionID, agentID, text }) => app.agentMessage(missionID, agentID, text),
    agent_followup: async ({ missionID, agentID }) => {
      const result = await app.agentFollowUp(missionID, agentID);
      result.completion.catch(() => {});
      return { MissionID: result.MissionID, TaskID: result.TaskID, Scheduled: true };
    },
    mission_tree: ({ missionID, collapsed = [], color = false }) => app.missionTree(missionID, { collapsed: new Set(collapsed), color }),
    mission_stop: ({ missionID }) => app.pause(missionID),
    mission_reconcile_interrupted_coding: (params, actor) => {
      if (actor !== localOwner) throw new Error('Dispatch reconciliation requires the local owner');
      return app.reconcileInterruptedCoding(params);
    },
    mission_recover_worker_acceptance: (params, actor) => {
      if (actor !== localOwner) throw new Error('Worker acceptance recovery requires the local owner');
      return app.recoverInterruptedWorkerAcceptance(params);
    },
    mission_resume: async ({ missionID, taskID, resumePrompt }) => {
      await app.resumeCheck(missionID, taskID);
      const work = app.resume(missionID, taskID, resumePrompt); work.catch(() => {});
      return { MissionID: missionID, Scheduled: true };
    },
    mission_resume_preview: ({ missionID, taskID }) => app.resumePreview(missionID, taskID),
    recovery_list: () => app.recovery(),
    mission_retry: async ({ missionID, taskID, profileID }) => {
      const { completion } = await app.scheduleRetry(missionID, taskID, profileID ?? null);
      completion.catch(() => {});
      return { MissionID: missionID, Scheduled: true };
    },
    mission_merge: ({ missionID, taskID }) => app.merge(missionID, taskID),
    agent_list: () => app.agents(),
    model_reputation: ({mode,selectors}) => app.modelReputation(mode,selectors),
    ai_team: () => app.aiTeam(),
    ai_team_update: (change) => app.updateAiTeam(change),
    worktree_list: ({ projectID }) => app.worktrees(projectID),
    worktree_diff: ({ missionID, taskID, page }) => app.worktreeDiff(missionID, taskID, page),
    history_list: ({ projectID }) => app.history(projectID).list(),
    history_search: ({ projectID, query }) => app.history(projectID).search(query),
    history_show: ({ projectID, promptID }) => app.history(projectID).show(promptID),
    history_reuse: async ({ projectID, promptID }) => {
      const created = await app.reuse(projectID, promptID);
      return { MissionID: created.MissionID, PromptID: created.PromptID, ProjectID: created.ProjectID };
    },
    council_prepare: ({ question, missionID, projectID }) => app.council.prepare(question, app.councilParticipants, { missionID, projectID }),
    council_approve: ({ councilID, maxCalls, maxSpendRub }) => app.council.approve(councilID, { maxCalls, maxSpendRub }),
    council_start: ({ councilID }) => app.council.start(councilID),
    council_result: ({ councilID }) => app.council.result(councilID),
    council_list: () => app.council.list(),
    council_decide: ({ councilID, decision, rationale }) => app.council.decide(councilID, decision, rationale),
    shutdown: () => { setImmediate(() => shutdown().catch(() => {})); return { Stopping: true }; }
  };
  const server = createServer((socket) => {
    const requests = new Set();
    const clientIDs = new Set();
    connections.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('end', () => { if (!socket.writableEnded) socket.end(); });
    socket.on('close', () => {
      connections.delete(socket);
      for (const request of requests) request.abort();
      requests.clear();
      for (const clientID of clientIDs) statusSnapshots.release(clientID);
    });
    lines(socket, async (line) => {
      let id = null;
      let operation = null;
      try {
        const request = JSON.parse(line);
        id = request.id;
        if (process.platform === 'win32' && request.method === 'health_proof' && !Object.hasOwn(request, 'token')) {
          if (!started || stopped || typeof request.params?.nonce !== 'string' || !/^[a-f0-9]{64}$/.test(request.params.nonce)) {
            throw new Error('Controller ownership proof unavailable');
          }
          socket.write(`${JSON.stringify({ id, result: controllerProof(details, request.params.nonce) })}\n`);
          return;
        }
        const actor = request.token === token ? localOwner : app.authenticateWorkerControl?.(request.token);
        if (!actor) throw new Error('Controller authentication failed');
        if (actor !== localOwner) authorizeWorkerCommand(actor, request.method, request.params);
        if (stopped) throw new Error('Controller is stopping');
        if (!Object.hasOwn(methods, request.method)) throw new Error(`Unknown controller method: ${request.method}`);
        operation = new AbortController();
        requests.add(operation);
        const params = { ...(request.params ?? {}), signal: operation.signal };
        if (request.method === 'status_snapshot') clientIDs.add(params.clientID);
        if (missionScoped.has(request.method) && params.projectID != null && params.missionID) {
          const owned = await app.missionStatus(params.missionID);
          if (owned.ProjectID !== params.projectID) {
            throw new Error(`Mission ${params.missionID} does not belong to project ${params.projectID}`);
          }
        }
        const value = await methods[request.method](params, actor);
        if (mutatingMethods.has(request.method)) statusSnapshots.invalidate();
        if (!socket.destroyed && !socket.writableEnded) socket.write(`${JSON.stringify({ id, result: value })}\n`);
      } catch (error) {
        if (!socket.destroyed && !socket.writableEnded) socket.write(`${JSON.stringify({ id, error: error.message })}\n`);
      } finally {
        if (operation) requests.delete(operation);
      }
    });
  });
  const controller = Object.freeze({
    address,
    start: async () => {
      await mkdir(dirname(metadata), { recursive: true });
      const unlockStartup = process.platform === 'win32' ? await lockWindowsControllerStartup(metadata) : null;
      let unlock;
      const temporary = `${metadata}.${randomUUID()}.tmp`;
      try {
        unlock = await missionLock(dirname(metadata), `${basename(metadata)}.owner`).acquire();
        if (unlockStartup) await recoverWindowsController(location, config.controller.instanceIdentity);
        if (process.platform !== 'win32' && dirname(address) !== dirname(metadata)) {
          const directory = dirname(address);
          await mkdir(directory, { recursive: true, mode: 0o700 });
          const status = await lstat(directory);
          if (!status.isDirectory() || status.uid !== process.getuid() || (status.mode & 0o077) !== 0) {
            throw new Error('Unsafe Controller socket directory');
          }
        }
        if (process.platform !== 'win32') await removeStaleSocket(address);
        await new Promise((done, reject) => { server.once('error', reject); server.listen(address, done); });
        await app.recoverSessions?.();
        await app.publishBudgetAuthority?.();
        details = { PID: process.pid, Address: address, Token: token,
          InstanceIdentity: config.controller.instanceIdentity, StartedAt: new Date().toISOString() };
        await writeFile(temporary, `${JSON.stringify(details)}\n`, { mode: 0o600, flag: 'wx' });
        started = true;
        await rename(temporary, metadata);
        releaseOwner = unlock;
        return { PID: process.pid, Address: address, Metadata: metadata };
      } catch (error) {
        for (const socket of connections) socket.destroy();
        if (server.listening) await new Promise((done) => server.close(done));
        started = false;
        await unlock?.();
        throw error;
      } finally {
        await rm(temporary, { force: true }).catch(() => {});
        await unlockStartup?.();
      }
    },
    diagnostics: () => ({ Connections: connections.size, Stopped: stopped, Snapshots: statusSnapshots.diagnostics() }),
    stop: async () => {
      if (stopped || !started) return;
      stopped = true;
      const stopping = app.pauseAll ? await app.pauseAll('OWNER_SHUTDOWN') :
        { Active: app.scheduler.status().ActiveMissions, Queued: app.scheduler.status().QueuedMissions };
      if (!app.pauseAll) { app.scheduler.pause();
        for (const id of stopping.Active) app.scheduler.stop(id, 'OWNER_SHUTDOWN'); }
      const deadline = Date.now() + 15000;
      await processHost().stopAll();
      while (app.scheduler.status().ActiveMissions.length && Date.now() < deadline) await delay(25);
      if (app.scheduler.status().ActiveMissions.length) throw new Error('Active missions did not stop within 15 seconds');
      if (app.verifyCheckpoint) for (const id of [...stopping.Active, ...stopping.Queued]) await app.verifyCheckpoint(id);
      statusSnapshots.close();
      for (const socket of connections) socket.end();
      await new Promise((done) => server.close(done));
      try {
        const current = JSON.parse(await readFile(metadata, 'utf8'));
        if (current.Token === token) await rm(metadata, { force: true });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      } finally { await releaseOwner(); }
    }
  });
  shutdown = controller.stop;
  return controller;
};

export const missionControllerClient = (config, configPath) =>
  controllerClient(controllerLocation(config, configPath), config.controller.instanceIdentity);

export const workerControllerClient = (address, token) => {
  if (typeof address !== 'string' || !address || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error('Worker Controller credentials are missing');
  }
  return controllerClient({ address }, null, token);
};

const controllerClient = (location, instanceIdentity, workerToken = null) => {
  const { metadata } = location;
  let socket = null;
  let connection = null;
  let opening = null;
  let openingSocket = null;
  let closed = false;
  let nextID = 0;
  let submitted = 0;
  const connect = async () => {
    if (closed) throw new Error('Client closed');
    if (socket && !socket.destroyed) return connection;
    if (opening) return opening;
    opening = (async () => {
      const windows = process.platform === 'win32' && !workerToken;
      const marker = windows ? await readWindowsController(location, instanceIdentity) : null;
      if (windows && !marker) throw Object.assign(new Error('Controller ownership marker is absent'), { code: 'ENOENT' });
      const details = workerToken ? { Address: location.address, Token: workerToken } :
        windows ? marker.details : JSON.parse(await readFile(metadata, 'utf8'));
      if (closed) throw new Error('Client closed');
      const client = createConnection(details.Address);
      openingSocket = client;
      try {
        await new Promise((done, reject) => {
          client.once('connect', done); client.once('error', reject); client.once('close', () => reject(new Error('Client closed')));
        });
        if (windows) await verifyWindowsController(client, details);
      } catch (error) { client.destroy(); throw error; }
      openingSocket = null;
      if (closed) { client.destroy(); throw new Error('Client closed'); }
      socket = client;
      const active = new Map();
      connection = { client, token: details.Token, active };
      client.on('close', () => {
        if (socket === client) { socket = null; connection = null; }
        for (const item of active.values()) item.reject(new Error('Controller disconnected; outcome may be unknown'));
        active.clear();
      });
      lines(client, (line) => {
        const reply = JSON.parse(line);
        const item = active.get(reply.id);
        if (!item) return;
        active.delete(reply.id);
        if (reply.error) item.reject(new Error(reply.error)); else item.resolve(reply.result);
      });
      return connection;
    })();
    try { return await opening; } finally { opening = null; openingSocket = null; }
  };
  return Object.freeze({
    request: async (method, params = {}) => {
      if (closed) throw new Error('Client closed');
      const current = await connect();
      if (closed) throw new Error('Client closed');
      const id = `${++nextID}-${randomUUID()}`;
      return new Promise((resolveResult, reject) => {
        current.active.set(id, { resolve: resolveResult, reject });
        current.client.write(`${JSON.stringify({ id, token: current.token, method, params })}\n`);
        submitted += 1;
      });
    },
    close: () => {
      if (closed) return;
      closed = true;
      if (openingSocket) openingSocket.destroy();
      const error = new Error('Client closed');
      if (connection) {
        for (const item of connection.active.values()) item.reject(error);
        connection.active.clear();
      }
      if (socket) { socket.end(); socket.destroy(); }
    },
    diagnostics: () => ({ Closed: closed, Connected: Boolean(socket && !socket.destroyed),
      PendingRequests: connection?.active.size ?? 0, SubmittedRequests: submitted })
  });
};
