//! Generation-local, opt-in tool-body retention. The initial walk and each
//! expiration page share the projection writer with changes to dependency rows.
use super::*;
use chrono::DateTime;

type Row = Map<String, Value>;
const DAY: i64 = 86_400_000;
const PAGE: usize = 10;
// Release the projection writer between large bodies. This target is
// deliberately below the hard transaction budget for indexes and pins.
const PAGE_BYTES: usize = 1024 * 1024;
const MIN_BYTES: usize = 4096;
#[path = "redb_tool_retention_text.rs"]
mod text_retention;
const TABLES: &[&str] = &[
    THREADS,
    RUNS,
    NODES,
    REQUESTS,
    TRANSFERS,
    HANDOFFS,
    SESSIONS,
    PROVIDER_THREADS,
    TURNS,
    SUBAGENTS,
    CHECKPOINTS,
    ITEMS,
];

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    table: usize,
    after: Option<String>,
}

fn location(c: &ApplicationCatalog, suffix: &str) -> Vec<u8> {
    key(c, &format!("output-retention/v1/{suffix}"))
}

fn timestamp(row: &Row) -> Option<i64> {
    DateTime::parse_from_rfc3339(row["updated_at"]["value"].as_str()?)
        .ok()
        .map(|t| t.timestamp_millis())
        .filter(|t| *t > 0)
}

fn candidate(row: &Row) -> bool {
    row["status"]["value"] == "completed"
        && matches!(
            row["type"]["value"].as_str(),
            Some("command_execution" | "dynamic_tool")
        )
        && row["payload_json"]["value"]
            .as_str()
            .is_some_and(|s| s.len() >= MIN_BYTES)
}

fn compaction(row: &Row) -> bool {
    row["type"]["value"] == "compaction" && row["status"]["value"] == "completed"
}

fn body_prefix(c: &ApplicationCatalog, row: &Row) -> Vec<u8> {
    let scope = request_digest(&json!([row["thread_id"], row["provider_thread_id"]]));
    location(c, &format!("body/{scope}/"))
}

fn body_key(c: &ApplicationCatalog, row: &Row) -> Result<Vec<u8>> {
    let mut key = body_prefix(c, row);
    let ordinal = integer(row, "ordinal")?;
    let digest = request_digest(&json!(text(row, "turn_item_id")?));
    key.extend_from_slice(format!("{ordinal:016x}/{digest}").as_bytes());
    Ok(key)
}

fn compact_key(c: &ApplicationCatalog, id: &str, time: i64) -> Vec<u8> {
    let due = time + 2 * DAY;
    location(
        c,
        &format!("compact/{due:016x}/{}", request_digest(&json!(id))),
    )
}

// A thread pin may outlive several maintenance passes. Keep its exact cursor
// off the due queue until a dependency changes. Never scan its history to
// rediscover a compaction. Parked entries are local to the catalog generation.
fn waiting(c: &ApplicationCatalog, thread: &str) -> Vec<u8> {
    location(c, &format!("waiting/{}/", request_digest(&json!(thread))))
}

fn parked(c: &ApplicationCatalog, thread: &str, id: &str) -> Vec<u8> {
    let mut key = waiting(c, thread);
    key.extend_from_slice(request_digest(&json!(id)).as_bytes());
    key
}

fn wake_key(c: &ApplicationCatalog, thread: &str) -> Vec<u8> {
    location(c, &format!("wake/{}", request_digest(&json!(thread))))
}

