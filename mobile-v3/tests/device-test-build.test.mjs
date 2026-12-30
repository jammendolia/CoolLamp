import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import configure from '../vite.config.mjs';

test('device test packages start with a local empty Home and reject injected development settings', () => {
  const keys = [
    'COOLLAMP_PREVIEW_HOME_FILE',
    'COOLLAMP_PREVIEW_GROUP_FILE',
    'COOLLAMP_PREVIEW_PRIVATE_UPDATE_FILE',
    'COOLLAMP_HOUSEHOLD_SERVICE_URL',
    'COOLLAMP_STAGING_PROVIDER_TEST_PROFILES'
  ];
  const original = keys.map(key => process.env[key]);
  try {
    for (const key of keys) delete process.env[key];

    const { define, plugins } = configure({ mode: 'device-test' });
    assert.deepEqual(define, {
      __COOLLAMP_PERMISSION_BASED_DISCOVERY__: 'false',
      __COOLLAMP_PREVIEW_HOME__: '[]',
      __COOLLAMP_PREVIEW_GROUP__: 'null',
      __COOLLAMP_PREVIEW_PRIVATE_UPDATE__: 'null',
      __COOLLAMP_HOUSEHOLD_SERVICE_URL__: 'null',
      __COOLLAMP_STAGING_PROVIDER_TEST_PROFILES__: 'false'
    });
    assert.deepEqual(plugins, []);
    const firstLamp = configure({ mode: 'first-lamp-test' });
    assert.deepEqual(firstLamp.define, { ...define, __COOLLAMP_PERMISSION_BASED_DISCOVERY__: 'true' });
    assert.deepEqual(firstLamp.plugins, []);
    assert.equal(configure().define.__COOLLAMP_PERMISSION_BASED_DISCOVERY__, 'false');
    // The runtime chooses live HTTPS on native builds and loopback in the browser.
    assert.equal(configure().define.__COOLLAMP_HOUSEHOLD_SERVICE_URL__, '""');

    const release = configure({ mode: 'ios-release' });
    assert.deepEqual(release.define, { ...define, __COOLLAMP_HOUSEHOLD_SERVICE_URL__: '""' });
    const source = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const releaseHtml = release.plugins[0].transformIndexHtml(source);
    assert.match(releaseHtml, /<title>CoolLamp<\/title>/);
    assert.match(releaseHtml, /id="account-passkey-sign-in"/);
    assert.match(releaseHtml, /id="home-add-first-lamp"/);
    assert.doesNotMatch(releaseHtml, /preview-only|staging-provider-test-|CoolLamp Redesign Preview/);
    assert.match(source, /staging-provider-test-profile/);

    for (const key of keys) {
      process.env[key] = 'unexpected';
      assert.throws(() => configure({ mode: 'ios-release' }), /iOS release builds cannot use preview data/);
      assert.throws(() => configure({ mode: 'device-test' }), /local data without preview fixtures/);
      assert.throws(() => configure({ mode: 'first-lamp-test' }), /local data without preview fixtures/);
      delete process.env[key];
    }
  } finally {
    for (const [index, key] of keys.entries()) {
      if (original[index] === undefined) delete process.env[key];
      else process.env[key] = original[index];
    }
  }
});

test('provider test profiles are opt-in and reject production and fixture builds', () => {
  const keys = ['COOLLAMP_STAGING_PROVIDER_TEST_PROFILES', 'COOLLAMP_HOUSEHOLD_SERVICE_URL', 'COOLLAMP_PREVIEW_HOME_FILE'];
  const original = keys.map(key => process.env[key]);
  try {
    const [flag, origin, fixture] = keys;
    delete process.env[fixture];
    delete process.env[flag];
    process.env[origin] = 'https://staging-api.coollamp.us';
    assert.equal(configure().define.__COOLLAMP_STAGING_PROVIDER_TEST_PROFILES__, 'false');

    process.env[flag] = '1';
    assert.equal(configure().define.__COOLLAMP_STAGING_PROVIDER_TEST_PROFILES__, 'true');
    process.env[fixture] = 'test-fixture';
    assert.throws(() => configure(), /exact staging API and no preview fixtures/);
    delete process.env[fixture];

    for (const rejected of ['https://api.coollamp.us', 'http://localhost:8787', 'https://staging-api.coollamp.us.evil.test']) {
      process.env[origin] = rejected;
      assert.throws(() => configure(), /exact staging API and no preview fixtures/);
    }
  } finally {
    for (const [index, key] of keys.entries()) {
      if (original[index] === undefined) delete process.env[key];
      else process.env[key] = original[index];
    }
  }
});
