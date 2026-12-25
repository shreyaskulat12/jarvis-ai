import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';

/**
 * Persistent DPI-aware PowerShell automation bridge for JARVIS V5.0.
 * Compiles Win32 user32.dll + Per-Monitor DPI + Windows UI Automation types ONCE
 * instead of paying 600-1200ms Add-Type cold-start on every mouse or window call.
 *
 * All parameters are sent via JSON lines over stdin (base64-encoded UTF-8) — zero shell interpolation.
 */
const RESIDENT_WORKER_PS = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public class JarvisDesktop {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder str, int maxCount);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  public static void EnableDpiAwareness() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { try { SetProcessDPIAware(); } catch { } }
  }

  public static POINT GetMousePos() {
    POINT p;
    GetCursorPos(out p);
    return p;
  }

  public static void MoveSmooth(int x, int y) {
    SetCursorPos(x, y);
  }

  public static void Click(string button) {
    if (button == "right") {
      mouse_event(0x0008, 0, 0, 0, UIntPtr.Zero);
      mouse_event(0x0010, 0, 0, 0, UIntPtr.Zero);
    } else if (button == "double") {
      mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
      mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
      System.Threading.Thread.Sleep(65);
      mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
      mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    } else {
      mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
      mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    }
  }

  public static void Drag(int x1, int y1, int x2, int y2, int steps) {
    SetCursorPos(x1, y1);
    System.Threading.Thread.Sleep(40);
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    int n = Math.Max(4, Math.Min(30, steps));
    for (int i = 1; i <= n; i++) {
      int cx = x1 + (x2 - x1) * i / n;
      int cy = y1 + (y2 - y1) * i / n;
      SetCursorPos(cx, cy);
      System.Threading.Thread.Sleep(15);
    }
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
  }

  public static string ActiveWindowInfo() {
    IntPtr hWnd = GetForegroundWindow();
    if (hWnd == IntPtr.Zero) return "";
    int len = GetWindowTextLength(hWnd);
    var sb = new StringBuilder(Math.Max(2, len + 1));
    GetWindowText(hWnd, sb, sb.Capacity);
    uint pid;
    GetWindowThreadProcessId(hWnd, out pid);
    string procName = "";
    try { procName = Process.GetProcessById((int)pid).ProcessName; } catch { }
    RECT r;
    GetWindowRect(hWnd, out r);
    uint dpi = 96;
    try { dpi = GetDpiForWindow(hWnd); } catch { }
    return hWnd.ToInt64() + "|" + pid + "|" + procName + "|" + dpi + "|" + r.Left + "," + r.Top + "," + (r.Right - r.Left) + "," + (r.Bottom - r.Top) + "|" + sb.ToString().Replace("|", " ");
  }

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

[JarvisDesktop]::EnableDpiAwareness()
[Console]::Out.WriteLine('__JARVIS_PS_READY__')
[Console]::Out.Flush()