// Process at most one wake and one compaction per maintenance transaction.
// A new pin can arrive before the worker runs. In that case the next release
// will wake the same thread again.
async fn wake_one(tx: &mut Transaction, c: &ApplicationCatalog) -> Result<bool> {
    let prefix = location(c, "wake/");
    let Some((key, value)) = tx.scan(&prefix, &prefix_end(&prefix), 1).await?.pop() else {
        return Ok(false);
    };
    let thread: String = decode(&value)?;
    if key != wake_key(c, &thread) {
        return Err(Error::IncompatibleStore);
    }
    if !blocked(tx, c, &thread).await? {
        let prefix = waiting(c, &thread);
        let mut rows = tx.scan(&prefix, &prefix_end(&prefix), 2).await?.into_iter();
        if let Some((park, bytes)) = rows.next() {
            let (id, at, after): (String, i64, Option<Vec<u8>>) = decode(&bytes)?;
            if park != parked(c, &thread, &id) {
                return Err(Error::IncompatibleStore);
            }
            tx.delete(park).await?;
            // A previous client may have removed or replaced this marker.
            if let Some(row) = read_row(tx, c, ITEMS, &[text_cell(&id)]).await?
                && compaction(&row.row)
                && text(&row.row, "thread_id")? == thread
                && timestamp(&row.row) == Some(at)
            {
                let due = compact_key(c, &id, at);
                if tx.get(&due).await?.is_none() {
                    tx.put(due, encode(&(id, after))?).await?;
                }
            }
            if rows.next().is_some() {
                return Ok(true);
            }
        }
    }
    tx.delete(key).await?;
    Ok(true)
}

fn trim(row: &Row) -> Option<String> {
    let raw = row["payload_json"]["value"].as_str()?;
    let mut p: Value = serde_json::from_str(raw).ok()?;
    if p["id"] != row["turn_item_id"]["value"]
        || p["threadId"] != row["thread_id"]["value"]
        || p["type"] != row["type"]["value"]
        || p["status"] != "completed"
        || p["updatedAt"] != row["updated_at"]["value"]
        || p["outputOmitted"] == true
        || p["outputIndicatesFailure"] == true
    {
        return None;
    }
    match p["type"].as_str()? {
        "command_execution"
            if p["exitCode"].as_i64() == Some(0)
                && p["monitor"] != true
                && p["completionWake"].is_null() => {}
        // Structured output, apps, image renderers and recordings have other consumers.
        "dynamic_tool"
            if matches!(p["toolName"].as_str(), Some("read_file" | "list_directory"))
                && p["viewedImagePath"].is_null()
                && !raw.contains("t3McpApp")
                && !raw.contains("htmlRender") => {}
        _ => return None,
    }
    let mut fields = object_fields(raw).ok()??;
    let mut seen = std::collections::BTreeSet::new();
    if !fields.iter().all(|field| seen.insert(&field.name)) {
        return None;
    }
    // Port the upstream expired-input cap and command verdict tail only after
    // the existing dependency/eligibility checks. Keep unrelated JSON lexemes.
    let changed_input = match p.get_mut("input") {
        Some(input) => text_retention::cap_input(input, 0),
        None => false,
    };
    let output = p["output"].as_str()?;
    let replacement = if p["outputExpired"] == true {
        None
    } else if p["type"] == "command_execution" {
        text_retention::command_tail(output)
    } else if output.len() >= MIN_BYTES {
        Some("[Tool output expired]".into())
    } else {
        None
    };
    if !changed_input && replacement.is_none() {
        return None;
    }
    if changed_input {
        set_field(
            &mut fields,
            "input",
            serde_json::to_string(&p["input"]).ok()?,
        );
    }
    if let Some(output) = replacement {
        set_field(&mut fields, "output", serde_json::to_string(&output).ok()?);
        set_field(&mut fields, "outputExpired", "true".into());
    }
    let body = render_fields(&fields);
    // A truncation marker can outweigh a very small removed suffix.
    (body.len() < raw.len()).then_some(body)
}

