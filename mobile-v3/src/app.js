import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import { BleClient } from '@capacitor-community/bluetooth-le';
import { GroupConnection, defaultPassword } from './group-connection.js';
import { GroupEnrollment } from './group-enrollment.js';
import { GroupDeletion } from './group-deletion.js';
import { EmptyGroups } from './empty-groups.js';
import { SavedGroupChanges } from './saved-group-changes.js';
import { mountHomeGroups } from './home-groups-view.js';
import { mountGroupEnrollment } from './group-enrollment-view.js';
import { DeviceInventory, LampDeviceSetup } from './device-inventory.js';
import { HomeDirectory } from './home-directory.js';
import { HomeRecovery } from './home-recovery.js';
import { readLegacyHomeMigration } from './legacy-home-migration.js';
import { LampNearbyDiscovery, shareLampRadio } from './nearby-discovery.js';
import { lampAccessoryAuthorization } from './lamp-accessory-authorization.js';
import { mountDevices } from './devices-view.js';
import { mountRestoreLamp } from './restore-lamp-view.js';
import { mountBrightness } from './brightness-control.js';
import { mountInlineName } from './inline-name.js';
import { mountEffectWheel } from './effect-wheel.js';
import { clearPasswordField, mountPasswordVisibility } from './password-visibility.js';
import { UpdateTransport } from './update-transport.js';
import { UpdateManager } from './update-manager.js';
import { mountUpdates } from './updates-view.js';
import { mountUpdateBadge } from './update-badge.js';
import { HouseholdServiceClient, HouseholdSessionStore, PreviewInstallationIdentity } from './household-service.js';
import { homeApiEndpoint } from './home-api-endpoint.js';
import { LampMigration } from './lamp-migration.js';
import { SharedLampAccess } from './shared-lamp-access.js';
import { linkedDeviceControl } from './household-device-control.js';
import { OfflineHouseholdView } from './household-offline-home.js';
import { NativeHouseholdEnvelopeCrypto } from './household-envelope.js';
import { mountPeopleAccess } from './people-access-view.js';
import { mountAccountAccess } from './account-access-view.js';
import { stagingOwnerProfileScope } from './staging-owner-scope.js';
import { firmwareBase64 } from '../../mobile/src/bluetooth-firmware.js';
import './styles.css';

