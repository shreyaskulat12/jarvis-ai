import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { JarvisRuntime } from '../brain/jarvis-runtime.js';
import type { ApprovalRequest } from '../shared/types.js';

function printBanner(mode: string, connectedCount: number, toolCount: number): void {
  console.log('\n╔══════════════════════════════════════════════════════════════╗');
  console.log('║        JARVIS V3.0 — MCP-FIRST AUTONOMOUS AI AGENT          ║');
  console.log('╠══════════════════════════════════════════════════════════════╣');
  console.log(`║  Mode: ${mode.padEnd(20)}  Connected MCPs: ${String(connectedCount).padEnd(4)}  Tools: ${String(toolCount).padEnd(4)}║`);
  console.log('╚══════════════════════════════════════════════════════════════╝');
  console.log('Type a request naturally, or /help for commands. "At your service, Sir."\n');
}

function printHelp(): void {
  console.log(`
Commands:
  /mcp                       List all registered MCP servers and health status
  /tools [serverId]          List discovered MCP tools and risk levels
  /connect <serverId>        Connect/reconnect an enabled & trusted server
  /disconnect <serverId>     Disconnect a server immediately
  /enable <serverId>         Enable a trusted server and connect
  /disable <serverId>        Disable and disconnect a server
  /trust <serverId>          Inspect trust checks and approve trust
  /secrets                   List secret vault key statuses (no values shown)
  /secret set <NAME> <VAL>   Save secret in Windows Credential Manager
  /call <srv>.<tool> {json}  Invoke an MCP tool directly through Security Manager
  /learn                     Show experience metrics & recommendations
  /improve scaffold <id> <n> Generate custom MCP server scaffold in sandbox/
  /audit                     Verify SHA-256 audit log chain & show recent events
  /health                    Show live CPU/RAM/Battery telemetry
  /stop                      Trigger Emergency Stop
  /reset                     Reset Emergency Stop and conversation state
  /exit                      Shut down cleanly
`);
}

