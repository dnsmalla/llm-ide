import XCTest
@testable import MyApp

final class SpokenTextTests: XCTestCase {
    func testFencedCodeIsReplacedByANote() {
        XCTAssertEqual(SpokenText.plain("Run this:\n```swift\nlet x = 1\n```\nThen stop."),
                       "Run this: code omitted. Then stop.")
    }

    func testUnclosedFenceRunsToTheEnd() {
        XCTAssertEqual(SpokenText.plain("Start\n```\nprint(1)"), "Start. code omitted.")
    }

    func testLinksKeepTheirTextAndImagesTheirAltText() {
        XCTAssertEqual(SpokenText.plain("See [the docs](https://example.com) now."), "See the docs now.")
        XCTAssertEqual(SpokenText.plain("![chart](x.png) done"), "chart done.")
    }

    func testHeadingsListMarkersAndQuotesAreRemoved() {
        XCTAssertEqual(SpokenText.plain("## Plan\n- first step\n2. second step"), "Plan. first step. second step.")
        XCTAssertEqual(SpokenText.plain("> quoted line"), "quoted line.")
    }

    func testEmphasisMarksGoButSnakeCaseStays() {
        XCTAssertEqual(SpokenText.plain("This is **bold**, _soft_ and snake_case_name."),
                       "This is bold, soft and snake_case_name.")
        XCTAssertEqual(SpokenText.plain("~~old~~ new"), "old new.")
    }

    func testInlineCodeKeepsItsWordsWithoutTicks() {
        XCTAssertEqual(SpokenText.plain("Run `make test` first."), "Run make test first.")
    }

    func testTablesAreDropped() {
        XCTAssertEqual(SpokenText.plain("Results:\n| Name | Value |\n|---|---|\n| A | 1 |\nDone."),
                       "Results: Done.")
    }

    func testProseWithAPipeIsKept() {
        XCTAssertEqual(SpokenText.plain("Use ls | grep foo to filter."), "Use ls | grep foo to filter.")
    }

    func testTableSeparatorWithoutLeadingPipeIsDropped() {
        XCTAssertEqual(SpokenText.plain("Name | Value\n--- | ---\nA | 1"), "Name | Value. A | 1.")
    }

    func testHorizontalRulesAreDropped() {
        XCTAssertEqual(SpokenText.plain("Above\n---\nBelow"), "Above. Below.")
    }

    func testWhitespaceCollapses() {
        XCTAssertEqual(SpokenText.plain("one\n\n\n   two\t\tthree  "), "one. two three.")
    }

    func testLinesWithoutPunctuationGetAPause() {
        XCTAssertEqual(SpokenText.plain("Heading\nThe body text!"), "Heading. The body text!")
        XCTAssertEqual(SpokenText.plain("Question?\nAnswer"), "Question? Answer.")
    }

    func testBareURLsBecomeLink() {
        XCTAssertEqual(SpokenText.plain("See https://example.com/docs now."), "See link now.")
        XCTAssertEqual(SpokenText.plain("Go to http://x.io."), "Go to link.")
    }

    func testLongerFenceIsClosedOnlyByAFenceOfTheSameLength() {
        XCTAssertEqual(SpokenText.plain("Start\n````\n```\nstill code\n````\nEnd."), "Start. code omitted. End.")
        XCTAssertEqual(SpokenText.plain("````md\n```\nx\n```\n````"), "code omitted.")
    }

    func testLongReplyIsCappedAtASentence() {
        let sentence = String(repeating: "Word word word. ", count: 150)   // 2400 characters
        let spoken = SpokenText.plain(sentence)
        XCTAssertLessThanOrEqual(spoken.count, SpokenText.limit + " The rest is on screen.".count)
        XCTAssertTrue(spoken.hasSuffix("Word word word. The rest is on screen."))
    }

    func testLongReplyWithoutSentenceEndsCutsAtAWord() {
        let words = String(repeating: "abcdefghij ", count: 300)   // 3300 characters, no punctuation
        let spoken = SpokenText.plain(words)
        XCTAssertTrue(spoken.hasSuffix("abcdefghij. The rest is on screen."))
        XCTAssertLessThanOrEqual(spoken.count, SpokenText.limit + " The rest is on screen.".count)
    }

    func testShortReplyIsNotCapped() {
        XCTAssertFalse(SpokenText.plain("Short reply.").contains("The rest is on screen"))
    }

    func testOnlyCodeLeavesOnlyTheNote() {
        XCTAssertEqual(SpokenText.plain("```\nx\n```"), "code omitted.")
        XCTAssertEqual(SpokenText.plain(""), "")
    }
}