const native = registerPlugin('LampNetwork');
const stagingOwner = __COOLLAMP_STAGING_PROVIDER_TEST_PROFILES__ ? stagingOwnerProfileScope() : null;
const profileStorage = stagingOwner?.storage;
const previewGroup = stagingOwner ? null : __COOLLAMP_PREVIEW_GROUP__;
const removalCandidates = previewGroup?.removals ?? [];
const $ = id => document.getElementById(id);
const isNative = Capacitor.isNativePlatform();
const credential = stagingOwner?.credential ?? (isNative ? options => native.credential(options) : undefined);
const nativePasskeys = Capacitor.getPlatform() === 'ios' ? native : undefined;
// The native digest bridge accepts up to one C3 slot. Larger SuperLamp
// packages can be verified with Web Crypto on the app's bundled origin.
async function digestPrivateUpdate(bytes) {
  if (bytes.length > 2031616) return undefined;
  const result = await native.firmwareDigest({ data: firmwareBase64(bytes) });
  return result.sha256;
}
const removalLabels = {
  waiting: 'Unavailable. This lamp still has a saved place in the group.',
  'still-member': 'This lamp is reachable and still belongs to the group.',
  departed: 'Departure verified. Its place in the group is still saved.',
  cleared: 'This lamp no longer has a place in the group.'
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
let removalSelection = null;
let memberRemovalSelection = null;
const pendingRemovalGroups = new Map();
let browsingGroupMode = null;
let groupWheelMode = null;
let pendingGroupLook = null;
let groupLookFocus = null;
let groupBack = 'home';
let groupReady = false;
let groupAccessNeeded = false;
let groupFailures = 0;
let groupActionNeedsCheck = false;
let lastGroupAddressLookup = 0;
let groupTimer;
let groupPoll;
const lampRadio = shareLampRadio(BleClient);
const householdEndpoint = __COOLLAMP_HOUSEHOLD_SERVICE_URL__ === null
  ? null : homeApiEndpoint(isNative, __COOLLAMP_HOUSEHOLD_SERVICE_URL__);
const installation = new PreviewInstallationIdentity({ native: stagingOwner?.installation ?? native, isNative });
const household = householdEndpoint ? new HouseholdServiceClient({
  baseUrl: householdEndpoint,
  identity: installation,
  sessions: new HouseholdSessionStore({ credential, isNative, baseUrl: householdEndpoint }),
  storage: profileStorage,
  offlineView: isNative ? new OfflineHouseholdView({ credential, identity: installation, origin: householdEndpoint }) : undefined
}) : null;
let accountsRestored = false;
const localLightsAvailable = () => Boolean(!stagingOwner && isNative && household?.live && accountsRestored);
const personalHome = () => localLightsAvailable() && !household.token;
const inventory = new DeviceInventory({ storage: household?.live ? null : globalThis.localStorage });
let wifiDiscovery;
const discoverOnWifi = () => {
  wifiDiscovery ??= native.discover().finally(() => { wifiDiscovery = undefined; });
  return wifiDiscovery;
};
const directory = new HomeDirectory({
  inventory, seeds: household?.live ? [] : __COOLLAMP_PREVIEW_HOME__, http: CapacitorHttp, credential,
  discover: isNative ? discoverOnWifi : undefined,
  factoryPassword: defaultPassword,
  storage: profileStorage,
  legacyHome: stagingOwner ? null : readLegacyHomeMigration({ localPersonal: isNative })
});
if (household?.live) directory.setSharedDevices([], { hidePersonal: true, hideLegacy: true });
// The isolated first-lamp build uses the system Bluetooth permission. Its
// staged Info.plist omits the AccessorySetupKit declarations.
const authorization = __COOLLAMP_PERMISSION_BASED_DISCOVERY__ ? null : lampAccessoryAuthorization({
  platform: Capacitor.getPlatform(), native: registerPlugin('LampAccessory'), inventory,
  legacyAccessories: () => directory.legacyBluetoothDevices()
});
let wifiPath = null;
const wifiAvailable = () => wifiPath;
let wifiReads = new AbortController();
const setup = new LampDeviceSetup({
  ble: lampRadio, http: CapacitorHttp, inventory, credential, authorization, wifiAvailable,
  wifiReadSignal: () => wifiReads.signal
});
if (household?.live && isNative) {
  household.lampMigration = new LampMigration({client:household,inventory,setup,storage:profileStorage});
  if (Capacitor.getPlatform() === 'ios') {
    const envelopeCrypto = stagingOwner ? new NativeHouseholdEnvelopeCrypto({ native: stagingOwner.envelope, isNative }) : undefined;
    household.sharedLamps = new SharedLampAccess({ client: household, setup, native, credential, http: CapacitorHttp, envelopeCrypto });
  }
}
const recovery = household?.live && isNative ? new HomeRecovery({
  client: household, inventory, directory, setup, storage: profileStorage ?? globalThis.localStorage,
  credential: Capacitor.getPlatform() === 'ios' ? credential : undefined,
  discover: discoverOnWifi,
  onChange: () => refreshHomeScope()
}) : null;
if (recovery) {
  household.recovery = recovery;
  inventory.subscribe(() => recovery.schedule());
  directory.subscribeRecoveryChanges(() => recovery.schedule());
}
const updateManager = new UpdateManager({
  directory, storage: profileStorage, transport: new UpdateTransport({ http: CapacitorHttp, credential, factoryPassword: defaultPassword,
    privateRelease: isNative ? __COOLLAMP_PREVIEW_PRIVATE_UPDATE__ : null,
    privateDigest: isNative ? digestPrivateUpdate : undefined })
});
const groupEffectWheel = mountEffectWheel($('group-effect-wheel'), id =>
  groupWheelMode === 'across' ? changeScene(id) : changeEffect(id));
const maskPasswords = mountPasswordVisibility();
const groupNameEditor = mountInlineName('group', { label: 'group', limit: 64, save(target, name, signal) {
  signal.throwIfAborted();
  const current = groupNameTarget();
  if ($('group').hidden || !current?.editable || current.key !== target.key) {
    throw Error('This group has changed. Open it again to edit its name.');
  }
  renameGroup(target, name);
  groupNameEditor.update(groupNameTarget());
} });
const groupDeletion = new GroupDeletion(CapacitorHttp, {
  directory, credential, storage: profileStorage,
  discover: isNative ? discoverOnWifi : undefined,
  canRecoverMember: id => !inventory.get(id) && !inventory.wasForgotten(id),
  saveMember: ({ id, name, address, leader, incarnation }, { signal }) =>
    setup.rememberLan({ id, name, address }, { signal, provisional: true, expectedGroup: { leader, incarnation } })
});
const emptyGroups = new EmptyGroups(profileStorage ?? globalThis.localStorage);
const groupEnrollment = new GroupEnrollment(CapacitorHttp, {
  directory, credential,
  ...(nativePasskeys && !globalThis.crypto?.subtle ? {
    async digestInvitation(invite) {
      const bytes = new TextEncoder().encode(invite);
      try { return await digestPrivateUpdate(bytes); }
      finally { bytes.fill(0); }
    }
  } : {})
});
const savedGroupChanges = new SavedGroupChanges({
  emptyGroups, deletion: groupDeletion, enrollment: groupEnrollment, directory,
  refresh: refreshEnrollmentDirectory, onDissolved: applyGroupDeletion
});
const homeGroups = mountHomeGroups({
  directory, deletion: groupDeletion, scope: groupManagementScope,
  refresh: refreshEnrollmentDirectory,
  openGroup: (id, options) => openGroup('home', id, options),
  rename: renameGroup,
  onResult: applyGroupDeletion,
  savedGroups: scope => emptyGroups.list(scope),
  openSavedGroup,
  renameSavedGroup: (record, name) => {
    if (!savedGroupCurrent(record)) throw Error('Open the Home that owns this group.');
    emptyGroups.rename(record.scope, record.id, name);
  },
  deleteSavedGroup: record => {
    if (!savedGroupCurrent(record)) throw Error('Open the Home that owns this group.');
    const saved = emptyGroups.entry(record.scope, record.id);
    if (saved.phase !== 'empty' || saved.remaining.length || saved.attempt) throw Error('Finish the group change first.');
    emptyGroups.remove(record.scope, record.id);
  }
});
let restoreLamp;
const devices = mountDevices({
  inventory, directory, household, setup, updateManager, personalHome, storage: profileStorage,
  control: linkedDeviceControl({ household, inventory, setup, personalHome,
    restoreOwnerLamp: recovery ? (id, signal) => recovery.restoreLamp(id, signal) : undefined }),
  discovery: new LampNearbyDiscovery(lampRadio),
  authorization,
  isNative,
  wifiAvailable,
  onHome: () => {
    renderHomeGroups();
    checkUpdatesQuietly();
  },
  onPageChange: page => {
    restoreLamp?.refresh();
    if (page !== 'group') groupNameEditor.close();
    if (page !== 'group' && $('group-member-removal-dialog').open) $('group-member-removal-dialog').close();
    if (page !== 'home') homeGroups.close();
    maskPasswords();
    watchGroup();
  },
  group: { open: openGroup }
});
restoreLamp = mountRestoreLamp({
  allowed: () => personalHome() && !$('devices').hidden,
  directory, inventory, authorization, setup, discover: discoverOnWifi,
  onRestored(device) {
    devices.refresh();
    setText($('devices-feedback'), `${device.name} is back in Devices.`);
  }
});
if (Capacitor.getPlatform() === 'ios') {
  let pathRevision = 0;
  const updateWifiPath = status => {
    const available = status?.wifiAvailable;
    if ((typeof available !== 'boolean' && available !== null) || wifiPath === available) return;
    wifiPath = available;
    if (available === false) wifiReads.abort();
    else if (wifiReads.signal.aborted) wifiReads = new AbortController();
    devices.wifiPathChanged();
    if (available === true) recovery?.check();
  };
  const readWifiPath = async () => {
    const revision = ++pathRevision;
    const status = await native.wifiPathStatus();
    if (pathRevision === revision) updateWifiPath(status);
  };
  void native.addListener('wifiPathChanged', status => {
    pathRevision++;
    updateWifiPath(status);
  }).then(() => {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'hidden') void readWifiPath().catch(() => {});
    });
    return readWifiPath();
  }).catch(() => {});
}
const enrollmentView = mountGroupEnrollment({
  enrollment: groupEnrollment,
  allowed: () => canEnrollGroup() && !working,
  destination: enrollmentDestination,
  refresh: refreshEnrollmentDirectory,
  isCurrentEmpty: savedGroupCurrent,
  beforeCreateEmpty: (record, attempt) => savedGroupChanges.saveAttempt(record, attempt, () => savedGroupCurrent(record)),
  async onResult(result, name, record) {
    if (result.leaderStatus === 'ready') {
      if (record) {
        const outcome = await savedGroupChanges.resumeSetup(record, { isCurrent: () => savedGroupCurrent(record), retry: false });
        if (outcome.status === 'pending') setText($('enrollment-status'), outcome.message);
      } else if (name) directory.setGroupName(result.leaderId, result.incarnation, name);
    }
    void refreshEnrollmentDirectory().catch(() => {});
  },
  openGroup: openEnrolledGroup,
  onDialogChange: watchGroup
});
const accountAccess = household && mountAccountAccess({ client: household, navigation: devices, personalHome, localLightsAvailable,
  nativePasskeys, nativeProviders: nativePasskeys,
  onRestored() {
    accountsRestored = true;
    peopleAccess.render();
    refreshHomeScope();
  }
});
const peopleAccess = mountPeopleAccess({ client: household, directory, navigation: devices, personalHome,
  nativePasskeys,
  onScopeChange() {
    restoreLamp.close();
    groupNameEditor.close();
    homeGroups.close();
    clearTimeout(groupTimer);
    groupPoll?.controller.abort();
    groupEffectWheel.cancel();
    if ($('group-enrollment-dialog').open) $('group-enrollment-dialog').close();
    if ($('group-member-removal-dialog').open) $('group-member-removal-dialog').close();
    pendingRemovalGroups.clear();
    removalSelection = null;
    memberRemovalSelection = null;
    group = null;
    selectedGroup = null;
    address = '';
    password = '';
    connected = false;
    groupReady = false;
  },
  onSignedOut: message => accountAccess.showSignedOut(message)
});
const previewVersion = document.querySelector('.preview-version');
if (!household) $('home').hidden = false;
else if (previewVersion) {
  previewVersion.textContent = household.staging
    ? 'CoolLamp Integration · Staging · Build 56' : household.live ? 'CoolLamp Integration · Live account' : 'CoolLamp Integration · Local preview';
}
function refreshHomeScope() {
  devices.refresh();
  restoreLamp.refresh();
  renderHomeGroups();
}
household?.subscribe(() => {
  recovery?.check();
  refreshHomeScope();
});
if (recovery) document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') recovery.check();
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
  if (!canEnrollGroup() || $('delete-group-dialog').open || $('restore-lamp-dialog').open) return false;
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
  watchGroup();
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
  window.addEventListener('online', watchGroup);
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
  if (group?.snapshot && emptyGroups.entry(groupManagementScope(), group.id + '.' + group.snapshot.incarnation)) {
    return 'Continue the group change from Home.';
  }
  if (groupActionNeedsCheck && group?.pendingOfflineRemoval) return 'Check status to confirm the last change.';
  if (connected && groupActionNeedsCheck) return 'Confirming the last group change…';
  if (connected && group?.needsCheck) return 'Checking the group’s connection.';
  if (!connected || !group?.snapshot) return groupAccessNeeded ? 'Open Connection settings to reconnect.' :
    'Trying to reconnect to the group. You can also check now.';
  if (group.snapshot.busy) return 'The group is busy. Check status again shortly.';
  return '';
}

