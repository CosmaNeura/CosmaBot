import CryptoKit
import Darwin
import Foundation
import LocalAuthentication
import Security

// Chrome launches one process per port. Each port owns one encrypted file and
// one non-syncing Keychain item containing a device-bound Secure Enclave key.
enum CustodyError: Error { case refused }
let windowMs = 900_000
let maxData = 768 * 1024
let origin = "chrome-extension://dafmlbjpkdfjnchpcnghgkeckdbmofhf/"
func require(_ condition: Bool) throws {
    if !condition { throw CustodyError.refused }
}
func nowMs() -> Int { Int(Date().timeIntervalSince1970 * 1000) }

func keyQuery(_ id: String) -> [CFString: Any] {
    let context = LAContext()
    context.interactionNotAllowed = true
    return [kSecClass: kSecClassGenericPassword, kSecAttrService: "com.cosmasos.watch-raw.v1",
            kSecAttrAccount: id, kSecAttrSynchronizable: false, kSecUseAuthenticationContext: context]
}
func deleteKey(_ id: String) throws {
    let status = SecItemDelete(keyQuery(id) as CFDictionary)
    try require(status == errSecSuccess || status == errSecItemNotFound)
}

func directory() throws -> URL {
    let fm = FileManager.default
    var url = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        .appendingPathComponent("com.cosmasos.watch-raw", isDirectory: true)
#if WATCH_CUSTODY_TEST
    guard let testRoot = ProcessInfo.processInfo.environment["WATCH_CUSTODY_TEST_ROOT"] else { throw CustodyError.refused }
    url = URL(fileURLWithPath: testRoot, isDirectory: true)
#endif
    if mkdir(url.path, 0o700) != 0 { try require(errno == EEXIST) }
    var st = stat()
    try require(lstat(url.path, &st) == 0 && st.st_uid == geteuid() &&
                (st.st_mode & S_IFMT) == S_IFDIR && st.st_mode & 0o077 == 0)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try url.setResourceValues(values)
    return url
}

// The exclusive lock is acquired atomically at create/open. A sweeper cannot
// remove another live tab's file, even while that host is setting up its key.
func sweep(_ directory: URL) throws {
    for url in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) {
        let id = url.lastPathComponent
        guard UUID(uuidString: id)?.uuidString == id else { continue }
        let fd = open(url.path, O_RDWR | O_NOFOLLOW | O_EXLOCK | O_NONBLOCK)
        if fd < 0 {
            if errno == EWOULDBLOCK || errno == ENOENT { continue }
            throw CustodyError.refused
        }
        defer { close(fd) }
        // Destroy ciphertext even if a locked Keychain needs a later retry.
        try require(ftruncate(fd, 0) == 0 && fsync(fd) == 0)
        try deleteKey(id)
        try require(unlink(url.path) == 0 || errno == ENOENT)
    }
}

final class Capture {
    let id = UUID().uuidString
    let url: URL
    let deadline: Int
    let monotonicEnd: ContinuousClock.Instant
    var handle: FileHandle?
    var peer: P256.KeyAgreement.PublicKey?
    var size = 0

    init(in directory: URL, deadline: Int) throws {
        let remaining = deadline - nowMs()
        try require(remaining > 0 && remaining <= windowMs)
        self.deadline = deadline
        monotonicEnd = .now.advanced(by: .milliseconds(remaining))
        url = directory.appendingPathComponent(id)
        let fd = open(url.path, O_RDWR | O_CREAT | O_EXCL | O_EXLOCK | O_NOFOLLOW | O_CLOEXEC, 0o600)
        try require(fd >= 0)
        handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        do {
            var error: Unmanaged<CFError>?
            guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                               .privateKeyUsage, &error) else { throw CustodyError.refused }
            let context = LAContext()
            context.interactionNotAllowed = true
            let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: access, authenticationContext: context)
            var item = keyQuery(id)
            item[kSecValueData] = key.dataRepresentation
            try require(SecItemAdd(item as CFDictionary, nil) == errSecSuccess)
            peer = P256.KeyAgreement.PrivateKey().publicKey
            // The peer is public. Keeping it only in this process also prevents
            // recovery of an abandoned journal after a crash or disconnect.
            _ = try diskKey()
        } catch {
            discard()
            throw error
        }
    }

    func valid() -> Bool { nowMs() < deadline && ContinuousClock.now < monotonicEnd }
    func diskKey() throws -> SymmetricKey {
        guard valid(), let peer else { throw CustodyError.refused }
        var query = keyQuery(id)
        query[kSecReturnData] = true
        var result: CFTypeRef?
        try require(SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess)
        guard let token = result as? Data else { throw CustodyError.refused }
        let context = LAContext()
        context.interactionNotAllowed = true
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: token, authenticationContext: context)
        return try key.sharedSecretFromKeyAgreement(with: peer).hkdfDerivedSymmetricKey(
            using: SHA256.self, salt: Data(id.utf8), sharedInfo: Data("watch-raw-v1".utf8), outputByteCount: 32)
    }

    func append(_ record: [String: Any]) throws {
        guard let handle else { throw CustodyError.refused }
        let plain = try JSONSerialization.data(withJSONObject: record)
        let key = try diskKey()
        let aad = Data("\(id)/\(deadline)/\(size)".utf8)
        guard let sealed = try AES.GCM.seal(plain, using: key, authenticating: aad).combined else { throw CustodyError.refused }
        try require(sealed.count + 4 <= maxData - size && valid())
        let bytes = frame(sealed)
        try handle.write(contentsOf: bytes)
        try handle.synchronize()
        size += bytes.count
    }

    func drain() throws -> [String: Any] {
        guard let handle else { throw CustodyError.refused }
        let key = try diskKey()
        try require(try handle.seekToEnd() == UInt64(size))
        try handle.seek(toOffset: 0)
        let bytes = try handle.read(upToCount: maxData) ?? Data()
        try require(bytes.count == size)
        var rr: [Any] = [], acts: [Any] = []
        var offset = 0
        while offset < bytes.count {
            let start = offset
            try require(bytes.count - offset >= 4)
            let length = Int(bytes.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self).littleEndian })
            offset += 4
            try require(length > 0 && length <= bytes.count - offset)
            let box = try AES.GCM.SealedBox(combined: bytes[offset..<(offset + length)])
            let plain = try AES.GCM.open(box, using: key, authenticating: Data("\(id)/\(deadline)/\(start)".utf8))
            guard let record = try JSONSerialization.jsonObject(with: plain) as? [String: Any] else { throw CustodyError.refused }
            if record["kind"] as? String == "rr", let events = record["data"] as? [Any] { rr.append(contentsOf: events) }
            else if record["kind"] as? String == "act", let act = record["data"] as? [String: Any] { acts.append(act) }
            else { throw CustodyError.refused }
            offset += length
        }
        try require(valid())
        try handle.truncate(atOffset: 0)
        try handle.synchronize()
        size = 0
        return ["rr": rr, "acts": acts]
    }

    func discard() {
        guard let handle else { return }
        self.handle = nil
        peer = nil
        // Keep an empty locked marker for a later sweep if key deletion fails.
        try? handle.truncate(atOffset: 0)
        try? handle.synchronize()
        if (try? deleteKey(id)) != nil { _ = unlink(url.path) }
        try? handle.close()
    }
    deinit { discard() }
}

