import { lampAccessView } from './lamp-access-view.js';
import { mountConfirmHomeAccess } from './confirm-home-access.js';

const $ = id => document.getElementById(id);
const text = (id, value) => { $(id).textContent = value || ''; };

export function existingHomePayload(rows) {
  const devices = rows.filter(row => row.accessSource !== 'household').map(row => ({
    id: row.id, kind: row.kind || 'lamp', name: row.name, room: row.room || '', style: row.style || 'generic', online: row.status === 'online'
  }));
  const groups = rows.filter(row => row.group?.role === 1).map(leader => ({
    id: leader.id + '0'.repeat(20), leaderDeviceId: leader.id, name: leader.groupName || `${leader.name} group`, room: leader.room || '',
    members: rows.filter(row => row.id === leader.id || row.group?.leader === leader.id).map(row => row.id)
  }));
  return { name: 'Primary home', devices, groups };
}

function button(label, action, className = 'text-button') {
  const result = document.createElement('button');
  result.type = 'button'; result.className = className; result.textContent = label; result.onclick = action;
  return result;
}

function lampAccessLabel(access) {
  if (access?.mode === 'all') return 'All lamps, including new lamps';
  if (access?.mode === 'selected') {
    const count = access.deviceIds?.length ?? 0;
    return count === 1 ? '1 selected lamp' : `${count} selected lamps`;
  }
  return '';
}