function setText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

function renderGroupEffects(snapshot, name) {
  const options = {
    mirror: snapshot?.catalog ?? [],
    across: snapshot?.sceneCatalog.filter(scene => scene.id > 0 && scene.available !== false) ?? []
  };
  const visible = Boolean(options.mirror.length || options.across.length);
  $('group-effect-picker').hidden = !visible;
  $('group-effect-unavailable').hidden = visible;
  if (!visible) {
    setText($('group-effect-unavailable'), connected ? 'No effects are available for this group.' : 'Reconnect to the group to load effects.');
    groupEffectWheel.render([], null, true);
    return;
  }
  const playing = snapshot.mirror ? 'mirror' : 'across';
  const preferred = browsingGroupMode ?? playing;
  const mode = options[preferred].length ? preferred : options.mirror.length ? 'mirror' : 'across';
  if (mode !== groupWheelMode) groupEffectWheel.cancel();
  groupWheelMode = mode;
  for (const entry of ['mirror', 'across']) {
    const button = $(`group-mode-${entry}`);
    button.setAttribute('aria-pressed', String(entry === mode));
    button.disabled = working || options[entry].length === 0;
  }
  const mirror = mode === 'mirror';
  setText($('group-effect-mode-detail'), mirror ?
    'Every lamp plays the same effect.' : 'One scene plays across the lamps.');
  const current = $('group-effect-playing');
  current.hidden = mode === playing;
  if (!current.hidden) {
    const state = !connected || group?.needsCheck ? 'Last confirmed' : snapshot.power ? 'Playing now' : 'Group off';
    setText(current, [state, snapshot.mirror ? 'Mirror' : 'Across the room', name].filter(Boolean).join(' · '));
  }
  $('group-effect-wheel').setAttribute('aria-label', mirror ? 'Mirror effects' : 'Across the room scenes');
  const selected = mode === playing ? (mirror ? snapshot.effect : snapshot.scene) : null;
  const focus = pendingGroupLook ?? (selected === null ? groupLookFocus : null);
  const anchor = focus?.mode === mode ? focus.id : null;
  groupEffectWheel.render(options[mode], selected, working || Boolean(changeBlock()), anchor);
}

