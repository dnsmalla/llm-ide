// Caption validation invariants — mirrors docs/explanation/invariants.md checklist.
//
// Run: npm test -- tests/caption-validation.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GROUP_ICON_RE,
  isActiveMeetingPage,
  isHumanTranscriptSource,
  isValidCaption,
  sanitizeSpeaker,
} from '../src/content/caption-validation.ts';

test('sanitizeSpeaker strips combined-speaker suffixes and normalizes whitespace', () => {
  assert.equal(sanitizeSpeaker('Tanaka & 2 others'), 'Tanaka');
  assert.equal(sanitizeSpeaker('山田 他2名'), '山田');
  assert.equal(sanitizeSpeaker('  Bob  '), 'Bob');
});

test('GROUP_ICON_RE strips groups prefix before sanitizeSpeaker (Meet reader path)', () => {
  const raw = 'groups Alice';
  assert.equal(raw.replace(GROUP_ICON_RE, ''), 'Alice');
  assert.equal(sanitizeSpeaker(raw), 'groups Alice');
});

test('sanitizeSpeaker caps length at 50 chars', () => {
  const long = 'A'.repeat(80);
  assert.equal(sanitizeSpeaker(long).length, 50);
});

test('isValidCaption accepts short Japanese captions', () => {
  assert.equal(isValidCaption('田中', 'はい。'), true);
});

test('isValidCaption rejects UI toolbar text as speaker', () => {
  assert.equal(isValidCaption('closed_caption', 'hello'), false);
  assert.equal(isValidCaption('Alice', 'Turn off captions'), false);
});

test('isValidCaption rejects meeting IDs and clocks as speaker', () => {
  assert.equal(isValidCaption('abc-defg-hij', 'hello'), false);
  assert.equal(isValidCaption('10:30', 'hello'), false);
});

test('isValidCaption rejects icon-only text blocks', () => {
  assert.equal(isValidCaption('Alice', 'chevron_right chevron_right'), false);
});

test('isValidCaption rejects empty and overlong text', () => {
  assert.equal(isValidCaption('Alice', ''), false);
  assert.equal(isValidCaption('Alice', 'x'.repeat(2001)), false);
});

test('GROUP_ICON_RE strips groups prefix only at start', () => {
  assert.equal('groups Alice'.replace(GROUP_ICON_RE, ''), 'Alice');
});

test('isActiveMeetingPage guards Meet landing pages', () => {
  assert.equal(isActiveMeetingPage('meet', '/abc-defg-hij'), true);
  assert.equal(isActiveMeetingPage('meet', '/lookup/foo'), true);
  assert.equal(isActiveMeetingPage('meet', '/landing'), false);
  assert.equal(isActiveMeetingPage('meet', '/'), false);
  assert.equal(isActiveMeetingPage('teams', '/landing'), true);
  assert.equal(isActiveMeetingPage(null, '/anything'), true);
});

test('isHumanTranscriptSource excludes agent commentary', () => {
  assert.equal(isHumanTranscriptSource('extension-cc'), true);
  assert.equal(isHumanTranscriptSource(undefined), true);
  assert.equal(isHumanTranscriptSource('agent-system'), false);
  assert.equal(isHumanTranscriptSource('agent-question'), false);
});

// Regression (2026-09 review): UI_PATTERNS was an unbounded `^(call|share|…)`
// prefix and ICON_PATTERN matched bare words like `chat` anywhere, so real
// speech and names were silently dropped from transcripts.
test('isValidCaption keeps speakers whose names start with a UI word', () => {
  for (const name of ['Callum Smith', 'Moreno', 'Hostetler', 'Sharon', 'Leavitt', 'Opal', 'Chatterjee', 'Micah']) {
    assert.equal(isValidCaption(name, 'Hello everyone.'), true, name);
  }
});

