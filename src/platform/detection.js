// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

export const PLATFORM_WINDOWS = 'windows';
export const PLATFORM_LINUX = 'linux';
export const PLATFORM_MACOS = 'macos';

export const detectPlatform = (value = process.platform) => {
  if (value === 'win32') return PLATFORM_WINDOWS;
  if (value === 'linux') return PLATFORM_LINUX;
  if (value === 'darwin') return PLATFORM_MACOS;
  throw new Error(`UNSUPPORTED_PLATFORM: ${value}`);
};

export const isSupportedPlatform = (value = process.platform) => {
  try {
    detectPlatform(value);
    return true;
  } catch {
    return false;
  }
};
