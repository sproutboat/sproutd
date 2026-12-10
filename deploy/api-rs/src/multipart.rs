//! Just enough of multipart/form-data and urlencoded forms for the deploy route (a buffered body, a handful of fields).

pub struct Part<'a> {
    pub name: String,
    /// Some when the part carries a filename: what the Fetch API calls a File rather than a string field.
    pub filename: Option<String>,
    pub data: &'a [u8],
}

pub enum Form<'a> {
    Multipart(Vec<Part<'a>>),
    /// application/x-www-form-urlencoded: string fields only, so a form with no `module` file.
    UrlEncoded,
}

fn find(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() || from > hay.len() - needle.len() {
        return None;
    }
    hay[from..].windows(needle.len()).position(|w| w == needle).map(|i| i + from)
}

fn boundary_of(content_type: &str) -> Option<String> {
    for param in content_type.split(';').skip(1) {
        let param = param.trim();
        if param.len() > 9 && param[..9].eq_ignore_ascii_case("boundary=") {
            let v = param[9..].trim();
            let v = v.strip_prefix('"').and_then(|r| r.strip_suffix('"')).unwrap_or(v);
            return (!v.is_empty()).then(|| v.to_string());
        }
    }
    None
}

/// `name="x"` / `filename="y"` out of a Content-Disposition value.
fn disposition_param(value: &str, key: &str) -> Option<String> {
    let lower = value.to_ascii_lowercase();
    let mut from = 0;
    while let Some(at) = lower[from..].find(key) {
        let start = from + at;
        let before_ok = start == 0 || matches!(lower.as_bytes()[start - 1], b';' | b' ' | b'\t');
        let after = &value[start + key.len()..];
        if before_ok && after.starts_with('=') {
            let after = &after[1..];
            return Some(if let Some(rest) = after.strip_prefix('"') {
                rest.split('"').next().unwrap_or("").to_string()
            } else {
                after.split(';').next().unwrap_or("").trim().to_string()
            });
        }
        from = start + key.len();
    }
    None
}

pub fn parse<'a>(content_type: Option<&str>, body: &'a [u8]) -> Result<Form<'a>, ()> {
    let ct = content_type.ok_or(())?;
    let essence = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if essence == "application/x-www-form-urlencoded" {
        return Ok(Form::UrlEncoded);
    }
    if essence != "multipart/form-data" {
        return Err(());
    }
    let boundary = boundary_of(ct).ok_or(())?;
    let delim = format!("--{boundary}").into_bytes();
    let sep = format!("\r\n--{boundary}").into_bytes();
    let mut parts = Vec::new();
    let mut at = find(body, &delim, 0).ok_or(())? + delim.len();
    loop {
        if body[at..].starts_with(b"--") {
            return Ok(Form::Multipart(parts));
        }
        // Transport padding, then the line break after the boundary.
        while matches!(body.get(at), Some(b' ' | b'\t')) {
            at += 1;
        }
        if !body[at..].starts_with(b"\r\n") {
            return Err(());
        }
        at += 2;
        let (headers, data_start) = if body[at..].starts_with(b"\r\n") {
            (&body[at..at], at + 2)
        } else {
            let end = find(body, b"\r\n\r\n", at).ok_or(())?;
            (&body[at..end], end + 4)
        };
        let end = find(body, &sep, data_start).ok_or(())?;
        let mut name = None;
        let mut filename = None;
        for line in String::from_utf8_lossy(headers).split("\r\n") {
            if let Some((h, v)) = line.split_once(':') {
                if h.trim().eq_ignore_ascii_case("content-disposition") {
                    name = disposition_param(v, "name");
                    filename = disposition_param(v, "filename");
                }
            }
        }
        if let Some(name) = name {
            parts.push(Part { name, filename, data: &body[data_start..end] });
        }
        at = end + sep.len();
        if at > body.len() {
            return Err(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(parts: &[(&str, Option<&str>, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        for (name, file, data) in parts {
            out.extend(b"--XB\r\n");
            let f = file.map(|f| format!("; filename=\"{f}\"")).unwrap_or_default();
            out.extend(format!("Content-Disposition: form-data; name=\"{name}\"{f}\r\n\r\n").into_bytes());
            out.extend(*data);
            out.extend(b"\r\n");
        }
        out.extend(b"--XB--\r\n");
        out
    }

    #[test]
    fn parses_files_and_fields() {
        let b = body(&[("module", Some("app.so"), b"\x7fELF\r\n--XYnot"), ("limits", None, b"{}")]);
        let Ok(Form::Multipart(parts)) = parse(Some("multipart/form-data; boundary=XB"), &b) else { panic!() };
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].filename.as_deref(), Some("app.so"));
        assert_eq!(parts[0].data, b"\x7fELF\r\n--XYnot");
        assert_eq!(parts[1].filename, None);
        assert_eq!(parts[1].data, b"{}");
    }

    #[test]
    fn empty_form_and_junk() {
        let Ok(Form::Multipart(parts)) = parse(Some("multipart/form-data; boundary=XB"), b"--XB--\r\n") else { panic!() };
        assert!(parts.is_empty());
        assert!(parse(Some("text/plain"), b"x").is_err());
        assert!(parse(None, b"x").is_err());
        assert!(parse(Some("multipart/form-data; boundary=XB"), b"garbage").is_err());
    }
}
