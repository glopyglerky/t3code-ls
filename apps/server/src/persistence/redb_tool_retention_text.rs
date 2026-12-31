//! Expired-input and command-evidence limits from upstream toolItemStorage and
//! handoffBudget. Count UTF-16 code units like JavaScript, never split a scalar,
//! and borrow the retained slices instead of allocating the discarded middle.
use serde_json::Value;

const INPUT_UNITS: usize = 4096;
const TAIL_UNITS: usize = 2000;

fn head(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (byte, ch) in text.char_indices() {
        used += ch.len_utf16();
        if used > units {
            return &text[..byte];
        }
    }
    text
}

fn tail(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (byte, ch) in text.char_indices().rev() {
        used += ch.len_utf16();
        if used > units {
            return &text[byte + ch.len_utf8()..];
        }
    }
    text
}

pub(super) fn keep_ends(text: &str) -> Option<String> {
    let units = text.encode_utf16().count();
    if units <= INPUT_UNITS {
        return None;
    }
    let side = (INPUT_UNITS - 64) / 2;
    let first = head(text, side);
    let last = tail(text, side);
    let removed = units - first.encode_utf16().count() - last.encode_utf16().count();
    Some(format!("{first}\n[{removed} characters removed]\n{last}"))
}

pub(super) fn command_tail(text: &str) -> Option<String> {
    // Stop counting once the limit is exceeded; the rest will be discarded.
    if text.encode_utf16().take(TAIL_UNITS + 1).count() <= TAIL_UNITS {
        return None;
    }
    Some(format!("[truncated]\n{}", tail(text, TAIL_UNITS)))
}

pub(super) fn cap_input(value: &mut Value, depth: usize) -> bool {
    if depth > 32 {
        return false;
    }
    match value {
        Value::String(text) => {
            if let Some(capped) = keep_ends(text) {
                *text = capped;
                true
            } else {
                false
            }
        }
        Value::Array(entries) => entries.iter_mut().fold(false, |changed, entry| {
            cap_input(entry, depth + 1) | changed
        }),
        Value::Object(fields) => {
            // Preserve all image-shaped inputs conservatively. A partial image
            // cannot be used; this is a superset of upstream's supported images.
            if fields.get("type").and_then(Value::as_str) == Some("image") {
                return false;
            }
            fields.values_mut().fold(false, |changed, entry| {
                cap_input(entry, depth + 1) | changed
            })
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sha2::{Digest, Sha256};

    fn assert_oracle(text: &str, expected: &Value) {
        assert_eq!(text.len() as u64, expected["bytes"]);
        assert_eq!(text.encode_utf16().count() as u64, expected["units"]);
        assert_eq!(
            Sha256::digest(text.as_bytes())
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>(),
            expected["sha256"]
        );
    }

    #[test]
    fn tool_retention_text_matches_main_and_nightly_utf16_oracle() {
        let oracle: Value =
            serde_json::from_str(include_str!("retention-text-oracle.json")).unwrap();
        for case in oracle["cases"].as_array().unwrap() {
            let text: String = case["parts"]
                .as_array()
                .unwrap()
                .iter()
                .map(|part| {
                    part[0]
                        .as_str()
                        .unwrap()
                        .repeat(part[1].as_u64().unwrap() as usize)
                })
                .collect();
            let capped = keep_ends(&text).unwrap_or_else(|| text.clone());
            assert_oracle(&capped, &case["input"]);
            assert!(keep_ends(&capped).is_none());
            assert_oracle(
                &command_tail(&text).unwrap_or_else(|| text.clone()),
                &case["output"],
            );
        }
    }

    #[test]
    fn tool_retention_text_preserves_images_depth_and_json_shape() {
        let mut input = json!({"nested":["🐟".repeat(8192), false, 12, null],
            "image":{"type":"image","data":"x".repeat(8192)}});
        let image = input["image"].clone();
        assert!(cap_input(&mut input, 0));
        assert_eq!(input["image"], image);
        assert_eq!(input["nested"][1], false);
        assert_eq!(input["nested"][2], 12);
        assert_eq!(input["nested"][3], Value::Null);
        assert!(!cap_input(&mut input, 0));
        let mut too_deep = json!("x".repeat(8192));
        for _ in 0..33 {
            too_deep = json!([too_deep]);
        }
        let original = too_deep.clone();
        assert!(!cap_input(&mut too_deep, 0));
        assert_eq!(too_deep, original);
    }
}
