import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import { BleClient } from '@capacitor-community/bluetooth-le';
import { GroupConnection, defaultPassword } from './group-connection.js';
import { DeviceInventory, LampDeviceSetup } from './device-inventory.js';
import { HomeDirectory } from './home-directory.js';
import { LampNearbyDiscovery, shareLampRadio } from './nearby-discovery.js';
import { mountDevices } from './devices-view.js';
import { mountBrightness } from './brightness-control.js';
import { quickEffects } from './playback-controls.js';
import { UpdateTransport } from './update-transport.js';
import { UpdateManager } from './update-manager.js';
import { mountUpdates } from './updates-view.js';
import { mountUpdateBadge } from './update-badge.js';
import { HouseholdServiceClient, HouseholdSessionStore, PreviewInstallationIdentity } from './household-service.js';
import { homeApiEndpoint } from './home-api-endpoint.js';
import { mountPeopleAccess } from './people-access-view.js';
import { mountAccountAccess } from './account-access-view.js';
import { firmwareBase64 } from '../../mobile/src/bluetooth-firmware.js';
import './styles.css';

const native = registerPlugin('LampNetwork');
const previewGroup = __COOLLAMP_PREVIEW_GROUP__;
const removalCandidates = previewGroup?.removals ?? [];
const $ = id => document.getElementById(id);
const isNative = Capacitor.isNativePlatform();
const credential = isNative ? options => native.credential(options) : undefined;
// The native digest bridge accepts up to one C3 slot. Larger SuperLamp
// packages can be verified with Web Crypto on the app's bundled origin.
async function digestPrivateUpdate(bytes) {
  if (bytes.length > 2031616) return undefined;
  const result = await native.firmwareDigest({ data: firmwareBase64(bytes) });
  return result.sha256;
}
const removalLabels = {
  waiting: 'Unavailable. The main lamp still lists this lamp in the group.',
  'still-member': 'This lamp is reachable and still belongs to the group.',
  departed: 'Departure verified. The main lamp still lists its saved place.',
  cleared: 'The main lamp no longer lists this lamp in the group.'
};

let group = null;
let selectedGroup = null;
let address = '';
let password = '';
let connected = false;
let working = false;
let status = '';
let removalFeedback = '';
let removalResults = new Map();
let catalogKey = '';
let sceneCatalogKey = '';
let homeGroupsKey = '';
let groupBack = 'home';
const lampRadio = shareLampRadio(BleClient);
const inventory = new DeviceInventory();
const directory = new HomeDirectory({
  inventory, seeds: __COOLLAMP_PREVIEW_HOME__, http: CapacitorHttp, credential,
  discover: isNative ? () => native.discover() : undefined,
  factoryPassword: defaultPassword
});
const householdEndpoint = homeApiEndpoint(isNative, __COOLLAMP_HOUSEHOLD_SERVICE_URL__);
const household = new HouseholdServiceClient({
  baseUrl: householdEndpoint,
  identity: new PreviewInstallationIdentity({ native, isNative }),
  sessions: new HouseholdSessionStore({ credential, isNative, baseUrl: householdEndpoint })
});
const devices = mountDevices({
  inventory, directory, household,
  setup: new LampDeviceSetup({ ble: lampRadio, http: CapacitorHttp, inventory, credential }),
  discovery: new LampNearbyDiscovery(lampRadio),
  isNative,
  onHome: () => {
    renderHomeGroups();
    checkUpdatesQuietly();
  },
  group: { open: openGroup }
});
const accountAccess = mountAccountAccess({ client: household, navigation: devices });
mountPeopleAccess({ client: household, directory, navigation: devices, onSignedOut: message => accountAccess.showSignedOut(message) });
const updateManager = new UpdateManager({
  directory, transport: new UpdateTransport({ http: CapacitorHttp, credential, factoryPassword: defaultPassword,
    privateRelease: isNative ? __COOLLAMP_PREVIEW_PRIVATE_UPDATE__ : null,
    privateDigest: isNative ? digestPrivateUpdate : undefined })
});
mountUpdateBadge({ manager: updateManager });
let backgroundUpdateSignal = new AbortController();
let updateTimer;
const updates = mountUpdates({ manager: updateManager, onBack: back => {
  clearInterval(updateTimer);
  updates.hide();
  devices.show(back);
} });

function refreshUpdates() {
  if (!$('updates').hidden && document.visibilityState !== 'hidden') void updateManager.refresh().catch(() => {});
}

function canCheckUpdatesQuietly() {
  return document.visibilityState !== 'hidden' && ['home', 'devices', 'updates'].some(id => !$(id).hidden);
}

