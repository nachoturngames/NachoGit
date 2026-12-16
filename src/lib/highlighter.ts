import type { LanguageFn } from "highlight.js";
import hljs from "highlight.js/lib/core";

/**
 * Syntax highlighting itself. It runs in a worker (see `highlight.ts`), so a
 * long file never holds up the window, and each language loads when it's
 * first needed.
 */

type Load = () => Promise<{ default: LanguageFn }>;

const LANGUAGES: Record<string, Load> = {
  bash: () => import("highlight.js/lib/languages/bash"),
  c: () => import("highlight.js/lib/languages/c"),
  clojure: () => import("highlight.js/lib/languages/clojure"),
  cmake: () => import("highlight.js/lib/languages/cmake"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  css: () => import("highlight.js/lib/languages/css"),
  dart: () => import("highlight.js/lib/languages/dart"),
  diff: () => import("highlight.js/lib/languages/diff"),
  dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  dos: () => import("highlight.js/lib/languages/dos"),
  elixir: () => import("highlight.js/lib/languages/elixir"),
  erlang: () => import("highlight.js/lib/languages/erlang"),
  fsharp: () => import("highlight.js/lib/languages/fsharp"),
  glsl: () => import("highlight.js/lib/languages/glsl"),
  go: () => import("highlight.js/lib/languages/go"),
  gradle: () => import("highlight.js/lib/languages/gradle"),
  graphql: () => import("highlight.js/lib/languages/graphql"),
  groovy: () => import("highlight.js/lib/languages/groovy"),
  haskell: () => import("highlight.js/lib/languages/haskell"),
  ini: () => import("highlight.js/lib/languages/ini"),
  java: () => import("highlight.js/lib/languages/java"),
  javascript: () => import("highlight.js/lib/languages/javascript"),
  json: () => import("highlight.js/lib/languages/json"),
  julia: () => import("highlight.js/lib/languages/julia"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  less: () => import("highlight.js/lib/languages/less"),
  lua: () => import("highlight.js/lib/languages/lua"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  nix: () => import("highlight.js/lib/languages/nix"),
  objectivec: () => import("highlight.js/lib/languages/objectivec"),
  ocaml: () => import("highlight.js/lib/languages/ocaml"),
  perl: () => import("highlight.js/lib/languages/perl"),
  php: () => import("highlight.js/lib/languages/php"),
  powershell: () => import("highlight.js/lib/languages/powershell"),
  protobuf: () => import("highlight.js/lib/languages/protobuf"),
  python: () => import("highlight.js/lib/languages/python"),
  r: () => import("highlight.js/lib/languages/r"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  rust: () => import("highlight.js/lib/languages/rust"),
  scala: () => import("highlight.js/lib/languages/scala"),
  scss: () => import("highlight.js/lib/languages/scss"),
  sql: () => import("highlight.js/lib/languages/sql"),
  swift: () => import("highlight.js/lib/languages/swift"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  vbnet: () => import("highlight.js/lib/languages/vbnet"),
  vim: () => import("highlight.js/lib/languages/vim"),
  xml: () => import("highlight.js/lib/languages/xml"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
};

/** Languages found inside others: JSX, and scripts and styles in HTML. */
const INSIDE: Record<string, string[]> = {
  javascript: ["xml"],
  typescript: ["xml"],
  markdown: ["xml"],
  xml: ["javascript", "css"],
};

async function load(language: string): Promise<void> {
  if (hljs.getLanguage(language)) return;
  hljs.registerLanguage(language, (await LANGUAGES[language]()).default);
}

/** What each kind of token is marked with, by highlight.js's name for it. */
const KINDS: Record<string, string> = {
  keyword: "k",
  "selector-tag": "k",
  name: "k",
  operator: " ",
  string: "s",
  regexp: "s",
  char: "s",
  code: "s",
  addition: "s",
  link: "s",
  comment: "c",
  quote: "c",
  doctag: "c",
  meta: "c",
  number: "n",
  literal: "n",
  symbol: "n",
  bullet: "n",
  type: "t",
  built_in: "t",
  "selector-class": "t",
  "selector-id": "t",
  "selector-pseudo": "t",
  title: "f",
  section: "f",
  attr: "a",
  attribute: "a",
  property: "a",
  variable: "a",
  "template-variable": "a",
  deletion: "a",
  // Code inside a template string.
  subst: " ",
};

/** The kind for a span's classes, such as `hljs-title class_`; null to keep the one around it. */
function kindOf(classes: string): string | null {
  const [scope, sub] = classes.split(" ");
  if (scope.startsWith("language-")) return " ";
  if (scope === "hljs-title" && sub === "class_") return "t";
  return KINDS[scope.replace("hljs-", "")] ?? null;
}

const PIECE = /<span class="([^"]*)">|(<\/span>)|(&(?:amp|lt|gt|quot|#x27);)|[^<&]+/g;

/** Turns highlight.js's HTML into one letter for each character of the text it stands for. */
export function kindsFromHtml(html: string): string {
  const around = [" "];
  let kinds = "";
  for (const [piece, open, close, entity] of html.matchAll(PIECE)) {
    const kind = around[around.length - 1];
    if (open !== undefined) around.push(kindOf(open) ?? kind);
    else if (close) around.pop();
    else if (entity) kinds += kind;
    else kinds += piece.replace(/[^\n]/g, kind);
  }
  return kinds;
}

/**
 * Each text's kinds: a string as long as the text with a letter for what each
 * character is part of, or a space for nothing in particular, and the same
 * line breaks. Null for a text that couldn't be highlighted.
 */
export async function highlightTexts(language: string, texts: string[]): Promise<(string | null)[]> {
  await Promise.all([language, ...(INSIDE[language] ?? [])].map(load));
  return texts.map((text) => {
    const kinds = kindsFromHtml(hljs.highlight(text, { language, ignoreIllegals: true }).value);
    return kinds.length === text.length ? kinds : null;
  });
}

export const HIGHLIGHTED_LANGUAGES = Object.keys(LANGUAGES);
