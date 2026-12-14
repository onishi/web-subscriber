// 自動修復：抽出エラーで作られた修正案（draft）を検証結果で比べ、安全と判断できるものだけ自動で有効化し、
// 適用後のクロールで復旧を確認する（失敗したら元の設定に戻す）。同じ原因での AI 修正の繰り返しは回数・間隔を絞る。
import { schemeHash, identityScheme, type SubscriptionConfig } from "@ws/shared";
import { type Env, newId, nowIso, json } from "./env.js";
import { activateConfig, type SubRow } from "./jobs.js";
import { buildChecks, type Check, type DetailValidation, type ValResult, type ValidationSummary } from "./ai/validation.js";

export const AUTOFIX = {
  /** 1回の障害（最後の成功以降）で AI に修正案を作らせる回数の上限 */
  maxAiRepairs: 3,
  /** 1回の障害で自動修復を試みる回数の上限（AI ＋ 既存の修正案の再利用） */
  maxAttempts: 5,
  /** AI 修正の間隔（同じ原因なら回ごとに倍にする） */
  backoffHours: 20,
  /** 1回の試行で再検証する修正案の数 */
  maxCandidates: 3,
};

/** 原因の識別：数字・空白の違いを無視したエラー内容 */
export function errorSignature(detail: string | null | undefined): string {
  return (detail ?? "").replace(/\d+/g, "N").replace(/\s+/g, " ").trim().slice(0, 200);
}

// ---------------------------------------------------------------- 判定

export interface Candidate {
  id: string;
  version: number;
  origin: string;
  config: SubscriptionConfig;
  config_hash: string;
  identity_scheme_hash: string;
  summary: ValidationSummary | null;
}

export interface Baseline {
  /** 稼働中（壊れている）設定 */
  config: SubscriptionConfig | null;
  identity_scheme_hash: string | null;
  summary: ValidationSummary | null;
  /** 稼働中の設定で最後に成功した実行の item 数 */
  lastGoodItemCount: number | null;
  /** 稼働中の識別方式で保存済みの item 数 */
  existingItems: number;
  /** 自動適用して失敗した設定（ロールバック済み） */
  excludedHashes: string[];
}

export interface Assessment {
  id: string;
  version: number;
  eligible: boolean;
  /** 自動適用しない理由（eligible なら空） */
  reasons: string[];
  ok_checks: number;
  total_checks: number;
  /** 比較用：[適用可, 検証OK率, 詳細フィールド充足の合計, 一覧フィールド充足の合計, 版] */
  score: number[];
  revalidated?: boolean;
}

const REQUIRED_CHECKS = ["取得・抽出", "item件数", "識別キー", "再実行での安定性", "タイトル"];

/** フィールドの充足率。metrics が無い古い検証結果は「詳細ページのフィールド」の表示（summary 100% / image 50%）から読む */
export function fillOf(s: ValidationSummary | null, kind: "list" | "detail"): Record<string, number> | null {
  if (!s) return null;
  if (s.metrics) return kind === "list" ? (s.metrics.list_fill ?? null) : (s.metrics.detail?.field_fill ?? null);
  if (kind === "list") return null;
  const c = s.checks.find((x) => x.name === "詳細ページのフィールド");
  if (!c) return null;
  const out: Record<string, number> = {};
  for (const m of c.detail.matchAll(/([A-Za-z_]\w*) (\d+)%/g)) out[m[1]] = Number(m[2]) / 100;
  return out;
}

function validItemsOf(s: ValidationSummary): number {
  if (s.metrics) return s.metrics.valid_items;
  const m = s.checks.find((x) => x.name === "item件数")?.detail.match(/有効 (\d+)/);
  return m ? Number(m[1]) : s.item_count;
}

const listFieldKeys = (c: SubscriptionConfig | null) => (c?.source.kind === "feed" ? [] : Object.keys(c?.extract?.items.fields ?? {}));
const detailFieldKeys = (c: SubscriptionConfig | null) => Object.keys(c?.detail?.fields ?? {});
const sum = (r: Record<string, number> | null) => Object.values(r ?? {}).reduce((a, b) => a + b, 0);
const pct = (v: number) => `${Math.round(v * 100)}%`;