function browseGroupEffects(mode) {
  if (working || $(`group-mode-${mode}`).disabled) return;
  browsingGroupMode = mode;
  render();
}

function renderRemovals(snapshot) {
  const pending = group?.pendingOfflineRemoval;
  const supported = snapshot?.offlineRevocationV1 === true;
  const legacy = !supported && !pending && removalCandidates.length > 0 && group?.id === previewGroup?.leaderId;
  $('check-removals').hidden = $('membership').hidden = !legacy;
  $('check-offline-removal').hidden = !pending;
  $('check-offline-removal').disabled = working;
  $('removal-feedback').hidden = !removalFeedback;
  setText($('removal-feedback'), removalFeedback);
  if (!legacy) { setText($('pending-count'), ''); return; }
  let count = 0;
  for (const candidate of removalCandidates) {
    const result = removalResults.get(candidate.id);
    const saved = snapshot?.members.some(member => member.id === candidate.id);
    if (saved && result !== 'cleared') count += 1;
    const detail = result ? removalLabels[result] : saved ? 'Saved place. Check to see if the lamp has left.' :
      snapshot ? 'No saved place in this group.' : 'Reconnect to the group to check this lamp.';
    setText($(`removal-${candidate.id}`), detail);
  }
  setText($('pending-count'), count ? `${count} to check` : '');
  $('check-removals').disabled = working;
}

function eligibleOfflineMember(member) {
  const saved = directory.entry(member.id);
  return member.id !== group?.id && member.online === false && saved?.status !== 'online' &&
    !(saved?.group?.leader === group?.id && saved?.group?.paused === true);
}

function offlineRemovalEnabled() {
  return connected && !working && !groupActionNeedsCheck && !group?.needsCheck &&
    !group?.pendingOfflineRemoval && group?.snapshot?.offlineRevocationV1 === true && !group.snapshot.busy;
}

function offerOfflineRemoval(id) {
  const snapshot = group?.snapshot;
  const member = snapshot?.members.find(entry => entry.id === id);
  const dialog = $('offline-removal-dialog');
  if (!offlineRemovalEnabled() || !member || !eligibleOfflineMember(member) || dialog.open) return;
  removalSelection = { group, snapshot, member };
  setText($('offline-removal-title'), member.name === member.id ? 'Permanently remove this lamp?' : `Remove ${member.name} from the group?`);
  setText($('offline-removal-id'), `Device ID ${member.id}`);
  dialog.showModal();
}

function showRemovalReadback(previous) {
  const snapshot = group?.snapshot;
  const pending = group?.pendingOfflineRemoval;
  if (pending) {
    removalFeedback = 'Removal hasn’t been confirmed. Check the result before trying again.';
  } else if (previous && snapshot?.revokedMembers.includes(previous.id) && !snapshot.members.some(member => member.id === previous.id)) {
    removalFeedback = previous.name === previous.id ? 'Lamp removed from the group.' : `${previous.name} was removed from the group.`;
  } else if (previous) {
    removalFeedback = snapshot?.members.some(member => member.id === previous.id) ?
      'The lamp is still in the group. You can review its status and try again.' :
      'The group changed before removal could be confirmed.';
  }
}

$('cancel-offline-removal').onclick = () => $('offline-removal-dialog').close();
$('offline-removal-dialog').onclose = () => {
  if (!$('offline-removal-dialog').open) removalSelection = null;
};
$('confirm-offline-removal').onclick = () => {
  const selection = removalSelection;
  $('offline-removal-dialog').close();
  if (!selection || selection.group !== group) return;
  const { member, snapshot } = selection;
  const latest = group.snapshot;
  const current = latest?.members.find(entry => entry.id === member.id);
  if (!offlineRemovalEnabled() || !current || !eligibleOfflineMember(current) ||
      latest.incarnation !== snapshot.incarnation || latest.members.length !== snapshot.members.length ||
      latest.members.some((entry, index) => entry.id !== snapshot.members[index].id)) {
    removalFeedback = 'Group membership changed. Review the current list and try again.';
    render();
    return;
  }
  removalFeedback = 'Removing the lamp…';
  return run('Removing the lamp from the group…', async () => {
    await group.revokeOfflineMember(member.id);
    showRemovalReadback(member);
    status = '';
  }, error => {
    changeFailed(error);
    if (group.pendingOfflineRemoval) showRemovalReadback();
    else removalFeedback = error.message || 'Couldn’t remove the lamp. Check the group and try again.';
  });
};

