import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import Relaycast

final class RelaycastTests: XCTestCase {
    func testCredentialIntakeObserverScopeRoundTrips() throws {
        let wire = Data("\"credential-intake:read\"".utf8)
        let scope = try JSONDecoder().decode(ObserverScope.self, from: wire)
        XCTAssertEqual(scope, .credentialIntakeRead)
        XCTAssertEqual(try JSONEncoder().encode(scope), wire)
    }

    override func tearDown() {
        MockURLProtocol.handler = nil
        super.tearDown()
    }

    func testWorkspaceMetadataRequestsPreserveJSONKeysAndNulls() throws {
        let metadata: [String: JSONValue] = [
            "camelKey": .object(["nested_key": .array([.bool(true), .int(42), .null])]),
            "remove": .null
        ]
        let encoder = makeRelaycastEncoder()
        let createData = try encoder.encode(CreateWorkspaceRequest(name: "test", metadata: metadata))
        let create = try XCTUnwrap(JSONSerialization.jsonObject(with: createData) as? [String: Any])
        XCTAssertEqual(create["metadata"] as? NSDictionary, ["camelKey": ["nested_key": [true, 42, NSNull()]], "remove": NSNull()] as NSDictionary)
        let updateData = try encoder.encode(UpdateWorkspaceRequest(systemPrompt: "prompt", metadata: metadata))
        let update = try XCTUnwrap(JSONSerialization.jsonObject(with: updateData) as? [String: Any])
        XCTAssertEqual(update["system_prompt"] as? String, "prompt")
        XCTAssertEqual(update["metadata"] as? NSDictionary, create["metadata"] as? NSDictionary)
        let plainData = try encoder.encode(CreateWorkspaceRequest(name: "test"))
        let plain = try XCTUnwrap(JSONSerialization.jsonObject(with: plainData) as? [String: Any])
        XCTAssertNil(plain["metadata"])
        XCTAssertEqual(WorkspaceBootstrapOptions(metadata: metadata).metadata, metadata)
    }

    func testCredentialUpgradeSendsThePresentedCredential() async throws {
        let relay = try RelayCast(options: RelayCastOptions(apiKey: "rk_live_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)), session: makeMockSession())
        MockURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.path, "/v1/credentials/upgrade")
            XCTAssertEqual(request.httpMethod, "POST")
            let kind = request.value(forHTTPHeaderField: "Authorization") == "Bearer at_live_agent" ? "agent" : "workspace"
            return jsonResponse(["ok": true, "data": ["credential": "ar_\(kind)", "kind": kind, "legacy_expires_at": "2026-12-01T00:00:00.000Z"]])
        }
        let workspace = try await relay.credentials.upgrade()
        XCTAssertEqual(workspace, CredentialUpgradeResponse(credential: "ar_workspace", kind: "workspace", legacyExpiresAt: "2026-12-01T00:00:00.000Z"))
        let agent = try await relay.credentials.upgrade("at_live_agent")
        XCTAssertEqual(agent.kind, "agent")
    }

    func testWorkspaceMetadataUpdateAndRead() async throws {
        let relay = try RelayCast(options: RelayCastOptions(apiKey: "rk_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)), session: makeMockSession())
        MockURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.path, "/v1/workspace")
            if request.httpMethod == "PATCH" {
                let body = try XCTUnwrap(requestBodyData(request))
                let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
                XCTAssertEqual(json["metadata"] as? NSDictionary, ["remove": NSNull(), "camelKey": ["nested_key": true]] as NSDictionary)
            } else {
                XCTAssertEqual(request.httpMethod, "GET")
            }
            return jsonResponse(["ok": true, "data": ["id": "ws_1", "name": "test", "created_at": "now", "metadata": ["camelKey": ["nested_key": true]]]])
        }
        let updated = try await relay.workspace.update(UpdateWorkspaceRequest(metadata: ["remove": .null, "camelKey": .object(["nested_key": .bool(true)])]))
        XCTAssertEqual(updated.metadata, ["camelKey": .object(["nested_key": .bool(true)])])
        let loaded = try await relay.workspace.info()
        XCTAssertEqual(loaded.metadata, updated.metadata)
    }

