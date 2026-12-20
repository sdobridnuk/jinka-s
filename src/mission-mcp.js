// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';

const object = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const string = { type: 'string', minLength: 1 };
const result = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: { result: data } });

export const jinkaMcpServer = (app) => {
  const server = new McpServer({ name: 'jinka', version: '1.1.0' });
  const add = (name, description, schema, handler) => server.registerTool(name,
    { description, inputSchema: fromJsonSchema(schema) }, async (args) => result(await handler(args)));
  add('project_list', 'List registered projects', object(), () => app.projects.list());
  add('engineering_backlog_list', 'Read a page of backlog items for a registered project',
    object({ projectID: string, offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 100 } }, ['projectID']),
    ({ projectID, offset, limit }) => app.backlog.list(projectID, { offset, limit }));
  add('engineering_backlog_show', 'Read one backlog item and its evidence history',
    object({ projectID: string, itemID: string }, ['projectID', 'itemID']),
    ({ projectID, itemID }) => app.backlog.show(projectID, itemID));
  add('mission_create', 'Create and schedule a mission in an explicit projectID', object({ prompt: string, projectID: string }, ['prompt', 'projectID']),
    async ({ prompt, projectID }) => {
      const created = await app.submit(prompt, { projectID });
      return { MissionID: created.MissionID, PromptID: created.PromptID, ProjectID: created.ProjectID };
    });
  add('mission_status', 'Read persisted mission state', object({ missionID: string }, ['missionID']),
    ({ missionID }) => app.missionStatus(missionID));
  add('mission_query', 'Read mission control, recovery and verification state without dispatching work',
    object({ missionID: string, projectID: string }, ['missionID', 'projectID']),
    ({ missionID, projectID }) => app.missionQuery(missionID, projectID));
  add('mission_signal', 'Queue or cancel an owner signal for a task execution boundary',
    object({ missionID: string, projectID: string, messageID: string, taskID: string, text: string,
      action: { enum: ['send', 'cancel'] } }, ['missionID', 'projectID', 'messageID']),
    ({ missionID, ...request }) => app.missionSignal(missionID, request));
  add('mission_update', 'Request a durable mission control decision with an explicit project and update ID',
    object({ missionID: string, projectID: string, updateID: string, type: string,
      change: { type: 'object', additionalProperties: true } }, ['missionID', 'projectID', 'updateID', 'type']),
    ({ missionID, projectID, updateID, type, change }) =>
      app.missionUpdate(missionID, { ...change, projectID, updateID, type }));
  add('budget_status', 'Read authoritative durable global budget status', object(), () => app.budgetStatus());
  add('mission_tree', 'Read current mission tree', object({ missionID: string }, ['missionID']),
    ({ missionID }) => app.missionTree(missionID, { color: false }));
  add('mission_pause', 'Stop an active mission in the shared controller', object({ missionID: string }, ['missionID']),
    async ({ missionID }) => ({ Stopped: await app.scheduler.stop(missionID) }));
  add('mission_resume', 'Resume persisted mission work', object({ missionID: string }, ['missionID']),
    async ({ missionID }) => {
      const completion = app.resume(missionID);
      completion.catch(() => {});
      return { MissionID: missionID, Scheduled: true };
    });
  add('agent_list', 'List currently available profiles', object(), () => app.agents());
  add('worktree_list', 'List worktrees for an explicit projectID', object({ projectID: string }, ['projectID']),
    ({ projectID }) => app.worktrees(projectID));
  add('project_context', 'Read context for an explicit projectID', object({ projectID: string }, ['projectID']),
    ({ projectID }) => app.projectContext(projectID));
  add('project_memory', 'Retrieve current owner-shared project memory for a task',
    object({ projectID: string, query: string,
      paths: { type: 'array', maxItems: 40, items: string } }, ['projectID']),
    ({ projectID, query, paths }) => app.retrieveProjectMemory(projectID, { query, paths }));
  add('project_refresh', 'Refresh context for an explicit projectID', object({ projectID: string }, ['projectID']),
    ({ projectID }) => app.refreshProjectContext(projectID));
  add('chat_history', 'Read Chat history for an explicit projectID', object({ projectID: string }, ['projectID']),
    ({ projectID }) => app.chatHistory(projectID));
  add('chat_send', 'Send Chat to an explicit projectID', object({ question: string, projectID: string }, ['question', 'projectID']),
    ({ question, projectID }) => app.chatSend(question, { projectID }));
  add('chat_retry', 'Retry Chat in an explicit projectID', object({ messageID: string, projectID: string }, ['projectID']),
    ({ messageID, projectID }) => app.chatRetry(messageID ?? null, { projectID }));
  add('history_list', 'List prompt history for an explicit projectID', object({ projectID: string }, ['projectID']),
    ({ projectID }) => app.history(projectID).list());
  add('history_search', 'Search prompt history for an explicit projectID',
    object({ projectID: string, query: string }, ['projectID', 'query']),
    ({ projectID, query }) => app.history(projectID).search(query));
  add('history_show', 'Show one prompt from an explicit projectID',
    object({ projectID: string, promptID: string }, ['projectID', 'promptID']),
    ({ projectID, promptID }) => app.history(projectID).show(promptID));
  add('history_reuse', 'Reuse one prompt in the same explicit projectID',
    object({ projectID: string, promptID: string }, ['projectID', 'promptID']), async ({ projectID, promptID }) => {
      const created = await app.reuse(projectID, promptID);
      return { MissionID: created.MissionID, PromptID: created.PromptID, ProjectID: created.ProjectID };
    });
  add('council_prepare', 'Persist a council question without inference', object({ question: string }, ['question']),
    ({ question }) => app.council.prepare(question, app.councilParticipants));
  add('council_start', 'Start an explicitly approved council', object({ councilID: string }, ['councilID']),
    ({ councilID }) => app.council.start(councilID));
  add('council_result', 'Read persisted council result', object({ councilID: string }, ['councilID']),
    ({ councilID }) => app.council.result(councilID));
  return server;
};
