import AppKit
import Foundation
import NaturalLanguage
import SwiftUI
import Translation

// MARK: - CLI Configuration

private struct HelperConfig {
  var selfTest: Bool = false
  var idleTimeoutSeconds: Double = 0
}

private func printUsage() {
  fputs(
    "Usage: tilde-translate-helper [--idle-timeout <seconds>] [--self-test]\n",
    stderr
  )
}

private func parseArgs() -> HelperConfig {
  var config = HelperConfig()
  let args = Array(CommandLine.arguments.dropFirst())
  var index = 0
  while index < args.count {
    let arg = args[index]
    switch arg {
    case "--self-test":
      config.selfTest = true
      index += 1
    case "--idle-timeout":
      guard index + 1 < args.count,
        let value = Double(args[index + 1]),
        value.isFinite,
        value >= 0
      else {
        fputs("error: --idle-timeout requires a non-negative number of seconds\n", stderr)
        exit(2)
      }
      config.idleTimeoutSeconds = value
      index += 2
    case let s where s.hasPrefix("--idle-timeout="):
      let raw = String(s.dropFirst("--idle-timeout=".count))
      guard let value = Double(raw), value.isFinite, value >= 0 else {
        fputs("error: --idle-timeout requires a non-negative number of seconds\n", stderr)
        exit(2)
      }
      config.idleTimeoutSeconds = value
      index += 1
    case "-h", "--help":
      printUsage()
      exit(0)
    default:
      fputs("error: unknown argument: \(arg)\n", stderr)
      printUsage()
      exit(2)
    }
  }
  return config
}

// MARK: - NDJSON Wire Types

private let PROTOCOL_VERSION = 1

private struct HelperCapabilities: Encodable, Sendable {
  let naturalLanguage: Bool
  let translationFramework: Bool
  let headlessInstalled: Bool
  let macosVersion: String

  static func current() -> HelperCapabilities {
    let v = ProcessInfo.processInfo.operatingSystemVersion
    let versionStr = "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"
    let hasTranslation: Bool
    if #available(macOS 15.0, *) {
      hasTranslation = true
    } else {
      hasTranslation = false
    }
    let hasHeadless: Bool
    #if TILDE_HAS_MACOS26_SDK
    if #available(macOS 26.0, *) {
      hasHeadless = true
    } else {
      hasHeadless = false
    }
    #else
    hasHeadless = false
    #endif
    return HelperCapabilities(
      naturalLanguage: true,
      translationFramework: hasTranslation,
      headlessInstalled: hasHeadless,
      macosVersion: versionStr
    )
  }
}

private struct SelfTestCheckPayload: Encodable, Sendable {
  let detectedLanguage: String?
}

private struct ReadyBanner: Encodable, Sendable {
  let type: String = "ready"
  let selfTest: Bool?
  let protocolVersion: Int
  let capabilities: HelperCapabilities
  let selfTestCheck: SelfTestCheckPayload?
}

private struct ErrorBody: Encodable, Sendable {
  let code: String
  let message: String
}

private struct ErrorResponse: Encodable, Sendable {
  let id: String
  let ok: Bool = false
  let error: ErrorBody
}

private struct SuccessResponse<ResultPayload: Encodable>: Encodable {
  let id: String
  let ok: Bool = true
  let result: ResultPayload
}

private struct IncomingTranslateItem: Decodable, Sendable {
  let id: String?
  let text: String
}

private struct IncomingRequest: Decodable, Sendable {
  let id: String?
  let cmd: String?
  let text: String?
  let maxHypotheses: Int?
  let languageConstraints: [String]?
  let source: String?
  let target: String?
  let items: [IncomingTranslateItem]?
  let texts: [String]?
  let allowDownloadUI: Bool?
  let targetId: String?
}

private struct PingResult: Encodable, Sendable {
  let pong: Bool
  let capabilities: HelperCapabilities
}

private struct LanguageHypothesisDTO: Encodable, Sendable {
  let language: String
  let confidence: Double
}

private struct DetectResult: Encodable, Sendable {
  let language: String?
  let confidence: Double
  let hypotheses: [LanguageHypothesisDTO]
}

private struct SupportedLanguageDTO: Encodable, Sendable {
  let identifier: String
  let languageCode: String
  let script: String?
  let region: String?
  let displayName: String
  let nativeName: String
  let statusToTarget: String?
}

private struct LanguagesResult: Encodable, Sendable {
  let languages: [SupportedLanguageDTO]
}

private struct AvailabilityResult: Encodable, Sendable {
  let source: String?
  let target: String
  let status: String
}

private struct PrepareResult: Encodable, Sendable {
  let source: String
  let target: String
  let status: String
  let prepared: Bool
}

private struct TranslatedItemDTO: Encodable, Sendable {
  let id: String
  let text: String
}

private struct TranslateResult: Encodable, Sendable {
  let source: String
  let target: String
  let usedHeadless: Bool
  let translations: [TranslatedItemDTO]
}

private struct CancelResult: Encodable, Sendable {
  let targetId: String
  let cancelled: Bool
}

private struct ShutdownResult: Encodable, Sendable {
  let shuttingDown: Bool
}

// MARK: - Output Helpers

private let stdoutQueue = DispatchQueue(label: "com.tilde.translate-helper.stdout")
private let jsonEncoder: JSONEncoder = {
  let encoder = JSONEncoder()
  encoder.outputFormatting = [.withoutEscapingSlashes]
  return encoder
}()