test('isValidCaption keeps real speech that starts with or contains a UI word', () => {
  for (const text of [
    'Share your screen, please.',
    'Call me later.',
    'Meeting moved to Friday.',
    'More or less, yes.',
    'Video looks good now.',
    'Open the PR when you are ready.',
    "Let's chat about it tomorrow.",
    'Can you raise that with the team?',
    'Moreover the build is green',
    'Meetings on Mondays are too long for everyone here',
    'I will turn off my camera for a bit.',
    'More info is in the doc.',
  ]) {
    assert.equal(isValidCaption('Alice', text), true, text);
  }
});

test('isValidCaption still rejects every UI label from the invariants table', () => {
  for (const text of [
    'Turn off microphone',
    'Turn on captions',
    'Open caption settings',
    'Live captions',
    'Font size',
    'Reframe',
    'Backgrounds and effects',
    'Portrait',
    'Blur',
    'Dial-in',
    'PIN: 123 456',
    "Your meeting's ready",
    'close Close',
    'More options',
    'Share screen',
    'Leave call',
    'Raise hand',
    'chat',
    'mic',
    'Settings',
    'Connect, collaborate, and celebrate from anywhere with Google Meet.',
    'Tap to open more_vert settings.',
  ]) {
    assert.equal(isValidCaption('Alice', text), false, text);
  }
  for (const speaker of ['Present now', 'Meeting details', 'Chat', 'People', 'frame_person', 'ume-xkgs-oqf']) {
    assert.equal(isValidCaption(speaker, 'Hello everyone.'), false, speaker);
  }
});

// Rule A: a name-shaped speaker is kept even when its first word is a UI word,
// unless the caption text is label-shaped chrome.
test('isValidCaption keeps shared room and desk speakers that start with a UI word', () => {
  for (const [speaker, text] of [
    ['Meeting Room 4', 'We should ship on Friday.'],
    ['Info Desk', 'Please check the schedule.'],
    ['Video Room 2', 'Welcome everyone.'],
    ['Call Center 1', 'Welcome everyone.'],
    ['Audio Lab B', 'Welcome everyone.'],
  ]) {
    assert.equal(isValidCaption(speaker, text), true, `${speaker}: ${text}`);
  }
  // A UI-word first name is still rejected: "Host Dennis" is a known limitation
  // (not a regression), because person names are not allowlisted.
  assert.equal(isValidCaption('Host Dennis', 'Welcome everyone.'), false);
  for (const [speaker, text] of [
    ['Chat', 'Welcome everyone.'],
    ['Meeting details', 'We should ship on Friday.'],
    ['Share Screen', 'Stop Video'],
  ]) {
    assert.equal(isValidCaption(speaker, text), false, `${speaker}: ${text}`);
  }
  // Title-Case toolbar labels are not names, even with a sentence as the text.
  for (const speaker of [
    'Meeting Notes',
    'Send Feedback',
    'Keyboard Shortcuts',
    'Add Others',
    'Share Tab',
    'Share Window',
    'Share Content',
    'Share Sound',
    'Unmute All',
    'Mute All',
    'Chat Window',
    'Blur Background',
    'More Actions',
    'More Tools',
    'Mic Muted',
    'Chat Message',
    'Meeting Ended',
    'Call Ended',
    'Share Screen',
    'Raise Hand',
    'More Options',
    'Turn On Captions',
    'Mute Mic',
    'Present Now',
    'Camera Settings',
    'Live Captions',
    'Language Japanese',
    'Meeting Details',
    'Chat Info',
    'Mood Reactions',
    'Hang Up',
    'Leave Call',
    'Open Chat',
    'Record Meeting',
    'People Panel',
    'Info Panel',
    'Joining Info',
    'Your Meeting',
    'Turn Off Captions',
    'Host Controls',
    'Video Off',
    'Camera Off',
    'Mic Off',
    'Settings Menu',
    'Pin: Alice',
  ]) {
    assert.equal(isValidCaption(speaker, 'Hello everyone.'), false, speaker);
  }
  assert.equal(isValidCaption('Meeting Room', 'Hello everyone.'), true);
  // Label-shaped text keeps the exemption off, so the UI word still rejects.
  assert.equal(isValidCaption('Meeting Room 4', 'Stop Video'), false);
  // An identifier alone is not a room: these read as device-list labels.
  for (const speaker of ['Camera 2', 'Video 2', 'Audio 2', 'Mute A']) {
    assert.equal(isValidCaption(speaker, 'Hello everyone.'), false, speaker);
  }
});

