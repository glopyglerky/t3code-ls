use super::*;

const DAY: i64 = 86_400_000;

fn now() -> i64 {
    chrono::DateTime::parse_from_rfc3339(NOW)
        .unwrap()
        .timestamp_millis()
}

fn command(id: &str, tid: &str, ordinal: i64) -> Value {
    json!({"id":id,"threadId":tid,"runId":null,"nodeId":null,"providerThreadId":null,
        "providerTurnId":null,"parentItemId":null,"ordinal":ordinal,"type":"command_execution",
        "status":"completed","updatedAt":NOW,"input":"test","output":"x".repeat(8192),"exitCode":0})
}

async fn step(app: &mut ApplicationTransactions, at: i64, commit: bool) -> Value {
    app.begin("page").await.unwrap();
    let mut s = app.take("page").unwrap();
    let result = retention::page(&mut s, at).await;
    let page = app.finish("page", s, result).await.unwrap();
    if commit {
        app.commit("page").await.unwrap();
    } else {
        app.rollback("page").await.unwrap();
    }
    assert!(page["scanned"].as_u64().unwrap() <= 10);
    page
}

async fn pass(app: &mut ApplicationTransactions, at: i64) -> u64 {
    let mut count = 0;
    for _ in 0..100 {
        let result = step(app, at, true).await;
        count += result["expired"].as_u64().unwrap();
        if result["more"] == false {
            return count;
        }
    }
    panic!("queue did not drain");
}

async fn item(app: &mut ApplicationTransactions, id: &str) -> Value {
    app.begin("item").await.unwrap();
    let mut s = app.take("item").unwrap();
    let r = read_row(&mut s.transaction, &s.catalog, ITEMS, &[text_cell(id)])
        .await
        .unwrap()
        .unwrap();
    app.finish("item", s, Ok(())).await.unwrap();
    app.rollback("item").await.unwrap();
    serde_json::from_str(&text(&r.row, "payload_json").unwrap()).unwrap()
}

#[tokio::test]
async fn tool_retention_resumes_backfill_and_expires_once_after_rollback() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("seed").await.unwrap();
    apply(
        &mut app,
        "seed",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    for n in 1..=12 {
        let c = command(&format!("item{n}"), "thread", n);
        apply(&mut app, "seed", event("turn-item.updated", "thread", c))
            .await
            .unwrap();
    }
    app.commit("seed").await.unwrap();
    assert_eq!(step(&mut app, now(), true).await["more"], true);
    drop(app);
    drop(store);
    let store = fixture.connect().await;
    let mut app = ApplicationTransactions::new(store.clone());
    assert_eq!(pass(&mut app, now() + 29 * DAY).await, 0);
    let before = store.storage_statistics().await.unwrap();
    let at = now() + 30 * DAY;
    let page = step(&mut app, at, false).await;
    assert_eq!(page["expired"], 10);
    assert_eq!(item(&mut app, "item1").await, command("item1", "thread", 1));
    assert_eq!(pass(&mut app, at).await, 12);
    assert_eq!(pass(&mut app, at).await, 0);
    let mut expected = command("item1", "thread", 1);
    expected["output"] = json!("[truncated]\n".to_owned() + &"x".repeat(2000));
    expected["outputExpired"] = json!(true);
    assert_eq!(item(&mut app, "item1").await, expected);
    let after = store.storage_statistics().await.unwrap();
    assert!(before.stored_bytes > after.stored_bytes + 64_000);
    assert_eq!(after.reclaimable_bytes, 0);
    assert!(store.storage_compact().await.is_err());
    let backup = fixture.path().with_extension("backup");
    let evidence = store.storage_backup(backup.clone()).await.unwrap();
    assert!(store.storage_backup(backup.clone()).await.is_err());
    let restored = Store::open_local(&backup).await.unwrap();
    let mut restored_app = ApplicationTransactions::new(restored.clone());
    assert_eq!(item(&mut restored_app, "item1").await, expected);
    drop(restored_app);
    drop(restored);
    drop(app);
    drop(store);
    let offline = Store::open_exclusive(fixture.path()).await.unwrap();
    let compaction = offline.storage_compact().await.unwrap();
    let mut reopened = ApplicationTransactions::new(offline.clone());
    assert_eq!(item(&mut reopened, "item1").await, expected);
    eprintln!(
        "retention fixture {before:?} -> {after:?}, {compaction:?}, backup rows {}",
        evidence.rows
    );
}

