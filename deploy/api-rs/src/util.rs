//! Small ports of the JavaScript behaviours the adapter's contract was written against (it began as a Bun adapter), so odd input keeps its answers.

use sha2::{Digest, Sha256};

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// JavaScript `\s`: WhiteSpace and LineTerminator code points (not Rust's `char::is_whitespace`: U+FEFF is in, U+0085 is out).
pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `string.length` in JavaScript: UTF-16 code units.
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Default `Array.prototype.sort` order for strings: UTF-16 code units.
pub fn js_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `Number(text)` when the result is finite (None for NaN and +-Infinity).
pub fn js_number(text: &str) -> Option<f64> {
    let t = js_trim(text);
    if t.is_empty() {
        return Some(0.0);
    }
    let radix = |digits: &str, base: u32| -> Option<f64> {
        if digits.is_empty() || !digits.chars().all(|c| c.is_digit(base)) {
            return None;
        }
        let mut v = 0f64;
        for c in digits.chars() {
            v = v * base as f64 + c.to_digit(base).unwrap() as f64;
        }
        Some(v)
    };
    let lower = t.to_ascii_lowercase();
    let n = if let Some(r) = lower.strip_prefix("0x") {
        radix(r, 16)?
    } else if let Some(r) = lower.strip_prefix("0o") {
        radix(r, 8)?
    } else if let Some(r) = lower.strip_prefix("0b") {
        radix(r, 2)?
    } else {
        // Rust also accepts "inf", "infinity" and "nan"; JavaScript's only non-finite spelling is "Infinity".
        if !t.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-')) {
            return None;
        }
        t.parse::<f64>().ok()?
    };
    n.is_finite().then_some(n)
}

/// `Number.isInteger` for a finite number.
pub fn as_integer(n: f64) -> Option<i64> {
    (n.fract() == 0.0 && n.abs() < 9.007_199_254_740_992e15).then_some(n as i64)
}

/// `parseInt(text, 8)`: the longest leading run of octal digits; None is NaN.
pub fn parse_int_octal(text: &str) -> Option<u32> {
    let t = js_trim(text);
    let (neg, t) = match t.as_bytes().first() {
        Some(b'-') => (true, &t[1..]),
        Some(b'+') => (false, &t[1..]),
        _ => (false, t),
    };
    let digits: String = t.chars().take_while(|c| ('0'..='7').contains(c)).collect();
    if digits.is_empty() {
        return None;
    }
    let v = u32::from_str_radix(&digits, 8).ok()?;
    if neg && v != 0 {
        None // a negative mode: chmod would throw, and the adapter swallows that
    } else {
        Some(v)
    }
}

/// Node's `path.join` for POSIX paths: join with "/", then resolve ".", ".." and repeated slashes.
pub fn njoin(parts: &[&str]) -> String {
    let joined: Vec<&str> = parts.iter().copied().filter(|p| !p.is_empty()).collect();
    if joined.is_empty() {
        return ".".into();
    }
    let path = joined.join("/");
    let absolute = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut out: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if matches!(out.last(), Some(l) if *l != "..") {
                    out.pop();
                } else if !absolute {
                    out.push("..");
                }
            }
            s => out.push(s),
        }
    }
    let mut s = out.join("/");
    if s.is_empty() && !absolute {
        s = ".".into();
    }
    if trailing && !s.is_empty() && s != "/" {
        s.push('/');
    }
    if absolute {
        s.insert(0, '/');
    }
    s
}

/// Percent-decode like URLSearchParams: `+` is a space, bad escapes stay literal, bytes are read as UTF-8.
pub fn form_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() && (b[i + 1] as char).is_ascii_hexdigit() && (b[i + 2] as char).is_ascii_hexdigit() => {
                out.push(u8::from_str_radix(&s[i + 1..i + 3], 16).unwrap());
                i += 2;
            }
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// First value of `key` in a query string, as `URLSearchParams.get`.
pub fn query_get(query: &str, key: &str) -> Option<String> {
    query.split('&').filter(|p| !p.is_empty()).find_map(|pair| {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        (form_decode(k) == key).then(|| form_decode(v))
    })
}

/// The dot-segment resolution `new URL(...)` does to a path ("/a/./b/../c" is "/a/c"); everything else is left as sent.
pub fn url_path(raw: &str) -> String {
    let raw = raw.replace('\\', "/");
    let mut out: Vec<&str> = Vec::new();
    let segs: Vec<&str> = raw.split('/').collect();
    for (i, seg) in segs.iter().enumerate().skip(1) {
        let lower = seg.to_ascii_lowercase();
        let last = i == segs.len() - 1;
        match lower.as_str() {
            "." | "%2e" => {
                if last {
                    out.push("");
                }
            }
            ".." | ".%2e" | "%2e." | "%2e%2e" => {
                out.pop();
                if last {
                    out.push("");
                }
            }
            _ => out.push(seg),
        }
    }
    format!("/{}", out.join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_follow_javascript() {
        assert_eq!(js_number(""), Some(0.0));
        assert_eq!(js_number(" 12 "), Some(12.0));
        assert_eq!(js_number("0x10"), Some(16.0));
        assert_eq!(js_number("1e3"), Some(1000.0));
        assert_eq!(js_number("inf"), None);
        assert_eq!(js_number("nan"), None);
        assert_eq!(js_number("1_0"), None);
        assert_eq!(js_number("12abc"), None);
    }

    #[test]
    fn join_matches_node() {
        assert_eq!(njoin(&["/a/b", "..", "c"]), "/a/c");
        assert_eq!(njoin(&["/a//b/", "c.so"]), "/a/b/c.so");
        assert_eq!(njoin(&["a", ".."]), ".");
    }

    #[test]
    fn urls_resolve_dot_segments() {
        assert_eq!(url_path("/v1/./health"), "/v1/health");
        assert_eq!(url_path("/v1/x/../health"), "/v1/health");
        assert_eq!(url_path("/v1/projects/blog%00"), "/v1/projects/blog%00");
        assert_eq!(url_path("/v1/projects/blog/"), "/v1/projects/blog/");
    }

    #[test]
    fn queries_decode() {
        assert_eq!(query_get("lines=5&x=1", "lines").as_deref(), Some("5"));
        assert_eq!(query_get("a=b+c%21", "a").as_deref(), Some("b c!"));
        assert_eq!(query_get("", "a"), None);
    }

    #[test]
    fn js_space_is_not_rust_space() {
        assert!(is_js_space('\u{feff}'));
        assert!(!is_js_space('\u{85}'));
    }
}