export function mountPeopleAccess({ client, directory, navigation, personalHome = () => false, onScopeChange,
  onSignedOut, nativePasskeys, passkeyOnly = false }) {
  $('open-settings').onclick = () => navigation.show('settings');
  $('settings-home').onclick = () => navigation.show('home');
  $('open-people-access').hidden = !client;
  if (!client) return;

  let busy = false;
  let currentScope;
  let synchronizingOffers = false;
  let inviteHome;
  let inviteInventory;
  const confirmAccess = client.protectedApi && mountConfirmHomeAccess({ client, nativePasskeys, passkeyOnly });
  const deleteDialog = $('delete-account-dialog');
  const deleteButton = $('people-delete-account');
  let deletionIdentity;
  const scopedInvites = () => Boolean(client.staging && client.session?.features?.scopedLampInvitations);
  const lamps = client.lampMigration || client.sharedLamps ? lampAccessView({ client, button,
    action: (message, operation, success) => action(message, operation, success, 'lamp-access-feedback') }) : null;
  const notice = $('people-access').querySelector?.('.development-notice');
  if (notice && client.live) notice.textContent = client.staging ? 'Staging · Test accounts only' : 'Live account · Lamp permissions are managed separately for each phone.';

  if (client.live) text('invite-scope', 'The invitation appears in the recipient’s CoolLamp account. It stays there until they accept or you cancel it.');
  function setBusy(value) {
    busy = value;
    for (const control of $('people-access').querySelectorAll('button,input')) control.disabled = value;
  }

  function renderLampChoices(view) {
    const section = $('invite-lamp-access');
    section.hidden = !scopedInvites();
    if (section.hidden) return;
    const choices = $('invite-lamp-list');
    const devices = view?.viewer.role === 'owner' ? view.devices : [];
    const home = view?.home.id;
    const signature = JSON.stringify(devices.map(device => [device.id, device.name, device.room]));
    if (inviteHome !== home || inviteInventory !== signature) {
      const checked = new Set(inviteHome === home
        ? Array.from(choices.querySelectorAll('input:checked'), input => input.value) : []);
      if (inviteHome !== home) $('invite-selected-lamps').checked = true;
      inviteHome = home;
      inviteInventory = signature;
      choices.replaceChildren(...devices.map(device => {
        const row = document.createElement('label');
        const choice = document.createElement('input');
        choice.type = 'checkbox';
        choice.value = device.id;
        choice.checked = checked.has(device.id);
        choice.disabled = busy;
        row.append(choice, [device.name, device.room].filter(Boolean).join(' · '));
        return row;
      }));
      if (!devices.length) {
        const hint = document.createElement('p');
        hint.className = 'secondary-copy';
        hint.textContent = 'No lamps in this Home yet. You can allow access to lamps added later.';
        choices.append(hint);
      }
    }
    choices.hidden = $('invite-all-lamps').checked;
  }

  function syncDirectory() {
    const view = client.view;
    const personal = personalHome();
    if (client.live) {
      const scope = personal ? 'personal' : view && [view.home.id, view.viewer.installationId, view.viewer.role].join('.');
      if (scope !== currentScope) {
        currentScope = scope;
        navigation.cancelLocalWork();
        onScopeChange?.();
      }
      directory.selectLocalHome(client.localScope, { personal });
    }
    directory.setSharedDevices(client.directoryDevices(), {
      hideLegacy: Boolean(view),
      hidePersonal: !personal && view?.viewer.role !== 'owner'
    });
  }

  function renderGroups() {
    const groups = client.view?.groups || [];
    const list = $('home-shared-groups');
    list.replaceChildren(...groups.map(group => {
      const card = document.createElement('section');
      const title = document.createElement('h2');
      const copy = document.createElement('p');
      card.className = 'group-favorite';
      title.textContent = group.name;
      copy.className = 'secondary-copy'; copy.textContent = `${group.members.length} ${group.members.length === 1 ? 'device' : 'devices'} · ${group.room || 'Home group'}`;
      card.append(title, copy); return card;
    }));
    list.hidden = !groups.length;
  }

  function renderPeople() {
    const { session, view, signedIn, cachedView } = client.state;
    const emailPending = client.staging && session?.account?.emailVerified === false;
    $('open-people-access').hidden = personalHome();
    const pendingLampOffers = lamps?.memberOffers().filter(offer => offer.state === 'held').length ?? 0;
    $('open-lamp-offers').hidden = !pendingLampOffers;
    text('open-lamp-offers', pendingLampOffers === 1 ? '1 lamp invitation' : `${pendingLampOffers} lamp invitations`);
    $('home-saved-view').hidden = !cachedView;
    const sessions = session?.sessions || [];
    $('active-sessions').hidden = !sessions.length;
    $('session-list').replaceChildren(...sessions.map(entry => {
      const row = document.createElement('li');
      const label = entry.displayName + ' · ' + new Date(entry.issuedAt).toLocaleString();
      row.textContent = label + (entry.current ? ' · Current session' : '');
      if (!entry.current) row.append(button('End session', () => {
        if (confirm('End the session for ' + label + '?')) {
          return action('Ending session…', () => client.endSession(entry.id), 'Session ended.');
        }
      }));
      return row;
    }));
    $('people-signed-in').hidden = !signedIn;
    deleteButton.hidden = !signedIn || !session?.features?.accountDeletion;
    if (deletionIdentity && deletionIdentity.token !== client.token && deleteDialog.open) deleteDialog.close();
    $('people-home-content').hidden = !view;
    $('people-no-home').hidden = !signedIn || Boolean(view) || emailPending || Boolean(session?.pendingInvitations?.length);
    text('people-account', session?.account ? `${session.account.displayName} · ${session.account.email}` : '');
    text('people-home-name', view?.home.name || '');
    $('people-home-name').hidden = !view;
    $('invite-panel').hidden = !view?.viewer.canManagePeople || emailPending;
    renderLampChoices(view);
    $('connect-current-home').hidden = client.live || !view || cachedView || view.viewer.role !== 'owner' || view.devices.length > 0;

    const pending = session?.pendingInvitations || [];
    $('pending-invitations').hidden = !pending.length;
    $('pending-invitation-list').replaceChildren(...pending.map(invitation => {
      const row = document.createElement('li');
      const copy = document.createElement('div');
      const title = document.createElement('strong');
      const detail = document.createElement('p');
      title.textContent = `${invitation.inviterName} invited you to ${invitation.homeName}`;
      detail.className = 'secondary-copy';
      detail.textContent = ['Member', lampAccessLabel(invitation.lampAccess),
        invitation.expiresAt && `Expires ${new Date(invitation.expiresAt).toLocaleDateString()}`].filter(Boolean).join(' · ');
      copy.append(title, detail);
      row.append(copy, button(`Join ${invitation.homeName}`, () => accept(invitation), 'primary-button'));
      return row;
    }));

    $('people-list').replaceChildren(...(view?.people || []).map(person => {
      const row = document.createElement('li');
      const heading = document.createElement('div');
      const name = document.createElement('strong');
      const role = document.createElement('p');
      name.textContent = person.displayName; role.className = 'secondary-copy';
      role.textContent = person.role === 'owner' ? 'Owner' : person.role === 'admin' ? 'Administrator'
        : ['Member', lampAccessLabel(person.lampAccess)].filter(Boolean).join(' · ');
      heading.append(name, role); row.append(heading);
      for (const phone of person.phones) {
        const phoneRow = document.createElement('div'); phoneRow.className = 'phone-access-row';
        const label = document.createElement('span'); label.textContent = `${phone.displayName}${phone.isThisPhone ? ' · This phone' : ''}`;
        phoneRow.append(label);
        if (view.viewer.canManagePeople && !phone.isThisPhone && phone.status === 'active') phoneRow.append(button('Remove this phone', () => revokePhone(phone, person)));
        row.append(phoneRow);
      }
      if (view.viewer.canManagePeople && person.role !== 'owner' && person.status === 'active') row.append(button(`Remove ${person.displayName}’s access`, () => revokePerson(person), 'secondary-button danger-button'));
      return row;
    }));

    $('people-invitation-list').replaceChildren(...(view?.invitations || []).map(invitation => {
      const row = document.createElement('li');
      const recipient = [invitation.displayName, invitation.recipientHint].filter(Boolean).join(' · ');
      row.textContent = [recipient, lampAccessLabel(invitation.lampAccess),
        invitation.expiresAt ? `Expires ${new Date(invitation.expiresAt).toLocaleDateString()}` : 'Pending acceptance'].filter(Boolean).join(' · ');
      if (client.protectedApi) row.append(button('Cancel invitation', () => {
        if (confirm('Cancel the invitation for ' + recipient + '?')) {
          return action('Cancelling…', () => withRecentSignIn('Confirm your sign-in to cancel the invitation.',
            () => client.cancelInvite(invitation.id)), 'Invitation cancelled.');
        }
      }));
      return row;
    }));
    $('people-invitations').hidden = !view?.invitations.length;
    syncDirectory(); renderGroups(); lamps?.render();
  }

  async function action(message, operation, success, feedback = 'people-feedback') {
    if (busy) return;
    text(feedback === 'people-feedback' ? 'lamp-access-feedback' : 'people-feedback', '');
    text(feedback, message);
    setBusy(true);
    try {
      const result = await operation();
      const pending = result?.targetPropagation?.some(item=>item.status==='removal-pending');
      const message = pending ? 'Home access removed. Finish removal near the affected lamps to stop local control.' :
        (typeof success === 'function' ? success(result) : success) || 'Done.';
      try { await lamps?.refresh(); }
      catch { renderPeople(); text(feedback, message+' Refresh access to check lamp permissions.'); return; }
      renderPeople(); text(feedback, message);
    }
    catch (error) { text(feedback, (error.message || 'That didn’t work.') + (client.pendingChange ? ' Go to Home to check the pending change.' : '')); }
    finally { setBusy(false); }
  }

  async function withRecentSignIn(purpose, operation) {
    const token = client.token;
    const home = client.homeId;
    try { return await operation(); }
    catch (error) {
      if (error.code !== 'sign-in-required' || !scopedInvites() || !confirmAccess || client.pendingChange)
        throw error;
      if (!await confirmAccess(purpose)) throw Error('Invitation unchanged.');
      if (token !== client.token || home !== client.homeId) throw Error('The selected Home changed.');
      return operation();
    }
  }

  function accept(invitation) {
    const joined = `This phone joined ${invitation.homeName}.`;
    return action(`Joining ${invitation.homeName}…`, async () => {
      const lampRecipient = invitation.lampAccess && client.sharedLamps
        ? await client.sharedLamps.crypto.recipient() : undefined;
      const result = await withRecentSignIn(`Confirm your sign-in to join ${invitation.homeName}.`,
        () => client.accept(invitation.id, lampRecipient));
      if (!client.sharedLamps) return result;
      try {
        await lamps.prepare();
        return result;
      } catch {
        return { ...result, phonePreparationPending: true };
      }
    }, result => invitation.lampAccess ? `${joined} Shared lamps connect automatically. This can take a short while.` :
      result?.phonePreparationPending ? `${joined} Tap Prepare phone under Lamp access to finish.` : joined);
  }
  function revokePhone(phone, person) {
    if (!confirm(`Remove ${phone.displayName} from ${client.view.home.name}? ${person.displayName}’s other phones will keep access.`)) return;
    return action('Removing this phone…', () => client.revokePhone(phone.id), `${phone.displayName} no longer has access.`);
  }
  function revokePerson(person) {
    if (!confirm(`Remove ${person.displayName}’s access to ${client.view.home.name} from every phone?`)) return;
    return action(`Removing ${person.displayName}’s access…`, () => client.revokePerson(person.id), `${person.displayName}’s access was removed.`);
  }

  const reload = () => action('Refreshing access…', () => client.refresh(), 'Access refreshed.');
  $('refresh-people').onclick = reload;
  $('open-people-access').onclick = () => {
    navigation.show('people-access'); renderPeople();
    if (client.protectedApi && client.state.signedIn) return reload();
  };
  $('open-lamp-offers').onclick = () => $('open-people-access').click();
  $('people-settings').onclick = () => navigation.show('settings');
  $('people-sign-out').onclick = () => action('Signing out…', async () => {
    let message;
    try {
      const { confirmed } = await client.signOut();
      message = confirmed ? 'Signed out.' : 'Signed out on this phone. Server sign-out is unconfirmed. Sign in and check Signed-in sessions under People & access.';
    } catch {
      message = 'Could not confirm that the saved sign-in was cleared. Check your sessions before leaving this phone.';
    }
    if (!client.state.signedIn) onSignedOut?.(message);
  }, '');
  deleteButton.onclick = () => {
    const account = client.session?.account;
    if (busy || deleteButton.hidden || !account?.id || !client.token) return;
    deletionIdentity = { id: account.id, token: client.token };
    text('people-feedback', '');
    text('delete-account-identity', [account.displayName, account.email].filter(Boolean).join(' · '));
    deleteDialog.showModal();
    $('delete-account-cancel').focus();
  };
  const closeDeletion = () => {
    deletionIdentity = null;
    if (deleteDialog.open) deleteDialog.close();
  };
  $('delete-account-cancel').onclick = closeDeletion;
  deleteDialog.addEventListener('cancel', event => {
    event.preventDefault();
    closeDeletion();
  });
  $('delete-account-confirm').onclick = async () => {
    const confirmed = deletionIdentity;
    if (busy || !confirmed) return;
    closeDeletion();
    const sameAccount = () => client.token === confirmed.token && client.session?.account?.id === confirmed.id;
    if (!sameAccount()) return text('people-feedback', 'Your sign-in changed. Reopen Delete account to continue.');
    setBusy(true);
    text('people-feedback', 'Deleting your account…');
    try {
      let result;
      try { result = await client.deleteAccount(); }
      catch (error) {
        if (error.code !== 'sign-in-required' || !confirmAccess || !sameAccount()) throw error;
        const reauthenticated = await confirmAccess('Confirm your sign-in to delete your CoolLamp account. If you signed up with a provider and do not have a passkey, sign out and back in with that provider, then try again.');
        if (!reauthenticated || !sameAccount()) {
          text('people-feedback', 'Account deletion canceled.');
          return;
        }
        result = await client.deleteAccount();
      }
      let message = 'CoolLamp account deleted.';
      if (result.appleRevocation === 'manual-required') {
        message += ' To disconnect Sign in with Apple, open Settings, tap your name, then Sign in with Apple. Choose CoolLamp and tap Stop Using.';
      }
      if (!result.localCleared) message += ' Reopen CoolLamp to clear the saved sign-in on this phone.';
      if (!client.state.signedIn) onSignedOut?.(message);
    } catch (error) {
      const message = error.message || 'Couldn’t delete your account.';
      if (!client.state.signedIn) onSignedOut?.(message);
      else text('people-feedback', message);
    } finally {
      renderPeople();
      setBusy(false);
    }
  };
  $('invite-lamp-access').onchange = () => { $('invite-lamp-list').hidden = $('invite-all-lamps').checked; };
  $('invite-form').onsubmit = event => {
    event.preventDefault();
    const recipient = $('invite-email').value.trim();
    const name = $('invite-name').value;
    const view = client.view;
    if (!view?.viewer.canManagePeople) return;
    let lampAccess;
    if (scopedInvites()) {
      if ($('invite-all-lamps').checked) lampAccess = { mode: 'all' };
      else {
        const deviceIds = Array.from($('invite-lamp-list').querySelectorAll('input:checked'), input => input.value);
        if (!deviceIds.length) return text('people-feedback', 'Choose at least one lamp or allow all lamps.');
        lampAccess = { mode: 'selected', deviceIds };
      }
    }
    const summary = lampAccessLabel(lampAccess);
    if (client.protectedApi && !confirm(`Invite ${recipient} to ${view.home.name}?${summary ? '\n\n' + summary : ''}`)) return;
    return action('Creating invitation…', () => withRecentSignIn(`Confirm your sign-in to invite someone to ${view.home.name}.`,
      () => client.invite(recipient, name, lampAccess)), 'Invitation available in their CoolLamp account.');
  };
  $('connect-current-home').onclick = () => {
    const payload = existingHomePayload(directory.rows);
    if (!payload.devices.length) return text('people-feedback', 'No existing devices are available to connect.');
    return action('Checking your current lights…', () => client.migrateExisting(payload), 'Primary home is connected in the development service. Your existing local controls were not changed.');
  };

  async function synchronizeLampOffers() {
    const view = client.view;
    if (!client.sharedLamps || !view || client.cachedView ||
        document.visibilityState === 'hidden' || busy || synchronizingOffers) return;
    if (view.viewer.role === 'owner' && !scopedInvites()) return;
    if (view.viewer.role !== 'owner' && view.viewer.role !== 'member') return;
    synchronizingOffers = true;
    try {
      if (view.viewer.role === 'owner') {
        if (await client.sharedLamps.processAutomatic()) {
          await lamps.refresh();
          renderPeople();
        }
        return;
      }
      if (lamps.needsPreparation()) {
        await lamps.prepare();
        renderPeople();
      }
      if (await lamps.refreshMemberOffers()) renderPeople();
      if (lamps.memberOffers().some(offer => offer.state === 'accepted') &&
          await client.sharedLamps.receive({ durableOnly: true })) {
        await lamps.refreshMemberOffers();
        renderPeople();
      }
    } catch { /* The accepted offer remains available when the lamp reconnects. */ }
    finally { synchronizingOffers = false; }
  }

  if (lamps && client.sharedLamps) {
    setInterval(() => void synchronizeLampOffers(), 12000);
    document.addEventListener('visibilitychange', () => void synchronizeLampOffers());
  }
  client.subscribe(renderPeople);
  renderPeople();
  return { render: renderPeople };
}