func frame(_ payload: Data) -> Data {
    var length = UInt32(payload.count).littleEndian
    var message = withUnsafeBytes(of: &length) { Data($0) }
    message.append(payload)
    return message
}
func send(_ object: [String: Any]) throws {
    let data = try JSONSerialization.data(withJSONObject: object)
    try require(data.count < 1024 * 1024)
    // A stalled browser must not strand a live file/key behind a blocked reply.
    let bytes = frame(data)
    let end = ContinuousClock.now.advanced(by: .milliseconds(500))
    try bytes.withUnsafeBytes { raw in
        var offset = 0
        while offset < raw.count {
            try require(ContinuousClock.now < end)
            let n = write(STDOUT_FILENO, raw.baseAddress!.advanced(by: offset), raw.count - offset)
            if n > 0 { offset += n; continue }
            if n < 0 && errno == EINTR { continue }
            try require(n < 0 && errno == EAGAIN)
            var descriptor = pollfd(fd: STDOUT_FILENO, events: Int16(POLLOUT), revents: 0)
            _ = poll(&descriptor, 1, 20)
        }
    }
}

func serve(_ directory: URL) throws {
    var capture: Capture?
    defer { capture?.discard() }
    var buffer = Data()
    let handshakeEnd = ContinuousClock.now.advanced(by: .seconds(5))
    while capture?.valid() ?? (ContinuousClock.now < handshakeEnd) {
        if buffer.count >= 4 {
            let length = Int(buffer.withUnsafeBytes { $0.loadUnaligned(as: UInt32.self).littleEndian })
            try require(length > 0 && length <= maxData)
            if buffer.count >= length + 4 {
                let payload = Data(buffer.dropFirst(4).prefix(length))
                buffer = Data(buffer.dropFirst(4 + length))
                guard let msg = try JSONSerialization.jsonObject(with: payload) as? [String: Any] else { throw CustodyError.refused }
                switch msg["op"] as? String {
                case "open":
                    guard capture == nil, msg.count == 2, let deadline = msg["expiresAt"] as? Int else { throw CustodyError.refused }
                    try require(deadline > nowMs() && deadline <= nowMs() + windowMs)
                    capture = try Capture(in: directory, deadline: deadline)
                    try send(["ok": true])
                case "append":
                    guard let capture, msg.count == 3, let kind = msg["kind"] as? String,
                          (kind == "rr" && msg["data"] is [Any]) || (kind == "act" && msg["data"] is [String: Any]),
                          let data = msg["data"] else { throw CustodyError.refused }
                    try capture.append(["kind": kind, "data": data])
                    try send(["ok": true])
                case "close":
                    try require(msg.count == 1)
                    capture?.discard()
                    return
                case "drain":
                    guard let capture, msg.count == 1 else { throw CustodyError.refused }
                    try send(["ok": true, "data": try capture.drain()])
                default: throw CustodyError.refused
                }
                continue
            }
        }
        var descriptor = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
        let ready = poll(&descriptor, 1, 100)
        if ready == 0 || (ready < 0 && errno == EINTR) { continue }
        try require(ready > 0)
        var chunk = [UInt8](repeating: 0, count: 32 * 1024)
        let count = read(STDIN_FILENO, &chunk, chunk.count)
        if count == 0 { return }
        try require(count > 0)
        buffer.append(contentsOf: chunk.prefix(count))
    }
}

umask(0o077)
signal(SIGPIPE, SIG_IGN)
do {
    try require(fcntl(STDOUT_FILENO, F_SETFL, fcntl(STDOUT_FILENO, F_GETFL) | O_NONBLOCK) == 0)
    let mode = CommandLine.arguments.dropFirst().first
    try require(mode == origin || mode == "--sweep")
    let root = try directory()
    try sweep(root)
    if mode == origin { try serve(root) }
} catch {
    try? send(["ok": false])
    exit(1)
}
