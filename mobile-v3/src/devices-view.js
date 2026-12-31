import { mountBrightness } from './brightness-control.js';
import { mountInlineName } from './inline-name.js';
import { retryRecoveredWifiRead } from './home-recovery.js';
import { lampPlaybackView, supportsSeparatePlayback } from './playback-controls.js';
import { createLampPreviewArt, setLampPreviewArt } from './lamp-preview-art.js';
import { mountEffectWheel } from './effect-wheel.js';
import { clearPasswordField } from './password-visibility.js';
import { checkSetupFirmware, installSetupFirmware, setupFirmwareState } from './setup-firmware-update.js';

const pages = { 'account-access': 'account-access-title', home: 'home-title', devices: 'devices-title', updates: 'updates-title', settings: 'settings-title',
  'people-access': 'people-access-title', 'add-device': 'add-device-title', 'device-detail': 'device-detail-title', group: 'group-title' };
const sightingLifetime = 10000;
const pairingSearchTime = 15000;
const handoffRetryDelays = [0, 350, 1000];
const otherNetwork = 'other';
const directoryError = 'Couldn’t refresh the Devices list.';
const setupFirmwareKey = 'coollamp.preview.setup-firmware.v1';
const setupDraftPrefix = 'coollamp.preview.setup-name.v1.';
const $ = id => document.getElementById(id);

function text(id, value) {
  const element = $(id);
  if (element.textContent !== value) element.textContent = value;
}

function listButton(name, subtitle, graphic, onClick, action = '›', presence = '') {
  const row = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'device-row';
  const copy = document.createElement('span');
  const title = document.createElement('strong');
  title.textContent = name;
  const detail = document.createElement('span');
  detail.className = 'secondary-copy';
  detail.textContent = subtitle;
  copy.append(title, detail);
  if (presence) {
    const status = document.createElement('span');
    status.className = 'device-presence';
    status.dataset.presence = presence === 'Online' ? 'online' : 'unknown';
    status.textContent = presence;
    copy.append(status);
  }
  const chevron = document.createElement('span');
  chevron.className = 'device-row-action';
  chevron.textContent = action;
  chevron.setAttribute('aria-hidden', 'true');
  button.append(graphic, copy, chevron);
  button.onclick = onClick;
  row.append(button);
  return row;
}

function prepareRoomAction(button) {
  button.className = 'text-button device-room-action';
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-controls', 'device-room-dialog');
  const label = document.createElement('span');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  for (const [key, value] of Object.entries({
    viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.75',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true'
  })) svg.setAttribute(key, value);
  path.setAttribute('d', 'm15 6 3 3M4 20l4-.8L20 7.2a1.5 1.5 0 0 0 0-2.1l-1.1-1.1a1.5 1.5 0 0 0-2.1 0L4.8 16Z');
  svg.append(path);
  button.append(label, svg);
}

function updateRoomAction(button, { name, room }) {
  button.firstElementChild.textContent = room || 'Assign room';
  button.setAttribute('aria-label', room ? `Edit room for ${name}, ${room}` : `Assign room for ${name}`);
}

function bluetoothMessage(error) {
  if (error?.code === 'BLUETOOTH_OFF') return 'Turn on Bluetooth to find your lamp.';
  if (/permission|not authorized|denied|unauthori[sz]ed/i.test(error?.message ?? '')) {
    return 'Allow Bluetooth for CoolLamp Redesign Preview in iPhone Settings, then try again.';
  }
  return error?.message || 'Couldn’t find your lamp. Try again nearby.';
}

function pairingProblem(error) {
  const message = error?.message ?? '';
  if (error?.code === 'PAIRING_KEYS_CHANGED' || /peer removed pairing information|pairing (?:information|keys) (?:was |were )?(?:removed|lost)/i.test(message)) {
    return 'removed';
  }
  if (error?.code === 'SETUP_CONNECTION_LOST' ||
      /^(?:(?:read|connection|set notifications) timeout|connection changed or cancelled|the lamp disconnected)[.!]?(?:$| )/i.test(message) ||
      /could not (?:retrieve this authorized lamp|verify this lamp.s Bluetooth identity)/i.test(message)) return 'connection';
  return null;
}

function pairingRecoveryCopy(problem) {
  return problem === 'removed' ? 'This lamp’s old pairing is gone. Pair it again to continue.'
    : 'Couldn’t reconnect to this lamp. Keep it powered and try again. If you reset it, pair it again.';
}

function setupFailure(error, { blinking, confirmed }) {
  if (error?.code === 'BLUETOOTH_OFF') return bluetoothMessage(error);
  if (error?.code === 'SETUP_EXPIRED') return 'The lamp stopped waiting. Find it again and click while it blinks.';
  if (error?.code === 'SETUP_CONNECTION_LOST') return 'The connection dropped. Bring your phone closer and find the lamp again.';
  if (error?.code === 'SETUP_UNAVAILABLE') return 'Couldn’t start quick setup. Find the lamp again or choose Pair manually.';
  if (confirmed) return 'Your lamp confirmed the click. Use Pair manually to finish connecting.';
  return blinking ? 'Couldn’t confirm your click. Find the lamp again and click while it blinks.'
    : 'The lamp didn’t respond. Keep it powered and try again nearby.';
}

function visibleHomeLampShortcut(device) {
  if (!device.setupComplete) return false;
  return device.group?.role === 0 || supportsSeparatePlayback(device.group) && device.group.paused === true ||
    (!device.group && Boolean(device.accessoryId || device.legacyAccessoryId) && !device.wifiAddress);
}