/** 修正案を自動適用してよいか。理由を全部挙げる（どれか1つでもあれば人の確認に回す） */
export function assessCandidate(c: Candidate, base: Baseline): Assessment {
  const reasons: string[] = [];
  const s = c.summary;
  const checks: Check[] = s?.checks ?? [];
  const ok = checks.filter((x) => x.ok).length;
  if (c.origin !== "ai_repair") reasons.push(c.origin === "manual" ? "手で作った設定案は自動適用しない" : `修正提案ではない設定案（${c.origin}）`);
  if (base.excludedHashes.includes(c.config_hash)) reasons.push("以前に自動適用して、適用後のクロールで失敗した設定と同じ");
  if (!s) {
    reasons.push("検証結果がない");
  } else {
    if (s.metrics?.heuristic || s.unverified.some((u) => u.includes("AI未使用"))) reasons.push("AI を使わない自動推定の設定案");
    for (const x of checks) if (!x.ok) reasons.push(`検証NG: ${x.name}（${x.detail}）`);
    const missing = REQUIRED_CHECKS.filter((n) => !checks.some((x) => x.name === n));
    if (missing.length) reasons.push(`検証項目が足りない: ${missing.join("・")}`);
    if (s.item_count <= 0 || validItemsOf(s) <= 0) reasons.push("有効な item が取れていない");
    // 既存 item との整合
    if (base.existingItems > 0) {
      const cmp = s.comparison;
      if (!cmp) reasons.push("既存 item との照合結果がない");
      else {
        if (cmp.candidate_items > 0 && cmp.matched_existing === 0) reasons.push(`既存 item と1件も一致しない（${cmp.candidate_items}件すべて新規扱い）`);
        if (cmp.would_be_new > Math.max(5, cmp.candidate_items * 0.5)) reasons.push(`新規扱いの item が多すぎる（${cmp.would_be_new}/${cmp.candidate_items}件）`);
      }
    }
    if (base.lastGoodItemCount != null && base.lastGoodItemCount >= 5 && s.item_count < base.lastGoodItemCount * 0.5)
      reasons.push(`item 数が減る（最後の成功 ${base.lastGoodItemCount}件 → ${s.item_count}件）`);
  }
  // 識別方法・取得元の種類が変わると既存 item と照合できない
  if (base.identity_scheme_hash && c.identity_scheme_hash !== base.identity_scheme_hash) reasons.push("識別方法が変わる（既存 item の引き継ぎを確認できない）");
  if (base.config && c.config.source.kind !== base.config.source.kind) reasons.push(`取得元の種類が変わる（${base.config.source.kind} → ${c.config.source.kind}）`);
  // 既存の抽出フィールドを失わない
  const candList = new Set(listFieldKeys(c.config));
  const lostList = listFieldKeys(base.config).filter((k) => !candList.has(k));
  if (lostList.length) reasons.push(`一覧のフィールドがなくなる: ${lostList.join(", ")}`);
  const baseListFill = fillOf(base.summary, "list");
  const candListFill = fillOf(s, "list");
  if (baseListFill && candListFill)
    for (const [k, v] of Object.entries(baseListFill)) if (v >= 0.5 && candList.has(k) && (candListFill[k] ?? 0) < v - 0.3) reasons.push(`一覧の ${k} の取得率が下がる（${pct(v)} → ${pct(candListFill[k] ?? 0)}）`);
  // 詳細ページの取得品質を落とさない
  const baseDetail = detailFieldKeys(base.config);
  if (baseDetail.length) {
    const candDetail = new Set(detailFieldKeys(c.config));
    const lost = baseDetail.filter((k) => !candDetail.has(k));
    if (!c.config.detail) reasons.push("詳細ページ（リンク先）からの取得がなくなる");
    else if (lost.length) reasons.push(`詳細ページのフィールドがなくなる: ${lost.join(", ")}`);
    const candFill = fillOf(s, "detail");
    const baseFill = fillOf(base.summary, "detail");
    if (c.config.detail && !candFill) reasons.push("詳細ページの取得品質を検証していない");
    else if (candFill)
      for (const k of baseDetail) {
        if (!candDetail.has(k)) continue;
        const b = baseFill?.[k];
        const v = candFill[k] ?? 0;
        if (b != null ? v < b - 0.2 : v <= 0) reasons.push(`詳細ページの ${k} の取得率が下がる（${b != null ? pct(b) : "以前は取得"} → ${pct(v)}）`);
      }
  }
  const eligible = reasons.length === 0;
  return {
    id: c.id,
    version: c.version,
    eligible,
    reasons: [...new Set(reasons)],
    ok_checks: ok,
    total_checks: checks.length,
    score: [eligible ? 1 : 0, checks.length ? ok / checks.length : 0, sum(fillOf(s, "detail")), sum(fillOf(s, "list")), c.version],
  };
}

