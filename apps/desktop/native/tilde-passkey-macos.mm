// Tilde — Native macOS AuthenticationServices Web Browser Passkey N-API Addon.
//
// Exposes Apple's ASAuthorizationWebBrowserPublicKeyCredentialManager and
// ASAuthorizationWebBrowserPlatformPublicKeyCredentialProvider APIs in-process
// so Tilde can present macOS's native Touch ID / iCloud Keychain / Apple Passwords
// passkey sheet once signed with Apple's restricted
// `com.apple.developer.web-browser.public-key-credential` entitlement.
//
// Compiled directly via `xcrun clang++` (zero node-gyp / zero npm dependencies).

#ifndef NAPI_VERSION
#define NAPI_VERSION 8
#endif

#include <node_api.h>

#import <AppKit/AppKit.h>
#import <AuthenticationServices/AuthenticationServices.h>
#import <Foundation/Foundation.h>
#import <Security/SecTask.h>
#import <Security/Security.h>

#include <atomic>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace tilde_passkey {

// ---------------------------------------------------------------------------
// Entitlement & macOS Availability Checks
// ---------------------------------------------------------------------------

static constexpr const char *kWebBrowserPasskeyEntitlement =
    "com.apple.developer.web-browser.public-key-credential";

static bool isMacOsSupported() {
  if (@available(macOS 13.5, *)) {
    return true;
  }
  return false;
}

static bool hasWebBrowserPasskeyEntitlement() {
  SecTaskRef task = SecTaskCreateFromSelf(kCFAllocatorDefault);
  if (task == NULL) {
    return false;
  }

  CFStringRef key = CFStringCreateWithCString(
      kCFAllocatorDefault, kWebBrowserPasskeyEntitlement, kCFStringEncodingUTF8);
  if (key == NULL) {
    CFRelease(task);
    return false;
  }

  CFErrorRef error = NULL;
  CFTypeRef value = SecTaskCopyValueForEntitlement(task, key, &error);
  if (error != NULL) {
    CFRelease(error);
  }

  bool entitled = false;
  if (value != NULL) {
    if (CFGetTypeID(value) == CFBooleanGetTypeID()) {
      entitled = CFBooleanGetValue(static_cast<CFBooleanRef>(value)) ? true : false;
    }
    CFRelease(value);
  }

  CFRelease(key);
  CFRelease(task);
  return entitled;
}

static std::string authorizationStateToString(NSInteger state) {
  if (@available(macOS 13.5, *)) {
    switch (static_cast<ASAuthorizationWebBrowserPublicKeyCredentialManagerAuthorizationState>(
        state)) {
      case ASAuthorizationWebBrowserPublicKeyCredentialManagerAuthorizationStateAuthorized:
        return "authorized";
      case ASAuthorizationWebBrowserPublicKeyCredentialManagerAuthorizationStateDenied:
        return "denied";
      case ASAuthorizationWebBrowserPublicKeyCredentialManagerAuthorizationStateNotDetermined:
        return "notDetermined";
      default:
        return "unsupported";
    }
  }
  return "unsupported";
}

// ---------------------------------------------------------------------------
// Base64url & Byte Helpers
// ---------------------------------------------------------------------------

static std::string encodeBase64Url(NSData *data) {
  if (data == nil || data.length == 0) {
    return "";
  }
  NSString *b64 = [data base64EncodedStringWithOptions:0];
  if (b64 == nil) {
    return "";
  }
  const char *utf8 = [b64 UTF8String];
  if (utf8 == nullptr) {
    return "";
  }
  std::string out;
  out.reserve(std::strlen(utf8));
  for (const char *p = utf8; *p != '\0'; ++p) {
    char c = *p;
    if (c == '+') {
      out.push_back('-');
    } else if (c == '/') {
      out.push_back('_');
    } else if (c == '=') {
      // Omit base64 padding for RFC 4648 base64url.
    } else {
      out.push_back(c);
    }
  }
  return out;
}

static std::vector<uint8_t> nsDataToVector(NSData *data) {
  if (data == nil || data.length == 0) {
    return {};
  }
  const auto *bytes = static_cast<const uint8_t *>(data.bytes);
  return std::vector<uint8_t>(bytes, bytes + data.length);
}

static NSData *vectorToNSData(const std::vector<uint8_t> &vec) {
  if (vec.empty()) {
    return [NSData data];
  }
  return [NSData dataWithBytes:vec.data() length:vec.size()];
}

static NSString *utf8ToNSString(const std::string &str) {
  NSString *ns = [[NSString alloc] initWithBytes:str.data()
                                          length:str.size()
                                        encoding:NSUTF8StringEncoding];
  return ns != nil ? ns : @"";
}

static std::string nsStringToUtf8(NSString *str) {
  if (str == nil) {
    return "";
  }
  const char *utf8 = [str UTF8String];
  return utf8 != nullptr ? std::string(utf8) : std::string();
}

// ---------------------------------------------------------------------------
// N-API Conversion & Error Helpers
// ---------------------------------------------------------------------------

struct NativeErrorInfo {
  std::string code;
  std::string name;
  std::string message;
  std::optional<int64_t> nativeErrorCode;
  std::optional<std::string> nativeErrorDomain;
};

static napi_value createJsError(napi_env env, const NativeErrorInfo &info) {
  napi_value msgVal = nullptr;
  napi_create_string_utf8(env, info.message.c_str(), info.message.size(), &msgVal);

  napi_value codeVal = nullptr;
  napi_create_string_utf8(env, info.code.c_str(), info.code.size(), &codeVal);

  napi_value errVal = nullptr;
  napi_create_error(env, codeVal, msgVal, &errVal);

  napi_value nameVal = nullptr;
  napi_create_string_utf8(env, info.name.c_str(), info.name.size(), &nameVal);
  napi_set_named_property(env, errVal, "name", nameVal);
  napi_set_named_property(env, errVal, "code", codeVal);

  if (info.nativeErrorCode.has_value()) {
    napi_value nativeCodeVal = nullptr;
    napi_create_int64(env, *info.nativeErrorCode, &nativeCodeVal);
    napi_set_named_property(env, errVal, "nativeErrorCode", nativeCodeVal);
  }
  if (info.nativeErrorDomain.has_value()) {
    napi_value domainVal = nullptr;
    napi_create_string_utf8(env, info.nativeErrorDomain->c_str(),
                            info.nativeErrorDomain->size(), &domainVal);
    napi_set_named_property(env, errVal, "nativeErrorDomain", domainVal);
  }

  return errVal;
}

static napi_value createRejectedPromise(napi_env env, const NativeErrorInfo &info) {
  napi_deferred deferred = nullptr;
  napi_value promise = nullptr;
  if (napi_create_promise(env, &deferred, &promise) != napi_ok) {
    return nullptr;
  }
  napi_reject_deferred(env, deferred, createJsError(env, info));
  return promise;
}

