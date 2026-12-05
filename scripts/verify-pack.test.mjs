import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parsePackJsonOutput, validatePackFileList } from './verify-pack.mjs';

describe('verify-pack', () => {
  const validFiles = [
    'LICENSE',
    'README.md',
    'package.json',
    'dist/index.js',
    'dist/index.d.ts',
    'dist/bin/lwf.js',
  ];

  it('passes for a valid packed file list', () => {
    assert.doesNotThrow(() => validatePackFileList(validFiles));
  });

  it('throws when a required file is missing', () => {
    assert.throws(
      () => validatePackFileList(validFiles.filter((p) => p !== 'dist/bin/lwf.js')),
      /dist\/bin\/lwf\.js/,
    );
    assert.throws(
      () => validatePackFileList(validFiles.filter((p) => p !== 'dist/index.d.ts')),
      /dist\/index\.d\.ts/,
    );
  });

  it('throws when forbidden files are present', () => {
    for (const forbidden of [
      'dist/cli.test.js',
      'dist/cli.test.d.ts',
      'src/cli.ts',
      'scripts/verify-pack.mjs',
      '.lwf/state.json',
      '.env',
      '.env.local',
    ]) {
      assert.throws(
        () => validatePackFileList([...validFiles, forbidden]),
        new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      );
    }
  });

  it('parses npm 10/11 array format and npm 12 object-keyed format', () => {
    const entry = {
      filename: 'lwf-cli-0.1.0.tgz',
      files: [{ path: 'package.json' }],
    };
    assert.deepEqual(parsePackJsonOutput(JSON.stringify([entry]), 'lwf-cli'), entry);
    assert.deepEqual(parsePackJsonOutput(JSON.stringify({ 'lwf-cli': entry }), 'lwf-cli'), entry);
    assert.throws(() => parsePackJsonOutput('{}', 'lwf-cli'), /Unexpected npm pack --json output/);
  });
});
