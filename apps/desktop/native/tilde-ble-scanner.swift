import CoreBluetooth
import Foundation

// MARK: - CLI Configuration

private struct ScannerConfig {
  var timeoutSeconds: Double = 180.0
  var selfTest: Bool = false
}

private func printUsage() {
  fputs("Usage: tilde-ble-scanner [--timeout <seconds>] [--self-test]\n", stderr)
}

private func parseArgs() -> ScannerConfig {
  var config = ScannerConfig()
  let args = Array(CommandLine.arguments.dropFirst())
  var index = 0
  while index < args.count {
    let arg = args[index]
    switch arg {
    case "--self-test":
      config.selfTest = true
      index += 1
    case "--timeout":
      guard index + 1 < args.count, let value = Double(args[index + 1]), value.isFinite, value > 0 else {
        fputs("error: --timeout requires a positive number of seconds\n", stderr)
        exit(2)
      }
      config.timeoutSeconds = value
      index += 2
    case let s where s.hasPrefix("--timeout="):
      let raw = String(s.dropFirst("--timeout=".count))
      guard let value = Double(raw), value.isFinite, value > 0 else {
        fputs("error: --timeout requires a positive number of seconds\n", stderr)
        exit(2)
      }
      config.timeoutSeconds = value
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

// MARK: - Output Helpers

private let stdoutQueue = DispatchQueue(label: "com.tilde.ble-scanner.stdout")
private let hexDigits: [UInt8] = Array("0123456789abcdef".utf8)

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

private func dataToLowercaseHex(_ data: Data) -> String {
  var chars = [UInt8]()
  chars.reserveCapacity(data.count * 2)
  for byte in data {
    chars.append(hexDigits[Int(byte >> 4)])
    chars.append(hexDigits[Int(byte & 0x0F)])
  }
  return String(decoding: chars, as: UTF8.self)
}

// MARK: - CoreBluetooth FIDO2 caBLEv2 Scanner

private final class FidoBLEScanner: NSObject, CBCentralManagerDelegate {
  private let fidoServiceUUIDShort = CBUUID(string: "FFF9")
  private let fidoServiceUUIDFull = CBUUID(string: "0000FFF9-0000-1000-8000-00805F9B34FB")
  private let dedupWindowNanos: UInt64 = 250_000_000

  private let timeoutSeconds: Double
  private let bleQueue = DispatchQueue(label: "com.tilde.ble-scanner.central")
  private var centralManager: CBCentralManager!
  private var isScanning = false
  private var shuttingDown = false
  private var lastEmittedByHex: [String: UInt64] = [:]

  private var timeoutTimer: DispatchSourceTimer?
  private var sigTermSource: DispatchSourceSignal?
  private var sigIntSource: DispatchSourceSignal?

  init(timeoutSeconds: Double) {
    self.timeoutSeconds = timeoutSeconds
    super.init()
  }

  func start() {
    installSignalHandlers()
    installStdinMonitor()
    installTimeoutTimer()

    bleQueue.async { [weak self] in
      guard let self = self, !self.shuttingDown else { return }
      self.centralManager = CBCentralManager(
        delegate: self,
        queue: self.bleQueue,
        options: [CBCentralManagerOptionShowPowerAlertKey: false]
      )
    }
  }

  private func installSignalHandlers() {
    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)

    let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: bleQueue)
    term.setEventHandler { [weak self] in
      self?.shutdownOnQueue(code: 0)
    }
    term.resume()
    self.sigTermSource = term

    let interrupt = DispatchSource.makeSignalSource(signal: SIGINT, queue: bleQueue)
    interrupt.setEventHandler { [weak self] in
      self?.shutdownOnQueue(code: 0)
    }
    interrupt.resume()
    self.sigIntSource = interrupt
  }

  private func installStdinMonitor() {
    let thread = Thread { [weak self] in
      var buffer = [UInt8](repeating: 0, count: 256)
      while true {
        let bytesRead = read(STDIN_FILENO, &buffer, buffer.count)
        if bytesRead > 0 {
          continue
        }
        if bytesRead == 0 {
          // EOF: parent closed stdin or terminated
          self?.shutdown(code: 0)
          return
        }
        if errno == EINTR {
          continue
        }
        // Unrecoverable read error (e.g. EBADF) -> exit immediately
        self?.shutdown(code: 0)
        return
      }
    }
    thread.name = "com.tilde.ble-scanner.stdin-monitor"
    thread.start()
  }

  private func installTimeoutTimer() {
    let timer = DispatchSource.makeTimerSource(queue: bleQueue)
    timer.schedule(deadline: .now() + timeoutSeconds)
    timer.setEventHandler { [weak self] in
      self?.shutdownOnQueue(code: 0)
    }
    timer.resume()
    self.timeoutTimer = timer
  }

  func shutdown(code: Int32) {
    bleQueue.async { [weak self] in
      self?.shutdownOnQueue(code: code)
    }
  }

  private func shutdownOnQueue(code: Int32) {
    guard !shuttingDown else { return }
    shuttingDown = true

    timeoutTimer?.cancel()
    timeoutTimer = nil
    sigTermSource?.cancel()
    sigTermSource = nil
    sigIntSource?.cancel()
    sigIntSource = nil

    if let manager = centralManager, isScanning, manager.state == .poweredOn {
      manager.stopScan()
    }
    isScanning = false

    stdoutQueue.sync {
      _ = fflush(stdout)
    }
    exit(code)
  }

  private func isFidoServiceUUID(_ uuid: CBUUID) -> Bool {
    if uuid == fidoServiceUUIDShort || uuid == fidoServiceUUIDFull {
      return true
    }
    let normalized = uuid.uuidString.uppercased()
    return normalized == "FFF9" || normalized == "0000FFF9-0000-1000-8000-00805F9B34FB"
  }

  func centralManagerDidUpdateState(_ central: CBCentralManager) {
    guard !shuttingDown else { return }

    let stateName: String
    switch central.state {
    case .poweredOn:
      stateName = "poweredOn"
    case .poweredOff:
      stateName = "poweredOff"
    case .unauthorized:
      stateName = "unauthorized"
    case .unsupported:
      stateName = "unsupported"
    case .resetting:
      stateName = "resetting"
    case .unknown:
      stateName = "unknown"
    @unknown default:
      stateName = "unknown"
    }

    if !emitJSONLine("{\"type\":\"state\",\"state\":\"\(stateName)\"}") {
      shutdownOnQueue(code: 0)
      return
    }

    if central.state == .poweredOn {
      if !isScanning {
        isScanning = true
        central.scanForPeripherals(
          withServices: [fidoServiceUUIDShort],
          options: [CBCentralManagerScanOptionAllowDuplicatesKey: true]
        )
      }
    } else {
      isScanning = false
    }
  }

  func centralManager(
    _ central: CBCentralManager,
    didDiscover peripheral: CBPeripheral,
    advertisementData: [String: Any],
    rssi RSSI: NSNumber
  ) {
    guard !shuttingDown else { return }

    var payloads: [Data] = []

    // 1. Primary FIDO2 CTAP 2.2 / caBLEv2 advertisement: Service Data under UUID 0xFFF9
    if let serviceData = advertisementData[CBAdvertisementDataServiceDataKey] as? [CBUUID: Data] {
      if let data = serviceData[fidoServiceUUIDShort], !data.isEmpty {
        payloads.append(data)
      } else if let data = serviceData[fidoServiceUUIDFull], !data.isEmpty {
        payloads.append(data)
      } else {
        for (uuid, data) in serviceData where !data.isEmpty && isFidoServiceUUID(uuid) {
          payloads.append(data)
        }
      }
    }

    // 2. Legacy 16-byte service UUID fallback when a 128-bit UUID is advertised alongside 0xFFF9
    if let serviceUUIDs = advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID] {
      let hasFidoUUID = serviceUUIDs.contains(where: { isFidoServiceUUID($0) })
      if hasFidoUUID {
        for uuid in serviceUUIDs where !isFidoServiceUUID(uuid) && uuid.data.count == 16 {
          payloads.append(uuid.data)
        }
      }
    }

    guard !payloads.isEmpty else { return }

    let now = DispatchTime.now().uptimeNanoseconds
    let rssiValue = RSSI.intValue

    if lastEmittedByHex.count > 256 {
      let cutoff = now > 5_000_000_000 ? now - 5_000_000_000 : 0
      lastEmittedByHex = lastEmittedByHex.filter { $0.value >= cutoff }
    }

    for payload in payloads {
      let hex = dataToLowercaseHex(payload)
      if let previous = lastEmittedByHex[hex], now >= previous, (now - previous) < dedupWindowNanos {
        continue
      }
      lastEmittedByHex[hex] = now
      let json = "{\"type\":\"advert\",\"data\":\"\(hex)\",\"rssi\":\(rssiValue)}"
      if !emitJSONLine(json) {
        shutdownOnQueue(code: 0)
        return
      }
    }
  }
}

// MARK: - Entry Point

signal(SIGPIPE, SIG_IGN)
setbuf(stdout, nil)

private let config = parseArgs()

if config.selfTest {
  _ = emitJSONLine(#"{"type":"ready","selfTest":true}"#)
  exit(0)
}

private let scanner = FidoBLEScanner(timeoutSeconds: config.timeoutSeconds)
scanner.start()
dispatchMain()