@discardableResult
private func emitJSONLine(_ line: String) -> Bool {
  var ok = true
  stdoutQueue.sync {
    let payload = line + "\n"
    let rc = payload.withCString { cstr -> Int32 in
      fputs(cstr, stdout)
    }
    if rc == EOF || fflush(stdout) != 0 || ferror(stdout) != 0 {
      ok = false
    }
  }
  return ok
}

@discardableResult
private func emitEncodable<T: Encodable>(_ value: T) -> Bool {
  do {
    let data = try jsonEncoder.encode(value)
    guard let line = String(data: data, encoding: .utf8) else {
      return false
    }
    return emitJSONLine(line)
  } catch {
    fputs("error: failed to encode JSON response: \(error)\n", stderr)
    return false
  }
}

private struct HelperCommandError: Error, Sendable {
  let code: String
  let message: String
}

// MARK: - NaturalLanguage Detection

private func detectLanguage(
  text: String,
  maxHypotheses: Int = 3,
  languageConstraints: [String]? = nil
) -> DetectResult {
  let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty else {
    return DetectResult(language: nil, confidence: 0, hypotheses: [])
  }

  let limit = max(1, min(maxHypotheses, 10))
  let recognizer = NLLanguageRecognizer()
  if let constraints = languageConstraints, !constraints.isEmpty {
    let mapped = constraints
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
      .map { NLLanguage(rawValue: $0) }
    if !mapped.isEmpty {
      recognizer.languageConstraints = mapped
    }
  }

  recognizer.processString(trimmed)
  let rawHypotheses = recognizer.languageHypotheses(withMaximum: limit)
  let sorted = rawHypotheses
    .filter { $0.key != .undetermined && $0.value > 0 }
    .sorted { lhs, rhs in
      if lhs.value != rhs.value {
        return lhs.value > rhs.value
      }
      return lhs.key.rawValue < rhs.key.rawValue
    }

  let hypotheses = sorted.map {
    LanguageHypothesisDTO(language: $0.key.rawValue, confidence: $0.value)
  }

  if let dominant = recognizer.dominantLanguage, dominant != .undetermined {
    let conf = rawHypotheses[dominant] ?? hypotheses.first(where: { $0.language == dominant.rawValue })?.confidence ?? 0
    return DetectResult(
      language: dominant.rawValue,
      confidence: conf,
      hypotheses: hypotheses
    )
  }

  if let top = hypotheses.first {
    return DetectResult(
      language: top.language,
      confidence: top.confidence,
      hypotheses: hypotheses
    )
  }

  return DetectResult(language: nil, confidence: 0, hypotheses: [])
}

// MARK: - Translation Framework Helpers (macOS 15+ / macOS 26+)

@available(macOS 15.0, *)
private func statusString(_ status: LanguageAvailability.Status) -> String {
  switch status {
  case .installed:
    return "installed"
  case .supported:
    return "supported"
  case .unsupported:
    return "unsupported"
  @unknown default:
    return "unsupported"
  }
}

@available(macOS 15.0, *)
private func mapTranslationError(_ error: Error) -> HelperCommandError {
  if error is CancellationError {
    return HelperCommandError(code: "cancelled", message: "Translation cancelled")
  }
  if let helperError = error as? HelperCommandError {
    return helperError
  }
  #if TILDE_HAS_MACOS26_SDK
  if #available(macOS 26.0, *) {
    if TranslationError.alreadyCancelled ~= error {
      return HelperCommandError(code: "cancelled", message: error.localizedDescription)
    }
    if TranslationError.notInstalled ~= error {
      return HelperCommandError(code: "not_installed", message: error.localizedDescription)
    }
  }
  #endif
  if TranslationError.unsupportedSourceLanguage ~= error {
    return HelperCommandError(code: "unsupported_source_language", message: error.localizedDescription)
  }
  if TranslationError.unsupportedTargetLanguage ~= error {
    return HelperCommandError(code: "unsupported_target_language", message: error.localizedDescription)
  }
  if TranslationError.unsupportedLanguagePairing ~= error {
    return HelperCommandError(code: "unsupported_language_pairing", message: error.localizedDescription)
  }
  if TranslationError.unableToIdentifyLanguage ~= error {
    return HelperCommandError(code: "unable_to_identify_language", message: error.localizedDescription)
  }
  if TranslationError.nothingToTranslate ~= error {
    return HelperCommandError(code: "nothing_to_translate", message: error.localizedDescription)
  }
  if TranslationError.internalError ~= error {
    return HelperCommandError(code: "internal_error", message: error.localizedDescription)
  }
  return HelperCommandError(code: "translation_failed", message: error.localizedDescription)
}

private struct NormalizedTranslateItem: Sendable {
  let id: String
  let text: String
  let isWhitespaceOnly: Bool
}

private func normalizeTranslateItems(_ request: IncomingRequest) -> [NormalizedTranslateItem]? {
  if let items = request.items {
    return items.enumerated().map { idx, item in
      let itemId = (item.id?.isEmpty == false) ? item.id! : String(idx)
      let whitespaceOnly = item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      return NormalizedTranslateItem(id: itemId, text: item.text, isWhitespaceOnly: whitespaceOnly)
    }
  }
  if let texts = request.texts {
    return texts.enumerated().map { idx, text in
      let whitespaceOnly = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      return NormalizedTranslateItem(id: String(idx), text: text, isWhitespaceOnly: whitespaceOnly)
    }
  }
  return nil
}

