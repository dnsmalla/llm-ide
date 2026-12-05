import Foundation

/// Turns a chat reply (Markdown) into text that reads well aloud. Code is not read out: a code block
/// becomes a short note, and tables and rules are dropped.
enum SpokenText {
    /// Longest text read aloud; the rest stays on screen.
    static let limit = 1500

    static func plain(_ markdown: String) -> String {
        // Fenced blocks first, across lines. A fence closes only with a fence of the same character and at least
        // its length; an unclosed fence runs to the end of the reply.
        let unfenced = markdown.replacingOccurrences(
            of: #"(?s)(`{3,}|~{3,}).*?(?:\1|\z)"#, with: " code omitted. ", options: .regularExpression)
        let lines = unfenced
            .components(separatedBy: "\n")
            .compactMap(spokenLine)
            .filter { !$0.isEmpty }
            // A line without end punctuation gets a full stop, so headings and list items pause.
            .map { ".!?:;".contains($0.last ?? ".") ? $0 : $0 + "." }
        let text = lines
            .joined(separator: " ")
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return capped(text)
    }

    /// Cuts at the last sentence end past the midpoint, else at the last word, and says the rest is on screen.
    private static func capped(_ text: String) -> String {
        guard text.count > limit else { return text }
        let head = text.prefix(limit)
        let midpoint = head.index(head.startIndex, offsetBy: limit / 2)
        var body: String
        if let end = head.lastIndex(where: { ".!?".contains($0) }), end >= midpoint {
            body = String(head[...end])
        } else {
            body = String(head[..<(head.lastIndex(of: " ") ?? head.endIndex)])
            if !".!?".contains(body.last ?? "x") { body += "." }
        }
        return body + " The rest is on screen."
    }

    /// One line of prose, "" for a blank line, or nil for a table row or a horizontal rule.
    private static func spokenLine(_ raw: String) -> String? {
        let line = raw.trimmingCharacters(in: .whitespaces)
        // A table row starts with a pipe; its separator holds only pipes, dashes, colons and spaces. Prose with a pipe stays.
        if line.hasPrefix("|") { return nil }
        if line.range(of: #"^(?=.*[|-])[|:\- \t]+$"#, options: .regularExpression) != nil { return nil }
        if line.range(of: #"^([-*_])(\s*\1){2,}$"#, options: .regularExpression) != nil { return nil }
        return line
            .replacingOccurrences(of: #"^#{1,6}\s+"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"^>\s?"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"^([-*+]|\d+[.)])\s+"#, with: "", options: .regularExpression)
            // Images and links keep their text, not their target.
            .replacingOccurrences(of: #"!?\[([^\]]*)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
            // A bare URL is not readable aloud; trailing punctuation after it stays.
            .replacingOccurrences(of: #"https?://\S*[^\s.,;:!?)\]'"]"#, with: "link", options: .regularExpression)
            .replacingOccurrences(of: #"`([^`]*)`"#, with: "$1", options: .regularExpression)
            .replacingOccurrences(of: "~~", with: "")
            // Emphasis marks only at word edges, so snake_case survives.
            .replacingOccurrences(of: #"(?<!\w)[*_]+|[*_]+(?!\w)"#, with: "", options: .regularExpression)
    }
}
