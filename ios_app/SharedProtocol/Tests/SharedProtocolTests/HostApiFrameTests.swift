import Testing
import Foundation
import SharedProtocol

@Suite("HostApiFrame")
struct HostApiFrameTests {
    @Test("clamp cuts on character boundaries and keeps UTF-16 length within the cap")
    func clamp() {
        #expect(HostApiFrame.clamp("😀😀😀", maxUTF16: 5) == "😀😀")
        #expect(HostApiFrame.clamp("abc", maxUTF16: 10) == "abc")
    }
}