#[tokio::test]
async fn tool_retention_rechecks_forks_work_and_subagent_age_after_indexing() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    assert_eq!(pass(&mut app, now()).await, 0);
    app.begin("seed").await.unwrap();
    for tid in [
        "thread", "forked", "sub", "failed", "side", "dynamic", "fresh",
    ] {
        let mut t = thread(tid);
        if tid == "sub" || tid == "dynamic" {
            t["lineage"]["relationshipToParent"] = json!("subagent");
        }
        if tid == "side" {
            t["lineage"]["sideChat"] = json!(true);
        }
        apply(&mut app, "seed", event("thread.created", tid, t))
            .await
            .unwrap();
        let mut c = command(tid, tid, 1);
        if tid == "failed" {
            c["exitCode"] = json!(1);
        }
        if tid == "dynamic" {
            c["type"] = json!("dynamic_tool");
            c["toolName"] = json!("read_file");
        }
        apply(&mut app, "seed", event("turn-item.updated", tid, c))
            .await
            .unwrap();
    }
    app.commit("seed").await.unwrap();
    assert_eq!(pass(&mut app, now() + 2 * DAY - 1).await, 0);
    assert_eq!(pass(&mut app, now() + 2 * DAY).await, 2);
    app.begin("change").await.unwrap();
    let mut fork = thread("child");
    fork["forkedFrom"] = json!({"type":"run","threadId":"forked","runId":"prior"});
    apply(&mut app, "change", event("thread.created", "child", fork))
        .await
        .unwrap();
    apply(
        &mut app,
        "change",
        event("run.created", "thread", run("r", 1)),
    )
    .await
    .unwrap();
    let mut fresh = command("fresh", "fresh", 1);
    fresh["updatedAt"] = json!("2026-12-09T12:34:56.123Z");
    apply(
        &mut app,
        "change",
        event("turn-item.updated", "fresh", fresh),
    )
    .await
    .unwrap();
    app.commit("change").await.unwrap();
    assert_eq!(pass(&mut app, now() + 30 * DAY).await, 0);
    for id in ["thread", "forked", "failed", "side", "fresh"] {
        assert_eq!(
            item(&mut app, id).await["output"].as_str().unwrap().len(),
            8192
        );
    }
}

#[tokio::test]
async fn tool_retention_compaction_is_scoped_paged_and_respects_time_and_rollback() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("seed").await.unwrap();
    apply(
        &mut app,
        "seed",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    let mut rolled = run("r", 1);
    rolled["status"] = json!("rolled_back");
    apply(&mut app, "seed", event("run.created", "thread", rolled))
        .await
        .unwrap();
    for n in 1..=17 {
        let mut v = command(&format!("c{n}"), "thread", n);
        if n == 13 {
            v["updatedAt"] = json!("2026-11-11T12:34:56.123Z");
        }
        if n == 14 || n == 16 {
            v["providerThreadId"] = json!("other");
        }
        if n == 15 || n == 16 {
            v["type"] = json!("compaction");
            v.as_object_mut().unwrap().remove("output");
            if n == 16 {
                v["runId"] = json!("r");
            }
        }
        apply(&mut app, "seed", event("turn-item.updated", "thread", v))
            .await
            .unwrap();
    }
    app.commit("seed").await.unwrap();
    assert_eq!(pass(&mut app, now() + 2 * DAY - 1).await, 0);
    let first = step(&mut app, now() + 2 * DAY, true).await;
    assert_eq!(first["more"], true);
    drop(app);
    let mut app = ApplicationTransactions::new(store.clone());
    assert_eq!(
        first["expired"].as_u64().unwrap() + pass(&mut app, now() + 2 * DAY).await,
        12
    );
    for n in [13, 14, 17] {
        assert_eq!(
            item(&mut app, &format!("c{n}")).await["output"]
                .as_str()
                .unwrap()
                .len(),
            8192
        );
    }
}

