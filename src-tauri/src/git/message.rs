//! What a new commit message starts from: the template `commit.template` names.

use std::path::Path;

use anyhow::{Context, Result};
use serde::Serialize;

use super::cli::{self, Access};
use super::repo;

/// A commit message template, split the way the commit box shows it.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    /// The lines a message starts with.
    pub text: String,
    /// The comment lines, without their comment character: hints on what to write.
    pub hints: String,
}

/// A template is a few lines; a bigger file is a mistake in the config.
const MAX_SIZE: u64 = 64 * 1024;

/// The template `commit.template` names, or None when it names none. Git
/// reads a relative path from the top of the working tree.
pub fn template(dir: &Path) -> Result<Option<Template>> {
    let Some(path) = config(dir, &["--path", "--get", "commit.template"])? else {
        return Ok(None);
    };
    let path = Path::new(&path);
    let path = if path.is_absolute() {
        path.to_owned()
    } else {
        repo::root(dir)?.join(path)
    };
    let size = std::fs::metadata(&path)
        .with_context(|| format!("can't read the commit template {}", path.display()))?
        .len();
    if size > MAX_SIZE {
        anyhow::bail!(
            "the commit template {} is too big to be one",
            path.display()
        );
    }
    let bytes = std::fs::read(&path)
        .with_context(|| format!("can't read the commit template {}", path.display()))?;
    Ok(Some(split(
        &String::from_utf8_lossy(&bytes),
        &comment_mark(dir)?,
    )))
}

/// What starts a comment line in a commit message.
fn comment_mark(dir: &Path) -> Result<String> {
    for key in ["core.commentString", "core.commentChar"] {
        match config(dir, &["--get", key])? {
            // "auto" picks one the message doesn't start lines with, and
            // that's '#' for a template, which is read before any is picked.
            Some(mark) if mark != "auto" => return Ok(mark),
            _ => {}
        }
    }
    Ok("#".to_owned())
}

fn config(dir: &Path, args: &[&str]) -> Result<Option<String>> {
    let mut all = vec!["config"];
    all.extend(args);
    // Exit code 1: not set.
    let out = cli::run(dir, Access::Read, &all, None, &[1])?;
    let text = String::from_utf8_lossy(&out).trim().to_owned();
    Ok((!text.is_empty()).then_some(text))
}

/// Splits a template into its lines and its comments, as `--cleanup=strip`
/// would leave the first and take out the second.
fn split(template: &str, mark: &str) -> Template {
    let (mut text, mut hints) = (Vec::new(), Vec::new());
    for line in template.lines() {
        match line.strip_prefix(mark) {
            Some(hint) => hints.push(hint.strip_prefix(' ').unwrap_or(hint).trim_end()),
            // Spaces after a line are kept, so "feat: " is ready to type after.
            None => text.push(line.trim_end_matches('\r')),
        }
    }
    let tidy = |lines: Vec<&str>| lines.join("\n").trim_matches('\n').to_owned();
    Template {
        text: tidy(text),
        hints: tidy(hints),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{git, temp_repo};
    use std::fs;

    #[test]
    fn splits_lines_from_comments() {
        let t = split(
            "feat: \n\n# Why is this change needed?\n#\n#Ticket:\nRefs: \n",
            "#",
        );
        assert_eq!(t.text, "feat: \n\nRefs: ");
        assert_eq!(t.hints, "Why is this change needed?\n\nTicket:");
    }

    #[test]
    fn reads_the_template_config_names_from_the_top_of_the_tree() {
        let dir = temp_repo("message-template");
        fs::create_dir_all(dir.join("tools")).unwrap();
        fs::write(dir.join("tools/msg.txt"), "Summary\n\n; Say why\n").unwrap();
        git(&dir, &["config", "commit.template", "tools/msg.txt"]);
        git(&dir, &["config", "core.commentChar", ";"]);
        fs::create_dir_all(dir.join("src")).unwrap();
        let t = template(&dir.join("src")).unwrap().unwrap();
        assert_eq!(t.text, "Summary");
        assert_eq!(t.hints, "Say why");
    }

    #[test]
    fn no_template_when_none_is_set() {
        let dir = temp_repo("message-none");
        git(&dir, &["config", "commit.template", ""]);
        assert_eq!(template(&dir).unwrap(), None);
    }

    #[test]
    fn a_missing_template_is_an_error() {
        let dir = temp_repo("message-missing");
        git(&dir, &["config", "commit.template", "nope.txt"]);
        assert!(template(&dir).is_err());
    }
}