@available(macOS 15.0, *)
private func executeBatchOnSession(
  session: TranslationSession,
  items: [NormalizedTranslateItem],
  prepareFirst: Bool
) async throws -> [TranslatedItemDTO] {
  try Task.checkCancellation()
  if prepareFirst {
    try await session.prepareTranslation()
    try Task.checkCancellation()
  }

  var requests: [TranslationSession.Request] = []
  var indexByClientId: [String: Int] = [:]
  requests.reserveCapacity(items.count)

  for (idx, item) in items.enumerated() where !item.isWhitespaceOnly {
    let clientId = "i\(idx)"
    indexByClientId[clientId] = idx
    requests.append(TranslationSession.Request(sourceText: item.text, clientIdentifier: clientId))
  }

  guard !requests.isEmpty else {
    return items.map { TranslatedItemDTO(id: $0.id, text: $0.text) }
  }

  let responses = try await session.translations(from: requests)
  try Task.checkCancellation()

  var translatedTexts = items.map { $0.text }
  for response in responses {
    if let clientId = response.clientIdentifier, let idx = indexByClientId[clientId] {
      translatedTexts[idx] = response.targetText
    }
  }

  return items.enumerated().map { idx, item in
    TranslatedItemDTO(id: item.id, text: translatedTexts[idx])
  }
}

// MARK: - macOS 26+ Headless Session Pool

#if TILDE_HAS_MACOS26_SDK
@available(macOS 26.0, *)
private final class UncheckedSendableSession: @unchecked Sendable {
  let session: TranslationSession
  init(_ session: TranslationSession) {
    self.session = session
  }
}

@available(macOS 26.0, *)
private actor HeadlessSessionPool {
  private var idleByPairKey: [String: UncheckedSendableSession] = [:]
  private var lruKeys: [String] = []
  private let maxCachedPairs = 8

  private func pairKey(source: Locale.Language, target: Locale.Language) -> String {
    "\(source.minimalIdentifier)->\(target.minimalIdentifier)"
  }

  func checkout(source: Locale.Language, target: Locale.Language) -> UncheckedSendableSession {
    let key = pairKey(source: source, target: target)
    if let existing = idleByPairKey.removeValue(forKey: key) {
      lruKeys.removeAll { $0 == key }
      return existing
    }
    return UncheckedSendableSession(TranslationSession(installedSource: source, target: target))
  }

  func checkin(_ box: UncheckedSendableSession, source: Locale.Language, target: Locale.Language) {
    let key = pairKey(source: source, target: target)
    idleByPairKey[key] = box
    lruKeys.removeAll { $0 == key }
    lruKeys.append(key)
    while lruKeys.count > maxCachedPairs {
      let oldest = lruKeys.removeFirst()
      idleByPairKey.removeValue(forKey: oldest)
    }
  }

  func clearAll() {
    idleByPairKey.removeAll()
    lruKeys.removeAll()
  }
}
#endif

// MARK: - On-Demand SwiftUI .translationTask Window Host (macOS 15+ / Language Pack Download)

@available(macOS 15.0, *)
private enum SwiftUISessionJob: Sendable {
  case prepareOnly
  case translate(items: [NormalizedTranslateItem], prepareFirst: Bool)
}

@available(macOS 15.0, *)
private enum SwiftUISessionOutcome: Sendable {
  case prepared
  case translated([TranslatedItemDTO])
}

@available(macOS 15.0, *)
private struct TranslationHostView: View {
  let configuration: TranslationSession.Configuration
  let onSession: (TranslationSession) async -> Void

  var body: some View {
    Color.clear
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .translationTask(configuration) { session in
        await onSession(session)
      }
  }
}

@available(macOS 15.0, *)
@MainActor
private final class TranslationWindowDelegate: NSObject, NSWindowDelegate {
  private let onClose: () -> Void

  init(onClose: @escaping () -> Void) {
    self.onClose = onClose
  }

  func windowWillClose(_ notification: Notification) {
    onClose()
  }
}

@available(macOS 15.0, *)
@MainActor
private final class SwiftUITranslationWindowHost {
  static let shared = SwiftUITranslationWindowHost()

  private var isBusy = false
  private var waiters: [CheckedContinuation<Void, Never>] = []
  private var activeWindow: NSWindow?
  private var activeDelegate: TranslationWindowDelegate?
  private var activeCancel: (() -> Void)?

  private func acquireLock() async {
    if !isBusy {
      isBusy = true
      return
    }
    await withCheckedContinuation { continuation in
      waiters.append(continuation)
    }
  }

  private func releaseLock() {
    if !waiters.isEmpty {
      let next = waiters.removeFirst()
      next.resume()
    } else {
      isBusy = false
    }
  }

  func cancelActive() {
    activeCancel?()
  }

