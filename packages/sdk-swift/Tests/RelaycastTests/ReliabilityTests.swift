import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
#if canImport(Darwin)
import Darwin
#endif
#if canImport(CryptoKit)
import CryptoKit
#endif
import XCTest
@testable import Relaycast

final class ReliabilityTests: XCTestCase {
    override func tearDown() {
        ReliabilityMockURLProtocol.handler = nil
        super.tearDown()
    }

    func testRetryAfterHonoredAndCappedFor429And503() {
        let policy = RetryPolicy(maxRetries: 3, backoffMilliseconds: 10, backoffMultiplier: 2, jitter: false)

        for status in [429, 503] {
            let response = HTTPURLResponse(
                url: URL(string: "https://relay.test/v1/workspace")!,
                statusCode: status,
                httpVersion: nil,
                headerFields: ["Retry-After": " 2 "]
            )!
            XCTAssertEqual(retryDelayMilliseconds(policy: policy, attempt: 0, response: response), 2_000)

            let capped = HTTPURLResponse(
                url: URL(string: "https://relay.test/v1/workspace")!,
                statusCode: status,
                httpVersion: nil,
                headerFields: ["Retry-After": "99999999999999999999"]
            )!
            XCTAssertEqual(retryDelayMilliseconds(policy: policy, attempt: 0, response: capped), maxRetryAfterMilliseconds)
        }

        let other = HTTPURLResponse(
            url: URL(string: "https://relay.test/v1/workspace")!,
            statusCode: 500,
            httpVersion: nil,
            headerFields: ["Retry-After": "10"]
        )!
        XCTAssertEqual(retryDelayMilliseconds(policy: policy, attempt: 0, response: other), 10)
    }

    func testHttpClientRethrowsCancellationErrorImmediatelyWithoutRetrying() async throws {
        let attempts = LockedState(0)
        ReliabilityMockURLProtocol.handler = { _ in
            attempts.modify { $0 += 1 }
            throw CancellationError()
        }

        let client = try HttpClient(
            options: ClientOptions(
                apiKey: "rk_test",
                baseURL: "https://relay.test",
                retryPolicy: RetryPolicy(maxRetries: 3, backoffMilliseconds: 10, jitter: false)
            ),
            session: makeReliabilityMockSession()
        )

        do {
            let _: EmptyResponse = try await client.get("/v1/workspace")
            XCTFail("Expected CancellationError")
        } catch is CancellationError {
            // Expected.
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }

        XCTAssertEqual(attempts.get(), 1)
    }

