import { fileURLToPath } from "node:url";

import { includeIgnoreFile } from "@eslint/compat";
import stylistic from "@stylistic/eslint-plugin";
import typescript from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";
import tsdoc from "eslint-plugin-tsdoc";
import unicorn from "eslint-plugin-unicorn";
import vue from "eslint-plugin-vue";
import { defineConfig, globalIgnores } from "eslint/config";

import oxlint from "./.oxlintrc.json" with { type: "json" };

// Keep the Vue parser and essential checks that Oxlint's script-only pass doesn't cover.
const vueEssential = vue.configs["flat/essential"].map(config => {
  if (!config.rules) return config;

  const rules = Object.fromEntries(
    Object.entries(config.rules).filter(([rule]) => !(rule in oxlint.rules)),
  );
  return { ...config, rules };
});

const elementsWithId = [
  "header",
  "footer",
  "aside",
  "main",
  "span",
  "div",
  "nav",
  "label",
  "br",
  "hr",
  "ul",
  "ol",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "button",
  "input",
  "a",
  "canvas",
  "iframe",
  "img",
  "svg",
  "video",
];

export default defineConfig(
  includeIgnoreFile(fileURLToPath(new URL(".gitignore", import.meta.url))),
  globalIgnores(oxlint.ignorePatterns),
  { files: ["**/*.{ts,tsx,mts,cts}"], languageOptions: { parser: tsParser } },
  {
    files: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,vue}"],
    // Both linters read eslint-disable comments, and some rules only run in Oxlint.
    linterOptions: { reportUnusedDisableDirectives: "off" },
    plugins: { "@stylistic": stylistic, "@typescript-eslint": typescript, tsdoc, unicorn },
    rules: {
      "@stylistic/max-statements-per-line": ["error", { max: 1 }],
      "@stylistic/one-var-declaration-per-line": ["error", "always"],
      "tsdoc/syntax": "warn",
      "unicorn/expiring-todo-comments": "error",
      "unicorn/no-for-loop": "error",
      "unicorn/no-unnecessary-polyfills": "error",
      "unicorn/prefer-switch": "error",
      "unicorn/prevent-abbreviations": "warn",
      "unicorn/template-indent": "error",
    },
  },
  {
    files: ["**/*.vue"],
    extends: [vueEssential],
    languageOptions: { parserOptions: { parser: tsParser, extraFileExtensions: [".vue"] } },
    rules: {
      // Vue bindings may only be referenced in the template.
      "@typescript-eslint/no-unused-vars": "warn",
      "vue/multi-word-component-names": "off",
      "vue/block-lang": ["error", { script: { lang: "ts" } }],
      "vue/component-api-style": ["error", ["script-setup"]],
      "vue/attribute-hyphenation": ["warn", "always"],
      "vue/component-name-in-template-casing": ["warn", "PascalCase"],
      "vue/no-duplicate-attributes": ["warn", { allowCoexistClass: true, allowCoexistStyle: true }],
      "vue/no-unused-vars": "warn",
      "vue/no-extra-parens": ["warn", "all", { nestedBinaryExpressions: true }],
      "vue/max-len": [
        "warn",
        {
          code: 100,
          ignoreHTMLAttributeValues: true,
          ignoreHTMLTextContents: true,
          ignoreUrls: true,
        },
      ],
      "vue/no-restricted-syntax": [
        "warn",
        {
          selector:
            `VElement[rawName=/^(?:${elementsWithId.join("|")})$/] > VStartTag` +
            `:not(:has(VAttribute[key.name="id"], VAttribute[key.name.name="bind"][key.argument.name="id"]))`,
          message: "Add an id to this element so plugins can target it.",
        },
      ],
    },
  },
);
