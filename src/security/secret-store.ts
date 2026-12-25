import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { SecretStatus } from '../shared/types.js';

const SERVICE_PREFIX = 'JARVIS_V3';
const KNOWN_SECRET_KEYS = [
  'GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'GITHUB_TOKEN',
  'EMAIL_MCP_TOKEN',
  'CALENDAR_MCP_TOKEN',
];

function sanitizeSecretName(name: string): string {
  const cleaned = name.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  if (!cleaned || cleaned.length > 64) {
    throw new Error('Invalid secret name. Use alphanumeric characters and underscores (max 64 chars).');
  }
  return cleaned;
}

function getMetadataPath(): string {
  const localAppData = process.env.LOCALAPPDATA || process.env.HOME || process.cwd();
  return path.join(localAppData, 'JarvisV3', 'secret-meta.json');
}

function readSecretMeta(): Record<string, string> {
  try {
    const filePath = getMetadataPath();
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeSecretMeta(meta: Record<string, string>): void {
  const filePath = getMetadataPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(meta, null, 2), 'utf8');
}

/**
 * Windows Credential Manager PowerShell bridge (advapi32 CredWrite/CredRead/CredDelete).
 * Secrets are ALWAYS transmitted via stdin — never command-line arguments — and never written to plain-text files.
 */
const WIN_CRED_PS_SCRIPT = `
param([string]$Action, [string]$Target)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public class JarvisCredManager {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredWrite([In] ref CREDENTIAL userCredential, [In] uint flags);

  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredRead(string target, uint type, int reservedFlag, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredDelete(string target, uint type, int flags);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern void CredFree([In] IntPtr buffer);

  public static void Write(string target, string userName, string secret) {
    byte[] bytes = Encoding.Unicode.GetBytes(secret);
    IntPtr blob = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blob, bytes.Length);
      CREDENTIAL cred = new CREDENTIAL();
      cred.Type = 1; // CRED_TYPE_GENERIC
      cred.TargetName = target;
      cred.UserName = userName;
      cred.Comment = "JARVIS V3.0 Secure Secret";
      cred.CredentialBlobSize = (uint)bytes.Length;
      cred.CredentialBlob = blob;
      cred.Persist = 2; // CRED_PERSIST_LOCAL_MACHINE
      if (!CredWrite(ref cred, 0)) {
        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      }
    } finally {
      for (int i = 0; i < bytes.Length; i++) bytes[i] = 0;
      Marshal.FreeHGlobal(blob);
    }
  }

  public static string Read(string target) {
    IntPtr ptr;
    if (!CredRead(target, 1, 0, out ptr)) {
      return null;
    }
    try {
      CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      if (cred.CredentialBlob == IntPtr.Zero || cred.CredentialBlobSize == 0) return "";
      byte[] bytes = new byte[cred.CredentialBlobSize];
      Marshal.Copy(cred.CredentialBlob, bytes, 0, bytes.Length);
      return Encoding.Unicode.GetString(bytes);
    } finally {
      CredFree(ptr);
    }
  }

  public static bool Delete(string target) {
    return CredDelete(target, 1, 0);
  }
}
"@

if ($Action -eq 'set') {
  $secret = [Console]::In.ReadToEnd()
  if ($secret.EndsWith("\`r\`n")) { $secret = $secret.Substring(0, $secret.Length - 2) }
  elseif ($secret.EndsWith("\`n")) { $secret = $secret.Substring(0, $secret.Length - 1) }
  [JarvisCredManager]::Write($Target, "jarvis-v3", $secret)
  Write-Output "OK"
} elseif ($Action -eq 'get') {
  $val = [JarvisCredManager]::Read($Target)
  if ($null -eq $val) {
    Write-Output "__JARVIS_NOT_FOUND__"
  } else {
    [Console]::Out.Write($val)
  }
} elseif ($Action -eq 'delete') {
  [void][JarvisCredManager]::Delete($Target)
  Write-Output "OK"
}
`;

export interface SecretStoreOptions {
  useOsVault?: boolean;
  env?: NodeJS.ProcessEnv;
}

export class SecretStore {
  private readonly useOsVault: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly memoryCache = new Map<string, string>();
  private readonly isWindows = process.platform === 'win32';
  private osVaultAvailable: boolean;

  constructor(options: SecretStoreOptions = {}) {
    this.useOsVault = options.useOsVault ?? process.platform === 'win32';
    this.env = options.env ?? process.env;
    this.osVaultAvailable = this.useOsVault && this.isWindows;
  }

  private targetName(name: string): string {
    return `${SERVICE_PREFIX}:${sanitizeSecretName(name)}`;
  }

  private invokeWindowsCred(action: 'set' | 'get' | 'delete', target: string, stdinValue?: string): string | null {
    if (!this.osVaultAvailable) return null;
    try {
      const encodedScript = Buffer.from(WIN_CRED_PS_SCRIPT, 'utf16le').toString('base64');
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedScript],
        {
          input: action === 'set' ? (stdinValue ?? '') : undefined,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 12000,
          env: { ...process.env },
        }
      );
      // Note: -EncodedCommand ignores trailing positional args in PS unless wrapped inside script,
      // so we pass Action & Target via environment variables instead!
      void result;
      return null;
    } catch {
      return null;
    }
  }

  private runWinCredSafe(action: 'set' | 'get' | 'delete', target: string, stdinValue?: string): { ok: boolean; output: string } {
    if (!this.osVaultAvailable) return { ok: false, output: '' };
    const envScript = WIN_CRED_PS_SCRIPT
      .replace('param([string]$Action, [string]$Target)', '$Action = $env:JARVIS_CRED_ACTION; $Target = $env:JARVIS_CRED_TARGET');
    try {
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', envScript],
        {
          input: action === 'set' ? (stdinValue ?? '') : undefined,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15000,
          env: {
            ...process.env,
            JARVIS_CRED_ACTION: action,
            JARVIS_CRED_TARGET: target,
          },
        }
      );
      if (result.status !== 0 || result.error) {
        return { ok: false, output: (result.stderr || result.error?.message || '').trim() };
      }
      return { ok: true, output: result.stdout ?? '' };
    } catch (err) {
      return { ok: false, output: err instanceof Error ? err.message : String(err) };
    }
  }

  async setSecret(name: string, value: string): Promise<SecretStatus> {
    const key = sanitizeSecretName(name);
    if (!value || value.trim().length === 0) {
      throw new Error('Secret value cannot be empty.');
    }
    const cleanValue = value.trim();
    const updatedAt = new Date().toISOString();

    if (this.osVaultAvailable) {
      const res = this.runWinCredSafe('set', this.targetName(key), cleanValue);
      if (res.ok) {
        this.memoryCache.set(key, cleanValue);
        const meta = readSecretMeta();
        meta[key] = updatedAt;
        writeSecretMeta(meta);
        return { name: key, configured: true, source: 'windows_credential_manager', updatedAt };
      }
      this.osVaultAvailable = false;
    }

    // In-memory fallback (never writes plain-text secret to disk)
    this.memoryCache.set(key, cleanValue);
    return { name: key, configured: true, source: 'memory', updatedAt };
  }

  async getSecret(name: string): Promise<string | null> {
    const key = sanitizeSecretName(name);
    if (this.memoryCache.has(key)) {
      return this.memoryCache.get(key) ?? null;
    }

    const envVal = this.env[key];
    if (envVal && envVal.trim().length > 0) {
      return envVal.trim();
    }

    if (this.osVaultAvailable) {
      const meta = readSecretMeta();
      if (!meta[key]) {
        return null;
      }
      const res = this.runWinCredSafe('get', this.targetName(key));
      if (res.ok && res.output && res.output !== '__JARVIS_NOT_FOUND__' && !res.output.startsWith('__JARVIS_NOT_FOUND__')) {
        this.memoryCache.set(key, res.output);
        return res.output;
      }
    }

    return null;
  }

  async deleteSecret(name: string): Promise<boolean> {
    const key = sanitizeSecretName(name);
    this.memoryCache.delete(key);
    let deleted = false;

    if (this.osVaultAvailable) {
      const res = this.runWinCredSafe('delete', this.targetName(key));
      if (res.ok) deleted = true;
      const meta = readSecretMeta();
      if (meta[key]) {
        delete meta[key];
        writeSecretMeta(meta);
        deleted = true;
      }
    }

    return deleted || true;
  }

  async getStatus(name: string): Promise<SecretStatus> {
    const key = sanitizeSecretName(name);
    const meta = readSecretMeta();

    if (this.memoryCache.has(key)) {
      return {
        name: key,
        configured: true,
        source: this.osVaultAvailable && meta[key] ? 'windows_credential_manager' : 'memory',
        updatedAt: meta[key],
      };
    }

    if (this.env[key] && this.env[key]!.trim().length > 0) {
      return { name: key, configured: true, source: 'env' };
    }

    if (this.osVaultAvailable && meta[key]) {
      return { name: key, configured: true, source: 'windows_credential_manager', updatedAt: meta[key] };
    }

    return { name: key, configured: false, source: 'none' };
  }

  async listStatuses(extraKeys: string[] = []): Promise<SecretStatus[]> {
    const meta = readSecretMeta();
    const keys = new Set<string>([...KNOWN_SECRET_KEYS, ...extraKeys.map(sanitizeSecretName), ...Object.keys(meta), ...this.memoryCache.keys()]);
    const statuses: SecretStatus[] = [];
    for (const key of Array.from(keys).sort()) {
      statuses.push(await this.getStatus(key));
    }
    return statuses;
  }

  // Keep unused helper reference suppressed cleanly
  protected _unusedCheck(): void {
    void this.invokeWindowsCred;
  }
}
