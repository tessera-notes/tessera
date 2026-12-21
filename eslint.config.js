import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default tseslint.config(
  { ignores: ["**/dist/**", "**/out/**", "**/release/**", "fixtures/**", "apps/android/android/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { files: ["scripts/**", "*.js", "apps/desktop/src/main/**"], languageOptions: { globals: globals.node } },
  {
    rules: {
      "no-irregular-whitespace": "error",
    },
  },
);
