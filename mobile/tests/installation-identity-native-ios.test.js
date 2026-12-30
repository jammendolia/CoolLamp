import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source=fs.readFileSync(new URL('../ios/App/App/LampNetworkPlugin.swift',import.meta.url),'utf8');

test('iOS exposes only stable public Home installation identity metadata',()=>{
 assert.match(source,/CAPPluginMethod\(name: "homeInstallationIdentity"/);
 assert.match(source,/@objc func homeInstallationIdentity\(_ call: CAPPluginCall\)/);
 for(const field of ['version','installationId','credentialKeyId','credentialGeneration','displayName','publicKeyThumbprint','keyState'])assert.match(source,new RegExp('"'+field+'"'));
 assert.match(source,/"This iPhone"/);assert.match(source,/"This iPad"/);
 assert.doesNotMatch(source,/homeInstallation(?:Sign|Proof)|signHomeInstallation|privateKeyData/);
});

test('iOS keeps the P-256 private key non-exportable and device-only',()=>{
 assert.match(source,/import CryptoKit/);
 assert.match(source,/kSecAttrKeyTypeECSECPrimeRandom/);
 assert.match(source,/kSecAttrKeySizeInBits as String: 256/);
 assert.match(source,/kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave/);
 assert.match(source,/kSecAttrAccessibleWhenUnlockedThisDeviceOnly, \[\.privateKeyUsage\]/);
 assert.match(source,/SecKeyCopyExternalRepresentation\(publicKey,/);
 assert.doesNotMatch(source,/SecKeyCopyExternalRepresentation\(privateKey,/);
 assert.match(source,/0x30, 0x59, 0x30, 0x13/);
 assert.match(source,/SHA256\.hash\(data: p256SubjectPublicKeyInfoHeader \+ point\)/);
});

test('iOS fresh-install and corruption handling never silently resurrect or rotate identity',()=>{
 assert.match(source,/UserDefaults\.standard/);
 assert.match(source,/let markerKey = homeIdentityFreshInstallMarker \+ \(profile\?\.storageSuffix \?\? ""\)/);
 assert.match(source,/let marker = defaults\.object\(forKey: markerKey\)/);
 assert.match(source,/if marker == nil \{\s*try deleteHomeIdentityArtifacts\(profile\)/);
 assert.match(source,/defaults\.set\(true, forKey: markerKey\)/);
 assert.match(source,/guard defaults\.bool\(forKey: markerKey\) else \{\s*throw HomeInstallationIdentityFailure\.recovery/);
 assert.match(source,/return try readVerifiedHomeIdentity\(profile\)/);
 assert.match(source,/guard status == errSecSuccess, let data = item as\? Data, data\.count <= 2048 else \{\s*throw HomeInstallationIdentityFailure\.recovery/);
 assert.match(source,/guard status == errSecSuccess, item != nil else \{\s*throw HomeInstallationIdentityFailure\.recovery/);
});

test('iOS registers and opens lamp invitations with the same opt-in identity as Home sign-in', () => {
  assert.match(source, /Bundle\.main\.bundleIdentifier == "com\.coollamp\.controller\.preview\.staging"/);
  assert.match(source, /"CoolLampHomePasskeyRPID"\) as\? String\) == "staging-api\.coollamp\.us"/);
  assert.match(source, /"CoolLampStagingProviderTestProfiles"\) as\? String\) == "1"/);
  assert.match(source, /guard let value = call\.options\["stagingProviderProfile"\] else \{ return nil \}/);
  assert.match(source, /guard enabled, let name = value as\? String, let profile = Self\(rawValue: name\) else \{/);
  for (const method of ['proveHomeInstallation', 'homeHouseholdEnvelopeIdentity', 'openHouseholdInvitation']) {
    const body = source.split(`@objc func ${method}(`)[1].split('@objc func ')[0];
    assert.match(body, /let profile = try StagingProviderTestProfile\.requested\(call\)/);
    assert.match(body, /Self\.readVerifiedHomeIdentity\(profile\)/);
  }
});

test('iOS public identifiers are random distinct nonzero 128-bit values',()=>{
 assert.match(source,/SecRandomCopyBytes\(kSecRandomDefault, bytes\.count, &bytes\)/);
 assert.match(source,/count: 16/);
 assert.match(source,/value != String\(repeating: "0", count: 32\), value != excluding/);
 assert.match(source,/randomOpaqueId\(excluding: installationId\)/);
 assert.match(source,/value\.installationId != value\.credentialKeyId/);
 assert.match(source,/validLowerHex\(value\.publicKeyThumbprint, count: 64\)/);
});

test('iOS reports locked, recovery, and unavailable identity outcomes distinctly',()=>{
 assert.match(source,/home-identity-locked/);
 assert.match(source,/home-identity-recovery/);
 assert.match(source,/home-identity-unavailable/);
});