/** 良い順に並べる（作成日時ではなく検証結果で比べ、同点なら新しい版） */
export function rankCandidates(cands: Candidate[], base: Baseline): Assessment[] {
  const cmp = (a: number[], b: number[]) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (b[i] ?? 0) - (a[i] ?? 0);
    return 0;
  };
  return cands.map((c) => assessCandidate(c, base)).sort((a, b) => cmp(a.score, b.score));
}

// ---------------------------------------------------------------- DB

interface CvRow {
  id: string;
  version: number;
  state: string;
  origin: string;
  config_json: string;
  config_hash: string;
  identity_scheme_hash: string;
  validation_summary_json: string | null;
}

const toCandidate = (r: CvRow): Candidate => ({
  id: r.id,
  version: r.version,
  origin: r.origin,
  config: JSON.parse(r.config_json) as SubscriptionConfig,
  config_hash: r.config_hash,
  identity_scheme_hash: r.identity_scheme_hash,
  summary: json<ValidationSummary | null>(r.validation_summary_json, null),
});

export async function loadBaseline(env: Env, subId: string): Promise<{ activeId: string | null; base: Baseline }> {
  const sub = await env.DB.prepare("SELECT active_config_version_id FROM subscriptions WHERE id = ?").bind(subId).first<{ active_config_version_id: string | null }>();
  const activeId = sub?.active_config_version_id ?? null;
  const cv = activeId ? await env.DB.prepare("SELECT * FROM config_versions WHERE id = ?").bind(activeId).first<CvRow>() : null;
  const last = activeId
    ? await env.DB.prepare("SELECT seen_items FROM crawl_runs WHERE subscription_id = ? AND config_version_id = ? AND run_status = 'completed' ORDER BY finished_at DESC LIMIT 1").bind(subId, activeId).first<{ seen_items: number }>()
    : null;
  const items = cv ? await env.DB.prepare("SELECT COUNT(*) AS n FROM items WHERE subscription_id = ? AND identity_scheme = ?").bind(subId, cv.identity_scheme_hash).first<{ n: number }>() : null;
  const ex = await env.DB.prepare("SELECT DISTINCT config_hash FROM autofix_attempts WHERE subscription_id = ? AND status = 'rolled_back' AND config_hash IS NOT NULL").bind(subId).all<{ config_hash: string }>();
  return {
    activeId,
    base: {
      config: cv ? (JSON.parse(cv.config_json) as SubscriptionConfig) : null,
      identity_scheme_hash: cv?.identity_scheme_hash ?? null,
      summary: json<ValidationSummary | null>(cv?.validation_summary_json, null),
      lastGoodItemCount: last?.seen_items ?? null,
      existingItems: items?.n ?? 0,
      excludedHashes: ex.results.map((r) => r.config_hash),
    },
  };
}

/** 稼働中の設定に対する修正案（draft）を検証結果で比べる */
export async function planAutofix(env: Env, subId: string): Promise<{ activeId: string | null; assessments: Assessment[] }> {
  const { activeId, base } = await loadBaseline(env, subId);
  if (!activeId) return { activeId, assessments: [] };
  const rs = await env.DB.prepare("SELECT * FROM config_versions WHERE subscription_id = ? AND state = 'draft' AND parent_version_id = ? ORDER BY version DESC LIMIT 30").bind(subId, activeId).all<CvRow>();
  return { activeId, assessments: rankCandidates(rs.results.map(toCandidate), base) };
}