function checkUpdatesQuietly() {
  if (!isNative || !canCheckUpdatesQuietly()) return;
  void updateManager.checkInBackground({ signal: backgroundUpdateSignal.signal, isActive: canCheckUpdatesQuietly })?.catch(() => {});
}

function openUpdates(back) {
  devices.show('updates');
  updates.show(back);
  clearInterval(updateTimer);
  updateTimer = setInterval(refreshUpdates, 10000);
}

$('open-updates').onclick = () => openUpdates('home');
$('devices-open-updates').onclick = () => openUpdates('devices');
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    backgroundUpdateSignal.abort();
    backgroundUpdateSignal = new AbortController();
    return;
  }
  checkUpdatesQuietly();
  refreshUpdates();
});
if (isNative) {
  window.addEventListener('online', checkUpdatesQuietly);
  setInterval(checkUpdatesQuietly, 15000);
}

const brightness = mountBrightness('group-brightness', level => {
  if (!canChange() || group.snapshot.brightness === level) return;
  return run('Setting group brightness…', async () => {
    await group.setBrightness(level);
    status = 'Group brightness set.';
  }, changeFailed);
});

function changeBlock() {
  if (group?.needsCheck) return 'Check status to confirm the last change.';
  if (!connected || !group?.snapshot) return 'Check status to reconnect to the main lamp.';
  if (group.snapshot.busy) return 'The main lamp is busy. Check status when it finishes.';
  return '';
}

function setText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

function makeEffectButton(effect) {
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
  button.onclick = () => changeEffect(effect.id);
  return button;
}

function renderEffects(snapshot) {
  $('mirror-effects').hidden = !snapshot?.mirror || !snapshot.catalog.length;
  if ($('mirror-effects').hidden) return;
  const catalog = snapshot.catalog;
  const key = JSON.stringify(catalog);
  if (key !== catalogKey) {
    catalogKey = key;
    $('effect-options').replaceChildren(...quickEffects(catalog).map(makeEffectButton));
    $('effect-select').replaceChildren(...catalog.map(effect => new Option(effect.name, String(effect.id))));
  }
  const disabled = working || Boolean(changeBlock());
  for (const button of $('effect-options').children) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.effect) === snapshot.effect));
    button.setAttribute('aria-disabled', String(disabled));
  }
  $('all-effects').hidden = catalog.length <= $('effect-options').childElementCount;
  $('effect-select').value = String(snapshot.effect);
  $('effect-select').disabled = disabled;
}

function renderPlayback(snapshot) {
  const catalog = snapshot?.sceneCatalog ?? [];
  $('group-playback').hidden = !catalog.length;
  if (!catalog.length) return;

  const disabled = working || Boolean(changeBlock()) || snapshot.sceneSettings === null;
  const mirror = $('mirror-group');
  mirror.setAttribute('aria-pressed', String(snapshot.mirror));
  mirror.disabled = disabled || catalog.find(scene => scene.id === 0)?.available === false;

  const scenes = catalog.filter(scene => scene.id !== 0);
  $('group-scene-picker').hidden = !scenes.length;
  const picker = $('group-scene-select');
  const key = JSON.stringify(scenes);
  if (key !== sceneCatalogKey) {
    sceneCatalogKey = key;
    const placeholder = new Option('Choose a group scene', '');
    placeholder.disabled = true;
    picker.replaceChildren(placeholder, ...scenes.map(scene => {
      const name = scene.available === false ? `${scene.name} · ${scene.unavailableReason || 'Unavailable'}` : scene.name;
      const option = new Option(name, String(scene.id));
      option.disabled = scene.available === false;
      return option;
    }));
  }
  const scene = scenes.find(entry => entry.id === snapshot.scene);
  picker.value = scene ? String(scene.id) : '';
  picker.disabled = disabled || !scenes.some(entry => entry.available !== false);
  setText($('group-scene-description'), scene?.description ?? '');
  $('group-scene-description').hidden = !scene?.description;
}

function renderRemovals(snapshot) {
  const applies = removalCandidates.length > 0 && group?.id === previewGroup?.leaderId;
  for (const id of ['check-removals', 'membership', 'removal-feedback']) $(id).hidden = !applies;
  if (!applies) { setText($('pending-count'), ''); return; }
  let count = 0;
  for (const candidate of removalCandidates) {
    const result = removalResults.get(candidate.id);
    const saved = snapshot?.members.some(member => member.id === candidate.id);
    if (saved && result !== 'cleared') count += 1;
    const detail = result ? removalLabels[result] : saved ? 'Saved place. Check to see if the lamp has left.' :
      snapshot ? 'No saved place in this group.' : 'Connect to the main lamp to check this lamp.';
    setText($(`removal-${candidate.id}`), detail);
  }
  setText($('pending-count'), count ? `${count} to check` : '');
  setText($('removal-feedback'), removalFeedback);
  $('check-removals').disabled = working;
}

