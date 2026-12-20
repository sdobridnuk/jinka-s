#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { resolve } from 'node:path';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadJinkaConfig } from '../src/jinka-config.js';
import { jinkaMcpServer } from '../src/mission-mcp.js';
import { missionControllerClient } from '../src/mission-controller.js';
import { missionClientApplication } from '../src/mission-client-app.js';

const args = process.argv.slice(2);
const index = args.indexOf('--config');
const file = resolve(index < 0 ? 'config/jinka.json' : args[index + 1]);
const config = await loadJinkaConfig(file);
if (!config.mcp.enabled) throw new Error('MCP is disabled by Jinka configuration');
if (!config.controller.enabled) throw new Error('MCP requires the shared Jinka controller');
const app = missionClientApplication(missionControllerClient(config, file), config);
await app.restoreProject();
serveStdio(() => jinkaMcpServer(app));
