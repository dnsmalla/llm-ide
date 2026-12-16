import Foundation

/// How long the microphone waits in silence before a turn closes, from the transcript so far. Speech that ends a
/// sentence closes soon; speech that trails off mid-thought (a conjunction, a filler, a comma) waits longer.
enum TalkEndpointing {
    static let sentenceSeconds: TimeInterval = 1.3
    static let defaultSeconds: TimeInterval = 1.5
    static let midThoughtSeconds: TimeInterval = 2.4
    static let minSeconds: TimeInterval = 0.5
    static let maxSeconds: TimeInterval = 3.0

    private static let sentenceEnds: Set<Character> = [".", "!", "?", ";", "。", "！", "？", "؟", "।", "\u{037E}"]
    /// Trailing ellipses: the speaker has trailed off, so the turn is still open.
    private static let ellipses = ["...", "…"]
    private static let commas: Set<Character> = [",", "、", "，"]
    /// Closing quotes and brackets, which are ignored when looking for the sentence end before them.
    private static let closers: Set<Character> = ["\"", "'", "”", "’", "」", "』", ")", "）", "]"]
    /// Conjunctions and fillers only: words that can end a complete utterance ("count to 10", "I like that") are not here.
    private static let openEnglish: Set<String> = ["and", "but", "or", "so", "because", "if", "um", "uh", "er"]
    /// Japanese fillers that cannot end a sentence (Japanese is written without spaces, so they match as suffixes).
    private static let openJapanese = ["えっと", "えーと", "ええと", "えー", "あのー", "あの"]

    /// The silence window for `transcript`, clamped to `minSeconds...maxSeconds`.
    static func silenceWindow(for transcript: String) -> TimeInterval {
        var core = Substring(transcript.trimmingCharacters(in: .whitespacesAndNewlines))
        while let last = core.last, closers.contains(last) { core = core.dropLast() }
        let seconds: TimeInterval
        if let last = core.last {
            if ellipses.contains(where: { core.hasSuffix($0) }) {
                seconds = midThoughtSeconds
            } else if sentenceEnds.contains(last) {
                seconds = sentenceSeconds
            } else if commas.contains(last) || endsMidThought(core) {
                seconds = midThoughtSeconds
            } else {
                seconds = defaultSeconds
            }
        } else {
            seconds = defaultSeconds
        }
        return min(max(seconds, minSeconds), maxSeconds)
    }

    private static func endsMidThought(_ text: Substring) -> Bool {
        if openJapanese.contains(where: { text.hasSuffix($0) }) { return true }
        // まあ is a filler only on its own: a repeated まあまあ is a complete answer.
        if text.hasSuffix("まあ"), !text.dropLast(2).hasSuffix("まあ") { return true }
        let lastWord = text.lowercased().split(whereSeparator: { !($0.isLetter || $0.isNumber) }).last.map(String.init)
        return lastWord.map(openEnglish.contains) ?? false
    }
}
