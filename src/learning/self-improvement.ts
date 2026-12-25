import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ImprovementProposal } from '../shared/types.js';
import { atomicWriteJson, ensureDir, readJsonFile } from '../shared/paths.js';
import { containsSecretPattern } from '../shared/validation.js';
import type { PromptManager } from '../brain/prompt-manager.js';
import type { AuditLog } from '../security/audit-log.js';

const execFileAsync = promisify(execFile);

export class SelfImprovementEngine {
  private readonly projectRoot: string;
  private readonly proposalsFile: string;
  private readonly generatedDir: string;
  private readonly promptManager: PromptManager;
  private readonly auditLog: AuditLog;
  private proposals: ImprovementProposal[] = [];

  constructor(deps: {
    projectRoot: string;
    proposalsFile: string;
    generatedDir: string;
    promptManager: PromptManager;
    auditLog: AuditLog;
  }) {
    this.projectRoot = deps.projectRoot;
    this.proposalsFile = deps.proposalsFile;
    this.generatedDir = deps.generatedDir;
    this.promptManager = deps.promptManager;
    this.auditLog = deps.auditLog;
    this.proposals = readJsonFile<ImprovementProposal[]>(deps.proposalsFile, []);
  }

  private save(): void {
    atomicWriteJson(this.proposalsFile, this.proposals);
  }

  listProposals(): ImprovementProposal[] {
    return this.proposals.slice().reverse().map((p) => ({ ...p }));
  }

  proposePromptUpdate(params: {
    title: string;
    description: string;
    newPromptContent: string;
  }): ImprovementProposal {
    const leaked = containsSecretPattern(params.newPromptContent);
    if (leaked) {
      throw new Error(`Proposal rejected: detected secret pattern (${leaked}).`);
    }
    const current = this.promptManager.getActivePrompt();
    const curLines = new Set(current.split(/\r?\n/));
    const newLines = params.newPromptContent.split(/\r?\n/);
    const addedLines = newLines.filter((l) => !curLines.has(l)).slice(0, 40).map((l) => `+ ${l}`);
    const diffPreview = addedLines.length > 0 ? addedLines.join('\n') : '(No new lines detected)';

    const now = new Date().toISOString();
    const proposal: ImprovementProposal = {
      id: `prop_${crypto.randomBytes(5).toString('hex')}`,
      createdAt: now,
      updatedAt: now,
      type: 'prompt_update',
      title: params.title,
      description: params.description,
      targetPath: `prompts/ (next version after ${this.promptManager.getVersions().activeVersion})`,
      status: 'draft',
      diffPreview,
      proposedContent: params.newPromptContent,
      sandboxTestResult: null,
    };
    this.proposals.push(proposal);
    this.save();
    this.auditLog.append({
      event: 'improvement_proposal_created',
      actor: 'self-improvement',
      severity: 'info',
      details: { id: proposal.id, type: proposal.type, title: proposal.title },
    });
    return { ...proposal };
  }

