import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { saveDialog } from "@/server/file-download/save-dialog";

const launch = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: launch }));

it.each(["choose", "replace"] as const)("activates the macOS helper before showing %s", async mode => {
  const events: string[] = [];
  const app = {
    setActivationPolicy(policy: number) { events.push(`policy:${policy}`); },
    get finishLaunching() { events.push("launch"); return undefined; },
    activateIgnoringOtherApps() { events.push("activate"); },
  };
  const modal = {
    addButtonWithTitle() {},
    get runModal() { events.push("modal"); return 0; },
  };
  launch.mockImplementationOnce((_file, args, options, callback) => {
    const stdout = runInNewContext(args.at(-1) + "\nrun()", {
      ObjC: { import() {}, unwrap: (value: unknown) => value },
      $: {
        NSProcessInfo: { processInfo: { environment: { objectForKey: (key: string) => options.env[key] } } },
        NSApplication: { sharedApplication: app },
        NSApplicationActivationPolicyAccessory: 1,
        NSSavePanel: { savePanel: modal },
        NSAlert: { alloc: { init: modal } },
      },
    });
    callback(null, { stdout });
  });
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  try {
    await expect(saveDialog(mode, "fixture.txt")).resolves.toBe(mode === "choose" ? null : false);
    expect(events).toEqual(["policy:1", "launch", "activate", "modal"]);
  } finally {
    platform.mockRestore();
  }
});
