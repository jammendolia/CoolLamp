import { validFirmwareVersion } from '../../mobile/src/lamps.js';

// Leave room for the transport's full check and the final verified route read.
const defaultCheckTimeout = 105000;
const checkLater = 'You can check for updates later in Updates.';
const terminalErrors = new Set(['Update couldn’t start', 'Update needs attention', 'Update not confirmed']);

function targetRow(manager, id) {
  return manager.rows.find(row => row.id === id);
}

function isNewer(candidate, installed) {
  if (!candidate || !installed) return false;
  const current = installed.split('.').map(Number);
  for (const [index, part] of candidate.split('.').map(Number).entries()) {
    if (part !== current[index]) return part > current[index];
  }
  return false;
}

function unavailable(row) {
  return {
    phase: 'unavailable', currentVersion: validFirmwareVersion(row?.version),
    availableVersion: null, progress: null, detail: checkLater
  };
}

export function setupFirmwareState(manager, id) {
  const row = targetRow(manager, id);
  const state = unavailable(row);
  if (!row) return state;

  if (row.updating || row.updatePending) {
    const progress = Number.isFinite(row.progress) && row.progress >= 0 && row.progress <= 100 ? row.progress : null;
    return { ...state, phase: 'updating', progress, detail: row.detail ?? '', status: row.status };
  }
  if (row.busy) return { ...state, phase: 'checking', detail: '' };
  if (row.status === 'Update check needs attention') return { ...state, phase: 'check-failed' };
  if (terminalErrors.has(row.status)) return { ...state, phase: 'failed', detail: row.detail ?? checkLater, status: row.status };

  const availableVersion = validFirmwareVersion(row.availableVersion);
  if (row.privateOffer === false && row.updateAvailable && row.canInstall && isNewer(availableVersion, state.currentVersion)) {
    return { ...state, phase: 'available', availableVersion, detail: '' };
  }
  if (row.status === 'Updated') return { ...state, phase: 'updated', detail: '' };
  if (row.status === 'Up to date') return { ...state, phase: 'up-to-date', detail: '' };
  return state;
}

export async function checkSetupFirmware(manager, id, { signal, timeoutMs = defaultCheckTimeout } = {}) {
  if (!id || signal?.aborted) return unavailable(targetRow(manager, id));
  const before = setupFirmwareState(manager, id);
  if (before.phase === 'updating') return before;

  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    const completed = await Promise.race([
      new Promise(resolve => controller.signal.addEventListener('abort', () => resolve(false), { once: true })),
      Promise.resolve().then(() => manager.check(id, { publicOnly: true, signal: controller.signal }))
        .then(() => true, () => false)
    ]);
    if (signal?.aborted) return unavailable(targetRow(manager, id));
    if (!completed) return { ...unavailable(targetRow(manager, id)), phase: 'check-failed' };

    const result = setupFirmwareState(manager, id);
    // The device uses the same terminal error phase for checks and installations.
    return result.phase === 'failed' ? { ...result, phase: 'check-failed' } : result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function installSetupFirmware(manager, id, expectedVersion) {
  const state = setupFirmwareState(manager, id);
  if (state.phase !== 'available' || state.availableVersion !== expectedVersion) return state;
  // This is the same durable update job as Updates. Leaving setup must not cancel it.
  await manager.install(id, { publicOnly: true, expectedVersion });
  return setupFirmwareState(manager, id);
}
