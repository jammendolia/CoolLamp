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

export function mountPeopleAccess({ client, directory, navigation }) {
  let busy = false;

  function setBusy(value, message = '') {
    busy = value;
    for (const control of $('people-access').querySelectorAll('button,input')) control.disabled = value;
    text('people-feedback', message);
  }

  function syncDirectory() {
    const view = client.view;
    directory.setSharedDevices(client.directoryDevices(), { hidePersonal: view?.viewer.role === 'member' });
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
    const { session, view, signedIn } = client.state;
    $('people-sign-in').hidden = signedIn;
    $('people-signed-in').hidden = !signedIn;
    $('people-home-content').hidden = !view;
    $('people-no-home').hidden = !signedIn || Boolean(view) || Boolean(session?.pendingInvitations?.length);
    text('people-account', session?.account ? `${session.account.displayName} · ${session.account.email}` : '');
    text('people-home-name', view?.home.name || '');
    $('people-home-name').hidden = !view;
    $('invite-panel').hidden = !view?.viewer.canManagePeople;
    $('connect-current-home').hidden = !view || view.viewer.role !== 'owner' || view.devices.length > 0;

    const pending = session?.pendingInvitations || [];
    $('pending-invitations').hidden = !pending.length;
    $('pending-invitation-list').replaceChildren(...pending.map(invitation => {
      const row = document.createElement('li');
      const copy = document.createElement('div');
      const title = document.createElement('strong');
      const detail = document.createElement('p');
      title.textContent = `${invitation.inviterName} invited you to ${invitation.homeName}`;
      detail.className = 'secondary-copy'; detail.textContent = `Member · Expires ${new Date(invitation.expiresAt).toLocaleDateString()}`;
      copy.append(title, detail);
      row.append(copy, button(`Join ${invitation.homeName}`, () => accept(invitation), 'primary-button'));
      return row;
    }));

    $('people-list').replaceChildren(...(view?.people || []).map(person => {
      const row = document.createElement('li');
      const heading = document.createElement('div');
      const name = document.createElement('strong');
      const role = document.createElement('p');
      name.textContent = person.displayName; role.className = 'secondary-copy'; role.textContent = person.role === 'owner' ? 'Owner' : person.role === 'admin' ? 'Administrator' : 'Member';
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
      row.textContent = `${invitation.displayName} · Invitation sent · Expires ${new Date(invitation.expiresAt).toLocaleDateString()}`;
      return row;
    }));
    $('people-invitations').hidden = !view?.invitations.length;
    syncDirectory(); renderGroups();
  }

  async function action(message, operation, success) {
    if (busy) return;
    setBusy(true, message);
    try { await operation(); renderPeople(); text('people-feedback', success || 'Done.'); }
    catch (error) { text('people-feedback', error.message || 'That didn’t work.'); }
    finally { setBusy(false, $('people-feedback').textContent); }
  }

  function accept(invitation) {
    return action(`Joining ${invitation.homeName}…`, () => client.accept(invitation.id), `This phone can now use ${invitation.homeName}.`);
  }
  function revokePhone(phone, person) {
    if (!confirm(`Remove ${phone.displayName} from ${client.view.home.name}? ${person.displayName}’s other phones will keep access.`)) return;
    return action('Removing this phone…', () => client.revokePhone(phone.id), `${phone.displayName} no longer has access.`);
  }
  function revokePerson(person) {
    if (!confirm(`Remove ${person.displayName}’s access to ${client.view.home.name} from every phone?`)) return;
    return action(`Removing ${person.displayName}’s access…`, () => client.revokePerson(person.id), `${person.displayName}’s access was removed.`);
  }

  $('open-settings').onclick = () => navigation.show('settings');
  $('settings-home').onclick = () => navigation.show('home');
  $('open-people-access').onclick = () => { navigation.show('people-access'); renderPeople(); };
  $('people-settings').onclick = () => navigation.show('settings');
  $('people-sign-in-form').onsubmit = event => {
    event.preventDefault();
    return action('Signing in…', () => client.signIn({ email: $('people-email').value, displayName: $('people-name').value }), 'Signed in.');
  };
  $('people-sign-out').onclick = () => action('Signing out…', () => client.signOut(), 'Signed out.');
  $('invite-form').onsubmit = event => {
    event.preventDefault();
    return action('Sending invitation…', () => client.invite($('invite-email').value, $('invite-name').value), 'Invitation sent.');
  };
  $('connect-current-home').onclick = () => {
    const payload = existingHomePayload(directory.rows);
    if (!payload.devices.length) return text('people-feedback', 'No existing devices are available to connect.');
    return action('Checking your current lights…', () => client.migrateExisting(payload), 'Primary home is connected in the development service. Your existing local controls were not changed.');
  };

  client.subscribe(renderPeople);
  void client.restore().then(renderPeople).catch(error => text('people-feedback', error.message));
  renderPeople();
  return { render: renderPeople };
}
