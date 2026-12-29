import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct WsClientOptions: Equatable, Sendable {
    public var token: String
    public var baseURL: String?
    public var path: String
    public var nodeRegistration: DirectNodeRegistration?
    public var maxReconnectAttempts: Int
    public var reconnectBaseDelayMilliseconds: Int
    public var reconnectMaxDelayMilliseconds: Int
    public var reconnectJitter: Bool
    public var debug: Bool
    public var harness: String?
    public var agentRelayDistinctID: String?
    public var originSurface: String?
    public var originClient: String?
    public var originVersion: String?

    public init(
        token: String,
        baseURL: String? = nil,
        path: String = "/v1/ws",
        nodeRegistration: DirectNodeRegistration? = nil,
        maxReconnectAttempts: Int = 10,
        reconnectBaseDelayMilliseconds: Int = 1_000,
        reconnectMaxDelayMilliseconds: Int = 30_000,
        reconnectJitter: Bool = true,
        debug: Bool = false,
        harness: String? = nil,
        agentRelayDistinctID: String? = nil,
        originSurface: String? = nil,
        originClient: String? = nil,
        originVersion: String? = nil
    ) {
        self.token = token
        self.baseURL = baseURL
        self.path = path
        self.nodeRegistration = nodeRegistration
        self.maxReconnectAttempts = max(0, maxReconnectAttempts)
        self.reconnectBaseDelayMilliseconds = max(1, reconnectBaseDelayMilliseconds)
        self.reconnectMaxDelayMilliseconds = max(reconnectBaseDelayMilliseconds, reconnectMaxDelayMilliseconds)
        self.reconnectJitter = reconnectJitter
        self.debug = debug
        self.harness = harness
        self.agentRelayDistinctID = agentRelayDistinctID
        self.originSurface = originSurface
        self.originClient = originClient
        self.originVersion = originVersion
    }
}

public struct DirectNodeRegistration: Equatable, Sendable {
    public var nodeId: String
    public var name: String
    public var agentName: String

    public init(nodeId: String, name: String, agentName: String) {
        self.nodeId = nodeId
        self.name = name
        self.agentName = agentName
    }
}

public final class RelaycastEventHandlers: @unchecked Sendable {
    private let register: @Sendable (String, @escaping @Sendable (WsEvent) -> Void) -> () -> Void
    private let registerLifecycle: @Sendable (String, @escaping @Sendable (WsLifecycleEvent) -> Void) -> () -> Void

    init(
        register: @escaping @Sendable (String, @escaping @Sendable (WsEvent) -> Void) -> () -> Void,
        registerLifecycle: @escaping @Sendable (String, @escaping @Sendable (WsLifecycleEvent) -> Void) -> () -> Void
    ) {
        self.register = register
        self.registerLifecycle = registerLifecycle
    }

