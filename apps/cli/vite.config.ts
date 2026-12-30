import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      // It names its inputs, because the runner's file tracking stops Node from starting in bubblewrap.
      test: {
        command: "vp test run --config ../../vite.config.ts --dir .",
        cache: {
          input: [
            "**",
            ...["{packages,extensions,scripts}/**", "docs/**", "*.{json,ts,yaml}"].map(
              (pattern) => ({ pattern, base: "workspace" as const }),
            ),
            { pattern: "!**/node_modules/**", base: "workspace" as const },
          ],
          output: [],
        },
      },
    },
  },
});
