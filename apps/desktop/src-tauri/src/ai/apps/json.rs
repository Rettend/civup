use jsonc_parser::{
    ast::Value as Node, common::Ranged, parse_to_ast, tokens::Token, CollectOptions, ParseOptions,
};
use serde_json::{json, Value};
use std::collections::HashSet;

fn unique(node: &Node) -> bool {
    match node {
        Node::Object(obj) => {
            let mut keys = HashSet::new();
            obj.properties
                .iter()
                .all(|p| keys.insert(p.name.as_str()) && unique(&p.value))
        }
        Node::Array(array) => array.elements.iter().all(unique),
        _ => true,
    }
}

fn options(jsonc: bool) -> ParseOptions {
    ParseOptions {
        allow_comments: jsonc,
        allow_trailing_commas: jsonc,
        allow_loose_object_property_names: false,
        allow_missing_commas: false,
        allow_single_quoted_strings: false,
        allow_hexadecimal_numbers: false,
        allow_unary_plus_numbers: false,
        allow_bare_decimal_point_numbers: false,
        allow_non_finite_numbers: false,
        allow_extended_string_escapes: false,
    }
}
pub(super) fn parse(src: &str, jsonc: bool) -> Option<Value> {
    let opts = options(jsonc);
    let parsed = parse_to_ast(src, &CollectOptions::default(), &opts).ok()?;
    if !unique(&parsed.value?) {
        return None;
    }
    jsonc_parser::parse_to_serde_value(src, &opts).ok()
}
pub(super) fn edit(src: &str, path: &[&str], entry: Option<&Value>, jsonc: bool) -> Option<String> {
    let parsed = parse_to_ast(
        src,
        &CollectOptions {
            tokens: true,
            ..Default::default()
        },
        &options(jsonc),
    )
    .ok()?;
    let root = parsed.value?;
    if !unique(&root) {
        return None;
    }
    let mut obj = root.as_object()?;
    let mut out = src.to_owned();
    for (i, key) in path.iter().enumerate() {
        let Some((index, prop)) = obj
            .properties
            .iter()
            .enumerate()
            .find(|(_, p)| p.name.as_str() == *key)
        else {
            if let Some(value) = entry {
                let mut nested = value.clone();
                for &k in path[i + 1..].iter().rev() {
                    nested = json!({(k):nested});
                }
                let comma = if obj.properties.is_empty() { "" } else { "," };
                out.insert_str(obj.start() + 1, &format!("\"{key}\":{nested}{comma}"));
            }
            return Some(out);
        };
        if i + 1 != path.len() {
            obj = prop.value.as_object()?;
            continue;
        }
        if let Some(value) = entry {
            out.replace_range(prop.value.start()..prop.value.end(), &value.to_string());
        } else {
            let commas = parsed
                .tokens
                .as_ref()?
                .iter()
                .filter(|t| t.token == Token::Comma);
            let after = commas.clone().find(|t| {
                t.range.start >= prop.end()
                    && t.range.end
                        <= obj
                            .properties
                            .get(index + 1)
                            .map_or(obj.end(), |p| p.start())
            });
            if let Some(t) = after {
                out.remove(t.range.start);
            }
            out.replace_range(prop.start()..prop.end(), "");
            if after.is_none() && index > 0 {
                let prev = obj.properties[index - 1].end();
                let t = commas
                    .into_iter()
                    .find(|t| t.range.start >= prev && t.range.end <= prop.start())?;
                out.remove(t.range.start);
            }
        }
        break;
    }
    Some(out)
}
