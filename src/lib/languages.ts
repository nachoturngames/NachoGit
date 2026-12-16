/** Languages that get syntax highlighting, by file extension. Names are highlight.js's. */
const BY_EXTENSION: Record<string, string> = {
  bash: "bash sh zsh bats",
  c: "c h",
  clojure: "clj cljs cljc edn",
  cmake: "cmake",
  cpp: "cpp cc cxx hpp hh hxx ipp inl mm cu ino hlsl hlsli cginc compute shader",
  csharp: "cs csx",
  css: "css",
  dart: "dart",
  diff: "diff patch",
  dockerfile: "dockerfile",
  dos: "bat cmd",
  elixir: "ex exs",
  erlang: "erl hrl",
  fsharp: "fs fsi fsx",
  glsl: "glsl vert frag geom tesc tese comp",
  go: "go",
  gradle: "gradle",
  graphql: "graphql gql",
  groovy: "groovy",
  haskell: "hs",
  ini: "ini toml cfg conf properties",
  java: "java",
  javascript: "js jsx mjs cjs",
  json: "json jsonc json5 webmanifest asmdef uproject uplugin",
  julia: "jl",
  kotlin: "kt kts",
  less: "less",
  lua: "lua luau",
  makefile: "mk mak",
  markdown: "md markdown mdx",
  nix: "nix",
  objectivec: "m",
  ocaml: "ml mli",
  perl: "pl pm",
  php: "php phtml",
  powershell: "ps1 psm1 psd1",
  protobuf: "proto",
  python: "py pyi pyw",
  r: "r",
  ruby: "rb rake gemspec",
  rust: "rs",
  scala: "scala sc sbt",
  scss: "scss sass",
  sql: "sql",
  swift: "swift",
  typescript: "ts tsx mts cts",
  vbnet: "vb",
  vim: "vim",
  xml: "xml html htm xhtml svg vue svelte xaml axaml csproj vbproj fsproj props targets plist storyboard xib uxml resx",
  yaml: "yaml yml",
};

const BY_NAME: Record<string, string> = {
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  "cmakelists.txt": "cmake",
  gemfile: "ruby",
  rakefile: "ruby",
  podfile: "ruby",
  jenkinsfile: "groovy",
  ".gitconfig": "ini",
  ".gitmodules": "ini",
  ".editorconfig": "ini",
  ".env": "bash",
  ".bashrc": "bash",
  ".zshrc": "bash",
  ".profile": "bash",
  "cargo.lock": "ini",
};

const extensions = new Map(
  Object.entries(BY_EXTENSION).flatMap(([language, list]) => list.split(" ").map((ext) => [ext, language])),
);
const names = new Map(Object.entries(BY_NAME));

/** The language `path` is written in, going by its name; null when it's not one that can be highlighted. */
export function languageOf(path: string): string | null {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  return names.get(name) ?? (dot > 0 ? extensions.get(name.slice(dot + 1)) : undefined) ?? null;
}

export const KNOWN_LANGUAGES = [...new Set([...extensions.values(), ...names.values()])];
