import Foundation
import Capacitor
import CryptoKit
import Network
import Security
import UIKit

private struct HomeInstallationIdentityRecord: Codable {
    let version: Int
    let installationId: String
    let credentialKeyId: String
    let credentialGeneration: Int
    let displayName: String
    let publicKeyThumbprint: String
    let keyState: String

    var capacitorValue: [String: Any] {
        ["version": version, "installationId": installationId,
         "credentialKeyId": credentialKeyId, "credentialGeneration": credentialGeneration,
         "displayName": displayName, "publicKeyThumbprint": publicKeyThumbprint,
         "keyState": keyState]
    }
}

private enum HomeInstallationIdentityFailure: Error {
    case locked
    case unavailable
    case recovery
}

private enum StagingProviderTestProfile: String {
    case apple, google, facebook, owner

    static var enabled: Bool {
        Bundle.main.bundleIdentifier == "com.coollamp.controller.preview.staging" &&
        (Bundle.main.object(forInfoDictionaryKey: "CoolLampHomePasskeyRPID") as? String) == "staging-api.coollamp.us" &&
        (Bundle.main.object(forInfoDictionaryKey: "CoolLampStagingProviderTestProfiles") as? String) == "1"
    }

    static func requested(_ call: CAPPluginCall) throws -> StagingProviderTestProfile? {
        guard let value = call.options["stagingProviderProfile"] else { return nil }
        guard enabled, let name = value as? String, let profile = Self(rawValue: name) else {
            throw HomeInstallationIdentityFailure.unavailable
        }
        return profile
    }

    var storageSuffix: String { ".staging-provider-test." + rawValue }
}

