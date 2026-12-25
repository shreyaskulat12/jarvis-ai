import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { clipText, errText, getJarvisDataRoot, okJson } from './_common.js';
import { WIN_WINDOWS_PS } from './windows-ui-ps.js';

const execFileAsync = promisify(execFile);
const SCREENSHOT_DIR = path.join(getJarvisDataRoot(), 'sandbox', 'screenshots');

const CAPTURE_PS = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$outPath = $env:JARVIS_SHOT_PATH
$mode = $env:JARVIS_SHOT_MODE
$dir = Split-Path -Parent $outPath
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }

if ($mode -eq 'active_window') {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class RectHelper {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
}
"@
  $hwnd = [RectHelper]::GetForegroundWindow()
  $rect = New-Object RectHelper+RECT
  [void][RectHelper]::GetWindowRect($hwnd, [ref]$rect)
  $w = [Math]::Max(100, $rect.Right - $rect.Left)
  $h = [Math]::Max(100, $rect.Bottom - $rect.Top)
  $bmp = New-Object System.Drawing.Bitmap($w, $h)
  $gfx = [System.Drawing.Graphics]::FromImage($bmp)
  $gfx.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
} else {
  $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
  $gfx = [System.Drawing.Graphics]::FromImage($bmp)
  $gfx.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bmp.Size)
}
$bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
Write-Output "$($bmp.Width)|$($bmp.Height)"
$gfx.Dispose()
$bmp.Dispose()
`;

// Built-in Windows 10/11 WinRT OCR — zero external Tesseract install required!
const WIN_OCR_PS = `
$imgPath = $env:JARVIS_OCR_PATH
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]

function AwaitOp($WinRtTask, $ResultType) {
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
  })[0]
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}

$file = AwaitOp ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imgPath)) ([Windows.Storage.StorageFile])
$stream = AwaitOp ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = AwaitOp ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = AwaitOp ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
  $lang = New-Object Windows.Globalization.Language("en-US")
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
}
$result = AwaitOp ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
Write-Output $result.Text
$stream.Dispose()
`;

let lastShotCache: { mode: string; filePath: string; width: number; height: number; sha256: string; capturedAt: number } | null = null;

async function captureToFile(
  mode: 'desktop' | 'active_window',
  reuseIfRecentMs = 0
): Promise<{ filePath: string; width: number; height: number; sha256: string; reused: boolean }> {
  if (reuseIfRecentMs > 0 && lastShotCache && lastShotCache.mode === mode && Date.now() - lastShotCache.capturedAt < reuseIfRecentMs && fs.existsSync(lastShotCache.filePath)) {
    return {
      filePath: lastShotCache.filePath,
      width: lastShotCache.width,
      height: lastShotCache.height,
      sha256: lastShotCache.sha256,
      reused: true,
    };
  }
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const filePath = path.join(SCREENSHOT_DIR, `shot-${Date.now()}.png`);
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', CAPTURE_PS],
    {
      timeout: 12000,
      windowsHide: true,
      env: { ...process.env, JARVIS_SHOT_PATH: filePath, JARVIS_SHOT_MODE: mode },
    }
  );
  const [wStr, hStr] = stdout.trim().split('|');
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const width = Number(wStr || 0);
  const height = Number(hStr || 0);
  lastShotCache = { mode, filePath, width, height, sha256, capturedAt: Date.now() };
  return { filePath, width, height, sha256, reused: false };
}

async function runOcrOnImage(filePath: string): Promise<string> {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', WIN_OCR_PS],
    {
      timeout: 15000,
      windowsHide: true,
      env: { ...process.env, JARVIS_OCR_PATH: filePath },
    }
  );
  return stdout.trim();
}

const server = new McpServer({
  name: 'jarvis-screen-mcp',
  version: '4.0.0',
});

server.registerTool(
  'capture_screenshot',
  {
    description: 'Captures a one-time authorized screenshot of the desktop or active application window and saves it to sandbox/screenshots/. Can optionally reuse a recent unchanged capture within reuseIfRecentMs.',
    inputSchema: {
      mode: z.enum(['desktop', 'active_window']).optional().default('desktop'),
      reuseIfRecentMs: z.number().int().min(0).max(15000).optional().default(0),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ mode, reuseIfRecentMs }) => {
    if (process.platform !== 'win32') return errText('Screenshot capture requires Windows.');
    try {
      const shot = await captureToFile(mode, reuseIfRecentMs);
      const stat = fs.statSync(shot.filePath);
      return okJson({
        status: 'captured',
        mode,
        path: shot.filePath,
        width: shot.width,
        height: shot.height,
        sizeBytes: stat.size,
        sha256: shot.sha256.slice(0, 16),
        reused: shot.reused,
      });
    } catch (err) {
      return errText(`Screenshot failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'read_screen_text_ocr',
  {
    description: 'Captures the screen (or reads an existing screenshot file) and extracts visible text using offline Windows WinRT OCR.',
    inputSchema: {
      mode: z.enum(['desktop', 'active_window']).optional().default('desktop'),
      imagePath: z.string().optional().describe('Optional path to an existing PNG screenshot inside sandbox/screenshots/'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ mode, imagePath }) => {
    if (process.platform !== 'win32') return errText('Windows OCR requires Windows.');
    try {
      const targetPath = imagePath
        ? path.resolve(imagePath)
        : (await captureToFile(mode)).filePath;
      if (!fs.existsSync(targetPath)) return errText(`Screenshot file not found: ${targetPath}`);
      const text = await runOcrOnImage(targetPath);
      return okJson({ imagePath: targetPath, ocrLength: text.length, text: clipText(text, 8000) });
    } catch (err) {
      return errText(`OCR failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'analyze_screen',
  {
    description: 'Captures the active screen, identifies the foreground window title, and extracts visible OCR text so JARVIS can diagnose errors, dialogs, or UI state.',
    inputSchema: {
      mode: z.enum(['desktop', 'active_window']).optional().default('desktop'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ mode }) => {
    if (process.platform !== 'win32') return errText('Screen analysis requires Windows.');
    try {
      const [shot, activeOut] = await Promise.all([
        captureToFile(mode),
        execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_WINDOWS_PS], {
          timeout: 8000,
          windowsHide: true,
          env: { ...process.env, JARVIS_WIN_ACTION: 'active' },
        }).catch(() => ({ stdout: '' })),
      ]);
      const ocrText = await runOcrOnImage(shot.filePath).catch((e) => `OCR unavailable: ${e instanceof Error ? e.message : String(e)}`);
      const [, pid, processName, title] = activeOut.stdout.trim().split('|');
      return okJson({
        screenshotPath: shot.filePath,
        dimensions: `${shot.width}x${shot.height}`,
        activeWindow: processName ? { pid: Number(pid), processName, title } : null,
        visibleText: clipText(ocrText, 8000),
      });
    } catch (err) {
      return errText(`Screen analysis failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[screen-mcp] Started on STDIO.');
}

main().catch((err) => {
  console.error('[screen-mcp] Fatal error:', err);
  process.exit(1);
});
