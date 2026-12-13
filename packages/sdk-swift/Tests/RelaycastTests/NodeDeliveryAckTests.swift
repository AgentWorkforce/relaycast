import XCTest
@testable import Relaycast

final class NodeDeliveryAckTests: XCTestCase {
    func testOnlyTheMatchingRegistrationCanOpenANode() throws {
        let id = "register-bob"
        let reply = Data(#"{"type":"reply","id":"register-bob","ok":true,"data":{"capabilities":["delivery.ack.delivery_id"]}}"#.utf8)
        XCTAssertTrue(try acceptsNodeRegistration(reply, id: id))
        XCTAssertFalse(try acceptsNodeRegistration(reply, id: "unrelated"))
        for body in [#"{"type":"reply","id":"register-bob","ok":true,"data":{}}"#,
                     #"{"type":"error","id":"register-bob"}"#,
                     #"{"type":"reply","id":"register-bob","ok":false}"#] {
            XCTAssertThrowsError(try acceptsNodeRegistration(Data(body.utf8), id: id))
        }
    }

    func testReceiptRequiresAMatchingListenerAndCallsEveryMatch() {
        let client = WsClient(options: WsClientOptions(token: "local"))
        let event = WsEvent(type: "dm.received")
        XCTAssertFalse(client.emit(event))
        let stop = client.register(event: event.type, matching: { _ in false }) { _ in XCTFail("filtered") }
        XCTAssertFalse(client.emit(event))
        let both = expectation(description: "both listeners")
        both.expectedFulfillmentCount = 2
        let off = client.on.dmReceived { _ in both.fulfill() }
        let offAll = client.on.any { _ in both.fulfill() }
        XCTAssertTrue(client.emit(event))
        wait(for: [both], timeout: 1)
        off()
        offAll()
        XCTAssertFalse(client.emit(event))
        stop()
    }

    func testOnlyNamedDurableDeliveriesHaveReceipts() throws {
        func frame(seq: Int, id: String) throws -> NodeDeliverFrame {
            let data = Data(#"{"type":"deliver","agent":"bob","delivery_id":"\#(id)","seq":\#(seq),"payload":{"type":"dm.received","data":{}}}"#.utf8)
            return try makeRelaycastDecoder().decode(NodeDeliverFrame.self, from: data)
        }
        XCTAssertEqual(try frame(seq: 2, id: "del_2").acknowledgement,
                       ["v": 1, "type": "delivery.ack", "agent": "bob", "delivery_id": "del_2"])
        XCTAssertNil(try frame(seq: 2, id: "").acknowledgement)
        XCTAssertNil(try frame(seq: 0, id: "temporary").acknowledgement)
    }
}
