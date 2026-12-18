import genericLamp from '../../docs/design/assets/coollamp-icon-64.png';
import corkscrew from '../../docs/design/assets/lamp-corkscrew.svg';
import edison from '../../docs/design/assets/lamp-edison.svg';
import helix from '../../docs/design/assets/lamp-helix.svg';
import knot from '../../docs/design/assets/lamp-knot.svg';
import largeHelix from '../../docs/design/assets/lamp-large-helix.svg';
import sonata from '../../docs/design/assets/lamp-sonata.svg';
import trebleClef from '../../docs/design/assets/lamp-trouble-clef.svg';
import { mountBrightness } from './brightness-control.js';
import { lampPlaybackView, quickEffects } from './playback-controls.js';

const artwork = { corkscrew, edison, helix, knot, 'large-helix': largeHelix, sonata, 'treble-clef': trebleClef };
const pages = { 'account-access': 'account-access-title', home: 'home-title', devices: 'devices-title', updates: 'updates-title', settings: 'settings-title',
  'people-access': 'people-access-title', 'add-device': 'add-device-title', 'device-detail': 'device-detail-title', group: 'group-title' };
const sightingLifetime = 10000;
const pairingSearchTime = 15000;
const otherNetwork = 'other';
const directoryError = 'Couldn’t refresh the Devices list.';
const $ = id => document.getElementById(id);

function text(id, value) {
  const element = $(id);
  if (element.textContent !== value) element.textContent = value;
}

