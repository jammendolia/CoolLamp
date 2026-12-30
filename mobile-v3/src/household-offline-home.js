import { liveHomeApi, stagingHomeApi } from './home-api-endpoint.js';

const homeId = /^(?!0{32}$)[a-f0-9]{32}$/;
const deviceId = /^[a-f0-9]{12}$/;
const label = value => typeof value === 'string' && value.length <= 96 ? value : '';

function project(view, installationId) {
  if (!homeId.test(view?.home?.id || '') || !homeId.test(installationId || '') ||
      view.viewer?.installationId !== installationId || !['owner', 'admin', 'member', 'guest'].includes(view.viewer?.role) ||
      !Array.isArray(view.devices) || !Array.isArray(view.groups)) return null;
  const devices = view.devices.slice(0, 64).flatMap(device => deviceId.test(device?.id || '') ? [{
    id: device.id, name: label(device.name) || 'Cool Device', room: label(device.room),
    kind: label(device.kind), style: label(device.style), online: false
  }] : []);
  const known = new Set(devices.map(device => device.id));
  const groups = view.groups.slice(0, 32).flatMap(group => homeId.test(group?.id || '') &&
    known.has(group.leaderDeviceId) && Array.isArray(group.members) ? [{
      id: group.id, leaderDeviceId: group.leaderDeviceId, name: label(group.name), room: label(group.room),
      members: [...new Set(group.members.filter(id => known.has(id)))]
    }] : []);
  return {
    home: { id: view.home.id, name: label(view.home.name) },
    viewer: { installationId, role: view.viewer.role, canManagePeople: false },
    devices, groups, people: [], invitations: []
  };
}

// The retained view contains display labels and scope. Local devices still
// authorize every request through the phone's existing direct connection.
export class OfflineHouseholdView {
  constructor({ credential, identity, origin }) {
    Object.assign(this, { credential, identity, origin });
    this.cacheKey = origin === liveHomeApi ? 'coollamp-live-home-local-display-v1'
      : origin === stagingHomeApi ? 'coollamp-staging-home-local-display-v1' : 'coollamp-home-local-display-v1';
  }

  async read() {
    const installation = await this.identity.ensure();
    const value = (await this.credential({ id: this.cacheKey }))?.value;
    if (!value || value.length > 32768) return null;
    const saved = JSON.parse(value);
    return saved?.version === 1 && saved.origin === this.origin ? project(saved.view, installation.id) : null;
  }

  async write(view) {
    if (!view) {
      await this.credential({ id: this.cacheKey, value: '' });
      return;
    }
    const installation = await this.identity.ensure();
    const snapshot = project(view, installation.id);
    const value = JSON.stringify({ version: 1, origin: this.origin, view: snapshot });
    await this.credential({ id: this.cacheKey, value: snapshot && value.length <= 32768 ? value : '' });
  }
}