/** 候補の item が既存 item と何件一致するか（修正提案の比較） */
export async function compareWithExisting(env: Env, subId: string, config: SubscriptionConfig, allKeys: string[]): Promise<{ candidate_items: number; matched_existing: number; would_be_new: number }> {
  const ids = await schemeHash(identityScheme(config));
  const keys = allKeys.slice(0, 200);
  let matched = 0;
  for (let i = 0; i < keys.length; i += 50) {
    const ch = keys.slice(i, i + 50);
    const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM items WHERE subscription_id = ? AND identity_scheme = ? AND identity_key IN (${ch.map(() => "?").join(",")})`)
      .bind(subId, ids, ...ch)
      .first<{ n: number }>();
    matched += r?.n ?? 0;
  }
  return { candidate_items: keys.length, matched_existing: matched, would_be_new: keys.length - matched };
}

/** 過去の修正案を現在のページで再検証し、検証結果を更新して判定し直す */
export async function recheckCandidate(
  env: Env,
  subId: string,
  cvId: string,
  v1: Record<string, ValResult | { error: string }>,
  v2: Record<string, ValResult | { error: string }>,
  detail: DetailValidation | null,
): Promise<Assessment> {
  const row = await env.DB.prepare("SELECT * FROM config_versions WHERE id = ?").bind(cvId).first<CvRow>();
  if (!row) throw new Error("設定案が見つかりません");
  const cand = toCandidate(row);
  const old = cand.summary;
  const { main, checks, unverified, metrics } = buildChecks(cand.config, v1, v2, detail, null);
  // 以前の検証より詳細ページの取得率が落ちていないか（サイト共通画像の判定などは再検証では省くため、その代わり）
  const prev = fillOf(old, "detail");
  if (prev && detail) {
    const drops = Object.entries(prev).filter(([k, v]) => v >= 0.5 && (detail.field_fill[k] ?? 0) < v - 0.2);
    checks.push({
      name: "詳細ページの品質（前回の検証との比較）",
      ok: drops.length === 0,
      detail: drops.length ? drops.map(([k, v]) => `${k} ${pct(v)} → ${pct(detail.field_fill[k] ?? 0)}`).join(" / ") : "前回の検証から低下なし",
    });
  }
  const summary: ValidationSummary = {
    checks,
    unverified: [...new Set([...(old?.unverified ?? []), ...unverified])],
    comparison: await compareWithExisting(env, subId, cand.config, main.all_keys ?? []),
    item_count: main.item_count,
    method: cand.config.fetch.method,
    metrics: { ...metrics, generic_og: old?.metrics?.generic_og ?? null, heuristic: !!old?.metrics?.heuristic },
    revalidated_at: nowIso(),
  };
  await env.DB.prepare("UPDATE config_versions SET validation_summary_json = ? WHERE id = ?").bind(JSON.stringify(summary), cvId).run();
  const { base } = await loadBaseline(env, subId);
  return { ...assessCandidate({ ...cand, summary }, base), revalidated: true };
}

// ---------------------------------------------------------------- 試行の記録

export interface AttemptRow {
  id: string;
  subscription_id: string;
  kind: "ai" | "reuse" | "none";
  status: "running" | "applied" | "recovered" | "rolled_back" | "not_applied" | "needs_human" | "failed";
  trigger_run_id: string | null;
  error_signature: string | null;
  error_detail: string | null;
  setup_session_id: string | null;
  config_version_id: string | null;
  config_hash: string | null;
  previous_config_version_id: string | null;
  decision_json: string | null;
  reason: string | null;
  verify_run_id: string | null;
  verify_result: string | null;
  created_at: string;
  updated_at: string;
}

export async function createAttempt(env: Env, a: { subId: string; kind: AttemptRow["kind"]; status: AttemptRow["status"]; triggerRunId?: string | null; errorDetail?: string | null; reason?: string | null }): Promise<string> {
  const id = newId();
  const now = nowIso();
  await env.DB.prepare(
    "INSERT INTO autofix_attempts (id, subscription_id, kind, status, trigger_run_id, error_signature, error_detail, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, a.subId, a.kind, a.status, a.triggerRunId ?? null, errorSignature(a.errorDetail), a.errorDetail ?? null, a.reason ?? null, now, now)
    .run();
  return id;
}

type AttemptPatch = Partial<Omit<AttemptRow, "id" | "subscription_id" | "created_at" | "updated_at">>;
export async function updateAttempt(env: Env, id: string, patch: AttemptPatch) {
  const keys = Object.keys(patch) as (keyof AttemptPatch)[];
  if (!keys.length) return;
  await env.DB.prepare(`UPDATE autofix_attempts SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`)
    .bind(...keys.map((k) => patch[k] ?? null), nowIso(), id)
    .run();
}

export async function listAttempts(env: Env, subId: string, limit = 20) {
  const rs = await env.DB.prepare("SELECT * FROM autofix_attempts WHERE subscription_id = ? ORDER BY created_at DESC, id DESC LIMIT ?").bind(subId, limit).all<AttemptRow>();
  return rs.results.map((r) => ({ ...r, decision: json<Assessment[] | null>(r.decision_json, null) }));
}

const describe = (a: Assessment) => `v${a.version}${a.revalidated ? "（再検証）" : ""}`;

/** 修正案を有効化する。確認クロールの結果は verifyAutofix で記録する */
export async function applyCandidate(env: Env, attemptId: string, subId: string, cvId: string, decision: Assessment[]): Promise<{ runId: string | null }> {
  const sub = await env.DB.prepare("SELECT active_config_version_id FROM subscriptions WHERE id = ?").bind(subId).first<{ active_config_version_id: string | null }>();
  const cv = await env.DB.prepare("SELECT config_hash FROM config_versions WHERE id = ?").bind(cvId).first<{ config_hash: string }>();
  const chosen = decision.find((d) => d.id === cvId);
  const others = decision.filter((d) => d.id !== cvId);
  const reason =
    `${chosen ? describe(chosen) : cvId} を自動で適用：検証 ${chosen?.ok_checks ?? "?"}/${chosen?.total_checks ?? "?"} 項目OK、既存 item・フィールド・詳細ページの取得品質に問題なし` +
    (others.length ? `。他の案は ${others.map((o) => `${describe(o)}${o.eligible ? "（同等以下）" : `（${o.reasons[0]}）`}`).join("、")}` : "");
  const r = await activateConfig(env, cvId);
  await updateAttempt(env, attemptId, {
    status: "applied",
    config_version_id: cvId,
    config_hash: cv?.config_hash ?? null,
    previous_config_version_id: sub?.active_config_version_id ?? null,
    decision_json: JSON.stringify(decision),
    reason,
    verify_run_id: r?.run?.runId ?? null,
    verify_result: r?.run ? "確認クロールを実行待ち" : "次回のクロールで確認",
  });
  return { runId: r?.run?.runId ?? null };
}

export async function markNotApplied(env: Env, attemptId: string, decision: Assessment[]) {
  const reason = decision.length
    ? `安全に適用できる修正案がないため、人の確認が必要：${decision.map((d) => `${describe(d)}（${d.reasons.slice(0, 2).join("／")}）`).join("、")}`
    : "修正案がないため適用しませんでした";
  await updateAttempt(env, attemptId, { status: "not_applied", decision_json: JSON.stringify(decision), reason });
}

// ---------------------------------------------------------------- 適用後の確認

export interface RunResult {
  runId: string;
  configVersionId: string;
  success: boolean;
  extractProblem: boolean;
  health: string;
  healthDetail: string | null;
  seenItems: number;
}

/** 自動適用した設定での最初の完了した実行で、復旧を確認する（失敗なら元の設定に戻す） */
export async function verifyAutofix(env: Env, subId: string, r: RunResult): Promise<AttemptRow["status"] | null> {
  const a = await env.DB.prepare("SELECT * FROM autofix_attempts WHERE subscription_id = ? AND status = 'applied' AND config_version_id = ? ORDER BY created_at DESC LIMIT 1")
    .bind(subId, r.configVersionId)
    .first<AttemptRow>();
  if (!a) return null;
  if (r.success && r.health === "ok") {
    await updateAttempt(env, a.id, { status: "recovered", verify_run_id: r.runId, verify_result: `適用後のクロールが成功（${r.seenItems}件）。復旧しました` });
    // 比べて採用しなかった修正案は片付ける（以後の判定に使わない）
    const ids = json<Assessment[]>(a.decision_json, [])
      .map((d) => d.id)
      .filter((id) => id !== r.configVersionId);
    if (ids.length)
      await env.DB.prepare(`UPDATE config_versions SET state = 'rejected' WHERE state = 'draft' AND origin = 'ai_repair' AND id IN (${ids.map(() => "?").join(",")})`)
        .bind(...ids)
        .run();
    return "recovered";
  }
  if (r.extractProblem || r.health === "degraded") {
    await rollback(env, subId, a);
    await updateAttempt(env, a.id, {
      status: "rolled_back",
      verify_run_id: r.runId,
      verify_result: `適用後のクロールが失敗（${r.healthDetail ?? r.health}）。元の設定に戻しました`,
    });
    return "rolled_back";
  }
  // 取得エラーなど設定と関係のない失敗：判断を保留して次の実行で確かめる
  await updateAttempt(env, a.id, { verify_run_id: r.runId, verify_result: `適用後のクロールで確認できず（${r.healthDetail ?? r.health}）。次回のクロールで確認` });
  return "applied";
}

/** 自動適用した設定を取り下げ、適用前の設定に戻す（クロールは投入しない。次回の定期実行で使う） */
async function rollback(env: Env, subId: string, a: AttemptRow) {
  const sub = await env.DB.prepare("SELECT active_config_version_id FROM subscriptions WHERE id = ?").bind(subId).first<{ active_config_version_id: string | null }>();
  if (!a.previous_config_version_id || sub?.active_config_version_id !== a.config_version_id) {
    // 人が別の設定に切り替えた後なら、取り下げだけする
    await env.DB.prepare("UPDATE config_versions SET state = 'rejected' WHERE id = ? AND state != 'active'").bind(a.config_version_id).run();
    return;
  }
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("UPDATE config_versions SET state = 'rejected' WHERE id = ?").bind(a.config_version_id),
    env.DB.prepare("UPDATE config_versions SET state = 'active' WHERE id = ?").bind(a.previous_config_version_id),
    env.DB.prepare("UPDATE subscriptions SET active_config_version_id = ?, updated_at = ? WHERE id = ?").bind(a.previous_config_version_id, now, subId),
    env.DB.prepare("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE subscription_id = ? AND kind = 'crawl' AND status = 'queued'").bind(now, subId),
  ]);
}

// ---------------------------------------------------------------- 起動の判断（無限ループ防止）

export type RepairDecision = { action: "ai" | "reuse"; reason: string } | { action: "skip"; reason: string } | { action: "needs_human"; reason: string };

/** 抽出の連続失敗で、何をするか：検証済みの修正案の再利用 > AI の修正（回数・間隔の上限つき） > 人の確認 */
export async function decideRepair(env: Env, sub: SubRow, errorDetail: string | null, now = Date.now()): Promise<RepairDecision> {
  const running = await env.DB.prepare("SELECT id FROM setup_sessions WHERE subscription_id = ? AND status = 'running'").bind(sub.id).first();
  if (running) return { action: "skip", reason: "AI セッションが実行中" };
  // 今回の障害（最後の成功以降）の試行
  const since = sub.last_success_at ?? "";
  const rs = await env.DB.prepare("SELECT * FROM autofix_attempts WHERE subscription_id = ? AND created_at > ? ORDER BY created_at, id").bind(sub.id, since).all<AttemptRow>();
  const attempts = rs.results;
  const pending = attempts.find((a) => a.status === "applied" && a.config_version_id === sub.active_config_version_id);
  if (pending) return { action: "skip", reason: "自動適用した設定の確認待ち" };
  if (attempts.at(-1)?.status === "needs_human") return { action: "skip", reason: "人の確認待ち" };

  const tries = attempts.filter((a) => a.kind !== "none");
  const ai = tries.filter((a) => a.kind === "ai");
  if (tries.length >= AUTOFIX.maxAttempts || ai.length >= AUTOFIX.maxAiRepairs) {
    // 再利用できる修正案が残っていても、上限に達したら止める
    return { action: "needs_human", reason: `自動修復を ${tries.length} 回（AI ${ai.length} 回）試みましたが復旧しませんでした。設定の確認が必要です` };
  }
  // 検証済みで、まだ試していない修正案があれば AI を使わずに再検証して使う
  const { assessments } = await planAutofix(env, sub.id);
  const triedIds = new Set(tries.flatMap((a) => (a.kind === "reuse" ? json<Assessment[]>(a.decision_json, []).filter((d) => d.eligible).map((d) => d.id) : [])));
  const reusable = assessments.filter((a) => a.eligible && !triedIds.has(a.id));
  if (reusable.length) return { action: "reuse", reason: `検証済みの修正案 ${reusable.map((a) => `v${a.version}`).join(", ")} を再検証して使う` };

  // AI の修正：同じ原因なら回ごとに間隔を倍にする
  const lastAi = ai.at(-1);
  const legacy = await env.DB.prepare("SELECT created_at FROM setup_sessions WHERE subscription_id = ? AND kind = 'repair' ORDER BY created_at DESC LIMIT 1").bind(sub.id).first<{ created_at: string }>();
  const sig = errorSignature(errorDetail);
  const sameCause = !!lastAi && lastAi.error_signature === sig;
  const waitH = AUTOFIX.backoffHours * (sameCause ? 2 ** (ai.length - 1) : 1);
  const lastAt = Math.max(lastAi ? Date.parse(lastAi.created_at) : 0, legacy ? Date.parse(legacy.created_at) : 0);
  if (lastAt && now - lastAt < waitH * 3600_000) {
    return { action: "skip", reason: `前回の修正から ${waitH} 時間は待つ（${sameCause ? "同じ原因で繰り返し" : "間隔"}）` };
  }
  return { action: "ai", reason: ai.length ? `AI で修正案を作り直す（${ai.length + 1} 回目）` : "AI で修正案を作る" };
}

/** 抽出の連続失敗で自動修復を始める。start は AI セッション（Workflow）を起動する */
export async function triggerAutofix(
  env: Env,
  sub: SubRow,
  runId: string,
  errorDetail: string | null,
  start: (kind: "repair" | "autofix", url: string, attemptId: string, note: string) => Promise<string>,
): Promise<RepairDecision & { attemptId?: string }> {
  const d = await decideRepair(env, sub, errorDetail);
  if (d.action === "skip") {
    console.log("autofix skip", sub.id, d.reason);
    return d;
  }
  if (d.action === "needs_human") {
    const attemptId = await createAttempt(env, { subId: sub.id, kind: "none", status: "needs_human", triggerRunId: runId, errorDetail, reason: d.reason });
    return { ...d, attemptId };
  }
  const attemptId = await createAttempt(env, { subId: sub.id, kind: d.action, status: "running", triggerRunId: runId, errorDetail, reason: d.reason });
  const cv = await env.DB.prepare("SELECT json_extract(config_json, '$.source.url') AS url FROM config_versions WHERE id = ?").bind(sub.active_config_version_id).first<{ url: string }>();
  const sid = await start(d.action === "reuse" ? "autofix" : "repair", cv?.url ?? sub.input_url, attemptId, `抽出が ${sub.consecutive_extract_failures} 回連続で失敗したため自動修復します：${d.reason}`);
  await updateAttempt(env, attemptId, { setup_session_id: sid });
  return { ...d, attemptId };
}
