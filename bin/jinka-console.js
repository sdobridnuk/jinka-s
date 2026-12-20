#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { resolve } from 'node:path';
import { loadJinkaConfig } from '../src/jinka-config.js';
import { jinkaApplication } from '../src/mission-app.js';
import { runMissionConsole } from '../src/mission-console.js';
import { missionControllerClient } from '../src/mission-controller.js';
import { missionClientApplication, missionClientSession } from '../src/mission-client-app.js';

const args = process.argv.slice(2);
const index = args.indexOf('--config');
const file = resolve(index < 0 ? 'config/jinka.json' : args[index + 1]);
const config = await loadJinkaConfig(file);
const client = config.controller.enabled ? missionControllerClient(config, file) : null;
const application = client ? missionClientApplication(client, config) :
  jinkaApplication(config, file, { commitments: config.commitments });
const app = client ? application : missionClientSession(application);
await app.restoreProject();
await runMissionConsole(app);
client?.close();
