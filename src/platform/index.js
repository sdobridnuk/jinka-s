// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { detectPlatform, isSupportedPlatform, PLATFORM_LINUX, PLATFORM_MACOS, PLATFORM_WINDOWS } from './detection.js';
import { environmentDiscovery } from './environment.js';
import { pathResolver } from './paths.js';
import { processHost } from './process-host.js';
import { secretStore } from './secrets.js';
import { serviceLifecycle } from './services.js';
import { terminalCapabilities } from './terminal.js';

export const platformRuntime = ({ platform = process.platform, env = process.env, options = {},
  stream = process.stdout } = {}) => {
  const kind = detectPlatform(platform);
  return Object.freeze({
    platform: kind,
    windows: kind === PLATFORM_WINDOWS,
    linux: kind === PLATFORM_LINUX,
    macos: kind === PLATFORM_MACOS,
    paths: pathResolver({ platform, env }),
    secrets: secretStore({ platform, env }),
    processHost: processHost({ platform, options }),
    services: serviceLifecycle({ platform, env }),
    terminal: terminalCapabilities({ stream, env }),
    environment: environmentDiscovery({ platform, env }),
    containment: () => kind === PLATFORM_WINDOWS
      ? { Default: 'job-object', CgroupV2: false }
      : kind === PLATFORM_MACOS
        ? { Default: 'process-group', MandatoryIsolation: false, CgroupV2: false, Launchd: true }
        : { Default: 'process-group', MandatoryIsolation: false, CgroupV2: false }
  });
};

export { detectPlatform, isSupportedPlatform, PLATFORM_LINUX, PLATFORM_MACOS, PLATFORM_WINDOWS };
export { OUTCOME_ABORTED, OUTCOME_FAILED, OUTCOME_SUCCESS, OUTCOME_UNKNOWN, classifyOutcome, readProcStat } from './linux-job.js';
