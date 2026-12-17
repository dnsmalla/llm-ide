---
title: Chrome extension
status: stable
---

# Chrome extension

> Orientation only. The authority is [`../spec/chrome-extension.md`](../spec/chrome-extension.md) (message protocol, caption-scraper constants and filters, storage shapes, service worker, build). Caption-scraping design and history: [`caption-capture.md`](caption-capture.md).

## Three contexts, one pipeline

The extension is a Manifest V3 build (React + Vite) with three contexts that talk by message-passing:

- **Content scripts** (`src/content/`) read the meeting platform's closed captions from the DOM and forward `CAPTION_FINAL` events; they also draw the in-page status overlay.
- **Service worker** (`src/background/service-worker.ts`) is ephemeral. It injects content scripts and routes `START_CAPTION_SCRAPING` / `STOP_CAPTION_SCRAPING`; state lives in `chrome.storage.local`.
- **Side panel** is the main UI: live transcript, AI chat, notes and settings. LLM calls are `fetch` calls to the local core server.

## Stance: platform captions first

The extension mirrors the platform's built-in captions (Meet, Teams, Zoom) rather than doing its own speech recognition. The Web Speech API mic path is only the fallback when the active tab is not a supported platform.

## `OPEN_POPUP`

The name is historical. It opens the native side panel and deep-links into the desktop app through the server's `/launch-app` redirect to `llmide://`. No `chrome.windows.create` popup exists.

## See also

- [`invariants.md`](invariants.md) — engineering invariants
