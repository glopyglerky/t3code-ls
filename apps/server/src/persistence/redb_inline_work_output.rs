//! Migration 095 predicate over raw text, including malformed JSON.
// SQLite LIKE folds ASCII only; '_' consumes one Unicode scalar and NUL ends text.
fn like(text: &[char], pattern: &str) -> bool {
    let pattern = pattern.chars().collect::<Vec<_>>();
    let (mut i, mut j, mut star, mut retry) = (0, 0, None, 0);
    while i < text.len() {
        if j < pattern.len() && (pattern[j] == '_' || pattern[j] == text[i]) {
            i += 1;
            j += 1;
        } else if j < pattern.len() && pattern[j] == '%' {
            star = Some(j);
            j += 1;
            retry = i;
        } else if let Some(at) = star {
            retry += 1;
            i = retry;
            j = at + 1;
        } else {
            return false;
        }
    }
    while j < pattern.len() && pattern[j] == '%' {
        j += 1;
    }
    j == pattern.len()
}
pub(crate) fn inline_work_output(kind: &str, raw: &str) -> bool {
    if kind != "dynamic_tool" {
        return false;
    }
    let lower = raw
        .split('\0')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if [
        "htmlrender",
        "t3mcpapp",
        "\"viewedimagepath\"",
        "sentmessage",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
    {
        return true;
    }
    if !lower.contains("\"toolname\":\"") {
        return false;
    }
    // Only the two LIKE patterns with '_' require Unicode-scalar matching.
    // Fold once, and avoid six full-body character-vector allocations.
    let chars = lower.chars().collect::<Vec<_>>();
    like(&chars, "%\"toolname\":\"%delegate_task\"%")
        || like(&chars, "%\"toolname\":\"%send_to_user\"%")
}
