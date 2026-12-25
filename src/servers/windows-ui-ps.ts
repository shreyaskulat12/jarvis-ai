/**
 * Shared Win32 user32.dll PowerShell scripts for JARVIS V4.0 Windows MCP Server.
 * All dynamic user values are passed exclusively via environment variables — NEVER string-interpolated.
 */

export const WIN_WINDOWS_PS = `
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public class JarvisWin {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder str, int maxCount);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  public static List<string> ListWindows() {
    var list = new List<string>();
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      string procName = "";
      try { procName = Process.GetProcessById((int)pid).ProcessName; } catch { }
      string title = sb.ToString().Replace("|", " ").Replace("\\r", " ").Replace("\\n", " ").Trim();
      if (title.Length > 0) list.Add(hWnd.ToInt64() + "|" + pid + "|" + procName + "|" + title);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static string ActiveWindow() {
    IntPtr hWnd = GetForegroundWindow();
    if (hWnd == IntPtr.Zero) return "";
    int len = GetWindowTextLength(hWnd);
    var sb = new StringBuilder(Math.Max(2, len + 1));
    GetWindowText(hWnd, sb, sb.Capacity);
    uint pid;
    GetWindowThreadProcessId(hWnd, out pid);
    string procName = "";
    try { procName = Process.GetProcessById((int)pid).ProcessName; } catch { }
    return hWnd.ToInt64() + "|" + pid + "|" + procName + "|" + sb.ToString().Replace("|", " ");
  }

  public static string ControlWindow(string query, int showCmd, bool focus) {
    string q = (query ?? "").ToLowerInvariant();
    foreach (var row in ListWindows()) {
      var parts = row.Split(new char[]{'|'}, 4);
      if (parts.Length < 4) continue;
      if (parts[2].ToLowerInvariant().Contains(q) || parts[3].ToLowerInvariant().Contains(q)) {
        IntPtr hWnd = new IntPtr(long.Parse(parts[0]));
        ShowWindow(hWnd, showCmd);
        if (focus) SetForegroundWindow(hWnd);
        return parts[2] + "|" + parts[3];
      }
    }
    return "__NOT_FOUND__";
  }
}
"@
$act = $env:JARVIS_WIN_ACTION
$q = $env:JARVIS_WIN_QUERY
if ($act -eq 'list') {
  [JarvisWin]::ListWindows() | ForEach-Object { Write-Output $_ }
} elseif ($act -eq 'active') {
  Write-Output ([JarvisWin]::ActiveWindow())
} elseif ($act -eq 'focus') {
  Write-Output ([JarvisWin]::ControlWindow($q, 9, $true))
} elseif ($act -eq 'minimize') {
  Write-Output ([JarvisWin]::ControlWindow($q, 6, $false))
} elseif ($act -eq 'maximize') {
  Write-Output ([JarvisWin]::ControlWindow($q, 3, $true))
} elseif ($act -eq 'restore') {
  Write-Output ([JarvisWin]::ControlWindow($q, 9, $true))
}
`;

export const WIN_INPUT_PS = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public class JarvisInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);

  public struct POINT { public int X; public int Y; }

  public static void Click(string button) {
    if (button == "right") {
      mouse_event(0x0008, 0, 0, 0, UIntPtr.Zero);
      mouse_event(0x0010, 0, 0, 0, UIntPtr.Zero);
    } else if (button == "double") {
      mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
      mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
      System.Threading.Thread.Sleep(60);
      mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
      mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    } else {
      mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
      mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    }
  }

  public static void Scroll(int delta) {
    mouse_event(0x0800, 0, 0, delta, UIntPtr.Zero);
  }
}
"@
Add-Type -AssemblyName System.Windows.Forms
$act = $env:JARVIS_INPUT_ACTION
if ($act -eq 'move') {
  $x = [int]$env:JARVIS_INPUT_X
  $y = [int]$env:JARVIS_INPUT_Y
  [void][JarvisInput]::SetCursorPos($x, $y)
  Write-Output "MOVED|$x|$y"
} elseif ($act -eq 'click') {
  if ($env:JARVIS_INPUT_X -and $env:JARVIS_INPUT_Y) {
    [void][JarvisInput]::SetCursorPos([int]$env:JARVIS_INPUT_X, [int]$env:JARVIS_INPUT_Y)
  }
  [JarvisInput]::Click($env:JARVIS_INPUT_BTN)
  Write-Output "CLICKED|$env:JARVIS_INPUT_BTN"
} elseif ($act -eq 'scroll') {
  $d = [int]$env:JARVIS_INPUT_DELTA
  [JarvisInput]::Scroll($d)
  Write-Output "SCROLLED|$d"
} elseif ($act -eq 'hotkey') {
  [System.Windows.Forms.SendKeys]::SendWait($env:JARVIS_INPUT_KEYS)
  Write-Output "KEYS_SENT"
} elseif ($act -eq 'type') {
  # Type safely via clipboard paste so Unicode / Hindi / special characters work accurately
  $prev = $null
  try { $prev = Get-Clipboard -Raw -ErrorAction SilentlyContinue } catch { }
  Set-Clipboard -Value $env:JARVIS_INPUT_TEXT
  Start-Sleep -Milliseconds 60
  [System.Windows.Forms.SendKeys]::SendWait('^v')
  Start-Sleep -Milliseconds 120
  if ($null -ne $prev) {
    try { Set-Clipboard -Value $prev } catch { }
  }
  Write-Output "TYPED"
}
`;