fn pins(name: &str, row: &Row) -> Result<Vec<String>> {
    let status = row
        .get("status")
        .and_then(|s| s["value"].as_str())
        .unwrap_or("");
    let mut result = Vec::new();
    if name == TRANSFERS {
        if status == "pending" || text(row, "type")? == "fork" {
            result.push(text(row, "source_thread_id")?);
            result.push(text(row, "target_thread_id")?);
        }
        return Ok(result);
    }
    if name == THREADS {
        // Keep ancestor edges even on a deleted intermediate fork. Its child
        // can still display the original history.
        let Ok(p) = serde_json::from_str::<Value>(&text(row, "payload_json")?) else {
            return Ok(vec![String::new()]);
        };
        if let Some(id) = p["forkedFrom"]["threadId"].as_str() {
            result.push(id.to_owned());
        }
        if p["lineage"]["relationshipToParent"] == "fork" {
            result.push(
                p["lineage"]["parentThreadId"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned(),
            );
        }
        return Ok(result);
    }
    let retain = match name {
        CHECKPOINTS => true,
        REQUESTS => !matches!(status, "resolved" | "cancelled" | "failed" | "expired"),
        SESSIONS => !matches!(status, "stopped" | "error"),
        PROVIDER_THREADS => {
            let p =
                serde_json::from_str::<Value>(&text(row, "payload_json")?).unwrap_or(Value::Null);
            status == "active"
                || !p.is_object()
                || p["pendingBackgroundTasks"]
                    .as_array()
                    .is_some_and(|a| !a.is_empty())
        }
        _ => !matches!(
            status,
            "completed" | "interrupted" | "cancelled" | "failed" | "rolled_back"
        ),
    };
    if retain
        && name == SUBAGENTS
        && let Some(id) = nullable(row, "child_thread_id")?
    {
        result.push(id);
    }
    if retain && let Some(id) = nullable(row, "thread_id")? {
        result.push(id);
    }
    Ok(result)
}

fn pin_prefix(c: &ApplicationCatalog, thread: &str) -> Vec<u8> {
    location(c, &format!("pin/{}/", request_digest(&json!(thread))))
}
fn due_key(c: &ApplicationCatalog, id: &str, due: i64) -> Vec<u8> {
    location(c, &format!("due/{due:016x}/{}", request_digest(&json!(id))))
}
async fn schedule(
    tx: &mut Transaction,
    c: &ApplicationCatalog,
    id: &str,
    due: Option<i64>,
) -> Result<()> {
    let reverse = location(c, &format!("item/{}", request_digest(&json!(id))));
    if let Some(bytes) = tx.get(&reverse).await? {
        let old: i64 = decode(&bytes)?;
        if due == Some(old) {
            return Ok(());
        }
        tx.delete(due_key(c, id, old)).await?;
    }
    if let Some(due) = due {
        tx.put(due_key(c, id, due), encode(&(id, due))?).await?;
        tx.put(reverse, encode(&due)?).await?;
    } else {
        tx.delete(reverse).await?;
    }
    Ok(())
}

async fn index(
    tx: &mut Transaction,
    c: &ApplicationCatalog,
    name: &str,
    row: &Row,
    add: bool,
) -> Result<()> {
    if name == ITEMS {
        if candidate(row) {
            let due = if add {
                timestamp(row).map(|t| t + 2 * DAY)
            } else {
                None
            };
            let id = text(row, "turn_item_id")?;
            schedule(tx, c, &id, due).await?;
            if add {
                tx.put(body_key(c, row)?, encode(&id)?).await?;
            } else {
                tx.delete(body_key(c, row)?).await?;
            }
        } else if compaction(row)
            && let Some(at) = timestamp(row)
        {
            let id = text(row, "turn_item_id")?;
            let key = compact_key(c, &id, at);
            if add {
                tx.put(key, encode(&(id, Option::<Vec<u8>>::None))?).await?;
            } else {
                tx.delete(parked(c, &text(row, "thread_id")?, &id)).await?;
                tx.delete(key).await?;
            }
        }
    } else {
        let dependencies = pins(name, row)?;
        if !dependencies.is_empty() {
            let identity = spec(name)
                .primary
                .iter()
                .map(|col| &row[*col])
                .collect::<Vec<_>>();
            let suffix = request_digest(&json!([name, identity]));
            for thread in dependencies {
                let mut key = pin_prefix(c, &thread);
                key.extend_from_slice(suffix.as_bytes());
                if add {
                    tx.put(key, vec![1]).await?;
                } else {
                    tx.delete(key).await?;
                    if !thread.is_empty() {
                        let prefix = waiting(c, &thread);
                        if !tx.scan(&prefix, &prefix_end(&prefix), 1).await?.is_empty() {
                            tx.put(wake_key(c, &thread), encode(&thread)?).await?;
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

pub(super) async fn replace(
    tx: &mut Transaction,
    c: &ApplicationCatalog,
    name: &str,
    old: Option<&Row>,
    new: Option<&Row>,
) -> Result<()> {
    if !TABLES.contains(&name)
        || (name == ITEMS
            && !old
                .into_iter()
                .chain(new)
                .any(|row| candidate(row) || compaction(row)))
    {
        return Ok(());
    }
    if tx.get(&location(c, "cursor")).await?.is_none() {
        return Ok(());
    }
    // A progress update usually preserves both the pin owner and its scope.
    // Avoid deleting and restoring that pin or probing the waiting queue.
    if name != ITEMS
        && let (Some(before), Some(after)) = (old, new)
        && spec(name)
            .primary
            .iter()
            .all(|column| before[*column] == after[*column])
        && pins(name, before)? == pins(name, after)?
    {
        return Ok(());
    }
    if let Some(row) = old {
        index(tx, c, name, row, false).await?;
    }
    if let Some(row) = new {
        index(tx, c, name, row, true).await?;
    }
    Ok(())
}

async fn blocked(tx: &mut Transaction, c: &ApplicationCatalog, thread: &str) -> Result<bool> {
    let start = pin_prefix(c, thread);
    Ok(!tx.scan(&start, &prefix_end(&start), 1).await?.is_empty())
}

fn deadline(thread: &Row, item: &Row) -> Option<i64> {
    let p: Value = serde_json::from_str(thread["payload_json"]["value"].as_str()?).ok()?;
    if p["id"] != item["thread_id"]["value"]
        || !p["lineage"].is_object()
        || !matches!(
            p["lineage"].get("sideChat"),
            None | Some(Value::Bool(false))
        )
        || p["limitRecovery"]["autoResume"] == true
        || !p["guestShare"].is_null()
        || thread["deleted_at"]["type"] != "null"
    {
        return None;
    }
    let days =
        if p["lineage"]["relationshipToParent"] == "subagent" || p["delegatedFrom"].is_object() {
            2
        } else {
            30
        };
    Some(timestamp(thread)?.max(timestamp(item)?) + days * DAY)
}

async fn expire(tx: &mut Transaction, c: &ApplicationCatalog, row: Row) -> Result<usize> {
    if !candidate(&row) {
        return Err(Error::IncompatibleStore);
    }
    // The coarse size filter also admits large inputs, failures and structured
    // results. Once dependencies clear, the decision depends only on this row.
    // Consume both index entries even when retaining the payload. A real item
    // update goes through replace and makes it eligible for inspection again.
    index(tx, c, ITEMS, &row, false).await?;
    let Some(body) = trim(&row) else { return Ok(0) };
    let saved = row["payload_json"]["value"]
        .as_str()
        .ok_or(Error::IncompatibleStore)?
        .len()
        .saturating_sub(body.len());
    // Keep the prior payload borrowed for read index maintenance. Do not copy
    // the discarded output or schedule the replacement based on its input size.
    let mut expired: Row = row
        .iter()
        .filter(|(name, _)| name.as_str() != "payload_json")
        .map(|(name, cell)| (name.clone(), cell.clone()))
        .collect();
    expired.insert("payload_json".into(), text_cell(&body));
    write_after_retention(tx, c, ITEMS, Some(&row), expired).await?;
    Ok(saved)
}

// A compaction affects only its provider's earlier ordinals. Read the compaction
// and the run on every page, including after a restart or a concurrent rollback.
// A protected thread keeps its ordinary idle deadline if this pass skips it.
async fn compact_page(
    tx: &mut Transaction,
    c: &ApplicationCatalog,
    now: i64,
    limit: usize,
) -> Result<Option<Value>> {
    let end = location(c, &format!("compact/{now:016x}0"));
    let Some((key, bytes)) = tx.scan(&location(c, "compact/"), &end, 1).await?.pop() else {
        return Ok(None);
    };
    let (id, after): (String, Option<Vec<u8>>) = decode(&bytes)?;
    let marker = read_row(tx, c, ITEMS, &[text_cell(&id)])
        .await?
        .ok_or(Error::IncompatibleStore)?
        .row;
    let at = timestamp(&marker).ok_or(Error::IncompatibleStore)?;
    if !compaction(&marker) || key != compact_key(c, &id, at) || at + 2 * DAY > now {
        return Err(Error::IncompatibleStore);
    }
    let tid = text(&marker, "thread_id")?;
    if blocked(tx, c, &tid).await? {
        tx.delete(key).await?;
        tx.put(parked(c, &tid, &id), encode(&(id, at, after))?)
            .await?;
        return Ok(Some(
            json!({"more":true,"scanned":0,"expired":0,"removed_bytes":0}),
        ));
    }
    let thread = read_row(tx, c, THREADS, &[text_cell(&tid)]).await?;
    let valid_run = if let Some(run) = nullable(&marker, "run_id")? {
        read_row(tx, c, RUNS, &[text_cell(&run)])
            .await?
            .is_some_and(|r| {
                r.row["thread_id"] == marker["thread_id"] && r.row["status"]["value"] == "completed"
            })
    } else {
        true
    };
    if !valid_run
        || thread
            .as_ref()
            .and_then(|t| deadline(&t.row, &marker))
            .is_none()
    {
        tx.delete(key).await?;
        return Ok(Some(
            json!({"more":true,"scanned":0,"expired":0,"removed_bytes":0}),
        ));
    }
    let prefix = body_prefix(c, &marker);
    let mut end = prefix.clone();
    end.extend_from_slice(format!("{:016x}", integer(&marker, "ordinal")?).as_bytes());
    let mut start = after.unwrap_or_else(|| prefix.clone());
    if !start.starts_with(&prefix) || start >= end {
        return Err(Error::IncompatibleStore);
    }
    start.push(0);
    let rows = tx.scan(&start, &end, limit).await?;
    let fetched = rows.len();
    let mut scanned = 0;
    let mut expired = 0;
    let mut removed = 0;
    let mut last = None;
    for (body, value) in rows {
        if scanned > 0 && tx.checkpoint_bytes() >= PAGE_BYTES {
            break;
        }
        scanned += 1;
        let item_id: String = decode(&value)?;
        let row = read_row(tx, c, ITEMS, &[text_cell(&item_id)])
            .await?
            .ok_or(Error::IncompatibleStore)?
            .row;
        if body_key(c, &row)? != body
            || row["thread_id"] != marker["thread_id"]
            || row["provider_thread_id"] != marker["provider_thread_id"]
            || integer(&row, "ordinal")? >= integer(&marker, "ordinal")?
        {
            return Err(Error::IncompatibleStore);
        }
        last = Some(body);
        if timestamp(&row).is_some_and(|time| time <= at) {
            let saved = expire(tx, c, row).await?;
            removed += saved;
            expired += usize::from(saved > 0);
        }
    }
    if scanned == limit || scanned < fetched {
        tx.put(key, encode(&(id, last))?).await?;
    } else {
        tx.delete(key).await?;
    }
    Ok(Some(
        json!({"more":true,"scanned":scanned,"expired":expired,"removed_bytes":removed}),
    ))
}

pub(crate) async fn page(session: &mut Session, now: i64) -> Result<Value> {
    session.transaction.require_write()?;
    read_index::ensure_ready(session).await?;
    // A very large individual row may fit alone but overflow after a
    // smaller one. Roll back all index and cursor changes before retrying.
    let before = session.transaction.checkpoint();
    match page_with_limit(session, now, PAGE).await {
        Err(Error::ResourceLimit(_)) => {
            session.transaction.restore(&before);
            page_with_limit(session, now, 1).await
        }
        result => result,
    }
}

async fn page_with_limit(session: &mut Session, now: i64, limit: usize) -> Result<Value> {
    let tx = &mut session.transaction;
    let c = &session.catalog;
    let state_key = location(c, "cursor");
    let mut cursor: Cursor = tx
        .get(&state_key)
        .await?
        .as_deref()
        .map(decode)
        .transpose()?
        .unwrap_or_default();
    if cursor.table > TABLES.len() {
        return Err(Error::IncompatibleStore);
    }
    let policy_key = location(c, "text-policy");
    match tx
        .get(&policy_key)
        .await?
        .as_deref()
        .map(decode::<u32>)
        .transpose()?
    {
        None => {
            // v1 consumed input-heavy rows without trimming them. Rebuild just
            // the item indexes once, using the same byte-bounded cursor. Pins
            // remain live and writes continue maintaining all existing indexes.
            if cursor.table == TABLES.len() {
                cursor.table -= 1;
                cursor.after = None;
            }
            tx.put(policy_key, encode(&2_u32)?).await?;
        }
        Some(2) => {}
        Some(_) => return Err(Error::IncompatibleStore),
    }
    if let Some(&name) = TABLES.get(cursor.table) {
        let prefix = row_prefix(&c.generation, name)?;
        let mut start = prefix.clone();
        if let Some(after) = &cursor.after {
            if after.len() != 64 || !after.bytes().all(|v| v.is_ascii_hexdigit()) {
                return Err(Error::IncompatibleStore);
            }
            start.extend_from_slice(after.as_bytes());
            start.push(0);
        }
        let (rows, truncated) = tx
            .scan_page(&start, &prefix_end(&prefix), limit, PAGE_BYTES)
            .await?;
        let scanned = rows.len();
        for (key, bytes) in rows {
            let row = decode_row(c, table(c, name)?, &key, &bytes)?;
            index(tx, c, name, &row.row, true).await?;
            cursor.after = Some(
                String::from_utf8(key[prefix.len()..].to_vec())
                    .map_err(|_| Error::IncompatibleStore)?,
            );
        }
        if !truncated && scanned < limit {
            cursor.table += 1;
            cursor.after = None;
        }
        tx.put(state_key, encode(&cursor)?).await?;
        return Ok(json!({"more":true,"scanned":scanned,"expired":0,"removed_bytes":0}));
    }
    // An unreadable dependency pins all history. Leave both queues intact.
    if blocked(tx, c, "").await? {
        return Ok(json!({"more":false,"scanned":0,"expired":0,"removed_bytes":0}));
    }
    let woke = wake_one(tx, c).await?;
    if let Some(result) = compact_page(tx, c, now, limit).await? {
        return Ok(result);
    }
    let start = location(c, "due/");
    let end = location(c, &format!("due/{now:016x}0"));
    let rows = tx.scan(&start, &end, limit).await?;
    let fetched = rows.len();
    let mut scanned = 0;
    let mut expired = 0;
    let mut removed = 0;
    for (key, bytes) in rows {
        if scanned > 0 && tx.checkpoint_bytes() >= PAGE_BYTES {
            break;
        }
        scanned += 1;
        let (id, due): (String, i64) = decode(&bytes)?;
        if key != due_key(c, &id, due) || due > now {
            return Err(Error::IncompatibleStore);
        }
        let Some(item) = read_row(tx, c, ITEMS, &[text_cell(&id)]).await? else {
            schedule(tx, c, &id, None).await?;
            continue;
        };
        let thread_id = text(&item.row, "thread_id")?;
        let Some(thread) = read_row(tx, c, THREADS, &[text_cell(&thread_id)]).await? else {
            schedule(tx, c, &id, Some(now + DAY)).await?;
            continue;
        };
        let due = deadline(&thread.row, &item.row).unwrap_or(now + DAY);
        if due > now || blocked(tx, c, &thread_id).await? {
            schedule(tx, c, &id, Some(due.max(now + DAY))).await?;
            continue;
        }
        let saved = expire(tx, c, item.row).await?;
        removed += saved;
        expired += usize::from(saved > 0);
    }
    Ok(
        json!({"more":woke || scanned==limit || scanned<fetched,"scanned":scanned,"expired":expired,"removed_bytes":removed}),
    )
}
