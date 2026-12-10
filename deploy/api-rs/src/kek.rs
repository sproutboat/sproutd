//! The host's v2 keys (`seal.rs`, v2): `<state>/agent/secrets.kek`, one `sbkek1.<epoch>.<key>` line per KEK epoch (0600, directory 0700).
//!
//! The operator makes the text on the control plane and carries it to the host over SSH, never over HTTP(S): the key must not cross a
//! classical TLS channel a recording could keep. `install-secrets-kek --file F` (here, or in a control plane's own enrolment command) installs it; the agent
//! needs no restart, because the file is read when a box is opened and when the snapshot is made. Nothing here prints a key, a line of the file, or a rejected input: an error names the file and the line number.

use crate::seal::{kek_fingerprint, parse_kek, Keks};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

pub fn path(state_dir: &Path) -> PathBuf {
    state_dir.join("agent").join("secrets.kek")
}

fn parse_file(text: &str, at: &Path) -> Result<Keks, String> {
    let mut keks = Keks::new();
    for (n, line) in text.lines().enumerate().filter(|(_, l)| !l.trim().is_empty()) {
        let (epoch, key) =
            parse_kek(line).map_err(|_| format!("{}: line {} is not a host KEK (sbkek1.<epoch>.<key>)", at.display(), n + 1))?;
        keks.insert(epoch, key);
    }
    Ok(keks)
}

/// The KEKs this host holds. None installed (no file) is an empty set, not an error: a host that was never given one opens v1 only.
pub fn load(state_dir: &Path) -> Result<Keks, String> {
    let at = path(state_dir);
    match std::fs::read_to_string(&at) {
        Ok(text) => parse_file(&text, &at),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Keks::new()),
        Err(e) => Err(format!("{}: {e}", at.display())),
    }
}

/// Install (or replace the epoch of) one KEK. The file is rewritten whole, by rename, 0600 from the first byte; an epoch already held is replaced, the others stay,
/// so a re-key can be installed before the old epoch's boxes have been regenerated. Returns the epoch and the fingerprint.
pub fn install(state_dir: &Path, kek_text: &str) -> Result<(u8, String), String> {
    let (epoch, key) = parse_kek(kek_text).map_err(|_| "the KEK text is not sbkek1.<epoch>.<key>".to_string())?;
    let mut keks = load(state_dir)?;
    keks.insert(epoch, key);
    let dir = state_dir.join("agent");
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| format!("{}: {e}", dir.display()))?;
    let mut text = String::new();
    for (e, k) in &keks {
        text.push_str(&format!("sbkek1.{e}.{}\n", base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, k)));
    }
    let at = path(state_dir);
    let tmp = at.with_extension(format!("kek.{}.tmp", std::process::id()));
    let result = (|| -> std::io::Result<()> {
        let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&tmp, &at)
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("{}: {e}", at.display()));
    }
    Ok((epoch, kek_fingerprint(&key)))
}

/// The text of a KEK file the operator hands over: one line, nothing else of interest.
pub fn read_input(file: &Path) -> Result<String, String> {
    let text = std::fs::read_to_string(file).map_err(|e| format!("{}: {e}", file.display()))?;
    let mut lines = text.lines().filter(|l| !l.trim().is_empty());
    match (lines.next(), lines.next()) {
        (Some(line), None) => Ok(line.trim().to_string()),
        _ => Err(format!("{}: expected exactly one line (sbkek1.<epoch>.<key>)", file.display())),
    }
}

const USAGE: &str = "usage: sproutd-adapter install-secrets-kek --file <kek file> [--state <adapter state dir>]";

/// The CLI entry: `args` are the arguments after `install-secrets-kek`.
pub fn main(args: &[String]) -> ! {
    let (mut file, mut state) = (None::<PathBuf>, None::<PathBuf>);
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        let (name, inline) = match arg.split_once('=') {
            Some((n, v)) if n.starts_with("--") => (n, Some(v.to_string())),
            _ => (arg.as_str(), None),
        };
        let value = inline.or_else(|| it.next().cloned());
        match (name, value) {
            ("--file", Some(v)) => file = Some(v.into()),
            ("--state", Some(v)) => state = Some(v.into()),
            _ => fail(format!("unknown or incomplete argument {name:?}\n{USAGE}")),
        }
    }
    let Some(file) = file else { fail(format!("--file is required\n{USAGE}")) };
    let state = state.unwrap_or_else(|| {
        std::env::var("SPROUTD_ADAPTER_STATE").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| "/var/lib/sproutd-adapter".into()).into()
    });
    match read_input(&file).and_then(|text| install(&state, &text)) {
        Ok((epoch, fp)) => {
            println!("{}", serde_json::json!({ "installed": true, "epoch": epoch, "fingerprint": fp }));
            std::process::exit(0);
        }
        Err(e) => fail(e),
    }
}