function renderHomeGroups() {
  const section = $('home-groups');
  const leaders = directory.rows.filter(row => row.group?.role === 1)
    .map(row => ({ id: row.id, label: row.groupName || row.name }));
  const key = JSON.stringify(leaders);
  if (key === homeGroupsKey) return;
  homeGroupsKey = key;
  section.replaceChildren(...leaders.map(leader => {
    const card = document.createElement('section');
    const title = document.createElement('h2');
    const open = document.createElement('button');
    card.className = 'group-favorite';
    title.textContent = leader.label;
    open.className = 'secondary-button';
    open.type = 'button';
    open.textContent = 'Open group controls';
    open.setAttribute('aria-label', `Open group controls for ${title.textContent}`);
    open.onclick = () => openGroup('home', leader.id);
    card.append(title, open);
    return card;
  }));
  section.hidden = !leaders.length;
}

function render() {
  const snapshot = group?.snapshot;
  const followers = (snapshot?.members ?? []).filter(member => member.id !== group?.id &&
    directory.entry(member.id)?.group?.leader === group?.id);
  const online = followers.filter(member => member.online).length;
  const unavailable = followers.length - online;
  const scene = snapshot?.scene > 0;
  const name = scene ? snapshot.sceneCatalog?.find(entry => entry.id === snapshot.scene)?.name || 'Group scene' :
    snapshot?.catalog.find(entry => entry.id === snapshot.effect)?.name;
  const look = snapshot && name ? `${name} · ${snapshot.power ? 'On' : 'Off'}` : '';
  setText($('connection-state'), !connected ? (working ? 'Checking the main lamp…' : 'The main lamp’s connection needs a check.') :
    unavailable ? `${unavailable} ${unavailable === 1 ? 'lamp is' : 'lamps are'} outside group playback.` :
      online ? `${online + 1} lamps connected for group playback.` : 'Main lamp connected.');
  $('group-open-devices').hidden = !connected || !unavailable;
  setText($('confirmed-state'), look ? `${!connected || group?.needsCheck ? 'Last confirmed' : scene ? 'Current scene' : 'Current effect'} · ${look}` : '');
  setText($('status'), status || (snapshot ? changeBlock() : ''));
  const power = $('group-power');
  setText(power, snapshot ? `Turn group ${snapshot.power ? 'off' : 'on'}` : 'Group power');
  power.setAttribute('aria-disabled', String(working || Boolean(changeBlock())));
  brightness.render(snapshot?.brightness, working || Boolean(changeBlock()));
  $('check-status').disabled = working;
  $('connect-form').querySelector('[type="submit"]').disabled = working;
  renderEffects(snapshot);
  renderPlayback(snapshot);
  renderRemovals(snapshot);
  devices.updateGroup(connected && !group?.needsCheck ? snapshot : null);
}

async function run(message, action, onFailure) {
  if (working) return;
  working = true;
  status = message;
  render();
  try { await action(); }
  catch (error) {
    status = group?.needsCheck ? 'Check status to confirm the last change.' : error.message || 'Couldn’t reach the main lamp.';
    onFailure?.(error);
  } finally {
    working = false;
    render();
  }
}

async function verifyConnection() {
  if (connected) await group.refresh();
  else {
    if (!address) throw new Error('Check the main lamp’s address in Connection settings.');
    try { await group.connect(address, password); }
    catch (error) {
      if (password === defaultPassword || !selectedGroup?.factoryWifiAccess ||
          (!error.needsPassword && error.status !== 401)) throw error;
      await group.connect(address, defaultPassword);
      password = defaultPassword;
    }
  }
  connected = true;
}

function connectionFailed(error) {
  connected = false;
  if (error.needsPassword || error.status === 401) $('settings').open = true;
}

function changeFailed(error) {
  if (error.needsPassword || error.status === 401) connectionFailed(error);
}

async function connect() {
  if (!group) return;
  const checkingChange = group.needsCheck;
  await run('Checking the group…', async () => {
    await verifyConnection();
    status = checkingChange ? 'Group state checked.' : '';
  }, connectionFailed);
}

function canChange() {
  if (working) return false;
  const blocked = changeBlock();
  if (!blocked) return true;
  status = blocked;
  render();
  return false;
}

