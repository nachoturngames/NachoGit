#!/usr/bin/env node
// Sets NachoGit's version in package.json, src-tauri/tauri.conf.json,
// src-tauri/Cargo.toml and Cargo.lock: `pnpm set-version 0.2.0`.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const version = process.argv[2]?.replace(/^v/, "");
// SemVer, without build metadata. Windows' MSI installer also needs a numeric
// pre-release (0.2.0-1), so prefer plain versions for anything you publish.
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error("Usage: pnpm set-version <major.minor.patch>");
  process.exit(1);
}

/** Replaces the first match of `pattern` (which captures the text around the version). */
function edit(path, pattern) {
  const file = root + path;
  const before = readFileSync(file, "utf8");
  // A file already at this version is fine: a rerun after a failed cargo step gets here.
  if (!pattern.test(before)) throw new Error(`Couldn't find the version in ${path}`);
  writeFileSync(file, before.replace(pattern, `$1${version}$2`));
}

const jsonVersion = /("version"\s*:\s*")[^"]+(")/;
edit("package.json", jsonVersion);
edit("src-tauri/tauri.conf.json", jsonVersion);
edit("src-tauri/Cargo.toml", /^(version\s*=\s*")[^"]+(")/m);
// Refresh Cargo.lock's entry for NachoGit without touching its dependencies.
execFileSync("cargo", ["update", "--workspace", "--offline"], { cwd: root + "src-tauri", stdio: "inherit" });

console.log(`NachoGit is now version ${version}.`);
