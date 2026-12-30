import AuthenticationServices
import Capacitor
import UIKit

@MainActor
final class LampHomeAuthentication: NSObject, ASAuthorizationControllerDelegate,
    ASAuthorizationControllerPresentationContextProviding, ASWebAuthenticationPresentationContextProviding {
    private let relyingPartyID: String
    private var authorization: ASAuthorizationController?
    private var browser: ASWebAuthenticationSession?
    private var pending: CAPPluginCall?
    private var anchor: ASPresentationAnchor?
    private var appleDeliveryAllowed: (() -> Bool)?

    private static let providerScheme = "coollamp-auth"
    private static let providerCallback = "coollamp-auth://provider/complete"
    private static let supportedRelyingParties: Set<String> = ["api.coollamp.us", "staging-api.coollamp.us"]
    private static let supportedProviders: Set<String> = ["apple", "google", "facebook"]
    private static let appleStagingBundle = "com.coollamp.controller.preview.staging"
    private static let appleStagingRelyingParty = "staging-api.coollamp.us"

    init(relyingPartyID: String) {
        self.relyingPartyID = relyingPartyID
        super.init()
    }

    func passkey(_ call: CAPPluginCall, creating: Bool, window: ASPresentationAnchor?) {
        guard #available(iOS 16.0, *) else {
            call.reject("Passkeys require iOS 16 or later. Use your other sign-in method.", "passkey_unavailable")
            return
        }
        guard Self.supportedRelyingParties.contains(relyingPartyID), call.getString("rpId") == relyingPartyID,
              let options = call.getObject("options"),
              let challenge = Self.decode(options["challenge"], bytes: 16...128) else {
            call.reject("This passkey request is invalid. Try signing in again.", "passkey_invalid_options")
            return
        }
        let provider = ASAuthorizationPlatformPublicKeyCredentialProvider(relyingPartyIdentifier: relyingPartyID)
        let request: ASAuthorizationRequest
        if creating {
            guard let registration = registrationRequest(provider, challenge: challenge, options: options) else {
                call.reject("Passkey setup is unavailable for this request. Use your existing sign-in method.", "passkey_invalid_options")
                return
            }
            request = registration
        } else {
            guard let assertion = assertionRequest(provider, challenge: challenge, options: options) else {
                call.reject("This passkey request is invalid. Try signing in again.", "passkey_invalid_options")
                return
            }
            request = assertion
        }
        guard begin(call, window: window, prefix: "passkey") else { return }
        present(request)
    }

    func startNativeAppleProvider(_ call: CAPPluginCall, window: ASPresentationAnchor?,
                                  deliveryAllowed: @escaping () -> Bool) {
        guard Bundle.main.bundleIdentifier == Self.appleStagingBundle,
              relyingPartyID == Self.appleStagingRelyingParty,
              deliveryAllowed() else {
            call.reject("Sign in with Apple is unavailable in this app.", "provider_unavailable")
            return
        }
        guard let nonce = call.getString("nonce"), Self.decode(nonce, bytes: 32...32) != nil else {
            call.reject("This sign-in request is invalid. Try signing in again.", "provider_invalid_options")
            return
        }
        guard begin(call, window: window, prefix: "provider") else { return }
        let request = ASAuthorizationAppleIDProvider().createRequest()
        request.nonce = nonce
        request.requestedScopes = [.email]
        appleDeliveryAllowed = deliveryAllowed
        present(request)
    }

    private func present(_ request: ASAuthorizationRequest) {
        let controller = ASAuthorizationController(authorizationRequests: [request])
        authorization = controller
        controller.delegate = self
        controller.presentationContextProvider = self
        controller.performRequests()
    }

    private func registrationRequest(_ provider: ASAuthorizationPlatformPublicKeyCredentialProvider,
                                     challenge: Data, options: [String: Any]) -> ASAuthorizationRequest? {
        guard let relyingParty = options["rp"] as? [String: Any], relyingParty["id"] as? String == relyingPartyID,
              let user = options["user"] as? [String: Any], let name = user["name"] as? String,
              !name.isEmpty, name.utf8.count <= 254, let userID = Self.decode(user["id"], bytes: 1...64),
              let criteria = options["authenticatorSelection"] as? [String: Any],
              criteria["userVerification"] as? String == "required",
              criteria["authenticatorAttachment"] == nil || criteria["authenticatorAttachment"] as? String == "platform",
              options["attestation"] == nil || options["attestation"] as? String == "none",
              let algorithms = options["pubKeyCredParams"] as? [[String: Any]],
              algorithms.contains(where: { $0["type"] as? String == "public-key" && $0["alg"] as? Int == -7 }),
              options["excludeCredentials"] == nil || (options["excludeCredentials"] as? [Any])?.isEmpty == true else {
            return nil
        }
        let request = provider.createCredentialRegistrationRequest(challenge: challenge, name: name, userID: userID)
        request.userVerificationPreference = .required
        request.attestationPreference = .none
        return request
    }

    private func assertionRequest(_ provider: ASAuthorizationPlatformPublicKeyCredentialProvider,
                                  challenge: Data, options: [String: Any]) -> ASAuthorizationRequest? {
        guard options["rpId"] as? String == relyingPartyID, options["userVerification"] as? String == "required" else {
            return nil
        }
        var allowed = [ASAuthorizationPlatformPublicKeyCredentialDescriptor]()
        if let value = options["allowCredentials"] {
            guard let credentials = value as? [[String: Any]], credentials.count <= 64 else { return nil }
            for credential in credentials {
                guard credential["type"] as? String == "public-key",
                      let credentialID = Self.decode(credential["id"], bytes: 1...1024) else { return nil }
                allowed.append(ASAuthorizationPlatformPublicKeyCredentialDescriptor(credentialID: credentialID))
            }
        }
        let request = provider.createCredentialAssertionRequest(challenge: challenge)
        request.userVerificationPreference = .required
        request.allowedCredentials = allowed
        return request
    }

    func startProvider(_ call: CAPPluginCall, window: ASPresentationAnchor?) {
        guard Self.supportedRelyingParties.contains(relyingPartyID),
              let provider = call.getString("provider"), Self.supportedProviders.contains(provider),
              let input = call.getString("url"), input.utf8.count <= 240,
              let components = URLComponents(string: input), components.scheme == "https",
              components.percentEncodedHost == relyingPartyID, components.user == nil, components.password == nil,
              components.port == nil, components.fragment == nil,
              components.percentEncodedPath == "/v1/auth/providers/\(provider)/open",
              let query = components.percentEncodedQuery, query.utf8.count == 40,
              query.range(of: "^attempt=[0-9a-f]{32}$", options: .regularExpression) != nil,
              let url = components.url, url.absoluteString == input else {
            call.reject("This sign-in request is invalid. Try signing in again.", "provider_invalid_options")
            return
        }
        guard begin(call, window: window, prefix: "provider") else { return }
        let completion: ASWebAuthenticationSession.CompletionHandler = { [weak self] result, error in
            DispatchQueue.main.async {
                guard let self, let pending = self.pending, pending === call else { return }
                self.clearRequest()
                if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                    pending.reject("Sign-in was cancelled.", "provider_cancelled")
                } else if error == nil && result?.absoluteString == Self.providerCallback {
                    pending.resolve(["completed": true])
                } else {
                    pending.reject("Couldn’t finish signing in. Try again or choose another sign-in method.", "provider_failed")
                }
            }
        }
        let session: ASWebAuthenticationSession
        if #available(iOS 17.4, *) {
            session = ASWebAuthenticationSession(url: url, callback: .customScheme(Self.providerScheme), completionHandler: completion)
        } else {
            session = ASWebAuthenticationSession(url: url, callbackURLScheme: Self.providerScheme, completionHandler: completion)
        }
        session.presentationContextProvider = self
        browser = session
        guard session.start() else {
            clearRequest()
            call.reject("Couldn’t open sign-in. Try another sign-in method.", "provider_unavailable")
            return
        }
    }

    private func begin(_ call: CAPPluginCall, window: ASPresentationAnchor?, prefix: String) -> Bool {
        guard pending == nil else {
            call.reject("Finish the sign-in already open on this iPhone.", "\(prefix)_busy")
            return false
        }
        guard let window, window.windowScene?.activationState == .foregroundActive else {
            call.reject("Open CoolLamp to sign in.", "\(prefix)_unavailable")
            return false
        }
        pending = call
        anchor = window
        return true
    }

    private func clearRequest() {
        authorization = nil
        browser = nil
        pending = nil
        anchor = nil
        appleDeliveryAllowed = nil
    }

    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        anchor ?? ASPresentationAnchor()
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        anchor ?? ASPresentationAnchor()
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization result: ASAuthorization) {
        guard controller === authorization, let call = pending else { return }
        let nativeApple = appleDeliveryAllowed
        clearRequest()
        if let nativeApple {
            guard nativeApple(), let apple = result.credential as? ASAuthorizationAppleIDCredential,
                  let data = apple.identityToken, !data.isEmpty, data.count <= 8_192,
                  let identityToken = String(data: data, encoding: .utf8) else {
                call.reject("Couldn’t finish Sign in with Apple. Try again.", "provider_failed")
                return
            }
            call.resolve(["identityToken": identityToken])
            return
        }
        if let registration = result.credential as? ASAuthorizationPlatformPublicKeyCredentialRegistration,
           let attestation = registration.rawAttestationObject, !attestation.isEmpty {
            resolve(call, id: registration.credentialID, response: [
                "clientDataJSON": Self.encode(registration.rawClientDataJSON),
                "attestationObject": Self.encode(attestation),
                "transports": ["internal"]
            ])
        } else if let assertion = result.credential as? ASAuthorizationPlatformPublicKeyCredentialAssertion {
            var response: [String: Any] = [
                "clientDataJSON": Self.encode(assertion.rawClientDataJSON),
                "authenticatorData": Self.encode(assertion.rawAuthenticatorData),
                "signature": Self.encode(assertion.signature)
            ]
            if !assertion.userID.isEmpty { response["userHandle"] = Self.encode(assertion.userID) }
            resolve(call, id: assertion.credentialID, response: response)
        } else {
            call.reject("This iPhone did not return a passkey. Use your other sign-in method.", "passkey_failed")
        }
    }

    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        guard controller === authorization, let call = pending else { return }
        let nativeApple = appleDeliveryAllowed != nil
        clearRequest()
        let cancelled = (error as? ASAuthorizationError)?.code == .canceled
        if nativeApple {
            if cancelled { call.reject("Sign-in was cancelled.", "provider_cancelled") }
            else { call.reject("Couldn’t finish Sign in with Apple. Try again.", "provider_failed") }
        } else if cancelled {
            call.reject("Passkey sign-in was cancelled.", "passkey_cancelled")
        } else {
            call.reject("This iPhone couldn’t use a passkey. Try again or use your other sign-in method.", "passkey_failed")
        }
    }

    private func resolve(_ call: CAPPluginCall, id: Data, response: [String: Any]) {
        let encoded = Self.encode(id)
        call.resolve(["id": encoded, "rawId": encoded, "type": "public-key", "authenticatorAttachment": "platform",
                      "response": response, "clientExtensionResults": [:] as [String: Any]])
    }

    private static func decode(_ value: Any?, bytes: ClosedRange<Int>) -> Data? {
        guard let value = value as? String, value.utf8.count <= (bytes.upperBound * 4 + 2) / 3,
              value.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else { return nil }
        let padding = String(repeating: "=", count: (4 - value.utf8.count % 4) % 4)
        let base64 = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + padding
        guard let decoded = Data(base64Encoded: base64), bytes.contains(decoded.count), encode(decoded) == value else { return nil }
        return decoded
    }

    private static func encode(_ value: Data) -> String {
        value.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}
