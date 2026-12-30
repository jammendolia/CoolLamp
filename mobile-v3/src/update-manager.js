import { validFirmwareVersion } from '../../mobile/src/lamps.js';
import { sameUpdateArtifact, validDeviceUpdateJob } from './device-update-job.js';

const journalKey = 'coollamp.preview.updates.pending.v1';
const identity = /^[0-9a-f]{12}$/;
const bootId = /^(?!0+$)[0-9a-f]{16}$/;
const statusLifetime = 45000;
const parallelCheckLimit = 3;
const backgroundCheckInterval = 6 * 60 * 60 * 1000;
const backgroundRetryInterval = 15 * 60 * 1000;
const paused = ms => new Promise(resolve => setTimeout(resolve, ms));
const inProgress = status => status?.receiver === true || [1, 3, 4].includes(status?.phase);

const problem = {
  1: 'Reconnect the device to Wi-Fi and check again.',
  2: 'The device could not set its clock.',
  3: 'The device could not reach the update service.',
  4: 'The device rejected the release information.',
  5: 'This release requires a different update slot.',
  6: 'The device could not download or verify the release.',
  7: 'The device could not save the update.',
  8: 'The device needs more free memory to update.'
};

function pendingUpdate(value) {
  return identity.test(value?.id ?? '') && bootId.test(value?.boot ?? '') &&
    validFirmwareVersion(value?.version) && validFirmwareVersion(value?.expectedVersion) &&
    (value.privateSha256 === undefined || /^[0-9a-f]{64}$/.test(value.privateSha256)) &&
    (value.privateSize === undefined || Number.isInteger(value.privateSize) && value.privateSize >= 288 &&
      value.privateSize <= 2097152 && value.privateSha256 !== undefined) &&
    (value.localFirstJob === undefined || validDeviceUpdateJob(value.localFirstJob) &&
      value.localFirstJob.version === value.expectedVersion && value.privateSha256 === undefined) &&
    value.version !== value.expectedVersion && Number.isFinite(value.startedAt) && value.startedAt > 0;
}

function canObserve(device, pending) {
  if (!device?.wifiAddress) return false;
  // Full state can go quiet while the receiver owns flash and the compact
  // status route still answers. Keep the verified pre-install origin, and
  // only switch to another address after the directory verifies it.
  return device.status === 'online' ||
    (device.status !== 'needs-access' && pending?.address === device.wifiAddress);
}

function messageFor(error, fallback) {
  switch (error?.code) {
    case 'offline': return 'The device didn’t answer over Wi-Fi.';
    case 'needs-access':
    case 'auth': return 'Check device access in Devices.';
    case 'identity': return 'Check the device’s connection in Devices.';
    case 'unsupported': return 'This device needs another update method.';
    case 'storage': return 'The phone could not save the update record.';
    default: return fallback;
  }
}

function activity(status, installing = false, job) {
  if (job) {
    const receipt = status?.localFirstJob;
    if (receipt?.jobId !== job.jobId || !sameUpdateArtifact(receipt, job)) return null;
    if (status.route === 'donation' || status.route === 'internet') {
      return { status: 'Updating', progress: status.progress, busy: true,
        detail: status.route === 'donation' ? 'From your local network' : 'From the cloud' };
    }
    switch (receipt.state) {
      case 1:
      case 2:
        return { status: 'Preparing update', busy: true };
      case 3:
        return { status: 'Updating', busy: true };
      case 4:
        return { status: 'Restarting', busy: true };
      case 5:
      case 7:
        return { status: 'Verifying restart', busy: true };
      default:
        return null;
    }
  }
  if (status?.phase === 4) return { status: 'Restarting', busy: true };
  if (status?.phase === 3 || status?.receiver) {
    return { status: 'Updating', progress: status.progress, busy: true };
  }
  if (status?.phase === 1) return { status: installing ? 'Preparing update' : 'Checking for updates', busy: true };
  return null;
}

export class UpdateManager {
  #status = new Map();
  #pending = new Map();
  #active = new Map();
  #feedback = new Map();
  #listeners = new Set();
  #refreshing = null;
  #checkingAll = false;
  #background = null;
  #nextBackgroundCheck = new Map();
  #storageReady = true;

