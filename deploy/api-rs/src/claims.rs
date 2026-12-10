//! Host claims: one owner per host or path prefix.
//!
//! sproutd's `host` command refuses only an identical route key, and its lookup takes the longest prefix, so an app could carve
//! `example.com/login` out of another owner's `example.com`. This is the second wall: the adapter knows every record's owner, so it
//! refuses a key when another owner already routes the bare host or a prefix of it, and the edge snapshot drops a key that is not
//! claimed by exactly one app.

use crate::split_route_key;
use crate::store::Row;
use serde_json::Value;

/// Whether `outer` is the bare host, or a path prefix (on a whole segment), of `inner` on the same host. A key covers itself.
/// This is sproutd's lookup (`find_route`): `/docs` covers `/docs` and `/docs/a`, not `/docsx`; the prefix is case-sensitive.
pub(crate) fn covers(outer: &str, inner: &str) -> bool {
    let (oh, op) = split_route_key(outer);
    let (ih, ip) = split_route_key(inner);
    oh == ih && (op.is_empty() || ip == op || ip.strip_prefix(op).is_some_and(|rest| rest.starts_with('/')))
}

/// What sproutd runs for a live row: its last applied record (a row applied before `applied_record` existed has none stored; its
/// record is the applied one while it is applied). Tombstones hold nothing.
pub(crate) fn applied_value(row: &Row) -> Option<Value> {
    if row.deleted {
        return None;
    }
    let text = row.applied_record.as_ref().or(row.record.as_ref().filter(|_| row.is_applied()))?;
    serde_json::from_str(text).ok()
}

/// The route keys sproutd serves for a live row, with its owner.
pub(crate) fn applied_routes(row: &Row) -> Option<(String, Vec<String>)> {
    let record = applied_value(row)?;
    let owner = record.get("owner").and_then(Value::as_str).map(String::from).or_else(|| row.owner.clone()).unwrap_or_default();
    let hosts = record.get("hosts").and_then(Value::as_array)?.iter().filter_map(Value::as_str).map(String::from).collect();
    Some((owner, hosts))
}

/// The first of `keys` that another owner's applied app already covers, or None. An app with no known owner counts as another's.
pub(crate) fn foreign_cover<'a>(rows: &[Row], app_id: &str, owner: &str, keys: &'a [String]) -> Option<&'a str> {
    let held: Vec<(String, Vec<String>)> =
        rows.iter().filter(|r| r.app_id != app_id).filter_map(applied_routes).filter(|(o, _)| o.is_empty() || o != owner).collect();
    keys.iter().map(String::as_str).find(|key| held.iter().any(|(_, hosts)| hosts.iter().any(|h| covers(h, key))))
}

/// A route key an app lists, and who lists it.
pub(crate) struct Claim {
    pub key: String,
    pub app_id: String,
    pub owner: String,
}

/// Which of `claims` the edge may serve: a key claimed by more than one app is dropped for all of them (sproutd gives it to the
/// first claimer, the edge's own tie-break is another: they must not disagree), and so is a key under a prefix another owner
/// claims (the longer one is the carve). Returns the indexes of the claims to drop, each with the reason.
pub(crate) fn contested(claims: &[Claim]) -> Vec<(usize, &'static str)> {
    let mut out = Vec::new();
    for (i, c) in claims.iter().enumerate() {
        let shared = claims.iter().enumerate().any(|(j, d)| j != i && d.key == c.key && d.app_id != c.app_id);
        if shared {
            out.push((i, "claimed by more than one app"));
        } else if claims.iter().any(|d| d.owner != c.owner && d.key != c.key && covers(&d.key, &c.key)) {
            out.push((i, "under a route another owner holds"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claim(key: &str, app: &str, owner: &str) -> Claim {
        Claim { key: key.into(), app_id: app.into(), owner: owner.into() }
    }

    #[test]
    fn covers_is_the_longest_prefix_rule() {
        assert!(covers("a.test", "a.test"));
        assert!(covers("a.test", "a.test/x/y"));
        assert!(covers("a.test/docs", "a.test/docs"));
        assert!(covers("a.test/docs", "a.test/docs/admin"));
        assert!(!covers("a.test/docs", "a.test/docsx"));
        assert!(!covers("a.test/docs", "a.test"));
        assert!(!covers("a.test/docs", "a.test/Docs"));
        assert!(!covers("a.test", "b.test"));
        assert!(!covers("a.test", "a.test.evil"));
    }

    #[test]
    fn contested_drops_shared_keys_and_carves_across_owners() {
        let claims = vec![
            claim("shared.test", "x_1", "o1"),
            claim("shared.test", "y_2", "o2"),
            claim("whole.test", "x_1", "o1"),
            claim("whole.test/login", "y_2", "o2"),
            claim("mine.test", "x_1", "o1"),
            claim("mine.test/api", "z_3", "o1"), // the same owner's own path: fine
            claim("solo.test", "y_2", "o2"),
        ];
        let dropped: Vec<usize> = contested(&claims).into_iter().map(|(i, _)| i).collect();
        assert_eq!(dropped, vec![0, 1, 3]);
    }

    #[test]
    fn contested_keeps_what_two_apps_of_one_owner_do_not_share() {
        let claims = vec![claim("a.test", "x_1", "o1"), claim("a.test/api", "y_2", "o1")];
        assert!(contested(&claims).is_empty());
    }
}
