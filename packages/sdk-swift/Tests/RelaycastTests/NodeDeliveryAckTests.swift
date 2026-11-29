import XCTest
@testable import Relaycast

final class NodeDeliveryAckTests: XCTestCase {
    func testAckNamesTheRowWhenTheEngineListsTheCapability() {
        let named = nodeDeliveryAckFrame(agent: "bob", seq: 2, deliveryId: "del_2", ackByDeliveryId: true)
        XCTAssertEqual(named["delivery_id"], .string("del_2"))
        XCTAssertNil(named["up_to_seq"])

        let cumulative = nodeDeliveryAckFrame(agent: "bob", seq: 2, deliveryId: "del_2", ackByDeliveryId: false)
        XCTAssertEqual(cumulative["up_to_seq"], .int(2))
        XCTAssertNil(cumulative["delivery_id"])
    }

    func testRegisterReplyEnablesNamedAcksOnlyForThisRegistration() throws {
        let reply = try JSONSerialization.data(withJSONObject: [
            "v": 1,
            "type": "reply",
            "id": "register-node_1",
            "ok": true,
            "data": ["capabilities": ["delivery.accepted", "delivery.ack.delivery_id"]]
        ])
        XCTAssertEqual(deliveryAckById(fromRegisterReply: reply, registerId: "register-node_1"), true)
        XCTAssertNil(deliveryAckById(fromRegisterReply: reply, registerId: "register-other"))

        let legacy = try JSONSerialization.data(withJSONObject: [
            "type": "reply",
            "id": "register-node_1",
            "ok": true,
            "data": [:]
        ])
        XCTAssertEqual(deliveryAckById(fromRegisterReply: legacy, registerId: "register-node_1"), false)
    }
}
