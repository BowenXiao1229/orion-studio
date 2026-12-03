use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::time::Instant;

use anyhow::{anyhow, Result};
use tauri::{AppHandle, State};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::ai_provider;
use crate::codex_service::CodexExecRequest;
use crate::core_models::{
    ScholarAiQueryPlan, ScholarAiSearchInput, ScholarAiSearchResponse, ScholarAvatarResolveInput,
    ScholarSearchCandidate,
};
use crate::db;
use crate::openalex;
use crate::pubmed::{self, PubMedOptions};
use crate::scholar_avatar;
use crate::state::AppState;

const SCHOLAR_AI_PLAN_SCHEMA_JSON: &str = r#"{
  "type": "object",
  "additionalProperties": false,
  "required": [
    "intent",
    "personNameZh",
    "personNameEnVariants",
    "institutionZh",
    "institutionEnVariants",
    "departmentOrFieldZh",
    "departmentOrFieldEn",
    "pubmedQueries",
    "openalexName",
    "openalexInstitution",
    "portraitQueries",
    "explanation"
  ],
  "properties": {
    "intent": { "type": "string", "enum": ["specific_person", "topic_experts"] },
    "personNameZh": { "type": "string" },
    "personNameEnVariants": { "type": "array", "items": { "type": "string" } },
    "institutionZh": { "type": "string" },
    "institutionEnVariants": { "type": "array", "items": { "type": "string" } },
    "departmentOrFieldZh": { "type": "string" },
    "departmentOrFieldEn": { "type": "array", "items": { "type": "string" } },
    "pubmedQueries": { "type": "array", "items": { "type": "string" } },
    "openalexName": { "type": "string" },
    "openalexInstitution": { "type": "string" },
    "portraitQueries": { "type": "array", "items": { "type": "string" } },
    "explanation": { "type": "string" }
  }
}"#;

fn resolve_work_dir(state: &AppState) -> PathBuf {
    state
        .db_path
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| state.cache_dir.clone())
}

pub fn build_scholar_ai_plan_prompt(user_query: &str) -> String {
    format!(
        "你是学术检索查询解析器。请将用户输入的自然语言学者检索请求解析为精确的英文/中英文学术数据库检索计划，严格输出 JSON。\n\n\
         规则：\n\
         1. 若用户在寻找特定学者（例如“清华大学 计算机 朱军”、“Stanford CRISPR Jennifer Doudna”），设 `intent` 为 `\"specific_person\"`。\n\
            - 将中文姓名转为规范英文拼音变体放入 `personNameEnVariants`（优先常见论文署名顺序，例如 `[\"Jun Zhu\", \"Zhu Jun\"]`；双字名同时给连写和连字符变体）。\n\
            - 将中文高校/医院/研究所译为权威英文机构名放入 `institutionEnVariants`。\n\
            - 将院系、科室或细分方向译为英文关键词放入 `departmentOrFieldEn`。\n\
            - 在 `pubmedQueries` 中构造 1~2 条精确 PubMed 布尔检索式：第 1 条结合姓名+机构+领域（使用 `[Author]`、`[Affiliation]`、`[Title/Abstract]`），第 2 条放宽为姓名+机构（用于兜底）。\n\
            - `openalexName` 填最常用英文名，`openalexInstitution` 填主机构标准英文名。\n\
            - `portraitQueries` 填 1~2 条用于搜索真人照片的简洁关键词。\n\
         2. 若用户在按研究方向找领域代表学者，设 `intent` 为 `\"topic_experts\"`。\n\
            - 在 `personNameEnVariants` 中列出 3~5 位该领域真实存在的代表性学者英文全名（严禁编造虚构姓名）。\n\
            - 在 `departmentOrFieldEn` 中填入核心英文检索词，在 `pubmedQueries` 中给 1 条精准领域检索式。\n\
         3. `explanation` 用一句话（不超过 40 字）客观说明解析结果，不要客套话。\n\
         4. 严格输出纯 JSON 对象，不要包含 Markdown 代码块或任何额外解释。\n\n\
         用户输入：{user_query}"
    )
}

