/*
 * Copyright Red Hat, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { sourceState } from './source-state.mjs';
import {
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  copyFileSync,
} from 'node:fs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
const sourceHash = sourceState();
const target = process.argv[2] ?? 'backend';
const pluginDirectories = {
  backend: 'plugins/catalog-backend-module-pyxis',
  frontend: 'plugins/software-index',
  notifications: 'plugins/software-index-backend',
};
assert(
  Object.hasOwn(pluginDirectories, target),
  'Expected backend, frontend or notifications',
);
const frontend = target === 'frontend';
const directory = resolve(pluginDirectories[target]);
const cli = resolve('node_modules/@red-hat-developer-hub/cli/bin/rhdh-cli');
assert.equal(
  JSON.parse(
    readFileSync(
      resolve('node_modules/@red-hat-developer-hub/cli/package.json'),
    ),
  ).version,
  '1.10.8',
);
const result = spawnSync(
  process.execPath,
  [
    cli,
    'plugin',
    'export',
    '--clean',
    ...(frontend
      ? []
      : [
          '--embed-package',
          '@red-hat-developer-hub/backstage-plugin-software-index-common',
          '@red-hat-developer-hub/backstage-plugin-pyxis-common',
          '@red-hat-developer-hub/backstage-plugin-pyxis-node',
        ]),
  ],
  { cwd: directory, stdio: 'inherit' },
);

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

if (!frontend) {
  const dependencies = resolve(directory, 'dist-dynamic/node_modules');
  for (const testDirectory of [
    'zod/src/v3/tests',
    'zod/src/v4/classic/tests',
    'zod/src/v4/core/tests',
    'zod/src/v4/mini/tests',
    'strict-event-emitter-types/types/test',
  ]) {
    rmSync(resolve(dependencies, testDirectory), {
      recursive: true,
      force: true,
    });
  }
}

if (frontend) {
  // The pinned frontend exporter bundles local runtime code; type-only common
  // contracts erase at compilation. Never leave private npm install edges.
  const manifestPath = resolve(directory, 'dist-dynamic/package.json');
  const manifest = JSON.parse(readFileSync(manifestPath));
  for (const field of ['dependencies', 'resolutions']) {
    for (const name of [
      '@red-hat-developer-hub/backstage-plugin-software-index-common',
      '@red-hat-developer-hub/backstage-plugin-pyxis-common',
    ])
      delete manifest[field]?.[name];
  }
  delete manifest.jest;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  copyFileSync(
    resolve(directory, 'app-config.yaml'),
    resolve(directory, 'dist-dynamic/app-config.yaml'),
  );
  copyFileSync(
    resolve(directory, 'app-config.legacy.yaml'),
    resolve(directory, 'dist-dynamic/app-config.legacy.yaml'),
  );
  mkdirSync('release-evidence', { recursive: true });
  const tests = spawnSync(
    'yarn',
    [
      'workspace',
      '@red-hat-developer-hub/backstage-plugin-software-index',
      'test',
      '--runInBand',
      '--watch=false',
      '--testPathPatterns=alpha.test.tsx',
      '--testNamePattern=exports the active page|binds the dedicated|mounts the lazy',
      '--json',
      `--outputFile=${resolve('release-evidence/frontend-nfs-tests.json')}`,
    ],
    { stdio: 'inherit' },
  );
  assert.equal(tests.status, 0, 'Default NFS feature and route tests failed');
  const legacyTests = spawnSync(
    'yarn',
    [
      'workspace',
      '@red-hat-developer-hub/backstage-plugin-software-index',
      'test',
      '--runInBand',
      '--watch=false',
      '--testPathPatterns=legacy.test.ts',
      '--json',
      `--outputFile=${resolve('release-evidence/frontend-legacy-tests.json')}`,
    ],
    { stdio: 'inherit' },
  );
  assert.equal(legacyTests.status, 0, 'Classic frontend adapter tests failed');
}
if (target === 'notifications') {
  const exported = resolve(directory, 'dist-dynamic');
  const manifest = JSON.parse(readFileSync(resolve(exported, 'package.json')));
  const load = createRequire(resolve(exported, 'package.json'));
  const entry = load.resolve(resolve(exported, manifest.main));
  assert.equal(load(entry).default?.$$type, '@backstage/BackendFeature');
  // The application loads migrations relative to its built plugin entrypoint.
  const migrationDirectory = resolve(dirname(entry), '../migrations');
  const migrations = readdirSync(resolve(directory, 'migrations'));
  assert(
    migrations.length > 0,
    'Missing Software Index notification migrations',
  );
  for (const name of migrations) {
    const path = resolve(migrationDirectory, name);
    assert.deepEqual(
      readFileSync(path),
      readFileSync(resolve(directory, 'migrations', name)),
    );
    assert.equal(typeof load(path).up, 'function');
  }
}

assert.equal(sourceState(), sourceHash, 'Source changed during export');

mkdirSync('release-evidence', { recursive: true });
writeFileSync(
  `release-evidence/${
    target === 'backend' ? '' : `${target}-`
  }export-source-state.json`,
  JSON.stringify({ sourceHash }),
);