#[tokio::test]
async fn status_poll_does_not_require_a_writer_even_with_uncommitted_work() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    let detailed = store.storage_statistics().await.unwrap();
    app.begin("writing").await.unwrap();
    let poll = store.storage_footprint().await.unwrap();
    assert_eq!(
        poll.database_bytes,
        std::fs::metadata(fixture.path()).unwrap().len()
    );
    assert_eq!(
        poll.filesystem_bytes.is_some(),
        detailed.filesystem_bytes.is_some()
    );
    assert!(matches!(
        store.storage_statistics().await,
        Err(Error::WriterBusy)
    ));
    app.rollback("writing").await.unwrap();
}

#[tokio::test]
async fn tool_retention_consumes_body_entries_once_until_the_item_changes() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("seed").await.unwrap();
    apply(
        &mut app,
        "seed",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    let mut large = command("large", "thread", 1);
    large["input"] = json!("i".repeat(8192));
    let mut failed = command("failed", "thread", 2);
    failed["exitCode"] = json!(1);
    let marker = |id: &str, ordinal| {
        let mut v = command(id, "thread", ordinal);
        v["type"] = json!("compaction");
        v.as_object_mut().unwrap().remove("output");
        v
    };
    for value in [
        large.clone(),
        failed.clone(),
        marker("a", 3),
        marker("b", 4),
    ] {
        apply(
            &mut app,
            "seed",
            event("turn-item.updated", "thread", value),
        )
        .await
        .unwrap();
    }
    app.commit("seed").await.unwrap();
    assert_eq!(pass(&mut app, now()).await, 0);
    let due = now() + 2 * DAY;
    assert_eq!(step(&mut app, due, false).await["expired"], 1);
    assert_eq!(item(&mut app, "large").await, large);
    let first = step(&mut app, due, true).await;
    assert_eq!(first["scanned"], 2);
    assert_eq!(first["expired"], 1);
    drop(app);
    let mut app = ApplicationTransactions::new(store.clone());
    assert_eq!(step(&mut app, due, true).await["scanned"], 0);
    assert_eq!(step(&mut app, due, true).await["scanned"], 0);
    let expired = item(&mut app, "large").await;
    assert_eq!(
        expired["input"],
        "i".repeat(2016) + "\n[4160 characters removed]\n" + &"i".repeat(2016)
    );
    assert_eq!(expired["outputExpired"], true);
    assert_eq!(item(&mut app, "failed").await, failed);

    // An actual correction must re-admit the item after the old index was consumed.
    failed["exitCode"] = json!(0);
    app.begin("correct").await.unwrap();
    apply(
        &mut app,
        "correct",
        event("turn-item.updated", "thread", failed),
    )
    .await
    .unwrap();
    app.commit("correct").await.unwrap();
    assert_eq!(pass(&mut app, now() + 30 * DAY).await, 1);
    assert_eq!(item(&mut app, "failed").await["outputExpired"], true);
}

