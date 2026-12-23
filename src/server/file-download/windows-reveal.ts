import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// Pass the absolute item PIDL, not a command line. Explorer's /select parser
// and its process exit code do not reliably describe the resulting selection.
const selectItem = String.raw`
$ErrorActionPreference = 'Stop'
$target = $env:WEIBO_REVEAL_PATH
if (![IO.File]::Exists($target)) { exit 1 }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ShellSelection {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    public static extern int SHParseDisplayName(string name, IntPtr context, out IntPtr item, uint mask, IntPtr attributes);
    [DllImport("shell32.dll")]
    public static extern int SHOpenFolderAndSelectItems(IntPtr item, uint count, IntPtr children, uint flags);
}
'@
$item = [IntPtr]::Zero
try {
  if ([ShellSelection]::SHParseDisplayName($target, [IntPtr]::Zero, [ref]$item, 0, [IntPtr]::Zero) -ne 0) { exit 1 }
  if ([ShellSelection]::SHOpenFolderAndSelectItems($item, 0, [IntPtr]::Zero, 0) -ne 0) { exit 1 }
} finally {
  [Runtime.InteropServices.Marshal]::FreeCoTaskMem($item)
}

# The Shell may finish selecting asynchronously in an existing window.
$shell = New-Object -ComObject Shell.Application
$parent = [IO.Path]::GetDirectoryName($target)
$timer = [Diagnostics.Stopwatch]::StartNew()
do {
  foreach ($window in $shell.Windows()) {
    try {
      $view = $window.Document
      if ($view.Folder.Self.Path -ine $parent) { continue }
      $selected = $view.SelectedItems()
      if ($selected.Count -eq 1 -and $selected.Item(0).Path -ieq $target) { exit 0 }
    } catch {
      # A window can close or navigate during enumeration.
    }
  }
  Start-Sleep -Milliseconds 100
} while ($timer.ElapsedMilliseconds -lt 5000)
exit 1
`;

export async function revealInExplorer(localPath: string): Promise<void> {
  const { SystemRoot, USERPROFILE, TEMP, TMP, LOCALAPPDATA, APPDATA, ProgramFiles } = process.env;
  if (!SystemRoot) throw new Error("Missing Windows system directory");
  const executable = path.join(SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  await run(executable, [
    "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand",
    Buffer.from(selectItem, "utf16le").toString("base64"),
  ], {
    windowsHide: true,
    timeout: 10_000,
    env: {
      SystemRoot, USERPROFILE, TEMP, TMP, LOCALAPPDATA, APPDATA, ProgramFiles,
      NODE_ENV: process.env.NODE_ENV, WEIBO_REVEAL_PATH: localPath,
    },
  });
}
