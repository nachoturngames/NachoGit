//! Git engine. Reads mostly go through gitoxide; changes go through the `git` CLI.

mod align;
pub mod bisect;
pub mod branch;
pub mod cli;
pub mod clone;
pub mod compare;
pub mod conflict;
pub mod create;
pub mod diff;
pub mod engines;
pub mod files;
pub mod folders;
pub mod graph;
pub mod history;
pub mod identity;
pub mod images;
pub mod index;
pub mod lfs;
pub mod locks;
pub mod merge;
pub mod message;
pub mod patch;
pub mod pick;
pub mod pull_request;
pub mod rebase;
pub mod recover;
pub mod refspec;
pub mod remote;
pub mod remotes;
pub mod repo;
pub mod search;
pub mod sparse;
pub mod stash;
pub mod status;
pub mod submodule;
pub mod undo;
pub mod unity;
pub mod update;
pub mod watch;
pub mod worktree;

#[cfg(test)]
mod edge_cases;
#[cfg(test)]
pub mod test_support;
