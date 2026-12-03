pub mod dashboard;
pub mod expenses;
pub mod gdrive;
pub mod ideas;
pub mod lab;
pub mod scholars;
pub mod settings;
pub mod timeline;

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use rusqlite::Connection;

    use crate::core_commands::{dashboard, ideas, lab, scholars, settings, timeline};
    use crate::core_models::{
        CapturePaperInput, IdeaInput, IdeaPatch, LabLogInput, LabLogStepCheck, LabSopInput,
        LabSopStep, ResearchTopicInput, ScholarInput, ScholarPaperFilter, TimelineEventInput,
    };
    use crate::db;

    #[test]
    fn test_backend_core_full_crud_and_dashboard_roundtrip() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        db::init_db(&conn).expect("init_db");

        // 1. Settings update & secret masking
        let mut updates = HashMap::new();
        updates.insert("theme".to_string(), "light".to_string());
        updates.insert("openalex_email".to_string(), "test@example.edu".to_string());
        updates.insert("zotero_api_key".to_string(), "super-secret-key".to_string());
        let st = settings::settings_update_inner(&conn, updates).expect("settings_update");
        assert_eq!(st.theme, "light");
        assert_eq!(st.openalex_email, "test@example.edu");
        assert!(st.zotero_api_key_set);

        // 2. Topics CRUD (open-source fresh DB starts with 0 topics)
        let initial_topics = scholars::topic_list_inner(&conn).expect("topic_list");
        assert_eq!(initial_topics.len(), 0);
        let new_topic = scholars::topic_upsert_inner(
            &conn,
            ResearchTopicInput {
                id: None,
                name: "表征学习与基础模型".to_string(),
                keywords: vec!["foundation model".to_string(), "sparse attention".to_string()],
                description: Some("追踪高效长上下文建模与跨模态表征学习前沿".to_string()),
                color: Some("#f59e0b".to_string()),
                active: Some(true),
            },
        )
        .expect("topic_upsert");
        assert_eq!(scholars::topic_list_inner(&conn).unwrap().len(), 1);

        // 3. Scholars CRUD + manual paper capture + flags
        let scholar = scholars::scholar_upsert_inner(
            &conn,
            ScholarInput {
                id: None,
                name: "Jane Doe".to_string(),
                affiliation: Some("Stanford University".to_string()),
                research_focus: Some("Machine Learning & Computational Biology".to_string()),
                openalex_id: Some("https://openalex.org/A5023888391".to_string()),
                orcid: Some("https://orcid.org/0000-0002-1825-0097".to_string()),
                h_index: Some(42),
                works_count: Some(120),
                citations_count: Some(6800),
                tags: Some(vec!["ML".to_string(), "Genomics".to_string()]),
                ..Default::default()
            },
        )
        .expect("scholar_upsert");
        assert_eq!(scholar.openalex_id, "A5023888391");
        assert_eq!(scholar.orcid, "0000-0002-1825-0097");
        assert_eq!(scholars::scholar_list_inner(&conn).unwrap().len(), 1);

        let paper = scholars::insert_captured_paper_inner(
            &conn,
            CapturePaperInput {
                url_or_title: "Efficient sparse attention foundation models for scientific discovery".to_string(),
                why_read: Some("核心架构高度相关".to_string()),
                scholar_id: Some(scholar.id.clone()),
                topic_id: Some(new_topic.id.clone()),
            },
            None,
        )
        .expect("capture paper");
        assert_eq!(paper.source, "manual");
        assert_eq!(paper.key_takeaway, "核心架构高度相关");
        assert_eq!(paper.scholar_name.as_deref(), Some("Jane Doe"));
        assert!(!paper.is_read);

        let flagged = scholars::scholar_update_paper_flags_inner(
            &conn,
            &paper.id,
            Some(false),
            Some(true),
            Some(true),
        )
        .expect("update flags");
        assert!(flagged.is_starred);
        assert!(flagged.imported_to_zotero);

        let filtered = scholars::scholar_list_papers_inner(
            &conn,
            Some(ScholarPaperFilter {
                starred_only: Some(true),
                search: Some("sparse attention".to_string()),
                ..Default::default()
            }),
        )
        .expect("list papers");
        assert_eq!(filtered.len(), 1);

        // 4. Ideas CRUD + partial patch
        let idea = ideas::idea_create_inner(
            &conn,
            IdeaInput {
                title: "稀疏注意力机制在长序列建模中的扩展性".to_string(),
                content: Some("对比局部窗口与分层路由在百万 token 推理下的吞吐与精度".to_string()),
                research_line: Some("高效基础模型".to_string()),
                tags: Some(vec!["attention".to_string(), "efficiency".to_string()]),
                priority: Some("high".to_string()),
                linked_zotero_key: Some("ABCD1234".to_string()),
                ..Default::default()
            },
        )
        .expect("idea_create");
        assert_eq!(idea.status, "inbox");
        assert_eq!(idea.linked_zotero_key.as_deref(), Some("ABCD1234"));

        let patched = ideas::idea_update_inner(
            &conn,
            &idea.id,
            IdeaPatch {
                status: Some("kept".to_string()),
                linked_zotero_key: None, // absent -> preserve ABCD1234
                ..Default::default()
            },
        )
        .expect("idea_update preserve");
        assert_eq!(patched.status, "kept");
        assert_eq!(patched.linked_zotero_key.as_deref(), Some("ABCD1234"));

        let cleared = ideas::idea_update_inner(
            &conn,
            &idea.id,
            IdeaPatch {
                linked_zotero_key: Some(None), // explicit null -> clear
                ..Default::default()
            },
        )
        .expect("idea_update clear");
        assert_eq!(cleared.linked_zotero_key, None);

        // Create a second inbox idea so dashboard inbox count > 0
        let _inbox_idea = ideas::idea_create_inner(
            &conn,
            IdeaInput {
                title: "补充实验方案草稿".to_string(),
                research_line: Some("高效基础模型".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            ideas::idea_list_inner(&conn, Some("inbox"), None, Some("高效基础模型"))
                .unwrap()
                .len(),
            1
        );

        // 5. Timeline CRUD (set target_date = today + 7 days so it appears in upcomingDeadlines)
        let upcoming_date = (chrono::Utc::now().date_naive() + chrono::Duration::days(7))
            .format("%Y-%m-%d")
            .to_string();
        let event = timeline::timeline_upsert_inner(
            &conn,
            TimelineEventInput {
                id: None,
                event_type: "submission".to_string(),
                title: "Nature Communications 投稿截稿".to_string(),
                subtitle: Some("初稿与补充材料提交".to_string()),
                target_date: upcoming_date,
                research_line: Some("高效基础模型".to_string()),
                venue: Some("Nature Communications".to_string()),
                tier_tags: Some(vec!["Q1".to_string(), "Peer-Reviewed".to_string()]),
                starred: Some(true),
                status: Some("in_progress".to_string()),
                progress: Some(75),
                linked_idea_id: Some(idea.id.clone()),
                ..Default::default()
            },
        )
        .expect("timeline_upsert");
        assert_eq!(event.progress, 75);
        assert_eq!(
            timeline::timeline_list_inner(&conn, Some("submission"), None)
                .unwrap()
                .len(),
            1
        );

        // 6. Lab SOP & Lab Log CRUD
        let seeded_sops = lab::lab_sop_list_inner(&conn, None, None).unwrap();
        assert_eq!(seeded_sops.len(), 12);
        let custom_sop = lab::lab_sop_upsert_inner(
            &conn,
            LabSopInput {
                id: None,
                category: "dry".to_string(),
                group_name: "评测基准".to_string(),
                title: "长上下文基准评测协议".to_string(),
                tags: Some(vec!["Benchmark".to_string(), "Reproducibility".to_string()]),
                summary: Some("评估不同注意力机制在长序列任务下的延迟与准确率。".to_string()),
                steps: vec![LabSopStep {
                    step: 1,
                    title: "固定随机种子与评测集".to_string(),
                    purpose: "保证跨实验完全可复现".to_string(),
                    operation: "校验数据集 SHA-256 并加载配置文件".to_string(),
                    params: "seed=42, batch_size=8".to_string(),
                    notes: "记录 GPU 型号与驱动版本".to_string(),
                }],
                ..Default::default()
            },
        )
        .expect("lab_sop_upsert");
        assert_eq!(lab::lab_sop_list_inner(&conn, Some("dry"), None).unwrap().len(), 5);

        let log = lab::lab_log_upsert_inner(
            &conn,
            LabLogInput {
                id: None,
                sop_id: Some(custom_sop.id.clone()),
                title: "基线评测运行 #01".to_string(),
                date: chrono::Utc::now().format("%Y-%m-%d").to_string(),
                research_line: Some("高效基础模型".to_string()),
                status: Some("completed".to_string()),
                step_checks: Some(vec![LabLogStepCheck {
                    step: 1,
                    checked: true,
                    actual_params: "seed=42, fp16".to_string(),
                    note: "吞吐提升 2.1x".to_string(),
                }]),
                observations: Some("长序列显存峰值下降 48%".to_string()),
                conclusions: Some("达到预期优化目标".to_string()),
                linked_timeline_id: Some(event.id.clone()),
                ..Default::default()
            },
        )
        .expect("lab_log_upsert");
        assert_eq!(log.sop_title.as_deref(), Some("长上下文基准评测协议"));
        assert_eq!(
            lab::lab_log_list_inner(&conn, Some(&custom_sop.id), None)
                .unwrap()
                .len(),
            1
        );

        // 7. Dashboard aggregation verification
        let overview = dashboard::dashboard_get_overview_inner(&conn).expect("dashboard overview");
        assert_eq!(overview.scholar_count, 1);
        assert_eq!(overview.unread_paper_count, 1);
        assert_eq!(overview.idea_inbox_count, 1);
        assert_eq!(overview.idea_total_count, 2);
        assert_eq!(overview.upcoming_deadlines.len(), 1);
        assert_eq!(overview.recent_papers.len(), 1);
        assert_eq!(overview.recent_logs.len(), 1);
        assert_eq!(overview.active_sop_count, 13);
        assert_eq!(overview.zotero_pending_writes_count, 0);
        let line_stat = overview
            .research_line_stats
            .iter()
            .find(|s| s.name == "高效基础模型")
            .expect("research line stat");
        assert_eq!(line_stat.ideas, 2);
        assert_eq!(line_stat.events, 1);
        assert_eq!(line_stat.logs, 1);

        // 8. Delete roundtrips
        lab::lab_log_delete_inner(&conn, &log.id).unwrap();
        lab::lab_sop_delete_inner(&conn, &custom_sop.id).unwrap();
        timeline::timeline_delete_inner(&conn, &event.id).unwrap();
        ideas::idea_delete_inner(&conn, &idea.id).unwrap();
        scholars::scholar_delete_inner(&conn, &scholar.id).unwrap();
        scholars::topic_delete_inner(&conn, &new_topic.id).unwrap();
        assert_eq!(scholars::scholar_list_inner(&conn).unwrap().len(), 0);
    }

    #[test]
    fn test_zero_research_lines_all_modules_work_cleanly() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        db::init_db(&conn).expect("init_db");

        // Fresh DB must have 0 research topics and 0 default keywords
        assert!(scholars::topic_list_inner(&conn).unwrap().is_empty());
        let st = db::load_app_settings(&conn).unwrap();
        assert!(st.research_topics_keywords.is_empty());
        assert!(!st.auto_start);

        // Dashboard with 0 topics & 0 records
        let overview = dashboard::dashboard_get_overview_inner(&conn).unwrap();
        assert!(overview.research_line_stats.is_empty());
        assert_eq!(overview.scholar_count, 0);

        // Capturing a paper with 0 research topics and 0 keywords must succeed without fallback defaults
        let paper = scholars::insert_captured_paper_inner(
            &conn,
            CapturePaperInput {
                url_or_title: "Quantum error correction on superconducting qubits".to_string(),
                why_read: None,
                scholar_id: None,
                topic_id: None,
            },
            None,
        )
        .unwrap();
        assert_eq!(paper.topic_id, None);
        assert!(paper.matched_topics.is_empty());

        // Creating ideas, timeline events, lab logs & daily notes with empty research_line works cleanly
        let idea = ideas::idea_create_inner(
            &conn,
            IdeaInput {
                title: "Untagged idea".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(idea.research_line, "");
        assert_eq!(ideas::idea_list_inner(&conn, None, None, None).unwrap().len(), 1);

        let ev = timeline::timeline_upsert_inner(
            &conn,
            TimelineEventInput {
                event_type: "milestone".to_string(),
                title: "General milestone".to_string(),
                target_date: "2026-12-15".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(ev.research_line, "");
        assert_eq!(timeline::timeline_list_inner(&conn, None, None).unwrap().len(), 1);

        let log = lab::lab_log_upsert_inner(
            &conn,
            LabLogInput {
                title: "General log".to_string(),
                date: "2026-11-29".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(log.research_line, "");

        let note = lab::lab_daily_note_upsert_inner(
            &conn,
            crate::core_models::LabDailyNoteInput {
                id: None,
                date: "2026-11-29".to_string(),
                content: "General daily note".to_string(),
                mentions: None,
                research_line: None,
                mood_tag: None,
            },
        )
        .unwrap();
        assert_eq!(note.research_line, "");

        // Dashboard still shows empty research_line_stats when all records have empty research_line
        let overview_after = dashboard::dashboard_get_overview_inner(&conn).unwrap();
        assert!(overview_after.research_line_stats.is_empty());
        assert_eq!(overview_after.idea_total_count, 1);

        // Renaming references when nothing matches returns 0 updated without error
        let rename = settings::topic_rename_references_inner(&conn, "NonExistent", "New").unwrap();
        assert_eq!(rename.ideas_updated, 0);
        assert_eq!(rename.events_updated, 0);
        assert_eq!(rename.logs_updated, 0);
        assert_eq!(rename.daily_notes_updated, 0);
        assert_eq!(rename.expenses_updated, 0);
    }
}
