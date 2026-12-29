import { existsSync } from "node:fs";
import path from "node:path";
import type { RunnerPaths } from "./config.js";
import { changeRegistry, deleteFile, thisComputer, writeOwnFile, writeScript, type System } from "./system.js";

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const NAME = "hari-runner";

/** Starting hari-runner by itself, without a window, when the user signs in to the computer. */
export type Startup = {
  isOn: () => Promise<boolean>;
  set: (on: boolean) => Promise<void>;
};

const escapeXml = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const macAgent = (script: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${NAME}</string>
  <key>ProgramArguments</key><array><string>${escapeXml(script)}</string></array>
  <key>RunAtLoad</key><true/>
  <key>AbandonProcessGroup</key><true/>
</dict>
</plist>
`;

/** Inside the quotes of an `Exec` line, these characters need a backslash, and the file format takes one more level. */
const desktopQuote = (text: string): string => `"${text.replace(/["`$\\]/g, "\\$&").replaceAll("\\", "\\\\").replaceAll("%", "%%")}"`;

const linuxEntry = (script: string): string => `[Desktop Entry]
Type=Application
Name=hari-runner
Comment=Runs your AI subscriptions for your own apps
Exec=${desktopQuote(script)}
Terminal=false
`;

export function createStartup(paths: RunnerPaths, system: System = thisComputer): Startup {
  const writeStart = (): string => writeScript(system, paths, "startup", ["start", "--background"]);
  if (system.platform === "win32") {
    return {
      isOn: async () => (await system.registry(["query", RUN_KEY, "/v", NAME])) === 0,
      set: async (on) => {
        if (on) {
          // Windows' own console host can run without a window. A script on its own would show one.
          await changeRegistry(system, ["add", RUN_KEY, "/v", NAME, "/t", "REG_SZ", "/d", `conhost.exe --headless "${writeStart()}"`, "/f"]);
        } else if ((await system.registry(["query", RUN_KEY, "/v", NAME])) === 0) {
          await changeRegistry(system, ["delete", RUN_KEY, "/v", NAME, "/f"]);
        }
      },
    };
  }
  const isMac = system.platform === "darwin";
  const file = isMac
    ? path.join(system.userFolder, "Library", "LaunchAgents", `${NAME}.plist`)
    : path.join(system.userFolder, ".config", "autostart", `${NAME}.desktop`);
  return {
    isOn: () => Promise.resolve(existsSync(file)),
    set: (on) => {
      if (on) writeOwnFile(file, (isMac ? macAgent : linuxEntry)(writeStart()));
      else deleteFile(file);
      return Promise.resolve();
    },
  };
}