async function main(): Promise<void> {
  const runtime = new JarvisRuntime();
  const rl = readline.createInterface({ input, output });

  runtime.on('approval_requested', async (req: ApprovalRequest) => {
    console.log(`\n[SECURITY APPROVAL REQUIRED] ${req.riskLevel.toUpperCase()} RISK`);
    console.log(`  Tool:   ${req.serverId}.${req.toolName}`);
    console.log(`  Reason: ${req.reason}`);
    console.log(`  Args:   ${JSON.stringify(req.argsPreview)}`);
    try {
      const answer = await rl.question('  Approve execution? (y/N): ');
      const approved = answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes';
      runtime.permissionManager.resolveApproval(req.id, approved, 'cli-user');
    } catch {
      runtime.permissionManager.resolveApproval(req.id, false, 'cli-error');
    }
  });

  console.log('[JARVIS] Initializing Automatic MCP Connection Engine...');
  await runtime.start({ enableTelemetryLoop: false });

  const initial = await runtime.getSnapshot();
  const connected = initial.servers.filter((s) => s.state === 'connected').length;
  const tools = runtime.host.getActiveTools().length;
  printBanner(initial.mode, connected, tools);

  const onSigint = async () => {
    console.log('\n[JARVIS] Shutting down MCP connections...');
    rl.close();
    await runtime.shutdown();
    process.exit(0);
  };
  process.once('SIGINT', () => void onSigint());

  try {
    while (true) {
      const line = (await rl.question('JARVIS> ')).trim();
      if (!line) continue;

      if (line === '/exit' || line === '/quit') break;
      if (line === '/help') {
        printHelp();
        continue;
      }
      if (line === '/mcp') {
        const statuses = runtime.host.getStatuses();
        for (const s of statuses) {
          console.log(
            `  ${s.state === 'connected' ? '●' : '○'} ${s.id.padEnd(10)} [${s.state.padEnd(13)}] trust=${s.trustStatus.padEnd(14)} tools=${s.permittedToolCount}/${s.toolCount} auth=${s.authStatus} (${s.transport})`
          );
          if (s.lastError) console.log(`      ↳ ${s.lastError}`);
        }
        continue;
      }
      if (line.startsWith('/tools')) {
        const filterId = line.split(/\s+/)[1];
        const toolsList = runtime.host.connections.getAllDiscoveredTools().filter((t) => !filterId || t.serverId === filterId);
        if (toolsList.length === 0) {
          console.log('  No discovered tools matching filter.');
        } else {
          for (const t of toolsList) {
            console.log(`  [${t.riskLevel.toUpperCase().padEnd(8)}] ${t.serverId}.${t.name} ${t.permitted ? '' : '(BLOCKED)'} — ${t.sanitizedDescription.slice(0, 90)}`);
          }
        }
        continue;
      }
      if (line.startsWith('/connect ')) {
        const id = line.slice(9).trim();
        const st = await runtime.host.reconnectServer(id);
        console.log(st ? `  ${id}: ${st.state}${st.lastError ? ` (${st.lastError})` : ''}` : `  Unknown server "${id}".`);
        continue;
      }
      if (line.startsWith('/disconnect ')) {
        const id = line.slice(12).trim();
        await runtime.host.disconnectServer(id);
        console.log(`  Disconnected "${id}".`);
        continue;
      }
      if (line.startsWith('/enable ')) {
        const id = line.slice(8).trim();
        try {
          const st = await runtime.host.enableServer(id);
          console.log(`  ${id}: ${st?.state}`);
        } catch (err) {
          console.log(`  Error: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      if (line.startsWith('/disable ')) {
        const id = line.slice(9).trim();
        await runtime.host.disableServer(id);
        console.log(`  Disabled "${id}".`);
        continue;
      }
      if (line.startsWith('/trust ')) {
        const id = line.slice(7).trim();
        try {
          const check = runtime.host.inspectTrust(id);
          console.log(`  Trust Check Score: ${check.score}/100 — ${check.summary}`);
          for (const c of check.checks) console.log(`    ${c.passed ? '✓' : '✗'} ${c.name}: ${c.detail}`);
          const ans = await rl.question(`  Approve trust and enable "${id}"? (y/N): `);
          if (ans.trim().toLowerCase() === 'y') {
            const st = await runtime.host.approveTrustAndEnable(id, true);
            console.log(`  Result: ${st?.state}${st?.lastError ? ` (${st.lastError})` : ''}`);
          }
        } catch (err) {
          console.log(`  Error: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      if (line === '/secrets') {
        const snap = await runtime.getSnapshot();
        for (const s of snap.secrets) {
          console.log(`  ${s.configured ? '●' : '○'} ${s.name.padEnd(22)} source=${s.source}`);
        }
        continue;
      }
      if (line.startsWith('/secret set ')) {
        const parts = line.split(/\s+/);
        const name = parts[2];
        const value = parts.slice(3).join(' ');
        if (!name || !value) {
          console.log('  Usage: /secret set <NAME> <VALUE>');
        } else {
          const res = await runtime.secretStore.setSecret(name, value);
          console.log(`  Stored ${res.name} securely via ${res.source}.`);
        }
        continue;
      }
      if (line === '/learn') {
        const metrics = runtime.experienceEngine.getSummaryMetrics();
        const recs = runtime.experienceEngine.analyzeAndGenerateRecommendations(runtime.host.getStatuses());
        console.log(`  Experiences: ${metrics.totalExperiences} | Success Rate: ${metrics.successRate}% | Avg: ${metrics.avgDurationMs}ms | Corrections: ${metrics.correctionCount}`);
        for (const r of recs) console.log(`  [${r.priority.toUpperCase()}] ${r.title}: ${r.suggestedAction}`);
        continue;
      }
      if (line.startsWith('/improve scaffold ')) {
        const parts = line.split(/\s+/);
        const id = parts[2];
        const name = parts.slice(3).join(' ') || id;
        try {
          const prop = runtime.selfImprovement.generateCustomMcpScaffold(id, name);
          console.log(`  Generated isolated scaffold: ${prop.targetPath} (proposal ${prop.id})`);
        } catch (err) {
          console.log(`  Error: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }
      if (line === '/audit') {
        const integrity = runtime.auditLog.verifyIntegrity();
        console.log(`  Audit Chain Valid: ${integrity.valid} (${integrity.totalEntries} entries)`);
        for (const entry of runtime.auditLog.readRecent(8)) {
          console.log(`    #${entry.seq} [${entry.severity}] ${entry.event} (${entry.serverId ?? entry.actor})`);
        }
        continue;
      }
      if (line === '/health') {
        const t = await runtime.sampleTelemetry();
        console.log(`  CPU: ${t.cpuLoadPercent}% (${t.cpuCores} cores) | RAM: ${t.memUsedGb}/${t.memTotalGb} GB (${t.memUsedPercent}%) | Battery: ${t.hasBattery ? `${t.batteryPercent}%${t.batteryCharging ? ' charging' : ''}` : 'N/A'} | Net: ${t.networkOnline ? 'online' : 'offline'}`);
        continue;
      }
      if (line === '/stop') {
        runtime.permissionManager.triggerEmergencyStop('CLI emergency stop');
        console.log('  [EMERGENCY STOP ACTIVATED] All active tasks halted.');
        continue;
      }
      if (line === '/reset') {
        runtime.permissionManager.resetEmergencyStop();
        runtime.orchestrator.resetConversation();
        console.log('  Emergency stop cleared and conversation reset.');
        continue;
      }

      const res = await runtime.orchestrator.handleUserMessage(line);
      console.log(`\n${res.reply}`);
      if (res.serversUsed.length > 0 || res.toolsUsed.length > 0) {
        console.log(`\n  [MCP Used: ${res.toolsUsed.join(', ')}]`);
      }
      console.log('');
    }
  } finally {
    rl.close();
    await runtime.shutdown();
    console.log('[JARVIS] Offline. Good day, Sir.');
  }
}

main().catch((err) => {
  console.error('[JARVIS CLI] Fatal error:', err);
  process.exit(1);
});
