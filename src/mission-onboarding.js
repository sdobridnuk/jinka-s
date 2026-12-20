// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, mkdir, writeFile, copyFile, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const git = async (root, ...args) => (await run('git', ['-C', root, ...args],
  { encoding: 'utf8', windowsHide: true })).stdout.trim();

export const discoverProject = async (directory) => {
  const path = resolve(directory);
  try {
    const root = resolve(await git(path, 'rev-parse', '--show-toplevel'));
    const head = await git(root, 'rev-parse', 'HEAD');
    const branch = await git(root, 'branch', '--show-current');
    return { RequestedDirectory: path, RootDirectory: root, GitRepository: root,
      GitHead: head, DefaultBranch: branch || null, IsGitRepository: true };
  } catch (error) {
    if (error.code === 'ENOENT') throw error;
    return { RequestedDirectory: path, RootDirectory: path, GitRepository: null,
      GitHead: null, DefaultBranch: null, IsGitRepository: false };
  }
};

export const onboardingProject = (discovery, config) => {
  if (!discovery.IsGitRepository || !discovery.DefaultBranch) {
    throw new Error('Project registration requires a Git repository with an active branch');
  }
  const root = discovery.RootDirectory;
  const windows = process.env.WINDIR;
  if (windows && (root.toLowerCase() === resolve(windows).toLowerCase() ||
    root.toLowerCase().startsWith(resolve(windows).toLowerCase() + '\\'))) {
    throw new Error('System directories cannot be registered as projects');
  }
  const hash = createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root)
    .digest('hex').slice(0, 12);
  return { ProjectID: `project-${hash}`, DisplayName: basename(root), RootDirectory: root,
    GitRepository: root, DefaultBranch: discovery.DefaultBranch, Enabled: true,
    MaxConcurrentMissions: 2, MaxWorkers: 2,
    DefaultWorkerProfile: config.agent.profileID, SupervisorProfile: config.supervisor.profileID,
    AllowedWorkDirectories: [root], IntegrationPolicy: 'manual' };
};

export const completeProjectOnboarding = async (app, discovery, config, choice) => {
  if (choice === 'cancel') return { Registered: false, Canceled: true, PromptDraft: null };
  if (!['register-only', 'register-and-analyze'].includes(choice)) throw new Error(`Unknown onboarding choice: ${choice}`);
  const project = onboardingProject(discovery, config);
  const registered = (await app.projects.list()).find((item) => item.RootDirectory.toLowerCase() ===
    project.RootDirectory.toLowerCase());
  const selected = registered ?? await app.registerProject(project);
  await app.selectProject(selected.ProjectID);
  const context = await app.refreshProjectContext(selected.ProjectID);
  const template = choice === 'register-and-analyze' ? await app.promptTemplate(
    config.projectOnboarding?.defaultPrompt ?? 'EN_PROJECT_AUDIT') : null;
  return { Registered: true, ProjectID: selected.ProjectID, Context: context,
    PromptDraft: template?.Text ?? null, AutoExecuted: false };
};

export const promptTemplates = Object.freeze([
  ['EN_PROJECT_AUDIT', 'Initial Project Audit'],
  ['EN_PROJECT_REFRESH', 'Refresh Project Context'],
  ['EN_ARCHITECTURE_REVIEW', 'Architecture Review'],
  ['EN_CODE_REVIEW', 'Code Review'],
  ['EN_TEST_ANALYSIS', 'Test Analysis'],
  ['EN_DEPENDENCY_ANALYSIS', 'Dependency Analysis'],
  ['EN_DEVELOPMENT_MISSION', 'Development Mission'],
  ['EN_GIT_INTEGRATION_REVIEW', 'Git Integration Review']
].map(([TemplateID, Title]) => Object.freeze({ TemplateID, Title })));

export const auditArtifacts = Object.freeze(['PROJECT_CONTEXT.json',
  ...['EN', 'RU', 'CN'].flatMap((language) =>
    [`${language}_PROJECT_OVERVIEW.md`, `${language}_DEVELOPMENT_GUIDE.md`])]);

const templateRoot = fileURLToPath(new URL('../templates/', import.meta.url));
export const templateByID = async (id) => {
  const template = promptTemplates.find((item) => item.TemplateID === id);
  if (!template) throw new Error(`Unknown prompt template: ${id}`);
  return { ...template, Text: (await readFile(join(templateRoot, `${id}.md`), 'utf8')).trim() };
};

