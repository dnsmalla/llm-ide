// Every extension test gets a throwaway add-on root: no test may read or write the real
// ~/Library/Application Support/llm-ide state. Spawned servers inherit this env.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// No test may run the real `glab` / `gh` on the developer's machine: saving a token signs them in (server/cli-login.mjs).
// A test that exercises that step injects its own runner and sets LLMIDE_CLI_LOGIN itself.
if (process.env.LLMIDE_CLI_LOGIN === undefined) process.env.LLMIDE_CLI_LOGIN = '0';

if (!process.env.LLMIDE_PLUGIN_DIR) {
  const dir = mkdtempSync(join(tmpdir(), 'llmide-test-addons-'));
  process.env.LLMIDE_PLUGIN_DIR = join(dir, 'plugins');
  process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
}
