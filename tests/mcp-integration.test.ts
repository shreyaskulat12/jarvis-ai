import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { JarvisRuntime } from '../src/brain/jarvis-runtime.js';

describe('Real STDIO MCP Ecosystem Integration', { timeout: 60000 }, () => {
  const runtime = new JarvisRuntime({ useOsVault: false });

  after(async () => {
    await runtime.shutdown();
  });

  it('auto-connects all 6 built-in trusted MCP servers and keeps unconfigured servers offline', async () => {
    const repoRegistryFile = path.resolve(runtime.paths.root, 'config', 'mcp-registry.json');
    const repoRegistryBefore = fs.readFileSync(repoRegistryFile, 'utf8');
    const repoParsedBefore = JSON.parse(repoRegistryBefore) as { servers: Array<{ lastConnectedAt: string | null }> };
    assert.ok(repoParsedBefore.servers.every((s) => s.lastConnectedAt === null));

    await runtime.start({ enableTelemetryLoop: false });
    const statuses = runtime.host.getStatuses();
    const connectedIds = statuses.filter((s) => s.state === 'connected').map((s) => s.id).sort();

    assert.deepEqual(connectedIds, ['browser', 'database', 'developer', 'files', 'memory', 'screen', 'terminal', 'windows']);

    // Tracked default config/mcp-registry.json MUST stay byte-for-byte unchanged after real MCP connections!
    assert.equal(fs.readFileSync(repoRegistryFile, 'utf8'), repoRegistryBefore);
    // Runtime timestamps MUST live in user-data mcp-state.json!
    assert.equal(fs.existsSync(runtime.paths.mcpStateFile), true);
    const stateJson = JSON.parse(fs.readFileSync(runtime.paths.mcpStateFile, 'utf8')) as {
      servers: Record<string, { lastConnectedAt: string | null }>;
    };
    for (const id of connectedIds) {
      assert.ok(stateJson.servers[id]?.lastConnectedAt, `Expected timestamp in mcp-state.json for ${id}`);
    }

    const email = statuses.find((s) => s.id === 'email');
    const calendar = statuses.find((s) => s.id === 'calendar');
    assert.equal(email?.trustStatus, 'pending_review');
    assert.notEqual(email?.state, 'connected');
    assert.equal(calendar?.trustStatus, 'pending_review');
    assert.notEqual(calendar?.state, 'connected');

    assert.ok(runtime.host.getActiveTools().length >= 55);
  });

  it('executes Windows MCP system info, app discovery, volume & brightness reads', async () => {
    const res = await runtime.host.executeTool({
      serverId: 'windows',
      toolName: 'get_system_info',
      args: {},
    });
    assert.equal(res.isError, false);
    const parsed = JSON.parse(res.rawText);
    assert.equal(parsed.hostname, os.hostname());

    const appsRes = await runtime.host.executeTool({
      serverId: 'windows',
      toolName: 'search_installed_apps',
      args: { query: 'antigravity' },
    });
    assert.equal(appsRes.isError, false);
    assert.ok(appsRes.rawText.toLowerCase().includes('antigravity'));

    const volRes = await runtime.host.executeTool({
      serverId: 'windows',
      toolName: 'set_volume',
      args: { action: 'get' },
    });
    assert.equal(volRes.isError, false);
    const vol = JSON.parse(volRes.rawText);
    assert.equal(typeof vol.volumePercent, 'number');

    const brRes = await runtime.host.executeTool({
      serverId: 'windows',
      toolName: 'set_brightness',
      args: {},
    });
    assert.equal(brRes.isError, false);
    const br = JSON.parse(brRes.rawText);
    assert.equal(typeof br.brightnessPercent, 'number');
  });

  it('executes Files MCP inside approved sandbox and blocks path traversal', async () => {
    const fileName = `integration-test-${Date.now()}.md`;
    const created = await runtime.host.executeTool({
      serverId: 'files',
      toolName: 'create_file',
      args: { filePath: fileName, content: '# Hello\nJARVIS V3 integration test.' },
    });
    assert.equal(created.isError, false);

    const readBack = await runtime.host.executeTool({
      serverId: 'files',
      toolName: 'read_document',
      args: { filePath: fileName },
    });
    assert.equal(readBack.isError, false);
    assert.ok(readBack.rawText.includes('JARVIS V3 integration test'));

    // Protected JARVIS repo root block (even though Downloads is approved!)
    const protectedHit = await runtime.host.executeTool({
      serverId: 'files',
      toolName: 'read_document',
      args: { filePath: '../package.json' },
    });
    assert.equal(protectedHit.isError, true);
    assert.ok(protectedHit.rawText.toLowerCase().includes('access denied'));

    // Outside approved roots block
    const outsideHit = await runtime.host.executeTool({
      serverId: 'files',
      toolName: 'read_document',
      args: { filePath: 'C:\\Windows\\win.ini' },
    });
    assert.equal(outsideHit.isError, true);
    assert.ok(outsideHit.rawText.toLowerCase().includes('access denied'));

    // Cleanup created sandbox test file
    const abs = path.join(runtime.paths.sandboxDir, fileName);
    if (fs.existsSync(abs)) fs.unlinkSync(abs);
  });

  it('executes Memory MCP save/search/delete and blocks secrets', async () => {
    const key = `test_pref_${Date.now()}`;
    const saved = await runtime.host.executeTool({
      serverId: 'memory',
      toolName: 'save_memory',
      args: { key, value: 'concise bullet summaries', category: 'preference' },
    });
    assert.equal(saved.isError, false);

    const blocked = await runtime.host.executeTool({
      serverId: 'memory',
      toolName: 'save_memory',
      args: { key: 'bad_secret', value: 'sk-proj-1234567890abcdefghijklmnop', category: 'fact' },
    });
    assert.equal(blocked.isError, true);

    const found = await runtime.host.executeTool({
      serverId: 'memory',
      toolName: 'search_memories',
      args: { query: key },
    });
    assert.equal(found.isError, false);
    assert.ok(found.rawText.includes('concise bullet summaries'));

    const deleted = await runtime.host.executeTool({
      serverId: 'memory',
      toolName: 'delete_memory',
      args: { idOrKey: key },
    });
    assert.equal(deleted.isError, false);
  });

  it('executes Database MCP SQLite queries and enforces defense-in-depth on query_read', async () => {
    const tables = await runtime.host.executeTool({
      serverId: 'database',
      toolName: 'list_tables',
      args: {},
    });
    assert.equal(tables.isError, false);
    assert.ok(tables.rawText.includes('projects'));

    const query = await runtime.host.executeTool({
      serverId: 'database',
      toolName: 'query_read',
      args: { sql: 'SELECT name, status FROM projects ORDER BY id' },
    });
    assert.equal(query.isError, false);
    assert.ok(query.rawText.includes('JARVIS V3.0'));

    // Defense-in-depth: Layer 1 (PermissionManager) escalates DROP TABLE to HIGH RISK approval;
    // even if a user accidentally approves, Layer 2 (Database MCP server) still refuses DDL in query_read!
    let approvalSeen = false;
    const onReq = (req: { id: string; riskLevel: string }) => {
      approvalSeen = true;
      assert.equal(req.riskLevel, 'high');
      runtime.permissionManager.resolveApproval(req.id, true, 'integration-test');
    };
    runtime.permissionManager.once('approval_requested', onReq);

    const blockedWrite = await runtime.host.executeTool({
      serverId: 'database',
      toolName: 'query_read',
      args: { sql: 'DROP TABLE projects' },
    });
    assert.equal(approvalSeen, true);
    assert.equal(blockedWrite.isError, true);
    assert.ok(blockedWrite.rawText.toLowerCase().includes('read-only'));
  });

  it('validates arguments with AJV before calling the MCP server', async () => {
    const invalid = await runtime.host.executeTool({
      serverId: 'database',
      toolName: 'inspect_schema',
      args: { tableName: 'invalid; DROP TABLE x;--' },
    });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.record.errorCategory, 'validation_error');
  });
});
