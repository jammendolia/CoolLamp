export function lampAccessView({ client, button, action }) {
  const panel = document.getElementById('lamp-access');
  const list = document.getElementById('lamp-access-list');
  const help = document.getElementById('lamp-access-help');
  const sharing = client.sharedLamps;
  let work, workView, preparedInstallation;
  let offers = [], offersScope;

  function memberScope() {
    const view = client.view;
    if (!sharing || client.cachedView || view?.viewer.role !== 'member') return null;
    return `${view.home.id}.${view.viewer.installationId}`;
  }

  function memberOffers() {
    return offersScope && offersScope === memberScope() ? offers : [];
  }

  async function refreshMemberOffers() {
    const scope = memberScope();
    if (!scope) return false;
    const current = await client.lampOffers();
    if (!Array.isArray(current)) throw Error('Could not read lamp invitations.');
    if (scope !== memberScope()) return false;
    const changed = scope !== offersScope || JSON.stringify(current) !== JSON.stringify(offers);
    offersScope = scope;
    offers = current;
    return changed;
  }

  async function prepare() {
    const installationId = client.view?.viewer.installationId;
    await sharing.prepare();
    preparedInstallation = installationId;
  }

  async function refresh() {
    const view = client.view;
    work = workView = null;
    if (memberScope()) {
      await refreshMemberOffers();
      return;
    }
    if (sharing && client.lampMigration && view?.viewer.role === 'owner' && !client.cachedView) {
      const result = await client.lampWork();
      if (view === client.view) {
        work = result;
        workView = view;
      }
    }
  }
  function add(label, title, click) {
    const item = document.createElement('li');
    item.textContent = label;
    if (title) item.append(button(title, click));
    list.append(item);
  }
  function render() {
    const view = client.view;
    const owner = view?.viewer.role === 'owner';
    panel.hidden = !view || client.cachedView || !(owner ? client.lampMigration : sharing);
    list.replaceChildren();
    if (panel.hidden) return;
    if (!owner) {
      const automatic = Boolean(view.viewer.lampAccess);
      help.textContent = automatic
        ? 'Shared lamps connect automatically. Keep your phone on the lamp’s Wi-Fi.'
        : 'Accept an invitation, then keep your phone on the lamp’s Wi-Fi. CoolLamp connects automatically when it can reach the lamp.';
      if (automatic && view.viewer.installationId !== preparedInstallation) add('Preparing this phone');
      else if (view.viewer.installationId === preparedInstallation) add('This iPhone is ready');
      else add('This iPhone', 'Prepare phone', () =>
        action('Preparing this phone…', prepare, 'Ready. Ask the owner to refresh access.'),
      );
      for (const offer of memberOffers()) {
        if (offer.state === 'held') {
          add(offer.lampName, 'Accept invitation', () => action(`Accepting ${offer.lampName}…`, async () => {
            const scope = memberScope();
            if (!scope) return { verified: false };
            await client.acceptLampOffer(offer.deliveryId);
            if (scope !== memberScope()) return { verified: false };
            try {
              const received = await sharing.receive({ durableOnly: true, deliveryId: offer.deliveryId });
              return { verified: Boolean(received && scope === memberScope() && client.device(offer.deviceId)?.grantPhone) };
            } catch { return { verified: false }; }
          }, result => result.verified ? `${offer.lampName} is ready to control.` :
            'Invitation accepted. CoolLamp will connect when it can reach the lamp.'));
        } else add(`${offer.lampName} · Waiting to connect`);
      }
      if (!automatic && !memberOffers().length && view.devices.some(lamp => !lamp.grantPhone)) {
        add('Earlier shares', 'Check for earlier shares', () =>
          action('Checking lamps on Wi-Fi…', () => sharing.receive(), 'Lamp access verified.'),
        );
      }
      for (const lamp of view.devices) {
        add(lamp.name + (lamp.grantPhone ? ' · Access verified' : ' · Waiting for access'));
      }
      return;
    }
    help.textContent =
      'Connect saved lamps one at a time. To share a lamp or finish removing access, bring this phone near the lamp with Bluetooth on.';
    const candidates = client.lampMigration.candidates();
    if (!candidates.length && !view.devices.length) {
      help.textContent =
        'No saved lamps in this app. Add a lamp from Devices, then return here to connect it to this Home. Other previews keep their own records.';
    }
    for (const row of candidates) {
      const label = [row.name, row.room, row.id.slice(-6)].filter(Boolean).join(' · ');
      add(label, 'Connect lamp', () => {
        if (
          !confirm(
            'Connect ' +
              label +
              ' to ' +
              view.home.name +
              '? Members will see its name, room and style. Control requires a separate invitation.',
          )
        )
          return;
        return action(
          'Verifying ' + row.name + '…',
          () => client.lampMigration.connect(row.id),
          'Lamp connected.',
        );
      });
    }
    if (!sharing || workView !== view) return;
    function administer(device, phone, person, job) {
      const detail = device.name + ' · ' + person + ' · ' + phone.displayName;
      if (job?.state === 'verified') return add(detail + ' · Access verified');
      if (job?.automatic && job.state === 'ready')
        return add(detail + ' · Waiting for the lamp to connect');
      if (job?.state === 'held') {
        return add(detail + ' · Invitation pending', 'Cancel invitation', () => {
          if (!confirm(`Cancel the invitation to ${device.name} for ${person}?`)) return;
          return action('Canceling invitation…', () => client.cancelLampOffer(job.binding.deliveryId), 'Invitation canceled.');
        });
      }
      if (job?.state === 'sealed')
        return add(detail + (job.binding.expiresAt === null ? ' · Accepted. Waiting for the lamp.' : ' · Waiting for the phone.'));
      const cleanup = ['setup-expired', 'offer-canceled'].includes(job?.removalReason);
      const removalCopy = cleanup ? {
        button: 'Clear setup attempt',
        prompt: `Clear the incomplete setup on ${device.name}? This keeps the person in your Home.`,
        progress: 'Clearing the setup attempt…',
        success: 'Setup attempt cleared. The person is still in your Home.',
      } : {
        button: 'Finish removal',
        prompt: `Remove this phone from ${device.name} now?`,
        progress: 'Removing access at the lamp…',
        success: 'Lamp removal confirmed.',
      };
      const copy = job?.state === 'remove' ? removalCopy : {
        button: job ? 'Resume sharing' : 'Share lamp',
        prompt: `Share ${device.name} with ${person} on ${phone.displayName}?`,
        progress: 'Preparing lamp access…',
        success: !job || job.binding.expiresAt === null ? 'Invitation sent. It stays open until accepted or canceled.' :
          'Invitation ready. Open People & access on the other phone to finish.',
      };
      add(detail, copy.button, () => {
        if (!confirm(copy.prompt)) return;
        return action(
          copy.progress,
          () => sharing.administer(device.id, phone.id, job),
          copy.success,
        );
      });
    }
    for (const job of work.deliveries.filter((j) => j.state === 'remove')) {
      const device = client.device(job.binding.deviceId);
      if (device)
        administer(
          device,
          { id: job.binding.installationId, displayName: 'Phone ' + job.binding.installationId.slice(-6) },
          job.removalReason === 'offer-canceled' ? 'Invitation canceled' :
            job.removalReason === 'setup-expired' ? 'Lamp setup expired' : 'Removal pending',
          job,
        );
    }
    for (const person of view.people.filter((p) => p.role === 'member')) {
      for (const phone of person.phones.filter((p) => p.status === 'active')) {
        if (!work.readyPhones.includes(phone.id)) {
          add(person.displayName + ' · ' + phone.displayName + ' · Waiting for phone setup');
          continue;
        }
        for (const device of view.devices) {
          const job = work.deliveries.find(
            (j) => j.binding.deviceId === device.id && j.binding.installationId === phone.id,
          );
          if (person.lampAccess?.mode === 'selected' && !person.lampAccess.deviceIds.includes(device.id)) continue;
          if (!job && person.lampAccess) {
            add(`${device.name} · ${person.displayName} · Waiting to connect`);
            continue;
          }
          if (job?.state !== 'remove') administer(device, phone, person.displayName, job);
        }
      }
    }
  }
  return { render, refresh, prepare, memberOffers, refreshMemberOffers,
    needsPreparation: () => client.view?.viewer.installationId !== preparedInstallation };
}