pub fn parse_ai_query_plan_json(raw: &str) -> Result<ScholarAiQueryPlan> {
    let trimmed = raw.trim();
    let stripped = if let Some(rest) = trimmed.strip_prefix("```json") {
        rest.strip_suffix("```").unwrap_or(rest).trim()
    } else if let Some(rest) = trimmed.strip_prefix("```") {
        rest.strip_suffix("```").unwrap_or(rest).trim()
    } else {
        trimmed
    };
    let slice = if let (Some(s), Some(e)) = (stripped.find('{'), stripped.rfind('}')) {
        if s < e {
            &stripped[s..=e]
        } else {
            stripped
        }
    } else {
        stripped
    };
    let mut plan: ScholarAiQueryPlan =
        serde_json::from_str(slice).map_err(|e| anyhow!("AI 查询计划 JSON 解析失败: {e}"))?;
    if plan.intent != "topic_experts" {
        plan.intent = "specific_person".to_string();
    }
    Ok(plan)
}

fn build_epmc_query_from_plan(plan: &ScholarAiQueryPlan, name_variant: &str) -> String {
    let clean_name = name_variant.replace('"', "").trim().to_string();
    if clean_name.is_empty() {
        return String::new();
    }
    let parts: Vec<&str> = clean_name.split_whitespace().collect();
    let auth_clause = if parts.len() == 2 {
        format!(
            "(AUTH:\"{} {}\" OR AUTH:\"{} {}\")",
            parts[0], parts[1], parts[1], parts[0]
        )
    } else {
        format!("AUTH:\"{clean_name}\"")
    };

    let mut clauses = vec![auth_clause];
    if let Some(inst) = plan
        .institution_en_variants
        .first()
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            (!plan.openalex_institution.trim().is_empty())
                .then_some(plan.openalex_institution.as_str())
        })
    {
        let clean_inst = inst.replace('"', "").trim().to_string();
        clauses.push(format!("AFF:\"{clean_inst}\""));
    }
    clauses.join(" AND ")
}