export function mountDevices({ inventory, setup, household, personalHome = () => false, control = setup, discovery,
  authorization, isNative, group, directory, onHome, onPageChange, updateManager, sharedOnly = false,
  storage = globalThis.localStorage, wifiAvailable = () => null }) {
  let page = household ? 'account-access' : 'home';
  let pairingMode = authorization ? 'checking' : 'scan';
  let scanMode = null;
  let setupStep = 'find-device';
  let setupBack = 'devices';
  let wifiMode = 'setup';
  let repairingId = null;
  let pairingRecovery = null;
  let detailPairingProblem = null;
  let setupFirmware = null;
  let setupFirmwareTimer;
  let work = null;
  let identifyTask = null;
  let remainingCandidates = [];
  let pairingTimeout;
  let announcementTimeout;
  let directoryTimer;
  let directoryRequest;
  let roomTarget = null;
  let returnCheckTimer;
  let shownId = null;
  let detail = null;
  let detailBack = 'devices';
  let detailBackGroup = null;
  let catalog = [];
  let catalogRead;
  let networks = [];
  let detailNeedsCheck = false;
  let reconnecting = false;
  let previewReadTimer;
  let previewRead;
  let previewStale = false;
  let previewReadFailures = 0;
  let accessOrigin = null;
  let returning = null;
  const nearby = new Map();
  const dismissed = new Set();
  const pairingRows = new Map();
  const deviceCards = new Map();
  const brightness = mountBrightness('detail-brightness', level => {
    if (!detail?.state || detailNeedsCheck || reconnecting || previewStale || work || detail.state.brightness === level) return;
    const id = shownId;
    return run(signal => useControl('Setting brightness…', active => control.setBrightness(id, level, { signal: active }), signal), 'detail-feedback');
  });
  const effectWheel = mountEffectWheel($('detail-effect-wheel'), changeDetailEffect);
  $('detail-effects-title').tabIndex = -1;
  const deviceName = mountInlineName('device-detail', { label: 'lamp', limit: 48,
    save: (target, name, signal) => saveDeviceName('device-detail', target, name, signal) });
  const detailRoomAction = $('detail-edit-room');
  prepareRoomAction(detailRoomAction);
  detailRoomAction.onclick = () => editRoom(shownId);

  const foreground = () => document.visibilityState !== 'hidden';
  const localOwner = () => !sharedOnly && (!household || personalHome() || household.view?.viewer.role === 'owner');
  const canSetup = () => localOwner() && !household?.cachedView;
  const localScope = () => household?.localScope ?? (personalHome() || !household ? 'personal' : null);
  const canEditRoom = device => Boolean(localScope() && localOwner() && device?.setupComplete && device.accessSource === 'personal');
  const scopedKey = key => household?.live && !personalHome() ? key + '.' + household.localScope : key;
  const canAnnounce = () => canSetup() && isNative && pairingMode === 'scan' && foreground() && (page === 'home' || page === 'devices');
  const canFind = () => canSetup() && isNative && pairingMode === 'scan' && foreground() && page === 'add-device' && setupStep === 'find-device';
  const canDiscover = () => canAnnounce() || canFind();

  function deviceNameTarget(device, fromList = false) {
    const saved = inventory.get(device.id);
    const scope = localScope();
    const eligible = fromList ? device.accessSource === 'personal' && device.setupComplete
      : saved?.setupComplete && (saved.accessoryId || saved.wifiAddress);
    return {
      id: device.id, key: scope + '.' + device.id, name: fromList ? device.name : saved?.name || device.name,
      editable: Boolean(isNative && scope && localOwner() && eligible && setup.rename)
    };
  }

  async function saveDeviceName(origin, target, name, signal) {
    if (work) throw Error('Wait for the lamp to finish, then try again.');
    const fromList = origin === 'devices';
    const current = () => {
      signal.throwIfAborted();
      const row = fromList ? directory.entry(target.id) : lampRow(target.id);
      const selected = row && deviceNameTarget(row, fromList);
      if (page !== origin || (!fromList && shownId !== target.id) ||
          !selected?.editable || selected.key !== target.key) {
        throw Error('The selected lamp changed.');
      }
      return row;
    };
    const row = current();
    await run(async workSignal => {
      const active = AbortSignal.any([signal, workSignal]);
      const record = inventory.get(target.id);
      if (fromList && !record?.accessoryId && !record?.wifiAddress) {
        if (row.recoveryPending) throw Error('Wait for this lamp to reconnect before saving its name.');
        try { await readPersonalLamp(target.id, row, active); }
        catch (error) {
          if (error.needsPassword) throw Error('Open this lamp to enter its password, then try saving its name again.');
          throw error;
        }
        current();
      }
      const saved = await setup.rename({ id: target.id, name, signal: active });
      active.throwIfAborted();
      current();
      renderCollections();
      if (origin === 'device-detail') {
        detail = { ...detail, device: { ...detail.device, ...saved } };
        text('detail-feedback', '');
        renderDetail();
      }
    }, null);
  }

  function lampRow(id) {
    return directory.rows.find(device => device.id === id) ?? inventory.get(id);
  }

  function groupLeader(device) {
    if (device?.group?.role === 1) return device.id;
    if (device?.group?.role === 2) return device.group.leader;
    return null;
  }

  function groupLabel(id) {
    const leader = lampRow(id);
    return leader?.groupName || (leader?.name ? `${leader.name} group` : '');
  }

  function createDeviceCard(id, style) {
    const node = $('device-card-template').content.firstElementChild.cloneNode(true);
    const fields = Object.fromEntries([...node.querySelectorAll('[data-field]')].map(el => [el.dataset.field, el]));
    const prefix = 'device-card-' + id;
    node.dataset.deviceId = id;
    for (const name of ['name-form', 'name-input', 'name-error']) fields[name].id = prefix + '-' + name;
    fields['name-label'].htmlFor = fields['name-input'].id;
    fields['name-input'].setAttribute('aria-describedby', fields['name-error'].id);
    fields['edit-name'].setAttribute('aria-controls', fields['name-form'].id);
    fields.art.append(createLampPreviewArt(style));
    fields.open.onclick = () => openDetail(id);
    prepareRoomAction(fields.room);
    fields.room.onclick = () => editRoom(id);
    const editor = mountInlineName(prefix, { label: 'lamp', limit: 48,
      save: (target, name, signal) => saveDeviceName('devices', target, name, signal)
    }, suffix => fields[suffix.slice(1)]);
    return { node, fields, editor, style };
  }

  function renderDeviceCards(rows) {
    const list = $('device-list');
    const obsolete = new Set(deviceCards.keys());
    const focused = list.contains(document.activeElement) ? document.activeElement : null;
    for (const [index, device] of rows.entries()) {
      const { id, name, nameTarget, style, room, groupLabel, presence, canEditRoom, preview } = device;
      let card = deviceCards.get(id);
      if (!card) {
        card = createDeviceCard(id, style);
        deviceCards.set(id, card);
      }
      const { node, fields, editor } = card;
      if (card.style !== style) {
        fields.art.replaceChildren(createLampPreviewArt(style));
        card.style = style;
      }
      editor.update(nameTarget);
      fields['edit-name'].setAttribute('aria-label', 'Edit lamp name for ' + name);
      fields.open.setAttribute('aria-label', 'Open ' + name);
      const summary = [canEditRoom ? '' : room || 'No room set', groupLabel].filter(Boolean).join(' · ');
      if (fields.summary.textContent !== summary) fields.summary.textContent = summary;
      if (fields.presence.textContent !== presence) fields.presence.textContent = presence;
      fields.presence.dataset.presence = presence === 'Online' ? 'online' : 'unknown';
      fields.room.hidden = !canEditRoom;
      if (canEditRoom) updateRoomAction(fields.room, device);
      if (list.children[index] !== node) list.insertBefore(node, list.children[index] ?? null);
      setLampPreviewArt(fields.art.firstElementChild, preview ?? {});
      obsolete.delete(id);
    }
    for (const id of obsolete) {
      const card = deviceCards.get(id);
      card.editor.close();
      card.node.remove();
      deviceCards.delete(id);
    }
    if (focused?.isConnected && document.activeElement !== focused && !focused.closest('[hidden]')) {
      focused.focus({ preventScroll: true });
    }
  }

  function renderHomeLampShortcuts(rows) {
    const list = $('home-lamp-shortcuts');
    list.hidden = !rows.length;
    const existing = new Map([...list.children].map(row => [row.dataset.deviceId, row]));
    for (const [index, device] of rows.entries()) {
      const current = existing.get(device.id);
      const { preview, id, name, room, groupLabel, style, presence } = device;
      const layout = [name, room, groupLabel, style, presence];
      const signature = JSON.stringify(layout);
      let row = current;
      if (current?.dataset.signature !== signature) {
        const subtitle = [room || 'No room set', groupLabel].filter(Boolean).join(' · ');
        row = listButton(name, subtitle, createLampPreviewArt(style), () => openDetail(id, 'home'), '›', presence);
        row.className = 'home-lamp-card';
        row.dataset.deviceId = id;
        row.dataset.signature = signature;
        const changeEffect = document.createElement('button');
        changeEffect.type = 'button';
        changeEffect.className = 'secondary-button';
        changeEffect.textContent = 'Change effect';
        changeEffect.setAttribute('aria-label', `Change effect for ${name}`);
        changeEffect.onclick = () => openDetail(id, 'home', null, { focusEffects: true });
        row.append(changeEffect);
        if (current) {
          const focused = [...current.children].indexOf(document.activeElement);
          current.replaceWith(row);
          if (focused >= 0) {
            const target = row.children[focused] ?? row.firstElementChild;
            target.focus({ preventScroll: true });
          }
        }
      }
      if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null);
      setLampPreviewArt(row.firstElementChild.firstElementChild, preview ?? {});
      existing.delete(device.id);
    }
    for (const obsolete of existing.values()) obsolete.remove();
  }

  function renderCollections() {
    const rows = directory.rows;
    const devices = rows.map(device => {
      const leader = groupLeader(device);
      const belonging = leader ? groupLabel(leader) || 'Saved group' : device.group?.role === 0 ? 'No group' : 'Group unknown';
      const association = device.status === 'online' && supportsSeparatePlayback(device.group);
      const playback = association && device.group.paused === true ? 'Playing separately' :
        association && device.group.role === 2 && device.group.paused === false && device.group.active === false ? 'Waiting for group' : '';
      const bluetoothOnly = Boolean(device.accessoryId || device.legacyAccessoryId) && !device.wifiAddress;
      const shared = household?.live && device.accessSource === 'household';
      const presence = shared ? (waitingForSharedAccess(device) ? 'Waiting for access' : 'Check connection') :
        !device.setupComplete ? 'Finish setup' : bluetoothOnly ? 'Connect over Bluetooth' : ({
        online: 'Online', offline: 'Offline', 'needs-access': 'Check access', unknown: 'Check connection'
      }[device.status] ?? 'Checking connection');
      const groupSummary = [belonging, playback].filter(Boolean).join(' · ');
      return { id: device.id, name: device.name, nameTarget: deviceNameTarget(device, true), style: device.style, room: device.room, groupLabel: groupSummary, presence,
        canEditRoom: canEditRoom(device), preview: device.setupComplete ? device.preview : null };
    }).sort((first, second) => first.name.localeCompare(second.name) || first.id.localeCompare(second.id));
    $('devices-empty').hidden = devices.length > 0;
    $('devices-empty').querySelector('p').textContent = canSetup()
      ? 'Set up a lamp to see and manage it here.'
      : 'No devices are available in this Home on this phone.';
    renderHomeSetup();
    renderDeviceCards(devices);
    const shortcutIds = new Set(rows.filter(visibleHomeLampShortcut).map(device => device.id));
    const shortcuts = devices.filter(device => shortcutIds.has(device.id));
    renderHomeLampShortcuts(shortcuts);
  }

  function updateGroup(snapshot, { connected = true, leaderId, memberRemoval } = {}) {
    const list = $('playing-group-lamps');
    const existing = new Map([...list.children].map(row => [row.dataset.deviceId, row]));
    for (const [index, member] of (snapshot?.members ?? []).entries()) {
      const device = lampRow(member.id);
      const name = device?.name ?? member.name;
      const isSeparate = member.id === leaderId ? snapshot.coordinatorPaused === true :
        device?.group?.leader === leaderId && device.group.paused === true;
      const status = memberRemoval?.pending.has(member.id) ? 'Removal pending' :
        !connected ? 'Last confirmed member' : isSeparate ? 'Playing separately' :
        member.online ? 'Playing in this group' : 'Unavailable for group playback';
      let item = existing.get(member.id);
      if (!item) {
        item = document.createElement('li');
        item.dataset.deviceId = member.id;
        const copy = document.createElement('div');
        const button = document.createElement('button');
        const remove = $('group-member-remove-template').content.firstElementChild.cloneNode(true);
        button.type = 'button';
        button.className = 'text-button';
        button.onclick = () => openDetail(member.id, 'group', leaderId);
        const description = document.createElement('span');
        description.className = 'secondary-copy';
        copy.append(button, description);
        item.append(copy, remove);
      }
      const [copy, remove] = item.children;
      const [button, description] = copy.children;
      if (button.textContent !== name) button.textContent = name;
      button.disabled = !device;
      if (description.textContent !== ' · ' + status) description.textContent = ' · ' + status;
      remove.hidden = !memberRemoval;
      remove.disabled = !memberRemoval?.enabled(member);
      const label = memberRemoval?.pending.has(member.id) ? `Retry removing ${name} from this group` : `Remove ${name} from this group`;
      if (remove.getAttribute('aria-label') !== label) {
        remove.setAttribute('aria-label', label);
        remove.title = label;
      }
      remove.onclick = () => memberRemoval?.select(member.id);
      if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
      existing.delete(member.id);
    }
    for (const item of existing.values()) item.remove();
  }

  async function refreshDirectory() {
    if (directoryRequest && !directoryRequest.signal.aborted) return;
    const controller = new AbortController();
    directoryRequest = controller;
    const update = () => {
      if (controller.signal.aborted) return;
      renderCollections();
      if (page === 'home') onHome?.();
    };
    try {
      await directory.refresh({ signal: controller.signal, onUpdate: update });
      update();
      if (!controller.signal.aborted && $('devices-feedback').textContent === directoryError) text('devices-feedback', '');
    } catch (error) {
      if (!controller.signal.aborted && page === 'devices') text('devices-feedback', directoryError);
    } finally {
      if (directoryRequest === controller) directoryRequest = null;
    }
  }

  function watchDirectory() {
    clearInterval(directoryTimer);
    if (!localOwner() || (page !== 'devices' && page !== 'home') || !foreground()) {
      directoryRequest?.abort();
      return;
    }
    void refreshDirectory();
    directoryTimer = setInterval(refreshDirectory, 12000);
  }

  function setupCandidates(includeDismissed) {
    const now = Date.now();
    return [...nearby]
      .filter(([id, sighting]) => sighting.until > now && (includeDismissed || !dismissed.has(id)))
      .map(([, sighting]) => sighting.candidate)
      .sort((a, b) => (b.rssi ?? -127) - (a.rssi ?? -127));
  }

  function pendingSetups() {
    return directory.rows.filter(row => !row.setupComplete && inventory.get(row.id)?.accessoryId);
  }

  function renderHomeSetup(nearbyCount = setupCandidates(false).length) {
    const targets = pendingSetups();
    const pending = targets.length;
    const firstLamp = directory.rows.length === 0;
    const action = $('home-add-first-lamp');
    action.hidden = !canSetup() || (!pending && !firstLamp);
    $('add-device-button').hidden = !canSetup();
    $('open-updates').hidden = !localOwner();
    $('devices-open-updates').hidden = !localOwner();
    const target = pending === 1 ? targets[0] : null;
    const resetCandidate = target && setupCandidates(false).some(candidate => candidate.expectedId === target.id);
    text('home-add-first-lamp', resetCandidate ? 'Pair lamp again' : pending ? 'Continue setup' :
      nearbyCount ? 'Set up nearby lamp' : 'Add your first lamp');
    text('home-setup-status', !pending && firstLamp && nearbyCount ? (nearbyCount === 1 ? 'New lamp nearby' : 'New lamps nearby') : '');
    return !action.hidden;
  }

  function renderNearby() {
    clearTimeout(announcementTimeout);
    const now = Date.now();
    for (const [id, sighting] of nearby) if (sighting.until <= now) nearby.delete(id);
    const candidates = setupCandidates(false);
    const count = candidates.length;
    const hasHomeSetup = renderHomeSetup(count);
    const known = candidates.length === 1 && candidates[0].expectedId;
    text('nearby-title', known ? `${lampRow(known)?.name || 'Your lamp'} is ready to set up` :
      count > 1 ? 'New lamps nearby' : 'New lamp nearby');
    $('nearby-lamp').hidden = !canAnnounce() || count === 0 || page === 'home' && hasHomeSetup;
    if (canFind()) {
      const found = setupCandidates(true).length;
      $('setup-found-lamp').hidden = found === 0;
      const foundMessage = found === 1 ? 'New lamp nearby.' : 'New lamps nearby.';
      text('find-device-status', found ? foundMessage : 'Looking for new lamps nearby…');
    }
    if (nearby.size && canDiscover()) {
      const expires = Math.min(...[...nearby.values()].map(sighting => sighting.until));
      announcementTimeout = setTimeout(renderNearby, Math.max(0, expires - now));
    }
  }

  function stopScan() {
    scanMode = null;
    clearTimeout(pairingTimeout);
    return discovery.stop().catch(() => {});
  }

  function syncNearby() {
    if (!canDiscover()) {
      if (scanMode === 'announce' || !foreground() && scanMode === 'pair') void stopScan();
      renderNearby();
      return;
    }
    if (scanMode === 'announce') { renderNearby(); return; }
    scanMode = 'announce';
    void discovery.startAnnounce(candidate => {
      if (scanMode !== 'announce' || !canDiscover()) return;
      const id = candidate.deviceId.toLowerCase();
      // An announcement is a hint. Only an encrypted read after pairing can
      // create a row in the saved device list.
      const saved = directory.rows.find(device => device.accessoryId === id);
      if (saved && !inventory.get(saved.id)?.accessoryId) return;
      nearby.set(id, { candidate: saved ? { ...candidate, expectedId: saved.id } : candidate, until: Date.now() + sightingLifetime });
      if (nearby.size > 20) nearby.delete(nearby.keys().next().value);
      renderNearby();
    }).catch(error => {
      if (scanMode !== 'announce') return;
      scanMode = null;
      if (canFind()) text('find-device-status', bluetoothMessage(error));
    });
    renderNearby();
  }

  function show(next) {
    const changed = next !== page;
    if (next !== 'add-device' && setupFirmware) {
      setupFirmware.controller.abort();
      setupFirmware = null;
      clearTimeout(setupFirmwareTimer);
      rememberSetupFirmware(null);
    }
    if (changed && $('device-room-dialog').open) $('device-room-dialog').close();
    if (changed && page === 'devices') for (const card of deviceCards.values()) card.editor.close();
    if (next !== 'device-detail') {
      deviceName.close();
      reconnecting = false;
      catalogRead?.abort();
      effectWheel.cancel();
      clearReturnCheck();
      showLampAccess(null);
    }
    page = next;
    for (const section of Object.keys(pages)) $(section).hidden = next !== section;
    if (next === 'devices' || next === 'home') renderCollections();
    if (next === 'home') onHome?.();
    $(pages[next]).focus({ preventScroll: true });
    window.scrollTo(0, 0);
    syncNearby();
    watchDirectory();
    watchDetailPreview();
    if (changed) onPageChange?.(next);
    if (next === 'home') resumeSetupIfNeeded();
  }

  function showSetup(step) {
    setupStep = step;
    for (const section of ['find-device', 'identify-device', 'pair-device', 'setup-reconnect', 'setup-network', 'setup-identity', 'setup-update']) {
      $(section).hidden = section !== step;
    }
    setBusy(Boolean(work));
    if (page === 'add-device') syncNearby();
  }

  function setBusy(busy) {
    $('add-device-back').disabled = busy && setupStep !== 'identify-device';
    $('find-pairing-lamp').disabled = busy;
    $('setup-reconnect-retry').disabled = busy;
    $('setup-reconnect-repair').disabled = busy;
    $('pair-device-results').inert = busy;
    const checkingWifi = wifiMode === 'change' && Boolean(setup.getPendingWifiChange?.(shownId));
    for (const field of $('setup-network-form').elements) field.disabled = busy || checkingWifi;
    $('setup-skip-wifi').disabled = busy;
    $('setup-check-wifi-change').hidden = !checkingWifi;
    $('setup-check-wifi-change').disabled = busy;
    updateNetworkFields(busy);
    for (const field of $('setup-identity-form').elements) field.disabled = busy;
    for (const field of $('detail-access-form').elements) field.disabled = busy;
    $('detail-devices').disabled = busy;
    const controlBlocked = busy || detailNeedsCheck || reconnecting || previewStale;
    $('detail-power').disabled = controlBlocked;
    effectWheel.setDisabled(controlBlocked || $('detail-controls').hidden);
    $('detail-effect-catalog-retry').disabled = controlBlocked;
    brightness.setDisabled(controlBlocked);
    $('detail-refetch').disabled = busy || reconnecting;
    $('detail-resume-setup').disabled = busy;
    $('detail-repair-pairing').disabled = busy;
    $('detail-connect-wifi').disabled = busy;
    $('detail-change-wifi').disabled = busy;
    $('detail-forget').disabled = busy;
    $('keep-lamp').disabled = busy;
    $('confirm-forget-lamp').disabled = busy;
    $('detail-open-group').disabled = busy;
    $('detail-use-separately').disabled = controlBlocked;
    $('detail-return-to-group').disabled = controlBlocked;
  }

  async function run(operation, errorId = 'pair-device-status') {
    if (work) return;
    stopDetailPreviewRead();
    work = new AbortController();
    setBusy(true);
    const signal = work.signal;
    try { await operation(signal); }
    catch (error) {
      if (signal.aborted) return;
      if (errorId === null) throw error;
      text(errorId, bluetoothMessage(error));
    }
    finally { work = null; setBusy(false); watchDetailPreview(); }
  }

  function startSetup() {
    if (!canSetup()) return;
    if (page !== 'add-device') setupBack = page === 'home' ? 'home' : 'devices';
    wifiMode = 'setup';
    repairingId = null;
    pairingRecovery = null;
    shownId = null;
    pairingRows.clear();
    $('pair-device-results').replaceChildren();
    text('pair-device-status', '');
    $('pair-device-repair-help').hidden = true;
    text('find-device-status', !isNative ? 'Open this preview on your phone to find a lamp.' :
      pairingMode === 'checking' ? 'Checking iPhone accessory access…' : 'Looking for new lamps nearby…');
    showSetup(pairingMode === 'picker' ? 'pair-device' : 'find-device');
    showSetupPage();
  }

  function showSetupPage() {
    text('add-device-back', setupBack === 'home' ? '‹ Home' : setupBack === 'device-detail' ? '‹ Lamp' : '‹ Devices');
    text('add-device-title', { setup: 'Add device', connect: 'Connect to Wi-Fi', change: 'Change Wi-Fi' }[wifiMode]);
    const changing = wifiMode === 'change';
    text('setup-network-title', changing ? 'Choose a new network' : 'Connect to home Wi-Fi');
    $('setup-network-help').hidden = !changing;
    text('setup-join-wifi', changing ? 'Change Wi-Fi' : 'Join Wi-Fi');
    text('setup-skip-wifi', { setup: 'Use Bluetooth for now', connect: 'Keep using Bluetooth', change: 'Back to lamp' }[wifiMode]);
    show('add-device');
  }

  function selectNearby(includeDismissed) {
    remainingCandidates = setupCandidates(includeDismissed);
    if (!remainingCandidates.length) { startSetup(); return; }
    if (page !== 'add-device') setupBack = page === 'home' ? 'home' : 'devices';
    wifiMode = 'setup';
    repairingId = null;
    pairingRecovery = null;
    shownId = null;
    showSetup('identify-device');
    showSetupPage();
    identifyLamp();
  }

  function identifyLamp() {
    const candidate = remainingCandidates.shift();
    if (!candidate) { startSetup(); return; }
    text('identify-status', 'Getting your lamp ready…');
    $('identify-retry').hidden = true;
    $('identify-manual').hidden = true;
    $('identify-next').hidden = remainingCandidates.length === 0;
    const task = run(async signal => {
      await stopScan();
      signal.throwIfAborted();
      let blinking = false;
      let confirmed = false;
      try {
        const result = await setup.pairNearby({ candidate, expectedId: candidate.expectedId, signal,
          onBlink() {
            if (signal.aborted) return;
            blinking = true;
            text('identify-status', 'Click the knob once on the blinking lamp.');
          },
          onPairing() {
            if (signal.aborted) return;
            confirmed = true;
            $('identify-next').hidden = true;
            text('identify-status', 'Pairing with your lamp…');
          },
          onReconnecting() {
            if (!signal.aborted) text('identify-status', 'Reconnecting to finish setup…');
          }
        });
        signal.throwIfAborted();
        await continueSetup(result, signal);
      } catch (error) {
        if (signal.aborted) return;
        if (pairingProblem(error) === 'removed') {
          if (candidate.expectedId) openPairingRepair(candidate.expectedId, 'removed');
          else {
            startSetup();
            showSetup('pair-device');
            reportPairingFailure(error);
          }
          return;
        }
        text('identify-status', setupFailure(error, { blinking, confirmed }));
        $('identify-retry').hidden = false;
        $('identify-manual').hidden = !confirmed && error?.code !== 'SETUP_UNAVAILABLE';
      }
    }, 'identify-status');
    identifyTask = task;
    void task.then(() => { if (identifyTask === task) identifyTask = null; });
  }

  async function stopIdentifying() {
    const task = identifyTask;
    if (!task) return;
    $('identify-next').hidden = true;
    $('identify-retry').hidden = true;
    $('add-device-back').disabled = true;
    work?.abort();
    await task;
  }

  async function startPairingScan() {
    if (work) return;
    if (!isNative) { text('pair-device-status', 'Open this preview on your phone to pair a lamp.'); return; }
    await stopScan();
    pairingRows.clear();
    $('pair-device-results').replaceChildren();
    scanMode = 'pair';
    text('pair-device-status', 'Looking for lamps ready to pair…');
    try {
      await discovery.startPairing(candidate => {
        if (page !== 'add-device' || scanMode !== 'pair' || setupStep !== 'pair-device') return;
        if (pairingRows.has(candidate.deviceId) || pairingRows.size >= 12) return;
        pairingRows.set(candidate.deviceId, candidate);
        $('pair-device-results').append(listButton(candidate.name, 'Ready to pair', createLampPreviewArt('generic'), () => pairLamp(candidate)));
        text('pair-device-status', 'Choose the lamp you put in pairing mode.');
      });
      if (scanMode === 'pair') pairingTimeout = setTimeout(() => {
        void stopScan();
        if (!pairingRows.size) text('pair-device-status', 'No lamp found. Wait for the blue flash and try again.');
      }, pairingSearchTime);
    } catch (error) {
      scanMode = null;
      text('pair-device-status', bluetoothMessage(error));
    }
  }

  async function findPairingLamp() {
    if (!authorization || pairingMode === 'scan') return startPairingScan();
    let useScan = false;
    await run(async signal => {
      const available = await authorization.available();
      signal.throwIfAborted();
      pairingMode = available ? 'picker' : 'scan';
      if (!available) { useScan = true; return; }
      await stopScan();
      text('pair-device-status', 'Choose the lamp you put in pairing mode.');
      try {
        const result = await setup.pairAuthorized({ expectedId: repairingId, signal, onReconnecting: showPairReconnect });
        await continueSetup(result, signal);
      } catch (error) {
        if (!signal.aborted) reportPairingFailure(error);
      }
    });
    if (useScan && page === 'add-device' && setupStep === 'pair-device') return startPairingScan();
  }

  function pairLamp(candidate) {
    if (pairingRows.get(candidate.deviceId) !== candidate) return;
    return run(async signal => {
      text('pair-device-status', 'Pairing with your lamp…');
      await stopScan();
      try {
        const result = await setup.pair({ candidate, expectedId: repairingId, signal, onReconnecting: showPairReconnect });
        await continueSetup(result, signal);
      } catch (error) {
        if (!signal.aborted) reportPairingFailure(error, candidate);
      }
    });
  }

  function showPairReconnect() {
    text('pair-device-status', 'Reconnecting to finish setup…');
  }

  function openPairingRepair(id, problem) {
    if (!isNative || !inventory.get(id)?.accessoryId) return;
    repairingId = id;
    pairingRecovery = problem;
    wifiMode = 'setup';
    shownId = id;
    pairingRows.clear();
    $('pair-device-results').replaceChildren();
    text('pair-device-status', '');
    const help = $('pair-device-repair-help');
    text('pair-device-repair-help', problem === 'removed' ?
      'In iPhone Settings → Bluetooth, forget only this lamp if iOS still lists it. Then return here to pair it again.' :
      'Pair the same lamp again. Any name or room you entered is saved.');
    help.hidden = false;
    showSetup('pair-device');
    showSetupPage();
  }

  function reportPairingFailure(error, candidate) {
    const problem = pairingProblem(error);
    $('pair-device-repair-help').hidden = problem !== 'removed';
    if (problem === 'removed') {
      const name = candidate?.name;
      text('pair-device-status', pairingRecoveryCopy(problem));
      text('pair-device-repair-help', `In iPhone Settings → Bluetooth, forget only ${name || 'this lamp'} if iOS still lists it. Then return here and pair it again.`);

    } else if (problem === 'connection') {
      text('pair-device-status', 'Couldn’t finish the Bluetooth connection. Keep the lamp powered and try again here.');
    } else if (/Bluetooth identity did not match/i.test(error?.message ?? '') && repairingId) {
      text('pair-device-status', 'That was a different lamp. Put the lamp you’re repairing into pairing mode and try again.');
    } else text('pair-device-status', bluetoothMessage(error));
  }

  async function continueSetup(result, signal) {
    if (repairingId && result.device.id !== repairingId) {
      throw Error('Bluetooth identity did not match the lamp you are repairing.');
    }
    repairingId = null;
    pairingRecovery = null;
    shownId = result.device.id;
    if (result.device.setupComplete) {
      if (setupBack !== 'device-detail') detailBack = setupBack;
      text('detail-devices', detailBack === 'home' ? '‹ Home' : '‹ Devices');
      showDetail(result);
      return;
    }
    if (result.wifi?.joining) {
      showSetup('setup-reconnect');
      text('setup-reconnect-status', 'Waiting for your lamp to finish connecting to Wi-Fi…');
      $('setup-reconnect-retry').hidden = true;
      $('setup-reconnect-repair').hidden = true;
      result = await setup.resumeWifiJoin(shownId, { signal });
      if (result.wifi?.joining) throw Error('The lamp is still trying to join Wi-Fi. Wait a moment and try again.');
    }
    if (result.wifi?.connected || result.route === 'wifi' || readSetupDraft(shownId)) { nameLamp(result.device); return; }
    await chooseNetwork(result.device, signal);
    if (result.wifiJoinError) text('setup-network-status', result.wifiJoinError);
  }

  function resumeSetup(id, back) {
    const saved = inventory.get(id);
    if (work || !saved?.accessoryId || saved.setupComplete) return;
    if (back) setupBack = back;
    wifiMode = 'setup';
    repairingId = null;
    pairingRecovery = null;
    shownId = id;
    if (setupCandidates(false).some(candidate => candidate.expectedId === id)) {
      openPairingRepair(id, 'connection');
      return;
    }
    if (readSetupDraft(id)) {
      nameLamp(saved);
      showSetupPage();
      $('setup-name').focus();
      return;
    }
    showSetup('setup-reconnect');
    text('setup-reconnect-status', 'Connecting to your lamp…');
    $('setup-reconnect-retry').hidden = true;
    $('setup-reconnect-repair').hidden = true;
    showSetupPage();
    return run(async signal => {
      try {
        await stopScan();
        const result = await setup.read(id, { signal });
        if (!result.route) throw Error('Bring your phone near the lamp to finish setup.');
        await continueSetup(result, signal);
      } catch (error) {
        if (signal.aborted) return;
        pairingRecovery = pairingProblem(error);
        text('setup-reconnect-status', pairingRecovery ? pairingRecoveryCopy(pairingRecovery) : bluetoothMessage(error));
        $('setup-reconnect-retry').hidden = false;
        $('setup-reconnect-repair').hidden = !pairingRecovery || !isNative;
      }
    }, 'setup-reconnect-status');
  }

  async function chooseNetwork(device, signal) {
    networks = [];
    clearPasswordField($('setup-pass'));
    $('setup-ssid').value = '';
    $('setup-nearby').replaceChildren();
    $('setup-network-fields').hidden = true;
    text('setup-network-status', '');
    showWifiProgress('Scanning for Wi-Fi networks…');
    showSetup('setup-network');
    try {
      const scanned = await setup.scanWifi({ id: device.id, change: wifiMode === 'change', signal });
      signal.throwIfAborted();
      // Keep stronger entries when several access points advertise a name.
      const unique = new Map();
      for (const network of [...scanned].sort((a, b) => b.rssi - a.rssi)) if (!unique.has(network.ssid)) unique.set(network.ssid, network);
      networks = [...unique.values()];
      if (!networks.length) text('setup-network-status', 'No nearby networks found. Scan again or choose Other network.');
    } catch (error) {
      if (signal.aborted) throw error;
      text('setup-network-status', wifiMode === 'change' ? bluetoothMessage(error) :
        'Couldn’t scan for Wi-Fi. Scan again or choose Other network.');
    } finally { showWifiProgress(''); }
    $('setup-nearby').replaceChildren(new Option('Choose a network', ''),
      ...networks.map((network, index) => new Option(network.ssid, String(index))),
      new Option('Other network…', otherNetwork));
    $('setup-scan-again').hidden = networks.length > 0;
    $('setup-network-fields').hidden = false;
    updateNetworkFields(Boolean(work));
  }

  function selectedNetwork() {
    const index = $('setup-nearby').value;
    return index === '' ? null : networks[Number(index)] ?? null;
  }

  function updateNetworkFields(busy = Boolean(work)) {
    const manual = $('setup-nearby').value === otherNetwork;
    const selected = selectedNetwork();
    $('setup-ssid-field').hidden = !manual;
    $('setup-ssid').required = manual;
    $('setup-password-field').hidden = !manual && (!selected || selected.open);
    $('setup-pass').required = Boolean(selected && !selected.open);
    $('setup-pass-hint').hidden = !manual;
    if (manual) $('setup-pass').setAttribute('aria-describedby', 'setup-pass-hint');
    else $('setup-pass').removeAttribute('aria-describedby');
    $('setup-join-wifi').disabled = busy || (wifiMode === 'change' && Boolean(setup.getPendingWifiChange?.(shownId))) || (!selected && !manual);
  }

  function showWifiProgress(message) {
    text('setup-network-progress-copy', message);
    $('setup-network-progress').hidden = !message;
    $('setup-network-fields').setAttribute('aria-busy', String(Boolean(message)));
  }

  function nameLamp(device) {
    const saved = readSetupDraft(device.id);
    $('setup-name').value = saved?.name ?? (/^CoolLamp-[\da-f]{6}$/i.test(device.name) ? 'CoolLamp' : device.name);
    $('setup-room').value = saved?.room ?? device.room;
    saveSetupDraft(device.id);
    text('setup-identity-status', '');
    $('setup-identity-repair').hidden = true;
    showSetup('setup-identity');
    $('setup-name').focus();
  }

  function readSetupDraft(id) {
    try {
      const value = JSON.parse(storage.getItem(scopedKey(setupDraftPrefix + id)));
      if (typeof value?.name === 'string' && value.name.length <= 40 &&
          typeof value.room === 'string' && value.room.length <= 40) return value;
    } catch { /* An unavailable draft does not change the saved pairing. */ }
    return null;
  }

  function saveSetupDraft(id, remove = false) {
    if (!/^[a-f0-9]{12}$/.test(id || '')) return;
    try {
      const key = scopedKey(setupDraftPrefix + id);
      if (remove) storage.removeItem(key);
      else storage.setItem(key, JSON.stringify({ name: $('setup-name').value.slice(0, 40), room: $('setup-room').value.slice(0, 40) }));
    } catch { /* The verified lamp is still available in Devices. */ }
  }

  function rememberSetupFirmware(id) {
    try {
      if (id) storage.setItem(scopedKey(setupFirmwareKey), id);
      else storage.removeItem(scopedKey(setupFirmwareKey));
    } catch { /* The update manager keeps its own device job record. */ }
  }

  function renderSetupFirmware() {
    const current = setupFirmware;
    if (!current) return;
    const state = setupFirmwareState(updateManager, current.id);
    const checkFailed = current.checkFailed && ['checking', 'failed', 'unavailable'].includes(state.phase);
    const updating = current.starting || state.phase === 'updating';
    const checking = current.checking && !updating;
    const available = state.phase === 'available' && !checking && !updating;
    const messages = {
      available: `Firmware ${state.availableVersion} is ready to install.`,
      updated: `Your lamp is updated to ${state.currentVersion}.`,
      'up-to-date': 'Your lamp is up to date.',
      failed: 'The update couldn’t finish. You can try again in Updates.',
      'check-failed': 'Couldn’t check for updates. You can try again in Updates.',
      checking: 'You can check for updates later in Updates.',
      unavailable: 'You can check for updates later in Updates.'
    };
    const updateStatus = state.status === 'Restarting' ? 'Your lamp is restarting…' :
      state.status === 'Check update result' ? 'Waiting for the lamp to confirm the update…' : 'Updating your lamp…';
    const message = messages[checkFailed ? 'check-failed' : state.phase];
    text('setup-update-status', updating ? updateStatus : checking ? 'Checking for updates…' : message);
    const progress = $('setup-update-progress');
    progress.hidden = !updating && !checking;
    if (updating && state.progress !== null) progress.value = state.progress;
    else progress.removeAttribute('value');
    $('setup-update-install').hidden = !available;
    text('setup-update-finish', updating || checking || available ? 'Finish for now' : 'Finish setup');
  }

  function watchSetupFirmware() {
    clearTimeout(setupFirmwareTimer);
    const current = setupFirmware;
    if (!current || current.checking || current.starting || current.polling || !foreground() ||
        !updateManager.rows.some(row => row.id === current.id && (row.updatePending || row.updating))) return;
    setupFirmwareTimer = setTimeout(async () => {
      current.polling = true;
      await updateManager.refresh({ deviceId: current.id }).catch(() => {});
      current.polling = false;
      if (setupFirmware === current) watchSetupFirmware();
    }, 4500);
  }

  async function openSetupFirmware(id, restoring = false) {
    const current = { id, controller: new AbortController(), checking: true, starting: false, polling: false };
    setupFirmware = current;
    rememberSetupFirmware(id);
    wifiMode = 'setup';
    showSetup('setup-update');
    showSetupPage();
    $('setup-update-title').focus({ preventScroll: true });
    renderSetupFirmware();
    const { signal } = current.controller;
    try {
      if (restoring) {
        await updateManager.refresh({ deviceId: id });
        const phase = setupFirmwareState(updateManager, id).phase;
        if (phase === 'updating' || phase === 'updated') return;
      } else {
        await directory.refresh({ deviceId: id, signal });
      }
      const device = directory.entry(id);
      if (!signal.aborted && device?.status === 'online' && device.wifiAddress) {
        // The Wi-Fi check can reclaim idle Bluetooth resources without clearing the bond.
        await setup.disconnect().catch(() => {});
      }
      const result = await checkSetupFirmware(updateManager, id, { signal });
      current.checkFailed = result.phase === 'check-failed';
    } catch {
      current.checkFailed = !signal.aborted;
    }
    finally {
      if (setupFirmware === current) {
        current.checking = false;
        renderSetupFirmware();
        watchSetupFirmware();
      }
    }
  }

  function renderDetailArtwork(current) {
    const { device, state, route } = detail;
    const art = $('detail-device-art');
    const style = device.style || 'generic';
    if (art.dataset.style !== style || !art.firstElementChild) {
      art.dataset.style = style;
      art.replaceChildren(createLampPreviewArt(style));
    }
    if (!state || !route) {
      setLampPreviewArt(art.firstElementChild, {});
      return;
    }
    const observed = lampRow(device.id)?.preview?.state;
    const sameEffect = observed?.mode === state.mode;
    setLampPreviewArt(art.firstElementChild, {
      state: {
        ...state,
        geometry: state.geometry ?? observed?.geometry,
        vuColors: state.vuColors ?? (sameEffect ? observed?.vuColors : undefined),
        fountainColors: state.fountainColors ?? (sameEffect ? observed?.fountainColors : undefined)
      },
      effect: current,
      scene: state.scenePreview
    });
  }

  function canWatchDetailPreview() {
    return isNative && foreground() && page === 'device-detail' && detail?.device.id === shownId &&
      detail.device.setupComplete && ['wifi', 'bluetooth'].includes(detail.route) &&
      !work && !returning && !detailNeedsCheck && !accessOrigin;
  }

  function stopDetailPreviewRead() {
    clearTimeout(previewReadTimer);
    previewRead?.abort();
  }

  function fallingBackToBluetooth() {
    if (wifiAvailable() !== false || !localOwner() || !detail?.device.setupComplete) return false;
    const saved = inventory.get(detail.device.id);
    return Boolean(saved?.accessoryId && (detail.route === 'wifi' || !detail.route && saved.wifiAddress));
  }

  function wifiPathChanged() {
    if (page !== 'device-detail' || returning || detailNeedsCheck || accessOrigin ||
        reconnecting || !fallingBackToBluetooth()) return;
    // The path signal cancels any outstanding Wi-Fi request. The same status
    // read may already be verifying Bluetooth and still owns this lamp card.
    clearTimeout(previewReadTimer);
    reconnecting = true;
    renderDetail({ passive: true });
    if (!previewRead) watchDetailPreview();
  }

  function watchDetailPreview({ immediate = false } = {}) {
    clearTimeout(previewReadTimer);
    if (!canWatchDetailPreview()) { previewRead?.abort(); return; }
    if (!previewRead) previewReadTimer = setTimeout(refreshDetailPreview, immediate || reconnecting ? 0 : previewStale ? 12000 : 3500);
  }

  async function readWithHandoffRetry(read, signal, retryRecoveredWifi = false) {
    let failure;
    for (const delay of handoffRetryDelays) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      signal.throwIfAborted();
      try {
        return await read();
      } catch (error) {
        signal.throwIfAborted();
        const retryWifi = retryRecoveredWifi && retryRecoveredWifiRead(error);
        if ((!reconnecting && !retryWifi) || error?.code === 'BLUETOOTH_OFF' || pairingProblem(error) === 'removed' ||
            [401, 403].includes(error?.status) ||
            /permission|denied|not authori[sz]ed|authori[sz]ed again|did not match/i.test(error?.message ?? '')) throw error;
        failure = error;
      }
    }
    throw failure;
  }

  async function refreshDetailPreview() {
    if (!canWatchDetailPreview() || previewRead) return;
    const id = shownId;
    const request = new AbortController();
    previewRead = request;
    const current = () => !request.signal.aborted && id === shownId && canWatchDetailPreview();
    try {
      const latest = await readWithHandoffRetry(() => control.read(id, { signal: request.signal }), request.signal);
      if (!current()) return;
      if (latest.device.id !== id || !latest.state || !['wifi', 'bluetooth'].includes(latest.route)) {
        throw Error('The lamp did not confirm its current state.');
      }
      const recovering = previewStale || reconnecting;
      const routeChanged = detail.route !== latest.route;
      const catalogChanged = detailCatalogChanged(latest);
      if (catalogChanged) catalog = [];
      detail = latest;
      detailPairingProblem = null;
      previewReadFailures = 0;
      reconnecting = false;
      previewStale = false;
      if (recovering) text('detail-feedback', '');
      renderDetail({ passive: true });
      if (!catalog.length && (recovering || routeChanged || catalogChanged)) {
        await loadDetailEffects(latest, request.signal);
      }
    } catch {
      if (current() && (++previewReadFailures >= 2 && !previewStale || reconnecting)) {
        reconnecting = false;
        previewStale = true;
        renderDetail({ passive: true });
      }
    } finally {
      previewRead = null;
      watchDetailPreview();
    }
  }

  function waitingForSharedAccess(device) {
    return household?.live && !household.cachedView && household.view?.viewer.role === 'member' &&
      device.accessSource === 'household' && !household.device(device.id)?.grantPhone;
  }

  function renderDetail({ passive = false } = {}) {
    if (!detail) return;
    const { device, state, route } = detail;
    const waitingForAccess = waitingForSharedAccess(device);
    const automaticAccess = waitingForAccess && Boolean(household?.view?.viewer.lampAccess);
    const controlsBlocked = Boolean(work) || detailNeedsCheck || reconnecting || previewStale;
    const playback = state?.group;
    const leader = playback?.leader ?? undefined;
    const label = groupLabel(leader) || 'the group';
    const checkReturn = returning?.id === device.id;
    const view = lampPlaybackView({ state, route, setupComplete: device.setupComplete, groupId: leader, checkingReturn: checkReturn });
    const current = catalog.find(effect => effect.id === state?.mode);
    const observed = lampRow(device.id)?.preview;
    const observedName = observed?.state?.mode === state?.mode ? observed?.effect : undefined;
    deviceName.update(deviceNameTarget(device));
    const roomDevice = directory.entry(device.id);
    const editableRoom = canEditRoom(roomDevice);
    const room = roomDevice?.room ?? device.room;
    text('detail-room', room);
    $('detail-room').hidden = editableRoom || !room;
    detailRoomAction.hidden = !editableRoom;
    if (editableRoom) updateRoomAction(detailRoomAction, roomDevice);
    renderDetailArtwork(current);
    const appearance = waitingForAccess ? 'Waiting for access' : !state ? 'Lamp unavailable' : !state.power ? 'Light off' :
      state.scenePreview?.name ?? current?.name ?? observedName ?? 'Light on';
    const lastConfirmed = Boolean(state && (reconnecting || previewStale || detailNeedsCheck));
    text('detail-effect', lastConfirmed ? `Last confirmed · ${appearance}` : appearance);
    const sharingStatus = automaticAccess
      ? 'Access is being set up automatically. This can take a short while.'
      : 'Finish sharing this lamp in People & access.';
    text('detail-status', waitingForAccess ? sharingStatus : checkReturn ? 'Checking group playback.' : reconnecting ?
      'Reconnecting…' : previewStale ?
      'Connection lost. Trying to reconnect…' : lastConfirmed ? 'Check the lamp’s connection or current state to continue.' :
      route === 'household' ? 'Ready to control in this Home.' :
      route && view.following && playback.role === 1 && !supportsSeparatePlayback(playback) ?
        'Playing in the group. This lamp needs a firmware update to play separately.' :
      view.following ? `Playing with ${label}.` :
      view.waiting ? `Waiting for ${label}. Choose Use separately to control this lamp.` :
      view.separate ? `Playing separately. Its place in ${label} is saved.` :
      route === 'wifi' ? 'Connected over Wi-Fi' : route === 'bluetooth' ? 'Connected over Bluetooth' : 'Bring your phone near the lamp or check your home Wi-Fi.');
    $('detail-resume-setup').hidden = device.setupComplete;
    const saved = inventory.get(device.id);
    $('detail-repair-pairing').hidden = !isNative || !detailPairingProblem || !saved?.accessoryId || device.accessSource === 'household';
    const pairedForWifi = isNative && saved?.setupComplete && saved.accessoryId && device.accessSource !== 'household';
    const hasWifi = Boolean(saved?.wifiAddress || device.wifiAddress || saved?.wifiConfigured || detail.wifi?.connected ||
      setup.getPendingWifiChange?.(device.id));
    $('detail-connect-wifi').hidden = !pairedForWifi || hasWifi;
    $('detail-change-wifi').hidden = !pairedForWifi || !hasWifi || !setup.canChangeWifi?.(device.id);
    text('detail-refetch', checkReturn ? 'Check group status' : route && !detailNeedsCheck && !previewStale ? 'Check status' : 'Check connection');
    $('detail-people-access').hidden = !waitingForAccess;
    text('detail-people-access', automaticAccess ? 'Check access status' : 'Open People & access');
    $('detail-refetch').hidden = waitingForAccess || Boolean(accessOrigin) || !device.setupComplete ||
      Boolean(route) && !view.controls && !detailNeedsCheck && !previewStale && !checkReturn;
    $('detail-refetch').disabled = Boolean(work) || reconnecting;
    $('detail-controls').hidden = !view.controls;
    $('detail-open-group').hidden = !lampRow(leader) || !view.openGroup;
    $('detail-use-separately').hidden = !view.useSeparately || device.accessSource === 'household';
    $('detail-return-to-group').hidden = !view.returnToGroup || device.accessSource === 'household';
    $('detail-power').disabled = controlsBlocked;
    $('detail-use-separately').disabled = controlsBlocked;
    $('detail-return-to-group').disabled = controlsBlocked;
    if ($('forget-confirmation').hidden) $('detail-forget').hidden = device.provisional === true || device.accessSource === 'household';
    text('detail-power', state?.power ? 'Turn lamp off' : 'Turn lamp on');
    if (!passive || document.activeElement !== $('detail-brightness') && !$('detail-brightness').matches(':active')) {
      brightness.render(state?.brightness, controlsBlocked);
    } else brightness.setDisabled(controlsBlocked);
    $('detail-effect-wheel-picker').hidden = !catalog.length;
    $('detail-effect-catalog-status').hidden = Boolean(catalog.length);
    const loadingEffects = Boolean(catalogRead) || reconnecting;
    text('detail-effect-catalog-status', catalog.length ? '' : loadingEffects ? 'Loading effects…' : 'Couldn’t load effects from this lamp.');
    $('detail-effect-catalog-retry').hidden = Boolean(catalog.length) || loadingEffects || detailNeedsCheck || previewStale;
    $('detail-effect-catalog-retry').disabled = controlsBlocked;
    // A lamp can report a currently running effect before its refreshed
    // catalog offers it for selection. Keep that position explicit.
    const choices = state && catalog.length && !current ?
      [{ id: state.mode, name: observedName ?? 'Current effect' }, ...catalog] : catalog;
    effectWheel.render(choices, state?.mode, controlsBlocked || !view.controls);
  }

  function changeDetailEffect(mode) {
    const id = shownId;
    if (page !== 'device-detail' || work || detailNeedsCheck || reconnecting || previewStale || detail?.device.id !== id ||
        !detail.state?.group?.canControl || detail.state.mode === mode || !catalog.some(effect => effect.id === mode)) return;
    return run(signal => useControl('Changing effect…', active => control.selectEffect(id, mode, { signal: active }), signal), 'detail-feedback');
  }

  function detailCatalogChanged(result) {
    return detail?.device.id !== result.device.id || detail?.state?.bootSession !== result.state?.bootSession;
  }

  function showDetail(result) {
    showLampAccess(null);
    if (detailCatalogChanged(result)) catalog = [];
    detail = result;
    detailPairingProblem = null;
    previewReadFailures = 0;
    previewStale = false;
    detailNeedsCheck = false;
    reconnecting = result.route === 'wifi' && fallingBackToBluetooth();
    renderCollections();
    renderDetail();
    if (page !== 'device-detail') show('device-detail');
  }

  async function readDetail(signal) {
    const row = lampRow(shownId);
    if (household?.hasDevice(shownId) || row?.recoveryPending) return control.read(shownId, { signal });
    return readPersonalLamp(shownId, row, signal);
  }

  async function readPersonalLamp(id, row, signal) {
    const saved = inventory.get(id);
    const address = row?.wifiAddress || row?.reconnectAddress;
    const savedBluetoothHint = !saved?.accessoryId && row?.legacyAccessoryId;
    const rememberBluetooth = () => setup.rememberBluetooth({
      id: row.id, accessoryId: savedBluetoothHint, name: row.name, room: row.room, style: row.style,
      firmwareVersion: row.firmwareVersion, accessoryManaged: row.legacyAccessoryManaged
    }, { signal });
    if (savedBluetoothHint && !saved && !address) return rememberBluetooth();
    try {
      if (saved?.accessoryId && wifiAvailable() === false) return await setup.read(saved.id, { signal });
      if (address && (!saved || saved.setupComplete && row.wifiAddress && row.wifiAddress !== saved.wifiAddress)) {
        return await setup.rememberLan({ id: row.id, name: row.name, room: row.room, address },
          { signal, provisional: !row.wifiAddress });
      }
      if (saved) return await setup.read(saved.id, { signal });
    } catch (error) {
      signal.throwIfAborted();
      if (!savedBluetoothHint) throw error;
      try { return await rememberBluetooth(); }
      catch (bluetoothError) {
        signal.throwIfAborted();
        throw error.needsPassword ? error : bluetoothError;
      }
    }
    throw Error('Couldn’t reach this lamp on your home Wi-Fi.');
  }

  async function refreshDetail(signal) {
    reconnecting = fallingBackToBluetooth() && !returning && !accessOrigin;
    if (reconnecting) renderDetail();
    text('detail-feedback', reconnecting ? '' : 'Checking lamp…');
    let result;
    const backedUpWifi = lampRow(shownId)?.recoveredFromBackup && !inventory.get(shownId)?.accessoryId && wifiAvailable() !== false;
    try { result = await readWithHandoffRetry(() => readDetail(signal), signal, backedUpWifi); }
    catch (error) {
      reconnecting = false;
      if (detail?.state && !detailNeedsCheck) previewStale = true;
      else detailNeedsCheck = true;
      detailPairingProblem = pairingProblem(error);
      showLampAccess(error);
      renderDetail();
      if (!$('detail-repair-pairing').hidden) {
        text('detail-feedback', pairingRecoveryCopy(detailPairingProblem));
        return;
      }
      throw error;
    }
    text('detail-feedback', '');
    await showDetailWithEffects(result, signal);
  }

  async function showDetailWithEffects(result, signal) {
    showDetail(result);
    if (!reconnecting) await loadDetailEffects(result, signal);
  }

  async function loadDetailEffects(result, signal) {
    if (!result.route || !result.device.setupComplete || !result.state?.group?.canControl) return;
    catalogRead?.abort();
    const request = new AbortController();
    catalogRead = request;
    const active = AbortSignal.any([request.signal, signal]);
    const current = () => page === 'device-detail' && shownId === result.device.id && !detailCatalogChanged(result);
    if (current()) renderDetail();
    try {
      const entries = await control.effects(result.device.id, {
        signal: active, prepareControl: result.route === 'wifi' && result.state.group.role === 0
      });
      active.throwIfAborted();
      if (current()) catalog = entries;
    } catch {
      signal.throwIfAborted();
    } finally {
      if (catalogRead === request) {
        catalogRead = null;
        if (current()) renderDetail();
      }
    }
  }

  function closeForget() {
    $('forget-confirmation').hidden = true;
    $('detail-forget').hidden = false;
    text('forget-status', '');
  }

  function focusDetailEffects(id) {
    if (page !== 'device-detail' || shownId !== id || $('detail-controls').hidden ||
        document.activeElement !== $('device-detail-title')) return;
    const target = $('detail-effect-wheel-picker').hidden ? $('detail-effects-title') : $('detail-effect-wheel');
    target.focus({ preventScroll: true });
    $('detail-effects').scrollIntoView({ block: 'start' });
  }

  function openDetail(id, back = 'devices', fromGroup = null, { focusEffects = false } = {}) {
    const row = lampRow(id);
    if (!row || work) return;
    if (!row.setupComplete && inventory.get(id)?.accessoryId) return resumeSetup(id, back === 'group' ? 'devices' : back);
    const leader = groupLeader(row);
    if (back === 'home' && row.status === 'online' && !row.group?.paused && (row.group?.role === 1 || row.group?.active) && lampRow(leader)) {
      return group.open(back, leader, { focusEffects });
    }
    const device = { ...row, provisional: !inventory.get(id) };
    effectWheel.cancel();
    clearReturnCheck();
    showReturnDelivery(null);
    shownId = device.id;
    detailBack = back;
    detailBackGroup = back === 'group' ? fromGroup : null;
    text('detail-devices', back === 'home' ? '‹ Home' : back === 'group' ? '‹ Group' : '‹ Devices');
    text('devices-feedback', '');
    text('detail-feedback', '');
    closeForget();
    catalog = [];
    showDetail({ device, state: null, route: null });
    if (waitingForSharedAccess(device)) return;
    text('detail-effect', 'Checking lamp…');
    text('detail-status', '');
    const ready = run(refreshDetail, 'detail-feedback');
    return focusEffects ? ready.then(() => focusDetailEffects(id)) : ready;
  }

  function openDetailGroup(leader) {
    if (!lampRow(leader)) return;
    if (detailBack === 'group' && detailBackGroup === leader) return show('group');
    return group.open(detailBack === 'group' ? 'devices' : detailBack, leader);
  }

  async function useControl(message, action, signal) {
    text('detail-feedback', message);
    try {
      showDetail(await action(signal));
      text('detail-feedback', '');
    }
    catch (error) {
      const busy = error.confirmed === true && error.preexecution === true && error.uncertain !== true;
      detailNeedsCheck = !busy;
      if (detailNeedsCheck) reconnecting = false;
      showLampAccess(error);
      renderDetail();
      text('detail-feedback', busy ? 'This lamp is busy. Try again in a moment.' :
        error.uncertain ? 'Check the lamp’s current state before trying again.' : bluetoothMessage(error));
    }
  }

  function showLampAccess(error) {
    accessOrigin = isNative && error?.needsPassword ? error.wifiAddress : null;
    clearPasswordField($('detail-access-password'));
    $('detail-access-form').hidden = !accessOrigin;
  }

  function clearReturnCheck() {
    clearTimeout(returnCheckTimer);
    returning = null;
  }

  function showReturnDelivery(delivery) {
    const support = $('return-support');
    support.hidden = !delivery;
    support.open = false;
    if (!delivery) {
      text('return-support-result', '');
      return;
    }
    const kind = { ack: 'Acknowledged', http: 'HTTP response', deadline: 'Deadline reached', transport: 'Connection error' }[delivery.kind];
    const parts = [kind];
    if (Number.isInteger(delivery.status)) parts.push(`HTTP ${delivery.status}`);
    if (Number.isFinite(delivery.elapsedMs)) parts.push(`${(delivery.elapsedMs / 1000).toFixed(2)} s`);
    parts.push(delivery.fastPreflight ? 'Compact status check' : 'Full status check');
    text('return-support-result', parts.filter(Boolean).join(' · '));
  }

  function scheduleReturnCheck(attempt) {
    clearTimeout(returnCheckTimer);
    if (attempt.reads >= 2 || document.visibilityState === 'hidden') return;
    returnCheckTimer = setTimeout(() => {
      if (returning !== attempt || page !== 'device-detail' || work) return;
      void run(checkReturnToGroup, 'detail-feedback');
    }, attempt.reads === 0 ? 1400 : 2800);
  }

  function renderReturnStatus(attempt, outcome) {
    if (returning !== attempt) return;
    attempt.outcome = outcome;
    renderDetail();
    const messages = {
      accepted: attempt.reads < 2 ? 'Return requested. Checking whether the lamp has joined…' : 'Return requested. Check group status to confirm playback.',
      rejoining: attempt.reads < 2 ? `The lamp is reconnecting to ${attempt.label}…` : `The lamp is still waiting for ${attempt.label}.`,
      uncertain: 'Couldn’t confirm the return. Check the lamp’s group status.'
    };
    text('detail-feedback', messages[outcome]);
    scheduleReturnCheck(attempt);
  }

  function applyReturnStatus(result, attempt, verified = false) {
    const playback = result.state?.group;
    const sameGroup = supportsSeparatePlayback(playback) && playback.role === attempt.role && playback.leader === attempt.leader &&
      (attempt.incarnation == null || playback.incarnation === attempt.incarnation);
    const outcome = verified ? (sameGroup && playback.paused === false && typeof playback.active === 'boolean' ? (playback.active ? 'following' : 'rejoining') :
      sameGroup && playback.paused === true ? 'unchanged' : 'different') : result.groupChange?.outcome;
    const delivery = result.groupChange?.delivery ?? attempt.delivery;
    if (delivery && !attempt.delivery) {
      attempt.delivery = delivery;
      showReturnDelivery(delivery);
    }

    if (outcome === 'following' && sameGroup && playback.active && !playback.paused) {
      clearReturnCheck();
      showReturnDelivery(null);
      showDetail(result);
      text('detail-feedback', '');
      void openDetailGroup(attempt.leader);
    } else if (outcome === 'unchanged' && sameGroup) {
      clearReturnCheck();
      showDetail(result);
      const explanation = delivery?.status === 503 ? 'The lamp was busy and is still playing separately.' :
        delivery?.kind === 'deadline' ? 'The request timed out. The lamp is still playing separately.' :
        delivery?.kind === 'transport' ? 'The connection dropped. The lamp is still playing separately.' :
        'The lamp is still playing separately.';
      text('detail-feedback', `${explanation} You can try Return to group again.`);
    } else if (sameGroup && (outcome === 'rejoining' || outcome === 'accepted')) {
      if (outcome === 'rejoining') showDetail(result);
      renderReturnStatus(attempt, outcome);
    } else {
      renderReturnStatus(attempt, 'uncertain');
    }
  }

  async function checkReturnToGroup(signal) {
    const attempt = returning;
    if (!attempt || attempt.id !== shownId) return;
    clearTimeout(returnCheckTimer);
    attempt.reads++;
    try {
      const result = await setup.checkFollowing(attempt.id, { expectedLeader: attempt.leader, expectedIncarnation: attempt.incarnation, signal });
      applyReturnStatus(result, attempt, true);
    } catch {
      if (!signal.aborted) renderReturnStatus(attempt, attempt.outcome ?? 'uncertain');
    }
  }

  function editRoom(id) {
    const lamp = directory.entry(id);
    const dialog = $('device-room-dialog');
    if (!canEditRoom(lamp) || dialog.open || (page !== 'devices' && page !== 'device-detail')) return;
    roomTarget = { id, scope: localScope(), page, hadRoom: Boolean(lamp.room) };
    text('device-room-title', `Room for ${lamp.name}`);
    text('device-room-error', '');
    $('device-room-input').value = lamp.room ?? '';
    $('device-room-hint').hidden = !lamp.room;
    $('device-room-save').disabled = !lamp.room;
    dialog.showModal();
    $('device-room-input').focus();
  }

  $('device-room-cancel').onclick = () => $('device-room-dialog').close();
  $('device-room-input').oninput = () => {
    text('device-room-error', '');
    $('device-room-save').disabled = !roomTarget?.hadRoom && !$('device-room-input').value.trim();
  };
  $('device-room-dialog').onclose = () => {
    if ($('device-room-dialog').open) return;
    const target = roomTarget;
    roomTarget = null;
    if (target?.page !== page || target.scope !== localScope()) return;
    if (page === 'device-detail' && shownId === target.id && !detailRoomAction.hidden) {
      detailRoomAction.focus({ preventScroll: true });
    } else if (page === 'devices') {
      const fields = deviceCards.get(target.id)?.fields;
      if (fields) (fields.room.hidden ? fields.open : fields.room).focus({ preventScroll: true });
    }
  };
  $('device-room-form').onsubmit = event => {
    event.preventDefault();
    const lamp = roomTarget && directory.entry(roomTarget.id);
    if (!canEditRoom(lamp) || roomTarget.scope !== localScope() || roomTarget.page !== page ||
        (page === 'device-detail' && shownId !== lamp.id)) {
      text('device-room-error', 'The selected lamp changed. Reopen its room editor.');
      return;
    }
    const room = $('device-room-input').value.trim();
    if (!roomTarget.hadRoom && !room) return;
    try {
      directory.setRoom(lamp.id, room);
      renderCollections();
      if (page === 'device-detail') renderDetail();
      $('device-room-dialog').close();
      text(page === 'devices' ? 'devices-feedback' : 'detail-feedback',
        room ? `Room saved for ${lamp.name}.` : `Room removed for ${lamp.name}.`);
    } catch (error) {
      text('device-room-error', error.message || 'Couldn’t save the room.');
    }
  };

  $('devices-home').onclick = () => show('home');
  $('open-devices').onclick = () => show('devices');
  $('home-add-first-lamp').onclick = () => {
    const pending = pendingSetups();
    if (pending.length === 1) return resumeSetup(pending[0].id, 'home');
    if (pending.length > 1) return show('devices');
    if (setupCandidates(false).length) return selectNearby(false);
    return startSetup();
  };
  $('add-device-button').onclick = startSetup;
  $('nearby-setup').onclick = () => selectNearby(false);
  $('nearby-dismiss').onclick = () => { for (const id of nearby.keys()) dismissed.add(id); renderNearby(); };
  $('setup-found-lamp').onclick = () => selectNearby(true);
  $('pair-manually').onclick = () => showSetup('pair-device');
  $('identify-manual').onclick = () => { startSetup(); showSetup('pair-device'); };
  $('identify-next').onclick = async () => { await stopIdentifying(); identifyLamp(); };
  $('identify-retry').onclick = startSetup;
  $('find-pairing-lamp').onclick = findPairingLamp;
  $('setup-reconnect-retry').onclick = () => resumeSetup(shownId);
  $('setup-reconnect-repair').onclick = () => openPairingRepair(shownId, pairingRecovery);
  $('setup-identity-repair').onclick = () => openPairingRepair(shownId, pairingRecovery);
  async function backFromSetup() {
    if (setupStep === 'identify-device') await stopIdentifying();
    clearPasswordField($('setup-pass'));
    await stopScan();
    await setup.disconnect().catch(() => {});
    if (setupBack === 'device-detail') {
      return openDetail(setupFirmware?.id ?? shownId, detailBack, detailBackGroup);
    }
    show(setupBack);
  }

  $('add-device-back').onclick = backFromSetup;
  $('setup-nearby').onchange = () => {
    clearPasswordField($('setup-pass'));
    text('setup-network-status', '');
    updateNetworkFields();
  };
  $('setup-scan-again').onclick = () => run(signal => chooseNetwork(inventory.get(shownId), signal), 'setup-network-status');
  $('setup-skip-wifi').onclick = () => {
    clearPasswordField($('setup-pass'));
    if (wifiMode !== 'setup') return backFromSetup();
    nameLamp(inventory.get(shownId));
  };
  async function showWifiChangeResult(result, signal) {
    if (result.outcome === 'changed') {
      const network = result.wifi.name;
      text('detail-feedback', result.route === 'wifi' ? `Your lamp joined ${network}.` :
        `Your lamp joined ${network}. Connect your phone to that network to control the lamp over Wi-Fi.`);
      await showDetailWithEffects(result, signal);
      return;
    }
    if (result.outcome === 'restored') {
      if ($('setup-network-fields').hidden) await chooseNetwork(result.device, signal);
      const original = result.previousNetwork || result.wifi?.name || 'its previous network';
      const recovery = result.wifi?.connected ? `Your lamp is back on ${original}.` : `Your lamp kept its settings for ${original}.`;
      text('setup-network-status', `Couldn’t join the new network. ${recovery} Check the password and try again.`);
      return;
    }
    text('setup-network-status', result.outcome === 'pending' ?
      'The lamp is still checking the connection. Give it a moment, then check again.' :
      'Couldn’t confirm which network the lamp joined. Keep the lamp powered on, move closer, and check again.');
  }

  async function checkWifiChange(signal) {
    text('setup-network-status', '');
    showWifiProgress('Checking which network the lamp joined…');
    try { await showWifiChangeResult(await setup.checkWifiChange({ id: shownId, signal }), signal); }
    finally { showWifiProgress(''); }
  }

  $('setup-check-wifi-change').onclick = () => run(checkWifiChange, 'setup-network-status');
  $('setup-network-form').onsubmit = event => {
    event.preventDefault();
    const network = selectedNetwork();
    const ssid = network?.ssid ?? $('setup-ssid').value;
    if (!ssid || work || wifiMode === 'change' && setup.getPendingWifiChange?.(shownId)) return;
    const password = network?.open ? '' : $('setup-pass').value;
    const open = network?.open ?? !password;
    clearPasswordField($('setup-pass'));
    document.activeElement?.blur();
    return run(async signal => {
      text('setup-network-status', '');
      showWifiProgress('Connecting to ' + ssid + '…');
      try {
        if (wifiMode === 'change') {
          const result = await setup.changeWifi({ id: shownId, ssid, password, open, signal });
          return await showWifiChangeResult(result, signal);
        }
        const result = await setup.configureWifi({ id: shownId, ssid, password, open, signal });
        if (!result.wifi?.connected) throw Error('The lamp hasn’t confirmed that it joined Wi-Fi.');
        if (wifiMode === 'connect') return finishSetup(result, signal);
        nameLamp(result.device);
      } finally { showWifiProgress(''); }
    }, 'setup-network-status');
  };
  for (const field of ['setup-name', 'setup-room']) $(field).oninput = () => {
    if (page === 'add-device' && setupStep === 'setup-identity') saveSetupDraft(shownId);
  };

  async function finishSetup(result, signal) {
    const { device } = result;
    saveSetupDraft(device.id, true);
    if (isNative && updateManager && device.wifiAddress) {
      void openSetupFirmware(device.id);
      return;
    }
    if (setupBack !== 'device-detail') detailBack = setupBack;
    text('detail-devices', detailBack === 'home' ? '‹ Home' : '‹ Devices');
    text('devices-feedback', '');
    closeForget();
    catalog = [];
    showDetail(result);
    try { await refreshDetail(signal); }
    catch (error) { text('detail-feedback', bluetoothMessage(error)); }
  }

  $('setup-identity-form').onsubmit = event => {
    event.preventDefault();
    return run(async signal => {
      text('setup-identity-status', 'Saving your lamp…');
      let result;
      try { result = await setup.finish({ id: shownId, name: $('setup-name').value, room: $('setup-room').value, signal }); }
      catch (error) {
        if (signal.aborted) return;
        pairingRecovery = pairingProblem(error);
        if (!pairingRecovery || !isNative) throw error;
        text('setup-identity-status', pairingRecoveryCopy(pairingRecovery));
        $('setup-identity-repair').hidden = false;
        return;
      }
      await finishSetup(result, signal);
    }, 'setup-identity-status');
  };
  $('setup-update-install').onclick = async () => {
    const current = setupFirmware;
    if (!current || current.checking || current.starting) return;
    const state = setupFirmwareState(updateManager, current.id);
    if (state.phase !== 'available') return;
    current.checkFailed = false;
    current.starting = true;
    renderSetupFirmware();
    try { await installSetupFirmware(updateManager, current.id, state.availableVersion); }
    finally {
      if (setupFirmware === current) {
        current.starting = false;
        renderSetupFirmware();
        watchSetupFirmware();
      }
    }
  };
  $('setup-update-finish').onclick = () => {
    if (setupFirmware) return openDetail(setupFirmware.id, setupBack === 'device-detail' ? detailBack : setupBack);
  };
  $('detail-devices').onclick = () => { void setup.disconnect().catch(() => {}); closeForget(); show(detailBack); };
  $('detail-refetch').onclick = () => run(returning ? checkReturnToGroup : refreshDetail, 'detail-feedback');
  $('detail-people-access').onclick = () => $('open-people-access').click();
  $('detail-effect-catalog-retry').onclick = () => run(refreshDetail, 'detail-feedback');
  $('detail-access-form').onsubmit = event => {
    event.preventDefault();
    const address = accessOrigin;
    const device = detail?.device;
    const password = $('detail-access-password').value;
    clearPasswordField($('detail-access-password'));
    if (!address || !device || !password || work) return;
    return run(async signal => {
      text('detail-feedback', 'Connecting to lamp…');
      const result = await setup.rememberLan({ id: device.id, name: device.name, room: device.room, address }, { signal, password });
      text('detail-feedback', '');
      await showDetailWithEffects(result, signal);
    }, 'detail-feedback');
  };
  $('detail-resume-setup').onclick = () => resumeSetup(shownId, detailBack);
  $('detail-repair-pairing').onclick = () => {
    setupBack = 'device-detail';
    openPairingRepair(shownId, detailPairingProblem);
  };
  $('detail-connect-wifi').onclick = () => {
    const saved = inventory.get(shownId);
    if (work || !saved?.setupComplete || !saved.accessoryId || $('detail-connect-wifi').hidden) return;
    wifiMode = 'connect';
    setupBack = 'device-detail';
    return run(async signal => {
      const scan = chooseNetwork(saved, signal);
      showSetupPage();
      await scan;
    }, 'setup-network-status');
  };
  $('detail-change-wifi').onclick = () => {
    const saved = inventory.get(shownId);
    if (work || $('detail-change-wifi').hidden || !setup.canChangeWifi?.(shownId)) return;
    wifiMode = 'change';
    setupBack = 'device-detail';
    return run(async signal => {
      if (setup.getPendingWifiChange(saved.id)) {
        clearPasswordField($('setup-pass'));
        $('setup-network-fields').hidden = true;
        showSetup('setup-network');
        showSetupPage();
        await checkWifiChange(signal);
        return;
      }
      const scan = chooseNetwork(saved, signal);
      showSetupPage();
      await scan;
    }, 'setup-network-status');
  };
  $('detail-power').onclick = () => run(signal => useControl('Changing power…',
    active => control.setPower(shownId, !detail.state.power, { signal: active }), signal), 'detail-feedback');
  $('detail-open-group').onclick = () => {
    const leader = detail?.state?.group?.leader;
    if (leader) void openDetailGroup(leader);
  };
  $('detail-use-separately').onclick = () => run(async signal => {
    const playback = detail?.state?.group;
    if (!playback?.leader) return;
    const id = shownId;
    text('detail-feedback', 'Switching to individual controls…');
    try {
      const result = await setup.pauseFollowing(id, {
        expectedLeader: playback.leader, expectedIncarnation: playback.incarnation, signal
      });
      if (result.groupChange?.outcome === 'paused') {
        text('detail-feedback', '');
        await showDetailWithEffects(result, signal);
      } else if (result.groupChange?.outcome === 'unchanged') {
        showDetail(result);
        text('detail-feedback', 'The lamp is still in the group. You can try Use separately again.');
      } else {
        detailNeedsCheck = true;
        renderDetail();
        text('detail-feedback', 'Pause requested. Check the lamp’s current state before trying again.');
      }
    } catch (error) {
      if (signal.aborted) return;
      detailNeedsCheck = true;
      showLampAccess(error);
      renderDetail();
      text('detail-feedback', error.uncertain ? 'Check the lamp’s current state before trying again.' : bluetoothMessage(error));
    }
  }, 'detail-feedback');
  $('detail-return-to-group').onclick = () => run(async signal => {
    const leader = detail?.state?.group?.leader;
    if (!leader) return;
    const { role, incarnation } = detail.state.group;
    const attempt = { id: shownId, reads: 0, role, leader, incarnation, label: groupLabel(leader) || 'the group' };
    returning = attempt;
    showReturnDelivery(null);
    text('detail-feedback', `Returning to ${attempt.label}…`);
    renderDetail();
    try {
      const result = await setup.resumeFollowing(attempt.id, { expectedLeader: attempt.leader, expectedIncarnation: attempt.incarnation, signal });
      applyReturnStatus(result, attempt);
    } catch (error) {
      attempt.delivery = error.groupChange?.delivery;
      if (attempt.delivery) showReturnDelivery(attempt.delivery);
      if (error.uncertain) renderReturnStatus(attempt, 'uncertain');
      else {
        clearReturnCheck();
        showLampAccess(error);
        renderDetail();
        text('detail-feedback', bluetoothMessage(error));
      }
    }
  }, 'detail-feedback');
  $('detail-forget').onclick = () => {
    if (!detail) return;
    text('forget-copy', `Remove ${detail.device.name} from this app’s Devices list?`);
    $('detail-forget').hidden = true;
    $('forget-confirmation').hidden = false;
    $('forget-title').focus();
  };
  $('keep-lamp').onclick = () => {
    closeForget();
    $('detail-forget').focus();
  };
  $('confirm-forget-lamp').onclick = () => {
    const id = shownId;
    return run(async signal => {
      const forgotten = await setup.forget(id, { signal });
      saveSetupDraft(id, true);
      shownId = null;
      detail = null;
      detailNeedsCheck = false;
      closeForget();
      show('devices');
      text('devices-feedback', `${forgotten.name} was removed from Devices.`);
    }, 'forget-status');
  };

  document.addEventListener('visibilitychange', () => {
    const visible = foreground();
    if (!visible) effectWheel.cancel();
    else wifiPathChanged();
    syncNearby();
    watchDirectory();
    const verifyWifiNow = visible && localOwner() && detail?.route === 'wifi' && inventory.get(detail.device.id)?.accessoryId;
    watchDetailPreview({ immediate: Boolean(verifyWifiNow) });
    if (returning) scheduleReturnCheck(returning);
    watchSetupFirmware();
  });
  // Resume only after the selected owner's inventory has loaded.
  let resumedScope;
  function resumeSetupIfNeeded() {
    if (!isNative || !updateManager || !directory || !canSetup() || page !== 'home') return;
    const scope = scopedKey(setupFirmwareKey);
    if (scope === resumedScope) return;
    resumedScope = scope;
    let resumeId;
    try { resumeId = storage.getItem(scopedKey(setupFirmwareKey)); } catch { /* Storage is unavailable. */ }
    if (resumeId) {
      const saved = inventory.get(resumeId);
      const entry = directory.entry(resumeId);
      if (saved?.setupComplete && saved.wifiAddress && entry && entry.accessSource !== 'household') {
        void openSetupFirmware(resumeId, true);
      } else rememberSetupFirmware(null);
    }
  }
  if (isNative && updateManager && directory) updateManager.subscribe(renderSetupFirmware);
  let previousScope;
  function refresh() {
    // Recheck discovery permissions when the same Home reconnects or changes role.
    const view = household?.view;
    const scope = personalHome() ? 'personal' :
      view && JSON.stringify([view.home.id, view.viewer.installationId, view.viewer.role, household.cachedView]);
    renderCollections();
    if (scope !== previousScope) {
      previousScope = scope;
      nearby.clear();
      dismissed.clear();
      syncNearby();
      watchDirectory();
    }
    resumeSetupIfNeeded();
  }
  renderCollections();
  syncNearby();
  watchDirectory();
  resumeSetupIfNeeded();
  if (authorization) {
    const usePairingMode = mode => {
      pairingMode = mode;
      if (mode === 'picker' && page === 'add-device' && setupStep === 'find-device') showSetup('pair-device');
      else syncNearby();
    };
    void authorization.available().then(supported => usePairingMode(supported ? 'picker' : 'scan'),
      () => usePairingMode('picker'));
  }
  return { show, openDetail, updateGroup, refresh, wifiPathChanged, cancelLocalWork() {
    if ($('device-room-dialog').open) $('device-room-dialog').close();
    deviceName.close();
    for (const card of deviceCards.values()) card.editor.close();
    work?.abort();
    effectWheel.cancel();
    stopDetailPreviewRead();
    void setup.disconnect().catch(() => {});
  } };
}
