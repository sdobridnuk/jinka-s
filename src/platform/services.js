// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectPlatform, PLATFORM_WINDOWS } from './detection.js';

const systemdAvailable = (exists = existsSync) => {
  try {
    return exists('/run/systemd/system');
  } catch {
    return false;
  }
};

export const cgroupV2 = ({ root = '/sys/fs/cgroup', read = (path) => readFileSync(path, 'utf8') } = {}) => {
  try {
    return Object.freeze({ available: true, root, controllers: read(join(root, 'cgroup.controllers')).trim().split(/\s+/).filter(Boolean) });
  } catch {
    return Object.freeze({ available: false, root, controllers: [] });
  }
};

export const renderSystemdUnit = ({
  node = '/usr/bin/node',
  entry = '/opt/jinka/bin/jinka-controller.js',
  workingDirectory = '/opt/jinka',
  config = '/etc/jinka/jinka.json',
  user = 'jinka',
  group = 'jinka'
} = {}) => `[Unit]
Description=Jinka Controller
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${user}
Group=${group}
WorkingDirectory=${workingDirectory}
ExecStart=${node} ${entry} --config ${config}
Restart=on-failure
RestartSec=5
TimeoutStopSec=45
KillMode=mixed
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=${workingDirectory}/runtime
StateDirectory=jinka
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
`;

export const serviceLifecycle = ({ platform = process.platform, env = process.env,
  exists = existsSync } = {}) => {
  const kind = detectPlatform(platform);
  const systemd = kind !== PLATFORM_WINDOWS && systemdAvailable(exists);
  return Object.freeze({
    platform: kind,
    capabilities: () => ({
      systemd,
      journal: systemd,
      userScope: systemd && Boolean(env.XDG_RUNTIME_DIR),
      cgroupV2: kind !== PLATFORM_WINDOWS && cgroupV2().available
    }),
    unit: (options = {}) => renderSystemdUnit(options),
    inspect: () => ({
      Systemd: systemd,
      Journal: systemd,
      AuthoritativeController: systemd ? 'systemd-unit' : 'foreground'
    })
  });
};
