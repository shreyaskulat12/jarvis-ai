import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpRegistry } from '../src/mcp/registry.js';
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

  it('classifies connection errors accurately', () => {
    assert.equal(classifyConnectionError(new Error('HTTP 401 Unauthorized')), 'auth_required');
    assert.equal(classifyConnectionError(new Error('HTTP 403 Forbidden')), 'auth_required');
    assert.equal(classifyConnectionError(new Error('connect ECONNREFUSED 127.0.0.1:9999')), 'transient');
    assert.equal(classifyConnectionError(new Error('Request timed out after 5000ms')), 'timeout');
    assert.equal(classifyConnectionError(new Error('spawn ENOENT missing-bin')), 'permanent');
  });
});
