import Foundation

/// The words of one listening turn, collected across recognizer results. The recognizer rewrites its latest partial
/// while the user is still speaking, so `current` is replaced by each revision. After a pause (`afterPause`), a result
/// that is not a revision of `current` is a fresh segment: the earlier text is committed to `committed`, so it is kept.
/// A blank result never erases anything.
struct TalkTurnText: Equatable {
    /// Text of the earlier recognizer segments that were reset.
    private(set) var committed = ""
    /// The latest partial of the current segment.
    private(set) var current = ""

    /// What the user has said this turn, in order.
    var full: String { TalkTurnText.join(committed, current) }

    mutating func reset() {
        committed = ""
        current = ""
    }

    /// Starts the turn with text that is already known (the words after a barge-in's echo).
    mutating func seed(_ text: String) {
        committed = ""
        current = TalkTurnText.clean(text)
    }

    /// A recognizer partial. Blank partials are ignored. `afterPause` says the recognizer had been silent for a while
    /// before this result: only then can a result be a fresh segment that resets the earlier text.
    mutating func update(_ partial: String, afterPause: Bool) {
        let next = TalkTurnText.clean(partial)
        guard !next.isEmpty else { return }
        // The recognizer re-sent everything it had reported (committed, then the current segment): the new text is the
        // whole turn, so nothing is kept twice. A short committed filler alone ("OK") is not that.
        let committedKeys = TalkTurnText.keys(committed)
        let coveredKeys = committedKeys + TalkTurnText.keys(current)
        if !committedKeys.isEmpty, TalkTurnText.keys(next).starts(with: coveredKeys) {
            committed = ""
            current = next
            return
        }
        if afterPause, !current.isEmpty, !TalkTurnText.continues(next, current) {
            committed = TalkTurnText.join(committed, current)
        }
        current = next
    }

    /// The recognizer's final text when the turn closes. A blank result keeps what was collected; otherwise the
    /// final text is merged like any other result, so a repeat of the whole text is not added twice.
    mutating func finish(_ finishText: String) -> String {
        guard !TalkTurnText.clean(finishText).isEmpty else { return full }
        update(finishText, afterPause: false)
        return full
    }

    // MARK: Helpers

    /// Trimmed, with runs of whitespace collapsed to one space.
    static func clean(_ text: String) -> String {
        text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    /// Joins two pieces with a space, except before or after Japanese (no spaces, and its punctuation is never followed
    /// by a space in front of a Japanese character).
    static func join(_ first: String, _ second: String) -> String {
        if first.isEmpty { return second }
        if second.isEmpty { return first }
        if let last = first.last, let next = second.first, isCJKOrPunctuation(last), isCJK(next) {
            return first + second
        }
        return first + " " + second
    }

    /// Normalised words for matching: case and punctuation do not count, Japanese is per character.
    static func keys(_ text: String) -> [String] {
        TalkController.tokens(text).map(\.key)
    }

    /// After a pause: a revision of the current segment. It starts with the current text, or it is longer than the
    /// current text and shares most of its words. Same-length or shorter results are fresh segments, so a new sentence
    /// that starts like the old one ("I went to the park") is kept, not written over the old one.
    static func continues(_ text: String, _ current: String) -> Bool {
        if text.lowercased().hasPrefix(current.lowercased()) { return true }
        let newKeys = keys(text)
        let oldKeys = keys(current)
        guard !oldKeys.isEmpty, newKeys.count > oldKeys.count else { return false }
        let newSet = Set(newKeys)
        return oldKeys.filter(newSet.contains).count * 2 >= oldKeys.count
    }

    private static func isCJK(_ character: Character) -> Bool {
        character.unicodeScalars.first.map(isCJKScalar) ?? false
    }

    /// Japanese characters, and the Japanese punctuation block (。、「」 and the like).
    private static func isCJKOrPunctuation(_ character: Character) -> Bool {
        guard let scalar = character.unicodeScalars.first else { return false }
        return isCJKScalar(scalar) || (0x3000...0x303F).contains(scalar.value)
    }

    private static func isCJKScalar(_ scalar: Unicode.Scalar) -> Bool {
        (0x3040...0x30FF).contains(scalar.value) || (0x4E00...0x9FFF).contains(scalar.value)
    }
}