    func testHttpClientRethrowsCancellationDuringRetryBackoffSleep() async throws {
        let attempts = LockedState(0)
        let firstAttemptStarted = expectation(description: "first attempt started")
        ReliabilityMockURLProtocol.handler = { _ in
            let current = attempts.modify { value -> Int in
                value += 1
                return value
            }
            if current == 1 {
                firstAttemptStarted.fulfill()
            }
            let response = HTTPURLResponse(
                url: URL(string: "https://relay.test/v1/workspace")!,
                statusCode: 503,
                httpVersion: nil,
                headerFields: ["Retry-After": "5"]
            )!
            return (response, Data(#"{"ok":false,"error":{"code":"busy","message":"retry"}}"#.utf8))
        }

        let client = try HttpClient(
            options: ClientOptions(
                apiKey: "rk_test",
                baseURL: "https://relay.test",
                retryPolicy: RetryPolicy(maxRetries: 3, backoffMilliseconds: 5_000, jitter: false)
            ),
            session: makeReliabilityMockSession()
        )

        let task = Task { () throws -> EmptyResponse in
            try await client.get("/v1/workspace")
        }

        await fulfillment(of: [firstAttemptStarted], timeout: 2)
        // Give the client a moment to enter retry sleep, then cancel.
        try await Task.sleep(nanoseconds: 50_000_000)
        task.cancel()

        do {
            _ = try await task.value
            XCTFail("Expected CancellationError")
        } catch is CancellationError {
            // Expected.
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }

        XCTAssertEqual(attempts.get(), 1)
    }

    func testWsClientDoesNotEmitOpenOrResetAttemptBeforeHandshakeSucceeds() {
        let client = WsClient(
            options: WsClientOptions(
                token: "test",
                baseURL: "ws://127.0.0.1:1",
                maxReconnectAttempts: 2,
                reconnectBaseDelayMilliseconds: 10,
                reconnectMaxDelayMilliseconds: 20,
                reconnectJitter: false
            )
        )

        let opened = LockedState(false)
        let reconnectAttempts = LockedState<[Int]>([])
        let permanent = expectation(description: "permanently disconnected")

        _ = client.on.connected {
            opened.modify { $0 = true }
        }
        _ = client.on.reconnecting { attempt in
            reconnectAttempts.modify { $0.append(attempt) }
        }
        _ = client.on.permanentlyDisconnected { attempt in
            XCTAssertEqual(attempt, 2)
            permanent.fulfill()
        }

        client.connect()
        XCTAssertFalse(client.connected)
        wait(for: [permanent], timeout: 5)

        XCTAssertFalse(opened.get())
        XCTAssertFalse(client.connected)
        XCTAssertEqual(reconnectAttempts.get(), [1, 2])
    }

    func testWsClientDisconnectDuringReconnectBackoffDoesNotReopen() async {
        let client = WsClient(
            options: WsClientOptions(
                token: "test",
                baseURL: "ws://127.0.0.1:1",
                maxReconnectAttempts: 5,
                reconnectBaseDelayMilliseconds: 250,
                reconnectMaxDelayMilliseconds: 250,
                reconnectJitter: false
            )
        )

        let opened = LockedState(false)
        let reconnectAttempts = LockedState<[Int]>([])
        let firstReconnect = expectation(description: "first reconnect scheduled")

        _ = client.on.connected {
            opened.modify { $0 = true }
        }
        _ = client.on.reconnecting { attempt in
            let count = reconnectAttempts.modify { attempts -> Int in
                attempts.append(attempt)
                return attempts.count
            }
            if count == 1 {
                firstReconnect.fulfill()
            }
        }

        client.connect()
        await fulfillment(of: [firstReconnect], timeout: 5)
        client.disconnect()

        try? await Task.sleep(nanoseconds: 500_000_000)

        XCTAssertFalse(opened.get())
        XCTAssertFalse(client.connected)
        XCTAssertEqual(reconnectAttempts.get(), [1])
    }

    func testWsClientManualConnectResetsReconnectAttemptsAfterExhaustion() {
        let client = WsClient(
            options: WsClientOptions(
                token: "test",
                baseURL: "ws://127.0.0.1:1",
                maxReconnectAttempts: 2,
                reconnectBaseDelayMilliseconds: 10,
                reconnectMaxDelayMilliseconds: 20,
                reconnectJitter: false
            )
        )

        let reconnectAttempts = LockedState<[Int]>([])
        let firstExhausted = expectation(description: "first connect exhausted")
        let secondExhausted = expectation(description: "second manual connect exhausted")
        let exhaustionCount = LockedState(0)

        _ = client.on.reconnecting { attempt in
            reconnectAttempts.modify { $0.append(attempt) }
        }
        _ = client.on.permanentlyDisconnected { attempt in
            XCTAssertEqual(attempt, 2)
            let count = exhaustionCount.modify { value -> Int in
                value += 1
                return value
            }
            if count == 1 {
                firstExhausted.fulfill()
            } else if count == 2 {
                secondExhausted.fulfill()
            }
        }

        client.connect()
        wait(for: [firstExhausted], timeout: 5)
        XCTAssertEqual(reconnectAttempts.get(), [1, 2])

        client.connect()
        wait(for: [secondExhausted], timeout: 5)
        XCTAssertEqual(reconnectAttempts.get(), [1, 2, 1, 2])
    }

    #if canImport(Darwin) && canImport(CryptoKit)
    func testWsClientEmitsOpenOnceAndSendsQueuedSubscribeAfterHandshake() throws {
        let server = try LoopbackWebSocketServer()
        defer { server.close() }

        let client = WsClient(
            options: WsClientOptions(
                token: "test-token",
                baseURL: "ws://127.0.0.1:\(server.port)",
                maxReconnectAttempts: 0,
                reconnectJitter: false
            )
        )

        let openCount = LockedState(0)
        let opened = expectation(description: "open emitted once")
        let subscribeReceived = expectation(description: "subscribe frame received")
        let receivedText = LockedState<String?>(nil)

        _ = client.on.connected {
            let count = openCount.modify { value -> Int in
                value += 1
                return value
            }
            if count == 1 {
                opened.fulfill()
            }
        }

        server.start { frameText in
            receivedText.modify { $0 = frameText }
            subscribeReceived.fulfill()
        }

        client.subscribe(["#general"])
        client.connect()

        wait(for: [opened, subscribeReceived], timeout: 5)
        XCTAssertEqual(openCount.get(), 1)
        XCTAssertTrue(client.connected)

        let raw = try XCTUnwrap(receivedText.get())
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any])
        XCTAssertEqual(json["type"] as? String, "subscribe")
        XCTAssertEqual(json["channels"] as? [String], ["general"])

        client.disconnect()
        XCTAssertFalse(client.connected)
        XCTAssertEqual(openCount.get(), 1)
    }
    #endif

