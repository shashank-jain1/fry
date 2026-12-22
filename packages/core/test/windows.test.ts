import { describe, expect, it } from "vitest";
import { hardFloorReason } from "../src/commands.js";
import { shellPathsOutside } from "../src/permissions.js";
import { bashPath, nativePath } from "../src/windows.js";

// Phase 10 §9: the safety checks for commands on Windows, tested on every system.

const root = "C:\\Users\\Ada\\work";
const home = "C:\\Users\\Ada";

describe("Windows folders", () => {
  it("are written as Git's bash writes them, and back", () => {
    expect(bashPath("C:\\Users\\Ada")).toBe("/c/Users/Ada");
    expect(bashPath("d:/")).toBe("/d");
    expect(bashPath("C:Users")).toBe("/c/Users");
    expect(bashPath("src/a.ts")).toBe("src/a.ts");
    expect(nativePath("/c/Users/Ada")).toBe("C:\\Users\\Ada");
    expect(nativePath("/cygdrive/d")).toBe("D:\\");
    expect(nativePath("/usr/bin")).toBe("/usr/bin");
  });
});

describe("commands on Windows", () => {
  it.each(["rm -rf /", "rm -rf /c", "rm -rf /c/*", "rm -rf 'C:\\'", "rm -rf C:/", "rm -rf c:/users", "rm -rf C:\\\\Users", "rm -rf ~", "rm -rf /C/Windows/System32", "rm -rf 'C:/Program Files'", "rm.exe -r /d", "rm -rf ../../..", "rm -rf .", "rm -rf /cygdrive/c", "rm -rf C:\\Users", "rm -rf /c/Win*", "rm -rf $USERPROFILE"])("%s is refused in every mode", (cmd) =>
    expect(hardFloorReason(cmd, { root, home, windows: true })).toBeTruthy(),
  );
  it.each(["rm -rf node_modules", "rm -rf C:/Users/Ada/work/dist", "rm -rf /c/Users/Ada/work/dist", "rm -f 'C:\\Users\\Ada\\work\\a.txt'"])("%s is not", (cmd) => expect(hardFloorReason(cmd, { root, home, windows: true })).toBeUndefined());

  it.each(["cat 'C:\\Users\\Ada\\.ssh\\id_rsa'", "cat C:/Users/Ada/.ssh/id_rsa", "cat C:\\Users\\Ada\\.ssh\\id_rsa", "cat '..\\..\\secret'", "cat 'C:\\Users\\Ada\\work\\..\\.ssh\\id_rsa'", "ls //server/share", "ls D:"])("%s reads outside the project", (cmd) => expect(shellPathsOutside(cmd, root, home, true)).toBe(true));
  it.each(["cat src/a.ts", "cat 'C:\\Users\\ada\\work\\a.ts'", "cat C:/Users/Ada/work/a.ts"])("%s does not", (cmd) => expect(shellPathsOutside(cmd, root, home, true)).toBe(false));
});
