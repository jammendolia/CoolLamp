import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { lampAddress } from '../mobile/src/lamps.js';
import { assertPrivateImageHeader, privateUpdateAsset, privateUpdatePackage } from './src/private-update-package.js';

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

export default function configure({ mode } = {}) {
  const iosRelease = mode === 'ios-release';
  const permissionBasedDiscovery = mode === 'first-lamp-test';
  const deviceTest = mode === 'device-test' || permissionBasedDiscovery;
  const {
    COOLLAMP_PREVIEW_HOME_FILE: homeImportFile,
    COOLLAMP_PREVIEW_GROUP_FILE: groupImportFile,
    COOLLAMP_PREVIEW_PRIVATE_UPDATE_FILE: privateUpdateFile,
    COOLLAMP_HOUSEHOLD_SERVICE_URL: householdOverride,
    COOLLAMP_STAGING_PROVIDER_TEST_PROFILES: providerTestProfiles
  } = process.env;
  const hasPreviewSettings = homeImportFile || groupImportFile || privateUpdateFile || householdOverride || providerTestProfiles;
  if (iosRelease && hasPreviewSettings) {
    throw new Error('iOS release builds cannot use preview data, private firmware, test profiles, or a Home API override.');
  }
  if (deviceTest && hasPreviewSettings) {
    throw new Error('Device test builds must use local data without preview fixtures.');
  }
  if (providerTestProfiles && (providerTestProfiles !== '1' ||
    householdOverride !== 'https://staging-api.coollamp.us' || homeImportFile || groupImportFile || privateUpdateFile)) {
    throw new Error('Provider signup test profiles require the exact staging API and no preview fixtures.');
  }

  const householdServiceUrl = deviceTest ? null : householdOverride || '';
  const homeDevices = homeImportFile ? JSON.parse(readFileSync(homeImportFile, 'utf8')) : [];
  if (!Array.isArray(homeDevices)) throw new Error('The Preview home import must be a list of devices.');
  const previewGroup = readPreviewGroup(groupImportFile);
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

  const plugins = [];
  if (iosRelease) {
    plugins.push({
      name: 'coollamp-ios-release-html',
      transformIndexHtml(html) {
        return html
          .replace(/^[ \t]*<!-- preview-only -->[\s\S]*?<!-- \/preview-only -->\r?\n/gm, '')
          .replace('<title>CoolLamp Redesign Preview</title>', '<title>CoolLamp</title>');
      }
    });
  }
  if (privateUpdate) {
    plugins.push({
      name: 'coollamp-private-preview-update',
      apply: 'build',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: privateUpdateAsset.slice(2), source: privateImage });
      }
    });
  }

  return {
    base: './',
    define: {
      __COOLLAMP_PERMISSION_BASED_DISCOVERY__: JSON.stringify(permissionBasedDiscovery),
      __COOLLAMP_PREVIEW_HOME__: JSON.stringify(homeDevices),
      __COOLLAMP_PREVIEW_GROUP__: JSON.stringify(previewGroup),
      __COOLLAMP_PREVIEW_PRIVATE_UPDATE__: JSON.stringify(privateUpdate),
      __COOLLAMP_HOUSEHOLD_SERVICE_URL__: JSON.stringify(householdServiceUrl),
      __COOLLAMP_STAGING_PROVIDER_TEST_PROFILES__: JSON.stringify(providerTestProfiles === '1')
    },
    plugins,
    resolve: {
      alias: {
        '@capacitor/core': fileURLToPath(new URL('../mobile/node_modules/@capacitor/core/dist/index.js', import.meta.url)),
        '@capacitor-community/bluetooth-le': fileURLToPath(new URL('../mobile/node_modules/@capacitor-community/bluetooth-le/dist/esm/index.js', import.meta.url))
      }
    }
  };
}
