//! Repository states that are easy to forget: a detached HEAD, no commits
//! yet, submodules, linked worktrees, a merge or rebase stopped halfway, odd
//! file names, and CRLF line endings. Each test drives the same functions the
//! app's commands call.

use std::fs;
use std::path::Path;

use super::branch::{self, CheckoutTarget};
use super::conflict::{self, Region};
use super::diff::{self, DiffSource, HunkPick, LineKind};
use super::merge::{self, OperationKind, Step as OperationStep};
use super::remote::{self, PullMode};
use super::repo;
use super::status::{self, ChangeKind};
use super::test_support::{bare_remote, clone_of, commit, git, git_at, temp_repo};
use super::{cli, history, index, stash, undo};

fn head(dir: &Path) -> String {
    git(dir, &["rev-parse", "HEAD"])
}

fn pick_all(d: &diff::FileDiff) -> Vec<HunkPick> {
    d.hunks
        .iter()
        .map(|h| HunkPick {
            id: h.id.clone(),
            lines: None,
        })
        .collect()
}

// ---------- Detached HEAD ----------

#[test]
fn detached_head_on_a_commit_no_branch_has() {
    let dir = temp_repo("edge-detached");
    commit(&dir, "a.txt", "1\n", "first", 1_000);
    commit(&dir, "a.txt", "2\n", "second", 2_000);
    git(&dir, &["checkout", "-q", "--detach", "HEAD~1"]);
    commit(&dir, "b.txt", "b\n", "only reachable from HEAD", 3_000);
    let detached = head(&dir);

    let snap = repo::load(&dir).unwrap();
    assert_eq!(snap.head_branch, None);
    assert_eq!(snap.head_id.as_deref(), Some(detached.as_str()));
    assert!(snap.commits.iter().any(|c| c.id == detached));
    assert_eq!(snap.commits.len(), 3);

    let st = status::read(&dir).unwrap();
    assert_eq!(st.head_branch, None);
    assert_eq!(st.head_id.as_deref(), Some(detached.as_str()));

    // Commits still work on a detached HEAD.
    fs::write(dir.join("c.txt"), "c\n").unwrap();
    index::stage_all(&dir).unwrap();
    index::commit(&dir, "detached commit", false, None).unwrap();
    assert_eq!(git(&dir, &["log", "-1", "--format=%s"]), "detached commit");

    // Pull and push need a branch, and say so.
    let err = remote::pull(&dir, PullMode::Default).unwrap_err();
    assert!(err.to_string().contains("detached"), "{err}");
    let err = remote::push(&dir, false, None).unwrap_err();
    assert!(err.to_string().to_lowercase().contains("detached"), "{err}");

    // A branch can be made from where HEAD is, and checked out.
    branch::create(&dir, "rescued", None, true).unwrap();
    assert_eq!(
        status::read(&dir).unwrap().head_branch.as_deref(),
        Some("rescued")
    );
    let _ = fs::remove_dir_all(&dir);
}

// ---------- No commits yet ----------

#[test]
fn a_repository_with_no_commits() {
    let dir = temp_repo("edge-unborn");
    fs::write(dir.join("first.txt"), "hello\n").unwrap();

    let snap = repo::load(&dir).unwrap();
    assert!(snap.commits.is_empty());
    assert_eq!(snap.head_id, None);
    assert_eq!(snap.head_branch.as_deref(), Some("main"));

    let st = status::read(&dir).unwrap();
    assert_eq!(st.head_id, None);
    assert_eq!(st.unstaged[0].status, ChangeKind::Untracked);

    let d = diff::working_file(&dir, "first.txt", None, DiffSource::Untracked).unwrap();
    assert_eq!(d.hunks[0].lines[0].text, "hello");

    index::stage_all(&dir).unwrap();
    let d = diff::working_file(&dir, "first.txt", None, DiffSource::Staged).unwrap();
    assert_eq!(d.hunks[0].lines[0].kind, LineKind::Add);

    // Nothing to branch from or push yet: git's own refusal comes through.
    assert!(branch::create(&dir, "topic", None, false).is_err());
    let server = bare_remote("edge-unborn-server");
    git(&dir, &["remote", "add", "origin", server.to_str().unwrap()]);
    assert!(remote::push(&dir, false, None).is_err());

    index::commit(&dir, "root commit", false, None).unwrap();
    let snap = repo::load(&dir).unwrap();
    assert_eq!(snap.commits.len(), 1);
    let details = repo::commit_details(&dir, &snap.commits[0].id).unwrap();
    assert_eq!(details.parents.len(), 0);
    assert_eq!(details.files.unwrap()[0].path, "first.txt");

    // The first push sets up tracking.
    remote::push(&dir, false, None).unwrap();
    assert_eq!(
        status::read(&dir).unwrap().upstream.as_deref(),
        Some("origin/main")
    );
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&server);
}