pub fn rank_and_annotate_candidates(
    mut candidates: Vec<ScholarSearchCandidate>,
    plan: &ScholarAiQueryPlan,
    limit: usize,
) -> Vec<ScholarSearchCandidate> {
    let inst_needles: Vec<String> = plan
        .institution_en_variants
        .iter()
        .chain(std::iter::once(&plan.openalex_institution))
        .filter_map(|s| {
            let clean = s.trim().to_ascii_lowercase();
            (!clean.is_empty()).then_some(clean)
        })
        .collect();

    let field_needles: Vec<String> = plan
        .department_or_field_en
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s.len() >= 3)
        .collect();

    let name_needles: Vec<String> = plan
        .person_name_en_variants
        .iter()
        .chain(std::iter::once(&plan.openalex_name))
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    let mut scored: Vec<(i64, ScholarSearchCandidate)> = Vec::with_capacity(candidates.len());

    for mut c in candidates.drain(..) {
        let aff_lc = c.affiliation.to_ascii_lowercase();
        let body_lc = format!(
            "{} {} {} {}",
            aff_lc,
            c.topics.join(" ").to_ascii_lowercase(),
            c.recent_journals.join(" ").to_ascii_lowercase(),
            c.sample_papers.join(" ").to_ascii_lowercase(),
        );

        // Strict person name matching (rejects prefix/substring collisions such as "Xinyi Chen" / "Shuchang Chen" for "Xin Chen")
        let mut best_name_tier = openalex::AuthorNameMatch::None;
        for nv in &name_needles {
            let m = openalex::match_author_names(nv, &c.display_name);
            if m > best_name_tier {
                best_name_tier = m;
            }
        }
        let zh_name_hit = !plan.person_name_zh.trim().is_empty()
            && openalex::match_author_names(plan.person_name_zh.trim(), &c.display_name)
                >= openalex::AuthorNameMatch::Exact;
        let name_hit =
            best_name_tier >= openalex::AuthorNameMatch::MiddleNameExpanded || zh_name_hit;

        if plan.intent == "specific_person" && !name_needles.is_empty() && !name_hit {
            continue;
        }

        let mut score: i64 = match c.source.as_str() {
            "merged" => 350,
            "pubmed" | "europepmc" => 250,
            _ => 150,
        };
        let mut reasons: Vec<String> = Vec::new();

        let mut inst_hit = false;
        for needle in &inst_needles {
            if aff_lc.contains(needle)
                || openalex::affiliation_overlap_score(&c.affiliation, needle) >= 0.5
            {
                inst_hit = true;
                break;
            }
            let toks: Vec<&str> = needle
                .split_whitespace()
                .filter(|w| {
                    w.len() >= 4
                        && !matches!(
                            *w,
                            "university" | "hospital" | "school" | "first" | "affiliated" | "medical"
                        )
                })
                .collect();
            if !toks.is_empty() && toks.iter().all(|w| aff_lc.contains(w)) {
                inst_hit = true;
                break;
            }
        }
        if inst_hit {
            score += 450;
            let inst_label = if !plan.institution_zh.trim().is_empty() {
                plan.institution_zh.trim().to_string()
            } else {
                plan.openalex_institution.trim().to_string()
            };
            if !inst_label.is_empty() {
                reasons.push(format!("机构命中 {inst_label}"));
            }
        }

        let mut matched_fields: Vec<&str> = Vec::new();
        for f in &field_needles {
            if body_lc.contains(f.as_str()) {
                matched_fields.push(f.as_str());
            }
        }
        if !matched_fields.is_empty() {
            score += 500 + ((matched_fields.len().min(3) as i64) * 80);
            let field_label = if !plan.department_or_field_zh.trim().is_empty() {
                plan.department_or_field_zh.trim().to_string()
            } else {
                matched_fields[0].to_string()
            };
            reasons.push(format!("方向命中 {field_label}"));
        }

        if name_hit {
            score += match best_name_tier {
                openalex::AuthorNameMatch::Exact => 260,
                openalex::AuthorNameMatch::Strong => 230,
                _ => 200,
            };
        }

        if !c.orcid.is_empty() {
            score += 120;
        }
        score += (c.works_count.min(1_000) / 2) + (c.citations_count.min(100_000) / 200);
        if c.works_count > 0 {
            reasons.push(format!("收录 {} 篇", c.works_count));
        }

        if plan.intent == "specific_person" && !plan.person_name_zh.trim().is_empty() && name_hit {
            c.chinese_name = plan.person_name_zh.trim().to_string();
        }
        c.match_reason = reasons.join(" · ");

        scored.push((score, c));
    }

    scored.sort_by(|a, b| b.0.cmp(&a.0));
    scored
        .into_iter()
        .take(limit.clamp(1, 20))
        .map(|(_, c)| c)
        .collect()
}

