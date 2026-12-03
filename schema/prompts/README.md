# Prompt registry

One file per one-shot prompt: `<id>.md`. Front matter holds `id` (equal to the file name, `[a-z0-9-]+`) and `version` (a positive integer). The body is the template: everything after the closing `---` line, minus the file's final newline.
Placeholders are `{{name}}` (letters, digits, underscore). The JS computes the dynamic parts and passes them as variables; `extension/core/prompts.mjs` `render()` throws on a missing or unused variable.
Rule: changing the text of a prompt bumps `version`. Output is byte-identical for the same inputs; tests pin the hashes.
The version reaches the usage ledger as `ref` (`id@version`): the agent passes `promptRef` to `runClaude`, which records it in `usage_ledger.prompt` (migration 0083). `usageByPrompt` groups cost by it.