// ---------- Submodules ----------

/// A repository with `lib` as a submodule, both committed.
fn with_submodule(name: &str) -> (std::path::PathBuf, std::path::PathBuf) {
    let lib = temp_repo(&format!("{name}-lib"));
    commit(&lib, "lib.txt", "v1\n", "lib v1", 1_000);
    let dir = temp_repo(name);
    commit(&dir, "app.txt", "app\n", "app", 1_000);
    // Local paths as submodule URLs need the file protocol allowed.
    git(
        &dir,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            lib.to_str().unwrap(),
            "lib",
        ],
    );
    git_at(&dir, &["commit", "-q", "-m", "add lib"], Some(2_000));
    (dir, lib)
}

#[test]
fn submodules_show_as_changes_but_are_not_diffed_as_text() {
    let (dir, lib) = with_submodule("edge-submodule");

    let snap = repo::load(&dir).unwrap();
    assert_eq!(snap.commits.len(), 2);
    let details = repo::commit_details(&dir, &snap.commits[0].id).unwrap();
    let mut files: Vec<_> = details.files.unwrap().into_iter().map(|f| f.path).collect();
    files.sort();
    assert_eq!(files, [".gitmodules", "lib"]);
    // The submodule entry in a commit diffs as a commit id change, not file text.
    let d = diff::commit_file(&dir, &snap.commits[0].id, "lib", None, false).unwrap();
    assert!(!d.line_ops);

    assert!(status::read(&dir).unwrap().is_clean());

    // A new commit checked out inside the submodule is a change to `lib`.
    let inner = dir.join("lib");
    for (key, value) in [("user.name", "Ana"), ("user.email", "ana@example.com")] {
        git(&inner, &["config", key, value]);
    }
    commit(&inner, "lib.txt", "v2\n", "lib v2", 3_000);
    let st = status::read(&dir).unwrap();
    assert_eq!(st.unstaged.len(), 1);
    assert_eq!(st.unstaged[0].path, "lib");
    // Even when the user's config asks for a log of the submodule's commits.
    git(&dir, &["config", "diff.submodule", "log"]);
    let d = diff::working_file(&dir, "lib", None, DiffSource::Unstaged).unwrap();
    assert!(!d.line_ops, "a submodule can only be staged whole");
    let moved = d.submodule.as_ref().unwrap();
    assert_eq!(moved.new.as_deref(), Some(head(&inner).as_str()));
    assert!(moved.old.is_some() && moved.old != moved.new && !moved.dirty);
    assert!(
        d.hunks[0]
            .lines
            .iter()
            .any(|l| l.text.starts_with("Subproject commit"))
    );

    // Staging and committing the new pointer works like any file.
    index::stage_paths(&dir, &["lib".into()]).unwrap();
    index::commit(&dir, "bump lib", false, None).unwrap();
    assert!(status::read(&dir).unwrap().is_clean());

    // Opening the submodule itself shows its own history.
    let inner_snap = repo::load(&inner).unwrap();
    assert_eq!(
        inner_snap.path,
        inner.canonicalize().unwrap().display().to_string()
    );
    assert_eq!(inner_snap.commits.len(), 2);
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&lib);
}

#[test]
fn discarding_a_submodule_change_is_refused() {
    let (dir, lib) = with_submodule("edge-submodule-discard");
    let inner = dir.join("lib");
    for (key, value) in [("user.name", "Ana"), ("user.email", "ana@example.com")] {
        git(&inner, &["config", key, value]);
    }
    commit(&inner, "lib.txt", "v2\n", "lib v2", 3_000);
    fs::write(dir.join("app.txt"), "edited\n").unwrap();

    // Refused as a whole, before any other file is touched.
    let err = index::discard_paths(&dir, &["app.txt".into(), "lib".into()])
        .unwrap_err()
        .to_string();
    assert!(err.contains("lib is a submodule"), "{err}");
    assert_eq!(fs::read_to_string(dir.join("app.txt")).unwrap(), "edited\n");
    assert_eq!(fs::read_to_string(inner.join("lib.txt")).unwrap(), "v2\n");
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&lib);
}