static napi_value createBufferCopy(napi_env env, const std::vector<uint8_t> &bytes) {
  napi_value buf = nullptr;
  void *copyData = nullptr;
  if (bytes.empty()) {
    napi_create_buffer(env, 0, &copyData, &buf);
    return buf;
  }
  napi_create_buffer_copy(env, bytes.size(), bytes.data(), &copyData, &buf);
  return buf;
}

static bool isNullOrUndefined(napi_env env, napi_value val) {
  if (val == nullptr) {
    return true;
  }
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, val, &type) != napi_ok) {
    return true;
  }
  return type == napi_undefined || type == napi_null;
}

static bool readJsString(napi_env env, napi_value val, std::string &out) {
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, val, &type) != napi_ok || type != napi_string) {
    return false;
  }
  size_t len = 0;
  if (napi_get_value_string_utf8(env, val, nullptr, 0, &len) != napi_ok) {
    return false;
  }
  out.resize(len);
  size_t copied = 0;
  if (len > 0) {
    if (napi_get_value_string_utf8(env, val, &out[0], len + 1, &copied) != napi_ok) {
      return false;
    }
    out.resize(copied);
  }
  return true;
}

static bool readJsBytes(napi_env env, napi_value val, std::vector<uint8_t> &out) {
  bool isBuf = false;
  if (napi_is_buffer(env, val, &isBuf) == napi_ok && isBuf) {
    void *data = nullptr;
    size_t len = 0;
    if (napi_get_buffer_info(env, val, &data, &len) != napi_ok) {
      return false;
    }
    if (len == 0 || data == nullptr) {
      out.clear();
      return true;
    }
    const auto *bytes = static_cast<const uint8_t *>(data);
    out.assign(bytes, bytes + len);
    return true;
  }

  bool isTypedArray = false;
  if (napi_is_typedarray(env, val, &isTypedArray) == napi_ok && isTypedArray) {
    napi_typedarray_type arrayType;
    size_t elemLen = 0;
    void *data = nullptr;
    napi_value arrayBuffer = nullptr;
    size_t byteOffset = 0;
    if (napi_get_typedarray_info(env, val, &arrayType, &elemLen, &data, &arrayBuffer,
                                 &byteOffset) != napi_ok) {
      return false;
    }
    if (arrayType != napi_uint8_array && arrayType != napi_uint8_clamped_array) {
      return false;
    }
    if (elemLen == 0 || data == nullptr) {
      out.clear();
      return true;
    }
    const auto *bytes = static_cast<const uint8_t *>(data);
    out.assign(bytes, bytes + elemLen);
    return true;
  }

  bool isArrayBuffer = false;
  if (napi_is_arraybuffer(env, val, &isArrayBuffer) == napi_ok && isArrayBuffer) {
    void *data = nullptr;
    size_t len = 0;
    if (napi_get_arraybuffer_info(env, val, &data, &len) != napi_ok) {
      return false;
    }
    if (len == 0 || data == nullptr) {
      out.clear();
      return true;
    }
    const auto *bytes = static_cast<const uint8_t *>(data);
    out.assign(bytes, bytes + len);
    return true;
  }

  return false;
}

static bool getOptionalStringProp(napi_env env, napi_value obj, const char *prop,
                                  std::optional<std::string> &out) {
  napi_value val = nullptr;
  if (napi_get_named_property(env, obj, prop, &val) != napi_ok) {
    return false;
  }
  if (isNullOrUndefined(env, val)) {
    out.reset();
    return true;
  }
  std::string str;
  if (!readJsString(env, val, str)) {
    return false;
  }
  out = std::move(str);
  return true;
}

static bool getOptionalBoolProp(napi_env env, napi_value obj, const char *prop,
                                bool &out, bool defaultValue) {
  napi_value val = nullptr;
  if (napi_get_named_property(env, obj, prop, &val) != napi_ok) {
    return false;
  }
  if (isNullOrUndefined(env, val)) {
    out = defaultValue;
    return true;
  }
  napi_valuetype type = napi_undefined;
  if (napi_typeof(env, val, &type) != napi_ok || type != napi_boolean) {
    return false;
  }
  return napi_get_value_bool(env, val, &out) == napi_ok;
}

static bool getOptionalBytesProp(napi_env env, napi_value obj, const char *prop,
                                 std::vector<uint8_t> &out) {
  napi_value val = nullptr;
  if (napi_get_named_property(env, obj, prop, &val) != napi_ok) {
    return false;
  }
  if (isNullOrUndefined(env, val)) {
    out.clear();
    return true;
  }
  return readJsBytes(env, val, out);
}