    func testWorkspaceMetadataResponsePreservesJSONKeys() throws {
        let data = Data(#"{"id":"ws_1","name":"test","created_at":"now","metadata":{"camelKey":{"nested_key":[true,42,null]},"empty":""}}"#.utf8)
        let workspace = try makeRelaycastDecoder().decode(Workspace.self, from: data)
        XCTAssertEqual(workspace.metadata?["camelKey"], .object(["nested_key": .array([.bool(true), .int(42), .null])]))
        XCTAssertEqual(workspace.metadata?["empty"], .string(""))
    }

    func testAgentStatusDecodesHostedLifecycleStatuses() throws {
        for status in ["active", "idle", "blocked", "waiting", "offline"] {
            let decoded = try JSONDecoder().decode(AgentStatus.self, from: Data("\"\(status)\"".utf8))
            XCTAssertEqual(decoded.rawValue, status)
        }
    }

    func testActionInvocationDecodesHostedInvocationIdentifier() throws {
        // The hosted API identifies an invocation as `invocation_id` on the
        // status-poll and completion routes; decoding it as `id` failed every
        // action completion with "Invalid Relaycast API response".
        let payload = Data("""
        {
          "invocation_id": "inv_215317590589313024",
          "action_name": "add_rectangle",
          "caller_id": "215317575185170432",
          "caller_name": "board-driver",
          "input": {"x": 120},
          "output": {"text": "Added rectangle rect-1"},
          "status": "completed",
          "error": null,
          "duration_ms": 42,
          "created_at": "2026-08-18T03:55:13.000Z",
          "completed_at": "2026-08-18T03:55:14.000Z"
        }
        """.utf8)

        let decoded = try makeRelaycastDecoder().decode(ActionInvocation.self, from: payload)
        XCTAssertEqual(decoded.invocationId, "inv_215317590589313024")
        XCTAssertEqual(decoded.actionName, "add_rectangle")
        XCTAssertEqual(decoded.status, "completed")
        XCTAssertEqual(decoded.durationMs, 42)
        XCTAssertEqual(decoded.completedAt, "2026-08-18T03:55:14.000Z")
        XCTAssertEqual(decoded.output?["text"], .string("Added rectangle rect-1"))

        let encoded = try JSONSerialization.jsonObject(with: makeRelaycastEncoder().encode(decoded)) as? [String: Any]
        XCTAssertEqual(encoded?["invocation_id"] as? String, "inv_215317590589313024")
        XCTAssertNil(encoded?["id"])
        XCTAssertEqual(encoded?["duration_ms"] as? Int, 42)
        XCTAssertEqual(encoded?["completed_at"] as? String, "2026-08-18T03:55:14.000Z")
    }

    func testActionInvocationAcceptsPlainIdAlias() throws {
        let payload = Data("""
        {"id": "inv_1", "status": "completed"}
        """.utf8)

        let decoded = try makeRelaycastDecoder().decode(ActionInvocation.self, from: payload)
        XCTAssertEqual(decoded.invocationId, "inv_1")
    }

    /// `id` is a deprecated alias of `invocationId`. This test is deprecated so
    /// reading the alias does not fail the suite under warnings-as-errors.
    @available(*, deprecated)
    func testActionInvocationKeepsDeprecatedIdAccessor() throws {
        let decoder = makeRelaycastDecoder()
        let hosted = Data(#"{"invocation_id":"inv_215317590589313024","status":"completed"}"#.utf8)
        let alias = Data(#"{"id":"inv_1","status":"completed"}"#.utf8)
        XCTAssertEqual(try decoder.decode(ActionInvocation.self, from: hosted).id, "inv_215317590589313024")
        XCTAssertEqual(try decoder.decode(ActionInvocation.self, from: alias).id, "inv_1")
    }

    func testActionInvocationPrefersInvocationIdWhenBothKeysArePresent() throws {
        let payload = Data("""
        {"invocation_id": "inv_real", "id": "inv_alias", "status": "completed"}
        """.utf8)

        let decoded = try makeRelaycastDecoder().decode(ActionInvocation.self, from: payload)
        XCTAssertEqual(decoded.invocationId, "inv_real")
    }

    func testActionInvocationDurationAllowsMissingNullAndZero() throws {
        let decoder = makeRelaycastDecoder()
        let missing = Data(#"{"invocation_id":"inv_1","status":"completed"}"#.utf8)
        let nullDuration = Data(#"{"invocation_id":"inv_1","status":"completed","duration_ms":null}"#.utf8)
        let zero = Data(#"{"invocation_id":"inv_1","status":"completed","duration_ms":0}"#.utf8)

        XCTAssertNil(try decoder.decode(ActionInvocation.self, from: missing).durationMs)
        XCTAssertNil(try decoder.decode(ActionInvocation.self, from: nullDuration).durationMs)
        XCTAssertEqual(try decoder.decode(ActionInvocation.self, from: zero).durationMs, 0)
    }

    func testActionInvocationRejectsNegativeDuration() {
        let payload = Data(#"{"invocation_id":"inv_1","status":"completed","duration_ms":-1}"#.utf8)

        XCTAssertThrowsError(try makeRelaycastDecoder().decode(ActionInvocation.self, from: payload)) { error in
            guard case DecodingError.dataCorrupted(let context) = error else {
                return XCTFail("expected dataCorrupted, got \(error)")
            }
            XCTAssertTrue(context.debugDescription.contains("nonnegative"))
        }
    }

    func testHttpClientEncodesSnakeCaseAndOriginHeaders() async throws {
        let session = makeMockSession()
        let client = try HttpClient(
            options: ClientOptions(
                apiKey: "rk_test",
                baseURL: "https://relay.test",
                retryPolicy: RetryPolicy(maxRetries: 0),
                harness: "Codex/1.0",
                agentRelayDistinctID: "relay:abc"
            ),
            session: session
        )

        MockURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.path, "/v1/agents")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer rk_test")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-SDK-Version"), relaycastSDKVersion)
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Relaycast-Origin-Client"), "@relaycast/sdk-swift")
            XCTAssertEqual(request.value(forHTTPHeaderField: relaycastHarnessHeader), "codex/1.0")
            XCTAssertEqual(request.value(forHTTPHeaderField: agentRelayDistinctIDHeader), "relay:abc")

            let body = try XCTUnwrap(requestBodyData(request))
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(json["name"] as? String, "Worker")
            XCTAssertEqual(json["type"] as? String, "agent")

            return jsonResponse([
                "ok": true,
                "data": [
                    "id": "agent_1",
                    "name": "Worker",
                    "token": "at_test",
                    "status": "offline",
                    "created_at": "2026-06-06T00:00:00Z"
                ]
            ])
        }

        let created: CreateAgentResponse = try await client.post(
            "/v1/agents",
            body: CreateAgentRequest(name: "Worker", type: .agent)
        )

        XCTAssertEqual(created.createdAt, "2026-06-06T00:00:00Z")
    }

    func testHttpClientDecamelizesQueryAndIdempotencyHeaders() async throws {
        let session = makeMockSession()
        let client = try HttpClient(
            options: ClientOptions(apiKey: "rk_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)),
            session: session
        )

        MockURLProtocol.handler = { request in
            let components = try XCTUnwrap(URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false))
            let query = Dictionary(uniqueKeysWithValues: (components.queryItems ?? []).map { ($0.name, $0.value ?? "") })
            XCTAssertEqual(query["include_archived"], "true")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Idempotency-Key"), "idem-1")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Idempotency-Key"), "idem-1")

            return jsonResponse([
                "ok": true,
                "data": []
            ])
        }

        let _: [Channel] = try await client.get(
            "/v1/channels",
            query: ["includeArchived": "true"],
            options: RequestOptions(idempotencyKey: "idem-1")
        )
    }

    func testHttpClientThrowsApiError() async throws {
        let session = makeMockSession()
        let client = try HttpClient(
            options: ClientOptions(apiKey: "rk_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)),
            session: session
        )

        MockURLProtocol.handler = { _ in
            jsonResponse([
                "ok": false,
                "error": [
                    "code": "not_found",
                    "message": "Missing"
                ]
            ], status: 404)
        }

        do {
            let _: Workspace = try await client.get("/v1/workspace")
            XCTFail("Expected RelayError")
        } catch let error as RelayError {
            XCTAssertEqual(error.code, "not_found")
            XCTAssertEqual(error.statusCode, 404)
            XCTAssertFalse(error.retryable)
        }
    }

    func testHttpClientRetriesRetryableStatuses() async throws {
        let session = makeMockSession()
        let client = try HttpClient(
            options: ClientOptions(
                apiKey: "rk_test",
                baseURL: "https://relay.test",
                retryPolicy: RetryPolicy(maxRetries: 1, backoffMilliseconds: 0, jitter: false)
            ),
            session: session
        )
        var attempts = 0

        MockURLProtocol.handler = { _ in
            attempts += 1
            if attempts == 1 {
                return jsonResponse([
                    "ok": false,
                    "error": [
                        "code": "server_error",
                        "message": "Try again"
                    ]
                ], status: 500)
            }
            return jsonResponse([
                "ok": true,
                "data": [
                    "id": "ws_1",
                    "name": "demo",
                    "system_prompt": NSNull(),
                    "created_at": "2026-06-06T00:00:00Z",
                    "metadata": [:]
                ]
            ])
        }

        let workspace: Workspace = try await client.get("/v1/workspace")
        XCTAssertEqual(workspace.name, "demo")
        XCTAssertEqual(attempts, 2)
    }

    func testHttpClientDoesNotRetryUnkeyedPostStatusFailure() async throws {
        let session = makeMockSession()
        let client = try HttpClient(
            options: ClientOptions(
                apiKey: "rk_test",
                baseURL: "https://relay.test",
                retryPolicy: RetryPolicy(maxRetries: 2, backoffMilliseconds: 0, jitter: false)
            ),
            session: session
        )
        var attempts = 0
        MockURLProtocol.handler = { _ in
            attempts += 1
            return jsonResponse([
                "ok": false,
                "error": ["code": "server_error", "message": "Try again"]
            ], status: 503)
        }

        do {
            let _: CreateAgentResponse = try await client.post(
                "/v1/agents",
                body: CreateAgentRequest(name: "Worker", type: .agent)
            )
            XCTFail("Expected server failure")
        } catch let error as RelayError {
            XCTAssertEqual(error.statusCode, 503)
        }
        XCTAssertEqual(attempts, 1)
    }

    func testHttpClientDoesNotRetryUnkeyedPatchTransportFailure() async throws {
        let session = makeMockSession()
        let client = try HttpClient(
            options: ClientOptions(
                apiKey: "rk_test",
                baseURL: "https://relay.test",
                retryPolicy: RetryPolicy(maxRetries: 2, backoffMilliseconds: 0, jitter: false)
            ),
            session: session
        )
        var attempts = 0
        MockURLProtocol.handler = { _ in
            attempts += 1
            throw URLError(.timedOut)
        }

        do {
            let _: Workspace = try await client.patch(
                "/v1/workspace",
                body: UpdateWorkspaceRequest(name: "renamed")
            )
            XCTFail("Expected transport failure")
        } catch let error as RelayError {
            XCTAssertEqual(error.code, "transport_error")
        }
        XCTAssertEqual(attempts, 1)
    }

    func testRelayCastRegistersAgentAndResolvesIdentity() async throws {
        let session = makeMockSession()
        let relay = try RelayCast(
            options: RelayCastOptions(apiKey: "rk_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)),
            session: session
        )

        MockURLProtocol.handler = { request in
            switch request.url?.path {
            case "/v1/agents":
                return jsonResponse([
                    "ok": true,
                    "data": [
                        "id": "agent_1",
                        "name": "Worker",
                        "token": "at_test",
                        "status": "offline",
                        "created_at": "2026-06-06T00:00:00Z"
                    ]
                ])
            case "/v1/workspace":
                return jsonResponse([
                    "ok": true,
                    "data": [
                        "id": "ws_1",
                        "name": "demo",
                        "system_prompt": NSNull(),
                        "created_at": "2026-06-06T00:00:00Z",
                        "metadata": [:]
                    ]
                ])
            default:
                return jsonResponse(["ok": false, "error": ["code": "not_found", "message": "Missing"]], status: 404)
            }
        }

        let created = try await relay.agents.register(CreateAgentRequest(name: "Worker", type: .agent))
        let identity = try await relay.resolveIdentity()

        XCTAssertEqual(created.token, "at_test")
        XCTAssertEqual(identity.agentId, "agent_1")
        XCTAssertEqual(identity.workspaceId, "ws_1")
    }

    func testAgentClientSendStripsHashAndSendsIdempotencyKey() async throws {
        let session = makeMockSession()
        let http = try HttpClient(
            options: ClientOptions(apiKey: "at_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)),
            session: session
        )
        let agent = try AgentClient(client: http)

        MockURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.path, "/v1/channels/general/messages")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Idempotency-Key"), "msg-1")
            let body = try XCTUnwrap(requestBodyData(request))
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            XCTAssertEqual(json["text"] as? String, "hello")
            XCTAssertEqual(json["mode"] as? String, "wait")

            return jsonResponse([
                "ok": true,
                "data": [
                    "id": "msg_1",
                    "channel_id": "ch_1",
                    "agent_id": "agent_1",
                    "agent_name": "Worker",
                    "agent_type": "agent",
                    "text": "hello",
                    "blocks": NSNull(),
                    "metadata": [:],
                    "has_attachments": false,
                    "thread_id": NSNull(),
                    "attachments": [],
                    "created_at": "2026-06-06T00:00:00Z",
                    "reply_count": 0,
                    "reactions": [],
                    "read_by_count": 0
                ]
            ])
        }

        let message = try await agent.send("#general", text: "hello", options: SendMessageOptions(idempotencyKey: "msg-1"))
        XCTAssertEqual(message.id, "msg_1")
    }

    func testDeliveriesSendsWaitAsLongPollQuery() async throws {
        let session = makeMockSession()
        let http = try HttpClient(
            options: ClientOptions(apiKey: "at_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)),
            session: session
        )
        let agent = try AgentClient(client: http)

        MockURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.path, "/v1/deliveries")
            let query = URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false)?.queryItems ?? []
            XCTAssertEqual(query.first { $0.name == "wait" }?.value, "25000")
            XCTAssertEqual(query.first { $0.name == "limit" }?.value, "50")
            return jsonResponse(["ok": true, "data": []])
        }

        let items = try await agent.deliveries(options: ListDeliveriesOptions(limit: 50, waitMs: 25_000))
        XCTAssertTrue(items.isEmpty)
    }