#[test]
fn stashing_only_a_moved_submodule_is_refused() {
    let (dir, lib) = with_submodule("edge-submodule-stash");
    let inner = dir.join("lib");
    for (key, value) in [("user.name", "Ana"), ("user.email", "ana@example.com")] {
        git(&inner, &["config", key, value]);
    }
    commit(&inner, "lib.txt", "v2\n", "lib v2", 3_000);
    assert_eq!(status::read(&dir).unwrap().unstaged.len(), 1);

    // Git would succeed and save nothing.
    let err = stash::push(&dir, "", true).unwrap_err().to_string();
    assert!(err.contains("submodule"), "{err}");
    assert!(repo::load(&dir).unwrap().stashes.is_empty());

    // With a file change too, the file is stashed.
    fs::write(dir.join("app.txt"), "edited\n").unwrap();
    stash::push(&dir, "", true).unwrap();
    assert_eq!(fs::read_to_string(dir.join("app.txt")).unwrap(), "app\n");
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&lib);
}

#[test]
fn an_uninitialized_submodule_does_not_break_loading() {
    let (dir, lib) = with_submodule("edge-submodule-clone");
    let parent = dir.parent().unwrap();
    let copy = parent.join(format!(
        "nachogit-test-edge-submodule-copy-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&copy);
    git(
        parent,
        &["clone", "-q", dir.to_str().unwrap(), copy.to_str().unwrap()],
    );
    // `lib` is an empty directory: the submodule was never initialized.
    assert!(copy.join("lib").is_dir());
    let snap = repo::load(&copy).unwrap();
    assert_eq!(snap.commits.len(), 2);
    assert!(status::read(&copy).unwrap().is_clean());
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&lib);
    let _ = fs::remove_dir_all(&copy);
}

// ---------- Linked worktrees ----------

#[test]
fn linked_worktrees() {
    let dir = temp_repo("edge-worktree");
    commit(&dir, "a.txt", "1\n", "first", 1_000);
    let wt = dir.with_file_name(format!(
        "{}-linked",
        dir.file_name().unwrap().to_string_lossy()
    ));
    let _ = fs::remove_dir_all(&wt);
    git(
        &dir,
        &["worktree", "add", "-q", "-b", "side", wt.to_str().unwrap()],
    );

    // The worktree opens as itself, on its own branch.
    let wt_path = wt.canonicalize().unwrap().display().to_string();
    let snap = repo::load(&wt).unwrap();
    assert_eq!(snap.path, wt_path);
    assert_eq!(snap.head_branch.as_deref(), Some("side"));
    // Opening from a folder inside it finds its top.
    fs::create_dir_all(wt.join("sub")).unwrap();
    assert_eq!(repo::load(&wt.join("sub")).unwrap().path, wt_path);

    // Status, staging and commits stay in the worktree.
    fs::write(wt.join("a.txt"), "2\n").unwrap();
    assert!(status::read(&dir).unwrap().is_clean());
    let st = status::read(&wt).unwrap();
    assert_eq!(st.unstaged[0].path, "a.txt");
    let d = diff::working_file(&wt, "a.txt", None, DiffSource::Unstaged).unwrap();
    diff::apply_picks(&wt, "a.txt", DiffSource::Unstaged, &pick_all(&d)).unwrap();
    index::commit(&wt, "on side", false, None).unwrap();

    // The main checkout sees the new commit on `side`.
    let snap = repo::load(&dir).unwrap();
    let side = snap.refs.iter().find(|r| r.short == "side").unwrap();
    assert_eq!(side.target, head(&wt));

    // A branch checked out in another worktree can't be checked out here,
    // and git says where it is.
    let err = branch::checkout(
        &dir,
        &CheckoutTarget::Local {
            name: "side".into(),
        },
    )
    .unwrap_err();
    // Newer git says "already used by worktree", older "already checked out".
    let err = err.to_string();
    assert!(
        err.contains("worktree") || err.contains("checked out"),
        "{err}"
    );
    let _ = fs::remove_dir_all(&wt);
    let _ = fs::remove_dir_all(&dir);
}

// ---------- A merge or rebase in progress ----------

/// `main` and `topic` both change line 1 of a.txt.
fn diverged(name: &str) -> std::path::PathBuf {
    let dir = temp_repo(name);
    commit(&dir, "a.txt", "base\n", "base", 1_000);
    git(&dir, &["checkout", "-q", "-b", "topic"]);
    commit(&dir, "a.txt", "topic\n", "topic change", 2_000);
    commit(&dir, "t.txt", "t\n", "topic file", 2_500);
    git(&dir, &["checkout", "-q", "main"]);
    commit(&dir, "a.txt", "main\n", "main change", 3_000);
    dir
}

#[test]
fn a_merge_stopped_on_a_conflict() {
    let dir = diverged("edge-merge");
    cli::run(
        &dir,
        cli::Access::Write,
        &["merge", "-q", "topic"],
        None,
        &[1],
    )
    .unwrap();
    assert!(dir.join(".git/MERGE_HEAD").exists());

    let snap = repo::load(&dir).unwrap();
    assert_eq!(snap.head_branch.as_deref(), Some("main"));
    let st = status::read(&dir).unwrap();
    assert_eq!(st.conflicted.len(), 1);
    assert_eq!(st.conflicted[0].path, "a.txt");
    // The file merged cleanly is staged.
    assert_eq!(st.staged[0].path, "t.txt");

    // Resolving and committing finishes the merge with two parents.
    fs::write(dir.join("a.txt"), "both\n").unwrap();
    index::stage_paths(&dir, &["a.txt".into()]).unwrap();
    index::commit(&dir, "merge topic", false, None).unwrap();
    assert!(!dir.join(".git/MERGE_HEAD").exists());
    let details = repo::commit_details(&dir, &head(&dir)).unwrap();
    assert_eq!(details.parents.len(), 2);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn a_rebase_stopped_on_a_conflict() {
    let dir = diverged("edge-rebase");
    git(&dir, &["checkout", "-q", "topic"]);
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&dir)
        .args(["rebase", "main"])
        .env("GIT_EDITOR", "true")
        .output()
        .unwrap();
    assert!(
        !out.status.success(),
        "the rebase should stop on a conflict"
    );
    assert!(dir.join(".git/rebase-merge").exists());

    // Mid-rebase HEAD is detached on main's tip; the view still loads.
    let snap = repo::load(&dir).unwrap();
    assert_eq!(snap.head_branch, None);
    let st = status::read(&dir).unwrap();
    assert_eq!(st.head_branch, None);
    assert_eq!(st.conflicted[0].path, "a.txt");
    let d = diff::working_file(&dir, "a.txt", None, DiffSource::Unstaged).unwrap();
    assert!(d.conflict);

    // Pulling now would make things worse; it's refused.
    assert!(remote::pull(&dir, PullMode::Default).is_err());
    let _ = std::process::Command::new("git")
        .arg("-C")
        .arg(&dir)
        .args(["rebase", "--abort"])
        .output();
    assert_eq!(
        status::read(&dir).unwrap().head_branch.as_deref(),
        Some("topic")
    );
    let _ = fs::remove_dir_all(&dir);
}

// ---------- Resolving conflicts in the app ----------

/// The text a conflict editor would save: each conflict resolved with `pick`.
fn resolved(
    file: &conflict::ConflictFile,
    pick: impl Fn(&[String], &[String]) -> Vec<String>,
) -> String {
    let mut lines = Vec::new();
    for region in file.regions.as_ref().expect("the file can be edited") {
        match region {
            Region::Common { lines: l } | Region::Merged { lines: l, .. } => {
                lines.extend(l.iter().cloned());
            }
            Region::Conflict { ours, theirs, .. } => lines.extend(pick(ours, theirs)),
        }
    }
    let eol = if file.crlf { "\r\n" } else { "\n" };
    let mut text = lines.join(eol);
    if file.final_newline {
        text.push_str(eol);
    }
    text
}

#[test]
fn a_rebase_conflict_resolved_in_the_app_then_continued() {
    let dir = diverged("edge-resolve-rebase");
    let out = merge::rebase(&dir, "topic", "refs/heads/main").unwrap();
    assert!(matches!(out, merge::Outcome::Conflicts { .. }), "{out:?}");

    let file = conflict::read(&dir, "a.txt").unwrap();
    // Mid-rebase, ours is the branch being rebased onto and theirs the
    // commit being replayed.
    let Some(
        [
            Region::Conflict {
                ours,
                theirs,
                theirs_label,
                ..
            },
        ],
    ) = file.regions.as_deref()
    else {
        panic!("one conflict: {:?}", file.regions);
    };
    assert_eq!(
        (ours.as_slice(), theirs.as_slice()),
        (&["main".to_owned()][..], &["topic".to_owned()][..])
    );
    assert!(theirs_label.contains("topic change"), "{theirs_label}");

    // Both, ours first.
    let text = resolved(&file, |o, t| [o, t].concat());
    conflict::resolve(&dir, "a.txt", &text, &file.fingerprint).unwrap();
    assert!(status::read(&dir).unwrap().conflicted.is_empty());
    merge::resolve(&dir, OperationKind::Rebase, OperationStep::Continue).unwrap();
    assert!(merge::in_progress(&dir).unwrap().is_none());
    assert_eq!(git(&dir, &["show", "topic~1:a.txt"]), "main\ntopic");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn a_diff3_conflict_in_a_crlf_file_with_an_odd_name() {
    let dir = temp_repo("edge-resolve-diff3");
    git(&dir, &["config", "merge.conflictStyle", "diff3"]);
    let name = "dossier é/ça va.txt";
    fs::create_dir_all(dir.join("dossier é")).unwrap();
    commit(&dir, name, "one\r\ntwo\r\nthree\r\n", "base", 1_000);
    git(&dir, &["checkout", "-q", "-b", "topic"]);
    commit(&dir, name, "one\r\nTWO\r\nthree\r\n", "topic", 2_000);
    git(&dir, &["checkout", "-q", "main"]);
    commit(&dir, name, "one\r\n2\r\nthree\r\n", "main", 3_000);
    let out = merge::merge(&dir, "refs/heads/topic", "main", false).unwrap();
    assert!(matches!(out, merge::Outcome::Conflicts { .. }), "{out:?}");

    let file = conflict::read(&dir, name).unwrap();
    assert!(file.crlf && file.final_newline);
    let regions = file.regions.clone().unwrap();
    assert!(
        regions.iter().any(|r| matches!(r,
            Region::Conflict { base: Some(base), .. } if base == &["two".to_owned()])),
        "{regions:?}"
    );

    let text = resolved(&file, |_, t| t.to_vec());
    conflict::resolve(&dir, name, &text, &file.fingerprint).unwrap();
    // Written back with the file's own CRLF endings.
    assert_eq!(
        fs::read(dir.join(name)).unwrap(),
        b"one\r\nTWO\r\nthree\r\n"
    );
    merge::resolve(&dir, OperationKind::Merge, OperationStep::Continue).unwrap();
    assert!(status::read(&dir).unwrap().is_clean());
    let _ = fs::remove_dir_all(&dir);
}

// ---------- File names ----------

#[test]
fn paths_with_spaces_and_non_ascii_characters() {
    let dir = temp_repo("edge-names");
    let names = [
        "with space.txt",
        "naïve café.txt",
        "日本語/ファイル.txt",
        "emoji 🌮.txt",
        "tab\there.txt",
        "quote\"d.txt",
    ];
    for name in &names[..3] {
        if let Some(parent) = Path::new(name).parent() {
            fs::create_dir_all(dir.join(parent)).unwrap();
        }
        fs::write(dir.join(name), "one\ntwo\n").unwrap();
    }
    git(&dir, &["add", "-A"]);
    git_at(&dir, &["commit", "-q", "-m", "names"], Some(1_000));
    // Names some file systems refuse (a tab and a quote on Windows).
    let mut written: Vec<&str> = names[..3].to_vec();
    for name in &names[3..] {
        if fs::write(dir.join(name), "one\ntwo\n").is_ok() {
            written.push(name);
        }
    }

    // New files show up under their real names.
    let st = status::read(&dir).unwrap();
    let untracked: Vec<_> = st.unstaged.iter().map(|e| e.path.as_str()).collect();
    for name in &written[3..] {
        assert!(untracked.contains(name), "{name} in {untracked:?}");
    }

    // Each can be changed, diffed, staged by line and committed.
    for name in &written {
        fs::write(dir.join(name), "one\nTWO\n").unwrap();
    }
    for name in &written {
        let source = if names[..3].contains(name) {
            DiffSource::Unstaged
        } else {
            DiffSource::Untracked
        };
        let d = diff::working_file(&dir, name, None, source).unwrap();
        assert!(!d.hunks.is_empty(), "{name}");
        if source == DiffSource::Unstaged {
            diff::apply_picks(&dir, name, source, &pick_all(&d)).unwrap();
        } else {
            index::stage_paths(&dir, &[name.to_string()]).unwrap();
        }
    }
    let st = status::read(&dir).unwrap();
    assert!(st.unstaged.is_empty(), "{:?}", st.unstaged);
    assert_eq!(st.staged.len(), written.len());
    index::commit(&dir, "édité 🌮", false, None).unwrap();

    let snap = repo::load(&dir).unwrap();
    assert_eq!(snap.commits[0].summary, "édité 🌮");
    let details = repo::commit_details(&dir, &snap.commits[0].id).unwrap();
    let mut files: Vec<_> = details.files.unwrap().into_iter().map(|f| f.path).collect();
    files.sort();
    let mut expected: Vec<_> = written.iter().map(|s| s.to_string()).collect();
    expected.sort();
    assert_eq!(files, expected);
    for name in &written {
        let d = diff::commit_file(&dir, &snap.commits[0].id, name, None, false).unwrap();
        assert!(!d.hunks.is_empty(), "{name}");
    }

    // A rename to a non-ASCII name is detected as one.
    git(&dir, &["mv", "with space.txt", "renamed é.txt"]);
    let st = status::read(&dir).unwrap();
    assert_eq!(st.staged[0].status, ChangeKind::Renamed);
    assert_eq!(st.staged[0].path, "renamed é.txt");
    assert_eq!(st.staged[0].old_path.as_deref(), Some("with space.txt"));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn branch_names_with_non_ascii_characters() {
    let server = bare_remote("edge-branch-names-server");
    let dir = clone_of(&server, "edge-branch-names");
    commit(&dir, "a.txt", "1\n", "first", 1_000);
    remote::push(&dir, false, None).unwrap();
    branch::create(&dir, "feature/café-ñ", None, true).unwrap();
    commit(&dir, "a.txt", "2\n", "second", 2_000);
    remote::push(&dir, false, None).unwrap();

    let st = status::read(&dir).unwrap();
    assert_eq!(st.head_branch.as_deref(), Some("feature/café-ñ"));
    assert_eq!(st.upstream.as_deref(), Some("origin/feature/café-ñ"));
    let snap = repo::load(&dir).unwrap();
    assert!(snap.refs.iter().any(|r| r.short == "origin/feature/café-ñ"));
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&server);
}

// ---------- Line endings ----------

#[test]
fn crlf_files_stage_by_line_without_changing_their_endings() {
    // A file committed with CRLF endings, no conversion.
    let dir = temp_repo("edge-crlf");
    let base = "one\r\ntwo\r\nthree\r\nfour\r\n";
    commit(&dir, "w.txt", base, "crlf", 1_000);
    fs::write(dir.join("w.txt"), "one\r\nTWO\r\nthree\r\nFOUR\r\n").unwrap();

    let d = diff::working_file(&dir, "w.txt", None, DiffSource::Unstaged).unwrap();
    assert!(d.line_ops);
    // The line text shown has no stray carriage return.
    let added: Vec<_> = d
        .hunks
        .iter()
        .flat_map(|h| &h.lines)
        .filter(|l| l.kind == LineKind::Add)
        .map(|l| l.text.trim_end_matches('\r'))
        .collect();
    assert_eq!(added, ["TWO", "FOUR"]);

    // Stage only the "TWO" line pair.
    let hunk = &d.hunks[0];
    let picked: Vec<usize> = hunk
        .lines
        .iter()
        .enumerate()
        .filter(|(_, l)| l.text.trim_end_matches('\r').eq_ignore_ascii_case("two"))
        .map(|(i, _)| i)
        .collect();
    assert_eq!(picked.len(), 2);
    let pick = HunkPick {
        id: hunk.id.clone(),
        lines: Some(picked),
    };
    diff::apply_picks(&dir, "w.txt", DiffSource::Unstaged, &[pick]).unwrap();
    let staged = git(&dir, &["cat-file", "blob", ":w.txt"]) + "\r\n";
    assert_eq!(staged, "one\r\nTWO\r\nthree\r\nfour\r\n");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn autocrlf_checkouts_stage_by_line() {
    // core.autocrlf=true, as on most Windows machines: LF in the repository,
    // CRLF on disk.
    let dir = temp_repo("edge-autocrlf");
    commit(&dir, "w.txt", "one\ntwo\nthree\n", "lf", 1_000);
    git(&dir, &["config", "core.autocrlf", "true"]);
    fs::remove_file(dir.join("w.txt")).unwrap();
    git(&dir, &["checkout", "--", "w.txt"]);
    assert_eq!(
        fs::read_to_string(dir.join("w.txt")).unwrap(),
        "one\r\ntwo\r\nthree\r\n"
    );
    // Converting endings alone is no change.
    assert!(status::read(&dir).unwrap().is_clean());

    fs::write(dir.join("w.txt"), "one\r\nTWO\r\nthree\r\nfour\r\n").unwrap();
    let d = diff::working_file(&dir, "w.txt", None, DiffSource::Unstaged).unwrap();
    let hunk = &d.hunks[0];
    let picked: Vec<usize> = hunk
        .lines
        .iter()
        .enumerate()
        .filter(|(_, l)| l.text.trim_end_matches('\r').eq_ignore_ascii_case("two"))
        .map(|(i, _)| i)
        .collect();
    let pick = HunkPick {
        id: hunk.id.clone(),
        lines: Some(picked),
    };
    diff::apply_picks(&dir, "w.txt", DiffSource::Unstaged, &[pick]).unwrap();
    // The repository keeps LF.
    let staged = git(&dir, &["cat-file", "blob", ":w.txt"]) + "\n";
    assert_eq!(staged, "one\nTWO\nthree\n");
    let st = status::read(&dir).unwrap();
    assert_eq!(st.staged.len(), 1);
    assert_eq!(st.unstaged.len(), 1);
    let _ = fs::remove_dir_all(&dir);
}

// ---------- Undo and redo ----------

#[test]
fn undo_a_commit_on_a_detached_head() {
    let dir = temp_repo("edge-undo-detached");
    commit(&dir, "a.txt", "1\n", "first", 1_000);
    git(&dir, &["checkout", "-q", "--detach"]);
    let base = head(&dir);
    fs::write(dir.join("a.txt"), "2\n").unwrap();
    index::stage_all(&dir).unwrap();
    let step = undo::commit(&dir, "detached", false, None)
        .unwrap()
        .unwrap();
    let made = head(&dir);

    undo::undo(&dir, &step, false).unwrap();
    assert_eq!(head(&dir), base);
    assert_eq!(git(&dir, &["branch", "--show-current"]), "");
    // main didn't move along with HEAD.
    assert_eq!(git(&dir, &["rev-parse", "main"]), base);
    undo::redo(&dir, &step, false).unwrap();
    assert_eq!(head(&dir), made);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn undo_waits_for_a_merge_in_progress() {
    let dir = diverged("edge-undo-merge");
    fs::write(dir.join("m.txt"), "m\n").unwrap();
    index::stage_all(&dir).unwrap();
    let step = undo::commit(&dir, "before merging", false, None)
        .unwrap()
        .unwrap();
    let before = head(&dir);
    cli::run(
        &dir,
        cli::Access::Write,
        &["merge", "-q", "topic"],
        None,
        &[1],
    )
    .unwrap();

    // Not stale, so the step stays on the stack for after the merge.
    let err = undo::undo(&dir, &step, false).unwrap_err().to_string();
    assert!(err.contains("a merge is in progress"), "{err}");
    assert!(!err.starts_with(undo::STALE), "{err}");
    assert_eq!(head(&dir), before);
    assert!(dir.join(".git/MERGE_HEAD").exists());

    // The commit that ends the merge isn't undoable: going back would lose
    // the merge in progress.
    fs::write(dir.join("a.txt"), "both\n").unwrap();
    index::stage_paths(&dir, &["a.txt".into()]).unwrap();
    assert_eq!(
        undo::commit(&dir, "merge topic", false, None).unwrap(),
        None
    );
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn redo_after_git_pruned_the_commit() {
    let dir = temp_repo("edge-undo-pruned");
    commit(&dir, "a.txt", "1\n", "first", 1_000);
    fs::write(dir.join("a.txt"), "2\n").unwrap();
    index::stage_all(&dir).unwrap();
    let step = undo::commit(&dir, "second", false, None).unwrap().unwrap();
    undo::undo(&dir, &step, false).unwrap();
    // What a gc does once the reflog entries have expired.
    git(&dir, &["reflog", "expire", "--expire=now", "--all"]);
    git(&dir, &["gc", "-q", "--prune=now"]);

    let err = undo::redo(&dir, &step, false).unwrap_err().to_string();
    assert!(err.contains("no longer in the repository"), "{err}");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn undo_in_a_linked_worktree() {
    let dir = temp_repo("edge-undo-worktree");
    commit(&dir, "a.txt", "1\n", "first", 1_000);
    let wt = dir.with_file_name(format!(
        "{}-linked",
        dir.file_name().unwrap().to_string_lossy()
    ));
    let _ = fs::remove_dir_all(&wt);
    git(
        &dir,
        &["worktree", "add", "-q", "-b", "side", wt.to_str().unwrap()],
    );

    // A commit in the worktree is undone there, leaving the main checkout be.
    fs::write(wt.join("a.txt"), "2\n").unwrap();
    index::stage_all(&wt).unwrap();
    let step = undo::commit(&wt, "on side", false, None).unwrap().unwrap();
    undo::undo(&wt, &step, false).unwrap();
    assert_eq!(head(&wt), head(&dir));
    assert_eq!(git(&wt, &["branch", "--show-current"]), "side");

    // Undoing a branch's creation refuses while another worktree has it out.
    let step = undo::create_branch(&dir, "shared", None, false)
        .unwrap()
        .unwrap();
    git(&wt, &["switch", "-q", "shared"]);
    let err = undo::undo(&dir, &step, false).unwrap_err().to_string();
    assert!(err.starts_with(undo::STALE), "{err}");
    assert!(err.contains("checked out in"), "{err}");
    assert_eq!(
        git(&dir, &["rev-parse", "shared"]),
        head(&dir),
        "the branch is still there"
    );
    let _ = fs::remove_dir_all(&wt);
    let _ = fs::remove_dir_all(&dir);
}

// ---------- File history and blame ----------

#[test]
fn history_and_blame_of_an_odd_name_in_a_crlf_file() {
    let dir = temp_repo("edge-history-odd");
    fs::create_dir_all(dir.join("dossier é")).unwrap();
    let old = "dossier é/ça va.txt";
    commit(&dir, old, "un\r\ndeux\r\n", "one", 1_000);
    // `[a]` would match "a" as a pattern; Windows allows it in names, unlike `*`.
    let new = "dossier é/[a] tous.txt";
    git(&dir, &["mv", old, new]);
    git(&dir, &["commit", "-q", "-m", "rename"]);
    commit(&dir, new, "un\r\nDEUX\r\n", "two", 3_000);

    // The name is taken literally, not as a pattern matching this file.
    commit(&dir, "dossier é/a tous.txt", "other\n", "other", 4_000);
    let h = history::file_history(&dir, new).unwrap();
    let got: Vec<_> = h
        .entries
        .iter()
        .map(|e| (e.summary.as_str(), e.path.as_str()))
        .collect();
    assert_eq!(got, [("two", new), ("rename", new), ("one", old)]);

    let b = history::blame(&dir, new, None).unwrap();
    let got: Vec<_> = b
        .lines
        .iter()
        .map(|l| (l.text.as_str(), b.commits[l.commit].summary.as_str()))
        .collect();
    // Line breaks are left off, CR and all.
    assert_eq!(got, [("un", "one"), ("DEUX", "two")]);

    // Blame a version from the history by the name it had then.
    let first = &h.entries[2];
    let b = history::blame(&dir, &first.path, Some(&first.id)).unwrap();
    assert_eq!(b.lines.len(), 2);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn history_and_blame_in_a_repository_with_no_commits() {
    let dir = temp_repo("edge-history-unborn");
    fs::write(dir.join("f.txt"), "x\n").unwrap();
    assert!(
        history::file_history(&dir, "f.txt")
            .unwrap()
            .entries
            .is_empty()
    );
    assert!(history::blame(&dir, "f.txt", None).is_err());
    let _ = fs::remove_dir_all(&dir);
}