fn dedupe_search_candidates(items: Vec<ScholarSearchCandidate>) -> Vec<ScholarSearchCandidate> {
    let mut out: Vec<ScholarSearchCandidate> = Vec::new();
    let mut seen_orcid: HashMap<String, usize> = HashMap::new();
    let mut seen_oa: HashMap<String, usize> = HashMap::new();
    let mut seen_name_aff: HashSet<String> = HashSet::new();

    for c in items {
        let orcid_key = c.orcid.trim().to_ascii_uppercase();
        let oa_key = c.openalex_id.trim().to_ascii_uppercase();
        let na_key = format!(
            "{}|{}",
            c.display_name.trim().to_ascii_lowercase(),
            c.affiliation
                .trim()
                .to_ascii_lowercase()
                .chars()
                .take(36)
                .collect::<String>()
        );

        let existing_idx = (!orcid_key.is_empty())
            .then(|| seen_orcid.get(&orcid_key).copied())
            .flatten()
            .or_else(|| {
                (!oa_key.is_empty())
                    .then(|| seen_oa.get(&oa_key).copied())
                    .flatten()
                    .filter(|&idx| {
                        let existing_orcid = out[idx].orcid.trim();
                        orcid_key.is_empty()
                            || existing_orcid.is_empty()
                            || existing_orcid.eq_ignore_ascii_case(&orcid_key)
                    })
            });

        if let Some(idx) = existing_idx {
            let cur = &mut out[idx];
            if cur.openalex_id.is_empty() && !c.openalex_id.is_empty() {
                cur.openalex_id = c.openalex_id;
            }
            if cur.pubmed_query.is_empty() && !c.pubmed_query.is_empty() {
                cur.pubmed_query = c.pubmed_query;
            }
            if cur.orcid.is_empty() && !c.orcid.is_empty() {
                cur.orcid = c.orcid;
            }
            if c.citations_count > cur.citations_count {
                cur.citations_count = c.citations_count;
            }
            if c.works_count > cur.works_count {
                cur.works_count = c.works_count;
            }
            if c.h_index > cur.h_index {
                cur.h_index = c.h_index;
            }
            if cur.sample_papers.is_empty() && !c.sample_papers.is_empty() {
                cur.sample_papers = c.sample_papers;
            }
            if cur.recent_journals.is_empty() && !c.recent_journals.is_empty() {
                cur.recent_journals = c.recent_journals;
            }
            if cur.source != c.source {
                cur.source = "merged".to_string();
            }
        } else if seen_name_aff.insert(na_key) {
            let idx = out.len();
            if !orcid_key.is_empty() {
                seen_orcid.insert(orcid_key, idx);
            }
            if !oa_key.is_empty() {
                seen_oa.insert(oa_key, idx);
            }
            out.push(c);
        }
    }
    out
}