    func testNodesListSendsCapabilityFilterAndDecodesRoster() async throws {
        let session = makeMockSession()
        let relay = try RelayCast(
            options: RelayCastOptions(apiKey: "rk_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)),
            session: session
        )

        MockURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.path, "/v1/nodes")
            let components = try XCTUnwrap(URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false))
            let query = Dictionary(uniqueKeysWithValues: (components.queryItems ?? []).map { ($0.name, $0.value ?? "") })
            XCTAssertEqual(query["capability"], "code")

            return jsonResponse([
                "ok": true,
                "data": [[
                    "id": "node_1",
                    "name": "alpha",
                    "kind": "ws",
                    "role": "broker",
                    "delivery_adapter": "ws.node.v1",
                    "delivery": NSNull(),
                    "capabilities": [["name": "code", "kind": "executor", "metadata": ["region": "us"]]],
                    "tags": ["primary"],
                    "version": "1.2.3",
                    "status": "online",
                    "live": true,
                    "handlers_live": true,
                    "load": 0.25,
                    "active_agents": 2,
                    "max_agents": 8,
                    "last_heartbeat_at": "2026-06-06T00:00:00Z",
                    "created_at": "2026-06-05T00:00:00Z"
                ]]
            ])
        }

        let nodes = try await relay.nodes.list(NodeListQuery(capability: "code"))
        XCTAssertEqual(nodes.count, 1)
        XCTAssertEqual(nodes[0].name, "alpha")
        XCTAssertEqual(nodes[0].capabilities.first?.name, "code")
        XCTAssertEqual(nodes[0].capabilities.first?.kind, "executor")
        XCTAssertEqual(nodes[0].activeAgents, 2)
        XCTAssertTrue(nodes[0].handlersLive)
        XCTAssertEqual(nodes[0].kind, "ws")
        XCTAssertEqual(nodes[0].role, "broker")
    }

    func testNodesCreateAndBindings() async throws {
        let session = makeMockSession()
        let relay = try RelayCast(
            options: RelayCastOptions(apiKey: "rk_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)),
            session: session
        )

        MockURLProtocol.handler = { request in
            switch (request.httpMethod, request.url?.path) {
            case ("POST", "/v1/nodes"):
                XCTAssertEqual(request.value(forHTTPHeaderField: "X-Relaycast-Node-Token"), "nt_live_current")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Idempotency-Key"), "node-rotation-00000000-0000-4000-8000-000000000001")
                let body = try XCTUnwrap(requestBodyData(request))
                let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
                XCTAssertEqual(json["name"] as? String, "http-node")
                XCTAssertEqual(json["machine_id"] as? String, "machine-http")
                XCTAssertEqual(json["kind"] as? String, "http_push")
                XCTAssertNil(json["current_token"])
                let delivery = try XCTUnwrap(json["delivery"] as? [String: Any])
                let auth = try XCTUnwrap(delivery["auth"] as? [String: Any])
                XCTAssertEqual(auth["signature_header"] as? String, "X-Custom-Signature")
                return jsonResponse([
                    "ok": true,
                    "data": [
                        "id": "node_1",
                        "name": "http-node",
                        "kind": "http_push",
                        "role": "direct",
                        "delivery_adapter": "http.hmac.v1",
                        "delivery": [
                            "url": "https://receiver.example.test/relaycast",
                            "ack_mode": "manual",
                            "auth": [
                                "type": "hmac_sha256",
                                "secret": "[redacted]",
                                "signature_header": "X-Custom-Signature"
                            ]
                        ],
                        "capabilities": [],
                        "tags": [],
                        "version": "unknown",
                        "status": "offline",
                        "live": false,
                        "handlers_live": false,
                        "load": 0,
                        "active_agents": 0,
                        "max_agents": 1,
                        "last_heartbeat_at": NSNull(),
                        "created_at": "2026-06-06T00:00:00Z",
                        "token": "nt_live_test"
                    ]
                ])
            case ("GET", "/v1/nodes/http-node/agents"):
                return jsonResponse([
                    "ok": true,
                    "data": [[
                        "id": "anb_1",
                        "agent_id": "agent_1",
                        "agent_name": "billing-agent",
                        "node_id": "node_1",
                        "node_name": "http-node",
                        "node_kind": "http_push",
                        "node_role": "direct",
                        "status": "active",
                        "session_ref": NSNull(),
                        "priority": 0,
                        "created_at": "2026-06-06T00:00:00Z",
                        "updated_at": NSNull()
                    ]]
                ])
            case ("POST", "/v1/nodes/http-node/agents"):
                let body = try XCTUnwrap(requestBodyData(request))
                let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
                XCTAssertEqual(json["agent_name"] as? String, "billing-agent")
                return jsonResponse([
                    "ok": true,
                    "data": [
                        "id": "anb_1",
                        "agent_id": "agent_1",
                        "agent_name": "billing-agent",
                        "node_id": "node_1",
                        "node_name": "http-node",
                        "node_kind": "http_push",
                        "node_role": "direct",
                        "status": "active",
                        "session_ref": NSNull(),
                        "priority": 5,
                        "created_at": "2026-06-06T00:00:00Z",
                        "updated_at": NSNull()
                    ]
                ])
            case ("DELETE", "/v1/nodes/http-node/agents/billing-agent"):
                return (
                    HTTPURLResponse(url: URL(string: "https://relay.test")!, statusCode: 204, httpVersion: nil, headerFields: nil)!,
                    Data()
                )
            default:
                return jsonResponse(["ok": false, "error": ["code": "not_found", "message": "Missing"]], status: 404)
            }
        }

        let created = try await relay.nodes.create(CreateNodeRequest(
            name: "http-node",
            machineId: "machine-http",
            kind: "http_push",
            delivery: .httpPush(HttpPushNodeDelivery(
                url: "https://receiver.example.test/relaycast",
                ackMode: "manual",
                auth: NodeDeliveryAuth(
                    type: "hmac_sha256",
                    secret: "secret",
                    signatureHeader: "X-Custom-Signature",
                    timestampHeader: "X-Custom-Timestamp",
                    signedPayload: "timestamp.body",
                    prefix: "sig="
                )
            ))
        ), currentToken: "nt_live_current", idempotencyKey: "node-rotation-00000000-0000-4000-8000-000000000001")
        XCTAssertEqual(created.token, "nt_live_test")
        XCTAssertEqual(created.deliveryAdapter, "http.hmac.v1")
        guard case .httpPush(let createdDelivery) = created.delivery else {
            return XCTFail("expected typed http_push delivery")
        }
        XCTAssertEqual(createdDelivery.url, "https://receiver.example.test/relaycast")
        XCTAssertEqual(createdDelivery.ackMode, "manual")
        XCTAssertEqual(createdDelivery.auth?.signatureHeader, "X-Custom-Signature")

        let bindings = try await relay.nodes.listAgents("http-node")
        XCTAssertEqual(bindings[0].agentName, "billing-agent")

        let binding = try await relay.nodes.bindAgent("http-node", request: BindAgentToNodeRequest(agentName: "billing-agent", priority: 5))
        XCTAssertEqual(binding.priority, 5)

        try await relay.nodes.unbindAgent("http-node", agentName: "billing-agent")
    }

    func testNodeCreateWithoutRecoveryKeyDoesNotRetryAmbiguousServerFailure() async throws {
        let session = makeMockSession()
        let relay = try RelayCast(
            options: RelayCastOptions(
                apiKey: "rk_test",
                baseURL: "https://relay.test",
                retryPolicy: RetryPolicy(maxRetries: 2, backoffMilliseconds: 0, jitter: false)
            ),
            session: session
        )
        var attempts = 0
        MockURLProtocol.handler = { _ in
            attempts += 1
            return jsonResponse([
                "ok": false,
                "error": ["code": "database_overloaded", "message": "ambiguous failure"]
            ], status: 503)
        }

        do {
            let _ = try await relay.nodes.create(
                CreateNodeRequest(nodeId: "node_1", name: "http-node"),
                currentToken: "nt_live_current"
            )
            XCTFail("Expected ambiguous server failure")
        } catch let error as RelayError {
            XCTAssertEqual(error.statusCode, 503)
        }
        XCTAssertEqual(attempts, 1)
    }

    func testNodeCreateRejectsBlankRotationCredentialsBeforeRequest() async throws {
        let session = makeMockSession()
        let relay = try RelayCast(
            options: RelayCastOptions(apiKey: "rk_test", baseURL: "https://relay.test"),
            session: session
        )
        var attempts = 0
        MockURLProtocol.handler = { _ in
            attempts += 1
            return jsonResponse(["ok": true, "data": [:]])
        }

        for (currentToken, idempotencyKey) in [
            ("", nil),
            (" \t", nil),
            ("nt_live_current", ""),
            ("nt_live_current", " \t")
        ] as [(String?, String?)] {
            do {
                let _ = try await relay.nodes.create(
                    CreateNodeRequest(nodeId: "node_1", name: "http-node"),
                    currentToken: currentToken,
                    idempotencyKey: idempotencyKey
                )
                XCTFail("Expected blank rotation credential rejection")
            } catch let error as RelayError {
                XCTAssertEqual(error.code, "invalid_request")
            }
        }
        XCTAssertEqual(attempts, 0)
    }

    func testObserverTokensCreateListUpdateRotateAndRevoke() async throws {
        let session = makeMockSession()
        let relay = try RelayCast(
            options: RelayCastOptions(apiKey: "rk_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)),
            session: session
        )

        MockURLProtocol.handler = { request in
            switch (request.httpMethod, request.url?.path) {
            case ("POST", "/v1/observer-tokens"):
                let body = try XCTUnwrap(requestBodyData(request))
                let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
                XCTAssertEqual(json["name"] as? String, "dashboard")
                XCTAssertEqual(json["scopes"] as? [String], ["stream:read", "messages:read"])
                let filters = try XCTUnwrap(json["filters"] as? [String: Any])
                XCTAssertEqual(filters["channel_names"] as? [String], ["general"])
                XCTAssertEqual(filters["include_dms"] as? Bool, false)
                return jsonResponse([
                    "ok": true,
                    "data": observerTokenData(token: "ot_live_secret")
                ], status: 201)
            case ("GET", "/v1/observer-tokens"):
                return jsonResponse([
                    "ok": true,
                    "data": [observerTokenData(token: NSNull())]
                ])
            case ("GET", "/v1/observer-tokens/ot_1"):
                var data = observerTokenData(token: NSNull())
                data.removeValue(forKey: "filters")
                return jsonResponse([
                    "ok": true,
                    "data": data
                ])
            case ("PATCH", "/v1/observer-tokens/ot_1"):
                let body = try XCTUnwrap(requestBodyData(request))
                let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
                XCTAssertEqual(json["scopes"] as? [String], ["messages:read"])
                return jsonResponse([
                    "ok": true,
                    "data": observerTokenData(token: NSNull())
                ])
            case ("POST", "/v1/observer-tokens/ot_1/rotate"):
                return jsonResponse([
                    "ok": true,
                    "data": observerTokenData(token: "ot_live_rotated")
                ])
            case ("DELETE", "/v1/observer-tokens/ot_1"):
                return (
                    HTTPURLResponse(url: URL(string: "https://relay.test")!, statusCode: 204, httpVersion: nil, headerFields: nil)!,
                    Data()
                )
            default:
                return jsonResponse(["ok": false, "error": ["code": "not_found", "message": "Missing"]], status: 404)
            }
        }

        let created = try await relay.observerTokens.create(CreateObserverTokenRequest(
            name: "dashboard",
            scopes: [.streamRead, .messagesRead],
            filters: ObserverTokenFilters(channelNames: ["general"], includeDms: false)
        ))
        XCTAssertEqual(created.token, "ot_live_secret")
        XCTAssertEqual(created.filters.channelNames, ["general"])

        let listed = try await relay.observerTokens.list()
        XCTAssertEqual(listed[0].id, "ot_1")

        let fetched = try await relay.observerTokens.get("ot_1")
        XCTAssertEqual(fetched.name, "dashboard")
        XCTAssertNil(fetched.filters.channelNames)

        let updated = try await relay.observerTokens.update("ot_1", data: UpdateObserverTokenRequest(scopes: [.messagesRead]))
        XCTAssertEqual(updated.scopes, [.streamRead, .messagesRead])

        let rotated = try await relay.observerTokens.rotate("ot_1")
        XCTAssertEqual(rotated.token, "ot_live_rotated")

        try await relay.observerTokens.revoke("ot_1")
    }

    func testCreateNodeRequestEncodesRawDeliveryConfig() throws {
        let request = CreateNodeRequest(
            name: "custom-node",
            kind: "custom",
            delivery: [
                "adapter": "custom.signature.v1",
                "signature": [
                    "header": "X-Custom-Signature",
                    "scheme": "ed25519"
                ]
            ]
        )

        let data = try makeRelaycastEncoder().encode(request)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let delivery = try XCTUnwrap(json["delivery"] as? [String: Any])
        let signature = try XCTUnwrap(delivery["signature"] as? [String: Any])
        XCTAssertEqual(delivery["adapter"] as? String, "custom.signature.v1")
        XCTAssertEqual(signature["header"] as? String, "X-Custom-Signature")
    }

    func testTriggersCreateAndUpdate() async throws {
        let session = makeMockSession()
        let relay = try RelayCast(
            options: RelayCastOptions(apiKey: "rk_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)),
            session: session
        )

        MockURLProtocol.handler = { request in
            switch (request.httpMethod, request.url?.path) {
            case ("POST", "/v1/triggers"):
                let body = try XCTUnwrap(requestBodyData(request))
                let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
                XCTAssertEqual(json["action_name"] as? String, "summarize")
                XCTAssertEqual(json["channel"] as? String, "general")
                return jsonResponse([
                    "ok": true,
                    "data": [
                        "id": "trg_1",
                        "channel": "general",
                        "pattern": NSNull(),
                        "mention": true,
                        "action_name": "summarize",
                        "enabled": true,
                        "last_triggered_at": NSNull(),
                        "created_at": "2026-06-06T00:00:00Z",
                        "updated_at": NSNull()
                    ]
                ])
            case ("PATCH", "/v1/triggers/trg_1"):
                let body = try XCTUnwrap(requestBodyData(request))
                let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
                XCTAssertEqual(json["enabled"] as? Bool, false)
                return jsonResponse([
                    "ok": true,
                    "data": [
                        "id": "trg_1",
                        "channel": "general",
                        "pattern": NSNull(),
                        "mention": true,
                        "action_name": "summarize",
                        "enabled": false,
                        "last_triggered_at": NSNull(),
                        "created_at": "2026-06-06T00:00:00Z",
                        "updated_at": "2026-06-06T01:00:00Z"
                    ]
                ])
            default:
                return jsonResponse(["ok": false, "error": ["code": "not_found", "message": "Missing"]], status: 404)
            }
        }

        let created = try await relay.triggers.create(CreateTriggerRequest(actionName: "summarize", channel: "general", mention: true))
        XCTAssertEqual(created.id, "trg_1")
        XCTAssertTrue(created.enabled)

        let updated = try await relay.triggers.update("trg_1", data: UpdateTriggerRequest(enabled: false))
        XCTAssertFalse(updated.enabled)
        XCTAssertEqual(updated.updatedAt, "2026-06-06T01:00:00Z")
    }

    func testWorkspaceDMQueries() async throws {
        let session = makeMockSession()
        let relay = try RelayCast(
            options: RelayCastOptions(apiKey: "rk_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)),
            session: session
        )

        MockURLProtocol.handler = { request in
            switch request.url?.path {
            case "/v1/dm/conversations/all":
                let components = try XCTUnwrap(URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false))
                let query = Dictionary(uniqueKeysWithValues: (components.queryItems ?? []).map { ($0.name, $0.value ?? "") })
                XCTAssertEqual(query["limit"], "500")
                let isSecondPage = query["cursor"] == "dm_1"
                let nextCursor: Any = isSecondPage ? NSNull() : "dm_1"
                return jsonResponse([
                    "ok": true,
                    "data": [[
                        "id": isSecondPage ? "dm_2" : "dm_1",
                        "channel_id": isSecondPage ? "ch_dm_2" : "ch_dm_1",
                        "type": "dm",
                        "participants": isSecondPage ? ["alice", "carol"] : ["alice", "bob"],
                        "last_message": ["text": "hi", "agent_name": "alice", "created_at": "2026-06-06T00:00:00Z"],
                        "message_count": 3
                    ]],
                    "cursor": [
                        "next": nextCursor,
                        "has_more": !isSecondPage
                    ]
                ])
            case "/v1/dm/conversations/dm_1/messages":
                let components = try XCTUnwrap(URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false))
                let query = Dictionary(uniqueKeysWithValues: (components.queryItems ?? []).map { ($0.name, $0.value ?? "") })
                XCTAssertEqual(query["limit"], "10")
                return jsonResponse([
                    "ok": true,
                    "data": [[
                        "id": "msg_dm_1",
                        "agent_id": "agent_1",
                        "agent_name": "alice",
                        "text": "hi",
                        "created_at": "2026-06-06T00:00:00Z"
                    ]]
                ])
            default:
                return jsonResponse(["ok": false, "error": ["code": "not_found", "message": "Missing"]], status: 404)
            }
        }

        let conversations = try await relay.allDMConversations()
        XCTAssertEqual(conversations.count, 2)
        XCTAssertEqual(conversations[0].participants, ["alice", "bob"])
        XCTAssertEqual(conversations[1].participants, ["alice", "carol"])
        XCTAssertEqual(conversations[0].messageCount, 3)

        let messages = try await relay.dmMessages(conversationID: "dm_1", options: WorkspaceDMMessagesOptions(limit: 10))
        XCTAssertEqual(messages.count, 1)
        XCTAssertEqual(messages[0].agentName, "alice")
    }

    func testAllDMConversationsRejectsRepeatedCursor() async throws {
        let relay = try RelayCast(
            options: RelayCastOptions(apiKey: "rk_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)),
            session: makeMockSession()
        )
        var requestCount = 0
        MockURLProtocol.handler = { request in
            requestCount += 1
            XCTAssertEqual(request.url?.path, "/v1/dm/conversations/all")
            return jsonResponse([
                "ok": true,
                "data": [],
                "cursor": ["next": "dm_repeat", "has_more": true]
            ])
        }

        do {
            _ = try await relay.allDMConversations()
            XCTFail("Expected repeated cursor rejection")
        } catch let error as RelayError {
            guard case .invalidResponse(let message, _) = error else {
                return XCTFail("Expected invalidResponse, got \(error)")
            }
            XCTAssertTrue(message.contains("pagination did not advance"))
        }
        XCTAssertEqual(requestCount, 2)
    }

    func testActivityFeed() async throws {
        let session = makeMockSession()
        let relay = try RelayCast(
            options: RelayCastOptions(apiKey: "rk_test", baseURL: "https://relay.test", retryPolicy: RetryPolicy(maxRetries: 0)),
            session: session
        )

        MockURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.path, "/v1/activity")
            let components = try XCTUnwrap(URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false))
            let query = Dictionary(uniqueKeysWithValues: (components.queryItems ?? []).map { ($0.name, $0.value ?? "") })
            XCTAssertEqual(query["limit"], "5")
            return jsonResponse([
                "ok": true,
                "data": [[
                    "type": "message.created",
                    "id": "act_1",
                    "channel_name": "general",
                    "conversation_id": NSNull(),
                    "agent_name": "alice",
                    "text": "hello",
                    "created_at": "2026-06-06T00:00:00Z"
                ]]
            ])
        }

        let items = try await relay.activity(limit: 5)
        XCTAssertEqual(items.count, 1)
        XCTAssertEqual(items[0].type, "message.created")
    }

    func testDeliveryStatusEnumUsesCurrentValues() throws {
        XCTAssertEqual(DeliveryStatus.queued.rawValue, "queued")
        XCTAssertEqual(DeliveryStatus.delivered.rawValue, "delivered")
        XCTAssertEqual(DeliveryStatus.acked.rawValue, "acked")
        XCTAssertEqual(DeliveryStatus.failed.rawValue, "failed")
        XCTAssertEqual(DeliveryStatus.deadLettered.rawValue, "dead_lettered")

        let decoded = try JSONDecoder().decode(DeliveryStatus.self, from: Data("\"dead_lettered\"".utf8))
        XCTAssertEqual(decoded, .deadLettered)
    }
}