function lampArt(style) {
  const image = document.createElement('img');
  image.src = artwork[style] ?? genericLamp;
  image.alt = '';
  return image;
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

function bluetoothMessage(error) {
  if (error?.code === 'BLUETOOTH_OFF') return 'Turn on Bluetooth to find your lamp.';
  if (/permission|not authorized|denied|unauthori[sz]ed/i.test(error?.message ?? '')) {
    return 'Allow Bluetooth for CoolLamp Redesign Preview in iPhone Settings, then try again.';
  }
  return error?.message || 'Couldn’t find your lamp. Try again nearby.';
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

export function mountDevices({ inventory, setup, household, discovery, isNative, group, directory, onHome }) {
  let page = 'home';
  let scanMode = null;
  let setupStep = 'find-device';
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
  let catalog = [];
  let catalogKey = '';
  let networks = [];
  let detailNeedsCheck = false;
  let accessOrigin = null;
  let returning = null;
  const rowKeys = new Map();
  const nearby = new Map();
  const dismissed = new Set();
  const pairingRows = new Map();
  const brightness = mountBrightness('detail-brightness', level => {
    if (!detail?.state || detailNeedsCheck || work || detail.state.brightness === level) return;
    const id = shownId;
    const controller = household?.hasDevice(id) ? household : setup;
    return run(signal => useControl('Setting brightness…', active => controller.setBrightness(id, level, { signal: active }), signal), 'detail-feedback');
  });

  const foreground = () => document.visibilityState !== 'hidden';
  const canAnnounce = () => isNative && foreground() && (page === 'home' || page === 'devices');
  const canFind = () => isNative && foreground() && page === 'add-device' && setupStep === 'find-device';
  const canDiscover = () => canAnnounce() || canFind();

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

  function renderRows(id, rows, makeRow) {
    const key = JSON.stringify(rows);
    if (rowKeys.get(id) === key) return;
    rowKeys.set(id, key);
    $(id).replaceChildren(...rows.map(makeRow));
  }

  function renderDeviceRows(id, rows, back) {
    const list = $(id);
    const existing = new Map([...list.children].map(row => [row.dataset.deviceId, row]));
    for (const [index, device] of rows.entries()) {
      const current = existing.get(device.id);
      const signature = JSON.stringify(device);
      let row = current;
      if (current?.dataset.signature !== signature) {
        row = listButton(device.name, device.subtitle, lampArt(device.style), () => openDetail(device.id, back), '›', device.presence);
        row.dataset.deviceId = device.id;
        row.dataset.signature = signature;
        if (back === 'devices' && device.canAssignRoom) {
          const assign = document.createElement('button');
          assign.type = 'button';
          assign.className = 'text-button device-room-action';
          assign.textContent = 'Assign room';
          assign.setAttribute('aria-label', `Assign room for ${device.name}`);
          assign.setAttribute('aria-haspopup', 'dialog');
          assign.onclick = () => assignRoom(device.id);
          row.append(assign);
        }
        if (current) {
          const focused = current.contains(document.activeElement);
          const roomFocused = document.activeElement?.classList.contains('device-room-action');
          current.replaceWith(row);
          if (focused) {
            const target = roomFocused && row.querySelector('.device-room-action') || row.firstElementChild;
            target.focus({ preventScroll: true });
          }
        }
      }
      if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null);
      existing.delete(device.id);
    }
    for (const obsolete of existing.values()) obsolete.remove();
  }

  function renderCollections() {
    const rows = directory.rows;
    const devices = rows.map(device => {
      const leader = groupLeader(device);
      const belonging = leader ? groupLabel(leader) || 'Saved group' : device.group?.role === 0 ? 'No group' : 'Group unknown';
      const association = device.status === 'online' && device.group?.role === 2;
      const playback = association && device.group.paused === true ? 'Playing separately' :
        association && device.group.paused === false && device.group.active === false ? 'Waiting for group' : '';
      const presence = device.setupComplete ? ({
        online: 'Online', offline: 'Offline', 'needs-access': 'Check access', unknown: 'Check connection'
      }[device.status] ?? 'Checking connection') : 'Finish setup';
      const subtitle = [device.room || 'No room set', belonging, playback].filter(Boolean).join(' · ');
      return { id: device.id, name: device.name, style: device.style, subtitle, presence,
        canAssignRoom: device.setupComplete && !device.room };
    }).sort((first, second) => first.name.localeCompare(second.name) || first.id.localeCompare(second.id));
    $('devices-empty').hidden = devices.length > 0;
    renderDeviceRows('device-list', devices, 'devices');
    const shortcutIds = new Set(rows.filter(device => device.setupComplete &&
      (device.group?.role === 0 || device.group?.role === 2 && device.group.paused)).map(device => device.id));
    const shortcuts = devices.filter(device => shortcutIds.has(device.id));
    $('home-lamp-shortcuts').hidden = !shortcuts.length;
    renderDeviceRows('home-lamp-shortcuts', shortcuts, 'home');
  }

  function updateGroup(snapshot) {
    const names = (snapshot?.members ?? []).filter(member => member.online).map(({ id, name }) => ({
      id, name: lampRow(id)?.name ?? name
    }));
    renderRows('playing-group-lamps', names, ({ name }) => {
      const item = document.createElement('li');
      item.textContent = name;
      return item;
    });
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
    if ((page !== 'devices' && page !== 'home') || !foreground()) {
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

  function renderNearby() {
    clearTimeout(announcementTimeout);
    const now = Date.now();
    for (const [id, sighting] of nearby) if (sighting.until <= now) nearby.delete(id);
    const count = setupCandidates(false).length;
    text('nearby-title', count > 1 ? 'New lamps nearby' : 'New lamp nearby');
    $('nearby-lamp').hidden = !canAnnounce() || count === 0;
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
      if (directory.rows.some(device => device.accessoryId === id)) return;
      nearby.set(id, { candidate, until: Date.now() + sightingLifetime });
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
    if (next !== 'devices' && $('device-room-dialog').open) $('device-room-dialog').close();
    if (next !== 'device-detail') {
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
  }

  function showSetup(step) {
    setupStep = step;
    for (const section of ['find-device', 'identify-device', 'pair-device', 'setup-network', 'setup-identity']) {
      $(section).hidden = section !== step;
    }
    setBusy(Boolean(work));
    if (page === 'add-device') syncNearby();
  }

  function setBusy(busy) {
    $('add-device-back').disabled = busy && setupStep !== 'identify-device';
    $('find-pairing-lamp').disabled = busy;
    $('pair-device-results').inert = busy;
    for (const field of $('setup-network-form').elements) field.disabled = busy;
    updateNetworkFields(busy);
    for (const field of $('setup-identity-form').elements) field.disabled = busy;
    for (const field of $('detail-access-form').elements) field.disabled = busy;
    $('detail-devices').disabled = busy;
    $('detail-power').disabled = busy || detailNeedsCheck;
    $('detail-effect-picker').disabled = busy || detailNeedsCheck;
    for (const button of $('detail-effect-options').children) button.disabled = busy || detailNeedsCheck;
    brightness.setDisabled(busy || detailNeedsCheck);
    $('detail-refetch').disabled = busy;
    $('detail-resume-setup').disabled = busy;
    $('detail-forget').disabled = busy;
    $('keep-lamp').disabled = busy;
    $('confirm-forget-lamp').disabled = busy;
    $('detail-open-group').disabled = busy;
    $('detail-use-separately').disabled = busy || detailNeedsCheck;
    $('detail-return-to-group').disabled = busy || detailNeedsCheck;
  }

  async function run(operation, errorId = 'pair-device-status') {
    if (work) return;
    work = new AbortController();
    setBusy(true);
    const signal = work.signal;
    try { await operation(signal); }
    catch (error) { if (!signal.aborted) text(errorId, bluetoothMessage(error)); }
    finally { work = null; setBusy(false); }
  }

  function startSetup() {
    shownId = null;
    pairingRows.clear();
    $('pair-device-results').replaceChildren();
    text('pair-device-status', '');
    text('find-device-status', isNative ? 'Looking for new lamps nearby…' : 'Open this preview on your phone to find a lamp.');
    showSetup('find-device');
    show('add-device');
  }

  function selectNearby(includeDismissed) {
    remainingCandidates = setupCandidates(includeDismissed);
    if (!remainingCandidates.length) { startSetup(); return; }
    shownId = null;
    showSetup('identify-device');
    show('add-device');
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
        const result = await setup.pairNearby({ candidate, signal,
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
        $('pair-device-results').append(listButton(candidate.name, 'Ready to pair', lampArt('generic'), () => pairLamp(candidate)));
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

  function pairLamp(candidate) {
    if (pairingRows.get(candidate.deviceId) !== candidate) return;
    return run(async signal => {
      text('pair-device-status', 'Pairing with your lamp…');
      await stopScan();
      const result = await setup.pair({ candidate, signal });
      await continueSetup(result, signal);
    });
  }

  async function continueSetup(result, signal) {
    shownId = result.device.id;
    if (result.device.setupComplete) { showDetail(result); return; }
    if (result.wifi?.connected) { nameLamp(result.device); return; }
    await chooseNetwork(result.device, signal);
  }

  async function chooseNetwork(device, signal) {
    networks = [];
    $('setup-pass').value = '';
    $('setup-ssid').value = '';
    $('setup-nearby').replaceChildren();
    $('setup-network-fields').hidden = true;
    text('setup-network-status', '');
    showWifiProgress('Scanning for Wi-Fi networks…');
    showSetup('setup-network');
    try {
      const scanned = await setup.scanWifi({ id: device.id, signal });
      signal.throwIfAborted();
      // Keep stronger entries when several access points advertise a name.
      const unique = new Map();
      for (const network of [...scanned].sort((a, b) => b.rssi - a.rssi)) if (!unique.has(network.ssid)) unique.set(network.ssid, network);
      networks = [...unique.values()];
      if (!networks.length) text('setup-network-status', 'No nearby networks found. Scan again or choose Other network.');
    } catch (error) {
      if (signal.aborted) throw error;
      text('setup-network-status', 'Couldn’t scan for Wi-Fi. Scan again or choose Other network.');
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
    $('setup-join-wifi').disabled = busy || (!selected && !manual);
  }

  function showWifiProgress(message) {
    text('setup-network-progress-copy', message);
    $('setup-network-progress').hidden = !message;
    $('setup-network-fields').setAttribute('aria-busy', String(Boolean(message)));
  }

  function nameLamp(device) {
    $('setup-name').value = /^CoolLamp-[\da-f]{6}$/i.test(device.name) ? 'CoolLamp' : device.name;
    $('setup-room').value = device.room;
    text('setup-identity-status', '');
    showSetup('setup-identity');
    $('setup-name').focus();
  }

  function renderDetail() {
    if (!detail) return;
    const { device, state, route } = detail;
    const playback = state?.group;
    const leader = playback?.leader ?? undefined;
    const label = groupLabel(leader) || 'the group';
    const checkReturn = returning?.id === device.id;
    const view = lampPlaybackView({ state, route, setupComplete: device.setupComplete, groupId: leader, checkingReturn: checkReturn });
    const current = catalog.find(effect => effect.id === state?.mode);
    text('device-detail-title', device.name);
    text('detail-room', device.room);
    const art = $('detail-device-art');
    if (art.dataset.style !== device.style) { art.dataset.style = device.style; art.replaceChildren(lampArt(device.style)); }
    text('detail-effect', !state ? 'Lamp unavailable' : !state.power ? 'Light off' : current?.name ?? 'Light on');
    text('detail-status', checkReturn ? 'Checking group playback.' : route === 'household' ? 'Ready to control in this Home.' : view.ownGroup && view.following ? `Playing with ${label}.` :
      view.waiting ? `Waiting for ${label}. Choose Use separately to control this lamp.` :
      view.separate ? `Playing separately. Its place in ${label} is saved.` :
      route === 'wifi' ? 'Connected over Wi-Fi' : route === 'bluetooth' ? 'Connected over Bluetooth' : 'Bring your phone near the lamp or check your home Wi-Fi.');
    $('detail-resume-setup').hidden = device.setupComplete;
    text('detail-refetch', checkReturn ? 'Check group status' : route && !detailNeedsCheck ? 'Check status' : 'Check connection');
    $('detail-refetch').hidden = Boolean(accessOrigin) || !device.setupComplete ||
      Boolean(route) && !view.controls && !detailNeedsCheck && !checkReturn;
    $('detail-controls').hidden = !view.controls;
    $('detail-open-group').hidden = !lampRow(leader) || !(view.openGroup || playback?.role === 1);
    $('detail-use-separately').hidden = !view.useSeparately;
    $('detail-return-to-group').hidden = !view.returnToGroup;
    if ($('forget-confirmation').hidden) $('detail-forget').hidden = device.provisional === true || device.accessSource === 'household';
    text('detail-power', state?.power ? 'Turn lamp off' : 'Turn lamp on');
    brightness.render(state?.brightness, Boolean(work) || detailNeedsCheck);
    const select = $('detail-effect-picker');
    const effects = $('detail-effects');
    effects.hidden = !catalog.length;
    const nextCatalogKey = JSON.stringify(catalog);
    if (catalogKey !== nextCatalogKey) {
      catalogKey = nextCatalogKey;
      $('detail-effect-options').replaceChildren(...quickEffects(catalog).map(makeDetailEffectButton));
      select.replaceChildren(...catalog.map(effect => new Option(effect.name, String(effect.id))));
    }
    const quick = [...$('detail-effect-options').children];
    for (const button of quick) {
      button.setAttribute('aria-pressed', String(Number(button.dataset.effect) === state?.mode));
      button.disabled = Boolean(work) || detailNeedsCheck;
    }
    $('detail-all-effects').hidden = catalog.length <= quick.length;
    select.value = String(state?.mode ?? '');
  }

  function makeDetailEffectButton(effect) {
    const button = document.createElement('button');
    const label = document.createElement('span');
    const check = document.createElement('span');
    button.type = 'button';
    button.className = 'group-effect-option';
    button.dataset.effect = effect.id;
    label.textContent = effect.name;
    check.textContent = '✓';
    check.setAttribute('aria-hidden', 'true');
    button.append(label, check);
    button.onclick = () => changeDetailEffect(effect.id);
    return button;
  }

  function changeDetailEffect(mode) {
    if (work || detailNeedsCheck || !detail?.state || detail.state.mode === mode) return;
    const controller = household?.hasDevice(shownId) ? household : setup;
    return run(signal => useControl('Changing effect…', active => controller.selectEffect(shownId, mode, { signal: active }), signal), 'detail-feedback');
  }

  function showDetail(result) {
    showLampAccess(null);
    detail = result;
    detailNeedsCheck = false;
    renderCollections();
    renderDetail();
    if (page !== 'device-detail') show('device-detail');
  }

  async function readDetail(signal) {
    const saved = inventory.get(shownId);
    const row = lampRow(shownId);
    if (household?.hasDevice(shownId)) return household.read(shownId, { signal });
    if (row?.wifiAddress && (!saved || saved.setupComplete && row.wifiAddress !== saved.wifiAddress)) {
      return setup.rememberLan({ id: row.id, name: row.name, room: row.room, address: row.wifiAddress }, { signal });
    }
    if (saved) return setup.read(saved.id, { signal });
    throw Error('Couldn’t reach this lamp on your home Wi-Fi.');
  }

  async function refreshDetail(signal) {
    text('detail-feedback', 'Checking lamp…');
    let result;
    try { result = await readDetail(signal); }
    catch (error) {
      detailNeedsCheck = true;
      showLampAccess(error);
      renderDetail();
      throw error;
    }
    showDetail(result);
    text('detail-feedback', '');
    if (!result.route || !result.device.setupComplete || !result.state?.group?.canControl) return;
    try { catalog = await (household?.hasDevice(result.device.id) ? household : setup).effects(result.device.id, { signal }); }
    catch { catalog = []; }
    renderDetail();
  }

  function closeForget() {
    $('forget-confirmation').hidden = true;
    $('detail-forget').hidden = false;
    text('forget-status', '');
  }

  function openDetail(id, back = 'devices') {
    const row = lampRow(id);
    if (!row || work) return;
    const leader = groupLeader(row);
    if (row.status === 'online' && (row.group?.role === 1 || row.group?.active && !row.group?.paused) && lampRow(leader)) {
      return group.open(back, leader);
    }
    const device = { ...row, provisional: !inventory.get(id) };
    clearReturnCheck();
    showReturnDelivery(null);
    shownId = device.id;
    detailBack = back;
    text('detail-devices', back === 'home' ? '‹ Home' : '‹ Devices');
    text('devices-feedback', '');
    closeForget();
    catalog = [];
    showDetail({ device, state: null, route: null });
    text('detail-effect', 'Checking lamp…');
    text('detail-status', '');
    return run(refreshDetail, 'detail-feedback');
  }

  async function useControl(message, action, signal) {
    text('detail-feedback', message);
    try {
      showDetail(await action(signal));
      text('detail-feedback', '');
    }
    catch (error) {
      detailNeedsCheck = true;
      showLampAccess(error);
      renderDetail();
      text('detail-feedback', error.uncertain ? 'Check the lamp’s current state before trying again.' : bluetoothMessage(error));
    }
  }

  function showLampAccess(error) {
    accessOrigin = isNative && error?.needsPassword ? error.wifiAddress : null;
    $('detail-access-password').value = '';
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
    const sameGroup = playback?.role === 2 && playback.leader === attempt.leader;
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
      if (lampRow(attempt.leader)) void group.open(detailBack, attempt.leader);
    } else if (outcome === 'unchanged') {
      clearReturnCheck();
      showDetail(result);
      const explanation = delivery?.status === 503 ? 'The lamp was busy and is still playing separately.' :
        delivery?.kind === 'deadline' ? 'The request timed out. The lamp is still playing separately.' :
        delivery?.kind === 'transport' ? 'The connection dropped. The lamp is still playing separately.' :
        'The lamp is still playing separately.';
      text('detail-feedback', `${explanation} You can try Return to group again.`);
    } else if (outcome === 'rejoining' || outcome === 'accepted') {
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
      const result = await setup.checkFollowing(attempt.id, { expectedLeader: attempt.leader, signal });
      applyReturnStatus(result, attempt, true);
    } catch {
      if (!signal.aborted) renderReturnStatus(attempt, attempt.outcome ?? 'uncertain');
    }
  }

  function assignRoom(id) {
    const lamp = lampRow(id);
    const dialog = $('device-room-dialog');
    if (!lamp || dialog.open) return;
    roomTarget = id;
    text('device-room-title', `Room for ${lamp.name}`);
    text('device-room-error', '');
    $('device-room-input').value = lamp.room ?? '';
    dialog.showModal();
    $('device-room-input').focus();
  }

  $('device-room-cancel').onclick = () => $('device-room-dialog').close();
  $('device-room-dialog').onclose = () => {
    const id = roomTarget;
    roomTarget = null;
    if (page !== 'devices') return;
    const row = [...$('device-list').children].find(child => child.dataset.deviceId === id);
    (row?.querySelector('.device-room-action') ?? row?.firstElementChild)?.focus({ preventScroll: true });
  };
  $('device-room-form').onsubmit = event => {
    event.preventDefault();
    const id = roomTarget;
    const lamp = lampRow(id);
    const room = $('device-room-input').value.trim();
    if (!lamp || !room) {
      text('device-room-error', 'Enter a room name.');
      return;
    }
    try {
      directory.setRoom(id, room);
      renderCollections();
      $('device-room-dialog').close();
      text('devices-feedback', `Room saved for ${lamp.name}.`);
    } catch (error) {
      text('device-room-error', error.message || 'Couldn’t save the room.');
    }
  };

  $('devices-home').onclick = () => show('home');
  $('open-devices').onclick = () => show('devices');
  $('add-device-button').onclick = startSetup;
  $('nearby-setup').onclick = () => selectNearby(false);
  $('nearby-dismiss').onclick = () => { for (const id of nearby.keys()) dismissed.add(id); renderNearby(); };
  $('setup-found-lamp').onclick = () => selectNearby(true);
  $('pair-manually').onclick = () => showSetup('pair-device');
  $('identify-manual').onclick = () => { startSetup(); showSetup('pair-device'); };
  $('identify-next').onclick = async () => { await stopIdentifying(); identifyLamp(); };
  $('identify-retry').onclick = startSetup;
  $('find-pairing-lamp').onclick = startPairingScan;
  $('add-device-back').onclick = async () => {
    if (setupStep === 'identify-device') await stopIdentifying();
    $('setup-pass').value = '';
    await stopScan();
    await setup.disconnect().catch(() => {});
    show('devices');
  };
  $('setup-nearby').onchange = () => {
    $('setup-pass').value = '';
    text('setup-network-status', '');
    updateNetworkFields();
  };
  $('setup-scan-again').onclick = () => run(signal => chooseNetwork(inventory.get(shownId), signal), 'setup-network-status');
  $('setup-skip-wifi').onclick = () => { $('setup-pass').value = ''; nameLamp(inventory.get(shownId)); };
  $('setup-network-form').onsubmit = event => {
    event.preventDefault();
    const network = selectedNetwork();
    const ssid = network?.ssid ?? $('setup-ssid').value;
    if (!ssid || work) return;
    const password = network?.open ? '' : $('setup-pass').value;
    const open = network?.open ?? !password;
    $('setup-pass').value = '';
    document.activeElement?.blur();
    return run(async signal => {
      text('setup-network-status', '');
      showWifiProgress('Connecting to ' + ssid + '…');
      try {
        const result = await setup.configureWifi({ id: shownId, ssid, password, open, signal });
        if (!result.wifi?.connected) throw Error('The lamp hasn’t confirmed that it joined Wi-Fi.');
        nameLamp(result.device);
      } finally { showWifiProgress(''); }
    }, 'setup-network-status');
  };
  $('setup-identity-form').onsubmit = event => {
    event.preventDefault();
    return run(async signal => {
      text('setup-identity-status', 'Saving your lamp…');
      const result = await setup.finish({ id: shownId, name: $('setup-name').value, room: $('setup-room').value, signal });
      detailBack = 'devices';
      text('detail-devices', '‹ Devices');
      text('devices-feedback', '');
      closeForget();
      catalog = [];
      showDetail(result);
      try { await refreshDetail(signal); }
      catch (error) { text('detail-feedback', bluetoothMessage(error)); }
    }, 'setup-identity-status');
  };
  $('detail-devices').onclick = () => { void setup.disconnect().catch(() => {}); closeForget(); show(detailBack); };
  $('detail-refetch').onclick = () => run(returning ? checkReturnToGroup : refreshDetail, 'detail-feedback');
  $('detail-access-form').onsubmit = event => {
    event.preventDefault();
    const address = accessOrigin;
    const device = detail?.device;
    const password = $('detail-access-password').value;
    $('detail-access-password').value = '';
    if (!address || !device || !password || work) return;
    return run(async signal => {
      text('detail-feedback', 'Connecting to lamp…');
      const result = await setup.rememberLan({ id: device.id, name: device.name, room: device.room, address }, { signal, password });
      showDetail(result);
      text('detail-feedback', '');
      if (result.state?.group?.canControl) {
        try { catalog = await setup.effects(result.device.id, { signal }); }
        catch { catalog = []; }
        renderDetail();
      }
    }, 'detail-feedback');
  };
  $('detail-resume-setup').onclick = () => run(async signal => {
    const result = await setup.read(shownId, { signal });
    if (!result.route) throw Error('Bring your phone near the lamp to finish setup.');
    show('add-device');
    if (result.wifi?.connected) nameLamp(result.device);
    else await chooseNetwork(result.device, signal);
  }, 'detail-status');
  $('detail-power').onclick = () => run(signal => useControl('Changing power…',
    active => (household?.hasDevice(shownId) ? household : setup).setPower(shownId, !detail.state.power, { signal: active }), signal), 'detail-feedback');
  $('detail-effect-picker').onchange = event => {
    const mode = Number(event.currentTarget.value);
    return changeDetailEffect(mode);
  };
  $('detail-open-group').onclick = () => {
    const leader = detail?.state?.group?.leader;
    if (leader && lampRow(leader)) void group.open(detailBack, leader);
  };
  $('detail-use-separately').onclick = () => run(async signal => {
    const leader = detail?.state?.group?.leader;
    if (!leader) return;
    await useControl('Switching to individual controls…',
      active => setup.pauseFollowing(shownId, { expectedLeader: leader, signal: active }), signal);
    if (!detailNeedsCheck) await refreshDetail(signal);
  }, 'detail-feedback');
  $('detail-return-to-group').onclick = () => run(async signal => {
    const leader = detail?.state?.group?.leader;
    if (!leader) return;
    const attempt = { id: shownId, reads: 0, leader, label: groupLabel(leader) || 'the group' };
    returning = attempt;
    showReturnDelivery(null);
    text('detail-feedback', `Returning to ${attempt.label}…`);
    renderDetail();
    try {
      const result = await setup.resumeFollowing(attempt.id, { expectedLeader: attempt.leader, signal });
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
      shownId = null;
      detail = null;
      detailNeedsCheck = false;
      closeForget();
      show('devices');
      text('devices-feedback', `${forgotten.name} was removed from Devices.`);
    }, 'forget-status');
  };

  document.addEventListener('visibilitychange', () => {
    syncNearby();
    watchDirectory();
    if (returning) scheduleReturnCheck(returning);
  });
  renderCollections();
  syncNearby();
  watchDirectory();
  return { show, updateGroup };
}