  constructor({ directory, transport, storage = globalThis.localStorage,
    now = Date.now, sleep = paused, pollMs = 3000, watchMs = 270000 } = {}) {
    Object.assign(this, { directory, transport, storage, now, sleep, pollMs, watchMs });
    try {
      const records = JSON.parse(storage?.getItem(journalKey) ?? '[]');
      if (!Array.isArray(records) || records.some(record => !pendingUpdate(record))) {
        this.#storageReady = false;
      } else {
        for (const record of records) this.#pending.set(record.id, record);
      }
    } catch {
      this.#storageReady = false;
    }
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit() {
    for (const listener of this.#listeners) listener();
  }

  #row(id) { return this.directory.entry(id); }

  #freshStatus(id) {
    const known = this.#status.get(id);
    return known && this.now() - known.at < statusLifetime ? known.value : null;
  }

  #remember(id, status) {
    if (status?.id === id && validFirmwareVersion(status.version)) {
      const previous = this.#status.get(id)?.value;
      this.#status.set(id, { value: status, at: this.now() });
      const label = this.#feedback.get(id)?.status;
      const recoveredCheck = label === 'Update check needs attention' && (status.available ||
        status.checkedAt > 0 && status.checkedAt !== previous?.checkedAt && [0, 2].includes(status.phase) && !status.error);
      if (recoveredCheck || label === 'Check connection' || status.available && ['Up to date', 'Updated'].includes(label)) {
        this.#feedback.delete(id);
      }
    }
  }

