import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getJarvisPaths } from '../src/shared/paths.js';

describe('Windows Packaged App User-Data Isolation', () => {
  it('seeds config/prompts into writable userDataRoot without overwriting user settings', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-pkg-'));
    const appRoot = path.join(tmp, 'app');
    const dataRoot = path.join(tmp, 'userData');
    fs.mkdirSync(path.join(appRoot, 'config'), { recursive: true });
    fs.mkdirSync(path.join(appRoot, 'prompts'), { recursive: true });
    fs.writeFileSync(path.join(appRoot, 'config', 'jarvis.config.json'), JSON.stringify({ version: '6.0.0' }));
    fs.writeFileSync(path.join(appRoot, 'prompts', 'versions.json'), JSON.stringify({ activeVersion: 'v3' }));

    const p1 = getJarvisPaths(appRoot, dataRoot);
    assert.equal(fs.existsSync(p1.configFile), true);
    assert.equal(fs.existsSync(p1.promptVersionsFile), true);
    assert.equal(p1.dataDir, path.join(dataRoot, 'data'));
    assert.equal(p1.sandboxDir, path.join(dataRoot, 'sandbox'));

    // Simulate user customizing config, then app updating with a new default
    fs.writeFileSync(p1.configFile, JSON.stringify({ version: '6.0.0', customUserSetting: true }));
    fs.writeFileSync(path.join(appRoot, 'config', 'jarvis.config.json'), JSON.stringify({ version: '6.1.0' }));
    const p2 = getJarvisPaths(appRoot, dataRoot);
    const persisted = JSON.parse(fs.readFileSync(p2.configFile, 'utf8'));
    assert.equal(persisted.customUserSetting, true);

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