function changeEffect(id) {
  if (!canChange() || !group.snapshot.mirror || group.snapshot.effect === id) return;
  const effect = group.snapshot.catalog.find(entry => entry.id === id);
  if (!effect) return;
  return run(`Applying ${effect.name}…`, async () => {
    await group.changeEffect(id);
    status = `${effect.name} selected.`;
  }, changeFailed);
}

function changeScene(id) {
  if (!canChange() || group.snapshot.scene === id) return;
  const scene = group.snapshot.sceneCatalog.find(entry => entry.id === id && entry.available !== false);
  if (!scene) return;
  return run(`Applying ${scene.name}…`, async () => {
    await group.setScene(id);
    status = scene.id === 0 ? 'Mirror effects selected.' : `${scene.name} selected.`;
  }, changeFailed);
}

for (const candidate of removalCandidates) {
  const row = document.createElement('div');
  const name = document.createElement('strong');
  const detail = document.createElement('p');
  row.className = 'removal';
  name.textContent = candidate.name;
  detail.className = 'secondary-copy';
  detail.id = `removal-${candidate.id}`;
  row.append(name, detail);
  $('removals').append(row);
}

async function openGroup(back = 'home', id) {
  if (working) return;
  const row = directory.entry(id);
  if (!row || row.group?.role !== 1) return;
  if (group?.id !== id) {
    selectedGroup = row;
    address = row.wifiAddress ?? '';
    password = row.factoryWifiAccess ? defaultPassword : '';
    const removals = id === previewGroup?.leaderId ? removalCandidates : [];
    group = new GroupConnection(CapacitorHttp, { id, name: row.name, address, removals,
      memberName: memberId => directory.entry(memberId)?.name ?? removals.find(member => member.id === memberId)?.name });
    connected = false;
    catalogKey = '';
    sceneCatalogKey = '';
    removalFeedback = '';
    removalResults = new Map();
    status = '';
    $('lamp-address').value = address;
    $('settings').open = !address;
    $('membership').open = false;
  }
  groupBack = back;
  setText($('back'), back === 'devices' ? '‹ Devices' : '‹ Home');
  setText($('group-title'), row.groupName || row.name);
  setText($('group-room'), row.room || '');
  $('group-room').hidden = !row.room;
  devices.show('group');
  const target = group;
  const saved = await credential?.({ id }).catch(() => null);
  if (group !== target || $('group').hidden) return;
  if (!connected && saved?.value) password = saved.value;
  await connect();
}
$('back').onclick = () => {
  devices.show(groupBack);
};
$('group-power').onclick = () => {
  if (!canChange()) return;
  const on = !group.snapshot.power;
  return run(`Turning group ${on ? 'on' : 'off'}…`, async () => {
    await group.setPower(on);
    status = `Group turned ${on ? 'on' : 'off'}.`;
  }, changeFailed);
};
$('effect-select').onchange = event => {
  const id = Number(event.target.value);
  render();
  return changeEffect(id);
};
$('mirror-group').onclick = () => changeScene(0);
$('group-scene-select').onchange = event => {
  const selected = event.target.value;
  render();
  if (selected) return changeScene(Number(selected));
};
$('check-status').onclick = connect;
$('group-open-devices').onclick = () => devices.show('devices');
$('check-removals').onclick = () => run('Checking saved group membership…', async () => {
  if (!removalCandidates.length || group?.id !== previewGroup?.leaderId) return;
  $('membership').open = true;
  removalFeedback = 'Checking the saved places…';
  render();
  if (!connected) await verifyConnection();
  const results = await group.checkRemovals();
  removalResults = new Map(results.map(row => [row.id, row.status]));
  removalFeedback = results.some(row => row.status === 'waiting') ? 'This check can verify when a lamp has left. Lamps that are permanently gone can’t be removed here.' : 'Saved membership checked.';
  status = '';
}, error => {
  removalFeedback = error.message || 'Couldn’t check saved membership.';
  connectionFailed(error);
});
$('connect-form').onsubmit = event => {
  event.preventDefault();
  const nextAddress = $('lamp-address').value.trim();
  const nextPassword = $('lamp-password').value;
  $('lamp-password').value = '';
  if (!group) return;
  return run('Connecting to the main lamp…', async () => {
    await group.connect(nextAddress, nextPassword || password);
    address = nextAddress;
    if (nextPassword) {
      password = nextPassword;
      if (credential) await credential({ id: group.id, value: password }).catch(() => {});
    }
    connected = true;
    $('settings').open = false;
    status = '';
  }, connectionFailed);
};

renderHomeGroups();
render();
