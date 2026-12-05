import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseVerifyVersionArgs, verifyVersion } from './verify-version.mjs';

describe('verify-version', () => {
  it('passes when packageVersion and cliVersion match without tag', () => {
    assert.doesNotThrow(() => verifyVersion({ packageVersion: '0.1.0', cliVersion: '0.1.0' }));
  });

  it('passes when tag strictly matches v<packageVersion>', () => {
    assert.doesNotThrow(() =>
      verifyVersion({ packageVersion: '0.1.0', cliVersion: '0.1.0', tag: 'v0.1.0' }),
    );
  });

  it('throws when packageVersion and cliVersion differ', () => {
    assert.throws(
      () => verifyVersion({ packageVersion: '0.2.0', cliVersion: '0.1.0' }),
      /0\.2\.0.*0\.1\.0/,
    );
  });

  it('throws when packageVersion or cliVersion is empty', () => {
    assert.throws(
      () => verifyVersion({ packageVersion: '', cliVersion: '0.1.0' }),
      /package\.json version/i,
    );
    assert.throws(() => verifyVersion({ packageVersion: '0.1.0', cliVersion: '' }), /cli VERSION/i);
  });

  it('throws when tag mismatches or omits v prefix', () => {
    assert.throws(
      () => verifyVersion({ packageVersion: '0.1.0', cliVersion: '0.1.0', tag: 'v9.9.9' }),
      /v0\.1\.0/,
    );
    assert.throws(
      () => verifyVersion({ packageVersion: '0.1.0', cliVersion: '0.1.0', tag: '0.1.0' }),
      /v0\.1\.0/,
    );
    assert.throws(
      () => verifyVersion({ packageVersion: '0.1.0', cliVersion: '0.1.0', tag: '' }),
      /v0\.1\.0/,
    );
  });

  it('parses --tag <value> and --tag=<value>', () => {
    assert.deepEqual(parseVerifyVersionArgs(['--tag', 'v1.2.3']), { tag: 'v1.2.3' });
    assert.deepEqual(parseVerifyVersionArgs(['--tag=v1.2.3']), { tag: 'v1.2.3' });
    assert.deepEqual(parseVerifyVersionArgs([]), { tag: undefined });
  });

  it('throws when --tag is passed without a value', () => {
    assert.throws(() => parseVerifyVersionArgs(['--tag']), /--tag requires a value/);
  });

  it('throws on unknown flags or unexpected positional arguments', () => {
    assert.throws(() => parseVerifyVersionArgs(['v9.9.9']), /Unexpected argument/);
    assert.throws(() => parseVerifyVersionArgs(['--tags', 'v9.9.9']), /Unexpected argument/);
    assert.throws(() => parseVerifyVersionArgs(['--', 'v9.9.9']), /Unexpected argument/);
  });
});