function pendingGroupMembers() {
  const incarnation = group?.snapshot?.incarnation;
  return group?.id && incarnation
    ? groupDeletion.pendingMembers(groupManagementScope(), group.id, incarnation) : [];
}

function canRemoveGroupMember(member) {
  const scope = groupManagementScope();
  const snapshot = group?.snapshot;
  return Boolean(scope && connected && !working && !groupActionNeedsCheck && !group.needsCheck && !snapshot?.busy &&
    snapshot?.groupVersion === 3 && snapshot.incarnation &&
    directory.entry(group.id)?.accessSource === 'personal' &&
    !emptyGroups.entry(scope, group.id + '.' + snapshot.incarnation) &&
    (member.id !== group.id || !pendingGroupMembers().length));
}

function offerGroupMemberRemoval(id) {
  const snapshot = group?.snapshot;
  const member = snapshot?.members.find(entry => entry.id === id);
  const dialog = $('group-member-removal-dialog');
  if (!member || !canRemoveGroupMember(member) || dialog.open) return;
  if (!pendingGroupMembers().includes(id) && offlineRemovalEnabled() && eligibleOfflineMember(member)) return offerOfflineRemoval(id);
  const name = directory.entry(id)?.name || member.name;
  const onlyLamp = snapshot.members.length === 1;
  let description = `${name} will stay in Devices and can be controlled individually.`;
  if (onlyLamp) description += ' The empty group stays on Home so you can add lamps later.';
  else if (id === group.id) description += ' Group playback will pause while another lamp takes over timing.';
  if (member.online === false) description += ' Removal may wait for this lamp to reconnect.';
  memberRemovalSelection = { scope: groupManagementScope(), group, id, name, incarnation: snapshot.incarnation,
    members: snapshot.members.map(entry => entry.id) };
  setText($('group-member-removal-title'), `Remove ${name} from the group?`);
  setText($('group-member-removal-description'), description);
  dialog.showModal();
  watchGroup();
}

$('cancel-group-member-removal').onclick = () => $('group-member-removal-dialog').close();
$('group-member-removal-dialog').onclose = () => {
  if ($('group-member-removal-dialog').open) return;
  memberRemovalSelection = null;
  watchGroup();
};
$('confirm-group-member-removal').onclick = async () => {
  const selection = memberRemovalSelection;
  $('group-member-removal-dialog').close();
  if (!selection || selection.group !== group || selection.scope !== groupManagementScope()) return;
  const member = group.snapshot?.members.find(entry => entry.id === selection.id);
  if (!member || !canRemoveGroupMember(member) || group.snapshot.incarnation !== selection.incarnation ||
      group.snapshot.members.length !== selection.members.length ||
      group.snapshot.members.some((entry, index) => entry.id !== selection.members[index])) {
    removalFeedback = 'The group changed. Review its lamps before trying again.';
    render();
    return;
  }
  const isCurrent = () => selection.scope === groupManagementScope() && !$('group').hidden;
  const target = { scope: selection.scope, id: selection.group.id, incarnation: selection.incarnation };
  let savedChange;
  let outcome;
  let failure;
  removalFeedback = '';
  await run('Removing the lamp from the group…', async () => {
    const reviewed = await groupDeletion.review(target, { isCurrent });
    if (selection.id === target.id) {
      savedChange = await savedGroupChanges.prepareRemoval(reviewed, selection.members.filter(id => id !== target.id), { isCurrent });
      outcome = await savedGroupChanges.finishRemoval(savedChange, { isCurrent, onProgress: message => setText($('status'), message) });
      return;
    }
    const result = await groupDeletion.removeMember(reviewed, selection.id, { isCurrent });
    if (!isCurrent()) return;
    removalFeedback = result.saved ? selection.name + ' was removed from this group.' :
      'Removal is waiting for ' + selection.name + ' to confirm. You can retry it here.';
    status = '';
    await refreshEnrollmentDirectory(selection.id).catch(() => {});
    if (isCurrent() && group === selection.group) await verifyConnection(selection.group);
  }, error => {
    failure = error.message || 'Couldn’t remove the lamp.';
    removalFeedback = failure;
  });
  if (!savedChange || !isCurrent()) return;
  devices.show('home');
  setText($('home-group-feedback'), failure || savedGroupMessage(savedChange, outcome));
};

function savedGroupMessage(record, outcome) {
  if (outcome?.status === 'ready') return record.name + ' is ready.';
  if (outcome?.status === 'empty') return record.name + ' is empty. You can add lamps whenever you’re ready.';
  return outcome?.message || 'Continue the group change from its card when the lamps are ready.';
}

function savedGroupCurrent(record) {
  return record?.scope === groupManagementScope() && !$('home').hidden &&
    Boolean(emptyGroups.entry(record.scope, record.id));
}