fn fail(message: String) -> ! {
    eprintln!("adapter: install-secrets-kek: {message}");
    std::process::exit(1);
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEK_A: &str = "sbkek1.1.iJsmQd7twxnmiiaLLBAO2RzWkiMQeL0aAhR53IHFiTw";

    fn mode(p: &Path) -> u32 {
        std::fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn installs_with_tight_modes_and_loads_back() {
        let dir = tempfile::tempdir().unwrap();
        assert!(load(dir.path()).unwrap().is_empty(), "no file is no keys");
        assert!(!dir.path().join("agent").exists(), "loading creates nothing");
        let (epoch, fp) = install(dir.path(), KEK_A).unwrap();
        assert_eq!((epoch, fp.as_str()), (1, "88865a7874820e3c"));
        assert_eq!((mode(&dir.path().join("agent")), mode(&path(dir.path()))), (0o700, 0o600));
        let keks = load(dir.path()).unwrap();
        assert_eq!(keks.keys().copied().collect::<Vec<_>>(), vec![1]);
        assert_eq!(crate::seal::kek_fingerprint(&keks[&1]), fp);
    }

    #[test]
    fn a_second_epoch_is_added_and_the_same_epoch_is_replaced() {
        let dir = tempfile::tempdir().unwrap();
        install(dir.path(), KEK_A).unwrap();
        let two = format!("sbkek1.2.{}", "A".repeat(43));
        install(dir.path(), &two).unwrap();
        assert_eq!(load(dir.path()).unwrap().keys().copied().collect::<Vec<_>>(), vec![1, 2]);
        let replaced = format!("sbkek1.1.{}", base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, [0x11u8; 32]));
        install(dir.path(), &replaced).unwrap();
        let keks = load(dir.path()).unwrap();
        assert_eq!(keks.keys().copied().collect::<Vec<_>>(), vec![1, 2]);
        assert_ne!(crate::seal::kek_fingerprint(&keks[&1]), "88865a7874820e3c");
        assert_eq!(std::fs::read_dir(dir.path().join("agent")).unwrap().count(), 1, "no temporary file is left");
    }

    #[test]
    fn bad_text_is_refused_without_echoing_it() {
        let dir = tempfile::tempdir().unwrap();
        for bad in [
            "",
            "sbkek1.0.AAAA",
            "sbkek1.1.short",
            "sbkek9.1.iJsmQd7twxnmiiaLLBAO2RzWkiMQeL0aAhR53IHFiTw",
            "sbkek1.256.iJsmQd7twxnmiiaLLBAO2RzWkiMQeL0aAhR53IHFiTw",
        ] {
            let e = install(dir.path(), bad).unwrap_err();
            assert!(!e.contains("short") && !e.contains("AAAA"), "{e}");
        }
        assert!(!path(dir.path()).exists());
        std::fs::create_dir_all(dir.path().join("agent")).unwrap();
        std::fs::write(path(dir.path()), "garbage-secret-text\n").unwrap();
        let e = load(dir.path()).unwrap_err();
        assert!(e.contains("line 1") && !e.contains("garbage-secret-text"), "{e}");
        assert!(install(dir.path(), KEK_A).is_err(), "a damaged file is not overwritten");
        assert_eq!(std::fs::read_to_string(path(dir.path())).unwrap(), "garbage-secret-text\n");
    }

    #[test]
    fn the_input_file_must_hold_one_line() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("kek");
        std::fs::write(&f, format!("{KEK_A}\n")).unwrap();
        assert_eq!(read_input(&f).unwrap(), KEK_A);
        std::fs::write(&f, format!("{KEK_A}\n{KEK_A}\n")).unwrap();
        assert!(read_input(&f).is_err());
        std::fs::write(&f, "\n").unwrap();
        assert!(read_input(&f).is_err());
    }
}