    @discardableResult public func messageCreated(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("message.created", handler) }
    @discardableResult public func messageUpdated(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("message.updated", handler) }
    @discardableResult public func threadReply(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("thread.reply", handler) }
    @discardableResult public func messageRead(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("message.read", handler) }
    @discardableResult public func messageReacted(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("message.reacted", handler) }
    @discardableResult public func dmReceived(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("dm.received", handler) }
    @discardableResult public func groupDMReceived(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("group_dm.received", handler) }
    @discardableResult public func agentStatusChanged(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("agent.status.changed", handler) }
    @discardableResult public func agentActive(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("agent.status.active", handler) }
    @discardableResult public func agentOffline(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("agent.status.offline", handler) }
    @discardableResult public func channelCreated(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("channel.created", handler) }
    @discardableResult public func channelUpdated(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("channel.updated", handler) }
    @discardableResult public func channelArchived(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("channel.archived", handler) }
    @discardableResult public func memberJoined(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("member.joined", handler) }
    @discardableResult public func memberLeft(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("member.left", handler) }
    @discardableResult public func channelMuted(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("member.channel_muted", handler) }
    @discardableResult public func channelUnmuted(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("member.channel_unmuted", handler) }
    @discardableResult public func fileUploaded(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("file.uploaded", handler) }
    @discardableResult public func webhookReceived(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("webhook.received", handler) }
    @discardableResult public func actionInvoked(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("action.invoked", handler) }
    @discardableResult public func actionCompleted(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("action.completed", handler) }
    @discardableResult public func actionFailed(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("action.failed", handler) }
    @discardableResult public func actionDenied(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("action.denied", handler) }
    @discardableResult public func deliveryAccepted(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("delivery.accepted", handler) }
    @discardableResult public func deliveryDelivered(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("delivery.delivered", handler) }
    @discardableResult public func deliveryDeferred(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("delivery.deferred", handler) }
    @discardableResult public func deliveryFailed(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("delivery.failed", handler) }
    @discardableResult public func any(_ handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void { register("*", handler) }

    @discardableResult public func connected(_ handler: @escaping @Sendable () -> Void) -> () -> Void {
        registerLifecycle("open") { _ in handler() }
    }

    @discardableResult public func disconnected(_ handler: @escaping @Sendable () -> Void) -> () -> Void {
        registerLifecycle("close") { _ in handler() }
    }

    @discardableResult public func error(_ handler: @escaping @Sendable (String) -> Void) -> () -> Void {
        registerLifecycle("error") { event in
            if case .error(let message) = event {
                handler(message)
            }
        }
    }

    @discardableResult public func reconnecting(_ handler: @escaping @Sendable (Int) -> Void) -> () -> Void {
        registerLifecycle("reconnecting") { event in
            if case .reconnecting(let attempt) = event {
                handler(attempt)
            }
        }
    }

    @discardableResult public func permanentlyDisconnected(_ handler: @escaping @Sendable (Int) -> Void) -> () -> Void {
        registerLifecycle("permanently_disconnected") { event in
            if case .permanentlyDisconnected(let attempt) = event {
                handler(attempt)
            }
        }
    }
}

public final class WsClient: @unchecked Sendable {
    public lazy var on = RelaycastEventHandlers(
        register: { [weak self] event, handler in
            self?.register(event: event, handler: handler) ?? { }
        },
        registerLifecycle: { [weak self] event, handler in
            self?.registerLifecycle(event: event, handler: handler) ?? { }
        }
    )

    private var options: WsClientOptions
    private let session: URLSession
    private let lock = NSLock()

    private var ready = false
    private var socket: URLSessionWebSocketTask?
    #if !canImport(FoundationNetworking)
    private var socketDelegate: WebSocketOpenDelegate?
    #endif
    private var receiveTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var handlers: [String: [UUID: @Sendable (WsEvent) -> Bool]] = [:]
    private var lifecycleHandlers: [String: [UUID: @Sendable (WsLifecycleEvent) -> Void]] = [:]
    private var desiredChannels = Set<String>()
    private var closed = true
    private var reconnectAttempt = 0

    public var connected: Bool {
        lock.withLock { ready }
    }

    public init(options: WsClientOptions, session: URLSession = .shared) {
        self.options = options
        self.session = session
    }

    public func configureNodeTransport(token: String, registration: DirectNodeRegistration) {
        lock.withLock {
            options.token = token
            options.path = "/v1/node/ws"
            options.nodeRegistration = registration
        }
    }

    public func reportError(_ message: String) {
        emitLifecycle(.error(message))
    }

    public func connect() {
        lock.lock()
        if socket != nil {
            lock.unlock()
            return
        }
        closed = false
        reconnectAttempt = 0
        reconnectTask?.cancel()
        reconnectTask = nil
        lock.unlock()

        openSocket()
    }

    public func disconnect() {
        let socketToCancel: URLSessionWebSocketTask?
        lock.lock()
        guard !closed else {
            lock.unlock()
            return
        }
        closed = true
        socketToCancel = socket
        socket = nil
        #if !canImport(FoundationNetworking)
        socketDelegate = nil
        #endif
        ready = false
        receiveTask?.cancel()
        receiveTask = nil
        pingTask?.cancel()
        pingTask = nil
        reconnectTask?.cancel()
        reconnectTask = nil
        lock.unlock()

        socketToCancel?.cancel(with: .normalClosure, reason: nil)
        emitLifecycle(.close)
    }