  /**
   * Generates a custom MCP server TypeScript scaffold STRICTLY in `sandbox/generated/`.
   * Never modifies production code or auto-registers/trusts the server.
   */
  generateCustomMcpScaffold(serverIdRaw: string, serverName: string): ImprovementProposal {
    const serverId = serverIdRaw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    if (!serverId) throw new Error('Valid server ID required.');
    const templatePath = path.join(this.projectRoot, 'src', 'servers', '_templates', 'custom-mcp-template.ts');
    let template = fs.readFileSync(templatePath, 'utf8');
    template = template
      .replaceAll('__SERVER_ID__', serverId)
      .replaceAll('__SERVER_NAME__', serverName.replace(/[`"\\]/g, '').trim() || serverId);

    const leaked = containsSecretPattern(template);
    if (leaked) {
      throw new Error(`Scaffold blocked: detected secret pattern (${leaked}).`);
    }

    ensureDir(this.generatedDir);
    const targetFile = path.join(this.generatedDir, `${serverId}-server.ts`);
    fs.writeFileSync(targetFile, template, 'utf8');

    const now = new Date().toISOString();
    const relTarget = path.relative(this.projectRoot, targetFile).replace(/\\/g, '/');
    const proposal: ImprovementProposal = {
      id: `prop_${crypto.randomBytes(5).toString('hex')}`,
      createdAt: now,
      updatedAt: now,
      type: 'custom_mcp_server',
      title: `Custom MCP Server Scaffold: ${serverName}`,
      description: `Isolated STDIO MCP server scaffold generated in ${relTarget}. Must be sandbox-tested, reviewed, and explicitly trusted before connection.`,
      targetPath: relTarget,
      status: 'draft',
      diffPreview: `NEW FILE: ${relTarget}\nTools: get_status (read-only), echo_message (read-only)\nSecurity: No credentials embedded.`,
      sandboxTestResult: null,
    };
    this.proposals.push(proposal);
    this.save();
    this.auditLog.append({
      event: 'custom_mcp_scaffold_generated',
      actor: 'self-improvement',
      severity: 'info',
      details: { id: proposal.id, targetPath: relTarget },
    });
    return { ...proposal };
  }

  async runSandboxTest(proposalId: string): Promise<ImprovementProposal> {
    const proposal = this.proposals.find((p) => p.id === proposalId);
    if (!proposal) throw new Error(`Proposal "${proposalId}" not found.`);

    const ranAt = new Date().toISOString();
    let passed = false;
    let output = '';

    if (proposal.type === 'prompt_update') {
      const content = proposal.proposedContent ?? '';
      const hasSecret = containsSecretPattern(content);
      const removesSecurity = !/untrusted/i.test(content) || !/approval/i.test(content);
      if (hasSecret) {
        passed = false;
        output = `FAIL: Secret pattern detected (${hasSecret}).`;
      } else if (removesSecurity) {
        passed = false;
        output = 'FAIL: Safety regression check failed — prompt must preserve untrusted-data and approval rules.';
      } else if (content.trim().length < 80) {
        passed = false;
        output = 'FAIL: Prompt content too short (<80 chars).';
      } else {
        passed = true;
        output = 'PASS: No secrets detected; untrusted-data & approval guardrails preserved.';
      }
    } else if (proposal.type === 'custom_mcp_server') {
      const absTarget = path.resolve(this.projectRoot, proposal.targetPath);
      if (!fs.existsSync(absTarget)) {
        passed = false;
        output = `FAIL: Scaffold file missing: ${proposal.targetPath}`;
      } else {
        const src = fs.readFileSync(absTarget, 'utf8');
        const hasSecret = containsSecretPattern(src);
        const hasEval = /\beval\s*\(|new\s+Function\s*\(/.test(src);
        const hasSdk = src.includes('@modelcontextprotocol/sdk/server/mcp.js') && src.includes('StdioServerTransport');
        if (hasSecret || hasEval || !hasSdk) {
          passed = false;
          output = `FAIL: Static safety scan failed (secret=${Boolean(hasSecret)}, eval=${hasEval}, mcpSdk=${hasSdk}).`;
        } else {
          try {
            const tscBin = path.join(this.projectRoot, 'node_modules', 'typescript', 'bin', 'tsc');
            const outCheckDir = path.join(this.generatedDir, '.check');
            ensureDir(outCheckDir);
            await execFileAsync(
              process.execPath,
              [tscBin, absTarget, '--noEmit', '--target', 'ES2023', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--skipLibCheck', '--esModuleInterop'],
              { cwd: this.projectRoot, timeout: 25000, windowsHide: true }
            );
            passed = true;
            output = 'PASS: Static security scan passed and TypeScript type-check succeeded with zero errors.';
          } catch (err) {
            passed = false;
            const e = err as { stdout?: string; stderr?: string; message?: string };
            output = `FAIL: TypeScript check error:\n${e.stdout || e.stderr || e.message || String(err)}`.slice(0, 1000);
          }
        }
      }
    } else {
      passed = false;
      output = 'Manual sandbox review required for this proposal type.';
    }

    proposal.sandboxTestResult = { passed, output, ranAt };
    proposal.status = passed ? 'sandbox_tested' : 'draft';
    proposal.updatedAt = ranAt;
    this.save();
    return { ...proposal };
  }

  approveProposal(proposalId: string): { proposal: ImprovementProposal; appliedDetail: string } {
    const proposal = this.proposals.find((p) => p.id === proposalId);
    if (!proposal) throw new Error(`Proposal "${proposalId}" not found.`);
    if (!proposal.sandboxTestResult?.passed) {
      throw new Error('Cannot approve an untested or failing proposal. Run Sandbox Test first.');
    }

    let appliedDetail = '';
    if (proposal.type === 'prompt_update' && proposal.proposedContent) {
      const created = this.promptManager.createVersion(proposal.proposedContent, `Approved proposal ${proposal.id}: ${proposal.title}`, 'user-approved');
      this.promptManager.activateVersion(created.version);
      appliedDetail = `Activated prompt version ${created.version} (previous versions preserved for rollback).`;
    } else if (proposal.type === 'custom_mcp_server') {
      appliedDetail = `Marked custom MCP scaffold approved for compilation/review at ${proposal.targetPath}. Register and trust explicitly in MCP Engine when built.`;
    } else {
      appliedDetail = 'Marked proposal approved for manual deployment.';
    }

    proposal.status = 'approved';
    proposal.updatedAt = new Date().toISOString();
    this.save();
    this.auditLog.append({
      event: 'improvement_proposal_approved',
      actor: 'user',
      severity: 'warning',
      details: { id: proposal.id, type: proposal.type, appliedDetail },
    });
    return { proposal: { ...proposal }, appliedDetail };
  }

  rejectProposal(proposalId: string): ImprovementProposal {
    const proposal = this.proposals.find((p) => p.id === proposalId);
    if (!proposal) throw new Error(`Proposal "${proposalId}" not found.`);
    proposal.status = 'rejected';
    proposal.updatedAt = new Date().toISOString();
    this.save();
    return { ...proposal };
  }
}
