import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { lampAddress } from '../mobile/src/lamps.js';
import { assertPrivateImageHeader, privateUpdateAsset, privateUpdatePackage } from './src/private-update-package.js';

const homeImportFile = process.env.COOLLAMP_PREVIEW_HOME_FILE;
const householdServiceUrl = process.env.COOLLAMP_HOUSEHOLD_SERVICE_URL || 'http://127.0.0.1:4317';
const homeDevices = homeImportFile ? JSON.parse(readFileSync(homeImportFile, 'utf8')) : [];
if (!Array.isArray(homeDevices)) throw new Error('The Preview home import must be a list of devices.');

function readPreviewGroup(file) {
  if (!file) return null;
  const input = JSON.parse(readFileSync(file, 'utf8'));
  const isId = value => typeof value === 'string' && /^[a-f0-9]{12}$/.test(value);
  if (!isId(input?.leaderId) || !Array.isArray(input.removals) || input.removals.length > 32) {
    throw new Error('The Preview group import must identify a leader and list its saved places.');
  }
  const ids = new Set([input.leaderId]);
  const removals = input.removals.map(candidate => {
    if (!isId(candidate?.id) || ids.has(candidate.id) || typeof candidate.name !== 'string' ||
        !candidate.name.trim() || candidate.name.length > 96 || typeof candidate.address !== 'string') {
      throw new Error('Each saved place needs a unique lamp ID, name, and local address.');
    }
    ids.add(candidate.id);
    const address = new URL(lampAddress(candidate.address)).hostname;
    return { id: candidate.id, name: candidate.name, address };
  });
  return { leaderId: input.leaderId, removals };
}

const previewGroup = readPreviewGroup(process.env.COOLLAMP_PREVIEW_GROUP_FILE);

const privateUpdateFile = process.env.COOLLAMP_PREVIEW_PRIVATE_UPDATE_FILE;
let privateUpdate = null;
let privateImage;
if (privateUpdateFile) {
  privateUpdate = privateUpdatePackage(JSON.parse(readFileSync(privateUpdateFile, 'utf8')));
  privateImage = readFileSync(resolve(dirname(privateUpdateFile), 'CoolLamp.ino.bin'));
  if (privateImage.length !== privateUpdate.size || createHash('sha256').update(privateImage).digest('hex') !== privateUpdate.sha256) {
    throw new Error('The private Preview image does not match its release information.');
  }
  assertPrivateImageHeader(privateImage, privateUpdate.chipId);
}

export default {
  base: './',
  define: {
    __COOLLAMP_PREVIEW_HOME__: JSON.stringify(homeDevices),
    __COOLLAMP_PREVIEW_GROUP__: JSON.stringify(previewGroup),
    __COOLLAMP_PREVIEW_PRIVATE_UPDATE__: JSON.stringify(privateUpdate),
    __COOLLAMP_HOUSEHOLD_SERVICE_URL__: JSON.stringify(householdServiceUrl)
  },
  plugins: privateUpdate ? [{
    name: 'coollamp-private-preview-update',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: privateUpdateAsset.slice(2), source: privateImage });
    }
  }] : [],
  resolve: {
    alias: {
      '@capacitor/core': fileURLToPath(new URL('../mobile/node_modules/@capacitor/core/dist/index.js', import.meta.url)),
      '@capacitor-community/bluetooth-le': fileURLToPath(new URL('../mobile/node_modules/@capacitor-community/bluetooth-le/dist/esm/index.js', import.meta.url))
    }
  }
};
