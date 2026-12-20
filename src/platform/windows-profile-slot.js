import { isAbsolute } from 'node:path';
import { startWindowsJob } from '../windows-job.js';
import { codexConnectionLaunch, pinConnection } from '../cli-connection-profiles.js';
import { appServerSlot } from './codex-slot-stdio.js';

// The Broker supplies the approved grant. The host independently resolves
// its protected installation snapshot and launches only its own executable.
export async function startWindowsProfileSlot({ grant, registry, hostPolicy, role, cliVersion,
  executable, launchContext, directory, executionID, ownershipDirectory, controls, signal, lifetime = signal }) {
  if (process.platform !== 'win32' || !isAbsolute(executable) || !controls?.executionOnly ||
      typeof controls.authorize !== 'function' || typeof controls.claim !== 'function') {
    throw Error('WINDOWS_PROFILE_SLOT_UNAVAILABLE');
  }
  const profile = pinConnection(registry, role, hostPolicy, cliVersion);
  if (!Number.isSafeInteger(grant.ExpiresAt) || grant.ExpiresAt <= Date.now() ||
      profile.Digest !== grant.ConnectionProfile?.Digest) throw Error('WINDOWS_PROFILE_BINDING_MISMATCH');
  const launch = codexConnectionLaunch(profile, launchContext);
  signal.throwIfAborted();
  const job = startWindowsJob(executable, [...launch.args, '-c', 'windows.sandbox="elevated"', 'app-server'], lifetime, directory, executionID,
    {env:launch.env, ownershipDirectory});
  job.on('error', () => {}); // ready/completed carry the JobHost failure and cleanup record.
  job.stderr.resume();
  try {
    const slot = appServerSlot(job, {...controls, deadline:grant.ExpiresAt, connectionProfile:profile});
    await job.ready;
    await slot.initialize(signal);
    return {slot, job, profileDigest:profile.Digest};
  } catch (error) {
    job.kill();
    if (!(await job.completed).CleanupVerified) throw Error('WINDOWS_PROFILE_SLOT_CLEANUP_UNCERTAIN', {cause:error});
    throw error;
  }
}