  func run(
    requestId: String,
    source: Locale.Language?,
    target: Locale.Language,
    job: SwiftUISessionJob,
    presentForDownloadSheet: Bool,
    registerCancel: @escaping (@escaping @Sendable () -> Void) -> Void
  ) async throws -> SwiftUISessionOutcome {
    await acquireLock()
    defer { releaseLock() }

    try Task.checkCancellation()

    return try await withCheckedThrowingContinuation { continuation in
      var settled = false
      #if TILDE_HAS_MACOS26_SDK
      var activeSession: TranslationSession?
      #endif
      var sessionTask: Task<Result<SwiftUISessionOutcome, Error>, Never>?

      let finish: (Result<SwiftUISessionOutcome, Error>) -> Void = { [weak self] result in
        guard !settled else { return }
        settled = true

        sessionTask?.cancel()
        sessionTask = nil

        #if TILDE_HAS_MACOS26_SDK
        if #available(macOS 26.0, *), let s = activeSession {
          s.cancel()
        }
        activeSession = nil
        #endif

        if let self = self {
          self.activeCancel = nil
          if let win = self.activeWindow {
            self.activeWindow = nil
            self.activeDelegate = nil
            win.delegate = nil
            win.orderOut(nil)
            win.contentView = nil
            win.close()
          }
          if presentForDownloadSheet {
            NSApp.setActivationPolicy(.prohibited)
          }
        }

        continuation.resume(with: result)
      }

      let cancelHandler: () -> Void = {
        finish(.failure(HelperCommandError(code: "cancelled", message: "Translation cancelled")))
      }

      self.activeCancel = cancelHandler
      registerCancel {
        Task { @MainActor in
          cancelHandler()
        }
      }

      if presentForDownloadSheet {
        NSApp.setActivationPolicy(.accessory)
      }

      let config = TranslationSession.Configuration(source: source, target: target)
      let hostView = TranslationHostView(configuration: config) { session in
        #if TILDE_HAS_MACOS26_SDK
        await MainActor.run {
          activeSession = session
        }
        #endif

        let workTask = Task { () -> Result<SwiftUISessionOutcome, Error> in
          do {
            try Task.checkCancellation()
            switch job {
            case .prepareOnly:
              try await session.prepareTranslation()
              try Task.checkCancellation()
              return .success(.prepared)
            case let .translate(items, prepareFirst):
              let translated = try await executeBatchOnSession(
                session: session,
                items: items,
                prepareFirst: prepareFirst
              )
              return .success(.translated(translated))
            }
          } catch {
            return .failure(mapTranslationError(error))
          }
        }

        await MainActor.run {
          if settled {
            workTask.cancel()
          } else {
            sessionTask = workTask
          }
        }

        let result = await workTask.value
        await MainActor.run {
          finish(result)
        }
      }

      let hostingView = NSHostingView(rootView: hostView)
      let rect = presentForDownloadSheet
        ? NSRect(x: 0, y: 0, width: 320, height: 120)
        : NSRect(x: -10000, y: -10000, width: 1, height: 1)
      let style: NSWindow.StyleMask = presentForDownloadSheet
        ? [.titled, .closable]
        : [.borderless]

      let window = NSWindow(
        contentRect: rect,
        styleMask: style,
        backing: .buffered,
        defer: false
      )
      window.isReleasedWhenClosed = false
      window.contentView = hostingView

      let delegate = TranslationWindowDelegate {
        finish(.failure(HelperCommandError(code: "cancelled", message: "Translation window closed")))
      }
      window.delegate = delegate
      self.activeWindow = window
      self.activeDelegate = delegate

      if presentForDownloadSheet {
        window.title = "Tilde Translation"
        window.isOpaque = false
        window.alphaValue = 0.01
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
      } else {
        window.isOpaque = false
        window.alphaValue = 0.0
        window.ignoresMouseEvents = true
        window.orderBack(nil)
      }

      _ = requestId
    }
  }
}

// MARK: - Helper Coordinator & Request Multiplexing

private final class ActiveRequestState {
  var task: Task<Void, Never>?
  var onCancel: (@Sendable () -> Void)?
  var cancelled: Bool = false
  var responded: Bool = false
}

private final class TranslateHelperDaemon: @unchecked Sendable {
  private let idleTimeoutSeconds: Double
  private let stateLock = NSLock()
  private var activeRequests: [String: ActiveRequestState] = [:]
  private var shuttingDown = false
  private var idleTimer: DispatchSourceTimer?
  private var sigTermSource: DispatchSourceSignal?
  private var sigIntSource: DispatchSourceSignal?
  private let lifecycleQueue = DispatchQueue(label: "com.tilde.translate-helper.lifecycle")

  // Stored as AnyObject to avoid @available on stored property
  private let headlessPoolBox: AnyObject?

