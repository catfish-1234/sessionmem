import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runCommand, systemCommand } from "../../../../src/cli/autostart/index.js";

describe("Windows tools used by login capture", () => {
  it("runs whoami and schtasks from System32 instead of the first match on PATH", () => {
    const env = { SystemRoot: "D:\\Win" };
    expect(systemCommand("whoami.exe", "win32", env)).toBe("D:\\Win\\System32\\whoami.exe");
    expect(systemCommand("schtasks.exe", "win32", env)).toBe("D:\\Win\\System32\\schtasks.exe");
  });

  it("falls back to windir and then C:\\Windows when SystemRoot is unset", () => {
    expect(systemCommand("whoami.exe", "win32", { windir: "E:\\OS" })).toBe("E:\\OS\\System32\\whoami.exe");
    expect(systemCommand("whoami.exe", "win32", {})).toBe("C:\\Windows\\System32\\whoami.exe");
  });

  it("leaves other commands and other platforms alone", () => {
    expect(systemCommand("rundll32.exe", "win32", { SystemRoot: "D:\\Win" })).toBe("rundll32.exe");
    expect(systemCommand("launchctl", "darwin", {})).toBe("launchctl");
    expect(systemCommand("whoami.exe", "linux", {})).toBe("whoami.exe");
  });

  // Git for Windows' coreutils whoami rejects /USER. It is first on PATH in Git Bash.
  const gitBin = "C:\\Program Files\\Git\\usr\\bin";
  it.runIf(process.platform === "win32" && existsSync(`${gitBin}\\whoami.exe`))("reads the user SID when Git's whoami comes first on PATH", () => {
    const path = process.env.PATH;
    process.env.PATH = `${gitBin};${path ?? ""}`;
    try {
      const result = runCommand("whoami.exe", ["/USER", "/FO", "CSV", "/NH"]);
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/"S-1-[0-9-]+"/);
    } finally {
      process.env.PATH = path;
    }
  });
});
