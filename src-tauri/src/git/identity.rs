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
        name: value(dir, "user.name", false)?,
        email: value(dir, "user.email", false)?,
        own_name: value(dir, "user.name", true)?,
        own_email: value(dir, "user.email", true)?,
    })
}

fn value(dir: &Path, key: &str, own: bool) -> Result<Option<String>> {
    let mut args = vec!["config"];
    if own {
        args.push("--local");
    }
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
        if text.is_empty() {
            // Exit code 5: it wasn't set.
            let args = ["config", "--local", "--unset-all", key];
            cli::run(dir, Access::Write, &args, None, &[5])?;
        } else {
            let args = ["config", "--local", "--replace-all", key, text];
            cli::write(dir, &args, None)?;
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
    let args = ["log", "-1", "--format=%G?%x1f%GS%x1f%GK", id];
    let out = cli::read(dir, &args)?;
    let text = String::from_utf8_lossy(&out);
    let mut parts = text.trim_end_matches('\n').split('\x1f');
    let state = match parts.next() {
        Some("G") => SignatureState::Good,
        Some("U") => SignatureState::Untrusted,
        Some("X" | "Y") => SignatureState::Expired,
        Some("R") => SignatureState::Revoked,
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::repo;
    use crate::git::test_support::{commit, git, temp_repo};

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
    }
}
