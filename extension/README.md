# LLM-IDE — Extension + Server

Chrome side-panel extension and local Node server. Full engineering docs: https://grid-devs.gitlab.io/personal/dinesh/notes-extension/.

## Quick start

```bash
cd extension
npm ci                  # or run ./setup.sh from the repo root
npm run server          # node server.mjs (127.0.0.1:3456)
npm run build           # produce dist/ for unpacked Chrome load
```

## Scripts

| Script | What it does |
|---|---|
| `npm run server` | Start the local API |
| `npm run dev` | Vite dev server with HMR |
| `npm run build` | Type-check + production build to `dist/` |
| `npm run type-check` | `tsc --noEmit` |
| `npm test` | `node --test` over `tests/**/*.test.{ts,mjs}` through `scripts/test-watchdog.mjs` (180 s per-test timeout) |

## See also

- [Top-level README](../README.md)
- [How to run the server locally](../docs/how-to/run-the-server-locally.md)
- [How to add a new endpoint](../docs/how-to/add-an-endpoint.md)
- [Engineering invariants](../docs/explanation/invariants.md)
