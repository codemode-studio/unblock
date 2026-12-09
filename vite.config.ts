import { defineConfig } from "vite-plus";

const IGNORED = [
  "refs/**",
  ".claude/**",
  "assets/**",
  "node_modules",
  "dist",
  "target",
  "pnpm-lock.yaml",
];

export default defineConfig({
  fmt: {
    ignorePatterns: IGNORED,
    sortPackageJson: {},
  },
  lint: {
    ignorePatterns: IGNORED,
    plugins: ["eslint", "oxc", "unicorn", "typescript"],
    categories: {
      correctness: "error",
      suspicious: "error",
      perf: "warn",
    },
    rules: {
      "eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "typescript/no-explicit-any": "error",
      // Effect tags its unions with `_tag`.
      "eslint/no-underscore-dangle": ["error", { allow: ["_tag"] }],
    },
  },
  test: {
    environment: "node",
    exclude: ["**/node_modules/**", "**/dist/**", "refs/**", ".claude/**"],
    retry: 0,
  },
});
