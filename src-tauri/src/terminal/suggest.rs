//! Commands worth offering for a project: its `package.json` scripts, run
//! with the package manager it uses. Nothing is run here.

use std::path::Path;

use anyhow::Result;
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Suggestion {
    pub name: String,
    pub command: String,
}

/// What people keep running while they work, listed before other scripts.
const USUAL: &[&str] = &["dev", "start", "serve", "watch", "preview"];

/// What package managers run by themselves.
const AUTOMATIC: &[&str] = &[
    "preinstall",
    "install",
    "postinstall",
    "prepare",
    "prepack",
    "postpack",
    "prepublish",
    "prepublishOnly",
    "dependencies",
];

pub fn commands(root: &Path) -> Result<Vec<Suggestion>> {
    let mut found = Vec::new();
    // One that can't be read has nothing to offer, whatever the reason.
    if let Ok(text) = std::fs::read_to_string(root.join("package.json"))
        && let Ok(package) = serde_json::from_str::<Value>(&text)
    {
        found = scripts(&package, manager(root, &package));
    }
    if root.join("Cargo.toml").is_file() {
        found.push(Suggestion {
            name: "cargo".to_owned(),
            command: "cargo run".to_owned(),
        });
    }
    Ok(found)
}

fn scripts(package: &Value, manager: &str) -> Vec<Suggestion> {
    let Some(scripts) = package.get("scripts").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut names: Vec<&String> = scripts
        .keys()
        .filter(|name| {
            let around = |prefix| {
                name.strip_prefix(prefix)
                    .is_some_and(|rest| scripts.contains_key(rest))
            };
            !AUTOMATIC.contains(&name.as_str()) && !around("pre") && !around("post")
        })
        // Names with other characters would need quoting, differently on each system.
        .filter(|name| {
            name.chars()
                .all(|c| c.is_alphanumeric() || ":-_./".contains(c))
        })
        .collect();
    let rank = |name: &str| {
        // `dev:web` is as usual as `dev`.
        let first = name.split(':').next().unwrap_or(name);
        USUAL
            .iter()
            .position(|usual| *usual == first)
            .unwrap_or(USUAL.len())
    };
    names.sort_by_key(|name| rank(name));
    names
        .into_iter()
        .map(|name| Suggestion {
            name: name.clone(),
            command: format!("{manager} run {name}"),
        })
        .collect()
}

/// The package manager the project says it uses, or the one whose lockfile it has.
fn manager(root: &Path, package: &Value) -> &'static str {
    let named = package.get("packageManager").and_then(Value::as_str);
    let known = ["pnpm", "yarn", "bun", "npm"];
    if let Some(named) = named.and_then(|n| n.split('@').next())
        && let Some(manager) = known.into_iter().find(|k| *k == named)
    {
        return manager;
    }
    [
        ("pnpm-lock.yaml", "pnpm"),
        ("yarn.lock", "yarn"),
        ("bun.lock", "bun"),
        ("bun.lockb", "bun"),
    ]
    .into_iter()
    .find(|(file, _)| root.join(file).is_file())
    .map_or("npm", |(_, manager)| manager)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(json: &str) -> Vec<String> {
        scripts(&serde_json::from_str(json).unwrap(), "npm")
            .into_iter()
            .map(|s| s.name)
            .collect()
    }

    #[test]
    fn offers_scripts_with_the_usual_ones_first() {
        let json = r#"{"scripts": {"build": "x", "dev:api": "x", "start": "x", "dev": "x",
            "prepare": "x", "prebuild": "x", "preview": "x", "a && b": "x"}}"#;
        assert_eq!(names(json), ["dev", "dev:api", "start", "preview", "build"]);
    }

    #[test]
    fn copes_with_odd_package_files() {
        assert!(names("{}").is_empty());
        assert!(names(r#"{"scripts": []}"#).is_empty());
        assert!(names("[]").is_empty());
    }

    #[test]
    fn uses_the_projects_package_manager() {
        let root = std::env::temp_dir().join(format!("nachogit-suggest-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let package = |text: &str| std::fs::write(root.join("package.json"), text).unwrap();
        let first = || commands(&root).unwrap()[0].command.clone();

        package(r#"{"scripts": {"dev": "vite"}}"#);
        assert_eq!(first(), "npm run dev");
        std::fs::write(root.join("pnpm-lock.yaml"), "").unwrap();
        assert_eq!(first(), "pnpm run dev");
        package(r#"{"packageManager": "yarn@4.1.0", "scripts": {"dev": "vite"}}"#);
        assert_eq!(first(), "yarn run dev");
        std::fs::remove_dir_all(&root).unwrap();
        assert!(commands(&root).unwrap().is_empty());
    }
}