@objc(LampNetworkPlugin)
public class LampNetworkPlugin: CAPPlugin, CAPBridgedPlugin, NetServiceBrowserDelegate, NetServiceDelegate {
    public let identifier = "LampNetworkPlugin"
    public let jsName = "LampNetwork"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "discover", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "wifiPathStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "credential", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "proveHomeInstallation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stagingProviderTestCapability", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "homeHouseholdEnvelopeIdentity", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "createHomePasskey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getHomePasskey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startHomeProvider", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startNativeAppleHomeProvider", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sealHouseholdInvitation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openHouseholdInvitation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "homeInstallationIdentity", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "firmwareDigest", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setFirmwareScreenAwake", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "firmwareBackgroundCapability", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "firmwareBackgroundState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stageFirmwareBackgroundUpdate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startFirmwareBackgroundUpdate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resumeFirmwareBackgroundUpdate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelFirmwareBackgroundUpdate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "beginFirmwareHandoff", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "endFirmwareHandoff", returnType: CAPPluginReturnPromise)
    ]
    private let wifiPathMonitor = NWPathMonitor(requiredInterfaceType: .wifi)
    private var wifiAvailable: Bool?
    private var browser: NetServiceBrowser?
    private var services: [NetService] = []
    private var found: [[String: String]] = []
    private var pending: CAPPluginCall?
    private var deadline: DispatchWorkItem?
    @MainActor private lazy var homeAuthentication = LampHomeAuthentication(
        relyingPartyID: Bundle.main.object(forInfoDictionaryKey: "CoolLampHomePasskeyRPID") as? String ?? "")
    private static let firmwareScreenAwake = LampFirmwareScreenAwake(
        readFlag: { UIApplication.shared.isIdleTimerDisabled },
        writeFlag: { UIApplication.shared.isIdleTimerDisabled = $0 })
    private static let firmwareHandoff = LampFirmwareHandoffLease(
        invalidTask: UIBackgroundTaskIdentifier.invalid.rawValue,
        beginTask: { expiration in
            UIApplication.shared.beginBackgroundTask(
                withName: "CoolLamp firmware handoff", expirationHandler: expiration).rawValue
        },
        endTask: { rawValue in
            UIApplication.shared.endBackgroundTask(UIBackgroundTaskIdentifier(rawValue: rawValue))
        })
    private let homeIdentityQueue = DispatchQueue(label: "com.coollamp.controller.home-installation-identity")
    private static let homeIdentityFreshInstallMarker = "coollamp.home-installation-identity.initialized.v1"
    private static let homeIdentityKeyTag = "com.coollamp.controller.home-installation-key.v1"
    private static let homeIdentityMetadataService = "com.coollamp.controller.home-installation"
    private static let homeIdentityMetadataAccount = "identity.v1"
    private static let p256SubjectPublicKeyInfoHeader = Data([
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce,
        0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d,
        0x03, 0x01, 0x07, 0x03, 0x42, 0x00
    ])
    private var firmwareScreenToken: String?
    private var firmwareBackgroundObserver: NSObjectProtocol?

    public override func load() {
        super.load()
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.startWiFiPathMonitor()
            self.firmwareBackgroundObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
            ) { [weak self] _ in self?.restoreFirmwareScreenAwake() }
        }
    }

    deinit {
        wifiPathMonitor.cancel()
        if let observer = firmwareBackgroundObserver { NotificationCenter.default.removeObserver(observer) }
        if let token = firmwareScreenToken {
            let lease = Self.firmwareScreenAwake
            let restore = { _ = try? lease.set(token: token, enabled: false, foreground: false) }
            if Thread.isMainThread { restore() }
            else { DispatchQueue.main.async(execute: restore) }
        }
    }

    private func startWiFiPathMonitor() {
        // Watch the Wi-Fi route independently of the default interface or cloud connectivity.
        wifiPathMonitor.pathUpdateHandler = { [weak self] path in
            let available: Bool?
            switch path.status {
            case .satisfied: available = true
            case .unsatisfied: available = false
            case .requiresConnection: available = nil
            @unknown default: available = nil
            }
            guard let self = self, self.wifiAvailable != available else { return }
            self.wifiAvailable = available
            self.notifyListeners("wifiPathChanged", data: self.wifiPathPayload)
        }
        wifiPathMonitor.start(queue: .main)
    }

    private var wifiPathPayload: [String: Any] {
        ["wifiAvailable": wifiAvailable.map { $0 as Any } ?? NSNull()]
    }

    @objc func wifiPathStatus(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve(self.wifiPathPayload)
        }
    }

    private func restoreFirmwareScreenAwake() {
        if let token = firmwareScreenToken {
            firmwareScreenToken = nil
            _ = try? Self.firmwareScreenAwake.set(token: token, enabled: false, foreground: false)
        }
    }

    @objc func setFirmwareScreenAwake(_ call: CAPPluginCall) {
        guard let token = call.getString("token"), let enabled = call.getBool("enabled") else {
            call.reject("Invalid firmware screen lease."); return
        }
        DispatchQueue.main.async {
            do {
                let active = try Self.firmwareScreenAwake.set(token: token, enabled: enabled,
                    foreground: UIApplication.shared.applicationState == .active)
                if enabled { self.firmwareScreenToken = token }
                else if self.firmwareScreenToken == token { self.firmwareScreenToken = nil }
                call.resolve(["active": active])
            } catch LampFirmwareScreenAwake.Failure.notForeground {
                call.reject("Keep the app in the foreground to update through Bluetooth.")
            } catch LampFirmwareScreenAwake.Failure.alreadyOwned {
                call.reject("Another firmware transfer already holds the screen awake.")
            } catch {
                call.reject("Invalid firmware screen lease.")
            }
        }
    }

    @objc func firmwareDigest(_ call: CAPPluginCall) {
        guard let encoded = call.getString("data"), encoded.utf8.count <= 2_708_824 else {
            call.reject("Invalid firmware image."); return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            guard let digest = LampFirmwareDigest.sha256(encoded) else {
                call.reject("Invalid firmware image."); return
            }
            call.resolve(["sha256": digest])
        }
    }

    @objc func firmwareBackgroundCapability(_ call: CAPPluginCall) {
        LampFirmwareBackgroundCoordinator.shared.capability { call.resolve($0) }
    }

    @objc func firmwareBackgroundState(_ call: CAPPluginCall) {
        LampFirmwareBackgroundCoordinator.shared.state { result in
            switch result {
            case .success(let value): call.resolve(value)
            case .failure(let error): self.rejectFirmwareBackground(call, error)
            }
        }
    }

    @objc func stageFirmwareBackgroundUpdate(_ call: CAPPluginCall) {
        guard let sessionId = call.getString("sessionId"),
              let lampId = call.getString("lampId"),
              let peripheralId = call.getString("peripheralId"),
              let targetVersion = call.getString("targetVersion"),
              let sha256 = call.getString("sha256"),
              let totalBytes = call.getInt("totalBytes"),
              let artifactFileName = call.getString("artifactFileName") else {
            call.reject("Invalid background firmware session.", "invalid-background-firmware-session")
            return
        }
        let input = LampFirmwareBackgroundStageInput(
            sessionId: sessionId, lampId: lampId, peripheralId: peripheralId,
            targetVersion: targetVersion, sha256: sha256, totalBytes: Int64(totalBytes),
            artifactFileName: artifactFileName,
            artifactReady: call.getBool("artifactReady") ?? false)
        LampFirmwareBackgroundCoordinator.shared.stage(input) { result in
            switch result {
            case .success(let record): call.resolve(["record": record.capacitorValue])
            case .failure(let error): self.rejectFirmwareBackground(call, error)
            }
        }
    }

    @objc func startFirmwareBackgroundUpdate(_ call: CAPPluginCall) {
        runFirmwareBackgroundUpdate(call, resume: false)
    }

    @objc func resumeFirmwareBackgroundUpdate(_ call: CAPPluginCall) {
        runFirmwareBackgroundUpdate(call, resume: true)
    }

    private func runFirmwareBackgroundUpdate(_ call: CAPPluginCall, resume: Bool) {
        guard let sessionId = call.getString("sessionId") else {
            call.reject("Invalid background firmware session.", "invalid-background-firmware-session")
            return
        }
        LampFirmwareBackgroundCoordinator.shared.start(sessionId: sessionId, resume: resume) { result in
            switch result {
            case .success(let record): call.resolve(["record": record.capacitorValue])
            case .failure(let error): self.rejectFirmwareBackground(call, error)
            }
        }
    }

    @objc func cancelFirmwareBackgroundUpdate(_ call: CAPPluginCall) {
        guard let sessionId = call.getString("sessionId") else {
            call.reject("Invalid background firmware session.", "invalid-background-firmware-session")
            return
        }
        LampFirmwareBackgroundCoordinator.shared.cancel(sessionId: sessionId) { result in
            switch result {
            case .success(let record): call.resolve(["record": record.capacitorValue])
            case .failure(let error): self.rejectFirmwareBackground(call, error)
            }
        }
    }

    @objc func beginFirmwareHandoff(_ call: CAPPluginCall) {
        guard let sessionId = call.getString("sessionId") else {
            call.reject("Invalid firmware handoff session.", "invalid-firmware-handoff")
            return
        }
        DispatchQueue.main.async {
            do {
                call.resolve(["active": try Self.firmwareHandoff.begin(session: sessionId)])
            } catch LampFirmwareHandoffLease.Failure.alreadyOwned {
                call.reject("Another firmware handoff is already active.", "firmware-handoff-owned")
            } catch LampFirmwareHandoffLease.Failure.unavailable {
                call.reject("The firmware handoff could not continue in the background.",
                            "firmware-handoff-unavailable")
            } catch {
                call.reject("Invalid firmware handoff session.", "invalid-firmware-handoff")
            }
        }
    }

    @objc func endFirmwareHandoff(_ call: CAPPluginCall) {
        guard let sessionId = call.getString("sessionId") else {
            call.reject("Invalid firmware handoff session.", "invalid-firmware-handoff")
            return
        }
        DispatchQueue.main.async {
            do {
                call.resolve(["active": try Self.firmwareHandoff.end(session: sessionId)])
            } catch {
                call.reject("Invalid firmware handoff session.", "invalid-firmware-handoff")
            }
        }
    }

    private func rejectFirmwareBackground(_ call: CAPPluginCall,
                                          _ error: LampFirmwareBackgroundCoordinatorError) {
        switch error {
        case .nativeDriverUnavailable:
            call.reject("Native background Bluetooth transfer is not available in this build.",
                        "native-firmware-driver-unavailable")
        case .sessionNotFound:
            call.reject("The background firmware session was not found.",
                        "background-firmware-session-not-found")
        case .artifactUnavailable:
            call.reject("The firmware artifact has not been staged on this device.",
                        "background-firmware-artifact-unavailable")
        case .unsafeToCancel:
            call.reject("The firmware update is already verifying or committing.",
                        "background-firmware-cancel-unsafe")
        case .invalidSession:
            call.reject("The background firmware session conflicts with active work.",
                        "background-firmware-session-conflict")
        case .journal(let code):
            call.reject("The protected firmware session could not be read or saved.",
                        "background-firmware-journal-\(code)")
        }
    }

    private static func homeIdentityMetadataQuery(_ profile: StagingProviderTestProfile?) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: homeIdentityMetadataService,
         kSecAttrAccount as String: homeIdentityMetadataAccount + (profile?.storageSuffix ?? "")]
    }

    private static func homeIdentityKeyQuery(_ profile: StagingProviderTestProfile?) -> [String: Any] {
        [kSecClass as String: kSecClassKey,
         kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
         kSecAttrApplicationTag as String: homeIdentityKeyData(profile),
         kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave]
    }

    private static func homeIdentityKeyData(_ profile: StagingProviderTestProfile?) -> Data {
        Data((homeIdentityKeyTag + (profile?.storageSuffix ?? "")).utf8)
    }

    private static func deleteHomeIdentityArtifacts(_ profile: StagingProviderTestProfile?) throws {
        for query in [homeIdentityMetadataQuery(profile), homeIdentityKeyQuery(profile)] {
            let status = SecItemDelete(query as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else {
                if status == errSecInteractionNotAllowed { throw HomeInstallationIdentityFailure.locked }
                throw HomeInstallationIdentityFailure.unavailable
            }
        }
    }

    private static func randomOpaqueId(excluding: String? = nil) throws -> String {
        for _ in 0..<4 {
            var bytes = [UInt8](repeating: 0, count: 16)
            guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
                throw HomeInstallationIdentityFailure.unavailable
            }
            let value = bytes.map { String(format: "%02x", $0) }.joined()
            if value != String(repeating: "0", count: 32), value != excluding { return value }
        }
        throw HomeInstallationIdentityFailure.unavailable
    }

    private static func validLowerHex(_ value: String, count: Int, nonzero: Bool = false) -> Bool {
        guard value.count == count,
              value.range(of: "^[a-f0-9]{\(count)}$", options: .regularExpression) != nil else { return false }
        return !nonzero || value != String(repeating: "0", count: count)
    }

    private static func publicKeyThumbprint(_ privateKey: SecKey) throws -> String {
        guard let publicKey = SecKeyCopyPublicKey(privateKey) else {
            throw HomeInstallationIdentityFailure.recovery
        }
        var error: Unmanaged<CFError>?
        guard let point = SecKeyCopyExternalRepresentation(publicKey, &error) as Data?,
              point.count == 65, point.first == 0x04 else {
            throw HomeInstallationIdentityFailure.recovery
        }
        let digest = SHA256.hash(data: p256SubjectPublicKeyInfoHeader + point)
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    private static func readHomeIdentityMetadata(_ profile: StagingProviderTestProfile?) throws -> HomeInstallationIdentityRecord {
        var query = homeIdentityMetadataQuery(profile)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecInteractionNotAllowed { throw HomeInstallationIdentityFailure.locked }
        guard status == errSecSuccess, let data = item as? Data, data.count <= 2048 else {
            throw HomeInstallationIdentityFailure.recovery
        }
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              Set(json.keys) == Set(["version", "installationId", "credentialKeyId",
                                     "credentialGeneration", "displayName",
                                     "publicKeyThumbprint", "keyState"]),
              let value = try? JSONDecoder().decode(HomeInstallationIdentityRecord.self, from: data),
              value.version == 1, value.credentialGeneration == 1,
              value.keyState == "active",
              ["This iPhone", "This iPad"].contains(value.displayName),
              validLowerHex(value.installationId, count: 32, nonzero: true),
              validLowerHex(value.credentialKeyId, count: 32, nonzero: true),
              value.installationId != value.credentialKeyId,
              validLowerHex(value.publicKeyThumbprint, count: 64) else {
            throw HomeInstallationIdentityFailure.recovery
        }
        return value
    }

    private static func readHomeIdentityKey(_ profile: StagingProviderTestProfile?) throws -> SecKey {
        var query = homeIdentityKeyQuery(profile)
        query[kSecReturnRef as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecInteractionNotAllowed { throw HomeInstallationIdentityFailure.locked }
        guard status == errSecSuccess, item != nil else {
            throw HomeInstallationIdentityFailure.recovery
        }
        return item as! SecKey
    }

    private static func readVerifiedHomeIdentity(_ profile: StagingProviderTestProfile? = nil) throws -> HomeInstallationIdentityRecord {
        let metadata = try readHomeIdentityMetadata(profile)
        let key = try readHomeIdentityKey(profile)
        guard try publicKeyThumbprint(key) == metadata.publicKeyThumbprint else {
            throw HomeInstallationIdentityFailure.recovery
        }
        return metadata
    }

    private static func createHomeIdentity(displayName: String, profile: StagingProviderTestProfile?) throws -> HomeInstallationIdentityRecord {
        var accessError: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(nil,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage], &accessError) else {
            throw HomeInstallationIdentityFailure.unavailable
        }
        let privateAttributes: [String: Any] = [
            kSecAttrIsPermanent as String: true,
            kSecAttrApplicationTag as String: homeIdentityKeyData(profile),
            kSecAttrAccessControl as String: access
        ]
        let attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
            kSecPrivateKeyAttrs as String: privateAttributes
        ]
        var keyError: Unmanaged<CFError>?
        guard let privateKey = SecKeyCreateRandomKey(attributes as CFDictionary, &keyError) else {
            throw HomeInstallationIdentityFailure.unavailable
        }
        let installationId = try randomOpaqueId()
        let credentialKeyId = try randomOpaqueId(excluding: installationId)
        let metadata = HomeInstallationIdentityRecord(version: 1,
            installationId: installationId, credentialKeyId: credentialKeyId,
            credentialGeneration: 1, displayName: displayName,
            publicKeyThumbprint: try publicKeyThumbprint(privateKey), keyState: "active")
        let encoded: Data
        do { encoded = try JSONEncoder().encode(metadata) }
        catch { throw HomeInstallationIdentityFailure.unavailable }
        let query = homeIdentityMetadataQuery(profile).merging([
            kSecValueData as String: encoded,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]) { _, new in new }
        guard SecItemAdd(query as CFDictionary, nil) == errSecSuccess else {
            _ = try? deleteHomeIdentityArtifacts(profile)
            throw HomeInstallationIdentityFailure.unavailable
        }
        return try readVerifiedHomeIdentity(profile)
    }

    private static func loadOrCreateHomeIdentity(displayName: String, profile: StagingProviderTestProfile?) throws -> HomeInstallationIdentityRecord {
        let defaults = UserDefaults.standard
        let markerKey = homeIdentityFreshInstallMarker + (profile?.storageSuffix ?? "")
        let marker = defaults.object(forKey: markerKey)
        if marker == nil {
            try deleteHomeIdentityArtifacts(profile)
            do {
                let value = try createHomeIdentity(displayName: displayName, profile: profile)
                defaults.set(true, forKey: markerKey)
                return value
            } catch {
                _ = try? deleteHomeIdentityArtifacts(profile)
                throw error
            }
        }
        guard defaults.bool(forKey: markerKey) else {
            throw HomeInstallationIdentityFailure.recovery
        }
        return try readVerifiedHomeIdentity(profile)
    }

    @objc func stagingProviderTestCapability(_ call: CAPPluginCall) {
        if StagingProviderTestProfile.enabled {
            call.resolve(["enabled": true, "ownerProfile": true])
        } else {
            call.resolve(["enabled": false])
        }
    }

    // This bridge can only sign a domain-separated Home API nonce.
    @objc func proveHomeInstallation(_ call: CAPPluginCall) {
        guard let nonce = call.getString("nonce"), Self.validLowerHex(nonce, count: 32, nonzero: true) else {
            call.reject("Invalid phone challenge.")
            return
        }
        homeIdentityQueue.async {
            do {
                let profile = try StagingProviderTestProfile.requested(call)
                _ = try Self.readVerifiedHomeIdentity(profile)
                let key = try Self.readHomeIdentityKey(profile)
                let payload = Data(("coollamp.us:phone:v1:" + nonce).utf8)
                var error: Unmanaged<CFError>?
                guard let publicKey = SecKeyCopyPublicKey(key),
                      let point = SecKeyCopyExternalRepresentation(publicKey, &error) as Data?,
                      let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256,
                                                            payload as CFData, &error) as Data? else {
                    throw HomeInstallationIdentityFailure.unavailable
                }
                call.resolve(["publicKey": (Self.p256SubjectPublicKeyInfoHeader + point).base64EncodedString(),
                              "signature": signature.base64EncodedString()])
            } catch {
                call.reject("Unlock this phone to verify its Home identity.")
            }
        }
    }

    @objc func homeInstallationIdentity(_ call: CAPPluginCall) {
        let displayName = UIDevice.current.userInterfaceIdiom == .pad ? "This iPad" : "This iPhone"
        homeIdentityQueue.async {
            do {
                let profile = try StagingProviderTestProfile.requested(call)
                call.resolve(try Self.loadOrCreateHomeIdentity(displayName: displayName, profile: profile).capacitorValue)
            } catch HomeInstallationIdentityFailure.locked {
                call.reject("Unlock this device, then check this phone's Home access again.", "home-identity-locked")
            } catch HomeInstallationIdentityFailure.recovery {
                call.reject("This phone's Home identity needs recovery. Reinstall the app before joining a Home again.", "home-identity-recovery")
            } catch {
                call.reject("This device could not create a protected Home identity.", "home-identity-unavailable")
            }
        }
    }

    @objc func discover(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.pending == nil else { call.reject("Discovery is already running."); return }
            self.pending = call; self.found = []; self.services = []
            let browser = NetServiceBrowser(); self.browser = browser; browser.delegate = self
            browser.searchForServices(ofType: "_coollamp._tcp.", inDomain: "local.")
            let task = DispatchWorkItem { [weak self] in self?.finish() }
            self.deadline = task; DispatchQueue.main.asyncAfter(deadline: .now()+8, execute: task)
        }
    }
    private func finish(_ error: String? = nil) {
        deadline?.cancel(); deadline = nil
        browser?.stop(); browser?.delegate = nil; browser = nil
        services.forEach { $0.stop(); $0.delegate = nil }; services = []
        let call = pending; pending = nil
        if let error = error { call?.reject(error) } else { call?.resolve(["lamps": found]) }
    }
    public func netServiceBrowser(_ browser: NetServiceBrowser, didNotSearch errorDict: [String: NSNumber]) {
        guard browser === self.browser else { return }
        finish("Could not search the local network. Allow Local Network access in Settings, then try again.")
    }
    public func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        guard browser === self.browser, services.count < 64 else { return }
        services.append(service); service.delegate = self; service.resolve(withTimeout: 5)
    }
    public func netServiceDidResolveAddress(_ sender: NetService) {
        guard pending != nil, services.contains(sender), sender.port == 80,
              let address = LampNetworkAddress.url(addresses: sender.addresses ?? [], hostname: sender.hostName) else { return }
        let txt = NetService.dictionary(fromTXTRecord: sender.txtRecordData() ?? Data())
        guard let idData = txt["id"], let id = String(data:idData,encoding:.utf8), !id.isEmpty else { return }
        let name = txt["name"].flatMap { String(data:$0,encoding:.utf8) } ?? sender.name
        found.removeAll { $0["id"] == id }; found.append(["id":id,"name":name,"address":address])
    }
    // A separate, non-exportable key receives lamp invitations. Never reuse the
    // installation signing key, or store this key in the JS-readable lamp vault.
    private static func lampKey(_ installation: String) throws -> SecureEnclave.P256.KeyAgreement.PrivateKey {
        let query: [String:Any] = [
            kSecClass as String:kSecClassGenericPassword,
            kSecAttrService as String:"com.coollamp.controller.lamp-recipient.v1",
            kSecAttrAccount as String:installation
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query.merging([kSecReturnData as String:true]) { _,v in v } as CFDictionary, &item)
        if status == errSecSuccess, let data = item as? Data {
            return try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: data)
        }
        guard status == errSecItemNotFound, let policy = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage], nil
        ) else { throw HomeInstallationIdentityFailure.unavailable }
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: policy)
        let attributes: [String:Any] = [
            kSecAttrAccessible as String:kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            kSecValueData as String:key.dataRepresentation
        ]
        guard SecItemAdd(query.merging(attributes) { _,v in v } as CFDictionary, nil) == errSecSuccess else {
            throw HomeInstallationIdentityFailure.unavailable
        }
        return key
    }

    private static func lampEncode(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private static func lampDecode(_ input: String?) throws -> Data {
        guard let value = input, value.count <= 4096 else { throw HomeInstallationIdentityFailure.unavailable }
        let raw = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        guard let decoded = Data(base64Encoded: raw + String(repeating: "=", count: (4 - raw.count % 4) % 4)),
              lampEncode(decoded) == value else { throw HomeInstallationIdentityFailure.unavailable }
        return decoded
    }

    private static func lampSecret(_ shared: SharedSecret, _ binding: Data) -> SymmetricKey {
        shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data(SHA256.hash(data: binding)),
                                      sharedInfo: Data("CoolLamp household grant envelope v1".utf8), outputByteCount: 32)
    }

    private static func lampKeyId(_ point: Data) -> String {
        SHA256.hash(data: point).prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    @objc func homeHouseholdEnvelopeIdentity(_ call: CAPPluginCall) {
        homeIdentityQueue.async {
            do {
                let profile = try StagingProviderTestProfile.requested(call)
                let installation = try Self.readVerifiedHomeIdentity(profile).installationId
                let point = try Self.lampKey(installation).publicKey.x963Representation
                call.resolve(["installationId":installation, "keyGeneration":1,
                              "keyId":Self.lampKeyId(point), "publicKey":Self.lampEncode(point)])
            } catch { call.reject("Unlock this iPhone to prepare shared lamp access.") }
        }
    }

    @objc func createHomePasskey(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.homeAuthentication.passkey(call, creating: true, window: self.bridge?.viewController?.viewIfLoaded?.window)
        }
    }

    @objc func getHomePasskey(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.homeAuthentication.passkey(call, creating: false, window: self.bridge?.viewController?.viewIfLoaded?.window)
        }
    }

    @objc func startHomeProvider(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.homeAuthentication.startProvider(call, window: self.bridge?.viewController?.viewIfLoaded?.window)
        }
    }

    @objc func startNativeAppleHomeProvider(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let webView = self.bridge?.webView else {
                call.reject("Open CoolLamp Staging to sign in.", "provider_unavailable")
                return
            }
            self.homeAuthentication.startNativeAppleProvider(
                call, window: self.bridge?.viewController?.viewIfLoaded?.window
            ) { [weak self, weak webView] in
                guard let webView, self?.bridge?.webView === webView, let url = webView.url else { return false }
                return url.scheme == "capacitor" && url.host == "localhost" && url.port == nil &&
                    url.user == nil && url.password == nil
            }
        }
    }

    @objc func sealHouseholdInvitation(_ call: CAPPluginCall) {
        homeIdentityQueue.async {
            do {
                guard let recipient = call.getObject("recipient"), let keyId = recipient["keyId"] as? String,
                      let binding = call.getString("binding"), binding.utf8.count <= 1024,
                      let grant = call.getString("grant"), grant.utf8.count <= 3056
                      else { throw HomeInstallationIdentityFailure.unavailable }
                let point = try Self.lampDecode(recipient["publicKey"] as? String)
                guard keyId == Self.lampKeyId(point) else { throw HomeInstallationIdentityFailure.unavailable }
                let target = try P256.KeyAgreement.PublicKey(x963Representation: point)
                let ephemeral = P256.KeyAgreement.PrivateKey()
                let shared = try ephemeral.sharedSecretFromKeyAgreement(with: target)
                let aad = Data(binding.utf8)
                let box = try AES.GCM.seal(Data(grant.utf8), using: Self.lampSecret(shared, aad), authenticating: aad)
                call.resolve(["version":1, "algorithm":"P256-HKDF-SHA256-A256GCM", "keyId":keyId, "keyGeneration":1,
                    "ephemeralPublicKey":Self.lampEncode(ephemeral.publicKey.x963Representation),
                    "nonce":Self.lampEncode(Data(box.nonce)), "ciphertext":Self.lampEncode(box.ciphertext + box.tag)])
            } catch { call.reject("The lamp invitation could not be protected.") }
        }
    }

    @objc func openHouseholdInvitation(_ call: CAPPluginCall) {
        homeIdentityQueue.async {
            do {
                guard let envelope = call.getObject("envelope"), let binding = call.getString("binding"),
                      binding.utf8.count <= 1024 else { throw HomeInstallationIdentityFailure.unavailable }
                let profile = try StagingProviderTestProfile.requested(call)
                let own = try Self.lampKey(Self.readVerifiedHomeIdentity(profile).installationId)
                let data = try Self.lampDecode(envelope["ciphertext"] as? String)
                guard data.count > 16, envelope["keyId"] as? String == Self.lampKeyId(own.publicKey.x963Representation)
                    else { throw HomeInstallationIdentityFailure.unavailable }
                let peer = try P256.KeyAgreement.PublicKey(x963Representation: Self.lampDecode(envelope["ephemeralPublicKey"] as? String))
                let shared = try own.sharedSecretFromKeyAgreement(with: peer)
                let aad = Data(binding.utf8)
                let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: Self.lampDecode(envelope["nonce"] as? String)),
                                               ciphertext: data.dropLast(16), tag: data.suffix(16))
                let clear = try AES.GCM.open(box, using: Self.lampSecret(shared, aad), authenticating: aad)
                guard let grant = String(data: clear, encoding: .utf8) else { throw HomeInstallationIdentityFailure.unavailable }
                call.resolve(["grant":grant])
            } catch { call.reject("This lamp invitation could not be opened on this iPhone.") }
        }
    }

    @objc func credential(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), !id.isEmpty, id.count <= 128 else { call.reject("Invalid lamp identity."); return }
        let query: [String:Any] = [kSecClass as String:kSecClassGenericPassword,
            kSecAttrService as String:"com.coollamp.controller.lamps", kSecAttrAccount as String:id]
        if let value = call.getString("value") {
            if value.isEmpty {
                let result = SecItemDelete(query as CFDictionary)
                guard result == errSecSuccess || result == errSecItemNotFound else { call.reject("Could not remove password."); return }
            } else {
                let attributes: [String:Any] = [kSecValueData as String:Data(value.utf8), kSecAttrAccessible as String:kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
                let result = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
                if result == errSecItemNotFound {
                    guard SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary,nil) == errSecSuccess else { call.reject("Could not save password."); return }
                } else if result != errSecSuccess { call.reject("Could not save password."); return }
            }
            call.resolve(); return
        }
        var read = query; read[kSecReturnData as String] = true; read[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &result)
        guard status == errSecSuccess || status == errSecItemNotFound else { call.reject("Unlock your phone to access the lamp password."); return }
        call.resolve(["value": (result as? Data).flatMap { String(data:$0,encoding:.utf8) } ?? ""])
    }
}

class LampViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(LampNetworkPlugin())
        bridge?.registerPluginInstance(LampAccessoryPlugin())
    }
}