    public func subscribe(_ channels: [String]) {
        guard lock.withLock({ options.nodeRegistration == nil }) else { return }
        let normalized = channels
            .map { stripHash($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
            .filter { !$0.isEmpty && $0 != "@self" }
        guard !normalized.isEmpty else { return }

        let shouldSend = lock.withLock {
            for channel in normalized {
                desiredChannels.insert(channel)
            }
            return ready
        }
        if shouldSend {
            send(command: ClientWsCommand(type: "subscribe", channels: normalized))
        }
    }

    public func unsubscribe(_ channels: [String]) {
        guard lock.withLock({ options.nodeRegistration == nil }) else { return }
        let normalized = channels
            .map { stripHash($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
            .filter { !$0.isEmpty && $0 != "@self" }
        guard !normalized.isEmpty else { return }

        let shouldSend = lock.withLock {
            for channel in normalized {
                desiredChannels.remove(channel)
            }
            return ready
        }
        if shouldSend {
            send(command: ClientWsCommand(type: "unsubscribe", channels: normalized))
        }
    }

    @discardableResult
    public func on(_ event: String, handler: @escaping @Sendable (WsEvent) -> Void) -> () -> Void {
        register(event: event, handler: handler)
    }

    private func openSocket() {
        guard let url = lock.withLock({ websocketURL() }) else {
            emitLifecycle(.error("Invalid WebSocket URL"))
            return
        }

        let task = session.webSocketTask(with: url)
        let started = lock.withLock { () -> Bool in
            guard !closed, socket == nil else { return false }
            let registration = options.nodeRegistration
            #if !canImport(FoundationNetworking)
            if registration == nil {
                let delegate = WebSocketOpenDelegate { [weak self, weak task] in
                    guard let task else { return }
                    self?.didOpen(task)
                }
                task.delegate = delegate
                socketDelegate = delegate
            } else {
                socketDelegate = nil
            }
            #endif
            socket = task
            receiveTask = Task { [weak self] in
                do {
                    if let registration {
                        let pending = try await Self.registerNode(registration, on: task)
                        self?.didOpen(task)
                        for data in pending { self?.handle(data, from: task) }
                    } else {
                        #if canImport(FoundationNetworking)
                        try await Self.awaitHandshake(on: task)
                        self?.didOpen(task)
                        #endif
                    }
                    while !Task.isCancelled {
                        if let data = try await task.receive().bytes {
                            if registration == nil {
                                self?.didOpen(task)
                            }
                            self?.handle(data, from: task)
                        }
                    }
                } catch {
                    self?.handleSocketFailure(error, from: task)
                }
            }
            return true
        }
        if started {
            task.resume()
        }
    }

    private func didOpen(_ task: URLSessionWebSocketTask) {
        let channels: [String]? = lock.withLock {
            guard socket === task, !closed, !ready else { return nil }
            ready = true
            reconnectAttempt = 0
            startPingLoop()
            return options.nodeRegistration == nil ? Array(desiredChannels) : []
        }
        guard let channels else { return }
        if !channels.isEmpty {
            send(command: ClientWsCommand(type: "subscribe", channels: channels))
        }
        emitLifecycle(.open)
    }

    private func startPingLoop() {
        pingTask?.cancel()
        pingTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(nanoseconds: 30_000_000_000) } catch { return }
                self?.sendPing()
            }
        }
    }

    private func handle(_ data: Data, from task: URLSessionWebSocketTask) {
        guard lock.withLock({ socket === task && ready }) else { return }
        let decoder = makeRelaycastDecoder()
        let encoder = makeRelaycastEncoder()
        do {
            if let delivery = try? decoder.decode(NodeDeliverFrame.self, from: data), delivery.type == "deliver" {
                let ack = delivery.acknowledgement
                guard delivery.seq == 0 || ack != nil else { return }
                if emit(Self.event(from: delivery)), let ack,
                   lock.withLock({ socket === task && options.nodeRegistration != nil }) {
                    let encoded = try encoder.encode(ack)
                    task.send(.string(String(decoding: encoded, as: UTF8.self))) { [weak self] error in
                        if let error { self?.emitLifecycle(.error(error.localizedDescription)) }
                    }
                }
                return
            }
            if let action = try? decoder.decode(NodeActionInvokeFrame.self, from: data), action.type == "action.invoke" {
                emit(Self.event(from: action))
                return
            }
            if let context = try? decoder.decode(NodeContextUpdateFrame.self, from: data), context.type == "context.update" {
                emit(Self.event(from: context))
                return
            }
            let event = try decoder.decode(WsEvent.self, from: data)
            if event.type != "deliver" { emit(event) }
        } catch {
            if lock.withLock({ options.debug }) {
                emitLifecycle(.error("Dropped malformed WebSocket message"))
            }
        }
    }

    private func handleSocketFailure(_ error: Error, from task: URLSessionWebSocketTask) {
        let terminal = (error as? RelayError)?.retryable == false
        let attempt: Int? = lock.withLock {
            guard !closed, socket === task else { return nil }
            closed = terminal
            socket = nil
            #if !canImport(FoundationNetworking)
            socketDelegate = nil
            #endif
            ready = false
            receiveTask = nil
            pingTask?.cancel()
            pingTask = nil
            return reconnectAttempt
        }
        guard let attempt else { return }
        task.cancel(with: .goingAway, reason: nil)
        emitLifecycle(.close)
        if terminal {
            emitLifecycle(.error(error.localizedDescription))
            emitLifecycle(.permanentlyDisconnected(attempt: attempt))
        } else {
            scheduleReconnect(error: error)
        }
    }

    private func scheduleReconnect(error: Error) {
        lock.lock()
        guard !closed, socket == nil, reconnectTask == nil else {
            lock.unlock()
            return
        }

        if reconnectAttempt >= options.maxReconnectAttempts {
            let attempt = reconnectAttempt
            closed = true
            lock.unlock()
            emitLifecycle(.error(error.localizedDescription))
            emitLifecycle(.permanentlyDisconnected(attempt: attempt))
            return
        }

        reconnectAttempt += 1
        let attempt = reconnectAttempt
        let delay = reconnectDelayMillisecondsLocked(attempt: attempt)
        lock.unlock()

        emitLifecycle(.reconnecting(attempt: attempt))
        let task = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: UInt64(delay) * 1_000_000) } catch { return }
            guard let self, !Task.isCancelled else { return }
            let shouldReconnect = self.lock.withLock {
                guard !Task.isCancelled else { return false }
                self.reconnectTask = nil
                return !self.closed && self.socket == nil
            }
            guard shouldReconnect else { return }
            self.openSocket()
        }
        let cancelled = lock.withLock { () -> Bool in
            guard !closed else { return true }
            reconnectTask = task
            return false
        }
        if cancelled {
            task.cancel()
        }
    }

    private func reconnectDelayMillisecondsLocked(attempt: Int) -> Int {
        let base = Double(options.reconnectBaseDelayMilliseconds)
        let exponential = min(Double(options.reconnectMaxDelayMilliseconds), base * pow(2, Double(max(0, attempt - 1))))
        let jitter = options.reconnectJitter ? Double.random(in: 0.5...1.5) : 1
        return max(1, Int((exponential * jitter).rounded()))
    }

    private func sendPing() {
        if let registration = lock.withLock({ options.nodeRegistration }) {
            let heartbeat: [String: JSONValue] = [
                "v": 1,
                "type": "node.heartbeat",
                "load": .null,
                "active_agents": 1,
                "handlers_live": false,
                "node_id": .string(registration.nodeId),
                "name": .string(registration.name),
                "capabilities": [],
                "max_agents": 1,
                "version": .string(relaycastSDKVersion)
            ]
            send(json: heartbeat)
            return
        }
        send(raw: #"{"type":"ping"}"#)
    }

    #if canImport(FoundationNetworking)
    private static func awaitHandshake(on task: URLSessionWebSocketTask) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            task.sendPing { error in
                if let error {
                    continuation.resume(throwing: error)
                } else {
                    continuation.resume()
                }
            }
        }
    }
    #endif

    // The queue and reply belong to this socket alone, even if a new socket
    // reuses the same registration ID. Unconfirmed work can replay on failure.
    private static func registerNode(_ node: DirectNodeRegistration, on task: URLSessionWebSocketTask) async throws -> [Data] {
        let id = "register-\(node.nodeId)"
        let frame: [String: JSONValue] = [
            "v": 1, "id": .string(id), "type": "node.register",
            "node_id": .string(node.nodeId), "name": .string(node.name),
            "capabilities": [], "max_agents": 1, "tags": ["implicit", "direct", "sdk"],
            "version": .string(relaycastSDKVersion), "resume_cursor": .null
        ]
        let deadline = Task {
            try await Task.sleep(nanoseconds: 10_000_000_000)
            task.cancel(with: .goingAway, reason: nil)
        }
        defer { deadline.cancel() }
        try await task.send(.string(String(decoding: try makeRelaycastEncoder().encode(frame), as: UTF8.self)))
        var pending: [Data] = []
        while true {
            guard let data = try await task.receive().bytes else { continue }
            if try acceptsNodeRegistration(data, id: id) { return pending }
            guard pending.count < 64 else { throw URLError(.dataLengthExceedsMaximum) }
            pending.append(data)
        }
    }

    private func send(command: ClientWsCommand) {
        do {
            let data = try makeRelaycastEncoder().encode(command)
            guard let raw = String(data: data, encoding: .utf8) else { return }
            send(raw: raw)
        } catch {
            emitLifecycle(.error(error.localizedDescription))
        }
    }

    private func send(raw: String) {
        let task = lock.withLock { socket }
        task?.send(.string(raw)) { [weak self] error in
            if let error {
                self?.emitLifecycle(.error(error.localizedDescription))
            }
        }
    }

    private func send(json: [String: JSONValue]) {
        do {
            let data = try makeRelaycastEncoder().encode(json)
            guard let raw = String(data: data, encoding: .utf8) else { return }
            send(raw: raw)
        } catch {
            emitLifecycle(.error(error.localizedDescription))
        }
    }

    private func websocketURL() -> URL? {
        let rawBase = (options.baseURL ?? "https://cast.agentrelay.com")
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            .replacingOccurrences(of: "https://", with: "wss://")
            .replacingOccurrences(of: "http://", with: "ws://")

        guard var components = URLComponents(string: "\(rawBase)\(options.path)") else {
            return nil
        }

        var items = [
            URLQueryItem(name: "token", value: options.token),
            URLQueryItem(name: "origin_surface", value: options.originSurface ?? RelaycastOrigin.surface),
            URLQueryItem(name: "origin_client", value: options.originClient ?? RelaycastOrigin.client),
            URLQueryItem(name: "origin_version", value: options.originVersion ?? RelaycastOrigin.version)
        ]
        if let harness = sanitizeHarness(options.harness) {
            items.append(URLQueryItem(name: "harness", value: harness))
        }
        if let agentRelayDistinctID = sanitizeAgentRelayDistinctID(options.agentRelayDistinctID) {
            items.append(URLQueryItem(name: agentRelayDistinctIDQuery, value: agentRelayDistinctID))
        }
        components.queryItems = items
        return components.url
    }

    func register(
        event: String,
        matching: @escaping @Sendable (WsEvent) -> Bool = { _ in true },
        handler: @escaping @Sendable (WsEvent) -> Void
    ) -> () -> Void {
        let id = UUID()
        lock.withLock {
            handlers[event, default: [:]][id] = { value in
                guard matching(value) else { return false }
                handler(value)
                return true
            }
        }
        return { [weak self] in
            self?.lock.withLock {
                self?.handlers[event]?[id] = nil
            }
        }
    }

    private func registerLifecycle(event: String, handler: @escaping @Sendable (WsLifecycleEvent) -> Void) -> () -> Void {
        let id = UUID()
        lock.withLock {
            lifecycleHandlers[event, default: [:]][id] = handler
        }
        return { [weak self] in
            self?.lock.withLock {
                self?.lifecycleHandlers[event]?[id] = nil
            }
        }
    }

    @discardableResult
    func emit(_ event: WsEvent) -> Bool {
        let callbacks = lock.withLock {
            Array((handlers[event.type] ?? [:]).values) + Array((handlers["*"] ?? [:]).values)
        }
        var handled = false
        for callback in callbacks {
            if callback(event) { handled = true }
        }
        return handled
    }

    private func emitLifecycle(_ event: WsLifecycleEvent) {
        let name: String
        switch event {
        case .open:
            name = "open"
        case .close:
            name = "close"
        case .error:
            name = "error"
        case .reconnecting:
            name = "reconnecting"
        case .permanentlyDisconnected:
            name = "permanently_disconnected"
        }

        let callbacks = lock.withLock { Array((lifecycleHandlers[name] ?? [:]).values) }
        for callback in callbacks {
            callback(event)
        }
    }
}

