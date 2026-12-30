export const privateUpdateAsset = './private-update/CoolLamp.ino.bin';

const versionFormat = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;
const profiles = new Map([
  ['esp32c3/dual-ota-2031616', { chipId: 5, slotBytes: 2031616 }],
  ['esp32s3/heltec-superlamp-dual-ota-2097152', { chipId: 9, slotBytes: 2097152 }]
]);

function versionParts(version) {
  if (typeof version !== 'string' || !versionFormat.test(version)) return null;
  const parts = version.split('.').map(Number);
  return parts.every(part => part <= 65535) ? parts : null;
}

function invalidPackage() {
  return Object.assign(new Error('The packaged update does not match its release information.'), { code: 'artifact' });
}

export function privateUpdatePackage(offer) {
  const { deviceId, fromVersion, version, size, sha256, manifest, assetUrl } = offer ?? {};
  const fields = typeof manifest === 'string' ? manifest.split('\n') : [];
  const [tag, manifestVersion, chip, layout, length, digest] = fields;
  const profile = profiles.get(`${chip}/${layout}`);
  const before = versionParts(fromVersion);
  const after = versionParts(version);
  const changed = before && after ? after.findIndex((part, index) => part !== before[index]) : -1;
  if (typeof deviceId !== 'string' || !/^[0-9a-f]{12}$/.test(deviceId) || changed < 0 || after[changed] < before[changed] ||
      fields.length !== 7 || fields[6] !== '' || tag !== 'COOLLAMP-OTA-1' || manifestVersion !== version ||
      !profile || !Number.isInteger(size) || size < 288 || size > profile.slotBytes || length !== String(size) ||
      typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || digest !== sha256 || assetUrl !== privateUpdateAsset) {
    throw invalidPackage();
  }
  return Object.freeze({ deviceId, fromVersion, version, size, sha256, manifest, assetUrl, chipId: profile.chipId });
}

export function assertPrivateImageHeader(bytes, chipId) {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 288 || bytes[0] !== 0xe9 || header.getUint16(12, true) !== chipId ||
      header.getUint32(32, true) !== 0xabcd5432) {
    throw Object.assign(new Error('The packaged firmware targets a different controller.'), { code: 'artifact' });
  }
}
