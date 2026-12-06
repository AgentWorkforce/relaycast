import XCTest
@testable import Relaycast

final class NodeDeliveryAckTests: XCTestCase {
    func testLateOldSocketRepliesAndDeliveriesCannotAdoptTheNewConnection() {
        let oldSocket = NSObject()
        let newSocket = NSObject()
        let old = ObjectIdentifier(oldSocket)
        let current = ObjectIdentifier(newSocket)
        var state = NodeDeliveryAckState()
        state.reset(socket: old)
        state.registerReply(enabled: true, from: old)
        XCTAssertEqual(state.ackByDeliveryId(for: old), true)

        state.reset(socket: current)
        XCTAssertEqual(state.ackByDeliveryId(for: current), false)
        state.registerReply(enabled: true, from: old)
        XCTAssertEqual(state.ackByDeliveryId(for: current), false)
        XCTAssertNil(state.ackByDeliveryId(for: old))

        state.registerReply(enabled: true, from: current)
        state.registerReply(enabled: false, from: old)
        XCTAssertEqual(state.ackByDeliveryId(for: current), true)
        XCTAssertNil(state.ackByDeliveryId(for: old))
        state.reset(socket: nil)
        XCTAssertNil(state.ackByDeliveryId(for: current))
    }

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