function Find-UiaElement($targetName, $controlType, $windowQuery) {
  $scope = [System.Windows.Automation.AutomationElement]::RootElement
  if ($windowQuery) {
    $wins = [JarvisDesktop]::ListWindows()
    foreach ($row in $wins) {
      $p = $row -split '\\|', 4
      if ($p.Length -ge 4 -and ($p[2].ToLower().Contains($windowQuery.ToLower()) -or $p[3].ToLower().Contains($windowQuery.ToLower()))) {
        $hwnd = [IntPtr]::new([long]$p[0])
        $scope = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
        break
      }
    }
  } else {
    $fg = [JarvisDesktop]::GetForegroundWindow()
    if ($fg -ne [IntPtr]::Zero) {
      $scope = [System.Windows.Automation.AutomationElement]::FromHandle($fg)
    }
  }

  $all = $scope.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $qLower = $targetName.ToLower()
  $best = $null
  $bestScore = 0
  foreach ($el in $all) {
    try {
      $cur = $el.Current
      if ($cur.IsOffscreen) { continue }
      $name = [string]$cur.Name
      if (-not $name) { continue }
      $nLower = $name.ToLower()
      $ct = [string]$cur.ControlType.ProgrammaticName
      if ($controlType -and $controlType -ne 'any') {
        if (-not $ct.ToLower().Contains($controlType.ToLower())) { continue }
      }
      $rect = $cur.BoundingRectangle
      if ($rect.Width -le 0 -or $rect.Height -le 0 -or [double]::IsInfinity($rect.Left)) { continue }
      $score = 0
      if ($nLower -eq $qLower) { $score = 100 }
      elseif ($nLower.StartsWith($qLower)) { $score = 75 }
      elseif ($nLower.Contains($qLower)) { $score = 50 }
      if ($score -gt $bestScore) {
        $bestScore = $score
        $best = $el
      }
      if ($score -eq 100) { break }
    } catch { continue }
  }
  return $best
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if (-not $line) { continue }
  $reqId = ""
  try {
    $jsonText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($line))
    $req = $jsonText | ConvertFrom-Json
    $reqId = [string]$req.id
    $op = [string]$req.op
    $result = $null

    if ($op -eq 'display_info') {
      $sysDpi = [JarvisDesktop]::GetDpiForSystem()
      $screens = @()
      foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
        $screens += @{
          device = $s.DeviceName
          primary = $s.Primary
          x = $s.Bounds.X
          y = $s.Bounds.Y
          width = $s.Bounds.Width
          height = $s.Bounds.Height
          workWidth = $s.WorkingArea.Width
          workHeight = $s.WorkingArea.Height
        }
      }
      $pos = [JarvisDesktop]::GetMousePos()
      $result = @{
        systemDpi = $sysDpi
        scalePercent = [math]::Round(($sysDpi / 96.0) * 100)
        cursor = @{ x = $pos.X; y = $pos.Y }
        monitors = $screens
        activeWindow = [JarvisDesktop]::ActiveWindowInfo()
      }
    } elseif ($op -eq 'mouse_pos') {
      $pos = [JarvisDesktop]::GetMousePos()
      $result = @{ x = $pos.X; y = $pos.Y }
    } elseif ($op -eq 'mouse_move') {
      $tx = [int]$req.x; $ty = [int]$req.y
      [void][JarvisDesktop]::MoveSmooth($tx, $ty)
      Start-Sleep -Milliseconds 15
      $actual = [JarvisDesktop]::GetMousePos()
      $errPx = [math]::Abs($actual.X - $tx) + [math]::Abs($actual.Y - $ty)
      $result = @{ requested = @{ x = $tx; y = $ty }; actual = @{ x = $actual.X; y = $actual.Y }; verified = ($errPx -le 6); errorPx = $errPx }
    } elseif ($op -eq 'mouse_click') {
      $beforeWin = [JarvisDesktop]::ActiveWindowInfo()
      $hasCoord = ($null -ne $req.x -and $null -ne $req.y)
      if ($hasCoord) {
        [void][JarvisDesktop]::MoveSmooth([int]$req.x, [int]$req.y)
        Start-Sleep -Milliseconds 25
      }
      $pos = [JarvisDesktop]::GetMousePos()
      [JarvisDesktop]::Click([string]$req.button)
      Start-Sleep -Milliseconds 60
      $afterWin = [JarvisDesktop]::ActiveWindowInfo()
      $result = @{
        button = [string]$req.button
        at = @{ x = $pos.X; y = $pos.Y }
        cursorVerified = (-not $hasCoord) -or (([math]::Abs($pos.X - [int]$req.x) + [math]::Abs($pos.Y - [int]$req.y)) -le 6)
        focusChanged = ($beforeWin -ne $afterWin)
        activeWindow = $afterWin
      }
    } elseif ($op -eq 'mouse_drag') {
      [JarvisDesktop]::Drag([int]$req.x1, [int]$req.y1, [int]$req.x2, [int]$req.y2, [int]$req.steps)
      Start-Sleep -Milliseconds 30
      $actual = [JarvisDesktop]::GetMousePos()
      $result = @{ from = @{ x = [int]$req.x1; y = [int]$req.y1 }; to = @{ x = [int]$req.x2; y = [int]$req.y2 }; actual = @{ x = $actual.X; y = $actual.Y }; verified = (([math]::Abs($actual.X - [int]$req.x2) + [math]::Abs($actual.Y - [int]$req.y2)) -le 10) }
    } elseif ($op -eq 'mouse_scroll') {
      [JarvisDesktop]::mouse_event(0x0800, 0, 0, [int]$req.delta, [UIntPtr]::Zero)
      $result = @{ scrolled = [int]$req.delta }
    } elseif ($op -eq 'uia_find') {
      $el = Find-UiaElement ([string]$req.name) ([string]$req.controlType) ([string]$req.windowQuery)
      if ($null -eq $el) {
        $result = @{ found = $false; name = [string]$req.name }
      } else {
        $r = $el.Current.BoundingRectangle
        $cx = [int][math]::Round($r.Left + $r.Width / 2)
        $cy = [int][math]::Round($r.Top + $r.Height / 2)
        $result = @{
          found = $true
          name = [string]$el.Current.Name
          controlType = [string]$el.Current.ControlType.ProgrammaticName
          bounds = @{ left = [int]$r.Left; top = [int]$r.Top; width = [int]$r.Width; height = [int]$r.Height }
          center = @{ x = $cx; y = $cy }
        }
      }
    } elseif ($op -eq 'uia_click') {
      $el = Find-UiaElement ([string]$req.name) ([string]$req.controlType) ([string]$req.windowQuery)
      if ($null -eq $el) {
        throw "UI element not found matching '$($req.name)'."
      }
      $usedMethod = 'mouse_center'
      $invPattern = $null
      if ($req.button -eq 'left' -and $el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invPattern)) {
        $invPattern.Invoke()
        $usedMethod = 'uia_invoke'
        $r = $el.Current.BoundingRectangle
        $cx = [int][math]::Round($r.Left + $r.Width / 2)
        $cy = [int][math]::Round($r.Top + $r.Height / 2)
      } else {
        $r = $el.Current.BoundingRectangle
        $cx = [int][math]::Round($r.Left + $r.Width / 2)
        $cy = [int][math]::Round($r.Top + $r.Height / 2)
        [void][JarvisDesktop]::MoveSmooth($cx, $cy)
        Start-Sleep -Milliseconds 30
        [JarvisDesktop]::Click([string]$req.button)
      }
      Start-Sleep -Milliseconds 60
      $result = @{
        clicked = $true
        name = [string]$el.Current.Name
        controlType = [string]$el.Current.ControlType.ProgrammaticName
        method = $usedMethod
        at = @{ x = $cx; y = $cy }
        activeWindow = [JarvisDesktop]::ActiveWindowInfo()
      }
    } elseif ($op -eq 'uia_tree') {
      $scope = [System.Windows.Automation.AutomationElement]::RootElement
      $wq = [string]$req.windowQuery
      if ($wq) {
        foreach ($row in [JarvisDesktop]::ListWindows()) {
          $p = $row -split '\\|', 4
          if ($p.Length -ge 4 -and ($p[2].ToLower().Contains($wq.ToLower()) -or $p[3].ToLower().Contains($wq.ToLower()))) {
            $scope = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]::new([long]$p[0]))
            break
          }
        }
      } else {
        $fg = [JarvisDesktop]::GetForegroundWindow()
        if ($fg -ne [IntPtr]::Zero) { $scope = [System.Windows.Automation.AutomationElement]::FromHandle($fg) }
      }
      $maxItems = if ($req.maxItems) { [Math]::Min(80, [Math]::Max(5, [int]$req.maxItems)) } else { 40 }
      $onlyInteractive = [bool]$req.interactiveOnly
      $all = $scope.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      $items = @()
      $interactiveTypes = @('button','edit','document','hyperlink','menuitem','tabitem','checkbox','combobox','radiobutton','listitem')
      foreach ($el in $all) {
        if ($items.Count -ge $maxItems) { break }
        try {
          $cur = $el.Current
          if ($cur.IsOffscreen) { continue }
          $ct = [string]$cur.ControlType.ProgrammaticName
          $ctShort = $ct.Replace('ControlType.', '')
          if ($onlyInteractive -and ($interactiveTypes -notcontains $ctShort.ToLower())) { continue }
          $nm = [string]$cur.Name
          $aid = [string]$cur.AutomationId
          if (-not $nm -and -not $aid -and $ctShort -ne 'Document' -and $ctShort -ne 'Edit') { continue }
          $r = $cur.BoundingRectangle
          if ($r.Width -le 0 -or $r.Height -le 0 -or [double]::IsInfinity($r.Left)) { continue }
          $items += @{
            name = $nm.Substring(0, [Math]::Min(100, $nm.Length))
            automationId = $aid
            controlType = $ctShort
            bounds = @{ left = [int]$r.Left; top = [int]$r.Top; width = [int]$r.Width; height = [int]$r.Height }
            center = @{ x = [int][math]::Round($r.Left + $r.Width / 2); y = [int][math]::Round($r.Top + $r.Height / 2) }
          }
        } catch { continue }
      }
      $result = @{ window = [JarvisDesktop]::ActiveWindowInfo(); count = $items.Count; elements = $items }
    } elseif ($op -eq 'uia_set_text') {
      $wq = [string]$req.windowQuery
      $targetName = [string]$req.name
      $el = $null
      if ($targetName) {
        $el = Find-UiaElement $targetName ([string]$req.controlType) $wq
      } else {
        $scope = [System.Windows.Automation.AutomationElement]::RootElement
        if ($wq) {
          foreach ($row in [JarvisDesktop]::ListWindows()) {
            $p = $row -split '\\|', 4
            if ($p.Length -ge 4 -and ($p[2].ToLower().Contains($wq.ToLower()) -or $p[3].ToLower().Contains($wq.ToLower()))) {
              $scope = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]::new([long]$p[0]))
              break
            }
          }
        } else {
          $fg = [JarvisDesktop]::GetForegroundWindow()
          if ($fg -ne [IntPtr]::Zero) { $scope = [System.Windows.Automation.AutomationElement]::FromHandle($fg) }
        }
        $cond = New-Object System.Windows.Automation.OrCondition(
          (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)),
          (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document))
        )
        $el = $scope.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
      }
      if ($null -eq $el) { throw "Editable UI field not found." }
      $txt = [string]$req.text
      $valPattern = $null
      $method = 'clipboard_paste'
      $readBack = ''
      if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valPattern) -and -not $valPattern.Current.IsReadOnly) {
        $el.SetFocus()
        $valPattern.SetValue($txt)
        Start-Sleep -Milliseconds 50
        $readBack = [string]$valPattern.Current.Value
        $method = 'uia_value_pattern'
      } else {
        $el.SetFocus()
        Start-Sleep -Milliseconds 60
        $prevClip = $null
        try { $prevClip = [System.Windows.Forms.Clipboard]::GetText() } catch { }
        [System.Windows.Forms.Clipboard]::SetText($txt)
        Start-Sleep -Milliseconds 40
        [System.Windows.Forms.SendKeys]::SendWait('^v')
        Start-Sleep -Milliseconds 100
        if ($null -ne $prevClip -and $prevClip.Length -gt 0) {
          try { [System.Windows.Forms.Clipboard]::SetText($prevClip) } catch { }
        }
        $tp = $null
        $vp2 = $null
        if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp2)) {
          $readBack = [string]$vp2.Current.Value
        } elseif ($el.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
          $readBack = [string]$tp.DocumentRange.GetText(4000)
        }
      }
      $normActual = $readBack.Replace("\`r\`n", "\`n").Trim()
      $normWant = $txt.Replace("\`r\`n", "\`n").Trim()
      $verified = ($normActual -and ($normActual.Contains($normWant) -or $normWant.Contains($normActual)))
      $result = @{
        status = 'text_entered'
        method = $method
        elementName = [string]$el.Current.Name
        controlType = [string]$el.Current.ControlType.ProgrammaticName
        verified = [bool]$verified
        readBackPreview = $readBack.Substring(0, [Math]::Min(300, $readBack.Length))
      }
    } elseif ($op -eq 'uia_read_text') {
      $wq = [string]$req.windowQuery
      $targetName = [string]$req.name
      $el = $null
      if ($targetName) {
        $el = Find-UiaElement $targetName ([string]$req.controlType) $wq
      } else {
        $scope = [System.Windows.Automation.AutomationElement]::RootElement
        if ($wq) {
          foreach ($row in [JarvisDesktop]::ListWindows()) {
            $p = $row -split '\\|', 4
            if ($p.Length -ge 4 -and ($p[2].ToLower().Contains($wq.ToLower()) -or $p[3].ToLower().Contains($wq.ToLower()))) {
              $scope = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]::new([long]$p[0]))
              break
            }
          }
        } else {
          $fg = [JarvisDesktop]::GetForegroundWindow()
          if ($fg -ne [IntPtr]::Zero) { $scope = [System.Windows.Automation.AutomationElement]::FromHandle($fg) }
        }
        $cond = New-Object System.Windows.Automation.OrCondition(
          (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)),
          (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit))
        )
        $el = $scope.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
        if ($null -eq $el) { $el = $scope }
      }
      if ($null -eq $el) { throw "UI element not found to read text." }
      $txt = ''
      $vp = $null
      $tp = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
        $txt = [string]$vp.Current.Value
      } elseif ($el.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
        $txt = [string]$tp.DocumentRange.GetText(4000)
      } else {
        $txt = [string]$el.Current.Name
      }
      $result = @{
        name = [string]$el.Current.Name
        controlType = [string]$el.Current.ControlType.ProgrammaticName
        text = $txt.Substring(0, [Math]::Min(4000, $txt.Length))
      }
    } elseif ($op -eq 'type_text_warm') {
      $txt = [string]$req.text
      $prevClip = $null
      try { $prevClip = [System.Windows.Forms.Clipboard]::GetText() } catch { }
      [System.Windows.Forms.Clipboard]::SetText($txt)
      Start-Sleep -Milliseconds 40
      [System.Windows.Forms.SendKeys]::SendWait('^v')
      Start-Sleep -Milliseconds 110
      if ($null -ne $prevClip -and $prevClip.Length -gt 0) {
        try { [System.Windows.Forms.Clipboard]::SetText($prevClip) } catch { }
      }
      $readBack = ''
      try {
        $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
        if ($null -ne $focused) {
          $vp = $null
          $tp = $null
          if ($focused.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
            $readBack = [string]$vp.Current.Value
          } elseif ($focused.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
            $readBack = [string]$tp.DocumentRange.GetText(4000)
          }
        }
      } catch { }
      $normActual = $readBack.Replace("\`r\`n", "\`n").Trim()
      $normWant = $txt.Replace("\`r\`n", "\`n").Trim()
      $result = @{
        status = 'typed'
        chars = $txt.Length
        verified = [bool]($normActual -and $normActual.Contains($normWant))
        readBackPreview = $readBack.Substring(0, [Math]::Min(250, $readBack.Length))
        activeWindow = [JarvisDesktop]::ActiveWindowInfo()
      }
    } elseif ($op -eq 'hotkey_warm') {
      [System.Windows.Forms.SendKeys]::SendWait([string]$req.keys)
      Start-Sleep -Milliseconds 40
      $result = @{ status = 'hotkey_sent'; activeWindow = [JarvisDesktop]::ActiveWindowInfo() }
    } elseif ($op -eq 'win_list') {
      $result = @{ rows = @([JarvisDesktop]::ListWindows()) }
    } elseif ($op -eq 'win_active') {
      $result = @{ row = [JarvisDesktop]::ActiveWindowInfo() }
    } elseif ($op -eq 'win_control') {
      $out = [JarvisDesktop]::ControlWindow([string]$req.query, [int]$req.showCmd, [bool]$req.focus)
      $result = @{ output = $out }
    } else {
      throw "Unknown op: $op"
    }

    $resp = @{ id = $reqId; ok = $true; data = $result } | ConvertTo-Json -Compress -Depth 6
  } catch {
    $resp = @{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
  }
  $b64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($resp))
  [Console]::Out.WriteLine('__JRESP__:' + $b64)
  [Console]::Out.Flush()
}
`;

export class PersistentPsBridge {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private readyPromise: Promise<void> | null = null;
  private seq = 0;
  private readonly pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();

  private ensureStarted(): Promise<void> {
    if (this.proc && !this.proc.killed && this.readyPromise) {
      return this.readyPromise;
    }
    this.readyPromise = new Promise<void>((resolve, reject) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', RESIDENT_WORKER_PS],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
      );
      this.proc = child;
      let ready = false;
      const rl = readline.createInterface({ input: child.stdout });
      const startupTimer = setTimeout(() => {
        if (!ready) {
          this.reset();
          reject(new Error('Persistent PowerShell UI worker timed out during init.'));
        }
      }, 15000);

      rl.on('line', (line) => {
        if (line === '__JARVIS_PS_READY__') {
          ready = true;
          clearTimeout(startupTimer);
          resolve();
          return;
        }
        if (!line.startsWith('__JRESP__:')) return;
        try {
          const decoded = Buffer.from(line.slice(10), 'base64').toString('utf8');
          const msg = JSON.parse(decoded) as { id: string; ok: boolean; data?: unknown; error?: string };
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          if (msg.ok) entry.resolve(msg.data);
          else entry.reject(new Error(msg.error || 'Worker operation failed'));
        } catch {
          // ignore malformed line
        }
      });

      child.on('exit', () => {
        clearTimeout(startupTimer);
        if (!ready) reject(new Error('Persistent PowerShell UI worker exited before ready.'));
        for (const [, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error('PowerShell UI worker exited unexpectedly.'));
        }
        this.pending.clear();
        this.proc = null;
        this.readyPromise = null;
      });
    });
    return this.readyPromise;
  }

  async call<T = Record<string, unknown>>(payload: Record<string, unknown>, timeoutMs = 12000): Promise<T> {
    if (process.platform !== 'win32') {
      throw new Error('Windows UI Automation requires Windows.');
    }
    await this.ensureStarted();
    const id = `r_${++this.seq}`;
    const b64 = Buffer.from(JSON.stringify({ id, ...payload }), 'utf8').toString('base64');
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`UI op "${String(payload.op)}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.proc?.stdin.write(`${b64}\n`);
    });
  }

  reset(): void {
    try { this.proc?.kill(); } catch { /* ignore */ }
    this.proc = null;
    this.readyPromise = null;
  }
}