export const projectContextStore = (base) => ({
  importAudit: async (project, worktree) => {
    const content = JSON.parse(await readFile(join(worktree, 'PROJECT_CONTEXT.json'), 'utf8'));
    if (content.ProjectID !== project.ProjectID) throw new Error('Audit ProjectID does not match the registered project');
    const head = await git(project.RootDirectory, 'rev-parse', 'HEAD');
    if (content.GitHead !== head) throw new Error('Audit GitHead does not match the registered project');
    const changed = (await git(worktree, 'diff', '--name-only', `${project.DefaultBranch}...HEAD`))
      .split(/\r?\n/).filter(Boolean);
    if (changed.some((name) => !auditArtifacts.includes(name))) {
      throw new Error('Audit changed project files outside its declared artifacts');
    }
    for (const filename of auditArtifacts.slice(1)) {
      const markdown = await readFile(join(worktree, filename), 'utf8');
      if (markdown.trim().length < 80) throw new Error(`Audit artifact is too short: ${filename}`);
    }
    const directory = join(base, project.ProjectID, 'context');
    await mkdir(directory, { recursive: true });
    for (const filename of auditArtifacts.slice(1)) await copyFile(join(worktree, filename), join(directory, filename));
    const record = { ...content, ProjectID: project.ProjectID, RootDirectory: project.RootDirectory,
      GitHead: head, AnalyzedAt: new Date().toISOString(), Source: 'AI_MISSION_ARTIFACTS',
      VerificationStatus: 'ARTIFACTS_PRESENT_NOT_INDEPENDENTLY_VERIFIED', AiAnalysisStatus: 'COMPLETED' };
    await writeFile(join(directory, 'PROJECT_CONTEXT.json'), `${JSON.stringify(record, null, 2)}\n`);
    await rm(join(directory, 'PROJECT_CONTEXT.pending.json'), { force: true });
    return record;
  },
  refresh: async (project) => {
    const root = project.RootDirectory;
    const head = await git(root, 'rev-parse', 'HEAD');
    const files = (await git(root, 'ls-files')).split(/\r?\n/).filter(Boolean);
    let manifest = null;
    if (files.includes('package.json')) {
      try {
        const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
        manifest = { name: pkg.name ?? null, version: pkg.version ?? null,
          scripts: Object.keys(pkg.scripts ?? {}), dependencies: Object.keys(pkg.dependencies ?? {}),
          devDependencies: Object.keys(pkg.devDependencies ?? {}) };
      } catch (error) { manifest = { Error: error.message }; }
    }
    const topLevel = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.name !== '.git').map((entry) => ({ Name: entry.name,
        Type: entry.isDirectory() ? 'directory' : 'file' }));
    const context = { ProjectID: project.ProjectID, RootDirectory: root, GitHead: head,
      AnalyzedAt: new Date().toISOString(), Source: 'LOCAL_GIT_AND_PACKAGE_MANIFEST',
      VerificationStatus: 'FACTUAL_SNAPSHOT', TrackedFileCount: files.length,
      TopLevelEntries: topLevel, PackageManifest: manifest, AiAnalysisStatus: 'NOT_RUN' };
    const directory = join(base, project.ProjectID, 'context');
    await mkdir(directory, { recursive: true });
    try {
      const previous = JSON.parse(await readFile(join(directory, 'PROJECT_CONTEXT.json'), 'utf8'));
      if (previous.AiAnalysisStatus === 'COMPLETED') {
        await writeFile(join(directory, 'PROJECT_CONTEXT.pending.json'), `${JSON.stringify(context, null, 2)}\n`);
        return { ...context, PendingAudit: true };
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await writeFile(join(directory, 'PROJECT_CONTEXT.json'), `${JSON.stringify(context, null, 2)}\n`);
    const languages = {
      EN: ['Project overview', 'Development guide', 'This is a local factual snapshot. AI architecture review has not run.', 'Tracked files', 'Package scripts'],
      RU: ['Обзор проекта', 'Руководство разработчика', 'Это фактический локальный снимок. AI-анализ архитектуры ещё не выполнялся.', 'Отслеживаемые файлы', 'Команды пакета'],
      CN: ['项目概览', '开发指南', '这是本地事实快照。尚未运行 AI 架构分析。', '受跟踪文件', '软件包脚本']
    };
    for (const [prefix, [overview, guide, note, tracked, scripts]] of Object.entries(languages)) {
      await writeFile(join(directory, `${prefix}_PROJECT_OVERVIEW.md`),
        `# ${overview}\n\n${note}\n\nProjectID: ${project.ProjectID}\nGit HEAD: ${head}\n${tracked}: ${files.length}\n`);
      await writeFile(join(directory, `${prefix}_DEVELOPMENT_GUIDE.md`),
        `# ${guide}\n\n${note}\n\n${scripts}: ${manifest?.scripts?.join(', ') || 'UNKNOWN'}\n`);
    }
    return context;
  },
  read: async (project) => {
    try {
      const context = JSON.parse(await readFile(join(base, project.ProjectID, 'context', 'PROJECT_CONTEXT.json'), 'utf8'));
      const head = await git(project.RootDirectory, 'rev-parse', 'HEAD');
      return { ...context, CurrentGitHead: head, IsCurrent: head === context.GitHead };
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
});