#if !canImport(FoundationNetworking)
private final class WebSocketOpenDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let onOpen: @Sendable () -> Void

    init(onOpen: @escaping @Sendable () -> Void) {
        self.onOpen = onOpen
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        onOpen()
    }
}
#endif

private extension URLSessionWebSocketTask.Message {
    var bytes: Data? {
        switch self {
        case .data(let data): return data
        case .string(let text): return Data(text.utf8)
        @unknown default: return nil
        }
    }
}

func acceptsNodeRegistration(_ data: Data, id: String) throws -> Bool {
    guard let reply = try? JSONDecoder().decode(WsEvent.self, from: data),
          reply.payload["id"] == .string(id) else { return false }
    guard reply.type == "reply", reply.payload["ok"] == .bool(true) else {
        let message: String
        if case .string(let reason)? = reply.payload["message"], !reason.isEmpty {
            message = reason
        } else {
            message = "node.register rejected"
        }
        if case .string(let code)? = reply.payload["code"] {
            throw RelayError.api(code: code, message: message, statusCode: nil,
                                 retryable: code == "node_control_failed" || reply.payload["retryable"] == .bool(true))
        }
        throw RelayError.invalidResponse(message, statusCode: nil)
    }
    let capability = "delivery.ack.delivery_id"
    guard case .object(let body) = reply.payload["data"],
          case .array(let capabilities) = body["capabilities"],
          capabilities.contains(.string(capability)) else {
        throw RelayError.api(code: "unsupported_engine_capability",
                             message: "node.register requires \(capability). Upgrade the engine to 12.10.0 or later.",
                             statusCode: nil, retryable: false)
    }
    return true
}

