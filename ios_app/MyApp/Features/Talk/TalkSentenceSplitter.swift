import Foundation

/// Cuts a streamed reply into sentences as the text arrives, so Talk can speak the first sentence while the
/// rest is still being written. A sentence ends at ".", "!" or "?" followed by whitespace, or at a line break.
/// "。", "！" and "？" end a sentence with no whitespace after them (Japanese and Chinese are written without spaces).
/// A fenced code block (three backticks) is held back until it closes and comes out as one piece.
struct TalkSentenceSplitter {
    private var buffer = ""

    /// Adds streamed text and returns the sentences that are now complete (trimmed, never empty).
    mutating func push(_ text: String) -> [String] {
        buffer += text
        var sentences: [String] = []
        while let cut = nextCut() {
            let piece = String(buffer[buffer.startIndex..<cut.end])
            buffer = String(buffer[cut.next...])
            let trimmed = piece.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { sentences.append(trimmed) }
        }
        return sentences
    }

    /// The reply is complete: whatever is left is the last sentence.
    mutating func flush() -> [String] {
        let rest = buffer.trimmingCharacters(in: .whitespacesAndNewlines)
        buffer = ""
        return rest.isEmpty ? [] : [rest]
    }

    /// `end` closes the piece to emit; `next` is where the remaining buffer starts.
    private func nextCut() -> (end: String.Index, next: String.Index)? {
        guard let open = buffer.range(of: "```") else { return cut(in: buffer.startIndex..<buffer.endIndex) }
        if let found = cut(in: buffer.startIndex..<open.lowerBound) { return found }
        // Text before the fence is exhausted: the fence is one piece, and it waits until it closes.
        guard let close = buffer.range(of: "```", range: open.upperBound..<buffer.endIndex) else { return nil }
        return (close.upperBound, close.upperBound)
    }

    private func cut(in range: Range<String.Index>) -> (end: String.Index, next: String.Index)? {
        var index = range.lowerBound
        while index < range.upperBound {
            let character = buffer[index]
            let after = buffer.index(after: index)
            if character.isNewline { return (index, after) }
            if "。！？".contains(character) {
                // A closing quote or bracket belongs to the sentence it ends, never to the next one.
                var end = after
                while end < range.upperBound, "」』）】”’".contains(buffer[end]) { end = buffer.index(after: end) }
                return (end, end)
            }
            if ".!?".contains(character), after < range.upperBound, buffer[after].isWhitespace,
               !(character == "." && isListNumber(before: index, from: range.lowerBound)) {
                return (after, after)
            }
            index = after
        }
        return nil
    }

    /// "1." at the start of a list item is not a sentence end; "in 1995." is. Every newline cuts, so the buffer
    /// starts a line: a list number is only digits since the start.
    private func isListNumber(before dot: String.Index, from start: String.Index) -> Bool {
        let head = buffer[start..<dot].drop { $0.isWhitespace }
        return !head.isEmpty && head.allSatisfy { $0.isNumber }
    }
}
