import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpRegistry } from '../src/mcp/registry.js';
import { getJarvisPaths, resolveDefaultUserDataRoot } from '../src/shared/paths.js';
import { calculateBackoffDelay, classifyConnectionError } from '../src/mcp/connection-manager.js';

describe('MCP Registry & Automatic Connection Engine Helpers', () => {
  it('forces newly registered external servers into pending_review and disabled', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-reg-'));
    const reg = new McpRegistry(path.join(tmp, 'registry.json'));

    const added = reg.add({
      id: 'smart-home',
      name: 'Smart Home MCP',
      transport: 'streamable_http',
      url: 'https://home.example/mcp',
    });
    assert.equal(added.trustStatus, 'pending_review');
    assert.equal(added.enabled, false);

    assert.throws(() => reg.setEnabled('smart-home', true), /trust status/i);

    reg.setTrustStatus('smart-home', 'trusted', 'unit-test');
    const enabled = reg.setEnabled('smart-home', true);
    assert.equal(enabled.enabled, true);

    // Changing endpoint URL MUST reset trust back to pending_review and disable!
    const changed = reg.update('smart-home', { url: 'https://attacker.example/mcp' });
    assert.equal(changed.trustStatus, 'pending_review');
    assert.equal(changed.enabled, false);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('rejects registering servers containing plaintext secrets', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-reg-sec-'));
    const reg = new McpRegistry(path.join(tmp, 'registry.json'));
    assert.throws(() => {
      reg.add({
        id: 'leaky',
        name: 'Leaky MCP',
        transport: 'stdio',
        command: 'node',
        args: ['s.js'],
        env: { TOKEN: 'ghp_123456789012345678901234567890' },
      });
    }, /plaintext secret/i);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('computes bounded exponential backoff delays correctly', () => {
    const cfg = {
      enabled: true,
      initialDelayMs: 2000,
      maxDelayMs: 10000,
      backoffMultiplier: 2,
      jitterRatio: 0,
      maxRetries: 5,
    };
    assert.equal(calculateBackoffDelay(1, cfg), 2000);
    assert.equal(calculateBackoffDelay(2, cfg), 4000);
    assert.equal(calculateBackoffDelay(3, cfg), 8000);
    assert.equal(calculateBackoffDelay(4, cfg), 10000); // capped at maxDelayMs
    assert.equal(calculateBackoffDelay(10, cfg), 10000);
  });

  it('stores lastConnectedAt in mcp-state.json without modifying mcp-registry.json', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-reg-state-'));
    const regFile = path.join(tmp, 'mcp-registry.json');
    const stateFile = path.join(tmp, 'mcp-state.json');
    const initial = {
      schemaVersion: '3.0.0',
      servers: [
        {
          id: 'windows',
          name: 'Windows',
          description: 'Windows MCP',
          category: 'windows',
          transport: 'stdio',
          command: 'node',
          args: ['w.js'],
          builtIn: true,
          enabled: true,
          trustStatus: 'trusted',
          permissionLevel: 'standard',
          maxAllowedRisk: 'high',
          auth: { type: 'none', required: false },
          allowedTools: ['*'],
          deniedTools: [],
          autoReconnect: true,
          lastConnectedAt: null,
          trustedAt: null,
          trustedBy: 'built-in-manifest',
        },
      ],
    };
    fs.writeFileSync(regFile, JSON.stringify(initial, null, 2), 'utf8');
    const beforeContent = fs.readFileSync(regFile, 'utf8');

    const reg = new McpRegistry(regFile, stateFile);
    reg.markConnected('windows');

    // Registry config MUST remain byte-for-byte untouched!
    assert.equal(fs.readFileSync(regFile, 'utf8'), beforeContent);
    assert.equal(fs.existsSync(stateFile), true);
    assert.ok(reg.get('windows')?.lastConnectedAt);

    // Reloading merges the timestamp from mcp-state.json cleanly
    const regReloaded = new McpRegistry(regFile, stateFile);
    assert.equal(regReloaded.get('windows')?.lastConnectedAt, reg.get('windows')?.lastConnectedAt);

    // Saving config strips lastConnectedAt so registry stays pure config
    regReloaded.updatePermissions('windows', {
      permissionLevel: 'restricted',
      maxAllowedRisk: 'moderate',
      allowedTools: ['*'],
      deniedTools: [],
    });
    const afterUpdate = JSON.parse(fs.readFileSync(regFile, 'utf8'));
    assert.equal(afterUpdate.servers[0].lastConnectedAt, null);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('migrates legacy lastConnectedAt from mcp-registry.json into mcp-state.json once', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-reg-mig-'));
    const regFile = path.join(tmp, 'mcp-registry.json');
    const stateFile = path.join(tmp, 'mcp-state.json');
    const legacyTs = '2026-12-20T10:00:00.000Z';
    fs.writeFileSync(
      regFile,
      JSON.stringify({
        schemaVersion: '3.0.0',
        servers: [
          {
            id: 'files',
            name: 'Files',
            description: 'Files MCP',
            category: 'files',
            transport: 'stdio',
            command: 'node',
            args: ['f.js'],
            builtIn: true,
            enabled: true,
            trustStatus: 'trusted',
            permissionLevel: 'standard',
            maxAllowedRisk: 'high',
            auth: { type: 'none', required: false },
            allowedTools: ['*'],
            deniedTools: [],
            autoReconnect: true,
            lastConnectedAt: legacyTs,
            trustedAt: null,
            trustedBy: 'built-in-manifest',
          },
        ],
      }),
      'utf8'
    );

    const reg = new McpRegistry(regFile, stateFile);
    assert.equal(reg.get('files')?.lastConnectedAt, legacyTs);
    assert.equal(fs.existsSync(stateFile), true);
    const stateJson = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(stateJson.servers.files.lastConnectedAt, legacyTs);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('routes default runtime config and mcp-state.json to user-data directory outside repo', () => {
    const prev = process.env.JARVIS_USER_DATA;
    delete process.env.JARVIS_USER_DATA;
    try {
      const paths = getJarvisPaths();
      assert.equal(paths.dataRoot, resolveDefaultUserDataRoot());
      assert.notEqual(path.resolve(paths.registryFile), path.resolve(paths.root, 'config', 'mcp-registry.json'));
      assert.equal(path.basename(paths.mcpStateFile), 'mcp-state.json');
    } finally {
      if (prev !== undefined) process.env.JARVIS_USER_DATA = prev;
    }
  });

  it('classifies connection errors accurately', () => {
    assert.equal(classifyConnectionError(new Error('HTTP 401 Unauthorized')), 'auth_required');
    assert.equal(classifyConnectionError(new Error('HTTP 403 Forbidden')), 'auth_required');
    assert.equal(classifyConnectionError(new Error('connect ECONNREFUSED 127.0.0.1:9999')), 'transient');
    assert.equal(classifyConnectionError(new Error('Request timed out after 5000ms')), 'timeout');
    assert.equal(classifyConnectionError(new Error('spawn ENOENT missing-bin')), 'permanent');
  });
});
