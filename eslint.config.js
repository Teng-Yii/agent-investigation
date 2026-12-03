import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";

export default tseslint.config(
  {
    ignores: [
      "node_modules/",
      "dist/",
      "packages/investigation/dist/",
      "packages/dsh-investigation/dist/",
      ".runtime/",
      ".research/",
      ".superpowers/",
      "test-results/",
      "evaluation/",
      "docs/",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx,mjs,js}"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: { ...globals.node },
    },
    rules: {
      // Unused values are already rejected by tsc (noUnusedLocals); keep one source.
      "@typescript-eslint/no-unused-vars": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
      // JSON request/response boundaries still use any; tracked as warnings.
      "@typescript-eslint/no-explicit-any": "warn",
    },
  },
  {
    files: [
      "packages/investigation/src/runtime/investigation-runner.ts",
      "packages/investigation/src/runtime/report-review.ts",
    ],
    rules: {
      "no-nested-ternary": "error",
      "max-depth": ["error", 4],
    },
  },
  {
    // Test doubles and fixtures intentionally use loose shapes.
    files: ["tests/**/*.{ts,tsx,mjs}"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
  {
    files: [
      "packages/investigation/src/web/**/*.{ts,tsx}",
      "packages/dsh-investigation/src/**/*.{js,jsx}",
    ],
    languageOptions: {
      globals: { ...globals.browser },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
    },
  },
);
