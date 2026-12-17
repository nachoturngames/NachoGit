//! Who commits are made as, and whether a commit's signature checks out.

use std::path::Path;

use anyhow::{Result, bail};
use serde::Serialize;

use super::cli::{self, Access};

/// The name and email new commits get.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    /// What applies here, from whichever of git's config files says so.
    pub name: Option<String>,
    pub email: Option<String>,
    /// What this repository's own config says, which goes before the rest.
    pub own_name: Option<String>,
    pub own_email: Option<String>,
}

pub fn read(dir: &Path) -> Result<Identity> {
    Ok(Identity {
        name: used(dir, "name")?.map(|(value, _)| value),
        email: used(dir, "email")?.map(|(value, _)| value),
        own_name: own(dir, "user.name")?.map(|(value, _)| value),
        own_email: own(dir, "user.email")?.map(|(value, _)| value),
    })
}

/// The `name` or `email` git puts on a commit, and what says so: git goes by
/// the first of these that's set.
fn used(dir: &Path, what: &str) -> Result<Option<(String, String)>> {
    let variable = format!("GIT_AUTHOR_{}", what.to_uppercase());
    if let Some(value) = std::env::var(&variable).ok().filter(|v| !v.is_empty()) {
        return Ok(Some((value, variable)));
    }
    for key in [format!("author.{what}"), format!("user.{what}")] {
        if let Some(value) = value(dir, &key, None)? {
            return Ok(Some((value, key)));
        }
    }
    Ok(None)
}

/// What this repository's own config says of `key`, and where: a worktree
/// can have a config of its own, which goes before the one they share.
fn own(dir: &Path, key: &str) -> Result<Option<(String, &'static str)>> {
    // Without this, git takes `--worktree` for `--local`, or refuses it.
    let args = [
        "config",
        "--local",
        "--type=bool",
        "--get",
        "extensions.worktreeConfig",
    ];
    // Exit code 1: not set.
    let on = cli::run(dir, Access::Read, &args, None, &[1])?;
    if on.trim_ascii() == b"true"
        && let Some(value) = value(dir, key, Some("--worktree"))?
    {
        return Ok(Some((value, "--worktree")));
    }
    Ok(value(dir, key, Some("--local"))?.map(|value| (value, "--local")))
}

/// What's set for `key`, anywhere or in one of git's config files.
fn value(dir: &Path, key: &str, file: Option<&str>) -> Result<Option<String>> {
    let mut args = vec!["config"];
    args.extend(file);
    args.extend(["--get", key]);
    // Exit code 1: not set.
    let out = cli::run(dir, Access::Read, &args, None, &[1])?;
    let text = String::from_utf8_lossy(&out).trim().to_owned();
    Ok((!text.is_empty()).then_some(text))
}

/// Sets who commits in this repository are made as. An empty name or email
/// goes back to what's set for every repository.
pub fn set(dir: &Path, name: &str, email: &str) -> Result<()> {
    let (name, email) = (name.trim(), email.trim());
    for text in [name, email] {
        // Git drops these from a commit, or can't write the commit at all.
        if text.contains(['<', '>', '\n', '\r', '\0']) {
            bail!("a name or an email can't have < or > in it");
        }
    }
    for (key, text) in [("user.name", name), ("user.email", email)] {
        let file = own(dir, key)?.map_or("--local", |(_, file)| file);
        if text.is_empty() {
            // Exit code 5: it wasn't set.
            let args = ["config", file, "--unset-all", key];
            cli::run(dir, Access::Write, &args, None, &[5])?;
        } else {
            let args = ["config", file, "--replace-all", key, text];
            cli::write(dir, &args, None)?;
        }
    }
    for (what, text) in [("name", name), ("email", email)] {
        if let Some((value, by)) = used(dir, what)?
            && !text.is_empty()
            && value != text
        {
            bail!(
                "That was saved, but commits here still get the {what} \"{value}\": git's {by} \
                 setting says so, and goes before it."
            );
        }
    }
    Ok(())
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Signature {
    pub state: SignatureState,
    /// Who signed it, when the key is known.
    pub signer: Option<String>,
    /// The key it was signed with.
    pub key: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SignatureState {
    /// The signature matches, by a key the user trusts.
    Good,
    /// It matches, but nothing says the key belongs to who it claims.
    Untrusted,
    /// It matches, but it or its key has expired.
    Expired,
    /// The key has been revoked since.
    Revoked,
    /// It doesn't match the commit.
    Bad,
    /// An SSH signature that doesn't match the commit, or whose key has been
    /// revoked or isn't allowed to sign commits: git doesn't say which.
    Refused,
    /// It can't be checked here: the key isn't known, or the program that
    /// checks it isn't there or set up.
    Unchecked,
}

/// Checks the signature of commit `id`, which must have one. Runs the
/// program it was made for (GnuPG, ssh-keygen), so only for one commit at a
/// time.
pub fn signature(dir: &Path, id: &str) -> Result<Signature> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("{id} isn't a commit id");
    }
    let args = ["log", "-1", "--format=%G?%x1f%GT%x1f%GS%x1f%GK", id];
    let out = cli::read(dir, &args)?;
    let text = String::from_utf8_lossy(&out);
    let mut parts = text.trim_end_matches('\n').split('\x1f');
    let (letter, trust) = (parts.next(), parts.next());
    // Git has a good word for a key that's hardly trusted too, and only
    // `verify-commit` goes by what the user takes for enough.
    let trusted = || {
        matches!(trust, Some("fully" | "ultimate"))
            && cli::read(dir, &["verify-commit", id]).is_ok()
    };
    let state = match letter {
        Some("G") if trusted() => SignatureState::Good,
        Some("G") => SignatureState::Untrusted,
        Some("U") => SignatureState::Untrusted,
        Some("X" | "Y") => SignatureState::Expired,
        Some("R") => SignatureState::Revoked,
        Some("B") if by_ssh(dir, id) => SignatureState::Refused,
        Some("B") => SignatureState::Bad,
        // `E`, and `N` when git couldn't even start: without a list of
        // allowed signers, it takes an SSH signature for none.
        _ => SignatureState::Unchecked,
    };
    let mut some = || parts.next().filter(|s| !s.is_empty()).map(str::to_owned);
    Ok(Signature {
        state,
        signer: some(),
        key: some(),
    })
}

