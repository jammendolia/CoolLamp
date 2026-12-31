import assert from 'node:assert/strict';
import test from 'node:test';
import { lampAccessView } from '../src/lamp-access-view.js';

test('accepting a share claims readiness only for the lamp whose access is verified', async t => {
  const fields = {
    'lamp-access': {},
    'lamp-access-list': { replaceChildren() {}, append() {} },
    'lamp-access-help': {}
  };
  const previous = globalThis.document;
  globalThis.document = {
    getElementById: id => fields[id],
    createElement: () => ({ append() {} })
  };
  t.after(() => { globalThis.document = previous; });
  const devices = [
    { id: '110010000002', name: 'Lamp A', grantPhone: '11111111111111111111111111111111' },
    { id: '130010000002', name: 'Lamp B', grantPhone: null }
  ];
  const client = {
    view: { home: { id: 'home' }, viewer: { role: 'member', installationId: 'installation' }, devices },
    sharedLamps: { receive: async () => true },
    device: id => devices.find(device => device.id === id),
    lampOffers: async () => [{ deliveryId: 'share-b', deviceId: devices[1].id, lampName: 'Lamp B', state: 'held' }],
    async acceptLampOffer(id) { assert.equal(id, 'share-b'); }
  };
  let accept;
  const view = lampAccessView({
    client,
    button(label, click) { if (label === 'Accept invitation') accept = click; },
    async action(_label, operation, message) { return message(await operation()); }
  });
  await view.refreshMemberOffers();
  view.render();
  assert.equal(await accept(), 'Invitation accepted. CoolLamp will connect when it can reach the lamp.');
  devices[1].grantPhone = '22222222222222222222222222222222';
  assert.equal(await accept(), 'Lamp B is ready to control.');
});