    func testConcurrentHttpClientRequestsDecodeAndEncodeIndependently() async throws {
        ReliabilityMockURLProtocol.handler = { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            let payload = #"{"ok":true,"data":{"id":"\#(request.url!.lastPathComponent)","name":"ok"}}"#
            return (response, Data(payload.utf8))
        }

        struct Item: Codable, Equatable {
            let id: String
            let name: String
        }

        let client = try HttpClient(
            options: ClientOptions(
                apiKey: "rk_test",
                baseURL: "https://relay.test",
                retryPolicy: RetryPolicy(maxRetries: 0)
            ),
            session: makeReliabilityMockSession()
        )

        try await withThrowingTaskGroup(of: Item.self) { group in
            for idx in 0..<20 {
                group.addTask {
                    try await client.post("/v1/items/\(idx)", body: Item(id: "\(idx)", name: "n\(idx)"))
                }
            }
            var seen = Set<String>()
            for try await item in group {
                seen.insert(item.id)
            }
            XCTAssertEqual(seen.count, 20)
        }
    }
}

private final class LockedState<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T

    init(_ value: T) {
        self.value = value
    }

    func get() -> T {
        lock.lock()
        defer { lock.unlock() }
        return value
    }

    @discardableResult
    func modify<R>(_ body: (inout T) -> R) -> R {
        lock.lock()
        defer { lock.unlock() }
        return body(&value)
    }
}

private final class ReliabilityMockURLProtocol: URLProtocol {
    static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

private func makeReliabilityMockSession() -> URLSession {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [ReliabilityMockURLProtocol.self]
    return URLSession(configuration: configuration)
}

#if canImport(Darwin) && canImport(CryptoKit)
private final class LoopbackWebSocketServer: @unchecked Sendable {
    private let listenFD: Int32
    private var clientFD: Int32 = -1
    private let lock = NSLock()
    let port: UInt16

    init() throws {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        var reuse: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bindResult = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindResult == 0, Darwin.listen(fd, 1) == 0 else {
            let err = POSIXErrorCode(rawValue: errno) ?? .EIO
            Darwin.close(fd)
            throw POSIXError(err)
        }

        var bound = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let nameResult = withUnsafeMutablePointer(to: &bound) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(fd, $0, &len)
            }
        }
        guard nameResult == 0 else {
            let err = POSIXErrorCode(rawValue: errno) ?? .EIO
            Darwin.close(fd)
            throw POSIXError(err)
        }