#[tauri::command]
pub async fn scholar_ai_search(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: ScholarAiSearchInput,
) -> Result<ScholarAiSearchResponse, String> {
    let started = Instant::now();
    let original_query = payload.query.trim().to_string();
    if original_query.is_empty() {
        return Err("请输入要检索的学者描述或关键词".to_string());
    }

    let (settings, email, ncbi_key) = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        let st = db::load_app_settings(&conn).map_err(|e| e.to_string())?;
        let mail = db::get_setting(&conn, "openalex_email")
            .ok()
            .flatten()
            .filter(|s| !s.trim().is_empty());
        let ncbi = db::get_secret_setting(&conn, "ncbi_api_key").ok().flatten();
        (st, mail, ncbi)
    };

    let effective_provider =
        ai_provider::resolve_effective_provider(&settings, payload.provider.as_deref());
    let effective_model = ai_provider::resolve_effective_model_for_provider(
        &settings,
        &effective_provider,
        payload.model.as_deref(),
    );

    let run_id = Uuid::new_v4().to_string();
    let session_key = format!("scholar_ai:{run_id}");
    let prompt = build_scholar_ai_plan_prompt(&original_query);

    struct TempSchemaGuard(PathBuf);
    impl Drop for TempSchemaGuard {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }

    let schema_path = state.cache_dir.join(format!("scholar_ai_schema_{run_id}.json"));
    fs::write(&schema_path, SCHOLAR_AI_PLAN_SCHEMA_JSON).map_err(|e| e.to_string())?;
    let _schema_guard = TempSchemaGuard(schema_path.clone());

    let req = CodexExecRequest {
        run_id: run_id.clone(),
        session_key: session_key.clone(),
        prompt,
        binary_path: settings.codex_path.clone(),
        work_dir: resolve_work_dir(&state),
        model: effective_model.clone(),
        reasoning_effort: "low".to_string(),
        use_mcp: false,
        enable_search: false,
        ephemeral: true,
        resume_thread_id: None,
        output_schema_path: Some(schema_path),
        timeout_secs: 60,
    };

    let outcome = ai_provider::execute_ai_once(
        &app,
        state.active_codex_runs.clone(),
        &settings,
        Some(&effective_provider),
        req,
    )
    .await
    .map_err(|err| err.to_error_payload(&run_id, &session_key).message)?;

    let plan = parse_ai_query_plan_json(&outcome.final_text).map_err(|e| e.to_string())?;
    let pm_opts = PubMedOptions::new(ncbi_key, email.clone());

    let mut sources_queried: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut raw_candidates: Vec<ScholarSearchCandidate> = Vec::new();

    if plan.intent == "topic_experts" && plan.person_name_en_variants.len() > 1 {
        sources_queried.push("pubmed".to_string());
        sources_queried.push("europepmc".to_string());
        sources_queried.push("openalex".to_string());

        let mut join_set = JoinSet::new();
        for name_var in plan.person_name_en_variants.iter().take(5).cloned() {
            let opts = pm_opts.clone();
            let mail = email.clone();
            let topic_hint = plan.department_or_field_en.first().cloned();
            join_set.spawn(async move {
                let query_str = match topic_hint {
                    Some(ref t) if !t.trim().is_empty() => format!("{name_var}, {t}"),
                    _ => name_var.clone(),
                };
                pubmed::search_unified_scholars(
                    &query_str,
                    None,
                    None,
                    mail.as_deref(),
                    &opts,
                )
                .await
                .unwrap_or_default()
            });
        }

        while let Some(res) = join_set.join_next().await {
            if let Ok(mut list) = res {
                if let Some(best) = list.drain(..).next() {
                    raw_candidates.push(best);
                }
            }
        }
    } else {
        let primary_name = plan
            .person_name_en_variants
            .first()
            .cloned()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| plan.openalex_name.clone());
        let primary_inst = plan
            .institution_en_variants
            .first()
            .cloned()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                (!plan.openalex_institution.trim().is_empty())
                    .then(|| plan.openalex_institution.clone())
            });

        let first_pm_query = plan.pubmed_queries.first().cloned().unwrap_or_default();
        let fallback_pm_query = plan.pubmed_queries.get(1).cloned().unwrap_or_default();
        let epmc_q = build_epmc_query_from_plan(&plan, &primary_name);

        let oa_name = if !plan.openalex_name.trim().is_empty() {
            plan.openalex_name.clone()
        } else {
            primary_name.clone()
        };
        let oa_inst = (!plan.openalex_institution.trim().is_empty())
            .then(|| plan.openalex_institution.clone())
            .or_else(|| primary_inst.clone());

        sources_queried.push("pubmed".to_string());
        sources_queried.push("europepmc".to_string());
        sources_queried.push("openalex".to_string());

        let (pm_primary_res, oa_res) = tokio::join!(
            async {
                if !first_pm_query.trim().is_empty() {
                    pubmed::search_scholars_by_raw_query(
                        &first_pm_query,
                        (!epmc_q.is_empty()).then_some(epmc_q.as_str()),
                        &primary_name,
                        primary_inst.as_deref(),
                        &pm_opts,
                    )
                    .await
                } else if !primary_name.trim().is_empty() {
                    pubmed::search_scholars(&primary_name, primary_inst.as_deref(), &pm_opts).await
                } else {
                    Ok(Vec::new())
                }
            },
            async {
                if !oa_name.trim().is_empty() {
                    openalex::search_authors_enhanced(&oa_name, oa_inst.as_deref(), email.as_deref())
                        .await
                } else {
                    Ok(Vec::new())
                }
            }
        );

        let mut pm_cands = match pm_primary_res {
            Ok(list) => list,
            Err(e) => {
                warnings.push(format!("PubMed: {e}"));
                Vec::new()
            }
        };

        if pm_cands.is_empty() {
            if !fallback_pm_query.trim().is_empty() {
                if let Ok(list) = pubmed::search_scholars_by_raw_query(
                    &fallback_pm_query,
                    (!epmc_q.is_empty()).then_some(epmc_q.as_str()),
                    &primary_name,
                    primary_inst.as_deref(),
                    &pm_opts,
                )
                .await
                {
                    pm_cands = list;
                }
            }
            if pm_cands.is_empty() && !primary_name.trim().is_empty() {
                if let Ok(list) =
                    pubmed::search_scholars(&primary_name, primary_inst.as_deref(), &pm_opts).await
                {
                    pm_cands = list;
                }
            }
        }

        let mut oa_cands = match oa_res {
            Ok(list) => list,
            Err(e) => {
                warnings.push(format!("OpenAlex: {e}"));
                Vec::new()
            }
        };

        // Enrich up to 2 ORCID-bearing PubMed candidates with their exact OpenAlex profile
        // so verified scholars link accurately while PubMed-only scholars remain untouched.
        if !pm_cands.is_empty() {
            let mut seen_oa_orcids: std::collections::HashSet<String> = oa_cands
                .iter()
                .filter(|e| !e.candidate.orcid.is_empty())
                .map(|e| e.candidate.orcid.to_ascii_uppercase())
                .collect();
            let mut seen_oa_ids: std::collections::HashSet<String> = oa_cands
                .iter()
                .map(|e| e.candidate.openalex_id.clone())
                .collect();
            let missing_orcids: Vec<(String, Option<String>)> = pm_cands
                .iter()
                .filter(|pm| !pm.orcid.is_empty())
                .filter(|pm| seen_oa_orcids.insert(pm.orcid.to_ascii_uppercase()))
                .take(2)
                .map(|pm| {
                    let aff = (!pm.affiliation.is_empty())
                        .then(|| pm.affiliation.clone())
                        .or_else(|| primary_inst.clone());
                    (pm.orcid.clone(), aff)
                })
                .collect();
            for (orcid, aff_hint) in missing_orcids {
                if let Ok(found) =
                    openalex::fetch_authors_by_orcid(&orcid, aff_hint.as_deref(), email.as_deref())
                        .await
                {
                    if let Some(primary) = found.into_iter().next() {
                        if seen_oa_ids.insert(primary.candidate.openalex_id.clone()) {
                            oa_cands.push(primary);
                        }
                    }
                }
            }
        }

        raw_candidates = pubmed::merge_pubmed_and_openalex(pm_cands, oa_cands);
    }

    let limit = payload.limit.unwrap_or(10).clamp(1, 20) as usize;
    let deduped = dedupe_search_candidates(raw_candidates);
    let mut ranked = rank_and_annotate_candidates(deduped, &plan, limit);

    let portrait_count = ranked.len().min(4);
    let mut avatar_tasks: Vec<ScholarAvatarResolveInput> = Vec::with_capacity(portrait_count);
    for c in ranked.iter().take(portrait_count) {
        let aff_for_avatar = if !plan.institution_zh.trim().is_empty() && !c.chinese_name.is_empty() {
            Some(plan.institution_zh.clone())
        } else if !c.affiliation.is_empty() {
            Some(c.affiliation.clone())
        } else {
            None
        };
        let focus_for_avatar = if !plan.department_or_field_zh.trim().is_empty()
            && !c.chinese_name.is_empty()
        {
            Some(plan.department_or_field_zh.clone())
        } else if !c.topics.is_empty() {
            Some(c.topics.iter().take(2).cloned().collect::<Vec<_>>().join(" "))
        } else {
            None
        };
        avatar_tasks.push(ScholarAvatarResolveInput {
            scholar_id: None,
            name: c.display_name.clone(),
            chinese_name: (!c.chinese_name.is_empty()).then(|| c.chinese_name.clone()),
            affiliation: aff_for_avatar,
            research_focus: focus_for_avatar,
            orcid: (!c.orcid.is_empty()).then(|| c.orcid.clone()),
            openalex_id: (!c.openalex_id.is_empty()).then(|| c.openalex_id.clone()),
            homepage_url: None,
            use_ai_verify: Some(false),
            force_refresh: Some(false),
        });
    }

    let (r0, r1, r2, r3) = tokio::join!(
        async {
            if let Some(inp) = avatar_tasks.first() {
                scholar_avatar::resolve_avatar_internal(None, &state, inp).await.ok()
            } else {
                None
            }
        },
        async {
            if let Some(inp) = avatar_tasks.get(1) {
                scholar_avatar::resolve_avatar_internal(None, &state, inp).await.ok()
            } else {
                None
            }
        },
        async {
            if let Some(inp) = avatar_tasks.get(2) {
                scholar_avatar::resolve_avatar_internal(None, &state, inp).await.ok()
            } else {
                None
            }
        },
        async {
            if let Some(inp) = avatar_tasks.get(3) {
                scholar_avatar::resolve_avatar_internal(None, &state, inp).await.ok()
            } else {
                None
            }
        },
    );

    for (idx, maybe_res) in [r0, r1, r2, r3].into_iter().enumerate() {
        if let (Some(cand), Some(res)) = (ranked.get_mut(idx), maybe_res) {
            if let Some(path) = res.avatar_path {
                cand.avatar_url = path;
            }
        }
    }

    Ok(ScholarAiSearchResponse {
        original_query,
        plan,
        candidates: ranked,
        sources_queried,
        warnings,
        model: effective_model,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_ai_query_plan_strips_fences_and_ranks_specialty_homonym() {
        let raw = r#"```json
        {
          "intent": "specific_person",
          "personNameZh": "朱军",
          "personNameEnVariants": ["Jun Zhu", "Zhu Jun"],
          "institutionZh": "清华大学",
          "institutionEnVariants": ["Tsinghua University"],
          "departmentOrFieldZh": "人工智能",
          "departmentOrFieldEn": ["Machine Learning", "Diffusion Models", "Bayesian"],
          "pubmedQueries": ["(Zhu Jun[Author] OR Jun Zhu[Author]) AND \"Tsinghua University\"[Affiliation]"],
          "openalexName": "Jun Zhu",
          "openalexInstitution": "Tsinghua University",
          "portraitQueries": ["朱军 清华大学 计算机"],
          "explanation": "解析为清华大学人工智能学者朱军（Jun Zhu）。"
        }
        ```"#;

        let plan = parse_ai_query_plan_json(raw).unwrap();
        assert_eq!(plan.person_name_zh, "朱军");

        let unrelated = ScholarSearchCandidate {
            source: "openalex".into(),
            openalex_id: "A1".into(),
            pubmed_query: String::new(),
            display_name: "Jun Zhu".into(),
            affiliation: "Tsinghua University, Civil Engineering".into(),
            orcid: String::new(),
            h_index: 20,
            works_count: 100,
            citations_count: 2000,
            topics: vec!["Concrete Structures".into()],
            recent_journals: vec![],
            sample_papers: vec![],
            avatar_url: String::new(),
            match_reason: String::new(),
            chinese_name: String::new(),
        };
        let ml = ScholarSearchCandidate {
            source: "openalex".into(),
            openalex_id: "A2".into(),
            pubmed_query: String::new(),
            display_name: "Jun Zhu".into(),
            affiliation: "Department of Computer Science, Tsinghua University".into(),
            orcid: String::new(),
            h_index: 65,
            works_count: 300,
            citations_count: 35000,
            topics: vec!["Machine Learning".into(), "Diffusion Models".into()],
            recent_journals: vec!["NeurIPS".into()],
            sample_papers: vec!["Fast sampling for diffusion models".into()],
            avatar_url: String::new(),
            match_reason: String::new(),
            chinese_name: String::new(),
        };

        let ranked = rank_and_annotate_candidates(vec![unrelated, ml], &plan, 5);
        assert_eq!(ranked[0].openalex_id, "A2");
        assert_eq!(ranked[0].chinese_name, "朱军");
        assert!(ranked[0].match_reason.contains("清华大学"));
    }

    #[test]
    fn test_rank_and_annotate_drops_wrong_authors_and_keeps_pubmed_only() {
        let plan = ScholarAiQueryPlan {
            intent: "specific_person".into(),
            person_name_zh: "陈新".into(),
            person_name_en_variants: vec!["Xin Chen".into(), "Chen Xin".into()],
            institution_zh: "太平洋综合医院".into(),
            institution_en_variants: vec!["Pacific General Hospital".into(), "Stanford University".into()],
            department_or_field_zh: "肿瘤免疫".into(),
            department_or_field_en: vec!["Oncology".into(), "Immunotherapy".into()],
            pubmed_queries: vec!["\"Xin Chen\"[Author] AND \"Pacific General Hospital\"[Affiliation]".into()],
            openalex_name: "Xin Chen".into(),
            openalex_institution: "Pacific General Hospital".into(),
            portrait_queries: vec!["陈新 肿瘤免疫".into()],
            explanation: "解析为太平洋综合医院肿瘤免疫学者陈新（Xin Chen）。".into(),
        };

        let wrong_xinyi = ScholarSearchCandidate {
            source: "openalex".into(),
            openalex_id: "A5060000001".into(),
            pubmed_query: String::new(),
            display_name: "Xinyi Chen".into(),
            affiliation: "Mayo Clinic".into(),
            orcid: "0000-0002-1800-4562".into(),
            h_index: 34,
            works_count: 175,
            citations_count: 3457,
            topics: vec!["Lymphoma".into()],
            recent_journals: vec![],
            sample_papers: vec![],
            avatar_url: String::new(),
            match_reason: String::new(),
            chinese_name: String::new(),
        };
        let wrong_shuchang = ScholarSearchCandidate {
            source: "openalex".into(),
            openalex_id: "A5000000002".into(),
            pubmed_query: String::new(),
            display_name: "Shuchang Chen".into(),
            affiliation: "Pacific General Hospital".into(),
            orcid: String::new(),
            h_index: 15,
            works_count: 50,
            citations_count: 900,
            topics: vec!["Oncology".into()],
            recent_journals: vec![],
            sample_papers: vec![],
            avatar_url: String::new(),
            match_reason: String::new(),
            chinese_name: String::new(),
        };
        let pubmed_only_xin = ScholarSearchCandidate {
            source: "pubmed".into(),
            openalex_id: String::new(),
            pubmed_query: "\"Xin Chen\"[Author] AND \"Pacific General Hospital\"[Affiliation]".into(),
            display_name: "Xin Chen".into(),
            affiliation: "Department of Oncology, Pacific General Hospital, Stanford University".into(),
            orcid: "0000-0002-5000-1189".into(),
            h_index: 12,
            works_count: 45,
            citations_count: 800,
            topics: vec!["Immunotherapy".into()],
            recent_journals: vec!["Nature Medicine".into()],
            sample_papers: vec!["Checkpoint blockade remodeling in solid tumors".into()],
            avatar_url: String::new(),
            match_reason: String::new(),
            chinese_name: String::new(),
        };

        let ranked = rank_and_annotate_candidates(
            vec![wrong_xinyi, wrong_shuchang, pubmed_only_xin],
            &plan,
            10,
        );
        assert_eq!(ranked.len(), 1, "mismatched authors must be dropped for specific_person");
        assert_eq!(ranked[0].display_name, "Xin Chen");
        assert_eq!(ranked[0].source, "pubmed");
        assert_eq!(ranked[0].openalex_id, "");
        assert_eq!(ranked[0].chinese_name, "陈新");
        assert!(ranked[0].match_reason.contains("太平洋综合医院"));
    }
}
