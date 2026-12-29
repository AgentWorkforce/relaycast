import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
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
