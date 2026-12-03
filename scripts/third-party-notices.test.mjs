import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cargoPackages, npmPackages, render } from './third-party-notices.mjs';
import { CONFIRMED_LICENCES } from './third-party-notices.mjs';

test('a licence the lockfile does not declare comes from CONFIRMED_LICENCES, a declared one wins', () => {
  const rows = npmPackages({ packages: {
    'node_modules/ssh2': { version: '1.17.0' },
    'node_modules/buildcheck': { version: '0.0.7' },
    'node_modules/x': { version: '1.0.0', license: 'BSD-3-Clause' },
  } });
  assert.deepEqual(rows, [['buildcheck', '0.0.7', 'MIT'], ['ssh2', '1.17.0', 'MIT'], ['x', '1.0.0', 'BSD-3-Clause']]);
  assert.equal(CONFIRMED_LICENCES.ssh2, 'MIT');
});

test('npm: production packages only, name from the path, one row per name and version', () => {
  const rows = npmPackages({ packages: {
    '': { name: 'app', version: '1.0.0' },
    'node_modules/a': { version: '1.2.0', license: 'MIT' },
    'node_modules/b/node_modules/a': { version: '1.2.0', license: 'MIT' },
    'node_modules/@s/c': { version: '0.1.0' },
    'node_modules/devonly': { version: '9.0.0', license: 'ISC', dev: true },
  } });
  assert.deepEqual(rows, [['@s/c', '0.1.0', 'not declared'], ['a', '1.2.0', 'MIT']]);
});

test('cargo: registry crates only, sorted', () => {
  const rows = cargoPackages({ packages: [
    { name: 'own', version: '0.0.0', license: 'MIT', source: null },
    { name: 'zed', version: '1.0.0', license: 'MIT OR Apache-2.0', source: 'registry+x', manifest_path: '/r/zed/Cargo.toml' },
    { name: 'abc', version: '2.0.0', license: null, license_file: 'LICENSE.txt', source: 'registry+x', manifest_path: '/r/abc/Cargo.toml' },
  ] });
  assert.deepEqual(rows, [['abc', '2.0.0', 'see LICENSE.txt'], ['zed', '1.0.0', 'MIT OR Apache-2.0']]);
});

test('the file is the same for the same inputs and escapes a pipe in a licence', () => {
  const text = render([{ title: 'npm: x', rows: [['a', '1.0.0', 'MIT | X']] }]);
  assert.equal(text, render([{ title: 'npm: x', rows: [['a', '1.0.0', 'MIT | X']] }]));
  assert.match(text, /\| a \| 1\.0\.0 \| MIT \\\| X \|/);
});