/// Whether commit `id` was signed with an SSH key.
fn by_ssh(dir: &Path, id: &str) -> bool {
    cli::read(dir, &["cat-file", "commit", id]).is_ok_and(|raw| {
        String::from_utf8_lossy(&raw)
            .lines()
            .take_while(|line| !line.is_empty())
            .any(|line| line.contains("-----BEGIN SSH SIGNATURE-----"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{git, temp_repo};

    #[test]
    fn sets_who_commits_are_made_as_here() {
        let dir = temp_repo("identity");
        set(&dir, " Bo Work ", "bo@work.example").unwrap();
        let now = read(&dir).unwrap();
        assert_eq!(now.name.as_deref(), Some("Bo Work"));
        assert_eq!(now.own_email.as_deref(), Some("bo@work.example"));
        assert!(set(&dir, "Bo <b@c>", "").is_err());
        set(&dir, "", "").unwrap();
        // Nothing to take out the second time.
        set(&dir, "", "").unwrap();
        let now = read(&dir).unwrap();
        assert_eq!((now.own_name, now.own_email), (None, None));
    }

    #[cfg(unix)]
    #[test]
    fn checks_an_ssh_signature() {
        use crate::git::repo;
        use crate::git::test_support::commit;
        let dir = temp_repo("signature");
        commit(&dir, "a.txt", "a\n", "plain", 1);
        let key = dir.join(".git/key");
        let made = std::process::Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-C", "ana", "-f"])
            .arg(&key)
            .status();
        // Not everywhere has it, or a git that signs with it.
        if !made.is_ok_and(|s| s.success()) {
            return;
        }
        let plain = git(&dir, &["rev-parse", "HEAD"]);
        assert!(!repo::commit_details(&dir, &plain).unwrap().signed);

        git(&dir, &["config", "gpg.format", "ssh"]);
        git(&dir, &["config", "user.signingKey", key.to_str().unwrap()]);
        git(
            &dir,
            &["commit", "-q", "--allow-empty", "-S", "-m", "signed"],
        );
        let id = git(&dir, &["rev-parse", "HEAD"]);
        assert!(repo::commit_details(&dir, &id).unwrap().signed);
        assert_eq!(
            signature(&dir, &id).unwrap().state,
            SignatureState::Unchecked
        );

        let public = std::fs::read_to_string(key.with_extension("pub")).unwrap();
        let allowed = dir.join(".git/allowed");
        std::fs::write(&allowed, format!("ana@example.com {public}")).unwrap();
        let allowed = allowed.to_str().unwrap();
        git(&dir, &["config", "gpg.ssh.allowedSignersFile", allowed]);
        let good = signature(&dir, &id).unwrap();
        assert_eq!(good.state, SignatureState::Good);
        assert_eq!(good.signer.as_deref(), Some("ana@example.com"));
        assert!(signature(&dir, "--all").is_err());

        // Not what was signed, or so it may be: the key is no longer good.
        let revoked = dir.join(".git/revoked");
        std::fs::write(&revoked, &public).unwrap();
        let revoked = revoked.to_str().unwrap();
        git(&dir, &["config", "gpg.ssh.revocationFile", revoked]);
        assert_eq!(signature(&dir, &id).unwrap().state, SignatureState::Refused);
    }

    #[test]
    fn says_what_goes_before_the_name_that_was_set() {
        let dir = temp_repo("identity-author");
        git(&dir, &["config", "author.email", "other@example.com"]);
        assert_eq!(
            read(&dir).unwrap().email.as_deref(),
            Some("other@example.com")
        );
        let error = set(&dir, "Bo", "bo@example.com").unwrap_err().to_string();
        assert!(error.contains("author.email"), "{error}");
        assert_eq!(
            read(&dir).unwrap().own_email.as_deref(),
            Some("bo@example.com")
        );
    }

    #[test]
    fn sets_it_where_a_worktree_has_its_own() {
        let dir = temp_repo("identity-worktree");
        git(&dir, &["config", "extensions.worktreeConfig", "yes"]);
        git(
            &dir,
            &["config", "--worktree", "user.email", "a@example.com"],
        );
        set(&dir, "", "b@example.com").unwrap();
        assert_eq!(read(&dir).unwrap().email.as_deref(), Some("b@example.com"));
        let shared = std::fs::read_to_string(dir.join(".git/config")).unwrap();
        assert!(!shared.contains("b@example.com"), "{shared}");
    }
}
