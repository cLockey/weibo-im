import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { revealInExplorer } from "@/server/file-download/windows-reveal";

const run = promisify(execFile);

// This opens Explorer. Run only on a desktop reserved for interactive checks.
it.runIf(process.platform === "win32" && process.env.WEIBO_TEST_EXPLORER === "1")(
  "selects the exact item in a new Explorer window with a spaced Unicode path",
  async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "微博 IM "));
    const target = path.join(folder, "中文 report, & final (1).mp4");
    const inspect = async (close: boolean) => run("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-STA", "-Command", String.raw`
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        foreach ($window in (New-Object -ComObject Shell.Application).Windows()) {
          if ($window.Document.Folder.Self.Path -eq $env:TEST_FOLDER) {
            if ($env:CLOSE_TEST_WINDOW -eq '1') { $window.Quit() }
            else { $window.Document.SelectedItems() | ForEach-Object { $_.Path } }
          }
        }
      `,
    ], {
      windowsHide: true,
      timeout: 5000,
      env: { ...process.env, TEST_FOLDER: folder, CLOSE_TEST_WINDOW: close ? "1" : "0" },
    });
    try {
      await expect(revealInExplorer(target)).rejects.toThrow();
      await writeFile(path.join(folder, "decoy.mp4"), "other");
      await writeFile(target, "fixture");
      await revealInExplorer(target);
      expect((await inspect(false)).stdout.trim()).toBe(target);
    } finally {
      await inspect(true);
      await rm(folder, { recursive: true, force: true });
    }
  },
  30_000,
);