  init(idleTimeoutSeconds: Double) {
    self.idleTimeoutSeconds = idleTimeoutSeconds
    #if TILDE_HAS_MACOS26_SDK
    if #available(macOS 26.0, *) {
      self.headlessPoolBox = HeadlessSessionPool()
    } else {
      self.headlessPoolBox = nil
    }
    #else
    self.headlessPoolBox = nil
    #endif
  }

  func start() {
    installSignalHandlers()
    installStdinReader()
    armIdleTimerIfNeeded()

    let ready = ReadyBanner(
      selfTest: nil,
      protocolVersion: PROTOCOL_VERSION,
      capabilities: HelperCapabilities.current(),
      selfTestCheck: nil
    )
    if !emitEncodable(ready) {
      shutdown(code: 0)
    }
  }

  private func installSignalHandlers() {
    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)

    let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: lifecycleQueue)
    term.setEventHandler { [weak self] in
      self?.shutdown(code: 0)
    }
    term.resume()
    self.sigTermSource = term

    let interrupt = DispatchSource.makeSignalSource(signal: SIGINT, queue: lifecycleQueue)
    interrupt.setEventHandler { [weak self] in
      self?.shutdown(code: 0)
    }
    interrupt.resume()
    self.sigIntSource = interrupt
  }

  private func installStdinReader() {
    let thread = Thread { [weak self] in
      var chunk = [UInt8](repeating: 0, count: 16_384)
      var lineBuffer = Data()
      while true {
        let bytesRead = read(STDIN_FILENO, &chunk, chunk.count)
        if bytesRead > 0 {
          lineBuffer.append(chunk, count: bytesRead)
          while let newlineIdx = lineBuffer.firstIndex(of: 0x0A) {
            let lineData = lineBuffer.subdata(in: lineBuffer.startIndex..<newlineIdx)
            lineBuffer.removeSubrange(lineBuffer.startIndex...newlineIdx)
            self?.handleRawLine(lineData)
          }
          continue
        }
        if bytesRead == 0 {
          if !lineBuffer.isEmpty {
            self?.handleRawLine(lineBuffer)
            lineBuffer.removeAll(keepingCapacity: false)
          }
          self?.shutdown(code: 0)
          return
        }
        if errno == EINTR {
          continue
        }
        self?.shutdown(code: 0)
        return
      }
    }
    thread.name = "com.tilde.translate-helper.stdin"
    thread.start()
  }

  private func armIdleTimerIfNeeded() {
    guard idleTimeoutSeconds > 0 else { return }
    lifecycleQueue.async { [weak self] in
      guard let self = self else { return }
      self.idleTimer?.cancel()
      self.idleTimer = nil

      let hasActive: Bool = self.withStateLock { !self.activeRequests.isEmpty || self.shuttingDown }
      if hasActive { return }

      let timer = DispatchSource.makeTimerSource(queue: self.lifecycleQueue)
      timer.schedule(deadline: .now() + self.idleTimeoutSeconds)
      timer.setEventHandler { [weak self] in
        guard let self = self else { return }
        let stillIdle = self.withStateLock { self.activeRequests.isEmpty && !self.shuttingDown }
        if stillIdle {
          self.shutdown(code: 0)
        }
      }
      timer.resume()
      self.idleTimer = timer
    }
  }

  private func disarmIdleTimer() {
    guard idleTimeoutSeconds > 0 else { return }
    lifecycleQueue.async { [weak self] in
      self?.idleTimer?.cancel()
      self?.idleTimer = nil
    }
  }

  private func withStateLock<T>(_ body: () -> T) -> T {
    stateLock.lock()
    defer { stateLock.unlock() }
    return body()
  }

  func shutdown(code: Int32) {
    let cancelCallbacks: [(@Sendable () -> Void)] = withStateLock {
      guard !shuttingDown else { return [] }
      shuttingDown = true
      var cbs: [(@Sendable () -> Void)] = []
      for (_, req) in activeRequests {
        req.cancelled = true
        req.task?.cancel()
        if let cb = req.onCancel {
          cbs.append(cb)
        }
      }
      activeRequests.removeAll()
      return cbs
    }

    for cb in cancelCallbacks {
      cb()
    }

    lifecycleQueue.async { [weak self] in
      self?.idleTimer?.cancel()
      self?.idleTimer = nil
      self?.sigTermSource?.cancel()
      self?.sigTermSource = nil
      self?.sigIntSource?.cancel()
      self?.sigIntSource = nil

      stdoutQueue.sync {
        _ = fflush(stdout)
      }
      exit(code)
    }
  }

  private func handleRawLine(_ data: Data) {
    guard var line = String(data: data, encoding: .utf8) else {
      return
    }
    if line.hasSuffix("\r") {
      line.removeLast()
    }
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }

    let request: IncomingRequest
    do {
      request = try JSONDecoder().decode(IncomingRequest.self, from: Data(trimmed.utf8))
    } catch {
      _ = emitEncodable(
        ErrorResponse(
          id: "",
          error: ErrorBody(code: "invalid_json", message: "Malformed JSON request: \(error.localizedDescription)")
        )
      )
      return
    }

    guard let requestId = request.id, !requestId.isEmpty else {
      _ = emitEncodable(
        ErrorResponse(
          id: "",
          error: ErrorBody(code: "invalid_request", message: "Missing non-empty request 'id'")
        )
      )
      return
    }

    guard let cmd = request.cmd, !cmd.isEmpty else {
      _ = emitEncodable(
        ErrorResponse(
          id: requestId,
          error: ErrorBody(code: "invalid_request", message: "Missing non-empty request 'cmd'")
        )
      )
      return
    }

    switch cmd {
    case "ping":
      let ok = emitEncodable(
        SuccessResponse(
          id: requestId,
          result: PingResult(pong: true, capabilities: HelperCapabilities.current())
        )
      )
      if !ok { shutdown(code: 0) }
      armIdleTimerIfNeeded()

    case "cancel":
      handleCancelCommand(requestId: requestId, targetId: request.targetId)

    case "shutdown":
      _ = emitEncodable(SuccessResponse(id: requestId, result: ShutdownResult(shuttingDown: true)))
      shutdown(code: 0)

    case "detect", "languages", "availability", "prepare", "translate":
      dispatchAsyncCommand(requestId: requestId, cmd: cmd, request: request)

    default:
      _ = emitEncodable(
        ErrorResponse(
          id: requestId,
          error: ErrorBody(code: "unknown_command", message: "Unknown command '\(cmd)'")
        )
      )
    }
  }

  private func handleCancelCommand(requestId: String, targetId: String?) {
    guard let targetId = targetId, !targetId.isEmpty else {
      _ = emitEncodable(
        ErrorResponse(
          id: requestId,
          error: ErrorBody(code: "invalid_request", message: "cancel requires non-empty 'targetId'")
        )
      )
      return
    }

    var cancelCb: (@Sendable () -> Void)?
    var shouldEmitTargetCancelled = false

    let found: Bool = withStateLock {
      guard let state = activeRequests[targetId] else {
        return false
      }
      state.cancelled = true
      state.task?.cancel()
      cancelCb = state.onCancel
      state.onCancel = nil
      if !state.responded {
        state.responded = true
        shouldEmitTargetCancelled = true
      }
      activeRequests.removeValue(forKey: targetId)
      return true
    }

    cancelCb?()

    if shouldEmitTargetCancelled {
      _ = emitEncodable(
        ErrorResponse(
          id: targetId,
          error: ErrorBody(code: "cancelled", message: "Request cancelled")
        )
      )
    }

    _ = emitEncodable(
      SuccessResponse(
        id: requestId,
        result: CancelResult(targetId: targetId, cancelled: found)
      )
    )
    armIdleTimerIfNeeded()
  }

  private func registerCancelHook(requestId: String, hook: @escaping @Sendable () -> Void) {
    let alreadyCancelled: Bool = withStateLock {
      guard let state = activeRequests[requestId] else {
        return true
      }
      if state.cancelled {
        return true
      }
      state.onCancel = hook
      return false
    }
    if alreadyCancelled {
      hook()
    }
  }

  private func clearCancelHook(requestId: String) {
    withStateLock {
      activeRequests[requestId]?.onCancel = nil
    }
  }

  private func finishRequestSuccess<T: Encodable>(requestId: String, result: T) {
    let shouldEmit: Bool = withStateLock {
      guard let state = activeRequests.removeValue(forKey: requestId) else {
        return false
      }
      if state.responded || state.cancelled {
        return false
      }
      state.responded = true
      state.onCancel = nil
      return true
    }
    if shouldEmit {
      if !emitEncodable(SuccessResponse(id: requestId, result: result)) {
        shutdown(code: 0)
        return
      }
    }
    armIdleTimerIfNeeded()
  }

  private func finishRequestError(requestId: String, code: String, message: String) {
    let shouldEmit: Bool = withStateLock {
      guard let state = activeRequests.removeValue(forKey: requestId) else {
        return false
      }
      if state.responded {
        return false
      }
      state.responded = true
      state.onCancel = nil
      return true
    }
    if shouldEmit {
      if !emitEncodable(ErrorResponse(id: requestId, error: ErrorBody(code: code, message: message))) {
        shutdown(code: 0)
        return
      }
    }
    armIdleTimerIfNeeded()
  }

  private func dispatchAsyncCommand(requestId: String, cmd: String, request: IncomingRequest) {
    disarmIdleTimer()

    let state = ActiveRequestState()
    let registered: Bool = withStateLock {
      if shuttingDown { return false }
      if activeRequests[requestId] != nil { return false }
      activeRequests[requestId] = state
      return true
    }

    guard registered else {
      _ = emitEncodable(
        ErrorResponse(
          id: requestId,
          error: ErrorBody(code: "invalid_request", message: "Duplicate or rejected request id '\(requestId)'")
        )
      )
      return
    }

    let task = Task.detached(priority: .userInitiated) { [weak self] in
      guard let self = self else { return }
      do {
        switch cmd {
        case "detect":
          guard let text = request.text else {
            throw HelperCommandError(code: "invalid_request", message: "detect requires 'text'")
          }
          let result = detectLanguage(
            text: text,
            maxHypotheses: request.maxHypotheses ?? 3,
            languageConstraints: request.languageConstraints
          )
          self.finishRequestSuccess(requestId: requestId, result: result)

        case "languages":
          let result = try await self.handleLanguages(target: request.target)
          self.finishRequestSuccess(requestId: requestId, result: result)

        case "availability":
          let result = try await self.handleAvailability(
            source: request.source,
            text: request.text,
            target: request.target
          )
          self.finishRequestSuccess(requestId: requestId, result: result)

        case "prepare":
          let result = try await self.handlePrepare(
            requestId: requestId,
            source: request.source,
            target: request.target,
            allowDownloadUI: request.allowDownloadUI ?? true
          )
          self.finishRequestSuccess(requestId: requestId, result: result)

        case "translate":
          let result = try await self.handleTranslate(
            requestId: requestId,
            request: request
          )
          self.finishRequestSuccess(requestId: requestId, result: result)

        default:
          throw HelperCommandError(code: "unknown_command", message: "Unknown command '\(cmd)'")
        }
      } catch let err as HelperCommandError {
        self.finishRequestError(requestId: requestId, code: err.code, message: err.message)
      } catch is CancellationError {
        self.finishRequestError(requestId: requestId, code: "cancelled", message: "Request cancelled")
      } catch {
        self.finishRequestError(requestId: requestId, code: "internal_error", message: error.localizedDescription)
      }
    }

    withStateLock {
      if state.cancelled {
        task.cancel()
      } else {
        state.task = task
      }
    }
  }

  private func handleLanguages(target: String?) async throws -> LanguagesResult {
    guard #available(macOS 15.0, *) else {
      throw HelperCommandError(
        code: "unsupported_os",
        message: "Apple Translation framework requires macOS 15.0 or newer"
      )
    }

    let availability = LanguageAvailability()
    let supported = await availability.supportedLanguages
    try Task.checkCancellation()

    let trimmedTarget = target?.trimmingCharacters(in: .whitespacesAndNewlines)
    let targetLang: Locale.Language? = (trimmedTarget?.isEmpty == false)
      ? Locale.Language(identifier: trimmedTarget!)
      : nil
    let englishLocale = Locale(identifier: "en")

    var dtos: [SupportedLanguageDTO] = []
    dtos.reserveCapacity(supported.count)

    for lang in supported {
      try Task.checkCancellation()
      let identifier = lang.minimalIdentifier
      let langCode = lang.languageCode?.identifier ?? identifier
      let script = lang.script?.identifier
      let region = lang.region?.identifier
      let displayName = englishLocale.localizedString(forIdentifier: identifier) ?? identifier
      let nativeName = Locale(identifier: identifier).localizedString(forIdentifier: identifier) ?? displayName

      var statusToTarget: String? = nil
      if let targetLang = targetLang {
        let st = await availability.status(from: lang, to: targetLang)
        statusToTarget = statusString(st)
      }

      dtos.append(
        SupportedLanguageDTO(
          identifier: identifier,
          languageCode: langCode,
          script: script,
          region: region,
          displayName: displayName,
          nativeName: nativeName,
          statusToTarget: statusToTarget
        )
      )
    }

    dtos.sort { $0.identifier < $1.identifier }
    return LanguagesResult(languages: dtos)
  }

  private func handleAvailability(
    source: String?,
    text: String?,
    target: String?
  ) async throws -> AvailabilityResult {
    guard #available(macOS 15.0, *) else {
      throw HelperCommandError(
        code: "unsupported_os",
        message: "Apple Translation framework requires macOS 15.0 or newer"
      )
    }

    guard let targetRaw = target?.trimmingCharacters(in: .whitespacesAndNewlines), !targetRaw.isEmpty else {
      throw HelperCommandError(code: "invalid_request", message: "availability requires non-empty 'target'")
    }
    let targetLang = Locale.Language(identifier: targetRaw)
    let availability = LanguageAvailability()

    if let sourceRaw = source?.trimmingCharacters(in: .whitespacesAndNewlines), !sourceRaw.isEmpty {
      let sourceLang = Locale.Language(identifier: sourceRaw)
      let status = await availability.status(from: sourceLang, to: targetLang)
      return AvailabilityResult(
        source: sourceLang.minimalIdentifier,
        target: targetLang.minimalIdentifier,
        status: statusString(status)
      )
    }

    if let textRaw = text?.trimmingCharacters(in: .whitespacesAndNewlines), !textRaw.isEmpty {
      do {
        let status = try await availability.status(for: textRaw, to: targetLang)
        let detected = detectLanguage(text: textRaw, maxHypotheses: 1).language
        return AvailabilityResult(
          source: detected,
          target: targetLang.minimalIdentifier,
          status: statusString(status)
        )
      } catch {
        throw mapTranslationError(error)
      }
    }

    throw HelperCommandError(
      code: "invalid_request",
      message: "availability requires either non-empty 'source' or non-empty 'text'"
    )
  }

  private func handlePrepare(
    requestId: String,
    source: String?,
    target: String?,
    allowDownloadUI: Bool
  ) async throws -> PrepareResult {
    guard #available(macOS 15.0, *) else {
      throw HelperCommandError(
        code: "unsupported_os",
        message: "Apple Translation framework requires macOS 15.0 or newer"
      )
    }

    guard let sourceRaw = source?.trimmingCharacters(in: .whitespacesAndNewlines), !sourceRaw.isEmpty else {
      throw HelperCommandError(code: "invalid_request", message: "prepare requires non-empty 'source'")
    }
    guard let targetRaw = target?.trimmingCharacters(in: .whitespacesAndNewlines), !targetRaw.isEmpty else {
      throw HelperCommandError(code: "invalid_request", message: "prepare requires non-empty 'target'")
    }

    let sourceLang = Locale.Language(identifier: sourceRaw)
    let targetLang = Locale.Language(identifier: targetRaw)
    let availability = LanguageAvailability()
    let status = await availability.status(from: sourceLang, to: targetLang)

    switch status {
    case .installed:
      return PrepareResult(
        source: sourceLang.minimalIdentifier,
        target: targetLang.minimalIdentifier,
        status: "installed",
        prepared: true
      )
    case .unsupported:
      throw HelperCommandError(
        code: "unsupported_language_pairing",
        message: "Translation from '\(sourceLang.minimalIdentifier)' to '\(targetLang.minimalIdentifier)' is not supported"
      )
    case .supported:
      guard allowDownloadUI else {
        throw HelperCommandError(
          code: "not_installed",
          message: "Language pack for '\(sourceLang.minimalIdentifier)' -> '\(targetLang.minimalIdentifier)' is not installed and download UI is disabled"
        )
      }
      let _ = try await SwiftUITranslationWindowHost.shared.run(
        requestId: requestId,
        source: sourceLang,
        target: targetLang,
        job: .prepareOnly,
        presentForDownloadSheet: true,
        registerCancel: { [weak self] hook in
          self?.registerCancelHook(requestId: requestId, hook: hook)
        }
      )
      clearCancelHook(requestId: requestId)
      let afterStatus = await availability.status(from: sourceLang, to: targetLang)
      return PrepareResult(
        source: sourceLang.minimalIdentifier,
        target: targetLang.minimalIdentifier,
        status: statusString(afterStatus),
        prepared: afterStatus == .installed
      )
    @unknown default:
      throw HelperCommandError(
        code: "unsupported_language_pairing",
        message: "Unknown language availability status"
      )
    }
  }

  private func handleTranslate(
    requestId: String,
    request: IncomingRequest
  ) async throws -> TranslateResult {
    guard #available(macOS 15.0, *) else {
      throw HelperCommandError(
        code: "unsupported_os",
        message: "Apple Translation framework requires macOS 15.0 or newer"
      )
    }

    guard let targetRaw = request.target?.trimmingCharacters(in: .whitespacesAndNewlines), !targetRaw.isEmpty else {
      throw HelperCommandError(code: "invalid_request", message: "translate requires non-empty 'target'")
    }
    guard let items = normalizeTranslateItems(request) else {
      throw HelperCommandError(code: "invalid_request", message: "translate requires 'items' or 'texts' array")
    }

    let targetLang = Locale.Language(identifier: targetRaw)
    let allowDownloadUI = request.allowDownloadUI ?? true

    // Resolve source language (explicit or auto-detected via NaturalLanguage)
    let explicitSource = request.source?.trimmingCharacters(in: .whitespacesAndNewlines)
    var resolvedSourceId: String? = (explicitSource?.isEmpty == false) ? explicitSource : nil

    let hasTranslatableText = items.contains { !$0.isWhitespaceOnly }
    if !hasTranslatableText {
      return TranslateResult(
        source: resolvedSourceId ?? targetLang.minimalIdentifier,
        target: targetLang.minimalIdentifier,
        usedHeadless: true,
        translations: items.map { TranslatedItemDTO(id: $0.id, text: $0.text) }
      )
    }

    if resolvedSourceId == nil {
      let sampleText = items
        .filter { !$0.isWhitespaceOnly }
        .prefix(16)
        .map { $0.text }
        .joined(separator: "\n")
      resolvedSourceId = detectLanguage(text: sampleText, maxHypotheses: 1).language
    }

    guard let sourceId = resolvedSourceId, !sourceId.isEmpty else {
      throw HelperCommandError(
        code: "unable_to_identify_language",
        message: "Unable to identify source language for translation batch"
      )
    }

    let sourceLang = Locale.Language(identifier: sourceId)

    // Identical language fast no-op
    if sourceLang.minimalIdentifier.lowercased() == targetLang.minimalIdentifier.lowercased() {
      return TranslateResult(
        source: sourceLang.minimalIdentifier,
        target: targetLang.minimalIdentifier,
        usedHeadless: true,
        translations: items.map { TranslatedItemDTO(id: $0.id, text: $0.text) }
      )
    }

    let availability = LanguageAvailability()
    let status = await availability.status(from: sourceLang, to: targetLang)
    try Task.checkCancellation()

    if status == .unsupported {
      throw HelperCommandError(
        code: "unsupported_language_pairing",
        message: "Translation from '\(sourceLang.minimalIdentifier)' to '\(targetLang.minimalIdentifier)' is not supported"
      )
    }

    #if TILDE_HAS_MACOS26_SDK
    // Fast path: macOS 26+ headless TranslationSession(installedSource:target:)
    if #available(macOS 26.0, *), status == .installed, let pool = headlessPoolBox as? HeadlessSessionPool {
      let sessionBox = await pool.checkout(source: sourceLang, target: targetLang)
      registerCancelHook(requestId: requestId) {
        sessionBox.session.cancel()
      }
      do {
        let translated = try await executeBatchOnSession(
          session: sessionBox.session,
          items: items,
          prepareFirst: false
        )
        clearCancelHook(requestId: requestId)
        try Task.checkCancellation()
        await pool.checkin(sessionBox, source: sourceLang, target: targetLang)
        return TranslateResult(
          source: sourceLang.minimalIdentifier,
          target: targetLang.minimalIdentifier,
          usedHeadless: true,
          translations: translated
        )
      } catch {
        clearCancelHook(requestId: requestId)
        let mapped = mapTranslationError(error)
        if mapped.code == "not_installed" && allowDownloadUI {
          // Language pack may have been evicted between status check and execution; fall back to SwiftUI download sheet.
        } else {
          throw mapped
        }
      }
    }
    #endif

    // Fallback path: SwiftUI .translationTask window (macOS 15 or on-demand language-pack download sheet)
    let needsDownload = status == .supported
    if needsDownload && !allowDownloadUI {
      throw HelperCommandError(
        code: "not_installed",
        message: "Language pack for '\(sourceLang.minimalIdentifier)' -> '\(targetLang.minimalIdentifier)' is not installed and download UI is disabled"
      )
    }

    let outcome = try await SwiftUITranslationWindowHost.shared.run(
      requestId: requestId,
      source: sourceLang,
      target: targetLang,
      job: .translate(items: items, prepareFirst: needsDownload),
      presentForDownloadSheet: needsDownload,
      registerCancel: { [weak self] hook in
        self?.registerCancelHook(requestId: requestId, hook: hook)
      }
    )
    clearCancelHook(requestId: requestId)

    switch outcome {
    case let .translated(translated):
      return TranslateResult(
        source: sourceLang.minimalIdentifier,
        target: targetLang.minimalIdentifier,
        usedHeadless: false,
        translations: translated
      )
    case .prepared:
      throw HelperCommandError(code: "internal_error", message: "Unexpected prepare-only outcome for translate")
    }
  }
}

// MARK: - Entry Point

signal(SIGPIPE, SIG_IGN)
setbuf(stdout, nil)

private let config = parseArgs()

if config.selfTest {
  let detected = detectLanguage(
    text: "Hello world, this is a deterministic self-test sentence for Tilde translation helper.",
    maxHypotheses: 2
  )
  let banner = ReadyBanner(
    selfTest: true,
    protocolVersion: PROTOCOL_VERSION,
    capabilities: HelperCapabilities.current(),
    selfTestCheck: SelfTestCheckPayload(detectedLanguage: detected.language)
  )
  _ = emitEncodable(banner)
  exit(0)
}

private let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

private let daemon = TranslateHelperDaemon(idleTimeoutSeconds: config.idleTimeoutSeconds)
daemon.start()
app.run()