  #record(id, value) {
    if (!this.storage || !this.#storageReady) throw Object.assign(Error('Update record storage unavailable.'), { code: 'storage' });
    const next = new Map(this.#pending);
    if (value) next.set(id, value);
    else next.delete(id);
    try { this.storage.setItem(journalKey, JSON.stringify([...next.values()])); }
    catch { throw Object.assign(Error('Update record storage unavailable.'), { code: 'storage' }); }
    this.#pending = next;
  }

  #finish(id, label, detail = '') {
    try {
      if (this.#pending.has(id)) this.#record(id, null);
    } catch {
      // Keep the record fenced even if the phone can no longer save a result.
      this.#feedback.set(id, { status: 'Check update result', detail: 'The phone could not save the update result.' });
      return;
    }
    this.#feedback.set(id, { status: label, detail });
  }

  get rows() {
    const installBusy = this.#pending.size > 0 || [...this.#active.values()].some(value => value.kind === 'install');
    return this.directory.rows.map(row => {
      const observed = this.#freshStatus(row.id);
      const previous = this.#status.get(row.id)?.value;
      const feedback = this.#feedback.get(row.id);
      const pending = this.#pending.get(row.id);
      const running = this.#active.get(row.id);
      const reachable = row.status === 'online' && Boolean(row.wifiAddress);
      const version = observed?.version ?? previous?.version ?? row.firmwareVersion;
      const base = { id: row.id, name: row.name, room: row.room, version, availableVersion: null,
        canCheck: false, canInstall: false, busy: false, progress: null, privateOffer: Boolean(observed?.privateOffer),
        updating: running?.kind === 'install' || Boolean((reachable || pending && canObserve(row, pending)) &&
          (observed?.receiver || observed?.phase === 3 || observed?.phase === 4 ||
            pending?.localFirstJob && [1, 2, 3, 4].includes(observed?.localFirstJob?.state))),
        updatePending: Boolean(pending),
        updateAvailable: reachable && !pending && running?.kind !== 'install' &&
          observed?.available === true && !inProgress(observed) && validFirmwareVersion(observed.latest) !== null };
      if (running) {
        const current = activity(observed, running.kind !== 'check', pending?.localFirstJob);
        return { ...base, ...current, ...running.view, busy: true,
          availableVersion: running.kind === 'install' ? pending?.expectedVersion ?? observed?.latest : null };
      }
      if (pending) {
        const current = activity(observed, true, pending.localFirstJob);
        if (current) return { ...base, ...current, availableVersion: pending.expectedVersion };
        return { ...base, status: 'Check update result', canCheck: canObserve(row, pending),
          detail: feedback?.detail ?? 'The device hasn’t confirmed this update yet.' };
      }
      if (!reachable) {
        return { ...base, status: row.status === 'offline' ? 'Offline' :
          row.status === 'needs-access' ? 'Check access' : 'Checking connection',
          detail: row.status === 'needs-access' ? 'Open Devices to check access.' : '' };
      }
      const liveActivity = activity(observed);
      if (liveActivity) return { ...base, ...liveActivity };
      const canCheck = observed?.canCheck ?? true;
      if (feedback) return { ...base, ...feedback, canCheck,
        canInstall: Boolean(observed?.available && observed?.canInstall && !installBusy && this.#storageReady),
        availableVersion: observed?.available ? observed.latest : null };
      if (observed?.phase === 5 && !observed.localFirstOffer) {
        return { ...base, status: 'Update needs attention', detail: problem[observed.error] ?? 'Check for updates again.', canCheck };
      }
      if (observed?.available && validFirmwareVersion(observed.latest)) {
        return { ...base, status: 'Update available', availableVersion: observed.latest, canCheck,
          ...(observed.privateOffer ? { detail: observed.previewPull ? 'Installs on the lamp over Wi-Fi' : 'Wi-Fi preview update' } :
            observed.localFirstOffer ? {} : { detail: 'Downloads from the cloud' }),
          canInstall: observed.canInstall && !installBusy && this.#storageReady };
      }
      if (observed && !observed.canCheck) return { ...base, status: 'Update unavailable' };
      return { ...base, canCheck, status: observed?.checkedAt > 0 ? 'Up to date' : 'Ready to check' };
    });
  }

  async refresh({ deviceId } = {}) {
    if (deviceId !== undefined) return this.#readAll(deviceId);
    if (this.#refreshing) return this.#refreshing;
    this.#refreshing = this.#readAll().finally(() => { this.#refreshing = null; });
    return this.#refreshing;
  }

  async #readAll(deviceId) {
    const before = new Map(this.directory.rows.map(row => [row.id, this.#status.get(row.id)]));
    // An update check may temporarily suspend the lamp's state endpoint.
    // Let the update transport observe that lamp until its result is known.
    const shouldProbe = id => !this.#active.has(id) && this.#status.get(id) === before.get(id);
    await this.directory.refresh({ deviceId, shouldProbe, onUpdate: () => this.#emit() }).catch(() => {});
    const reachable = this.directory.rows.filter(row =>
      (deviceId === undefined || deviceId === row.id) &&
      canObserve(row, this.#pending.get(row.id)) && shouldProbe(row.id));
    await Promise.allSettled(reachable.map(async row => {
      const pending = this.#pending.get(row.id);
      if (pending) return this.#reconcileOnce(row, pending);
      const previous = this.#status.get(row.id);
      const stillCurrent = () => !this.#active.has(row.id) && this.#status.get(row.id) === previous;
      try {
        const status = await this.transport.inspect(row, { publicOnly: deviceId !== undefined });
        if (!stillCurrent()) return;
        this.#remember(row.id, status);
      } catch (error) {
        if (!stillCurrent()) return;
        this.#status.delete(row.id);
        if (!this.#feedback.has(row.id)) {
          this.#feedback.set(row.id, { status: 'Check connection', detail: messageFor(error, 'Firmware status is unavailable.') });
        }
      }
    }));
    this.#emit();
  }

  checkInBackground({ signal, isActive = () => true } = {}) {
    if (this.#background) return this.#background;
    if (this.#refreshing || this.#checkingAll || signal?.aborted || !isActive()) return;
    this.#background = this.#scanForUpdates(signal, isActive).finally(() => { this.#background = null; });
    return this.#background;
  }

  async #recoverRoute(id, signal) {
    await this.directory.refresh({ deviceId: id, signal }).catch(() => { signal?.throwIfAborted(); });
    signal?.throwIfAborted();
    const device = this.#row(id);
    return canObserve(device) ? device : null;
  }

  async #runCheck(device, { signal, publicOnly } = {}) {
    const recover = () => this.#recoverRoute(device.id, signal);
    const status = await this.transport.check(device, { signal, publicOnly, recover });
    if (!signal?.aborted && status?.id === device.id && !canObserve(this.#row(device.id))) await recover();
    return status;
  }

  async #scanForUpdates(signal, isActive) {
    const canRun = () => !signal?.aborted && isActive() && !this.#checkingAll && !this.#pending.size &&
      ![...this.#active.values()].some(run => run.kind === 'install');
    const waiting = this.directory.rows.filter(row => this.#pending.has(row.id) &&
      !this.#active.has(row.id) && canObserve(row, this.#pending.get(row.id)));
    if (waiting.length) {
      await Promise.allSettled(waiting.map(row => this.#reconcileOnce(row, this.#pending.get(row.id))));
      this.#emit();
    }
    if (!canRun()) return;
    // Setup checks for its own public update once the lamp is named.
    const online = this.directory.rows.filter(row =>
      row.setupComplete !== false && canObserve(row) && !this.#active.has(row.id));
    // Read the offers first so a slow release check can't hold up the Home badge.
    await Promise.allSettled(online.filter(row => !this.#freshStatus(row.id)).map(async row => {
      const status = await this.transport.inspect(row, { signal });
      if (canRun() && !this.#active.has(row.id)) this.#remember(row.id, status);
    }));
    if (!canRun()) return;
    this.#emit();
    for (const { id } of online) {
      if (!canRun()) break;
      const device = this.#row(id);
      const status = this.#freshStatus(id);
      if (!canObserve(device) || this.#active.has(id) || !status?.canCheck || status.privateOffer ||
          status.automatic || this.now() < (this.#nextBackgroundCheck.get(id) ?? 0)) continue;
      this.#nextBackgroundCheck.set(id, this.now() + backgroundRetryInterval);
      const run = { kind: 'background', view: { status: 'Checking for updates' } };
      this.#active.set(id, run);
      this.#emit();
      try {
        const checked = await this.#runCheck(device, { signal });
        if (!signal?.aborted) {
          this.#remember(id, checked);
          if (checked.phase !== 5) this.#nextBackgroundCheck.set(id, this.now() + backgroundCheckInterval);
        }
      } catch { /* A quiet check can be retried when the device is reachable. */ }
      finally {
        this.#active.delete(id);
        this.#emit();
      }
    }
  }

  async #task(id, kind, initial, work) {
    if (this.#active.has(id)) return;
    this.#feedback.delete(id);
    const run = { kind, view: initial };
    this.#active.set(id, run);
    this.#emit();
    try {
      await work(run);
    } catch (error) {
      this.#feedback.set(id, { status: kind === 'check' ? 'Update check needs attention' : 'Check update result',
        detail: messageFor(error, 'Try checking the device’s update status again.') });
    } finally {
      this.#active.delete(id);
      this.#emit();
    }
  }

  async checkAll() {
    if (this.#checkingAll) return;
    this.#checkingAll = true;
    try {
      const targets = this.rows.filter(row => row.canCheck && canObserve(this.#row(row.id)));
      const running = new Set();
      const track = promise => {
        const job = promise.finally(() => running.delete(job));
        running.add(job);
      };
      // A quiet check already sent to a lamp uses one slot until it returns.
      if (this.#background && [...this.#active.values()].some(run => run.kind === 'background')) {
        track(this.#background.catch(() => {}));
      }
      for (const { id } of targets) {
        if (running.size >= parallelCheckLimit) await Promise.race(running);
        if (canObserve(this.#row(id))) track(this.check(id));
      }
      await Promise.all(running);
    } finally {
      this.#checkingAll = false;
    }
  }

  async check(id, { publicOnly = false, signal } = {}) {
    const device = this.#row(id);
    if (!device || signal?.aborted || !this.rows.find(row => row.id === id)?.canCheck) return;
    const pending = this.#pending.get(id);
    if (pending) {
      await this.#task(id, 'result', { status: 'Checking update result' }, async () => {
        await this.#reconcileOnce(device, pending);
      });
      return;
    }
    await this.#task(id, 'check', { status: 'Checking for updates' }, async () => {
      let status;
      try { status = await this.#runCheck(device, { publicOnly, signal }); }
      catch (error) {
        if (!signal?.aborted) throw error;
        return;
      }
      if (signal?.aborted) return;
      this.#remember(id, status);
      if (status.available || inProgress(status)) return;
      if (status.phase === 5) this.#feedback.set(id, { status: 'Update needs attention',
        detail: problem[status.error] ?? 'Check for updates again.' });
      else if (status.checkedAt > 0) this.#feedback.set(id, { status: 'Up to date', detail: '' });
    });
  }

  async install(id, { publicOnly = false, expectedVersion } = {}) {
    const row = this.rows.find(device => device.id === id);
    const device = this.#row(id);
    if (!device || !row?.canInstall) return;
    const observed = this.#freshStatus(id);
    if (publicOnly && (!observed || observed.privateOffer || expectedVersion !== row.availableVersion)) return;
    const expectedArtifact = observed?.privateOffer ? null : observed?.localFirstOffer;
    await this.#task(id, 'install', { status: 'Preparing update' }, async run => {
      let result;
      try {
        result = await this.transport.install(device, row.availableVersion, {
          expectedArtifact, publicOnly,
          beforeSend: proof => {
            const record = { id: proof.id, version: proof.version, expectedVersion: proof.expectedVersion,
              boot: proof.boot, address: device.wifiAddress, startedAt: this.now(),
              ...(proof.privateSha256 ? { privateSha256: proof.privateSha256, privateSize: proof.privateSize } : {}),
              ...(proof.localFirstJob ? { localFirstJob: proof.localFirstJob } : {}) };
            if (record.id !== id || !pendingUpdate(record) || record.expectedVersion !== row.availableVersion ||
                (publicOnly && proof.privateSha256) ||
                Boolean(expectedArtifact || record.localFirstJob) && !sameUpdateArtifact(record.localFirstJob, expectedArtifact)) {
              throw new Error('The selected update changed.');
            }
            this.#record(id, record);
          }
        });
      } catch (error) {
        const pending = this.#pending.get(id);
        if (pending) return this.#watch(id, pending, run);
        this.#feedback.set(id, { status: 'Update couldn’t start',
          detail: messageFor(error, 'Check for updates again to see what is available.') });
        return;
      }
      this.#remember(id, result.status);
      if (result.disposition === 'up-to-date') return this.#finish(id, 'Up to date');
      if (result.disposition === 'rejected') {
        return this.#finish(id, 'Update couldn’t start', 'The device declined the update. Check again for the current release.');
      }
      const pending = this.#pending.get(id);
      if (pending) return this.#watch(id, pending, run, result.completion);
    });
  }

  async #reconcileOnce(device, pending, sending = false) {
    const id = device.id;
    if (this.#pending.get(id) !== pending) return false;
    let status;
    try {
      status = await this.transport.poll(device, { boot: pending.boot, expectedVersion: pending.expectedVersion,
        ...(pending.privateSha256 ? { privateSha256: pending.privateSha256, privateSize: pending.privateSize } : {}),
        ...(pending.localFirstJob ? { localFirstJob: pending.localFirstJob } : {}) });
    } catch {
      return false;
    }
    if (this.#pending.get(id) !== pending || status?.id !== id) return false;
    this.#remember(id, status);
    if (status.installed && status.version === pending.expectedVersion && status.bootHealthy &&
        bootId.test(status.boot ?? '') && status.boot !== pending.boot) {
      this.#finish(id, 'Updated');
      return true;
    }
    if (pending.localFirstJob) {
      const receipt = status.localFirstJob;
      if (receipt?.jobId === pending.localFirstJob.jobId && receipt.state === 6 &&
          sameUpdateArtifact(receipt, pending.localFirstJob)) {
        this.#finish(id, 'Update needs attention', problem[receipt.error] ?? 'The device could not finish this update.');
        return true;
      }
      return false;
    }
    if (!sending && status.phase === 5 && status.version !== pending.expectedVersion) {
      this.#finish(id, 'Update needs attention', problem[status.error] ?? 'The device could not finish this update.');
      return true;
    }
    if (status.bootHealthy && bootId.test(status.boot ?? '') && status.boot !== pending.boot &&
        status.version !== pending.expectedVersion && !inProgress(status)) {
      this.#finish(id, 'Update not confirmed', 'Check for the current release before trying another update.');
      return true;
    }
    return false;
  }

  async #watch(id, pending, run, completion) {
    const deadline = this.now() + this.watchMs;
    let lastLookup = 0;
    let sending = Boolean(completion);
    if (completion) void completion.then(() => { sending = false; }, () => { sending = false; });
    while (this.now() < deadline && this.#pending.get(id) === pending) {
      const device = this.#row(id);
      const observable = canObserve(device, pending);
      if (observable && await this.#reconcileOnce(device, pending, sending)) {
        if (!canObserve(this.#row(id))) await this.#recoverRoute(id);
        return;
      }
      if (device?.status !== 'online' && this.now() - lastLookup >= 10000) {
        lastLookup = this.now();
        await this.#recoverRoute(id);
      }
      const observed = this.#freshStatus(id);
      run.view = activity(observed, true, pending.localFirstJob) ?? {
        status: sending ? 'Sending update' : observed?.version === pending.expectedVersion ? 'Verifying restart' : 'Waiting for the device',
        progress: null
      };
      this.#emit();
      await this.sleep(this.pollMs);
    }
    if (this.#pending.get(id) === pending) this.#feedback.set(id, {
      status: 'Check update result', detail: 'The device hasn’t confirmed this update yet.'
    });
  }
}