async function openSavedGroup(record) {
  if (working || !savedGroupCurrent(record)) return;
  const current = emptyGroups.entry(record.scope, record.id);
  if (current.phase === 'empty' && !current.attempt && !current.remaining.length) return enrollmentView.openEmpty(current);
  const isCurrent = () => savedGroupCurrent(current);
  let outcome;
  let failure;
  working = true;
  try {
    outcome = await savedGroupChanges.finishRemoval(current, { isCurrent,
      onProgress: message => { if (isCurrent()) setText($('home-group-feedback'), message); } });
  } catch (error) {
    failure = error.message || 'Couldn’t finish the group change.';
  } finally {
    working = false;
    if (current.scope === groupManagementScope() && !$('home').hidden) {
      await refreshEnrollmentDirectory().catch(() => {});
      if (current.scope === groupManagementScope() && !$('home').hidden) {
        renderHomeGroups();
        setText($('home-group-feedback'), failure || savedGroupMessage(current, outcome));
      }
    }
  }
}

function renderHomeGroups() {
  $('create-group').hidden = !canEnrollGroup();
  homeGroups.render();
}

function canEnrollGroup() {
  return !household || personalHome() || household.view?.viewer.role === 'owner';
}

function groupManagementScope() {
  return canEnrollGroup() ? household?.localScope ?? (personalHome() || !household ? 'personal' : null) : null;
}

function deletionPending(row) {
  return groupDeletion.pending(groupManagementScope()).some(item => item.id === row.id &&
    (!row.group?.incarnation || item.incarnation === row.group.incarnation));
}

function renameGroup(target, name) {
  directory.renameGroup(target.id, target.incarnation, name);
  devices.refresh();
  renderHomeGroups();
}

function applyGroupDeletion(target, result) {
  if (result.phase === 'dissolved' && result.coordinatorStopped) {
    directory.confirmGroupDeleted(target.id, target.incarnation);
    if (group?.id === target.id && (!group.snapshot || group.snapshot.incarnation === target.incarnation)) {
      clearTimeout(groupTimer);
      groupPoll?.controller.abort();
      groupEffectWheel.cancel();
      group = selectedGroup = null;
      connected = groupReady = false;
    }
    devices.refresh();
  }
  void Promise.allSettled(target.members.map(({ id }) => refreshEnrollmentDirectory(id)));
}

function enrollmentDestination() {
  const snapshot = group?.snapshot;
  if (!canEnrollGroup() || !connected || working || !snapshot || snapshot.busy || group.needsCheck ||
      emptyGroups.entry(groupManagementScope(), group.id + '.' + snapshot.incarnation)) return null;
  return {
    leaderId: group.id, name: directory.entry(group.id)?.groupName || group.name,
    incarnation: snapshot.incarnation, memberIds: snapshot.members.map(member => member.id)
  };
}

function refreshEnrollmentDirectory(deviceId) {
  return directory.refresh({ deviceId, onUpdate: () => {
    devices.refresh();
    renderHomeGroups();
  } });
}

async function openEnrolledGroup(id, back) {
  if (directory.entry(id)?.group?.role !== 1) {
    await refreshEnrollmentDirectory(id).catch(() => {});
  }
  if (directory.entry(id)?.group?.role === 1) return openGroup(back, id);
  if (back === 'home') {
    setText($('home-group-feedback'), 'The group was saved. It will appear on Home when its lamps are online.');
  } else {
    setText($('devices-feedback'), 'The group was saved. Refresh Devices when its lamps are online.');
  }
}

function groupNameTarget() {
  const row = group && directory.entry(group.id);
  if (!row) return null;
  const incarnation = row.group?.incarnation;
  const scope = groupManagementScope();
  return {
    id: row.id, incarnation, name: row.groupName || row.name, key: scope + '.' + row.id + '.' + incarnation,
    editable: Boolean(scope && row.accessSource === 'personal' && row.group?.role === 1 &&
      incarnation && !deletionPending(row) && (!group.snapshot || group.snapshot.incarnation === incarnation))
  };
}

function render({ passive = false } = {}) {
  groupNameEditor.update(groupNameTarget());
  const snapshot = group?.snapshot;
  const followers = (snapshot?.members ?? []).filter(member => member.id !== group?.id);
  const playing = followers.filter(member => member.online).length + Number(Boolean(snapshot && !snapshot.coordinatorPaused));
  const outside = (snapshot?.members.length ?? 0) - playing;
  const scene = snapshot?.scene > 0;
  const name = scene ? snapshot.sceneCatalog?.find(entry => entry.id === snapshot.scene)?.name || 'Group scene' :
    snapshot?.catalog.find(entry => entry.id === snapshot.effect)?.name;
  const look = snapshot && name ? `${name} · ${snapshot.power ? 'On' : 'Off'}` : '';
  setText($('connection-state'), !connected ? (working ? 'Checking the group connection…' : 'The group’s connection needs a check.') :
    outside ? `${outside} ${outside === 1 ? 'lamp is' : 'lamps are'} outside group playback.` :
      `${playing} ${playing === 1 ? 'lamp' : 'lamps'} connected for group playback.`);
  $('group-open-lamps').hidden = !snapshot?.members.length;
  $('unavailable-member-note').hidden = !connected || !followers.some(eligibleOfflineMember);
  setText($('unavailable-member-note'), snapshot?.offlineRevocationV1 ?
    'You can permanently remove a lamp you no longer have.' :
    'A firmware update is needed to remove lamps that can’t reconnect.');
  if (connected && snapshot?.groupVersion !== 3 && groupManagementScope()) {
    $('unavailable-member-note').hidden = false;
    setText($('unavailable-member-note'), 'Update the lamps to remove members from this group.');
  }
  const lastConfirmed = !connected || group?.needsCheck ? 'Last confirmed · ' : '';
  setText($('confirmed-state'), look ? `${lastConfirmed}${scene ? 'Across the room' : 'Mirror'} · ${look}` : '');
  setText($('status'), status || (snapshot ? changeBlock() : ''));
  const power = $('group-power');
  setText(power, snapshot ? `Turn group ${snapshot.power ? 'off' : 'on'}` : 'Group power');
  power.setAttribute('aria-disabled', String(working || Boolean(changeBlock())));
  const slider = $('group-brightness');
  const brightnessDisabled = working || Boolean(changeBlock());
  if (passive && slider.matches(':active')) brightness.setDisabled(brightnessDisabled);
  else brightness.render(snapshot?.brightness, brightnessDisabled);
  $('check-status').disabled = working;
  $('add-group-lamps').disabled = !enrollmentDestination();
  $('connect-form').querySelector('[type="submit"]').disabled = working;
  renderGroupEffects(snapshot, name);
  renderRemovals(snapshot);
  devices.updateGroup(snapshot, { connected: connected && !group?.needsCheck, leaderId: group?.id,
    memberRemoval: snapshot && groupManagementScope() ? {
      enabled: canRemoveGroupMember, select: offerGroupMemberRemoval, pending: new Set(pendingGroupMembers())
    } : null });
}

