//! Matching ref names against git refspec patterns, as git does for fetch
//! and push mappings: a pattern is either an exact ref or has one `*`,
//! which matches any run of characters (possibly none).

/// A refspec's two sides, without its leading `+`. None for the kinds that
/// don't map one ref to another: negative (`^ref`) and matching (`:`).
pub fn sides(spec: &str) -> Option<(&str, &str)> {
    let spec = spec.trim().trim_start_matches('+');
    if spec.starts_with('^') || spec == ":" {
        return None;
    }
    Some(spec.split_once(':').unwrap_or((spec, spec)))
}

/// Maps `name` from the pattern `from` to the pattern `to`, with how
/// specific the match was: an exact pattern beats any wildcard, and a
/// wildcard with longer fixed parts beats a shorter one. None when `name`
/// doesn't match, or when only one side has a wildcard.
pub fn map(from: &str, to: &str, name: &str) -> Option<(usize, String)> {
    match (from.split_once('*'), to.split_once('*')) {
        (None, None) => (name == from).then(|| (usize::MAX, to.to_owned())),
        (Some((head, tail)), Some((to_head, to_tail))) => {
            let middle = name.strip_prefix(head)?.strip_suffix(tail)?;
            Some((
                head.len() + tail.len(),
                format!("{to_head}{middle}{to_tail}"),
            ))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_exact_and_wildcard_patterns() {
        let m = |f, t, n| map(f, t, n).map(|(_, r)| r);
        assert_eq!(
            m(
                "refs/remotes/origin/*",
                "refs/heads/*",
                "refs/remotes/origin/a/b"
            )
            .as_deref(),
            Some("refs/heads/a/b")
        );
        // A wildcard mid-pattern keeps both fixed parts, and may match nothing.
        assert_eq!(
            m(
                "refs/remotes/o/qa*release",
                "refs/heads/qa*release",
                "refs/remotes/o/qa1release"
            )
            .as_deref(),
            Some("refs/heads/qa1release")
        );
        assert_eq!(
            m("refs/remotes/o/qa*", "refs/heads/qa*", "refs/remotes/o/qa").as_deref(),
            Some("refs/heads/qa")
        );
        assert_eq!(
            m(
                "refs/remotes/o/topic",
                "refs/heads/topic",
                "refs/remotes/o/topic"
            )
            .as_deref(),
            Some("refs/heads/topic")
        );
        assert_eq!(
            m(
                "refs/remotes/o/topic",
                "refs/heads/topic",
                "refs/remotes/o/other"
            ),
            None
        );
        assert_eq!(
            m("refs/remotes/o/*", "refs/heads/main", "refs/remotes/o/x"),
            None
        );
        assert!(map("a/b", "x", "a/b").unwrap().0 > map("a/*", "x/*", "a/b").unwrap().0);
    }

    #[test]
    fn sides_of_a_refspec() {
        assert_eq!(
            sides("+refs/heads/*:refs/remotes/o/*"),
            Some(("refs/heads/*", "refs/remotes/o/*"))
        );
        assert_eq!(
            sides("refs/heads/main"),
            Some(("refs/heads/main", "refs/heads/main"))
        );
        assert_eq!(sides("^refs/heads/secret"), None);
        assert_eq!(sides(":"), None);
    }
}
