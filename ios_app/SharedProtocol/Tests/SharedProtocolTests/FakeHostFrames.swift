import Foundation
import SharedProtocol

/// Frames a scripted host sends. The package has no host-side codec, so the fakes build the JSON here.
enum FakeHostFrame {
    static func response<R: Encodable>(replyTo: String, command: HostApiCommand, result: R, rev: Int) throws -> Data {
        try data(["apiVersion": 1, "id": newId(), "replyTo": replyTo, "type": "response",
                  "command": command.rawValue, "result": try jsonObject(result), "ts": millis(), "rev": rev])
    }

    static func event<P: Encodable>(_ command: String, payload: P, rev: Int, replyTo: String? = nil) throws -> Data {
        var frame: [String: Any] = ["apiVersion": 1, "id": newId(), "type": "event", "command": command,
                                    "payload": try jsonObject(payload), "ts": millis(), "rev": rev]
        if let replyTo { frame["replyTo"] = replyTo }
        return try data(frame)
    }

    static func error(replyTo: String?, code: String, message: String, retryable: Bool,
                      retryAfterMs: Int? = nil, rev: Int) -> Data {
        var error: [String: Any] = ["code": code, "message": message, "retryable": retryable]
        if let retryAfterMs { error["details"] = ["retryAfterMs": retryAfterMs] }
        var frame: [String: Any] = ["apiVersion": 1, "id": newId(), "type": "error", "error": error,
                                    "ts": millis(), "rev": rev]
        if let replyTo { frame["replyTo"] = replyTo }
        return (try? data(frame)) ?? Data()
    }

    private static func data(_ frame: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: frame, options: [.sortedKeys])
    }

    private static func jsonObject<T: Encodable>(_ value: T) throws -> Any {
        try JSONSerialization.jsonObject(with: JSONEncoder().encode(value))
    }

    private static func newId() -> String { "h-\(UUID().uuidString)" }
    private static func millis() -> Int { Int(Date().timeIntervalSince1970 * 1000) }
}