test('isValidCaption rejects Title-Case chrome speakers even with sentence text', () => {
  for (const speaker of ['Share Screen', 'Send Feedback', 'More Actions', 'Meeting Ended', 'Mic Off']) {
    assert.equal(isValidCaption(speaker, 'Hello everyone.'), false, speaker);
    assert.equal(isValidCaption(speaker, 'We should ship on Friday.'), false, speaker);
  }
});

// Rule B: icon words match as whole tokens by position, not as substrings.
test('isValidCaption matches icon words in label text as whole tokens', () => {
  for (const text of ['give me the info', "Let's chat tomorrow.", 'このchatは便利です']) {
    assert.equal(isValidCaption('Alice', text), true, text);
  }
  // starts with the UI word 'send': rejected while label-shaped, accepted once punctuated
  assert.equal(isValidCaption('Alice', 'send me the info'), false);
  assert.equal(isValidCaption('Alice', 'Send me the info.'), true);
  assert.equal(isValidCaption('田中', 'このchatは便利です'), true);
  assert.equal(isValidCaption('Info Desk', 'Please check the schedule.'), true);
  for (const text of [
    'chat',
    'chat Chat with everyone',
    'Show chat',
    'mic videocam',
    'chat チャット',
    'Participants Mic Camera Chat',
    'Reactions Mic Cam Info',
    'Captions Chat Info Settings Apps',
    'Captions Settings Apps Info',
    'Subtitles Mic Settings Info Apps',
    'Participants Mic Settings Info',
    'View Mic Chat Info',
    'Participants (Mic) Chat Info',
    'カメラ マイク mic chat info',
    'Mic-off',
    'Reactions/Mic',
    'micオン',
    'infoボタン',
    'settings設定',
    'マイクmic',
    'チャットchat',
  ]) {
    assert.equal(isValidCaption('Alice', text), false, text);
  }
});

// Rule C: a Latin UI word glued to Japanese text is speech, not a label.
test('isValidCaption accepts Latin UI words glued to Japanese text', () => {
  for (const [speaker, text] of [
    ['田中', 'chatの件です'],
    ['Alice', 'Meetingの時間'],
  ]) {
    assert.equal(isValidCaption(speaker, text), true, `${speaker}: ${text}`);
  }
  for (const text of ['chat', 'Meeting details', 'Turn off captions']) {
    assert.equal(isValidCaption('Alice', text), false, text);
  }
  // Katakana or Kanji right after the Latin word is a label, not a particle.
  for (const text of ['chatチャット', 'Chatチャット', 'Share画面', 'Meeting詳細', 'Raise手']) {
    assert.equal(isValidCaption('田中', text), false, text);
  }
});

test('isValidCaption keeps the originally dropped real captions', () => {
  assert.equal(isValidCaption('Meeting Room 4', 'We should ship on Friday.'), true);
  assert.equal(isValidCaption('Info Desk', 'Please check the schedule.'), true);
  assert.equal(isValidCaption('Alice', 'give me the info'), true);
  assert.equal(isValidCaption('田中', 'このchatは便利です'), true);
});

test('isValidCaption keeps room and desk speakers with sentence text', () => {
  assert.equal(isValidCaption('Meeting Room 4', 'We should ship on Friday.'), true);
  assert.equal(isValidCaption('Info Desk', 'Please check the schedule.'), true);
  assert.equal(isValidCaption('Video Room 2', 'Please check the schedule.'), true);
});