function groupVisible() {
  return !$('group').hidden && !$('group-enrollment-dialog').open && !$('group-member-removal-dialog').open &&
    document.visibilityState !== 'hidden';
}

function watchGroup() {
  clearTimeout(groupTimer);
  if (!canEnrollGroup() || !groupVisible()) {
    groupPoll?.controller.abort();
    groupEffectWheel.cancel();
    return;
  }
  if (!groupReady || !address || working || groupPoll || groupAccessNeeded || group?.pendingOfflineRemoval) return;
  groupTimer = setTimeout(observeGroup, connected ? (groupActionNeedsCheck ? 1000 : 3500) : 6500);
}

async function locateGroup(target, signal) {
  lastGroupAddressLookup = Date.now();
  await directory.refresh({ deviceId: target.id, signal }).catch(() => {});
  if (target !== group || signal?.aborted) return;
  const located = directory.entry(target.id);
  if (located?.status === 'online' && located.wifiAddress) {
    address = located.wifiAddress;
    if (!$('group-connection-settings').open) $('lamp-address').value = address;
  }
}

function observeGroup() {
  if (!groupVisible() || !groupReady || groupPoll || working || groupAccessNeeded || group?.pendingOfflineRemoval) return;
  const target = group;
  const controller = new AbortController();
  const current = () => target === group && groupVisible() && !controller.signal.aborted;
  const poll = { controller, done: null };
  groupPoll = poll;
  poll.done = (async () => {
    try {
      if (!connected && Date.now() - lastGroupAddressLookup >= 12000) {
        await locateGroup(target, controller.signal);
        if (!current()) return;
      }
      const recovering = !connected || groupFailures > 0;
      await verifyConnection(target, controller.signal);
      if (!current()) return;
      if (groupActionNeedsCheck) settleGroupReadback(target);
      else if (recovering && !working) status = '';
      render({ passive: true });
    } catch (error) {
      if (!current()) return;
      groupFailures++;
      if (error.needsPassword || error.status === 401) {
        connectionFailed(error);
        status = 'Enter the lamp access password in Connection settings to reconnect the group.';
      } else if (groupFailures >= 2) {
        connected = false;
        if (!working) status = '';
      }
      render({ passive: true });
    } finally {
      if (groupPoll === poll) groupPoll = null;
      watchGroup();
    }
  })();
}

async function run(message, action, onFailure) {
  if (working) return;
  working = true;
  clearTimeout(groupTimer);
  status = message;
  render();
  try {
    const pendingRead = groupPoll;
    pendingRead?.controller.abort();
    await pendingRead?.done;
    await action();
  }
  catch (error) {
    onFailure?.(error);
    status = groupActionNeedsCheck ? changeBlock() : error.message || 'Couldn’t reach the group.';
  } finally {
    working = false;
    render();
    watchGroup();
  }
}

function connectionRestored() {
  connected = true;
  groupFailures = 0;
  groupAccessNeeded = false;
}

async function verifyConnection(target = group, signal) {
  if (connected) await target.refresh({ signal });
  else {
    if (!address) await locateGroup(target, signal);
    signal?.throwIfAborted();
    if (!address) throw new Error('Check the group connection address in Connection settings.');
    const nextAddress = address;
    const access = password;
    const factoryAccess = selectedGroup?.factoryWifiAccess;
    try { await target.connect(nextAddress, access); }
    catch (error) {
      signal?.throwIfAborted();
      if (target !== group || access === defaultPassword || !factoryAccess ||
          (!error.needsPassword && error.status !== 401)) throw error;
      await target.connect(nextAddress, defaultPassword);
      if (target === group && !signal?.aborted) password = defaultPassword;
    }
  }
  if (target === group && !signal?.aborted) connectionRestored();
}

function connectionFailed(error) {
  connected = false;
  groupAccessNeeded = !address || error.needsPassword || error.status === 401;
  if (groupAccessNeeded) $('group-connection-settings').open = true;
}

function changeFailed(error) {
  groupActionNeedsCheck = group.needsCheck;
  if (error.needsPassword || error.status === 401) connectionFailed(error);
}

function settleGroupReadback(target, checked = groupActionNeedsCheck) {
  groupActionNeedsCheck = target.needsCheck;
  if (groupActionNeedsCheck) { status = ''; return; }
  const attempted = pendingGroupLook;
  pendingGroupLook = null;
  if (!attempted) { status = checked ? 'Group state checked.' : ''; return; }

  const { snapshot } = target;
  const matches = attempted.mode === 'mirror' ? snapshot.mirror && snapshot.effect === attempted.id :
    !snapshot.mirror && snapshot.scene === attempted.id;
  if (matches && browsingGroupMode === attempted.mode) browsingGroupMode = null;
  status = matches ? `${attempted.name} selected.` : `Couldn’t confirm ${attempted.name}. Choose an effect again.`;
}

