//! Migration 094: first ordinal per string message identity without visiting bodies.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Witness {
    thread: String,
    message: String,
    item: String,
    ordinal: i64,
}

pub(super) fn message_id(raw: &str) -> Result<Option<String>> {
    let Ok(Some(fields)) = object_fields(raw) else {
        return Ok(None);
    };
    let Some(encoded) = field(&fields, "messageId") else {
        return Ok(None);
    };
    let value: Value = serde_json::from_str(encoded).map_err(|_| Error::IncompatibleStore)?;
    Ok(value.as_str().map(str::to_owned))
}

fn witness(row: &Map<String, Value>) -> Result<Option<Witness>> {
    if !["user_message", "assistant_message"].contains(&text(row, "type")?.as_str()) {
        return Ok(None);
    }
    let value = if let Some(value) = row.get("_native_message_id") {
        Some(value.clone())
    } else {
        message_id(&text(row, "payload_json")?)?.map(|id| text_cell(&id))
    };
    let Some(value) = value else {
        return Ok(None);
    };
    if value.get("type").and_then(Value::as_str) != Some("text") {
        return Ok(None);
    }
    let message = value
        .get("value")
        .and_then(Value::as_str)
        .ok_or(Error::IncompatibleStore)?
        .to_owned();
    Ok(Some(Witness {
        thread: text(row, "thread_id")?,
        message,
        item: text(row, "turn_item_id")?,
        ordinal: integer(row, "ordinal")?,
    }))
}
fn thread_prefix(catalog: &ApplicationCatalog, thread: &str) -> Vec<u8> {
    location(
        catalog,
        &format!("message-ordinal/{}/", request_digest(&json!(thread))),
    )
}
fn group_prefix(catalog: &ApplicationCatalog, w: &Witness) -> Vec<u8> {
    let mut key = thread_prefix(catalog, &w.thread);
    key.extend_from_slice(format!("{}/", request_digest(&json!(w.message))).as_bytes());
    key
}
fn key(catalog: &ApplicationCatalog, w: &Witness) -> Vec<u8> {
    let mut key = group_prefix(catalog, w);
    let ordered = (w.ordinal as u64) ^ (1u64 << 63);
    key.extend_from_slice(format!("{ordered:016x}/{}", request_digest(&json!(w.item))).as_bytes());
    key
}
pub(super) async fn insert(
    tx: &mut Transaction,
    catalog: &ApplicationCatalog,
    row: &Map<String, Value>,
) -> Result<()> {
    if let Some(w) = witness(row)? {
        let key = key(catalog, &w);
        if let Some(bytes) = tx.get(&key).await? {
            if decode::<Witness>(&bytes)? != w {
                return Err(Error::IncompatibleStore);
            }
        }
        tx.put(key, encode(&w)?).await?;
    }
    Ok(())
}
pub(super) async fn remove(
    tx: &mut Transaction,
    catalog: &ApplicationCatalog,
    row: &Map<String, Value>,
    strict: bool,
) -> Result<()> {
    if let Some(w) = witness(row)? {
        let key = key(catalog, &w);
        match tx.get(&key).await? {
            Some(bytes) if decode::<Witness>(&bytes)? == w => {
                tx.delete(key).await?;
            }
            None if !strict => (),
            _ => return Err(Error::IncompatibleStore),
        }
    }
    Ok(())
}
async fn first(
    session: &mut Session,
    thread: &str,
    start: &[u8],
    end: &[u8],
) -> Result<Option<Witness>> {
    let page = session.transaction.scan(start, end, 1).await?;
    let Some((stored, bytes)) = page.first() else {
        return Ok(None);
    };
    let w: Witness = decode(bytes)?;
    if w.thread != thread || key(&session.catalog, &w) != *stored {
        return Err(Error::IncompatibleStore);
    }
    let source = window::read_metadata(session, ITEMS, &w.item)
        .await?
        .ok_or(Error::IncompatibleStore)?;
    if witness(&source.row)?.as_ref() != Some(&w) {
        return Err(Error::IncompatibleStore);
    }
    Ok(Some(w))
}
pub(crate) async fn message_ordinals(
    session: &mut Session,
    thread: &str,
    ids: Option<&BTreeSet<String>>,
) -> Result<BTreeMap<String, i64>> {
    ensure_ready(session).await?;
    let mut result = BTreeMap::new();
    if let Some(ids) = ids {
        for message in ids {
            let prefix = group_prefix(
                &session.catalog,
                &Witness {
                    thread: thread.into(),
                    message: message.clone(),
                    item: String::new(),
                    ordinal: 0,
                },
            );
            if let Some(w) = first(session, thread, &prefix, &prefix_end(&prefix)).await? {
                if w.message != *message {
                    return Err(Error::IncompatibleStore);
                }
                result.insert(w.message, w.ordinal);
            }
        }
    } else {
        let prefix = thread_prefix(&session.catalog, thread);
        let end = prefix_end(&prefix);
        let mut cursor = prefix;
        while let Some(w) = first(session, thread, &cursor, &end).await? {
            cursor = prefix_end(&group_prefix(&session.catalog, &w));
            result.insert(w.message, w.ordinal);
        }
    }
    Ok(result)
}
