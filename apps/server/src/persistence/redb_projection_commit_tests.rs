use super::*;
use crate::application::{ApplicationSchema, ApplicationTable};
use crate::test_support::TestFixture;

const NOW: &str = "2026-11-10T12:34:56.123Z";

#[tokio::test]
async fn historical_unreadable_provider_payload_can_be_audited_without_releasing_ownership() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    let mut row = spec(PROVIDER_THREADS)
        .columns
        .iter()
        .map(|(name, kind)| {
            let value = match kind {
                T => text_cell("fixture"),
                I => int_cell(1),
                NT | NI => nullable_cell(None),
            };
            ((*name).to_owned(), value)
        })
        .collect::<Map<String, Value>>();
    for (name, value) in [
        ("provider_thread_id", "corrupt"),
        ("thread_id", "thread"),
        ("driver", "claude"),
        ("provider_instance_id", "instance"),
        ("payload_json", "{bad"),
    ] {
        row.insert(name.into(), text_cell(value));
    }
    app.begin("seed").await.unwrap();
    app.put("seed", PROVIDER_THREADS, vec![text_cell("corrupt")], row)
        .await
        .unwrap();
    app.commit("seed").await.unwrap();
    prepare(&store).await;
    prepare_reads(&store).await;

    app.begin("read").await.unwrap();
    let page = app
        .projections_recovery(
            "read",
            ProjectionRecoveryQuery::UnreadablePage {
                table: "provider_threads".into(),
                after: None,
                limit: 32,
            },
        )
        .await
        .unwrap();
    assert_eq!(page["rows"][0]["payload_json"], "{bad");
    assert!(
        !app.projections_guard(
            "read",
            ProjectionGuard::NativeThreadOwned {
                driver: "claude".into(),
                provider_instance_id: "instance".into(),
                native_id: Some("native".into()),
                app_thread_id: Some("thread".into()),
            }
        )
        .await
        .unwrap()
    );
    assert!(matches!(
        app.projections_guard(
            "read",
            ProjectionGuard::NativeThreadOwned {
                driver: "claude".into(),
                provider_instance_id: "instance".into(),
                native_id: Some("native".into()),
                app_thread_id: Some("other".into()),
            }
        )
        .await,
        Err(Error::IncompatibleStore)
    ));
    // Incompatible data aborts the transaction, not the persisted ownership
    // evidence. A caller must start a new snapshot after this terminal error.
    assert!(!app.has_active_writer());
    assert!(matches!(app.rollback("read").await, Err(Error::Invalid(_))));
    app.begin("verify").await.unwrap();
    let retained = app
        .projections_recovery(
            "verify",
            ProjectionRecoveryQuery::UnreadablePage {
                table: "provider_threads".into(),
                after: None,
                limit: 32,
            },
        )
        .await
        .unwrap();
    assert_eq!(retained, page);
    app.rollback("verify").await.unwrap();
}