async function connect() {
  if (!group) return;
  const checkingChange = group.needsCheck;
  const pendingRemoval = group.pendingOfflineRemoval;
  await run('Checking the group…', async () => {
    await verifyConnection();
    settleGroupReadback(group, checkingChange && !pendingRemoval);
    showRemovalReadback(pendingRemoval);
  }, connectionFailed);
}

function canChange() {
  if (working || !canEnrollGroup()) return false;
  const blocked = changeBlock();
  if (!blocked) return true;
  status = blocked;
  render();
  return false;
}

function changeEffect(id) {
  if (!canChange() || (group.snapshot.mirror && group.snapshot.effect === id)) return;
  const effect = group.snapshot.catalog.find(entry => entry.id === id);
  if (!effect) return;
  return applyGroupLook('mirror', effect, () => group.changeEffect(id));
}

function changeScene(id) {
  if (!canChange() || group.snapshot.scene === id) return;
  const scene = group.snapshot.sceneCatalog.find(entry => entry.id === id && entry.available !== false);
  if (!scene) return;
  return applyGroupLook('across', scene, () => group.setScene(id));
}

function applyGroupLook(mode, { id, name }, apply) {
  pendingGroupLook = { mode, id, name };
  groupLookFocus = pendingGroupLook;
  return run(`Applying ${name}…`, async () => {
    await apply();
    settleGroupReadback(group);
  }, error => {
    changeFailed(error);
    if (!groupActionNeedsCheck) pendingGroupLook = null;
  });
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

function focusGroupEffects(focusWheel = false) {
  const target = focusWheel ? $('group-effect-wheel') : $('group-effects-title');
  target.focus({ preventScroll: true });
  $('group-effect-controls').scrollIntoView({ block: 'start', inline: 'nearest' });
}

async function openGroup(back = 'home', id, { focusEffects = false } = {}) {
  if (working || !canEnrollGroup()) return;
  const row = directory.entry(id);
  if (!row || row.group?.role !== 1 || deletionPending(row)) return;
  if (emptyGroups.entry(groupManagementScope(), id + '.' + row.group.incarnation)) {
    devices.show('home');
    setText($('home-group-feedback'), 'Continue the group change on its card.');
    return;
  }
  if (group?.id !== id) {
    groupPoll?.controller.abort();
    if (group?.pendingOfflineRemoval) pendingRemovalGroups.set(group.id, group);
    selectedGroup = row;
    address = row.wifiAddress ?? '';
    password = row.factoryWifiAccess ? defaultPassword : '';
    const removals = id === previewGroup?.leaderId ? removalCandidates : [];
    group = pendingRemovalGroups.get(id) ?? new GroupConnection(CapacitorHttp, { id, name: row.name, address, removals,
      memberName: memberId => directory.entry(memberId)?.name ?? removals.find(member => member.id === memberId)?.name });
    pendingRemovalGroups.delete(id);
    connected = false;
    groupReady = false;
    groupAccessNeeded = false;
    groupFailures = 0;
    groupActionNeedsCheck = group.needsCheck;
    pendingGroupLook = null;
    lastGroupAddressLookup = 0;
    removalFeedback = group.pendingOfflineRemoval ? 'Removal hasn’t been confirmed. Check the result before trying again.' : '';
    removalResults = new Map();
    status = '';
    $('lamp-address').value = address;
    clearPasswordField($('lamp-password'));
    $('group-connection-settings').open = !address;
    $('membership').open = false;
  }
  browsingGroupMode = null;
  groupLookFocus = null;
  if (back !== 'group') groupBack = back;
  setText($('back'), groupBack === 'devices' ? '‹ Devices' : '‹ Home');
  groupNameEditor.update(groupNameTarget());
  setText($('group-room'), row.room || '');
  $('group-room').hidden = !row.room;
  devices.show('group');
  if (focusEffects) focusGroupEffects();
  const target = group;
  const saved = row.provisional ? null : await credential?.({ id }).catch(() => null);
  if (group !== target || $('group').hidden) return;
  if (!connected && saved?.value) password = saved.value;
  groupReady = true;
  await connect();
  if (focusEffects && group === target && !$('group').hidden && !$('group-effect-picker').hidden &&
      document.activeElement === $('group-effects-title')) focusGroupEffects(true);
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
$('group-mode-mirror').onclick = () => browseGroupEffects('mirror');
$('group-mode-across').onclick = () => browseGroupEffects('across');
$('check-status').onclick = connect;
$('check-offline-removal').onclick = connect;
$('group-open-lamps').onclick = () => {
  const heading = $('membership-title');
  heading.focus({ preventScroll: true });
  heading.scrollIntoView({ block: 'start' });
};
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
  clearPasswordField($('lamp-password'));
  if (!group) return;
  const pendingRemoval = group.pendingOfflineRemoval;
  return run('Connecting to the group…', async () => {
    await group.connect(nextAddress, nextPassword || password);
    address = nextAddress;
    if (nextPassword) {
      password = nextPassword;
      if (credential) await credential({ id: group.id, value: password }).catch(() => {});
    }
    connectionRestored();
    settleGroupReadback(group, false);
    showRemovalReadback(pendingRemoval);
    $('group-connection-settings').open = false;
  }, connectionFailed);
};

renderHomeGroups();
render();
