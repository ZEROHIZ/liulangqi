/**
 * Windows 原生桌面辅助模块（纯 PowerShell 5.1 调用，零第三方依赖）。
 * 核心职责：
 * 1. setClipboardText / pasteText：通过 UTF-8 Base64 传参写入剪贴板并模拟 Ctrl+V，彻底避开中文输入法乱码与引号转义问题。
 * 2. sendKeys：发送组合快捷键（如 ^l 聚焦地址栏、{ENTER}、^a 等）。
 * 3. maximizeActiveWindow / focusWindowByPid：通过 Win32 API 按 PID（含子进程）或当前前台窗口还原/最大化并置顶。
 * 4. capturePrimaryScreen：无 AI Token 截取主屏保存为轻量 JPEG，供 /screenshot 与验收留档使用。
 * 5. getFreeDiskGb：查询指定目录所在磁盘剩余空间（GB）。
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const POWERSHELL = process.platform === "win32" ? "powershell.exe" : "pwsh";

function toEncodedCommand(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

async function runPs(script, timeoutMs = 15000) {
  if (process.platform !== "win32") {
    throw new Error("win-desktop 仅支持在 Windows 副机上执行");
  }
  const encoded = toEncodedCommand(script);
  const { stdout } = await execFileAsync(
    POWERSHELL,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded],
    { timeout: timeoutMs, windowsHide: true },
  );
  return String(stdout || "").trim();
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function setClipboardText(text) {
  const b64 = Buffer.from(String(text ?? ""), "utf8").toString("base64");
  const script = [
    "$b64 = '" + b64 + "'",
    "$txt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))",
    "Set-Clipboard -Value $txt",
  ].join("\n");
  await runPs(script);
}

export async function sendKeys(sendKeysPattern) {
  const b64 = Buffer.from(String(sendKeysPattern ?? ""), "utf8").toString("base64");
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$b64 = '" + b64 + "'",
    "$k = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))",
    "[System.Windows.Forms.SendKeys]::SendWait($k)",
  ].join("\n");
  await runPs(script);
}

export async function pasteText(text, { pressEnter = false, selectAllFirst = false } = {}) {
  await setClipboardText(text);
  await sleep(120);
  if (selectAllFirst) {
    await sendKeys("^a");
    await sleep(100);
  }
  await sendKeys("^v");
  await sleep(180);
  if (pressEnter) {
    await sendKeys("{ENTER}");
    await sleep(250);
  }
}

export async function maximizeActiveWindow() {
  const script = [
    "Add-Type @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public class Win32Helper {",
    "  [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
    "  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);",
    "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);",
    "}",
    "'@",
    "$h = [Win32Helper]::GetForegroundWindow()",
    "if ($h -ne [IntPtr]::Zero) {",
    "  [void][Win32Helper]::ShowWindow($h, 3)",
    "  [void][Win32Helper]::SetForegroundWindow($h)",
    "}",
  ].join("\n");
  await runPs(script);
}

export async function focusWindowByPid(pid, { maximize = true } = {}) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0 || process.platform !== "win32") {
    try {
      await maximizeActiveWindow();
    } catch {
      // 聚焦回退失败不阻断流程
    }
    return { ok: false, fallback: true };
  }

  const cmdShow = maximize ? 3 : 9;
  const script = [
    "Add-Type @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public class Win32FocusHelper {",
    "  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);",
    "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);",
    "  [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr hWnd);",
    "}",
    "'@",
    `$targetPid = ${numericPid}`,
    "$handle = [IntPtr]::Zero",
    "$proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue",
    "if ($proc -and $proc.MainWindowHandle -ne [IntPtr]::Zero) {",
    "  $handle = $proc.MainWindowHandle",
    "} else {",
    "  $children = Get-CimInstance Win32_Process -Filter \"ParentProcessId = $targetPid\" -ErrorAction SilentlyContinue",
    "  foreach ($child in $children) {",
    "    $cp = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue",
    "    if ($cp -and $cp.MainWindowHandle -ne [IntPtr]::Zero) {",
    "      $handle = $cp.MainWindowHandle",
    "      break",
    "    }",
    "  }",
    "}",
    "if ($handle -ne [IntPtr]::Zero) {",
    `  if ([Win32FocusHelper]::IsIconic($handle)) { [void][Win32FocusHelper]::ShowWindow($handle, 9) }`,
    `  [void][Win32FocusHelper]::ShowWindow($handle, ${cmdShow})`,
    "  [void][Win32FocusHelper]::SetForegroundWindow($handle)",
    "  Write-Output 'FOCUSED'",
    "} else {",
    "  Write-Output 'NOT_FOUND'",
    "}",
  ].join("\n");

  try {
    const out = await runPs(script);
    if (out === "FOCUSED") {
      return { ok: true, pid: numericPid, fallback: false };
    }
  } catch {
    // 忽略异常并回退到前台窗口聚焦
  }

  try {
    await maximizeActiveWindow();
  } catch {
    // 聚焦回退失败不阻断流程
  }
  return { ok: false, pid: numericPid, fallback: true };
}

export async function getPrimaryScreenBounds() {
  if (process.platform !== "win32") {
    return { width: 1920, height: 1080 };
  }
  try {
    const out = await runPs(
      "Add-Type -AssemblyName System.Windows.Forms; $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; Write-Output \"$($b.Width)x$($b.Height)\"",
    );
    const m = /^(\d+)x(\d+)$/.exec(out);
    if (m) return { width: Number(m[1]), height: Number(m[2]) };
  } catch {
    // fallback below
  }
  return { width: 1920, height: 1080 };
}

export async function capturePrimaryScreen(outPath, quality = 72) {
  const b64Path = Buffer.from(String(outPath), "utf8").toString("base64");
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$outPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('" + b64Path + "'))",
    "$dir = Split-Path -Parent $outPath",
    "if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }",
    "$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds",
    "$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)",
    "$g = [System.Drawing.Graphics]::FromImage($bmp)",
    "$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)",
    "$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }",
    "$ep = New-Object System.Drawing.Imaging.EncoderParameters(1)",
    "$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]" + Math.min(95, Math.max(40, Number(quality) || 72)) + ")",
    "$bmp.Save($outPath, $codec, $ep)",
    "$g.Dispose()",
    "$bmp.Dispose()",
    "Write-Output \"$($b.Width)x$($b.Height)\"",
  ].join("\n");
  const out = await runPs(script, 20000);
  const m = /^(\d+)x(\d+)$/.exec(out);
  return {
    path: outPath,
    width: m ? Number(m[1]) : 1920,
    height: m ? Number(m[2]) : 1080,
  };
}

export async function getFreeDiskGb(targetDir) {
  if (process.platform !== "win32") return null;
  try {
    const drive = String(targetDir || "C:").slice(0, 1);
    const out = await runPs(
      `$d = Get-PSDrive -Name '${drive}' -ErrorAction Stop; Write-Output ([math]::Round($d.Free / 1GB, 2))`,
      10000,
    );
    const num = Number(out);
    return Number.isFinite(num) ? num : null;
  } catch {
    return null;
  }
}