#[tokio::test]
async fn tool_retention_retries_compaction_only_after_last_live_pin_clears() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("seed").await.unwrap();
    apply(
        &mut app,
        "seed",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    for (id, ordinal) in [("busy", 1), ("other", 2)] {
        apply(
            &mut app,
            "seed",
            event("run.created", "thread", run(id, ordinal)),
        )
        .await
        .unwrap();
    }
    let mut marker = command("compact", "thread", 2);
    marker["type"] = json!("compaction");
    marker["runId"] = json!("busy");
    marker.as_object_mut().unwrap().remove("output");
    for body in [
        command("eligible", "thread", 1),
        marker,
        command("after", "thread", 3),
    ] {
        apply(&mut app, "seed", event("turn-item.updated", "thread", body))
            .await
            .unwrap();
    }
    app.commit("seed").await.unwrap();
    let due = now() + 2 * DAY;
    assert_eq!(pass(&mut app, due).await, 0);
    assert_eq!(step(&mut app, due, true).await["more"], false);
    drop(app);
    let mut app = ApplicationTransactions::new(store.clone());
    for (id, ordinal) in [("busy", 1), ("other", 2)] {
        let mut done = run(id, ordinal);
        done["status"] = json!("completed");
        app.begin("release").await.unwrap();
        apply(&mut app, "release", event("run.updated", "thread", done))
            .await
            .unwrap();
        app.commit("release").await.unwrap();
        if id == "busy" {
            assert_eq!(pass(&mut app, due).await, 0);
        }
    }
    // Rollback must leave the wake-up or its original marker recoverable.
    step(&mut app, due, false).await;
    assert_eq!(item(&mut app, "eligible").await["output"], "x".repeat(8192));
    drop(app);
    let mut app = ApplicationTransactions::new(store.clone());
    assert_eq!(pass(&mut app, due).await, 1);
    assert_eq!(item(&mut app, "eligible").await["outputExpired"], true);
    assert_eq!(item(&mut app, "after").await["output"], "x".repeat(8192));
    assert_eq!(step(&mut app, due, true).await["more"], false);
}

#[tokio::test]
async fn tool_retention_resumes_a_partial_page_and_rechecks_a_replaced_marker() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("seed").await.unwrap();
    apply(
        &mut app,
        "seed",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    for n in 1..=12 {
        let body = command(&format!("body-{n}"), "thread", n);
        apply(&mut app, "seed", event("turn-item.updated", "thread", body))
            .await
            .unwrap();
    }
    let marker = |id: &str, n| {
        let mut item = command(id, "thread", n);
        item["type"] = json!("compaction");
        item.as_object_mut().unwrap().remove("output");
        item
    };
    // A failed replacement must revoke its old parked cursor.
    for body in [
        marker("first", 13),
        marker("second", 15),
        command("late", "thread", 14),
    ] {
        apply(&mut app, "seed", event("turn-item.updated", "thread", body))
            .await
            .unwrap();
    }
    app.commit("seed").await.unwrap();
    assert_eq!(pass(&mut app, now()).await, 0);
    let due = now() + 2 * DAY;
    assert_eq!(step(&mut app, due, true).await["expired"], 10);
    app.begin("pin").await.unwrap();
    apply(
        &mut app,
        "pin",
        event("run.created", "thread", run("busy", 1)),
    )
    .await
    .unwrap();
    app.commit("pin").await.unwrap();
    assert_eq!(pass(&mut app, due).await, 0);
    app.begin("release").await.unwrap();
    let mut replaced = marker("second", 15);
    replaced["status"] = json!("failed");
    apply(
        &mut app,
        "release",
        event("turn-item.updated", "thread", replaced),
    )
    .await
    .unwrap();
    let mut done = run("busy", 1);
    done["status"] = json!("completed");
    apply(&mut app, "release", event("run.updated", "thread", done))
        .await
        .unwrap();
    app.commit("release").await.unwrap();
    drop(app);
    let mut app = ApplicationTransactions::new(store.clone());
    assert_eq!(pass(&mut app, due).await, 2);
    assert_eq!(item(&mut app, "late").await["output"], "x".repeat(8192));
    assert_eq!(step(&mut app, due, true).await["more"], false);
}

