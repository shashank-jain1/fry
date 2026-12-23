import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (pkg: string) => fileURLToPath(new URL(`./packages/${pkg}/src/index.ts`, import.meta.url));

// macOS keeps temporary files behind a link (/var is /private/var); Fry shows real paths.
process.env.TMPDIR = realpathSync(tmpdir());

export default defineConfig({
  resolve: {
    alias: {
      "@fry/core": src("core"),
      "@fry/providers": src("providers"),
      "@fry/tui": src("tui"),
      "@fry/live": src("live"),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    environment: "node",
    // Starting git and a shell takes several times longer on Windows.
    ...(process.platform === "win32" ? { testTimeout: 20_000 } : {}),
  },
});
