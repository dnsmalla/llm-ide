// The tests that read the real skills kit skip when .skills is not checked out. In CI that skip must not be silent:
// extension-ci sets LLMIDE_REQUIRE_SKILLS=1 whenever it could check the kit out, and then a missing kit fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KIT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../.skills');

test('the skills kit is present when this run requires it', { skip: process.env.LLMIDE_REQUIRE_SKILLS !== '1' && 'not required in this run' }, () => {
  // The files the kit-dependent tests read: templates (generation-library), the installer (install-project-skills),
  // and the registry the resolver keys on (plan-pipeline).
  for (const rel of ['templates', 'scripts/install.sh', 'registry.yaml']) {
    assert.ok(fs.existsSync(path.join(KIT, rel)), `.skills/${rel} is missing, so the kit tests would skip`);
  }
});