// Historical databases predate the ingestion cap. Each row fits an OMDB
// transaction, but this group cannot be read in one observation budget.
#[tokio::test]
async fn tool_retention_backfills_and_expires_large_pages_without_skipping_rows() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("thread").await.unwrap();
    apply(
        &mut app,
        "thread",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    app.commit("thread").await.unwrap();
    for n in 1..=9 {
        let mut value = command(&format!("large{n}"), "thread", n);
        value["output"] = json!("x".repeat(2 * 1024 * 1024));
        app.begin("one").await.unwrap();
        apply(&mut app, "one", event("turn-item.updated", "thread", value))
            .await
            .unwrap();
        app.commit("one").await.unwrap();
    }
    assert_eq!(pass(&mut app, now()).await, 0);
    let due = now() + 30 * DAY;
    let rolled_back = step(&mut app, due, false).await;
    assert_eq!(rolled_back["expired"], 1);
    assert_eq!(rolled_back["more"], true);
    let first = step(&mut app, due, true).await;
    assert_eq!(first, rolled_back);
    drop(app);
    drop(store);
    let store = fixture.connect().await;
    let mut app = ApplicationTransactions::new(store);
    assert_eq!(pass(&mut app, due).await, 8);
    assert_eq!(pass(&mut app, due).await, 0);
    for n in 1..=9 {
        let mut expected = command(&format!("large{n}"), "thread", n);
        expected["output"] = json!("[truncated]\n".to_owned() + &"x".repeat(2000));
        expected["outputExpired"] = json!(true);
        assert_eq!(item(&mut app, &format!("large{n}")).await, expected);
    }
}

#[tokio::test]
async fn tool_retention_resumes_a_short_compaction_page_cut_by_bytes() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("seed").await.unwrap();
    apply(
        &mut app,
        "seed",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    for n in 1..=5 {
        let mut value = command(&format!("step{n}"), "thread", n);
        if n == 4 {
            value["type"] = json!("compaction");
            value.as_object_mut().unwrap().remove("output");
        } else if n == 1 {
            value["output"] = json!("x".repeat(1024 * 1024));
        }
        apply(
            &mut app,
            "seed",
            event("turn-item.updated", "thread", value),
        )
        .await
        .unwrap();
    }
    app.commit("seed").await.unwrap();
    assert_eq!(pass(&mut app, now()).await, 0);
    let due = now() + 2 * DAY;
    let first = step(&mut app, due, false).await;
    assert_eq!(first["scanned"], 1);
    assert_eq!(first["expired"], 1);
    assert_eq!(first["more"], true);
    assert_eq!(step(&mut app, due, true).await, first);
    drop(app);
    let mut app = ApplicationTransactions::new(store.clone());
    assert_eq!(pass(&mut app, due).await, 2);
    assert_eq!(pass(&mut app, due).await, 0);
    assert_eq!(item(&mut app, "step5").await, command("step5", "thread", 5));
}