#[tokio::test]
async fn selected_projection_records_preserve_filters_order_and_atomic_visibility() {
    use super::records::{
        ProjectionRecordField as F, ProjectionRecordFilter, ProjectionRecordsQuery,
    };
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("write").await.unwrap();
    apply(
        &mut app,
        "write",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    for (id, ordinal, status) in [
        ("old", 1, "completed"),
        ("current", 2, "running"),
        ("cancelled", 3, "cancelled"),
    ] {
        let mut value = run(id, ordinal);
        value["status"] = json!(status);
        apply(&mut app, "write", event("run.created", "thread", value))
            .await
            .unwrap();
    }
    for (id, ordinal, role) in [("late", 9, "assistant"), ("early", 3, "user")] {
        apply(
            &mut app,
            "write",
            event(
                "message.updated",
                "thread",
                json!({
                    "id":id,"threadId":"thread","runId":"current","nodeId":null,"role":role,
                    "streaming":false,"createdAt":NOW,"updatedAt":NOW,"text":id,
                }),
            ),
        )
        .await
        .unwrap();
        apply(&mut app, "write", event("turn-item.updated", "thread", json!({
            "id":format!("item-{id}"),"threadId":"thread","runId":"current","nodeId":null,
            "providerThreadId":null,"providerTurnId":null,"parentItemId":null,"ordinal":ordinal,
            "type":format!("{role}_message"),"status":"completed","updatedAt":NOW,"messageId":id,
        }))).await.unwrap();
    }
    let result = app
        .projection_records(
            "write",
            ProjectionRecordsQuery {
                thread_id: "thread".into(),
                fields: vec![F::Runs, F::Messages, F::TurnItems],
                window: None,
                filter: Some(ProjectionRecordFilter {
                    run_statuses: Some(vec!["completed".into()]),
                    include_latest_run: Some(true),
                    message_roles: Some(vec!["user".into()]),
                    ..Default::default()
                }),
            },
        )
        .await
        .unwrap();
    let ids = |values: &Vec<String>| {
        values
            .iter()
            .map(|value| {
                serde_json::from_str::<Value>(value).unwrap()["id"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&result.rows[&F::Runs]), ["old", "current"]);
    assert_eq!(ids(&result.rows[&F::Messages]), ["early"]);
    assert_eq!(
        ids(&result.rows[&F::TurnItems]),
        ["item-early", "item-late"]
    );
    assert!(result.rows[&F::Nodes].is_empty());
    assert!(result.message_ordinals.is_empty());
    let both = app
        .projection_records(
            "write",
            ProjectionRecordsQuery {
                thread_id: "thread".into(),
                fields: vec![F::Messages],
                window: None,
                filter: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        both.message_ordinals
            .iter()
            .map(|row| (row.message_id.as_str(), row.ordinal))
            .collect::<Vec<_>>(),
        [("early", 3), ("late", 9)]
    );
    let windowed = app
        .projection_records(
            "write",
            ProjectionRecordsQuery {
                thread_id: "thread".into(),
                fields: vec![F::Messages],
                filter: None,
                window: Some(super::records::window::ProjectionRecordWindow {
                    row_limit: 1,
                    user_turn_limit: None,
                    defer_work: None,
                    anchor_item_id: None,
                    required_run_id: None,
                    fork_created_at: None,
                }),
            },
        )
        .await
        .unwrap();
    assert_eq!(windowed.message_ordinals, both.message_ordinals);
    app.rollback("write").await.unwrap();
    app.begin("read").await.unwrap();
    let gone = app
        .projection_records(
            "read",
            ProjectionRecordsQuery {
                thread_id: "thread".into(),
                fields: vec![F::Runs],
                window: None,
                filter: None,
            },
        )
        .await
        .unwrap();
    assert!(gone.thread.is_none());
    app.rollback("read").await.unwrap();
}

async fn prepare_reads(store: &Store) {
    while !store
        .prepare_application_projection_reads()
        .await
        .unwrap()
        .prepared
    {}
}

#[tokio::test]
async fn runtime_import_recovery_checks_committed_history_before_recording_source() {
    use crate::application_runtime_state::RuntimeStateOperation;

    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = ApplicationTransactions::new(store.clone());
    let mut schema = schema();
    for (name, columns, primary) in [
        (
            "provider_session_runtime",
            "thread_id provider_name provider_instance_id adapter_key runtime_mode status last_seen_at resume_cursor_json runtime_payload_json",
            "thread_id",
        ),
        (
            "mcp_app_model_context",
            "thread_id item_id server tool text updated_at",
            "thread_id item_id",
        ),
    ] {
        schema.tables.push(ApplicationTable {
            name: name.into(),
            columns: columns.split_whitespace().map(str::to_owned).collect(),
            primary_key: primary.split_whitespace().map(str::to_owned).collect(),
        });
    }
    app.initialize(schema).await.unwrap();
    prepare(&store).await;
    prepare_reads(&store).await;
    while !store
        .prepare_application_runtime_state()
        .await
        .unwrap()
        .prepared
    {}

    let thread_id = "import:codex:retry";
    let mut imported = thread(thread_id);
    imported["historyOrigin"] = json!("v1_import");
    app.begin("projection").await.unwrap();
    apply(
        &mut app,
        "projection",
        event("thread.created", thread_id, imported),
    )
    .await
    .unwrap();
    let text = "Fix it\n\u{000b}✓";
    let message_id = format!("{thread_id}:000000");
    apply(
        &mut app,
        "projection",
        event(
            "message.updated",
            thread_id,
            json!({
                "id":message_id,"threadId":thread_id,"runId":null,"nodeId":null,"role":"user",
                "streaming":false,"createdAt":NOW,"updatedAt":NOW,"text":text,
            }),
        ),
    )
    .await
    .unwrap();
    let original = app
        .get("projection", MESSAGES, &[text_cell(&message_id)])
        .await
        .unwrap();
    app.commit("projection").await.unwrap();

    let source = r#"{"providerInstanceId":"codex","filePath":"/fixture/retry.jsonl","size":100}"#;
    let matching = json!({
        "kind":"runtime_recover_import",
        "project_id":"project",
        "runtime":{
            "threadId":thread_id,"providerName":"codex","providerInstanceId":"codex",
            "adapterKey":"codex","runtimeMode":"full-access","status":"stopped","lastSeenAt":NOW,
            "resumeCursor":"{\"threadId\":\"retry\"}","runtimePayload":"{\"cwd\":\"/fixture\"}",
        },
        "source":source,
        "messages":[{
            "role":"user",
            // SHA-256 of the JSON.stringify output, including the escaped control character.
            "text_sha256":"af04e65c52c4f9974ec5ef03db1248b20365f1c0baf1e20689cbc268706f0e8c",
        }],
    });
    let mut changed = matching.clone();
    changed["source"] = json!(source.replace("100", "101"));
    changed["messages"][0]["text_sha256"] = json!(request_digest(&json!("Changed")));
    let mut foreign = matching.clone();
    foreign["project_id"] = json!("other");
    let mut truncated = matching.clone();
    truncated["messages"] = json!([]);
    let mut role_changed = matching.clone();
    role_changed["messages"][0]["role"] = json!("assistant");
    let runtime_get = || RuntimeStateOperation::RuntimeGet {
        thread_id: thread_id.into(),
    };

    app.begin("rejected").await.unwrap();
    for request in [changed.clone(), foreign, truncated, role_changed] {
        let operation = serde_json::from_value(request).unwrap();
        assert_eq!(
            app.runtime_state("rejected", operation).await.unwrap(),
            json!({"recovered":false})
        );
        assert_eq!(
            app.runtime_state("rejected", runtime_get()).await.unwrap(),
            Value::Null
        );
    }
    app.commit("rejected").await.unwrap();

    app.begin("matching").await.unwrap();
    assert_eq!(
        app.runtime_state("matching", runtime_get()).await.unwrap(),
        Value::Null
    );
    for _ in 0..2 {
        let operation = serde_json::from_value(matching.clone()).unwrap();
        assert_eq!(
            app.runtime_state("matching", operation).await.unwrap(),
            json!({"recovered":true})
        );
    }
    app.commit("matching").await.unwrap();

    app.begin("retained").await.unwrap();
    let operation = serde_json::from_value(changed).unwrap();
    assert_eq!(
        app.runtime_state("retained", operation).await.unwrap(),
        json!({"recovered":false})
    );
    let recovered = app.runtime_state("retained", runtime_get()).await.unwrap();
    assert_eq!(recovered["resumeCursor"], r#"{"threadId":"retry"}"#);
    assert_eq!(
        recovered["runtimePayload"],
        format!(r#"{{"cwd":"/fixture","importedTranscripts":[{source}]}}"#)
    );
    assert_eq!(
        app.get("retained", MESSAGES, &[text_cell(&message_id)])
            .await
            .unwrap(),
        original
    );
    app.commit("retained").await.unwrap();
}

#[tokio::test]
async fn queued_and_explicit_run_reads_do_not_enumerate_completed_history() {
    use super::records::{
        ProjectionRecordField as F, ProjectionRecordFilter, ProjectionRecordsQuery,
    };
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("write").await.unwrap();
    for id in ["thread", "other"] {
        apply(&mut app, "write", event("thread.created", id, thread(id)))
            .await
            .unwrap();
    }
    for ordinal in 0..1024 {
        let mut value = run(&format!("completed:{ordinal}"), ordinal);
        value["status"] = json!("completed");
        apply(&mut app, "write", event("run.created", "thread", value))
            .await
            .unwrap();
    }
    for (id, owner, ordinal) in [
        ("queued:later", "thread", 2049),
        ("queued:earlier", "thread", 2048),
        ("queued:other", "other", 2050),
    ] {
        let mut value = run(id, ordinal);
        value["threadId"] = json!(owner);
        value["status"] = json!("queued");
        apply(&mut app, "write", event("run.created", owner, value))
            .await
            .unwrap();
    }
    // Leave a tripwire in an unrelated completed run's compact metadata. A
    // history scan must encounter it; queued and explicit-key reads must not.
    // The final full-history query verifies that the tripwire is effective.
    let mut session = app.take("write").unwrap();
    let metadata = store_key(&format!(
        "application/generation/{}/projection-reads/v1/window-meta/{}/{}",
        session.catalog.generation,
        RUNS,
        request_digest(&json!([text_cell("completed:0")]))
    ));
    assert!(session.transaction.get(&metadata).await.unwrap().is_some());
    session.transaction.delete(metadata).await.unwrap();
    app.finish("write", session, Ok(())).await.unwrap();

    let query = |filter| ProjectionRecordsQuery {
        thread_id: "thread".into(),
        fields: vec![F::Runs],
        filter: Some(filter),
        window: None,
    };
    let ids = |result: &records::ProjectionRecordResult| {
        result.rows[&F::Runs]
            .iter()
            .map(|value| {
                serde_json::from_str::<Value>(value).unwrap()["id"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect::<Vec<_>>()
    };
    let queued = app
        .projection_records(
            "write",
            query(ProjectionRecordFilter {
                run_statuses: Some(vec!["queued".into(), "queued".into()]),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(ids(&queued), ["queued:earlier", "queued:later"]);
    let selected = app
        .projection_records(
            "write",
            query(ProjectionRecordFilter {
                run_ids: Some(vec![
                    "queued:later".into(),
                    "queued:other".into(),
                    "completed:1023".into(),
                    "queued:earlier".into(),
                    "queued:later".into(),
                    "missing".into(),
                ]),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(
        ids(&selected),
        ["completed:1023", "queued:earlier", "queued:later"]
    );
    let combined = app
        .projection_records(
            "write",
            query(ProjectionRecordFilter {
                run_ids: Some(vec![
                    "completed:1023".into(),
                    "queued:later".into(),
                    "queued:other".into(),
                ]),
                run_statuses: Some(vec!["queued".into()]),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(ids(&combined), ["queued:later"]);
    for filter in [
        ProjectionRecordFilter {
            run_ids: Some(vec![]),
            ..Default::default()
        },
        ProjectionRecordFilter {
            run_statuses: Some(vec![]),
            ..Default::default()
        },
        ProjectionRecordFilter {
            run_ids: Some(vec!["queued:later".into()]),
            run_statuses: Some(vec![]),
            ..Default::default()
        },
    ] {
        assert!(
            ids(&app
                .projection_records("write", query(filter))
                .await
                .unwrap())
            .is_empty()
        );
    }
    assert!(matches!(
        app.projection_records("write", query(ProjectionRecordFilter::default()))
            .await,
        Err(Error::IncompatibleStore)
    ));
    assert!(!app.has_active_writer());
}

#[tokio::test]
async fn projection_lookups_preserve_owner_checks_requested_order_and_deleted_metadata() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("write").await.unwrap();
    for id in ["thread", "other", "deleted"] {
        let mut payload = thread(id);
        payload["title"] = json!(format!("Title {id}"));
        if id == "deleted" {
            payload["deletedAt"] = json!(NOW);
        }
        apply(&mut app, "write", event("thread.created", id, payload))
            .await
            .unwrap();
    }
    for (id, owner) in [
        ("message-a", "thread"),
        ("message-b", "thread"),
        ("foreign", "other"),
    ] {
        apply(
            &mut app,
            "write",
            event(
                "message.updated",
                owner,
                json!({
                    "id": id, "threadId": owner, "runId": null, "nodeId": null, "role": "assistant",
                    "streaming": false, "createdAt": NOW, "updatedAt": NOW, "text": id,
                }),
            ),
        )
        .await
        .unwrap();
    }
    let messages = app
        .projections_lookup(
            "write",
            ProjectionLookup::Messages {
                thread_id: "thread".into(),
                record_ids: vec![
                    "message-b".into(),
                    "foreign".into(),
                    "message-a".into(),
                    "message-b".into(),
                    "missing".into(),
                ],
            },
        )
        .await
        .unwrap();
    let ids = messages["payloads"]
        .as_array()
        .unwrap()
        .iter()
        .map(|payload| {
            serde_json::from_str::<Value>(payload.as_str().unwrap()).unwrap()["id"]
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect::<Vec<_>>();
    assert_eq!(ids, ["message-b", "message-a"]);
    let metadata = app
        .projections_lookup(
            "write",
            ProjectionLookup::ThreadMetadata {
                thread_ids: vec![
                    "deleted".into(),
                    "thread".into(),
                    "other".into(),
                    "thread".into(),
                    "missing".into(),
                ],
            },
        )
        .await
        .unwrap();
    assert_eq!(
        metadata["metadata"],
        json!([
            {"thread_id":"other","project_id":"project","title":"Title other"},
            {"thread_id":"thread","project_id":"project","title":"Title thread"},
        ])
    );
    let deleted = app
        .projections_lookup(
            "write",
            ProjectionLookup::Thread {
                thread_id: "deleted".into(),
            },
        )
        .await
        .unwrap();
    assert_eq!(deleted["payloads"].as_array().unwrap().len(), 1);
    let missing = app
        .projections_lookup(
            "write",
            ProjectionLookup::Plan {
                thread_id: "absent".into(),
                record_id: "missing".into(),
            },
        )
        .await
        .unwrap();
    assert_eq!(missing["owner_exists"], false);
    let existing = app
        .projections_lookup(
            "write",
            ProjectionLookup::Plan {
                thread_id: "thread".into(),
                record_id: "missing".into(),
            },
        )
        .await
        .unwrap();
    assert_eq!(existing["owner_exists"], true);
    assert_eq!(existing["payloads"], json!([]));
    app.commit("write").await.unwrap();
}

#[tokio::test]
async fn projection_read_indexes_backfill_and_follow_updates_savepoints_and_reopen() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    app.begin("write").await.unwrap();
    let mut payload = thread("thread");
    payload["worktreePath"] = json!("/first");
    apply(
        &mut app,
        "write",
        event("thread.created", "thread", payload.clone()),
    )
    .await
    .unwrap();
    app.commit("write").await.unwrap();
    prepare_reads(&store).await;
    app.begin("write").await.unwrap();
    let before = app
        .projections_lookup("write", ProjectionLookup::WorkspacePaths {})
        .await
        .unwrap();
    assert_eq!(
        before["workspaces"],
        json!([{"project_id":"project","worktree_path":"/first"}])
    );
    app.savepoint("write", "move").await.unwrap();
    payload["worktreePath"] = json!("/second");
    apply(
        &mut app,
        "write",
        event("thread.metadata-updated", "thread", payload.clone()),
    )
    .await
    .unwrap();
    assert_eq!(
        app.projections_lookup("write", ProjectionLookup::WorkspacePaths {})
            .await
            .unwrap()["workspaces"],
        json!([{"project_id":"project","worktree_path":"/second"}])
    );
    app.rollback_to("write", "move").await.unwrap();
    app.release("write", "move").await.unwrap();
    assert_eq!(
        app.projections_lookup("write", ProjectionLookup::WorkspacePaths {})
            .await
            .unwrap()["workspaces"],
        before["workspaces"]
    );
    payload["worktreePath"] = json!("/third");
    apply(
        &mut app,
        "write",
        event("thread.metadata-updated", "thread", payload.clone()),
    )
    .await
    .unwrap();
    app.commit("write").await.unwrap();
    let mut reopened = ApplicationTransactions::new(store.clone());
    reopened.begin("read").await.unwrap();
    assert_eq!(
        reopened
            .projections_lookup("read", ProjectionLookup::WorkspacePaths {})
            .await
            .unwrap()["workspaces"],
        json!([{"project_id":"project","worktree_path":"/third"}])
    );
    payload["deletedAt"] = json!(NOW);
    apply(
        &mut reopened,
        "read",
        event("thread.deleted", "thread", payload),
    )
    .await
    .unwrap();
    assert_eq!(
        reopened
            .projections_lookup("read", ProjectionLookup::WorkspacePaths {})
            .await
            .unwrap()["workspaces"],
        json!([])
    );
    reopened.rollback("read").await.unwrap();
}

fn schema() -> ApplicationSchema {
    let mut tables: Vec<_> = SPECS
        .iter()
        .map(|spec| ApplicationTable {
            name: spec.name.into(),
            columns: spec
                .columns
                .iter()
                .map(|(name, _)| (*name).into())
                .collect(),
            primary_key: spec.primary.iter().map(|name| (*name).into()).collect(),
        })
        .collect();
    tables.push(ApplicationTable {
        name: crate::application_turn_item_counts::TABLE.into(),
        columns: vec!["thread_id".into(), "run_key".into(), "item_count".into()],
        primary_key: vec!["thread_id".into(), "run_key".into()],
    });
    ApplicationSchema { version: 1, tables }
}

async fn initialize(store: &Store) -> ApplicationTransactions {
    let mut app = ApplicationTransactions::new(store.clone());
    app.initialize(schema()).await.unwrap();
    app
}

async fn prepare(store: &Store) -> ProjectionPreparation {
    loop {
        let result = store.prepare_application_projections().await.unwrap();
        if result.prepared {
            return result;
        }
    }
}

fn event(kind: &str, thread: &str, payload: Value) -> ProjectionApply {
    ProjectionApply {
        cleanup: false,
        event_type: kind.into(),
        thread_id: thread.into(),
        occurred_at: NOW.into(),
        payload_json: payload.to_string(),
        normalization: None,
    }
}

// These native fixtures supply their already encoded old payload unchanged.
// The adapter differential exercises the real application Schema round trips.
async fn apply(
    app: &mut ApplicationTransactions,
    id: &str,
    mut event: ProjectionApply,
) -> Result<()> {
    if let Some(context) = app.projections_normalization(id, event.clone()).await? {
        event.normalization = Some(ProjectionNormalizedPayload {
            expected_payload_json: context.payload_json.clone(),
            payload_json: context.payload_json,
        });
    }
    app.projections_apply(id, event).await
}

fn thread(id: &str) -> Value {
    json!({"id":id,"projectId":"project","title":"Thread","providerInstanceId":"instance",
        "runtimeMode":"full-access","interactionMode":"default","activeProviderThreadId":null,
        "createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-02T00:00:00.000Z",
        "archivedAt":null,"deletedAt":null,"lineage":{"relationshipToParent":"root"}})
}

fn run(id: &str, ordinal: i64) -> Value {
    json!({"id":id,"threadId":"thread","ordinal":ordinal,"providerInstanceId":"instance",
        "providerThreadId":"provider","status":"running","activeAttemptId":"attempt",
        "requestedAt":NOW,"completedAt":null})
}

fn provider(id: &str, thread: Option<&str>, native: Option<&str>) -> Value {
    json!({"id":id,"appThreadId":thread,"ownerNodeId":null,"providerInstanceId":"instance",
        "driver":"claude","providerSessionId":null,"status":"loaded","firstRunOrdinal":1,
        "lastRunOrdinal":1,"updatedAt":NOW,
        "nativeThreadRef":native.map(|value|json!({"nativeId":value}))})
}

async fn get(app: &mut ApplicationTransactions, table: &str, id: &str) -> Map<String, Value> {
    app.get("write", table, &[text_cell(id)])
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn user_input_cancellation_uses_the_current_transaction_row() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    app.begin("write").await.unwrap();
    for id in ["thread", "other"] {
        apply(&mut app, "write", event("thread.created", id, thread(id)))
            .await
            .unwrap();
    }
    assert!(
        app.projections_user_input_cancellation(
            "write",
            "thread".into(),
            "missing".into(),
            Some("turn")
        )
        .await
        .unwrap()
        .is_none()
    );
    let mut request = json!({"id":"request","nodeId":"node","providerTurnId":"\u{feff}turn\u{a0}",
        "kind":"user_input","status":"pending","createdAt":NOW,"resolvedAt":null,
        "responseCapability":{"type":"live","providerSessionId":"session"}});
    apply(
        &mut app,
        "write",
        event("runtime-request.updated", "thread", request.clone()),
    )
    .await
    .unwrap();
    for (turn, expected) in [
        (Some("turn"), true),
        (Some("retargeted"), false),
        (None, false),
    ] {
        let result = app
            .projections_user_input_cancellation("write", "thread".into(), "request".into(), turn)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.eligible, Some(expected));
        assert_eq!(result.payload_json, request.to_string());
    }
    assert!(
        app.projections_user_input_cancellation(
            "write",
            "other".into(),
            "request".into(),
            Some("turn")
        )
        .await
        .unwrap()
        .is_none()
    );

    app.savepoint("write", "answer").await.unwrap();
    request["status"] = json!("resolved");
    apply(
        &mut app,
        "write",
        event("runtime-request.updated", "thread", request.clone()),
    )
    .await
    .unwrap();
    async fn eligible(app: &mut ApplicationTransactions) -> Option<bool> {
        app.projections_user_input_cancellation(
            "write",
            "thread".into(),
            "request".into(),
            Some("turn"),
        )
        .await
        .unwrap()
        .unwrap()
        .eligible
    }
    assert_eq!(eligible(&mut app).await, Some(false));
    app.rollback_to("write", "answer").await.unwrap();
    app.release("write", "answer").await.unwrap();
    assert_eq!(eligible(&mut app).await, Some(true));
    request["status"] = json!("pending");
    request["responseCapability"] = json!({"type":"message"});
    apply(
        &mut app,
        "write",
        event("runtime-request.updated", "thread", request),
    )
    .await
    .unwrap();
    assert_eq!(eligible(&mut app).await, Some(false));
    app.rollback("write").await.unwrap();
}

#[tokio::test]
async fn all_projection_entity_families_and_shadow_columns_are_persisted() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    app.begin("write").await.unwrap();
    apply(
        &mut app,
        "write",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    apply(
        &mut app,
        "write",
        event("run.created", "thread", run("run", 1)),
    )
    .await
    .unwrap();
    let cases = [
        (
            "run-attempt.created",
            ATTEMPTS,
            "attempt",
            json!({"id":"attempt","runId":"run","attemptOrdinal":1,
            "rootNodeId":"node","providerInstanceId":"instance","providerThreadId":"provider","providerTurnId":null,"status":"running"}),
        ),
        (
            "node.updated",
            NODES,
            "node",
            json!({"id":"node","threadId":"thread","runId":"run","parentNodeId":null,
            "rootNodeId":"node","kind":"root","status":"running","providerThreadId":"provider","providerTurnId":null,
            "startedAt":NOW,"completedAt":null,"runtimeRequestId":"not-a-shadow-write","checkpointScopeId":"not-a-shadow-write"}),
        ),
        (
            "subagent.updated",
            SUBAGENTS,
            "subagent",
            json!({"id":"subagent","threadId":"thread","runId":"run",
            "parentNodeId":"node","providerInstanceId":"instance","driver":"claude","providerThreadId":null,
            "childThreadId":null,"origin":"provider","status":"running","startedAt":NOW,"completedAt":null,"updatedAt":NOW}),
        ),
        (
            "provider-session.attached",
            SESSIONS,
            "session",
            json!({"id":"session","providerInstanceId":"instance",
            "driver":"claude","status":"ready","model":"not-a-shadow-write","updatedAt":NOW}),
        ),
        (
            "provider-thread.updated",
            PROVIDER_THREADS,
            "provider",
            provider("provider", Some("thread"), Some("native")),
        ),
        (
            "provider-turn.updated",
            TURNS,
            "turn",
            json!({"id":"turn","providerThreadId":"provider","nodeId":"node",
            "runAttemptId":"attempt","ordinal":1,"status":"running","startedAt":NOW,"completedAt":null}),
        ),
        (
            "runtime-request.updated",
            REQUESTS,
            "request",
            json!({"id":"request","nodeId":"node","providerTurnId":"turn",
            "kind":"user_input","status":"pending","createdAt":NOW,"resolvedAt":null}),
        ),
        (
            "message.updated",
            MESSAGES,
            "message",
            json!({"id":"message","threadId":"thread","runId":"run","nodeId":"node",
            "role":"assistant","streaming":false,"createdAt":NOW,"updatedAt":NOW,"text":"answer"}),
        ),
        (
            "plan.updated",
            PLANS,
            "plan",
            json!({"id":"plan","threadId":"thread","runId":"run","nodeId":"node",
            "kind":"plan","status":"completed"}),
        ),
        (
            "turn-item.updated",
            ITEMS,
            "item",
            json!({"id":"item","threadId":"thread","runId":"run","nodeId":"node",
            "providerThreadId":"provider","providerTurnId":"turn","parentItemId":null,"ordinal":1000001,
            "type":"assistant_message","status":"completed","updatedAt":NOW}),
        ),
        (
            "checkpoint-scope.created",
            SCOPES,
            "scope",
            json!({"id":"scope","threadId":"thread","runId":"run","nodeId":"node",
            "parentScopeId":"not-a-shadow-write","providerThreadId":"provider","kind":"run","ordinalWithinParent":1,
            "advancesAppRunCount":true,"createdAt":NOW}),
        ),
        (
            "checkpoint.captured",
            CHECKPOINTS,
            "checkpoint",
            json!({"id":"checkpoint","threadId":"thread","scopeId":"scope",
            "runId":"run","nodeId":"node","parentCheckpointId":"not-a-shadow-write","ordinalWithinScope":1,
            "appRunOrdinal":1,"status":"ready","capturedAt":NOW}),
        ),
        (
            "context-handoff.updated",
            HANDOFFS,
            "handoff",
            json!({"id":"handoff","threadId":"thread","targetRunId":"run",
            "toProviderThreadId":"provider","strategy":"manual_context","status":"ready","updatedAt":NOW}),
        ),
        (
            "context-transfer.created",
            TRANSFERS,
            "transfer",
            json!({"id":"transfer","sourceThreadId":"thread","targetThreadId":"target",
            "targetRunId":"run","type":"fork","status":"ready","sourceProviderInstanceId":"not-a-shadow-write","updatedAt":NOW}),
        ),
    ];
    for (kind, table, id, payload) in cases {
        apply(&mut app, "write", event(kind, "thread", payload.clone()))
            .await
            .unwrap();
        let row = get(&mut app, table, id).await;
        assert_eq!(
            serde_json::from_str::<Value>(&text(&row, "payload_json").unwrap()).unwrap(),
            payload,
            "{kind}"
        );
    }
    for (table, id, column) in [
        (NODES, "node", "runtime_request_id"),
        (NODES, "node", "checkpoint_scope_id"),
        (SESSIONS, "session", "model"),
        (SCOPES, "scope", "parent_scope_id"),
        (CHECKPOINTS, "checkpoint", "parent_checkpoint_id"),
        (TRANSFERS, "transfer", "source_provider_instance_id"),
    ] {
        assert_eq!(get(&mut app, table, id).await[column], nullable_cell(None));
    }
    assert!(
        app.get(
            "write",
            BINDINGS,
            &[text_cell("session"), text_cell("thread")]
        )
        .await
        .unwrap()
        .is_some()
    );
    apply(
        &mut app,
        "write",
        event(
            "provider-session.detached",
            "thread",
            json!({"providerSessionId":"session"}),
        ),
    )
    .await
    .unwrap();
    assert!(
        app.get(
            "write",
            BINDINGS,
            &[text_cell("session"), text_cell("thread")]
        )
        .await
        .unwrap()
        .is_none()
    );
    assert!(
        app.get("write", SESSIONS, &[text_cell("session")])
            .await
            .unwrap()
            .is_some()
    );
    apply(
        &mut app,
        "write",
        event("checkpoint.rollback-requested", "thread", json!({})),
    )
    .await
    .unwrap();
    assert_eq!(
        text(&get(&mut app, THREADS, "thread").await, "updated_at").unwrap(),
        NOW
    );
    app.projections_mark_applied("write", 17, NOW.into())
        .await
        .unwrap();
    app.commit("write").await.unwrap();
    app.begin("verify").await.unwrap();
    assert_eq!(
        integer(
            &app.get("verify", METADATA, &[text_cell("thread-projections")])
                .await
                .unwrap()
                .unwrap(),
            "last_sequence"
        )
        .unwrap(),
        17
    );
    app.rollback("verify").await.unwrap();
}

#[tokio::test]
async fn recorded_fields_and_background_cancellation_survive_lifecycle_updates() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    app.begin("write").await.unwrap();
    let mut first = run("run", 1);
    first["delegatedCompletion"] = json!({"state":"pending","attempt":100,"path":"a"});
    first["restartCancelledBackgroundWork"] = json!([{"id":"work"}]);
    let mut first = event("run.created", "thread", first);
    first.payload_json = first
        .payload_json
        .replace("\"attempt\":100", "\"attempt\":1e2")
        .replace("\"path\":\"a\"", "\"path\":\"\\u0061\"");
    apply(&mut app, "write", first).await.unwrap();
    let mut update = run("run", 1);
    update["status"] = json!("completed");
    apply(
        &mut app,
        "write",
        event("run.updated", "thread", update.clone()),
    )
    .await
    .unwrap();
    let payload = text(&get(&mut app, RUNS, "run").await, "payload_json").unwrap();
    assert!(payload.contains("\"attempt\":1e2"));
    assert!(payload.contains("\"path\":\"\\u0061\""));
    assert_eq!(
        serde_json::from_str::<Value>(&payload).unwrap()["restartCancelledBackgroundWork"],
        json!([{"id":"work"}])
    );
    apply(
        &mut app,
        "write",
        event(
            "run.background-work-cancelled",
            "thread",
            json!({"runId":"run","restartCancelledBackgroundWork":[]}),
        ),
    )
    .await
    .unwrap();
    let row = get(&mut app, RUNS, "run").await;
    assert_eq!(text(&row, "status").unwrap(), "completed");
    assert_eq!(
        serde_json::from_str::<Value>(&text(&row, "payload_json").unwrap()).unwrap()["restartCancelledBackgroundWork"],
        json!([])
    );
    update["delegatedCompletion"] = Value::Null;
    apply(&mut app, "write", event("run.updated", "thread", update))
        .await
        .unwrap();
    assert!(
        serde_json::from_str::<Value>(
            &text(&get(&mut app, RUNS, "run").await, "payload_json").unwrap()
        )
        .unwrap()["delegatedCompletion"]
            .is_null()
    );
    app.rollback("write").await.unwrap();
}

#[tokio::test]
async fn unique_rejection_rolls_back_inner_scope_and_released_indexes_remain_atomic() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    app.begin("write").await.unwrap();
    apply(
        &mut app,
        "write",
        event("run.created", "thread", run("one", 1)),
    )
    .await
    .unwrap();
    app.savepoint("write", "inner").await.unwrap();
    assert!(matches!(
        apply(
            &mut app,
            "write",
            event("run.created", "thread", run("two", 1))
        )
        .await,
        Err(Error::DuplicateRecord)
    ));
    assert!(
        app.projections_read(
            "write",
            ProjectionRead {
                kind: "run".into(),
                thread_id: "thread".into(),
                record_id: Some("one".into())
            }
        )
        .await
        .is_err()
    );
    app.rollback_to("write", "inner").await.unwrap();
    app.release("write", "inner").await.unwrap();
    apply(
        &mut app,
        "write",
        event("run.updated", "thread", run("one", 2)),
    )
    .await
    .unwrap();
    apply(
        &mut app,
        "write",
        event("run.created", "thread", run("two", 1)),
    )
    .await
    .unwrap();
    app.projections_mark_applied("write", 9, NOW.into())
        .await
        .unwrap();
    app.rollback("write").await.unwrap();
    app.begin("again").await.unwrap();
    assert!(
        app.get("again", RUNS, &[text_cell("one")])
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        app.get("again", METADATA, &[text_cell("thread-projections")])
            .await
            .unwrap()
            .is_none()
    );
    apply(
        &mut app,
        "again",
        event("run.created", "thread", run("three", 1)),
    )
    .await
    .unwrap();
    app.commit("again").await.unwrap();
}

#[tokio::test]
async fn ownership_guards_use_current_rows_and_exact_payload_bytes() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    app.begin("write").await.unwrap();
    apply(
        &mut app,
        "write",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    apply(
        &mut app,
        "write",
        event("run.created", "thread", run("run", 1)),
    )
    .await
    .unwrap();
    apply(
        &mut app,
        "write",
        event(
            "provider-thread.updated",
            "thread",
            provider("provider", None, Some("native")),
        ),
    )
    .await
    .unwrap();
    let guard = |except: Option<&str>| ProjectionGuard::NativeThreadOwned {
        driver: "claude".into(),
        provider_instance_id: "instance".into(),
        native_id: Some("native".into()),
        app_thread_id: except.map(str::to_owned),
    };
    assert!(!app.projections_guard("write", guard(None)).await.unwrap());
    assert!(
        app.projections_guard("write", guard(Some("thread")))
            .await
            .unwrap()
    );
    let mut unidentified = self::provider("unidentified", Some("thread"), None);
    unidentified["nativeThreadRef"] = json!({"nativeId":null,"strength":"weak"});
    apply(
        &mut app,
        "write",
        event("provider-thread.updated", "thread", unidentified),
    )
    .await
    .unwrap();
    assert!(
        !app.projections_guard(
            "write",
            ProjectionGuard::NativeThreadOwned {
                driver: "claude".into(),
                provider_instance_id: "instance".into(),
                native_id: None,
                app_thread_id: Some("other".into())
            }
        )
        .await
        .unwrap()
    );
    let provider = provider("provider", Some("thread"), Some("native"));
    let expected_json = provider.to_string();
    apply(
        &mut app,
        "write",
        event("provider-thread.updated", "thread", provider),
    )
    .await
    .unwrap();
    assert!(
        !app.projections_guard("write", guard(Some("thread")))
            .await
            .unwrap()
    );
    assert!(
        app.projections_guard(
            "write",
            ProjectionGuard::RunCurrent {
                thread_id: "thread".into(),
                run_id: "run".into(),
                active_attempt_id: "attempt".into(),
                status: "running".into()
            }
        )
        .await
        .unwrap()
    );
    assert!(
        app.projections_guard(
            "write",
            ProjectionGuard::ProviderThreadOwner {
                provider_thread_id: "provider".into(),
                run_id: "run".into(),
                active_attempt_id: "attempt".into(),
                expected_last_run_ordinal: 1
            }
        )
        .await
        .unwrap()
    );
    assert!(
        app.projections_guard(
            "write",
            ProjectionGuard::ProviderThreadUnchanged {
                provider_thread_id: "provider".into(),
                expected_json: expected_json.clone()
            }
        )
        .await
        .unwrap()
    );
    assert!(
        !app.projections_guard(
            "write",
            ProjectionGuard::ProviderThreadUnchanged {
                provider_thread_id: "provider".into(),
                expected_json: format!(" {expected_json}")
            }
        )
        .await
        .unwrap()
    );
    for index in 0..40 {
        apply(
            &mut app,
            "write",
            event(
                "provider-thread.updated",
                "thread",
                self::provider(&format!("alias-{index}"), Some("thread"), Some("native")),
            ),
        )
        .await
        .unwrap();
    }
    assert!(
        !app.projections_guard("write", guard(Some("thread")))
            .await
            .unwrap()
    );
    apply(
        &mut app,
        "write",
        event(
            "provider-thread.updated",
            "other",
            self::provider("other-provider", Some("other"), Some("native")),
        ),
    )
    .await
    .unwrap();
    assert!(
        app.projections_guard("write", guard(Some("thread")))
            .await
            .unwrap()
    );
    apply(
        &mut app,
        "write",
        event(
            "provider-thread.updated",
            "other",
            self::provider("other-provider", Some("other"), Some("different")),
        ),
    )
    .await
    .unwrap();
    assert!(
        !app.projections_guard("write", guard(Some("thread")))
            .await
            .unwrap()
    );
    app.savepoint("write", "missing-thread").await.unwrap();
    assert!(matches!(
        app.projections_read(
            "write",
            ProjectionRead {
                kind: "runtime_request".into(),
                thread_id: "missing".into(),
                record_id: Some("request".into()),
            }
        )
        .await,
        Err(Error::Invalid(_))
    ));
    app.rollback_to("write", "missing-thread").await.unwrap();
    app.release("write", "missing-thread").await.unwrap();
    app.rollback("write").await.unwrap();
}

#[tokio::test]
async fn imported_uniqueness_is_validated_before_ready_and_generic_mutation_is_blocked() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    app.begin("seed").await.unwrap();
    for id in ["one", "two"] {
        let mut row: Map<String, Value> = spec(RUNS)
            .columns
            .iter()
            .map(|(name, _)| ((*name).into(), nullable_cell(None)))
            .collect();
        for (name, value) in [
            ("run_id", id),
            ("thread_id", "thread"),
            ("provider", "instance"),
            ("status", "running"),
            ("requested_at", NOW),
            ("payload_json", "{}"),
        ] {
            row.insert(name.into(), text_cell(value));
        }
        row.insert("ordinal".into(), int_cell(1));
        app.put("seed", RUNS, vec![text_cell(id)], row)
            .await
            .unwrap();
    }
    app.commit("seed").await.unwrap();
    assert!(
        !store
            .prepare_application_projections()
            .await
            .unwrap()
            .prepared
    );
    assert!(matches!(
        store.prepare_application_projections().await,
        Err(Error::DuplicateRecord)
    ));
    app.begin("unready").await.unwrap();
    assert!(matches!(
        app.projections_read(
            "unready",
            ProjectionRead {
                kind: "thread".into(),
                thread_id: "thread".into(),
                record_id: None
            }
        )
        .await,
        Err(Error::Invalid(_))
    ));
    app.begin("bypass").await.unwrap();
    assert!(matches!(
        app.delete("bypass", RUNS, &[text_cell("one")]).await,
        Err(Error::Invalid(_))
    ));
}

#[tokio::test]
async fn schema_mismatch_is_rejected_before_any_projection_ownership_is_claimed() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = ApplicationTransactions::new(store.clone());
    let mut changed = schema();
    changed.tables[0].columns.push("future_column".into());
    app.initialize(changed).await.unwrap();
    assert!(matches!(
        store.prepare_application_projections().await,
        Err(Error::IncompatibleStore)
    ));
    let catalog = decode_catalog(&store.db.read(&schema_key()).await.unwrap().unwrap()).unwrap();
    assert!(
        store
            .db
            .read(&managed_marker(&catalog, RUNS))
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn normalization_is_required_witnessed_and_rolls_back_with_its_projection() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    app.begin("write").await.unwrap();
    apply(
        &mut app,
        "write",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    let mut update = event(
        "provider-thread.updated",
        "thread",
        provider("provider", Some("thread"), Some("native")),
    );
    let context = app
        .projections_normalization("write", update.clone())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(context.kind, "thread");
    let mut normalized: Value = serde_json::from_str(&context.payload_json).unwrap();
    normalized["settledAt"] = Value::Null;
    normalized["lastVisitedAt"] = Value::Null;
    update.normalization = Some(ProjectionNormalizedPayload {
        expected_payload_json: context.payload_json,
        payload_json: normalized.to_string(),
    });
    app.projections_apply("write", update.clone())
        .await
        .unwrap();
    let row = get(&mut app, THREADS, "thread").await;
    let value: Value = serde_json::from_str(&text(&row, "payload_json").unwrap()).unwrap();
    assert_eq!(value["activeProviderThreadId"], "provider");
    assert_eq!(value["lastVisitedAt"], Value::Null);
    assert!(value.as_object().unwrap().contains_key("settledAt"));
    assert_eq!(text(&row, "title").unwrap(), "Thread");

    let mut stale = event(
        "provider-thread.updated",
        "thread",
        provider("previous", Some("thread"), Some("earlier")),
    );
    stale.cleanup = true;
    stale.occurred_at = "2030-01-02T00:00:00.000Z".into();
    assert!(
        app.projections_normalization("write", stale.clone())
            .await
            .unwrap()
            .is_none()
    );
    app.projections_apply("write", stale).await.unwrap();
    assert_eq!(get(&mut app, THREADS, "thread").await, row);
    assert_eq!(
        text(
            &get(&mut app, PROVIDER_THREADS, "previous").await,
            "provider_thread_id"
        )
        .unwrap(),
        "previous"
    );

    app.savepoint("write", "stale").await.unwrap();
    assert!(matches!(
        app.projections_apply("write", update).await,
        Err(Error::Invalid(_))
    ));
    app.rollback_to("write", "stale").await.unwrap();
    app.release("write", "stale").await.unwrap();
    assert_eq!(get(&mut app, THREADS, "thread").await, row);
    app.savepoint("write", "missing").await.unwrap();
    assert!(matches!(
        app.projections_apply(
            "write",
            event(
                "provider-thread.updated",
                "thread",
                provider("second", Some("thread"), Some("native"))
            )
        )
        .await,
        Err(Error::Invalid(_))
    ));
    app.rollback_to("write", "missing").await.unwrap();
    app.release("write", "missing").await.unwrap();
    assert!(
        app.get("write", PROVIDER_THREADS, &[text_cell("second")])
            .await
            .unwrap()
            .is_none()
    );
    app.rollback("write").await.unwrap();
}

#[tokio::test]
async fn turn_item_and_interrupt_guards_share_reserved_writer_and_exact_current_payload() {
    use crate::application::ApplicationTransactionMode;
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut owner = initialize(&store).await;
    let mut competing = ApplicationTransactions::new(store.clone());
    prepare(&store).await;
    let item = |id: &str, ordinal: i64, text: &str| {
        json!({
            "id":id,"threadId":"thread","runId":null,"nodeId":null,"providerThreadId":null,
            "providerTurnId":null,"parentItemId":null,"ordinal":ordinal,"type":"reasoning",
            "status":"running","updatedAt":NOW,"text":text,
        })
    };
    let original = item("reasoning", 1, "before");
    let unchanged = |payload: &Value| ProjectionGuard::TurnItemUnchanged {
        turn_item_id: "reasoning".into(),
        expected_json: payload.to_string(),
    };
    let pending = |thread: &str| ProjectionGuard::InterruptPending {
        thread_id: thread.into(),
        request_id: "interrupt-request".into(),
        result_id: "interrupt-result".into(),
    };
    owner.begin("first").await.unwrap();
    apply(
        &mut owner,
        "first",
        event("thread.created", "thread", thread("thread")),
    )
    .await
    .unwrap();
    assert!(
        !owner
            .projections_guard("first", unchanged(&original))
            .await
            .unwrap()
    );
    apply(
        &mut owner,
        "first",
        event("turn-item.updated", "thread", original.clone()),
    )
    .await
    .unwrap();
    assert!(
        owner
            .projections_guard("first", unchanged(&original))
            .await
            .unwrap()
    );
    assert!(
        !owner
            .projections_guard(
                "first",
                ProjectionGuard::TurnItemUnchanged {
                    turn_item_id: "reasoning".into(),
                    expected_json: format!(" {}", original),
                }
            )
            .await
            .unwrap()
    );
    assert!(
        !owner
            .projections_guard("first", pending("thread"))
            .await
            .unwrap()
    );
    apply(
        &mut owner,
        "first",
        event(
            "turn-item.updated",
            "thread",
            item("interrupt-request", 2, "stop"),
        ),
    )
    .await
    .unwrap();
    assert!(
        owner
            .projections_guard("first", pending("thread"))
            .await
            .unwrap()
    );
    assert!(
        !owner
            .projections_guard("first", pending("other-thread"))
            .await
            .unwrap()
    );
    // The competitor cannot change either protected row between a guard and its writes.
    assert!(matches!(
        competing
            .begin_mode("competing", ApplicationTransactionMode::Write, Some(1))
            .await,
        Err(Error::WriterBusy)
    ));
    let changed = item("reasoning", 1, "after-without-timestamp-change");
    apply(
        &mut owner,
        "first",
        event("turn-item.updated", "thread", changed.clone()),
    )
    .await
    .unwrap();
    owner.savepoint("first", "result").await.unwrap();
    apply(
        &mut owner,
        "first",
        event(
            "turn-item.updated",
            "thread",
            item("interrupt-result", 3, "done"),
        ),
    )
    .await
    .unwrap();
    assert!(
        !owner
            .projections_guard("first", pending("thread"))
            .await
            .unwrap()
    );
    owner.rollback_to("first", "result").await.unwrap();
    owner.release("first", "result").await.unwrap();
    assert!(
        owner
            .projections_guard("first", pending("thread"))
            .await
            .unwrap()
    );
    owner.commit("first").await.unwrap();
    competing.begin("second").await.unwrap();
    assert!(
        !competing
            .projections_guard("second", unchanged(&original))
            .await
            .unwrap()
    );
    assert!(
        competing
            .projections_guard("second", unchanged(&changed))
            .await
            .unwrap()
    );
    assert!(
        competing
            .projections_guard("second", pending("thread"))
            .await
            .unwrap()
    );
    apply(
        &mut competing,
        "second",
        event(
            "turn-item.updated",
            "thread",
            item("interrupt-result", 3, "done"),
        ),
    )
    .await
    .unwrap();
    competing.commit("second").await.unwrap();
    owner.begin("final").await.unwrap();
    assert!(
        !owner
            .projections_guard("final", pending("thread"))
            .await
            .unwrap()
    );
    owner.rollback("final").await.unwrap();
}

#[tokio::test]
async fn turn_item_counts_follow_cross_run_moves_deletion_and_nested_rollback() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    let counts = crate::application_turn_item_counts::TABLE;
    let item = |thread: &str, run: Option<&str>| {
        json!({
            "id":"counted-item","threadId":thread,"runId":run,"nodeId":null,
            "providerThreadId":null,"providerTurnId":null,"parentItemId":null,"ordinal":1,
            "type":"assistant_message","status":"completed","updatedAt":NOW,
        })
    };
    app.begin("write").await.unwrap();
    apply(
        &mut app,
        "write",
        event("turn-item.updated", "first", item("first", None)),
    )
    .await
    .unwrap();
    let count = app
        .get("write", counts, &[text_cell("first"), text_cell("")])
        .await
        .unwrap()
        .unwrap();
    assert_eq!(integer(&count, "item_count").unwrap(), 1);
    app.savepoint("write", "move").await.unwrap();
    apply(
        &mut app,
        "write",
        event("turn-item.updated", "second", item("second", Some("run"))),
    )
    .await
    .unwrap();
    assert!(
        app.get("write", counts, &[text_cell("first"), text_cell("")])
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        integer(
            &app.get("write", counts, &[text_cell("second"), text_cell("run")])
                .await
                .unwrap()
                .unwrap(),
            "item_count"
        )
        .unwrap(),
        1
    );
    app.rollback_to("write", "move").await.unwrap();
    assert!(
        app.get("write", counts, &[text_cell("second"), text_cell("run")])
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        integer(
            &app.get("write", counts, &[text_cell("first"), text_cell("")])
                .await
                .unwrap()
                .unwrap(),
            "item_count"
        )
        .unwrap(),
        1
    );
    // The projection owner's deletion path must remove an empty group in the
    // same transaction, including data removed by retention/normalization.
    let mut session = app.take("write").unwrap();
    delete_row(
        &mut session.transaction,
        &session.catalog,
        ITEMS,
        &[text_cell("counted-item")],
    )
    .await
    .unwrap();
    app.finish("write", session, Ok(())).await.unwrap();
    assert!(
        app.get("write", counts, &[text_cell("first"), text_cell("")])
            .await
            .unwrap()
            .is_none()
    );
    app.rollback("write").await.unwrap();
    app.begin("verify").await.unwrap();
    assert!(
        app.get("verify", ITEMS, &[text_cell("counted-item")])
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        app.get("verify", counts, &[text_cell("first"), text_cell("")])
            .await
            .unwrap()
            .is_none()
    );
    app.rollback("verify").await.unwrap();
}

#[tokio::test]
async fn rolled_back_attempts_follow_run_source_order_and_preserve_thread_ownership() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("write").await.unwrap();
    // Insertion, IDs, and ordinals deliberately disagree. The upstream 89
    // plan visits runs by source rowid, then attempts by each run's rowids.
    for (id, ordinal, owner, status) in [
        ("z", 9, "thread", "rolled_back"),
        ("b", 2, "thread", "rolled_back"),
        ("a", 1, "thread", "completed"),
        ("foreign", 1, "other", "rolled_back"),
    ] {
        let mut payload = run(id, ordinal);
        payload["status"] = json!(status);
        payload["threadId"] = json!(owner);
        apply(&mut app, "write", event("run.created", owner, payload))
            .await
            .unwrap();
    }
    // Interleaving attempts also distinguishes run-major order from a global
    // attempt-row scan. Both sides of the join must belong to the thread.
    for (id, run_id, ordinal, owner) in [
        ("b-second", "b", 2, "thread"),
        ("z-second", "z", 2, "thread"),
        ("foreign-attempt", "z", 3, "other"),
        ("b-first", "b", 1, "thread"),
        ("z-first", "z", 1, "thread"),
        ("completed-run", "a", 1, "thread"),
        ("foreign-run", "foreign", 1, "thread"),
    ] {
        apply(
            &mut app,
            "write",
            event(
                "run-attempt.created",
                owner,
                json!({
                    "id":id,"runId":run_id,"attemptOrdinal":ordinal,"rootNodeId":"node",
                    "providerInstanceId":"instance","providerThreadId":"provider",
                    "providerTurnId":null,"status":"completed",
                }),
            ),
        )
        .await
        .unwrap();
    }
    let query = || {
        serde_json::from_value(json!({
            "kind":"rolledback_attempts","thread_id":"thread",
        }))
        .unwrap()
    };
    let expected = json!([
        {"id":"z-second"},{"id":"z-first"},{"id":"b-second"},{"id":"b-first"},
    ]);
    assert_eq!(
        app.projections_context("write", query()).await.unwrap(),
        expected
    );
    app.savepoint("write", "status").await.unwrap();
    let mut changed = run("z", 9);
    changed["status"] = json!("completed");
    apply(
        &mut app,
        "write",
        event("run.updated", "thread", changed.clone()),
    )
    .await
    .unwrap();
    assert_eq!(
        app.projections_context("write", query()).await.unwrap(),
        json!([
            {"id":"b-second"},{"id":"b-first"},
        ])
    );
    app.rollback_to("write", "status").await.unwrap();
    app.release("write", "status").await.unwrap();
    assert_eq!(
        app.projections_context("write", query()).await.unwrap(),
        expected
    );
    // Updating a selected row retains its original source order.
    changed["status"] = json!("rolled_back");
    changed["completedAt"] = json!(NOW);
    apply(&mut app, "write", event("run.updated", "thread", changed))
        .await
        .unwrap();
    app.commit("write").await.unwrap();
    drop(app);
    store.shutdown().await.unwrap();
    let reopened = fixture.connect().await;
    let mut app = ApplicationTransactions::new(reopened.clone());
    app.begin("read").await.unwrap();
    assert_eq!(
        app.projections_context("read", query()).await.unwrap(),
        expected
    );
    app.rollback("read").await.unwrap();
}

#[path = "redb_tool_retention_tests.rs"]
mod tool_retention_tests;

#[tokio::test]
async fn queued_input_092_counts_are_json_guarded_atomic_and_rebuilt_from_v1() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("write").await.unwrap();
    let mut r = run("run", 1);
    r["status"] = json!("queued");
    apply(&mut app, "write", event("run.created", "thread", r))
        .await
        .unwrap();
    let cases: Vec<(String, String, bool)> =
        serde_json::from_str(include_str!("fixtures/queued-input-092.json")).unwrap();
    for (i, (kind, raw, _)) in cases.iter().enumerate() {
        let mut row = spec(ITEMS)
            .columns
            .iter()
            .map(|(name, kind)| {
                (
                    (*name).to_owned(),
                    match kind {
                        T => text_cell("fixture"),
                        I => int_cell(1),
                        NT | NI => nullable_cell(None),
                    },
                )
            })
            .collect::<Map<String, Value>>();
        for (name, value) in [
            ("turn_item_id", i.to_string()),
            ("thread_id", "thread".into()),
            ("run_id", "run".into()),
            ("type", kind.clone()),
            ("payload_json", raw.clone()),
        ] {
            row.insert(name.into(), text_cell(&value));
        }
        let mut session = app.take("write").unwrap();
        write_row(&mut session.transaction, &session.catalog, ITEMS, row)
            .await
            .unwrap();
        assert_eq!(
            read_index::count_equal(
                &mut session,
                ITEMS,
                "_queued_input_run",
                &json!([text_cell("thread"), text_cell("run")])
            )
            .await
            .unwrap(),
            cases[..=i].iter().filter(|v| v.2).count() as u64,
            "case {i}"
        );
        app.finish("write", session, Ok(())).await.unwrap();
    }
    let query = || ProjectionShellQuery::RunItemCounts {
        thread_ids: vec!["thread".into(), "thread".into()],
    };
    let expected = json!([{"thread_id":"thread","run_id":"run","item_count":6}]);
    assert_eq!(
        app.projections_shell("write", query()).await.unwrap(),
        expected
    );
    app.savepoint("write", "delete").await.unwrap();
    let mut session = app.take("write").unwrap();
    delete_row(
        &mut session.transaction,
        &session.catalog,
        ITEMS,
        &[text_cell("0")],
    )
    .await
    .unwrap();
    app.finish("write", session, Ok(())).await.unwrap();
    // Removing an excluded queued input changes both counts atomically.
    assert_eq!(
        app.projections_shell("write", query()).await.unwrap(),
        expected
    );
    app.rollback_to("write", "delete").await.unwrap();
    app.release("write", "delete").await.unwrap();
    app.savepoint("write", "move-queued").await.unwrap();
    let mut session = app.take("write").unwrap();
    let mut moved = read_row(
        &mut session.transaction,
        &session.catalog,
        ITEMS,
        &[text_cell("0")],
    )
    .await
    .unwrap()
    .unwrap()
    .row;
    moved.insert("thread_id".into(), text_cell("other"));
    moved.insert("run_id".into(), nullable_cell(None));
    write_row(&mut session.transaction, &session.catalog, ITEMS, moved)
        .await
        .unwrap();
    for (thread, run, expected) in [("thread", Some("run"), 1), ("other", None, 1)] {
        assert_eq!(
            read_index::count_equal(
                &mut session,
                ITEMS,
                "_queued_input_run",
                &json!([text_cell(thread), nullable_cell(run)])
            )
            .await
            .unwrap(),
            expected
        );
    }
    app.finish("write", session, Ok(())).await.unwrap();
    app.rollback_to("write", "move-queued").await.unwrap();
    app.release("write", "move-queued").await.unwrap();
    app.savepoint("write", "malformed-update").await.unwrap();
    let mut session = app.take("write").unwrap();
    let mut changed = read_row(
        &mut session.transaction,
        &session.catalog,
        ITEMS,
        &[text_cell("0")],
    )
    .await
    .unwrap()
    .unwrap()
    .row;
    changed.insert("payload_json".into(), text_cell("{bad"));
    write_row(&mut session.transaction, &session.catalog, ITEMS, changed)
        .await
        .unwrap();
    app.finish("write", session, Ok(())).await.unwrap();
    assert_eq!(
        app.projections_shell("write", query()).await.unwrap(),
        json!([{"thread_id":"thread","run_id":"run","item_count":7}])
    );
    app.rollback_to("write", "malformed-update").await.unwrap();
    app.release("write", "malformed-update").await.unwrap();
    assert_eq!(
        app.projections_shell("write", query()).await.unwrap(),
        expected
    );
    app.commit("write").await.unwrap();
    // Model the exact old readiness marker and absence of the newly introduced index.
    let mut tx = store.db.begin().await.unwrap();
    let catalog = decode_catalog(&tx.get(&schema_key()).await.unwrap().unwrap()).unwrap();
    let prep = store_key(&format!(
        "application/generation/{}/projection-reads/v1/preparation",
        catalog.generation
    ));
    let mut state: Value = decode(&tx.get(&prep).await.unwrap().unwrap()).unwrap();
    state["version"] = json!(1);
    tx.put(prep, encode(&state).unwrap()).await.unwrap();
    for kind in ["rows", "counts"] {
        let prefix = store_key(&format!(
            "application/generation/{}/projection-reads/v1/{kind}/{ITEMS}/_queued_input_run/",
            catalog.generation
        ));
        for (key, _) in tx.scan(&prefix, &prefix_end(&prefix), 128).await.unwrap() {
            tx.delete(key).await.unwrap();
        }
    }
    tx.commit().await.unwrap();
    app.begin("unprepared").await.unwrap();
    assert!(app.projections_shell("unprepared", query()).await.is_err());
    // A ready v1 owner may lack only the new queued witness. Missing an old
    // relationship witness must still fail the mutation closed.
    app.begin("legacy-write").await.unwrap();
    let mut session = app.take("legacy-write").unwrap();
    let mut changed = read_row(
        &mut session.transaction,
        &session.catalog,
        ITEMS,
        &[text_cell("0")],
    )
    .await
    .unwrap()
    .unwrap()
    .row;
    changed.insert("payload_json".into(), text_cell("{bad"));
    write_row(
        &mut session.transaction,
        &session.catalog,
        ITEMS,
        changed.clone(),
    )
    .await
    .unwrap();
    let prefix = store_key(&format!(
        "application/generation/{}/projection-reads/v1/rows/{ITEMS}/thread_id/",
        session.catalog.generation
    ));
    for (key, _) in session
        .transaction
        .scan(&prefix, &prefix_end(&prefix), 128)
        .await
        .unwrap()
    {
        session.transaction.delete(key).await.unwrap();
    }
    changed.insert("payload_json".into(), text_cell("{}"));
    assert!(matches!(
        write_row(&mut session.transaction, &session.catalog, ITEMS, changed).await,
        Err(Error::IncompatibleStore)
    ));
    app.finish(
        "legacy-write",
        session,
        Err::<(), _>(Error::IncompatibleStore),
    )
    .await
    .unwrap_err();
    drop(app);
    // One bounded page, interruption, reopen, then idempotent completion.
    let first = store.prepare_application_projection_reads().await.unwrap();
    assert!(!first.prepared);
    store.shutdown().await.unwrap();
    let store = Store::open_exclusive(fixture.path()).await.unwrap();
    prepare_reads(&store).await;
    prepare_reads(&store).await;
    let mut app = ApplicationTransactions::new(store.clone());
    app.begin("read").await.unwrap();
    assert_eq!(
        app.projections_shell("read", query()).await.unwrap(),
        expected
    );
    let audit = app
        .projections_recovery(
            "read",
            ProjectionRecoveryQuery::UnreadablePage {
                table: "turn_items".into(),
                after: None,
                limit: 32,
            },
        )
        .await
        .unwrap();
    assert!(
        audit["rows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["payload_json"] == "{bad")
    );
    app.rollback("read").await.unwrap();
    store.shutdown().await.unwrap();
}

fn index_094_row(name: &str, id: &str, thread: &str, raw: &str) -> Map<String, Value> {
    let mut row = spec(name)
        .columns
        .iter()
        .map(|(name, kind)| {
            (
                (*name).into(),
                match kind {
                    T => text_cell("fixture"),
                    I => int_cell(1),
                    NT | NI => nullable_cell(None),
                },
            )
        })
        .collect::<Map<String, Value>>();
    for (key, value) in [
        (spec(name).primary[0], id),
        ("thread_id", thread),
        ("payload_json", raw),
    ] {
        row.insert(key.into(), text_cell(value));
    }
    if name == ITEMS {
        row.insert("type".into(), text_cell("assistant_message"));
    }
    if name == TURNS {
        for (key, value) in [
            ("run_attempt_id", "wanted"),
            ("provider_thread_id", "provider"),
            ("node_id", "node"),
            ("status", "running"),
        ] {
            row.insert(key.into(), text_cell(value));
        }
    }
    row
}

#[tokio::test]
async fn indexes_093_094_bound_actual_reads_and_follow_moves_delete_rollback_and_restart() {
    use super::records::{
        ProjectionRecordField as F, ProjectionRecordFilter, ProjectionRecordsQuery,
    };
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
    for id in ["a", "b"] {
        apply(&mut app,"seed",event("message.updated","thread",json!({"id":id,"threadId":"thread","runId":null,"nodeId":null,"role":"assistant","streaming":false,"createdAt":NOW,"updatedAt":NOW,"text":id}))).await.unwrap();
    }
    app.commit("seed").await.unwrap();
    // More compact history than the remaining real transaction observation budget.
    for batch in 0..20 {
        app.begin("seed").await.unwrap();
        let mut session = app.take("seed").unwrap();
        for i in batch * 8..batch * 8 + 8 {
            let raw = json!({"messageId":if i%2==0 {"a"}else{"b"},"requestId":"x".repeat(4096)})
                .to_string();
            let mut row = index_094_row(ITEMS, &format!("item-{i}"), "thread", &raw);
            row.insert("ordinal".into(), int_cell(i + 1));
            write_row(&mut session.transaction, &session.catalog, ITEMS, row)
                .await
                .unwrap();
            let raw = json!({"id":format!("turn-{i}"),"tokenUsage":{"updatedAt":"x".repeat(4096)}})
                .to_string();
            let mut row = index_094_row(TURNS, &format!("turn-{i}"), "thread", &raw);
            row.insert("ordinal".into(), int_cell(i));
            if i != 0 {
                row.insert("run_attempt_id".into(), text_cell("unrelated"));
            }
            write_row(&mut session.transaction, &session.catalog, TURNS, row)
                .await
                .unwrap();
        }
        app.finish("seed", session, Ok(())).await.unwrap();
        app.commit("seed").await.unwrap();
    }
    app.begin("seed").await.unwrap();
    let mut session = app.take("seed").unwrap();
    for (id, raw, kind, ordinal, owner) in [
        (
            "duplicate",
            r#"{"messageId":"a","messageId":"ignored"}"#,
            "user_message",
            -5,
            "thread",
        ),
        ("malformed", "{bad", "user_message", -99, "thread"),
        (
            "non-message",
            r#"{"messageId":"a"}"#,
            "command",
            -99,
            "thread",
        ),
        (
            "foreign",
            r#"{"messageId":"a"}"#,
            "user_message",
            -100,
            "other",
        ),
    ] {
        let mut row = index_094_row(ITEMS, id, owner, raw);
        row.insert("type".into(), text_cell(kind));
        row.insert("ordinal".into(), int_cell(ordinal));
        write_row(&mut session.transaction, &session.catalog, ITEMS, row)
            .await
            .unwrap();
    }
    let mut foreign = index_094_row(TURNS, "foreign-turn", "other", r#"{"id":"foreign"}"#);
    foreign.insert("provider_thread_id".into(), text_cell("other-provider"));
    write_row(&mut session.transaction, &session.catalog, TURNS, foreign)
        .await
        .unwrap();
    app.finish("seed", session, Ok(())).await.unwrap();
    app.commit("seed").await.unwrap();
    let filler = store_key("test/index-094/read-budget");
    let mut tx = store.db.begin().await.unwrap();
    tx.put(filler.clone(), vec![7; crate::MAX_BATCH_BYTES - 256 * 1024])
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let query = || ProjectionRecordsQuery {
        thread_id: "thread".into(),
        fields: vec![F::ProviderTurns, F::Messages],
        window: None,
        filter: Some(ProjectionRecordFilter {
            provider_turn_attempt_ids: Some(vec!["wanted".into(), "wanted".into()]),
            ..Default::default()
        }),
    };
    // Baseline cohort enumeration actually exceeds the same remaining budget.
    for table in [TURNS, ITEMS] {
        app.begin("scan-control").await.unwrap();
        let mut session = app.take("scan-control").unwrap();
        session.transaction.get(&filler).await.unwrap();
        let error = read_index::window::equal_metadata(
            &mut session,
            table,
            "thread_id",
            &text_cell("thread"),
        )
        .await
        .err()
        .expect("cohort enumeration must exceed 256 KiB");
        assert!(matches!(error, Error::ResourceLimit(_)));
        app.finish("scan-control", session, Err::<(), _>(error))
            .await
            .unwrap_err();
    }
    app.begin("read").await.unwrap();
    let mut session = app.take("read").unwrap();
    session.transaction.get(&filler).await.unwrap();
    app.finish("read", session, Ok(())).await.unwrap();
    let actual = app.projection_records("read", query()).await.unwrap();
    assert_eq!(actual.rows[&F::ProviderTurns].len(), 1);
    assert_eq!(
        serde_json::from_str::<Value>(&actual.rows[&F::ProviderTurns][0]).unwrap()["id"],
        "turn-0"
    );
    assert_eq!(
        actual
            .message_ordinals
            .iter()
            .map(|v| (v.message_id.as_str(), v.ordinal))
            .collect::<Vec<_>>(),
        [("a", -5), ("b", 2)]
    );
    app.rollback("read").await.unwrap();
    app.begin("control").await.unwrap();
    let mut session = app.take("control").unwrap();
    session.transaction.get(&filler).await.unwrap();
    app.finish("control", session, Ok(())).await.unwrap();
    let control = app
        .projections_control(
            "control",
            super::control::ProjectionControlQuery::RunningTurnDetails {
                provider_thread_id: Some("provider".into()),
                run_attempt_id: Some("wanted".into()),
                node_id: Some("node".into()),
            },
        )
        .await
        .unwrap();
    assert_eq!(control["providerTurns"].as_array().unwrap().len(), 1);
    app.rollback("control").await.unwrap();
    // Atomic min replacement, identity/thread moves and deletion expose the next ordinal.
    app.begin("move").await.unwrap();
    app.savepoint("move", "before").await.unwrap();
    let mut session = app.take("move").unwrap();
    let mut row = read_row(
        &mut session.transaction,
        &session.catalog,
        ITEMS,
        &[text_cell("duplicate")],
    )
    .await
    .unwrap()
    .unwrap()
    .row;
    row.insert("thread_id".into(), text_cell("other"));
    write_row(&mut session.transaction, &session.catalog, ITEMS, row)
        .await
        .unwrap();
    delete_row(
        &mut session.transaction,
        &session.catalog,
        ITEMS,
        &[text_cell("item-1")],
    )
    .await
    .unwrap();
    let mut turn = read_row(
        &mut session.transaction,
        &session.catalog,
        TURNS,
        &[text_cell("turn-0")],
    )
    .await
    .unwrap()
    .unwrap()
    .row;
    turn.insert("run_attempt_id".into(), text_cell("moved"));
    write_row(&mut session.transaction, &session.catalog, TURNS, turn)
        .await
        .unwrap();
    app.finish("move", session, Ok(())).await.unwrap();
    let moved = app.projection_records("move", query()).await.unwrap();
    assert!(moved.rows[&F::ProviderTurns].is_empty());
    assert_eq!(
        moved
            .message_ordinals
            .iter()
            .map(|v| v.ordinal)
            .collect::<Vec<_>>(),
        [1, 4]
    );
    app.rollback_to("move", "before").await.unwrap();
    app.release("move", "before").await.unwrap();
    assert_eq!(
        app.projection_records("move", query())
            .await
            .unwrap()
            .message_ordinals,
        actual.message_ordinals
    );
    app.commit("move").await.unwrap();
    drop(app);
    store.shutdown().await.unwrap();
    let store = Store::open_exclusive(fixture.path()).await.unwrap();
    let mut app = ApplicationTransactions::new(store.clone());
    app.begin("reopen").await.unwrap();
    assert_eq!(
        app.projection_records("reopen", query())
            .await
            .unwrap()
            .message_ordinals,
        actual.message_ordinals
    );
    app.rollback("reopen").await.unwrap();
    drop(app);
    store.shutdown().await.unwrap();
    println!(
        "093/094 actual native filtered reads pass under remaining 256KiB observation budget; both cohort scan controls fail; first ordinals skip 160 duplicate items and unrelated provider turns"
    );
}

#[tokio::test]
async fn indexes_094_v2_replay_is_bounded_resumable_strict_and_follows_writes() {
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    for i in 0..40 {
        app.begin("seed").await.unwrap();
        let mut session = app.take("seed").unwrap();
        let mut row = index_094_row(
            ITEMS,
            &format!("item-{i}"),
            "thread",
            r#"{"messageId":"a"}"#,
        );
        row.insert("ordinal".into(), int_cell(i));
        write_row(&mut session.transaction, &session.catalog, ITEMS, row)
            .await
            .unwrap();
        let mut row = index_094_row(TURNS, &format!("turn-{i}"), "thread", r#"{"id":"fixture"}"#);
        row.insert("ordinal".into(), int_cell(i));
        write_row(&mut session.transaction, &session.catalog, TURNS, row)
            .await
            .unwrap();
        app.finish("seed", session, Ok(())).await.unwrap();
        app.commit("seed").await.unwrap();
    }
    let mut tx = store.db.begin().await.unwrap();
    let catalog = decode_catalog(&tx.get(&schema_key()).await.unwrap().unwrap()).unwrap();
    let prep = store_key(&format!(
        "application/generation/{}/projection-reads/v1/preparation",
        catalog.generation
    ));
    let mut state: Value = decode(&tx.get(&prep).await.unwrap().unwrap()).unwrap();
    state["version"] = json!(2);
    tx.put(prep.clone(), encode(&state).unwrap()).await.unwrap();
    for suffix in [
        format!("rows/{TURNS}/run_attempt_id/"),
        format!("counts/{TURNS}/run_attempt_id/"),
        "message-ordinal/".into(),
    ] {
        let prefix = store_key(&format!(
            "application/generation/{}/projection-reads/v1/{suffix}",
            catalog.generation
        ));
        for (key, _) in tx.scan(&prefix, &prefix_end(&prefix), 512).await.unwrap() {
            tx.delete(key).await.unwrap();
        }
    }
    let prefix = store_key(&format!(
        "application/generation/{}/projection-reads/v1/window-meta/{ITEMS}/",
        catalog.generation
    ));
    for (key, bytes) in tx.scan(&prefix, &prefix_end(&prefix), 128).await.unwrap() {
        let mut value: Value = decode(&bytes).unwrap();
        value["row"]
            .as_object_mut()
            .unwrap()
            .remove("_native_message_id");
        tx.put(key, encode(&value).unwrap()).await.unwrap();
    }
    tx.commit().await.unwrap();
    app.begin("not-ready").await.unwrap();
    let mut session = app.take("not-ready").unwrap();
    let result = read_index::message_ordinals(&mut session, "thread", None).await;
    assert!(result.is_err());
    app.finish("not-ready", session, result).await.unwrap_err();
    // Exercise real v2 metadata compatibility before the first replay page.
    app.begin("legacy").await.unwrap();
    let mut session = app.take("legacy").unwrap();
    let mut row = read_row(
        &mut session.transaction,
        &session.catalog,
        ITEMS,
        &[text_cell("item-0")],
    )
    .await
    .unwrap()
    .unwrap()
    .row;
    row.insert("ordinal".into(), int_cell(-1));
    write_row(&mut session.transaction, &session.catalog, ITEMS, row)
        .await
        .unwrap();
    app.finish("legacy", session, Ok(())).await.unwrap();
    app.commit("legacy").await.unwrap();
    let first = store.prepare_application_projection_reads().await.unwrap();
    assert!(!first.prepared && first.indexed_rows <= 32);
    // The readiness version is now3 but old unvisited metadata still exists.
    app.begin("partial").await.unwrap();
    let mut session = app.take("partial").unwrap();
    let mut row = read_row(
        &mut session.transaction,
        &session.catalog,
        ITEMS,
        &[text_cell("item-39")],
    )
    .await
    .unwrap()
    .unwrap()
    .row;
    row.insert("ordinal".into(), int_cell(-2));
    row.insert("payload_json".into(), text_cell(r#"{"messageId":"b"}"#));
    write_row(&mut session.transaction, &session.catalog, ITEMS, row)
        .await
        .unwrap();
    let mut row = read_row(
        &mut session.transaction,
        &session.catalog,
        TURNS,
        &[text_cell("turn-39")],
    )
    .await
    .unwrap()
    .unwrap()
    .row;
    row.insert("run_attempt_id".into(), text_cell("moved"));
    write_row(&mut session.transaction, &session.catalog, TURNS, row)
        .await
        .unwrap();
    app.finish("partial", session, Ok(())).await.unwrap();
    app.commit("partial").await.unwrap();
    drop(app);
    store.shutdown().await.unwrap();
    let store = Store::open_exclusive(fixture.path()).await.unwrap();
    let mut before = first.indexed_rows;
    let mut pages = 0;
    loop {
        let result = store.prepare_application_projection_reads().await.unwrap();
        assert!(result.indexed_rows - before <= 32);
        before = result.indexed_rows;
        pages += 1;
        assert!(pages < 256);
        if result.prepared {
            break;
        }
    }
    prepare_reads(&store).await;
    let mut app = ApplicationTransactions::new(store.clone());
    app.begin("read").await.unwrap();
    let mut session = app.take("read").unwrap();
    assert_eq!(
        read_index::message_ordinals(&mut session, "thread", None)
            .await
            .unwrap(),
        std::collections::BTreeMap::from([("a".into(), -1), ("b".into(), -2)])
    );
    assert_eq!(
        read_index::count_equal(&mut session, TURNS, "run_attempt_id", &text_cell("wanted"))
            .await
            .unwrap(),
        39
    );
    assert_eq!(
        read_index::count_equal(&mut session, TURNS, "run_attempt_id", &text_cell("moved"))
            .await
            .unwrap(),
        1
    );
    app.finish("read", session, Ok(())).await.unwrap();
    app.rollback("read").await.unwrap();
    // A missing v3 ordered witness fails mutation closed, then rollback restores it.
    app.begin("damage").await.unwrap();
    let mut session = app.take("damage").unwrap();
    let prefix = store_key(&format!(
        "application/generation/{}/projection-reads/v1/message-ordinal/",
        catalog.generation
    ));
    for (key, _) in session
        .transaction
        .scan(&prefix, &prefix_end(&prefix), 128)
        .await
        .unwrap()
    {
        session.transaction.delete(key).await.unwrap();
    }
    let mut row = read_row(
        &mut session.transaction,
        &session.catalog,
        ITEMS,
        &[text_cell("item-0")],
    )
    .await
    .unwrap()
    .unwrap()
    .row;
    row.insert("ordinal".into(), int_cell(-3));
    assert!(matches!(
        write_row(&mut session.transaction, &session.catalog, ITEMS, row).await,
        Err(Error::IncompatibleStore)
    ));
    app.finish("damage", session, Err::<(), _>(Error::IncompatibleStore))
        .await
        .unwrap_err();
    drop(app);
    store.shutdown().await.unwrap();
    println!(
        "v2->v3 indexed replay: bounded <=32 rows/page, interleaved writes, interruption/reopen, idempotent counters and strict missing-witness refusal"
    );
}

#[tokio::test]
async fn indexes_094_native_matches_sqlite_shared_vectors_and_point_selection() {
    let vectors: Value =
        serde_json::from_str(include_str!("fixtures/indexes-093-094.json")).unwrap();
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("write").await.unwrap();
    let mut session = app.take("write").unwrap();
    for case in vectors["cases"].as_array().unwrap() {
        let mut row = index_094_row(
            ITEMS,
            case["id"].as_str().unwrap(),
            case["thread"].as_str().unwrap(),
            case["raw"].as_str().unwrap(),
        );
        row.insert(
            "ordinal".into(),
            int_cell(case["ordinal"].as_i64().unwrap()),
        );
        row.insert("type".into(), text_cell(case["kind"].as_str().unwrap()));
        write_row(&mut session.transaction, &session.catalog, ITEMS, row)
            .await
            .unwrap();
    }
    let found = read_index::message_ordinals(&mut session, "thread", None)
        .await
        .unwrap();
    assert_eq!(
        json!(found.into_iter().collect::<Vec<_>>()),
        vectors["expected"]
    );
    let ids = std::collections::BTreeSet::from(["a".into(), "missing".into()]);
    assert_eq!(
        read_index::message_ordinals(&mut session, "thread", Some(&ids))
            .await
            .unwrap(),
        std::collections::BTreeMap::from([("a".into(), -7)])
    );
    app.finish("write", session, Ok(())).await.unwrap();
    app.rollback("write").await.unwrap();
    drop(app);
    store.shutdown().await.unwrap();
}

#[tokio::test]
async fn batch_095_inline_flag_matches_sqlite_and_live_writes_follow_rollback_reopen() {
    let vectors: Value = serde_json::from_str(include_str!("fixtures/batch-095-096.json")).unwrap();
    let fixture = TestFixture::start().await;
    let store = fixture.initialize().await;
    let mut app = initialize(&store).await;
    prepare(&store).await;
    prepare_reads(&store).await;
    app.begin("vectors").await.unwrap();
    let mut session = app.take("vectors").unwrap();
    for (i, case) in vectors["inline"].as_array().unwrap().iter().enumerate() {
        let mut row = index_094_row(
            ITEMS,
            &format!("case-{i}"),
            "thread",
            case["raw"].as_str().unwrap(),
        );
        row.insert("type".into(), text_cell(case["kind"].as_str().unwrap()));
        write_row(&mut session.transaction, &session.catalog, ITEMS, row)
            .await
            .unwrap();
        let stored = read_row(
            &mut session.transaction,
            &session.catalog,
            ITEMS,
            &[text_cell(&format!("case-{i}"))],
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            integer(&stored.row, "inline_work_output").unwrap(),
            case["expected"].as_i64().unwrap(),
            "case {i}"
        );
    }
    app.finish("vectors", session, Ok(())).await.unwrap();
    app.rollback("vectors").await.unwrap();
    let tool = |marker: bool| json!({"id":"tool","threadId":"thread","runId":null,"nodeId":null,"providerThreadId":null,"providerTurnId":null,"parentItemId":null,"ordinal":1,"type":"dynamic_tool","status":"completed","updatedAt":NOW,"toolName":if marker {"send_to_user"}else{"ordinary"}});
    app.begin("write").await.unwrap();
    apply(
        &mut app,
        "write",
        event("turn-item.updated", "thread", tool(true)),
    )
    .await
    .unwrap();
    app.savepoint("write", "saved").await.unwrap();
    apply(
        &mut app,
        "write",
        event("turn-item.updated", "thread", tool(false)),
    )
    .await
    .unwrap();
    assert_eq!(
        integer(&get(&mut app, ITEMS, "tool").await, "inline_work_output").unwrap(),
        0
    );
    app.rollback_to("write", "saved").await.unwrap();
    app.release("write", "saved").await.unwrap();
    assert_eq!(
        integer(&get(&mut app, ITEMS, "tool").await, "inline_work_output").unwrap(),
        1
    );
    app.commit("write").await.unwrap();
    drop(app);
    store.shutdown().await.unwrap();
    let store = Store::open_exclusive(fixture.path()).await.unwrap();
    let mut app = ApplicationTransactions::new(store.clone());
    app.begin("read").await.unwrap();
    let query = serde_json::from_value(
        json!({"kind":"timeline","thread_id":"thread","include_persistent_output":true}),
    )
    .unwrap();
    let timeline = app.projection_window_query("read", query).await.unwrap();
    assert_eq!(timeline[0]["persistent_output"], 1);
    app.rollback("read").await.unwrap();
    drop(app);
    store.shutdown().await.unwrap();
}