static bool getOptionalBytesArrayProp(napi_env env, napi_value obj, const char *prop,
                                      std::vector<std::vector<uint8_t>> &out) {
  out.clear();
  napi_value val = nullptr;
  if (napi_get_named_property(env, obj, prop, &val) != napi_ok) {
    return false;
  }
  if (isNullOrUndefined(env, val)) {
    return true;
  }
  bool isArray = false;
  if (napi_is_array(env, val, &isArray) != napi_ok || !isArray) {
    return false;
  }
  uint32_t count = 0;
  if (napi_get_array_length(env, val, &count) != napi_ok) {
    return false;
  }
  out.reserve(count);
  for (uint32_t i = 0; i < count; ++i) {
    napi_value elem = nullptr;
    if (napi_get_element(env, val, i, &elem) != napi_ok) {
      return false;
    }
    std::vector<uint8_t> bytes;
    if (!readJsBytes(env, elem, bytes)) {
      return false;
    }
    if (!bytes.empty()) {
      out.push_back(std::move(bytes));
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Generic One-Shot Threadsafe Promise Bridge
// ---------------------------------------------------------------------------

template <typename Payload, typename ResolverFn>
class OneShotAsyncPromise {
 public:
  static std::shared_ptr<OneShotAsyncPromise> create(napi_env env, const char *resourceName,
                                                     napi_value *outPromise) {
    napi_deferred deferred = nullptr;
    if (napi_create_promise(env, &deferred, outPromise) != napi_ok) {
      return nullptr;
    }

    napi_value nameVal = nullptr;
    napi_create_string_utf8(env, resourceName, NAPI_AUTO_LENGTH, &nameVal);

    auto instance = std::shared_ptr<OneShotAsyncPromise>(new OneShotAsyncPromise(deferred));
    auto *holder = new std::shared_ptr<OneShotAsyncPromise>(instance);

    napi_threadsafe_function tsfn = nullptr;
    napi_status st = napi_create_threadsafe_function(
        env, nullptr, nullptr, nameVal, 0, 1, holder, &OneShotAsyncPromise::onFinalize,
        holder, &OneShotAsyncPromise::onCallJs, &tsfn);
    if (st != napi_ok) {
      delete holder;
      napi_reject_deferred(
          env, deferred,
          createJsError(env, {"failed", "NotAllowedError",
                              "Failed to create threadsafe callback bridge.",
                              std::nullopt, std::nullopt}));
      return nullptr;
    }

    instance->tsfn_ = tsfn;
    return instance;
  }

  void settle(Payload payload) {
    if (settled_.exchange(true)) {
      return;
    }
    napi_threadsafe_function tsfn = tsfn_;
    if (tsfn == nullptr) {
      return;
    }
    auto *heapPayload = new Payload(std::move(payload));
    napi_status st = napi_call_threadsafe_function(tsfn, heapPayload, napi_tsfn_blocking);
    if (st != napi_ok) {
      delete heapPayload;
    }
    napi_release_threadsafe_function(tsfn, napi_tsfn_release);
  }

 private:
  explicit OneShotAsyncPromise(napi_deferred deferred) : deferred_(deferred) {}

  static void onCallJs(napi_env env, napi_value js_cb, void *context, void *data) {
    (void)js_cb;
    std::unique_ptr<Payload> payload(static_cast<Payload *>(data));
    auto *holder = static_cast<std::shared_ptr<OneShotAsyncPromise> *>(context);
    if (env == nullptr || holder == nullptr || !(*holder) || !payload) {
      return;
    }
    auto &self = *(*holder);
    if (self.deferred_ == nullptr) {
      return;
    }
    napi_deferred deferred = self.deferred_;
    self.deferred_ = nullptr;
    ResolverFn::resolveOrReject(env, deferred, *payload);
  }

  static void onFinalize(napi_env env, void *finalize_data, void *finalize_hint) {
    (void)env;
    (void)finalize_hint;
    auto *holder = static_cast<std::shared_ptr<OneShotAsyncPromise> *>(finalize_data);
    delete holder;
  }

  napi_deferred deferred_ = nullptr;
  napi_threadsafe_function tsfn_ = nullptr;
  std::atomic<bool> settled_{false};
};

// ---------------------------------------------------------------------------
// Settlement Payloads
// ---------------------------------------------------------------------------

struct AuthStatePayload {
  bool ok = false;
  std::string state;
  NativeErrorInfo error;
};

struct AuthStateResolver {
  static void resolveOrReject(napi_env env, napi_deferred deferred,
                              const AuthStatePayload &payload) {
    if (!payload.ok) {
      napi_reject_deferred(env, deferred, createJsError(env, payload.error));
      return;
    }
    napi_value val = nullptr;
    napi_create_string_utf8(env, payload.state.c_str(), payload.state.size(), &val);
    napi_resolve_deferred(env, deferred, val);
  }
};

struct CredentialSummaryItem {
  std::string credentialId;
  std::string userHandle;
  std::string name;
  std::string relyingParty;
};

struct CredentialListPayload {
  bool ok = false;
  std::vector<CredentialSummaryItem> items;
  NativeErrorInfo error;
};

struct CredentialListResolver {
  static void resolveOrReject(napi_env env, napi_deferred deferred,
                              const CredentialListPayload &payload) {
    if (!payload.ok) {
      napi_reject_deferred(env, deferred, createJsError(env, payload.error));
      return;
    }
    napi_value arr = nullptr;
    napi_create_array_with_length(env, payload.items.size(), &arr);
    for (size_t i = 0; i < payload.items.size(); ++i) {
      const auto &item = payload.items[i];
      napi_value obj = nullptr;
      napi_create_object(env, &obj);

      napi_value v = nullptr;
      napi_create_string_utf8(env, item.credentialId.c_str(), item.credentialId.size(), &v);
      napi_set_named_property(env, obj, "credentialId", v);

      napi_create_string_utf8(env, item.userHandle.c_str(), item.userHandle.size(), &v);
      napi_set_named_property(env, obj, "userHandle", v);

      napi_create_string_utf8(env, item.name.c_str(), item.name.size(), &v);
      napi_set_named_property(env, obj, "name", v);

      napi_create_string_utf8(env, item.relyingParty.c_str(), item.relyingParty.size(), &v);
      napi_set_named_property(env, obj, "relyingParty", v);

      napi_set_element(env, arr, static_cast<uint32_t>(i), obj);
    }
    napi_resolve_deferred(env, deferred, arr);
  }
};

struct AuthOperationPayload {
  bool ok = false;
  bool isRegistration = false;
  std::vector<uint8_t> credentialId;
  std::vector<uint8_t> rawClientDataJSON;
  std::vector<uint8_t> rawAuthenticatorData;
  std::vector<uint8_t> signature;
  std::optional<std::vector<uint8_t>> userID;
  std::vector<uint8_t> rawAttestationObject;
  std::string attachment;
  NativeErrorInfo error;
};

struct AuthOperationResolver {
  static void resolveOrReject(napi_env env, napi_deferred deferred,
                              const AuthOperationPayload &payload) {
    if (!payload.ok) {
      napi_reject_deferred(env, deferred, createJsError(env, payload.error));
      return;
    }
    napi_value obj = nullptr;
    napi_create_object(env, &obj);

    napi_set_named_property(env, obj, "credentialId",
                            createBufferCopy(env, payload.credentialId));
    napi_set_named_property(env, obj, "rawClientDataJSON",
                            createBufferCopy(env, payload.rawClientDataJSON));

    if (payload.isRegistration) {
      napi_set_named_property(env, obj, "rawAttestationObject",
                              createBufferCopy(env, payload.rawAttestationObject));
    } else {
      napi_set_named_property(env, obj, "rawAuthenticatorData",
                              createBufferCopy(env, payload.rawAuthenticatorData));
      napi_set_named_property(env, obj, "signature",
                              createBufferCopy(env, payload.signature));
      if (payload.userID.has_value()) {
        napi_set_named_property(env, obj, "userID", createBufferCopy(env, *payload.userID));
      } else {
        napi_value nullVal = nullptr;
        napi_get_null(env, &nullVal);
        napi_set_named_property(env, obj, "userID", nullVal);
      }
    }

    napi_value attachVal = nullptr;
    napi_create_string_utf8(env, payload.attachment.c_str(), payload.attachment.size(),
                            &attachVal);
    napi_set_named_property(env, obj, "attachment", attachVal);

    napi_resolve_deferred(env, deferred, obj);
  }
};

using AuthStatePromise = OneShotAsyncPromise<AuthStatePayload, AuthStateResolver>;
using CredentialListPromise =
    OneShotAsyncPromise<CredentialListPayload, CredentialListResolver>;
using AuthOperationPromise =
    OneShotAsyncPromise<AuthOperationPayload, AuthOperationResolver>;

// ---------------------------------------------------------------------------
// Apple NSError -> Typed WebAuthn Error Mapping
// ---------------------------------------------------------------------------

static NativeErrorInfo mapAuthorizationError(NSError *error) {
  std::string domain = error != nil ? nsStringToUtf8(error.domain) : "";
  int64_t errCode = error != nil ? static_cast<int64_t>(error.code) : -1;
  std::string desc = error != nil ? nsStringToUtf8(error.localizedDescription) : "";
  if (desc.empty()) {
    desc = "macOS passkey authorization failed.";
  }

  NativeErrorInfo info;
  info.nativeErrorCode = errCode;
  if (!domain.empty()) {
    info.nativeErrorDomain = domain;
  }
  info.message = desc;

  if (error != nil && [error.domain isEqualToString:ASAuthorizationErrorDomain]) {
    if (error.code == ASAuthorizationErrorCanceled) {
      info.code = "cancelled";
      info.name = "NotAllowedError";
      return info;
    }

    // ASAuthorizationErrorMatchedExcludedCredential = 1006 (macOS 15.0+).
    bool matchedExcluded = (error.code == 1006);
    if (@available(macOS 15.0, *)) {
      if (error.code == ASAuthorizationErrorMatchedExcludedCredential) {
        matchedExcluded = true;
      }
    }
    if (matchedExcluded) {
      info.code = "excluded";
      info.name = "InvalidStateError";
      return info;
    }

    if (error.code == ASAuthorizationErrorNotHandled ||
        error.code == ASAuthorizationErrorNotInteractive) {
      info.code = "no-credentials";
      info.name = "NotAllowedError";
      return info;
    }

    NSString *lowerDesc = error.localizedDescription.lowercaseString;
    if (lowerDesc != nil &&
        ([lowerDesc containsString:@"no credentials"] ||
         [lowerDesc containsString:@"no passkey"] ||
         [lowerDesc containsString:@"not found"])) {
      info.code = "no-credentials";
      info.name = "NotAllowedError";
      return info;
    }

    info.code = "failed";
    info.name = "NotAllowedError";
    return info;
  }

  info.code = "failed";
  info.name = "NotAllowedError";
  return info;
}

static std::string attachmentToString(NSInteger attachment) {
  if (@available(macOS 13.5, *)) {
    if (static_cast<ASAuthorizationPublicKeyCredentialAttachment>(attachment) ==
        ASAuthorizationPublicKeyCredentialAttachmentCrossPlatform) {
      return "cross-platform";
    }
  }
  return "platform";
}

static ASAuthorizationPublicKeyCredentialUserVerificationPreference
mapUserVerificationPreference(const std::optional<std::string> &uv) {
  if (uv.has_value()) {
    if (*uv == "required") {
      return ASAuthorizationPublicKeyCredentialUserVerificationPreferenceRequired;
    }
    if (*uv == "discouraged") {
      return ASAuthorizationPublicKeyCredentialUserVerificationPreferenceDiscouraged;
    }
  }
  return ASAuthorizationPublicKeyCredentialUserVerificationPreferencePreferred;
}

static ASAuthorizationPublicKeyCredentialAttestationKind
mapAttestationKind(const std::optional<std::string> &attestation) {
  if (attestation.has_value()) {
    if (*attestation == "direct") {
      return ASAuthorizationPublicKeyCredentialAttestationKindDirect;
    }
    if (*attestation == "indirect") {
      return ASAuthorizationPublicKeyCredentialAttestationKindIndirect;
    }
    if (*attestation == "enterprise") {
      return ASAuthorizationPublicKeyCredentialAttestationKindEnterprise;
    }
  }
  return ASAuthorizationPublicKeyCredentialAttestationKindNone;
}

// Extract NSWindow* safely on the main thread from Electron's
// BaseWindow.getNativeWindowHandle() buffer (on macOS, an 8-byte NSView* pointer).
static NSWindow *resolvePresentationWindowOnMainThread(
    const std::vector<uint8_t> &nativeWindowHandle) {
  NSWindow *window = nil;

  if (nativeWindowHandle.size() == sizeof(uintptr_t)) {
    uintptr_t rawPtr = 0;
    std::memcpy(&rawPtr, nativeWindowHandle.data(), sizeof(uintptr_t));
    if (rawPtr != 0) {
      @try {
        id candidate = (__bridge id)(reinterpret_cast<void *>(rawPtr));
        if (candidate != nil) {
          if ([candidate isKindOfClass:[NSView class]]) {
            window = [(NSView *)candidate window];
          } else if ([candidate isKindOfClass:[NSWindow class]]) {
            window = (NSWindow *)candidate;
          }
        }
      } @catch (NSException *exception) {
        (void)exception;
        window = nil;
      }
    }
  }

  if (window == nil && NSApp != nil) {
    window = NSApp.keyWindow != nil ? NSApp.keyWindow : NSApp.mainWindow;
  }

  return window;
}

}  // namespace tilde_passkey

// ---------------------------------------------------------------------------
// Objective-C Delegate & Active Request Registry
// ---------------------------------------------------------------------------

@interface TildePasskeyAuthDelegate
    : NSObject <ASAuthorizationControllerDelegate,
                ASAuthorizationControllerPresentationContextProviding>
@property(nonatomic, copy) NSString *requestId;
@property(nonatomic, assign) BOOL isRegistration;
@property(nonatomic, strong, nullable) ASAuthorizationController *controller;
@property(nonatomic, weak, nullable) NSWindow *presentationWindow;

- (instancetype)initWithRequestId:(NSString *)requestId
                   isRegistration:(BOOL)isRegistration
                          promise:(std::shared_ptr<tilde_passkey::AuthOperationPromise>)promise;
- (void)settleWithPayload:(tilde_passkey::AuthOperationPayload)payload;
- (void)cancelControllerOnMainQueue;
@end

namespace tilde_passkey {

static std::mutex &activeRequestsMutex() {
  static std::mutex mu;
  return mu;
}

static NSMutableDictionary<NSString *, TildePasskeyAuthDelegate *> *activeRequestsMap() {
  static NSMutableDictionary<NSString *, TildePasskeyAuthDelegate *> *map =
      [[NSMutableDictionary alloc] init];
  return map;
}

static TildePasskeyAuthDelegate *registerActiveRequest(NSString *requestId,
                                                       TildePasskeyAuthDelegate *delegate) {
  std::lock_guard<std::mutex> lock(activeRequestsMutex());
  NSMutableDictionary<NSString *, TildePasskeyAuthDelegate *> *map = activeRequestsMap();
  TildePasskeyAuthDelegate *previous = map[requestId];
  map[requestId] = delegate;
  return previous;
}

static void unregisterActiveRequestIfMatch(NSString *requestId,
                                           TildePasskeyAuthDelegate *expected) {
  std::lock_guard<std::mutex> lock(activeRequestsMutex());
  NSMutableDictionary<NSString *, TildePasskeyAuthDelegate *> *map = activeRequestsMap();
  if (map[requestId] == expected) {
    [map removeObjectForKey:requestId];
  }
}

static TildePasskeyAuthDelegate *takeActiveRequest(NSString *requestId) {
  std::lock_guard<std::mutex> lock(activeRequestsMutex());
  NSMutableDictionary<NSString *, TildePasskeyAuthDelegate *> *map = activeRequestsMap();
  TildePasskeyAuthDelegate *found = map[requestId];
  if (found != nil) {
    [map removeObjectForKey:requestId];
  }
  return found;
}

}  // namespace tilde_passkey

@implementation TildePasskeyAuthDelegate {
  std::shared_ptr<tilde_passkey::AuthOperationPromise> _promise;
}

- (instancetype)initWithRequestId:(NSString *)requestId
                   isRegistration:(BOOL)isRegistration
                          promise:(std::shared_ptr<tilde_passkey::AuthOperationPromise>)promise {
  self = [super init];
  if (self != nil) {
    _requestId = [requestId copy];
    _isRegistration = isRegistration;
    _promise = std::move(promise);
  }
  return self;
}

- (void)settleWithPayload:(tilde_passkey::AuthOperationPayload)payload {
  tilde_passkey::unregisterActiveRequestIfMatch(self.requestId, self);
  if (self.controller != nil) {
    self.controller.delegate = nil;
    self.controller.presentationContextProvider = nil;
    self.controller = nil;
  }
  if (_promise) {
    _promise->settle(std::move(payload));
  }
}

- (void)cancelControllerOnMainQueue {
  ASAuthorizationController *ctrl = self.controller;
  self.controller = nil;
  if (ctrl != nil) {
    ctrl.delegate = nil;
    ctrl.presentationContextProvider = nil;
    dispatch_async(dispatch_get_main_queue(), ^{
      if (@available(macOS 13.0, *)) {
        [ctrl cancel];
      }
    });
  }
}

- (ASPresentationAnchor)presentationAnchorForAuthorizationController:
    (ASAuthorizationController *)controller {
  (void)controller;
  NSWindow *win = self.presentationWindow;
  if (win == nil && NSApp != nil) {
    win = NSApp.keyWindow != nil ? NSApp.keyWindow : NSApp.mainWindow;
  }
  return win;
}

- (void)authorizationController:(ASAuthorizationController *)controller
   didCompleteWithAuthorization:(ASAuthorization *)authorization {
  (void)controller;

  id<ASAuthorizationCredential> credential = authorization.credential;
  tilde_passkey::AuthOperationPayload payload;
  payload.isRegistration = self.isRegistration ? true : false;

  if (!self.isRegistration &&
      [credential isKindOfClass:[ASAuthorizationPlatformPublicKeyCredentialAssertion class]]) {
    auto *assertion = (ASAuthorizationPlatformPublicKeyCredentialAssertion *)credential;
    payload.ok = true;
    payload.credentialId = tilde_passkey::nsDataToVector(assertion.credentialID);
    payload.rawClientDataJSON = tilde_passkey::nsDataToVector(assertion.rawClientDataJSON);
    payload.rawAuthenticatorData =
        tilde_passkey::nsDataToVector(assertion.rawAuthenticatorData);
    payload.signature = tilde_passkey::nsDataToVector(assertion.signature);
    if (assertion.userID != nil && assertion.userID.length > 0) {
      payload.userID = tilde_passkey::nsDataToVector(assertion.userID);
    } else {
      payload.userID.reset();
    }
    if (@available(macOS 13.5, *)) {
      payload.attachment = tilde_passkey::attachmentToString(assertion.attachment);
    } else {
      payload.attachment = "platform";
    }
    [self settleWithPayload:std::move(payload)];
    return;
  }

  if (self.isRegistration &&
      [credential isKindOfClass:[ASAuthorizationPlatformPublicKeyCredentialRegistration class]]) {
    auto *registration = (ASAuthorizationPlatformPublicKeyCredentialRegistration *)credential;
    payload.ok = true;
    payload.credentialId = tilde_passkey::nsDataToVector(registration.credentialID);
    payload.rawClientDataJSON = tilde_passkey::nsDataToVector(registration.rawClientDataJSON);
    payload.rawAttestationObject =
        tilde_passkey::nsDataToVector(registration.rawAttestationObject);
    if (@available(macOS 13.5, *)) {
      payload.attachment = tilde_passkey::attachmentToString(registration.attachment);
    } else {
      payload.attachment = "platform";
    }
    [self settleWithPayload:std::move(payload)];
    return;
  }

  payload.ok = false;
  payload.error = {"failed", "NotAllowedError",
                   "Unexpected credential type returned by macOS AuthenticationServices.",
                   std::nullopt, std::nullopt};
  [self settleWithPayload:std::move(payload)];
}

- (void)authorizationController:(ASAuthorizationController *)controller
           didCompleteWithError:(NSError *)error {
  (void)controller;
  tilde_passkey::AuthOperationPayload payload;
  payload.ok = false;
  payload.isRegistration = self.isRegistration ? true : false;
  payload.error = tilde_passkey::mapAuthorizationError(error);
  [self settleWithPayload:std::move(payload)];
}

@end

// ---------------------------------------------------------------------------
// N-API Exported Functions
// ---------------------------------------------------------------------------

namespace tilde_passkey {

static napi_value jsGetCapability(napi_env env, napi_callback_info info) {
  (void)info;

  const bool macosSupported = isMacOsSupported();
  const bool entitled = hasWebBrowserPasskeyEntitlement();
  std::string authState = "unsupported";

  // Strictly avoid touching ASAuthorizationWebBrowserPublicKeyCredentialManager
  // when unentitled so unentitled runs remain 100% silent and clean.
  if (macosSupported && entitled) {
    @autoreleasepool {
      if (@available(macOS 13.5, *)) {
        ASAuthorizationWebBrowserPublicKeyCredentialManager *manager =
            [[ASAuthorizationWebBrowserPublicKeyCredentialManager alloc] init];
        authState =
            authorizationStateToString(manager.authorizationStateForPlatformCredentials);
      }
    }
  }

  napi_value result = nullptr;
  napi_create_object(env, &result);

  napi_value loadedVal = nullptr;
  napi_get_boolean(env, true, &loadedVal);
  napi_set_named_property(env, result, "loaded", loadedVal);

  napi_value supportedVal = nullptr;
  napi_get_boolean(env, macosSupported, &supportedVal);
  napi_set_named_property(env, result, "macosSupported", supportedVal);

  napi_value entitledVal = nullptr;
  napi_get_boolean(env, entitled, &entitledVal);
  napi_set_named_property(env, result, "entitled", entitledVal);

  napi_value stateVal = nullptr;
  napi_create_string_utf8(env, authState.c_str(), authState.size(), &stateVal);
  napi_set_named_property(env, result, "authorizationState", stateVal);

  return result;
}

static napi_value jsRequestAuthorization(napi_env env, napi_callback_info info) {
  (void)info;

  if (!isMacOsSupported() || !hasWebBrowserPasskeyEntitlement()) {
    return createRejectedPromise(
        env,
        {"not-supported", "NotSupportedError",
         "macOS web-browser passkey entitlement (com.apple.developer.web-browser.public-key-credential) is not active in this process.",
         std::nullopt, std::nullopt});
  }

  napi_value promise = nullptr;
  auto asyncPromise =
      AuthStatePromise::create(env, "tilde.passkey.requestAuthorization", &promise);
  if (!asyncPromise) {
    return promise;
  }

  dispatch_async(dispatch_get_main_queue(), ^{
    @autoreleasepool {
      if (@available(macOS 13.5, *)) {
        ASAuthorizationWebBrowserPublicKeyCredentialManager *manager =
            [[ASAuthorizationWebBrowserPublicKeyCredentialManager alloc] init];
        [manager requestAuthorizationForPublicKeyCredentials:^(
                     ASAuthorizationWebBrowserPublicKeyCredentialManagerAuthorizationState
                         state) {
          AuthStatePayload payload;
          payload.ok = true;
          payload.state = authorizationStateToString(state);
          asyncPromise->settle(std::move(payload));
        }];
      } else {
        AuthStatePayload payload;
        payload.ok = false;
        payload.error = {"not-supported", "NotSupportedError",
                         "macOS 13.5 or later is required for native web-browser passkeys.",
                         std::nullopt, std::nullopt};
        asyncPromise->settle(std::move(payload));
      }
    }
  });

  return promise;
}

static napi_value jsListPlatformCredentials(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  std::string rpId;
  if (argc < 1 || !readJsString(env, argv[0], rpId) || rpId.empty()) {
    return createRejectedPromise(
        env, {"invalid-argument", "TypeError",
              "listPlatformCredentials(rpId) requires a non-empty relying party ID string.",
              std::nullopt, std::nullopt});
  }

  if (!isMacOsSupported() || !hasWebBrowserPasskeyEntitlement()) {
    return createRejectedPromise(
        env,
        {"not-supported", "NotSupportedError",
         "macOS web-browser passkey entitlement (com.apple.developer.web-browser.public-key-credential) is not active in this process.",
         std::nullopt, std::nullopt});
  }

  napi_value promise = nullptr;
  auto asyncPromise =
      CredentialListPromise::create(env, "tilde.passkey.listPlatformCredentials", &promise);
  if (!asyncPromise) {
    return promise;
  }

  dispatch_async(dispatch_get_main_queue(), ^{
    @autoreleasepool {
      if (@available(macOS 13.5, *)) {
        ASAuthorizationWebBrowserPublicKeyCredentialManager *manager =
            [[ASAuthorizationWebBrowserPublicKeyCredentialManager alloc] init];
        NSString *nsRpId = utf8ToNSString(rpId);
        [manager platformCredentialsForRelyingParty:nsRpId
                                  completionHandler:^(
                                      NSArray<ASAuthorizationWebBrowserPlatformPublicKeyCredential *>
                                          *credentials) {
                                    CredentialListPayload payload;
                                    payload.ok = true;
                                    if (credentials != nil) {
                                      payload.items.reserve(credentials.count);
                                      for (ASAuthorizationWebBrowserPlatformPublicKeyCredential *cred
                                           in credentials) {
                                        CredentialSummaryItem item;
                                        item.credentialId = encodeBase64Url(cred.credentialID);
                                        item.userHandle = encodeBase64Url(cred.userHandle);
                                        item.name = nsStringToUtf8(cred.name);
                                        item.relyingParty = nsStringToUtf8(cred.relyingParty);
                                        if (item.relyingParty.empty()) {
                                          item.relyingParty = rpId;
                                        }
                                        payload.items.push_back(std::move(item));
                                      }
                                    }
                                    asyncPromise->settle(std::move(payload));
                                  }];
      } else {
        CredentialListPayload payload;
        payload.ok = false;
        payload.error = {"not-supported", "NotSupportedError",
                         "macOS 13.5 or later is required for native web-browser passkeys.",
                         std::nullopt, std::nullopt};
        asyncPromise->settle(std::move(payload));
      }
    }
  });

  return promise;
}

struct AssertionRequestArgs {
  std::string requestId;
  std::string rpId;
  std::string origin;
  std::optional<std::string> topOrigin;
  bool crossOrigin = false;
  std::vector<uint8_t> challenge;
  std::vector<std::vector<uint8_t>> allowCredentialIds;
  std::optional<std::string> userVerification;
  std::vector<uint8_t> nativeWindowHandle;
};

static napi_value jsPerformAssertion(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  if (argc < 1) {
    return createRejectedPromise(
        env, {"invalid-argument", "TypeError", "performAssertion requires an options object.",
              std::nullopt, std::nullopt});
  }
  napi_valuetype argType = napi_undefined;
  if (napi_typeof(env, argv[0], &argType) != napi_ok || argType != napi_object) {
    return createRejectedPromise(
        env, {"invalid-argument", "TypeError", "performAssertion requires an options object.",
              std::nullopt, std::nullopt});
  }

  napi_value opts = argv[0];
  AssertionRequestArgs args;
  std::optional<std::string> reqIdOpt;
  std::optional<std::string> rpIdOpt;
  std::optional<std::string> originOpt;

  if (!getOptionalStringProp(env, opts, "requestId", reqIdOpt) || !reqIdOpt.has_value() ||
      reqIdOpt->empty() || !getOptionalStringProp(env, opts, "rpId", rpIdOpt) ||
      !rpIdOpt.has_value() || rpIdOpt->empty() ||
      !getOptionalStringProp(env, opts, "origin", originOpt) || !originOpt.has_value() ||
      originOpt->empty() || !getOptionalStringProp(env, opts, "topOrigin", args.topOrigin) ||
      !getOptionalBoolProp(env, opts, "crossOrigin", args.crossOrigin, false) ||
      !getOptionalBytesProp(env, opts, "challenge", args.challenge) ||
      args.challenge.empty() ||
      !getOptionalBytesArrayProp(env, opts, "allowCredentialIds", args.allowCredentialIds) ||
      !getOptionalStringProp(env, opts, "userVerification", args.userVerification) ||
      !getOptionalBytesProp(env, opts, "nativeWindowHandle", args.nativeWindowHandle)) {
    return createRejectedPromise(
        env, {"invalid-argument", "TypeError",
              "performAssertion options are missing required fields or have invalid types.",
              std::nullopt, std::nullopt});
  }
  args.requestId = std::move(*reqIdOpt);
  args.rpId = std::move(*rpIdOpt);
  args.origin = std::move(*originOpt);

  if (!isMacOsSupported() || !hasWebBrowserPasskeyEntitlement()) {
    return createRejectedPromise(
        env,
        {"not-supported", "NotSupportedError",
         "macOS web-browser passkey entitlement (com.apple.developer.web-browser.public-key-credential) is not active in this process.",
         std::nullopt, std::nullopt});
  }

  napi_value promise = nullptr;
  auto asyncPromise =
      AuthOperationPromise::create(env, "tilde.passkey.performAssertion", &promise);
  if (!asyncPromise) {
    return promise;
  }

  auto sharedArgs = std::make_shared<AssertionRequestArgs>(std::move(args));

  dispatch_async(dispatch_get_main_queue(), ^{
    @autoreleasepool {
      if (@available(macOS 13.5, *)) {
        NSWindow *window =
            resolvePresentationWindowOnMainThread(sharedArgs->nativeWindowHandle);
        if (window == nil) {
          AuthOperationPayload payload;
          payload.ok = false;
          payload.isRegistration = false;
          payload.error = {
              "failed", "NotAllowedError",
              "No active macOS presentation window is available for passkey assertion.",
              std::nullopt, std::nullopt};
          asyncPromise->settle(std::move(payload));
          return;
        }

        NSData *challengeData = vectorToNSData(sharedArgs->challenge);
        NSString *originStr = utf8ToNSString(sharedArgs->origin);
        ASPublicKeyCredentialClientData *clientData =
            [[ASPublicKeyCredentialClientData alloc] initWithChallenge:challengeData
                                                                origin:originStr];
        if (sharedArgs->crossOrigin) {
          clientData.crossOrigin = ASPublicKeyCredentialClientDataCrossOriginValueCrossOrigin;
          if (sharedArgs->topOrigin.has_value() && !sharedArgs->topOrigin->empty()) {
            clientData.topOrigin = utf8ToNSString(*sharedArgs->topOrigin);
          }
        } else {
          clientData.crossOrigin =
              ASPublicKeyCredentialClientDataCrossOriginValueSameOriginWithAncestors;
        }

        NSString *rpIdStr = utf8ToNSString(sharedArgs->rpId);
        ASAuthorizationPlatformPublicKeyCredentialProvider *provider =
            [[ASAuthorizationPlatformPublicKeyCredentialProvider alloc]
                initWithRelyingPartyIdentifier:rpIdStr];
        ASAuthorizationPlatformPublicKeyCredentialAssertionRequest *request =
            [provider createCredentialAssertionRequestWithClientData:clientData];

        if (!sharedArgs->allowCredentialIds.empty()) {
          NSMutableArray<ASAuthorizationPlatformPublicKeyCredentialDescriptor *> *descriptors =
              [NSMutableArray arrayWithCapacity:sharedArgs->allowCredentialIds.size()];
          for (const auto &credId : sharedArgs->allowCredentialIds) {
            ASAuthorizationPlatformPublicKeyCredentialDescriptor *desc =
                [[ASAuthorizationPlatformPublicKeyCredentialDescriptor alloc]
                    initWithCredentialID:vectorToNSData(credId)];
            [descriptors addObject:desc];
          }
          request.allowedCredentials = descriptors;
        }

        request.userVerificationPreference =
            mapUserVerificationPreference(sharedArgs->userVerification);

        NSString *nsRequestId = utf8ToNSString(sharedArgs->requestId);
        TildePasskeyAuthDelegate *delegate =
            [[TildePasskeyAuthDelegate alloc] initWithRequestId:nsRequestId
                                                 isRegistration:NO
                                                        promise:asyncPromise];
        delegate.presentationWindow = window;

        ASAuthorizationController *controller =
            [[ASAuthorizationController alloc] initWithAuthorizationRequests:@[ request ]];
        controller.delegate = delegate;
        controller.presentationContextProvider = delegate;
        delegate.controller = controller;

        TildePasskeyAuthDelegate *previous = registerActiveRequest(nsRequestId, delegate);
        if (previous != nil) {
          [previous cancelControllerOnMainQueue];
          AuthOperationPayload superseded;
          superseded.ok = false;
          superseded.isRegistration = previous.isRegistration ? true : false;
          superseded.error = {"cancelled", "NotAllowedError",
                              "Superseded by a newer passkey request with the same requestId.",
                              std::nullopt, std::nullopt};
          [previous settleWithPayload:std::move(superseded)];
        }

        [controller performRequests];
      } else {
        AuthOperationPayload payload;
        payload.ok = false;
        payload.isRegistration = false;
        payload.error = {"not-supported", "NotSupportedError",
                         "macOS 13.5 or later is required for native web-browser passkeys.",
                         std::nullopt, std::nullopt};
        asyncPromise->settle(std::move(payload));
      }
    }
  });

  return promise;
}

struct RegistrationRequestArgs {
  std::string requestId;
  std::string rpId;
  std::string origin;
  std::optional<std::string> topOrigin;
  bool crossOrigin = false;
  std::vector<uint8_t> challenge;
  std::string userName;
  std::optional<std::string> userDisplayName;
  std::vector<uint8_t> userId;
  std::vector<std::vector<uint8_t>> excludeCredentialIds;
  std::optional<std::string> attestation;
  std::optional<std::string> userVerification;
  std::vector<uint8_t> nativeWindowHandle;
};

static napi_value jsPerformRegistration(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  if (argc < 1) {
    return createRejectedPromise(
        env, {"invalid-argument", "TypeError",
              "performRegistration requires an options object.", std::nullopt, std::nullopt});
  }
  napi_valuetype argType = napi_undefined;
  if (napi_typeof(env, argv[0], &argType) != napi_ok || argType != napi_object) {
    return createRejectedPromise(
        env, {"invalid-argument", "TypeError",
              "performRegistration requires an options object.", std::nullopt, std::nullopt});
  }

  napi_value opts = argv[0];
  RegistrationRequestArgs args;
  std::optional<std::string> reqIdOpt;
  std::optional<std::string> rpIdOpt;
  std::optional<std::string> originOpt;
  std::optional<std::string> userNameOpt;

  if (!getOptionalStringProp(env, opts, "requestId", reqIdOpt) || !reqIdOpt.has_value() ||
      reqIdOpt->empty() || !getOptionalStringProp(env, opts, "rpId", rpIdOpt) ||
      !rpIdOpt.has_value() || rpIdOpt->empty() ||
      !getOptionalStringProp(env, opts, "origin", originOpt) || !originOpt.has_value() ||
      originOpt->empty() || !getOptionalStringProp(env, opts, "topOrigin", args.topOrigin) ||
      !getOptionalBoolProp(env, opts, "crossOrigin", args.crossOrigin, false) ||
      !getOptionalBytesProp(env, opts, "challenge", args.challenge) ||
      args.challenge.empty() || !getOptionalStringProp(env, opts, "userName", userNameOpt) ||
      !userNameOpt.has_value() ||
      !getOptionalStringProp(env, opts, "userDisplayName", args.userDisplayName) ||
      !getOptionalBytesProp(env, opts, "userId", args.userId) || args.userId.empty() ||
      !getOptionalBytesArrayProp(env, opts, "excludeCredentialIds",
                                 args.excludeCredentialIds) ||
      !getOptionalStringProp(env, opts, "attestation", args.attestation) ||
      !getOptionalStringProp(env, opts, "userVerification", args.userVerification) ||
      !getOptionalBytesProp(env, opts, "nativeWindowHandle", args.nativeWindowHandle)) {
    return createRejectedPromise(
        env, {"invalid-argument", "TypeError",
              "performRegistration options are missing required fields or have invalid types.",
              std::nullopt, std::nullopt});
  }
  args.requestId = std::move(*reqIdOpt);
  args.rpId = std::move(*rpIdOpt);
  args.origin = std::move(*originOpt);
  args.userName = std::move(*userNameOpt);

  if (!isMacOsSupported() || !hasWebBrowserPasskeyEntitlement()) {
    return createRejectedPromise(
        env,
        {"not-supported", "NotSupportedError",
         "macOS web-browser passkey entitlement (com.apple.developer.web-browser.public-key-credential) is not active in this process.",
         std::nullopt, std::nullopt});
  }

  napi_value promise = nullptr;
  auto asyncPromise =
      AuthOperationPromise::create(env, "tilde.passkey.performRegistration", &promise);
  if (!asyncPromise) {
    return promise;
  }

  auto sharedArgs = std::make_shared<RegistrationRequestArgs>(std::move(args));

  dispatch_async(dispatch_get_main_queue(), ^{
    @autoreleasepool {
      if (@available(macOS 13.5, *)) {
        NSWindow *window =
            resolvePresentationWindowOnMainThread(sharedArgs->nativeWindowHandle);
        if (window == nil) {
          AuthOperationPayload payload;
          payload.ok = false;
          payload.isRegistration = true;
          payload.error = {
              "failed", "NotAllowedError",
              "No active macOS presentation window is available for passkey registration.",
              std::nullopt, std::nullopt};
          asyncPromise->settle(std::move(payload));
          return;
        }

        NSData *challengeData = vectorToNSData(sharedArgs->challenge);
        NSString *originStr = utf8ToNSString(sharedArgs->origin);
        ASPublicKeyCredentialClientData *clientData =
            [[ASPublicKeyCredentialClientData alloc] initWithChallenge:challengeData
                                                                origin:originStr];
        if (sharedArgs->crossOrigin) {
          clientData.crossOrigin = ASPublicKeyCredentialClientDataCrossOriginValueCrossOrigin;
          if (sharedArgs->topOrigin.has_value() && !sharedArgs->topOrigin->empty()) {
            clientData.topOrigin = utf8ToNSString(*sharedArgs->topOrigin);
          }
        } else {
          clientData.crossOrigin =
              ASPublicKeyCredentialClientDataCrossOriginValueSameOriginWithAncestors;
        }

        NSString *rpIdStr = utf8ToNSString(sharedArgs->rpId);
        NSString *userNameStr = utf8ToNSString(sharedArgs->userName);
        NSData *userIdData = vectorToNSData(sharedArgs->userId);

        ASAuthorizationPlatformPublicKeyCredentialProvider *provider =
            [[ASAuthorizationPlatformPublicKeyCredentialProvider alloc]
                initWithRelyingPartyIdentifier:rpIdStr];
        ASAuthorizationPlatformPublicKeyCredentialRegistrationRequest *request =
            [provider createCredentialRegistrationRequestWithClientData:clientData
                                                                   name:userNameStr
                                                                 userID:userIdData];

        if (sharedArgs->userDisplayName.has_value() && !sharedArgs->userDisplayName->empty()) {
          request.displayName = utf8ToNSString(*sharedArgs->userDisplayName);
        } else if (userNameStr.length > 0) {
          request.displayName = userNameStr;
        }

        if (!sharedArgs->excludeCredentialIds.empty() &&
            [request respondsToSelector:@selector(setExcludedCredentials:)]) {
          NSMutableArray<ASAuthorizationPlatformPublicKeyCredentialDescriptor *> *descriptors =
              [NSMutableArray arrayWithCapacity:sharedArgs->excludeCredentialIds.size()];
          for (const auto &credId : sharedArgs->excludeCredentialIds) {
            ASAuthorizationPlatformPublicKeyCredentialDescriptor *desc =
                [[ASAuthorizationPlatformPublicKeyCredentialDescriptor alloc]
                    initWithCredentialID:vectorToNSData(credId)];
            [descriptors addObject:desc];
          }
          request.excludedCredentials = descriptors;
        }

        request.attestationPreference = mapAttestationKind(sharedArgs->attestation);
        request.userVerificationPreference =
            mapUserVerificationPreference(sharedArgs->userVerification);

        NSString *nsRequestId = utf8ToNSString(sharedArgs->requestId);
        TildePasskeyAuthDelegate *delegate =
            [[TildePasskeyAuthDelegate alloc] initWithRequestId:nsRequestId
                                                 isRegistration:YES
                                                        promise:asyncPromise];
        delegate.presentationWindow = window;

        ASAuthorizationController *controller =
            [[ASAuthorizationController alloc] initWithAuthorizationRequests:@[ request ]];
        controller.delegate = delegate;
        controller.presentationContextProvider = delegate;
        delegate.controller = controller;

        TildePasskeyAuthDelegate *previous = registerActiveRequest(nsRequestId, delegate);
        if (previous != nil) {
          [previous cancelControllerOnMainQueue];
          AuthOperationPayload superseded;
          superseded.ok = false;
          superseded.isRegistration = previous.isRegistration ? true : false;
          superseded.error = {"cancelled", "NotAllowedError",
                              "Superseded by a newer passkey request with the same requestId.",
                              std::nullopt, std::nullopt};
          [previous settleWithPayload:std::move(superseded)];
        }

        [controller performRequests];
      } else {
        AuthOperationPayload payload;
        payload.ok = false;
        payload.isRegistration = true;
        payload.error = {"not-supported", "NotSupportedError",
                         "macOS 13.5 or later is required for native web-browser passkeys.",
                         std::nullopt, std::nullopt};
        asyncPromise->settle(std::move(payload));
      }
    }
  });

  return promise;
}

static napi_value jsCancel(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr};
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);

  std::string requestId;
  bool cancelled = false;

  if (argc >= 1 && readJsString(env, argv[0], requestId) && !requestId.empty()) {
    @autoreleasepool {
      NSString *nsRequestId = utf8ToNSString(requestId);
      TildePasskeyAuthDelegate *delegate = takeActiveRequest(nsRequestId);
      if (delegate != nil) {
        cancelled = true;
        [delegate cancelControllerOnMainQueue];
        AuthOperationPayload payload;
        payload.ok = false;
        payload.isRegistration = delegate.isRegistration ? true : false;
        payload.error = {"cancelled", "NotAllowedError",
                         "The passkey request was cancelled.", std::nullopt, std::nullopt};
        [delegate settleWithPayload:std::move(payload)];
      }
    }
  }

  napi_value result = nullptr;
  napi_get_boolean(env, cancelled, &result);
  return result;
}

static napi_value initModule(napi_env env, napi_value exports) {
  napi_property_descriptor descriptors[] = {
      {"getCapability", nullptr, jsGetCapability, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"requestAuthorization", nullptr, jsRequestAuthorization, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"listPlatformCredentials", nullptr, jsListPlatformCredentials, nullptr, nullptr,
       nullptr, napi_default, nullptr},
      {"performAssertion", nullptr, jsPerformAssertion, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"performRegistration", nullptr, jsPerformRegistration, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"cancel", nullptr, jsCancel, nullptr, nullptr, nullptr, napi_default, nullptr},
  };

  napi_define_properties(env, exports, sizeof(descriptors) / sizeof(descriptors[0]),
                         descriptors);
  return exports;
}

}  // namespace tilde_passkey

NAPI_MODULE(NODE_GYP_MODULE_NAME, tilde_passkey::initModule)
