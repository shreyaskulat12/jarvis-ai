import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { resolveApprovedRoots } from '../src/shared/paths.js';
import {
  checkForUpdates,
  isNewerVersion,
  isTrustedReleaseUrl,
  verifyFileSha256,
} from '../src/security/update-checker.js';

describe('Public Release Readiness & Update Security', () => {
  it('expands ${USER_HOME} and ~ dynamically for multi-user Windows support', () => {
    const roots = resolveApprovedRoots('C:\\AppRoot', ['./sandbox', '${USER_HOME}/Desktop', '~/Downloads']);
    assert.equal(roots[0], path.resolve('C:\\AppRoot', './sandbox'));
    assert.equal(roots[1], path.resolve(os.homedir(), 'Desktop'));
    assert.equal(roots[2], path.resolve(os.homedir(), 'Downloads'));
  });

  it('compares semver versions and enforces HTTPS GitHub release URLs', () => {
    assert.equal(isNewerVersion('6.1.0', '6.0.0'), true);
    assert.equal(isNewerVersion('v6.0.1', '6.0.0'), true);
    assert.equal(isNewerVersion('6.0.0', '6.0.0'), false);
    assert.equal(isNewerVersion('5.9.9', '6.0.0'), false);

    assert.equal(isTrustedReleaseUrl('https://github.com/org/repo/releases/latest'), true);
    assert.equal(isTrustedReleaseUrl('https://objects.githubusercontent.com/file.exe'), true);
    assert.equal(isTrustedReleaseUrl('http://github.com/org/repo/releases/latest'), false);
    assert.equal(isTrustedReleaseUrl('https://evil.example.com/setup.exe'), false);
  });

  it('verifies SHA-256 update integrity digests strictly', async () => {
    const crypto = await import('node:crypto');
    const data = Buffer.from('JARVIS-RELEASE-BINARY');
    const exact = crypto.createHash('sha256').update(data).digest('hex');
    assert.equal(verifyFileSha256(data, exact), true);
    assert.equal(verifyFileSha256(data, `sha256:${exact}`), true);
    assert.equal(verifyFileSha256(data, '0'.repeat(64)), false);
    assert.equal(verifyFileSha256(data, 'not-a-hash'), false);
  });

  it('handles unconfigured and invalid update repository cleanly without fake data', async () => {
    const r1 = await checkForUpdates('6.0.0', '');
    assert.equal(r1.configured, false);
    assert.equal(r1.updateAvailable, false);
    const r2 = await checkForUpdates('6.0.0', 'bad repo!');
    assert.equal(r2.configured, false);
  });
});