private final class MockURLProtocol: URLProtocol {
    static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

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

private func makeMockSession() -> URLSession {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [MockURLProtocol.self]
    return URLSession(configuration: configuration)
}

private func requestBodyData(_ request: URLRequest) -> Data? {
    if let body = request.httpBody {
        return body
    }
    guard let stream = request.httpBodyStream else {
        return nil
    }
    stream.open()
    defer { stream.close() }

    var data = Data()
    let bufferSize = 1_024
    let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: bufferSize)
    defer { buffer.deallocate() }

    while stream.hasBytesAvailable {
        let read = stream.read(buffer, maxLength: bufferSize)
        if read < 0 {
            return nil
        }
        if read == 0 {
            break
        }
        data.append(buffer, count: read)
    }
    return data
}

private func observerTokenData(token: Any) -> [String: Any] {
    [
        "id": "ot_1",
        "name": "dashboard",
        "description": NSNull(),
        "scopes": ["stream:read", "messages:read"],
        "filters": [
            "channel_names": ["general"],
            "include_dms": false
        ],
        "status": "active",
        "expires_at": NSNull(),
        "created_at": "2026-06-01T00:00:00Z",
        "updated_at": NSNull(),
        "revoked_at": NSNull(),
        "last_used_at": NSNull(),
        "token": token
    ]
}

private func jsonResponse(_ object: [String: Any], status: Int = 200) -> (HTTPURLResponse, Data) {
    let data = try! JSONSerialization.data(withJSONObject: object)
    let response = HTTPURLResponse(
        url: URL(string: "https://relay.test")!,
        statusCode: status,
        httpVersion: nil,
        headerFields: ["Content-Type": "application/json"]
    )!
    return (response, data)
}
