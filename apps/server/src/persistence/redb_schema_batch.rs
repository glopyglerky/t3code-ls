//! One staged generation for a supported dependency batch, independent of history length.
use super::*;
use crate::application_json::{field, object_fields, render_fields, set_field};
const THREADS: &str = "orchestration_v2_projection_threads";
const OUTBOX: &str = "orchestration_v2_effect_outbox";

pub(crate) fn batch_lineage_key(catalog: &ApplicationCatalog) -> Vec<u8> {
    store_key(&format!(
        "application/generation/{}/metadata/native-batch-upgrade-96",
        catalog.generation
    ))
}
fn progress_key(catalog: &ApplicationCatalog) -> Vec<u8> {
    store_key(&format!(
        "application/generation/{}/metadata/batch96-progress",
        catalog.generation
    ))
}
fn title_prefix(catalog: &ApplicationCatalog) -> Vec<u8> {
    store_key(&format!(
        "application/generation/{}/metadata/batch96-title-jobs/",
        catalog.generation
    ))
}
fn title_key(catalog: &ApplicationCatalog, thread: &str, command: &str) -> Vec<u8> {
    let mut key = title_prefix(catalog);
    key.extend_from_slice(request_digest(&json!([thread, command])).as_bytes());
    key
}
pub(super) fn target_batch(
    source: &ApplicationCatalog,
    current: &Definition,
) -> ApplicationCatalog {
    let mut target = source.clone();
    target.schema = current.schema.clone();
    target.generation = request_digest(&json!([
        "native-batch-upgrade-96",
        source.generation,
        current.schema
    ]));
    target
}
fn supported(source: &ApplicationCatalog, migrations: &[Migration]) -> Result<usize> {
    for previous in [
        previous_definition()?,
        definition_88()?,
        definition_89()?,
        definition_91()?,
        definition_92()?,
        definition_93()?,
        definition_94()?,
        definition_95()?,
    ] {
        if previous.schema == source.schema && previous.migrations == migrations {
            let version = migrations.len();
            if version <= 89 && source.event_layout.is_some() {
                return Err(Error::IncompatibleStore);
            }
            return Ok(version);
        }
    }
    Err(Error::IncompatibleStore)
}
pub(super) async fn validate_lineage(
    tx: &mut Transaction,
    catalog: &ApplicationCatalog,
    imported_generation: &str,
    table_count: u64,
) -> Result<bool> {
    let Some(bytes) = tx.get(&batch_lineage_key(catalog)).await? else {
        return Ok(false);
    };
    let lineage: ImportLineage =
        serde_json::from_slice(&bytes).map_err(|_| Error::IncompatibleStore)?;
    let current = definition()?;
    let mut expected = target_batch(&lineage.source, &current);
    allow_later_activation(&mut expected, catalog);
    if lineage.version != 1
        || lineage.source.generation == catalog.generation
        || expected != *catalog
    {
        return Err(Error::IncompatibleStore);
    }
    validate_history(tx, catalog, &current.migrations).await?;
    let prior = history(tx, &lineage.source, 95).await?;
    supported(&lineage.source, &prior)?;
    for key in [
        lineage_key as fn(&ApplicationCatalog) -> Vec<u8>,
        lineage_89_key,
        lineage_91_key,
        lineage_92_key,
        lineage_94_key,
    ] {
        if tx.get(&key(catalog)).await? != tx.get(&key(&lineage.source)).await? {
            return Err(Error::IncompatibleStore);
        }
    }
    if lineage.source.generation == imported_generation {
        if lineage.source.schema.tables.len() as u64 != table_count {
            return Err(Error::IncompatibleStore);
        }
    } else {
        validate_through_94(tx, &lineage.source, imported_generation, table_count).await?;
    }
    Ok(true)
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Progress {
    version: u8,
    source_migrations: usize,
    generation_copies: u8,
    canonical_passes: u8,
    copied_keys: u64,
    canonical_rows: u64,
    outbox_rows: u64,
    repaired_titles: u64,
}
#[derive(Clone, Copy, Debug)]
enum Pass {
    Copy,
    TitleJobs,
    Rows,
    ProjectEvents,
    CleanupTitles,
}

/// SQL TEXT affinity for valid application request identifiers. Unsupported real
/// encodings fail the upgrade before publication rather than clearing a live job.
fn request_key(raw: &str) -> Result<Option<String>> {
    let value: Value = serde_json::from_str(raw).map_err(|_| Error::IncompatibleStore)?;
    Ok(match value {
        Value::Null => None,
        Value::String(value) => Some(value),
        Value::Bool(value) => Some(i64::from(value).to_string()),
        Value::Number(value) => Some(
            value
                .as_i64()
                .ok_or_else(|| {
                    Error::Invalid(
                        "real title request identifiers are unsupported; source retained".into(),
                    )
                })?
                .to_string(),
        ),
        Value::Object(_) | Value::Array(_) => Some(raw.into()),
    })
}
async fn repair_title(
    tx: &mut Transaction,
    target: &ApplicationCatalog,
    row: &mut Map<String, Value>,
) -> Result<bool> {
    let raw = text(row, "payload_json")?;
    let Ok(Some(mut fields)) = object_fields(&raw) else {
        return Ok(false);
    };
    let Some(marker) = field(&fields, "titleRegeneration") else {
        return Ok(false);
    };
    let Some(title) = object_fields(marker)? else {
        return Ok(false);
    };
    let command = field(&title, "requestId")
        .map(request_key)
        .transpose()?
        .flatten();
    if let Some(command) = command {
        let thread = text(row, "thread_id")?;
        if let Some(bytes) = tx.get(&title_key(target, &thread, &command)).await? {
            let witness: (String, String) =
                serde_json::from_slice(&bytes).map_err(|_| Error::IncompatibleStore)?;
            if witness != (thread, command) {
                return Err(Error::IncompatibleStore);
            }
            return Ok(false);
        }
    }
    set_field(&mut fields, "titleRegeneration", "null".into());
    row.insert("payload_json".into(), text_cell(&render_fields(&fields)));
    Ok(true)
}
fn canonical_table(source: &ApplicationCatalog, key: &[u8]) -> Result<String> {
    let root = store_key(&format!(
        "application/generation/{}/row/",
        source.generation
    ));
    let suffix = key
        .strip_prefix(root.as_slice())
        .ok_or(Error::IncompatibleStore)?;
    let hex = suffix
        .split(|byte| *byte == b'/')
        .next()
        .ok_or(Error::IncompatibleStore)?;
    if hex.len() % 2 != 0 {
        return Err(Error::IncompatibleStore);
    }
    let bytes = hex
        .chunks_exact(2)
        .map(|pair| {
            u8::from_str_radix(
                std::str::from_utf8(pair).map_err(|_| Error::IncompatibleStore)?,
                16,
            )
            .map_err(|_| Error::IncompatibleStore)
        })
        .collect::<Result<Vec<_>>>()?;
    let name = String::from_utf8(bytes).map_err(|_| Error::IncompatibleStore)?;
    table(source, &name)?;
    Ok(name)
}
async fn convert_row(
    tx: &mut Transaction,
    source: &ApplicationCatalog,
    target: &ApplicationCatalog,
    version: usize,
    key: &[u8],
    bytes: &[u8],
    progress: &mut Progress,
) -> Result<()> {
    let name = canonical_table(source, key)?;
    let old = decode_row(source, table(source, &name)?, key, bytes)?;
    match name.as_str() {
        MESSAGES if version == 80 => {
            transform(tx, source, target, Stage::Messages, key, bytes).await?
        }
        PROJECTS if version == 80 => {
            transform(tx, source, target, Stage::Projects, key, bytes).await?
        }
        "auth_pairing_links" if version <= 89 => {
            transform(tx, source, target, Stage::Links, key, bytes).await?
        }
        "auth_sessions" if version <= 89 => {
            transform(tx, source, target, Stage::Sessions, key, bytes).await?
        }
        ITEMS => {
            let primary = old.key;
            let mut row = old.row;
            if version < 95 {
                row.insert(
                    "inline_work_output".into(),
                    int_cell(i64::from(
                        crate::application_projections::inline_work_output(
                            &text(&row, "type")?,
                            &text(&row, "payload_json")?,
                        ),
                    )),
                );
            } else if ![0, 1].contains(&integer(&row, "inline_work_output")?) {
                return Err(Error::IncompatibleStore);
            }
            if version == 80 {
                crate::application_turn_item_counts::replace(tx, target, None, Some(&row)).await?;
            }
            let destination = row_key(&target.generation, &name, &primary)?;
            // The staged row still has its exact validated predecessor shape.
            // A generic upsert would incorrectly decode it using the new schema.
            if tx.get(&destination).await?.as_deref() != Some(bytes) {
                return Err(Error::IncompatibleStore);
            }
            crate::application::validate_row(table(target, &name)?, &primary, &row)?;
            tx.put(
                destination,
                encode_row(&ApplicationRow { key: primary, row })?,
            )
            .await?;
        }
        THREADS => {
            let mut row = old.row;
            if repair_title(tx, target, &mut row).await? {
                progress.repaired_titles += 1;
                write_row(tx, target, &name, row).await?;
            }
        }
        _ => (),
    }
    Ok(())
}
impl Store {
    pub(crate) async fn upgrade_application_batch(
        &self,
        source: ApplicationCatalog,
        current: Definition,
    ) -> Result<BootstrapResult> {
        self.db.require_exclusive()?;
        let prior = self.application_migrations().await?;
        let version = supported(&source, &prior)?;
        // Validate an existing immutable import chain before any staging writes.
        self.application_import().await?;
        let target = target_batch(&source, &current);
        self.upgrade_stage(&source, &target, Stage::Clear).await?;
        let mut progress = Progress {
            version: 1,
            source_migrations: version,
            generation_copies: 1,
            canonical_passes: 1,
            copied_keys: 0,
            canonical_rows: 0,
            outbox_rows: 0,
            repaired_titles: 0,
        };
        for pass in [Pass::Copy, Pass::TitleJobs, Pass::Rows] {
            progress = self.batch_pass(&source, &target, pass, progress).await?;
            #[cfg(test)]
            {
                let boundary = match pass {
                    Pass::Copy => "after-copy",
                    Pass::TitleJobs => "after-jobs",
                    _ => "after-transform",
                };
                if std::env::var("T3_BATCH96_FAULT").ok().as_deref() == Some(boundary) {
                    std::process::exit(75);
                }
            }
        }
        if version == 80 {
            progress = self
                .batch_pass(&source, &target, Pass::ProjectEvents, progress)
                .await?;
        }
        self.batch_pass(&source, &target, Pass::CleanupTitles, progress)
            .await?;
        #[cfg(test)]
        if std::env::var("T3_BATCH96_FAULT").ok().as_deref() == Some("before-publish") {
            std::process::exit(75);
        }
        let lineage = batch_lineage_key(&target);
        let result = self
            .publish_upgrade(source, target, current.migrations, prior.len(), lineage)
            .await;
        #[cfg(test)]
        if let Err(error) = &result {
            eprintln!("batch96 publish: {:?}", error);
        }
        result
    }
    async fn batch_pass(
        &self,
        source: &ApplicationCatalog,
        target: &ApplicationCatalog,
        pass: Pass,
        mut progress: Progress,
    ) -> Result<Progress> {
        let prefix = match pass {
            Pass::Copy => super::prefix(&source.generation),
            Pass::TitleJobs => row_prefix(&source.generation, OUTBOX)?,
            Pass::Rows => store_key(&format!(
                "application/generation/{}/row/",
                source.generation
            )),
            Pass::ProjectEvents => row_prefix(&source.generation, EVENTS)?,
            Pass::CleanupTitles => title_prefix(target),
        };
        let mut after = None;
        let mut limit = PAGE;
        loop {
            match self
                .batch_page(
                    source,
                    target,
                    pass,
                    &prefix,
                    after.as_deref(),
                    limit,
                    &progress,
                )
                .await
            {
                Ok((next, cursor, done)) => {
                    progress = next;
                    if done {
                        return Ok(progress);
                    }
                    after = cursor;
                }
                Err(Error::ResourceLimit(_)) if limit > 1 => limit = (limit / 2).max(1),
                Err(error) => {
                    #[cfg(test)]
                    eprintln!(
                        "batch96 phase {:?} v{}: {:?}",
                        pass, progress.source_migrations, error
                    );
                    return Err(error);
                }
            }
        }
    }
    async fn batch_page(
        &self,
        source: &ApplicationCatalog,
        target: &ApplicationCatalog,
        pass: Pass,
        prefix: &[u8],
        after: Option<&[u8]>,
        limit: usize,
        progress: &Progress,
    ) -> Result<(Progress, Option<Vec<u8>>, bool)> {
        let mut tx = self
            .db
            .begin_reserved(Duration::from_secs(5), Duration::from_secs(300))
            .await?;
        if decode_catalog(
            &tx.get(&schema_key())
                .await?
                .ok_or(Error::IncompatibleStore)?,
        )? != *source
        {
            return Err(Error::IncompatibleStore);
        }
        let mut cursor = after.map(<[u8]>::to_vec).unwrap_or_else(|| prefix.into());
        if after.is_some() {
            cursor.push(0);
        }
        let page = tx.scan(&cursor, &end(prefix), limit).await?;
        let done = page.len() < limit;
        let mut next = progress.clone();
        let mut last = None;
        for (key, bytes) in page {
            match pass {
                Pass::Copy => {
                    let suffix = key.strip_prefix(prefix).ok_or(Error::IncompatibleStore)?;
                    if !suffix.starts_with(b"projection-reads/v1/")
                        || suffix.starts_with(b"projection-reads/v1/order/")
                        || suffix.starts_with(b"projection-reads/v1/next-order/")
                    {
                        let mut dest = super::prefix(&target.generation);
                        dest.extend_from_slice(suffix);
                        tx.put(dest, bytes).await?;
                    }
                    next.copied_keys += 1;
                }
                Pass::TitleJobs => {
                    let row = decode_row(source, table(source, OUTBOX)?, &key, &bytes)?.row;
                    next.outbox_rows += 1;
                    if text(&row, "effect_type")? == "thread-title.generate"
                        && matches!(text(&row, "status")?.as_str(), "pending" | "running")
                    {
                        let thread = text(&row, "thread_id")?;
                        let command = text(&row, "command_id")?;
                        tx.put(
                            title_key(target, &thread, &command),
                            encode(&(thread, command))?,
                        )
                        .await?;
                    }
                }
                Pass::Rows => {
                    let converted = convert_row(
                        &mut tx,
                        source,
                        target,
                        next.source_migrations,
                        &key,
                        &bytes,
                        &mut next,
                    )
                    .await;
                    #[cfg(test)]
                    if let Err(error) = &converted {
                        eprintln!(
                            "batch96 row table {:?}: {:?}",
                            canonical_table(source, &key),
                            error
                        );
                    }
                    converted?;
                    next.canonical_rows += 1;
                }
                Pass::ProjectEvents => {
                    transform(&mut tx, source, target, Stage::ProjectEvents, &key, &bytes).await?
                }
                Pass::CleanupTitles => tx.delete(key.clone()).await?,
            }
            last = Some(key);
        }
        tx.put(progress_key(target), encode(&next)?).await?;
        tx.commit().await?;
        Ok((next, last, done))
    }
}