struct NodeDeliverFrame: Decodable {
    let type: String
    let deliveryId: String
    let agent: String
    let seq: Int
    let payload: NodeDeliverPayload

    var acknowledgement: [String: JSONValue]? {
        guard seq > 0, !agent.isEmpty, !deliveryId.isEmpty else { return nil }
        return ["v": 1, "type": "delivery.ack", "agent": .string(agent), "delivery_id": .string(deliveryId)]
    }
}

struct NodeDeliverPayload: Decodable {
    let type: String
    let data: [String: JSONValue]
}

private struct NodeActionInvokeFrame: Codable {
    let type: String
    let invocationId: String
    let action: String
    let agentId: String?
    let agentName: String?
    let input: JSONValue?
}

private struct NodeContextUpdateFrame: Codable {
    let type: String
    let event: String
    let data: [String: JSONValue]
}

extension WsClient {
    static func event(from deliver: NodeDeliverFrame) -> WsEvent {
        let type = deliver.payload.type
        let data = deliver.payload.data
        switch type {
        case "message.created":
            return WsEvent(type: type, payload: [
                "channel": stringValue(data["channel_name"]).map(JSONValue.string) ?? .string(""),
                "message": .object([
                    "id": data["id"] ?? .null,
                    "agent_id": data["agent_id"] ?? .null,
                    "agent_name": data["agent_name"] ?? data["from_name"] ?? .string("unknown"),
                    "text": data["text"] ?? .string(""),
                    "attachments": data["attachments"] ?? .array([]),
                    "injection_mode": data["injection_mode"] ?? .null
                ])
            ])
        case "thread.reply":
            var payload: [String: JSONValue] = [
                "channel": stringValue(data["channel_name"]).map(JSONValue.string) ?? .string(""),
                "parent_id": data["thread_id"] ?? .null,
                "message": .object([
                    "id": data["id"] ?? .null,
                    "agent_id": data["agent_id"] ?? .null,
                    "agent_name": data["agent_name"] ?? data["from_name"] ?? .string("unknown"),
                    "text": data["text"] ?? .string("")
                ])
            ]
            if case .string(let id)? = data["conversation_id"], !id.isEmpty {
                payload["conversation_id"] = .string(id)
            }
            return WsEvent(type: type, payload: payload)
        default:
            return WsEvent(type: type, payload: data)
        }
    }

    private static func event(from action: NodeActionInvokeFrame) -> WsEvent {
        WsEvent(type: "action.invoked", payload: [
            "invocation_id": .string(action.invocationId),
            "action_name": .string(action.action),
            "caller_name": .string("node"),
            "handler_agent_id": .string(action.agentId ?? ""),
            "handler_agent_name": action.agentName.map(JSONValue.string) ?? .null,
            "input": action.input ?? .object([:])
        ])
    }

    private static func event(from context: NodeContextUpdateFrame) -> WsEvent {
        WsEvent(type: context.event, payload: context.data)
    }

    private static func stringValue(_ value: JSONValue?) -> String? {
        if case .string(let raw)? = value {
            return raw
        }
        return nil
    }
}

private struct ClientWsCommand: Codable {
    let type: String
    let channels: [String]
}

private extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}
