#!/usr/bin/env node
// Fails when package.json, src-tauri/tauri.conf.json and src-tauri/Cargo.toml
// disagree on NachoGit's version. With a tag (`node scripts/check-versions.mjs v1.2.3`),
// also fails unless the tag is `v` followed by that version.
//
// With --release, also fails while the updater's public key is still the
// placeholder: a release signed for no key could never update itself.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(root + path, "utf8");

const args = process.argv.slice(2);
const release = args.includes("--release");
const tag = args.find((a) => !a.startsWith("--"));

const tauriConf = JSON.parse(read("src-tauri/tauri.conf.json"));
// The first `version = "…"` in the [package] table.
const cargoPackage = read("src-tauri/Cargo.toml").split(/^\[(?!package\])/m)[0];
const cargoVersion = cargoPackage.match(/^version\s*=\s*"([^"]+)"/m)?.[1];

const versions = {
  "package.json": JSON.parse(read("package.json")).version,
  "src-tauri/tauri.conf.json": tauriConf.version,
  "src-tauri/Cargo.toml": cargoVersion,
};

const problems = [];
const distinct = new Set(Object.values(versions));
if (distinct.size !== 1 || distinct.has(undefined)) {
  problems.push(
    "The version numbers disagree:\n" +
      Object.entries(versions)
        .map(([file, v]) => `  ${file}: ${v ?? "(not found)"}`)
        .join("\n"),
  );
}
const version = versions["package.json"];
if (tag !== undefined && tag !== `v${version}`) {
  problems.push(`The tag ${tag} doesn't match the version ${version}; expected v${version}.`);
}
if (release && !/^[A-Za-z0-9+/=]{40,}$/.test(tauriConf.plugins?.updater?.pubkey ?? "")) {
  problems.push(
    "plugins.updater.pubkey in src-tauri/tauri.conf.json isn't a public key yet. See RELEASING.md.",
  );
}

if (problems.length > 0) {
  console.error(problems.join("\n\n"));
  process.exit(1);
}
console.log(`Versions agree: ${version}${tag ? ` (tag ${tag})` : ""}`);
