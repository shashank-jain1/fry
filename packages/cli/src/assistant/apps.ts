import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The apps on this computer, by the names people call them. Speech to text knows few of them. */

const MAC = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities"];

export function installedApps(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const names = new Set<string>();
  const list = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  if (platform === "darwin") {
    for (const dir of [...MAC, join(home, "Applications")]) for (const f of list(dir)) if (f.name.endsWith(".app")) names.add(f.name.slice(0, -4));
  } else if (platform === "win32") {
    const walk = (dir: string, depth: number) => {
      for (const f of list(dir)) {
        if (f.isDirectory() && depth < 3) walk(join(dir, f.name), depth + 1);
        else if (/\.lnk$/i.test(f.name) && !/uninstall|readme|help|website|documentation|release notes/i.test(f.name)) names.add(f.name.slice(0, -4));
      }
    };
    for (const root of [env.ProgramData, env.APPDATA]) if (root) walk(join(root, "Microsoft/Windows/Start Menu/Programs"), 0);
  } else {
    const roots = [env.XDG_DATA_HOME ?? join(home, ".local/share"), ...(env.XDG_DATA_DIRS ?? "/usr/local/share:/usr/share").split(":"), "/var/lib/flatpak/exports/share", "/var/lib/snapd/desktop"];
    for (const root of new Set(roots)) {
      for (const f of list(join(root, "applications"))) {
        if (!f.name.endsWith(".desktop")) continue;
        try {
          const entry = readFileSync(join(root, "applications", f.name), "utf8").split(/^\[(?!Desktop Entry\])/m)[0]!;
          const name = /^Name=(.+)$/m.exec(entry)?.[1]?.trim();
          if (name && !/^(NoDisplay|Hidden)=true$/m.test(entry) && /^Type=Application$/m.test(entry)) names.add(name);
        } catch {
          // gone meanwhile
        }
      }
    }
  }
  return [...names].sort();
}