        self.listenFD = fd
        self.port = UInt16(bigEndian: bound.sin_port)
    }

    func start(onFirstTextFrame: @escaping @Sendable (String) -> Void) {
        let fd = listenFD
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            var clientAddr = sockaddr()
            var clientLen = socklen_t(MemoryLayout<sockaddr>.size)
            let accepted = Darwin.accept(fd, &clientAddr, &clientLen)
            guard accepted >= 0 else { return }
            self?.lock.withLock { self?.clientFD = accepted }

            guard let header = Self.readHTTPHeader(from: accepted),
                  let key = Self.headerValue("sec-websocket-key", in: header) else {
                return
            }

            let acceptInput = Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8)
            let accept = Data(Insecure.SHA1.hash(data: acceptInput)).base64EncodedString()
            let response = "HTTP/1.1 101 Switching Protocols\r\n"
                + "Upgrade: websocket\r\n"
                + "Connection: Upgrade\r\n"
                + "Sec-WebSocket-Accept: \(accept)\r\n\r\n"
            Self.writeAll(Data(response.utf8), to: accepted)

            if let text = Self.readMaskedTextFrame(from: accepted) {
                onFirstTextFrame(text)
            }
        }
    }

    func close() {
        let cfd = lock.withLock { () -> Int32 in
            let current = clientFD
            clientFD = -1
            return current
        }
        if cfd >= 0 {
            Darwin.close(cfd)
        }
        Darwin.close(listenFD)
    }

    private static func readHTTPHeader(from fd: Int32) -> String? {
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 1024)
        let terminator = Data("\r\n\r\n".utf8)
        while buffer.count < 16_384 {
            let n = Darwin.recv(fd, &chunk, chunk.count, 0)
            if n <= 0 { return nil }
            buffer.append(contentsOf: chunk[0..<n])
            if buffer.range(of: terminator) != nil {
                return String(decoding: buffer, as: UTF8.self)
            }
        }
        return nil
    }

    private static func headerValue(_ name: String, in rawHeader: String) -> String? {
        for line in rawHeader.split(separator: "\r\n") {
            let parts = line.split(separator: ":", maxSplits: 1)
            guard parts.count == 2 else { continue }
            if parts[0].trimmingCharacters(in: .whitespaces).lowercased() == name.lowercased() {
                return parts[1].trimmingCharacters(in: .whitespaces)
            }
        }
        return nil
    }

    private static func readExact(_ count: Int, from fd: Int32) -> [UInt8]? {
        var out = [UInt8](repeating: 0, count: count)
        var offset = 0
        while offset < count {
            let n = out.withUnsafeMutableBytes { raw -> Int in
                guard let base = raw.baseAddress else { return -1 }
                return Darwin.recv(fd, base.advanced(by: offset), count - offset, 0)
            }
            if n <= 0 { return nil }
            offset += n
        }
        return out
    }

    private static func readMaskedTextFrame(from fd: Int32) -> String? {
        guard let header = readExact(2, from: fd) else { return nil }
        let opcode = header[0] & 0x0F
        let masked = (header[1] & 0x80) != 0
        var length = Int(header[1] & 0x7F)
        guard opcode == 0x1, masked else { return nil }

        if length == 126 {
            guard let ext = readExact(2, from: fd) else { return nil }
            length = (Int(ext[0]) << 8) | Int(ext[1])
        } else if length == 127 {
            guard let ext = readExact(8, from: fd) else { return nil }
            length = ext.reduce(0) { ($0 << 8) | Int($1) }
        }

        guard let mask = readExact(4, from: fd),
              var payload = readExact(length, from: fd) else { return nil }
        for idx in 0..<payload.count {
            payload[idx] ^= mask[idx % 4]
        }
        return String(decoding: payload, as: UTF8.self)
    }

    private static func writeAll(_ data: Data, to fd: Int32) {
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var offset = 0
            while offset < data.count {
                let n = Darwin.send(fd, base.advanced(by: offset), data.count - offset, 0)
                if n <= 0 { return }
                offset += n
            }
        }
    }
}
#endif