#[tokio::test]
async fn tool_retention_caps_old_inputs_without_losing_short_output_or_command_verdict() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("seed").await.unwrap();
    apply(
        &mut app,
        "seed",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    let mut input_only = command("input-only", "thread", 1);
    input_only["input"] = json!("a".repeat(128 * 1024));
    input_only["output"] = json!("short verdict");
    let mut verdict = command("verdict", "thread", 2);
    verdict["output"] = json!("z".repeat(8192) + "VERDICT: all checks passed 🐟");
    let mut dynamic = command("dynamic-input", "thread", 3);
    dynamic["type"] = json!("dynamic_tool");
    dynamic["toolName"] = json!("read_file");
    dynamic["input"] = json!({"path":"/fixture/path", "nested":[{"text":"b".repeat(8192)}],
        "image":{"type":"image","mimeType":"image/png","data":"q".repeat(8192)}});
    dynamic["output"] = json!("small read result");
    let mut failed = input_only.clone();
    failed["id"] = json!("input-failed");
    failed["exitCode"] = json!(1);
    let mut no_saving = command("no-saving", "thread", 4);
    no_saving["output"] = json!("x".repeat(2001));
    no_saving["diagnostic"] = json!("keep".repeat(2048));
    for value in [&input_only, &verdict, &dynamic, &failed, &no_saving] {
        apply(
            &mut app,
            "seed",
            event("turn-item.updated", "thread", value.clone()),
        )
        .await
        .unwrap();
    }
    app.commit("seed").await.unwrap();
    assert_eq!(pass(&mut app, now()).await, 0);
    let before = store.storage_statistics().await.unwrap();
    let due = now() + 30 * DAY;
    let rolled_back = step(&mut app, due, false).await;
    assert_eq!(rolled_back["expired"], 3);
    assert_eq!(item(&mut app, "input-only").await, input_only);
    assert_eq!(step(&mut app, due, true).await, rolled_back);
    drop(app);
    drop(store);
    let store = fixture.connect().await;
    let mut app = ApplicationTransactions::new(store.clone());
    assert_eq!(pass(&mut app, due).await, 0);
    let kept = item(&mut app, "input-only").await;
    assert_eq!(kept["output"], input_only["output"]);
    assert!(kept.get("outputExpired").is_none());
    assert!(kept["input"].as_str().unwrap().len() < 4096);
    let kept_verdict = item(&mut app, "verdict").await;
    assert!(
        kept_verdict["output"]
            .as_str()
            .unwrap()
            .ends_with("VERDICT: all checks passed 🐟")
    );
    assert_eq!(kept_verdict["outputExpired"], true);
    let kept_dynamic = item(&mut app, "dynamic-input").await;
    assert_eq!(kept_dynamic["input"]["image"], dynamic["input"]["image"]);
    assert_eq!(kept_dynamic["input"]["path"], dynamic["input"]["path"]);
    assert_eq!(kept_dynamic["output"], dynamic["output"]);
    assert!(
        kept_dynamic["input"]["nested"][0]["text"]
            .as_str()
            .unwrap()
            .len()
            < 4096
    );
    assert_eq!(item(&mut app, "input-failed").await, failed);
    assert_eq!(item(&mut app, "no-saving").await, no_saving);
    let after = store.storage_statistics().await.unwrap();
    assert!(before.stored_bytes > after.stored_bytes + 125_000);
    eprintln!(
        "input retention stored bytes: {} -> {}; saved {}, page removed_bytes {}",
        before.stored_bytes,
        after.stored_bytes,
        before.stored_bytes - after.stored_bytes,
        rolled_back["removed_bytes"]
    );
}

#[tokio::test]
async fn tool_retention_reindexes_previously_consumed_inputs_once_with_rollback_and_restart() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("seed").await.unwrap();
    apply(
        &mut app,
        "seed",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    for n in 1..=12 {
        let mut value = command(&format!("old-input{n}"), "thread", n);
        value["input"] = json!("a".repeat(8192));
        value["output"] = json!("small output");
        apply(
            &mut app,
            "seed",
            event("turn-item.updated", "thread", value),
        )
        .await
        .unwrap();
    }
    app.commit("seed").await.unwrap();
    assert_eq!(pass(&mut app, now()).await, 0);
    // Model the old policy's completed index: it consumed these bodies without
    // changing their payload, leaving no item or due entries and no v2 mark.
    app.begin("v1").await.unwrap();
    let mut session = app.take("v1").unwrap();
    for suffix in ["text-policy", "item/", "body/", "due/"] {
        let prefix = key(&session.catalog, &format!("output-retention/v1/{suffix}"));
        let rows = session
            .transaction
            .scan(&prefix, &prefix_end(&prefix), 100)
            .await
            .unwrap();
        for (key, _) in rows {
            session.transaction.delete(key).await.unwrap();
        }
    }
    app.finish("v1", session, Ok(())).await.unwrap();
    app.commit("v1").await.unwrap();
    let at = now() + 30 * DAY;
    let rebuilt = step(&mut app, at, false).await;
    assert_eq!(rebuilt["scanned"], 10);
    assert_eq!(rebuilt["expired"], 0);
    assert_eq!(step(&mut app, at, true).await, rebuilt);
    drop(app);
    drop(store);
    let store = fixture.connect().await;
    let mut app = ApplicationTransactions::new(store);
    assert_eq!(pass(&mut app, at).await, 12);
    assert_eq!(pass(&mut app, at).await, 0);
    assert_eq!(step(&mut app, at, true).await["scanned"], 0);
    for n in 1..=12 {
        let value = item(&mut app, &format!("old-input{n}")).await;
        assert_eq!(value["output"], "small output");
        assert!(value["input"].as_str().unwrap().len() < 4096);
    }
}
