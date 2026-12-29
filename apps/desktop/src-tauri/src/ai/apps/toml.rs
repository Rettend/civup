use std::ops::Range;
use toml_edit::{Document, Item, Table};

fn sections(table: &Table, ranges: &mut Vec<Range<usize>>) -> Option<()> {
    if !table.is_implicit() {
        ranges.push(table.span()?);
    }
    for (name, item) in table.iter() {
        match item {
            Item::Table(t) => sections(t, ranges)?,
            Item::Value(_) => ranges.push(table.key(name)?.span()?.start..item.span()?.end),
            _ => return None,
        }
    }
    Some(())
}

pub(super) fn edit(
    src: &str,
    name: &str,
    url: &str,
    key: Option<&str>,
    field: &str,
) -> Option<String> {
    let doc = Document::parse(src).ok()?;
    let servers = doc.get("mcp_servers");
    let row = match servers {
        Some(s) => s.as_table_like()?.get(name),
        None => None,
    };
    let nl = if src.contains("\r\n") { "\r\n" } else { "\n" };
    let mut out = src.to_owned();
    let mut insert = src.len();
    if let Some(item) = row {
        let table = item.as_table_like()?;
        if let Some(secret) = key {
            let addr = table.get("url")?;
            let mut patches = vec![];
            if addr.as_str()? != url {
                patches.push((addr.span()?, format!("\"{url}\"")));
            }
            let bearer = format!("Bearer {secret}");
            if let Some(headers) = table.get("http_headers") {
                let values = headers.as_table_like()?;
                if let Some(v) = values.get(field) {
                    if v.as_str() != Some(&bearer) {
                        let range = v.span()?;
                        let quote = if src[range.clone()].starts_with('\'') {
                            "'"
                        } else {
                            "\""
                        };
                        patches.push((range, format!("{quote}{bearer}{quote}")));
                    }
                } else if headers.is_inline_table() {
                    let at = headers.span()?.start + 1;
                    let comma = if values.is_empty() { "" } else { "," };
                    patches.push((at..at, format!("Authorization = \"{bearer}\"{comma}")));
                } else {
                    let at = headers.span()?.end;
                    patches.push((at..at, format!("{nl}Authorization = \"{bearer}\"")));
                }
            } else {
                let value = format!("http_headers = {{ Authorization = \"{bearer}\" }}");
                if item.is_inline_table() {
                    let at = item.span()?.start + 1;
                    patches.push((at..at, format!("{value}, ")));
                } else {
                    let at = item.span()?.end;
                    patches.push((at..at, format!("{nl}{value}")));
                }
            }
            patches.sort_by_key(|(r, _)| r.start);
            for (r, value) in patches.into_iter().rev() {
                out.replace_range(r, &value);
            }
            return Some(out);
        }
        let mut spans = vec![];
        if let Some(t) = item.as_table() {
            sections(t, &mut spans)?;
        } else {
            let parent = servers?.as_table()?;
            spans.push(parent.key(name)?.span()?.start..item.span()?.end);
        }
        spans.sort_by_key(|r| r.start);
        if spans.windows(2).any(|p| p[0].end > p[1].start) {
            return None;
        }
        insert = spans.first()?.start;
        for mut span in spans.into_iter().rev() {
            if out[span.end..].starts_with(nl) {
                span.end += nl.len();
            }
            out.replace_range(span, "");
        }
    }
    if let Some(secret) = key {
        let prefix = if insert > 0 && !out[..insert].ends_with('\n') {
            nl
        } else {
            ""
        };
        let section=format!("{prefix}[mcp_servers.{name}]{nl}url = \"{url}\"{nl}http_headers = {{ Authorization = \"Bearer {secret}\" }}{nl}");
        out.insert_str(insert, &section);
    }
    Document::parse(out.as_str()).ok()?;
    Some(out)
}
