// 自動修復の回帰テスト。細見美術館（2026-11-30〜）のケース：
// 抽出エラー（invalid_items_over_threshold:1/1）で修正案が毎日作られ検証も通っていたのに、draft のまま適用されず、
// 古い設定でクロールし続けて同じエラーを13回繰り返した。最新の v13 は詳細ページの概要が取れず、v11 が全項目合格だった。
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig, schemeHash, identityScheme, hashScheme, type SubscriptionConfig, type CompleteSubmission } from "@ws/shared";
import { makeD1 } from "./d1";
import {
  applyCandidate,
  assessCandidate,
  createAttempt,
  decideRepair,
  errorSignature,
  fillOf,
  planAutofix,
  rankCandidates,
  recheckCandidate,
  triggerAutofix,
  verifyAutofix,
  type Baseline,
  type Candidate,
} from "../src/autofix";
import type { ValidationSummary } from "../src/ai/validation";
import { completeRun, type CompleteHooks } from "../src/ingest";
import { enqueueCrawl, type SubRow } from "../src/jobs";

const URL = "https://www.emuseum.or.jp/exhibition/next_exhi.html";
const ITEM_KEY = "https://www.emuseum.or.jp/exhibition/next_exhi.html#next";
const ERROR = "extract_failed (seq 0): invalid_items_over_threshold:1/1";
const SUB = "SUB_EMUSEUM";

function config(titleCss: string, detailFields: string[] | null): SubscriptionConfig {
  const f = (css: string) => ({ from: { css }, cardinality: "first", take: "text", transforms: ["collapse_whitespace"] });
  const r = parseConfig({
    schema_version: 1,
    source: { url: URL, kind: "html" },
    fetch: { method: "http" },
    extract: {
      items: {
        container: { css: "#contents" },
        select: { css: ".exhibition" },
        fields: { title: { ...f(titleCss), required: true }, link: { from: { css: "a[href]" }, cardinality: "first", take: { attr: "href" }, transforms: [{ resolve_url: {} }] }, period: f(".date") },
      },
    },
    identity: { method: "link" },
    detail: detailFields ? { fields: Object.fromEntries(detailFields.map((k) => [k, k === "image" ? { from: { css: ".main img" }, cardinality: "first", take: { attr: "src" } } : f(".text")])) } : null,
  });
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}

/** 本番の validation_summary_json と同じ形（metrics の無い旧形式） */
function legacySummary(detailOk: boolean): ValidationSummary {
  return {
    checks: [
      { name: "取得・抽出", ok: true, detail: "complete / single_page" },
      { name: "item件数", ok: true, detail: "1件（有効 1）" },
      { name: "識別キー", ok: true, detail: "一意（欠落 0）" },
      { name: "再実行での安定性", ok: true, detail: "2回の実行で同じitem集合" },
      { name: "browser方式との比較", ok: true, detail: "http: 1件 / browser: 1件（success）" },
      { name: "詳細ページの取得", ok: true, detail: "1/1 ページで取得" },
      { name: "詳細ページのフィールド", ok: detailOk, detail: detailOk ? "image 100% / summary 100%" : "image 100%" },
      { name: "タイトル", ok: true, detail: "見出しらしいタイトルが取れている" },
    ],
    unverified: ["0件時の表示は未観測（empty_marker 未設定。container が残れば正常0件として扱う）", "公開日時を取得できたitemは 0%"],
    comparison: { candidate_items: 1, matched_existing: 1, would_be_new: 0 },
    item_count: 1,
    method: "http",
  };
}

const V1 = config("h2, .title", ["summary", "image"]); // 稼働中（壊れた）設定：title が複数要素にマッチ
const GOOD = (n: number) => config(`.exhibition > h2.title:nth-of-type(${n})`, ["summary", "image"]);
const BAD = (n: number) => config(`.exhibition h2:nth-child(${n})`, ["image"]); // 概要（summary）が取れない

type Env = Parameters<typeof planAutofix>[0];
let env: Env;
let db: ReturnType<typeof makeD1>;

async function insertCv(id: string, version: number, state: string, origin: string, cfg: SubscriptionConfig, summary: ValidationSummary | null, parent: string | null, createdAt: string) {
  await db
    .prepare(
      `INSERT INTO config_versions (id, subscription_id, version, state, config_json, config_hash, identity_scheme_hash, hash_scheme_hash, origin, parent_version_id, validation_summary_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, SUB, version, state, JSON.stringify(cfg), await schemeHash(cfg), await schemeHash(identityScheme(cfg)), await schemeHash(hashScheme(cfg)), origin, parent, summary ? JSON.stringify(summary) : null, createdAt)
    .run();
}

const sub = async () => (await db.prepare("SELECT * FROM subscriptions WHERE id = ?").bind(SUB).first<SubRow>())!;
const cvState = async (id: string) => (await db.prepare("SELECT state FROM config_versions WHERE id = ?").bind(id).first<{ state: string }>())!.state;
const attempts = async () => (await db.prepare("SELECT * FROM autofix_attempts WHERE subscription_id = ? ORDER BY created_at, id").bind(SUB).all<Record<string, string>>()).results;

/** VPS の抽出プローブの結果（現在のページで正しく1件取れる） */
const probeOk = () => ({
  http: {
    outcome: { traversal: "complete", end_reason: "single_page", extract_status: "success", error_detail: null },
    pages: [{}],
    item_count: 1,
    valid_items: 1,
    identity_missing: 0,
    identity_unique: true,
    field_fill: { title: 1, link: 1, period: 1, published_at: 0 },
    items: [{ title: "京都の美 細見コレクション", link: ITEM_KEY }],
    all_keys: [ITEM_KEY],
  },
});
const detailOk = () => ({ method: "http", page_count: 1, ok_pages: 1, field_fill: { summary: 1, image: 1 }, pages: [{ url: ITEM_KEY, ok: true }] });

/** クロールを1回実行して完了報告する（本番の completeRun を通す） */
async function crawl(hooks: CompleteHooks, ok: boolean) {
  const s = await sub();
  const r = (await enqueueCrawl(env, s, "scheduled")) ?? (await db.prepare("SELECT r.id AS runId, j.id AS jobId FROM crawl_runs r JOIN jobs j ON j.id = r.job_id WHERE j.status = 'queued' AND r.subscription_id = ?").bind(SUB).first<{ runId: string; jobId: string }>())!;
  await db.prepare("UPDATE jobs SET status = 'leased', lease_token = 'tok' WHERE id = ?").bind(r.jobId).run();
  if (ok) await db.prepare("UPDATE crawl_runs SET seen_items = 1 WHERE id = ?").bind(r.runId).run();
  const body: CompleteSubmission = {
    lease_token: "tok",
    submission_key: `complete-${r.runId}`,
    traversal: ok ? "complete" : "incomplete",
    end_reason: ok ? "single_page" : "extract_failed",
    extract_status: ok ? "success" : "failed",
    error_stage: ok ? null : "extract",
    error_detail: ok ? null : ERROR,
    pages_fetched: 1,
    actions_performed: 0,
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    worker_id: "w",
    crawler_version: "",
    engine_version: "",
    retryable: false,
  } as CompleteSubmission;
  await completeRun(env, r.runId, body, hooks);
  return r.runId;
}

/** 本番の completeHooks と同じ組み立て。Workflow の起動だけ記録に置き換える */
function hooksFor(started: { kind: string; attemptId: string }[]): CompleteHooks {
  return {
    async onExtractFailure(s, runId, detail) {
      await triggerAutofix(env, s, runId, detail, async (kind, _url, attemptId) => {
        started.push({ kind, attemptId });
        return `session-${started.length}`;
      });
    },
    async onRunFinalized(s, r) {
      await verifyAutofix(env, s.id, r);
    },
  };
}

beforeEach(async () => {
  db = makeD1();
  env = { DB: db, REPAIR_AFTER_FAILURES: "2" } as unknown as Env;
  const t = "2026-11-21T16:00:00.000Z";
  await db
    .prepare(
      `INSERT INTO subscriptions (id, input_url, display_title, status, active_config_version_id, schedule_minute_of_day, next_run_at, baseline_status, baseline_identity_scheme, health, last_success_at, created_at, updated_at)
       VALUES (?, ?, '細見美術館', 'active', 'CV01', 600, '2026-12-15T00:00:00.000Z', 'complete', ?, 'ok', '2026-11-29T18:56:00.000Z', ?, ?)`,
    )
    .bind(SUB, URL, await schemeHash(identityScheme(V1)), t, t)
    .run();
  await insertCv("CV01", 1, "active", "ai_setup", V1, legacySummary(true), null, t);
  await db
    .prepare(
      `INSERT INTO items (id, subscription_id, identity_scheme, identity_key, data_json, content_hash, hash_scheme, title_text, primary_link, is_baseline, first_seen_run_id, first_seen_at, last_seen_run_id, last_seen_at)
       VALUES ('IT1', ?, ?, ?, '{}', 'h', 'h', '京都の美', ?, 1, 'R0', ?, 'R0', ?)`,
    )
    .bind(SUB, await schemeHash(identityScheme(V1)), ITEM_KEY, ITEM_KEY, t, t)
    .run();
  await db
    .prepare("INSERT INTO crawl_runs (id, subscription_id, trigger, config_version_id, queued_at, finished_at, run_status, seen_items) VALUES ('R0', ?, 'scheduled', 'CV01', ?, '2026-11-29T18:56:00.000Z', 'completed', 1)")
    .bind(SUB, t)
    .run();
});

describe("修正案の比較（検証結果で選ぶ）", () => {
  const base = (): Baseline => ({ config: V1, identity_scheme_hash: "ids", summary: legacySummary(true), lastGoodItemCount: 1, existingItems: 1, excludedHashes: [] });
  const cand = (id: string, version: number, cfg: SubscriptionConfig, s: ValidationSummary | null, origin = "ai_repair"): Candidate => ({ id, version, origin, config: cfg, config_hash: id, identity_scheme_hash: "ids", summary: s });

  it("最新の v13 ではなく、全項目合格の v11 を選ぶ（詳細ページの概要が取れない案は優先しない）", () => {
    const ranked = rankCandidates([cand("v11", 11, GOOD(11), legacySummary(true)), cand("v12", 12, BAD(12), legacySummary(false)), cand("v13", 13, BAD(13), legacySummary(false))], base());
    expect(ranked[0]).toMatchObject({ id: "v11", eligible: true, reasons: [] });
    const v13 = ranked.find((a) => a.id === "v13")!;
    expect(v13.eligible).toBe(false);
    expect(v13.reasons.join("\n")).toContain("詳細ページのフィールド");
    expect(v13.reasons.join("\n")).toContain("詳細ページのフィールドがなくなる: summary");
  });

  it("旧形式の検証結果から詳細フィールドの取得率を読む", () => {
    expect(fillOf(legacySummary(true), "detail")).toEqual({ image: 1, summary: 1 });
    expect(fillOf(legacySummary(false), "detail")).toEqual({ image: 1 });
  });

  it("安全を確認できない案は適用しない", () => {
    const ok = legacySummary(true);
    const reasons = (c: Candidate, b: Partial<Baseline> = {}) => assessCandidate(c, { ...base(), ...b }).reasons.join("\n");
    expect(reasons(cand("m", 2, GOOD(1), ok, "manual"))).toContain("手で作った");
    expect(reasons(cand("x", 2, GOOD(1), null))).toContain("検証結果がない");
    expect(reasons(cand("x", 2, GOOD(1), { ...ok, unverified: ["AI未使用のため、修正は最大の繰り返し構造からの自動推定です"] }))).toContain("自動推定");
    expect(reasons({ ...cand("x", 2, GOOD(1), ok), identity_scheme_hash: "other" })).toContain("識別方法が変わる");
    expect(reasons(cand("x", 2, GOOD(1), { ...ok, comparison: { candidate_items: 40, matched_existing: 2, would_be_new: 38 } }))).toContain("新規扱いの item が多すぎる");
    expect(reasons(cand("x", 2, GOOD(1), { ...ok, comparison: { candidate_items: 1, matched_existing: 0, would_be_new: 1 } }))).toContain("1件も一致しない");
    expect(reasons(cand("x", 2, GOOD(1), { ...ok, item_count: 3 }), { lastGoodItemCount: 20 })).toContain("item 数が減る");
    expect(reasons(cand("x", 2, config("h2", null), ok))).toContain("詳細ページ（リンク先）からの取得がなくなる");
    expect(reasons(cand("h", 2, GOOD(1), ok), { excludedHashes: ["h"] })).toContain("以前に自動適用して");
    const unstable = { ...ok, checks: ok.checks.map((c) => (c.name === "再実行での安定性" ? { ...c, ok: false } : c)) };
    expect(reasons(cand("x", 2, GOOD(1), unstable))).toContain("再実行での安定性");
  });

  it("原因はエラー内容の数字を除いて比べる", () => {
    expect(errorSignature(ERROR)).toBe(errorSignature("extract_failed (seq 1): invalid_items_over_threshold:3/3"));
  });
});

describe("細見美術館：修正案が検証に通ったのに古い設定でクロールし続ける問題", () => {
  it("抽出エラー → 修正案 → 判定 → 自動適用 → 新しい設定で再クロール → 復旧", async () => {
    const started: { kind: string; attemptId: string }[] = [];
    const hooks = hooksFor(started);
    // 2回連続の抽出エラーで自動修復が始まる（修正案がまだ無いので AI）
    await crawl(hooks, false);
    expect(started).toHaveLength(0);
    await crawl(hooks, false);
    expect(started).toEqual([{ kind: "repair", attemptId: expect.any(String) }]);
    expect((await sub()).consecutive_extract_failures).toBe(2);

    // AI セッション（Workflow）の結果：これまでの修正案 v11（全項目合格）, v12・v13（概要が取れない）
    const t = (d: number) => `2026-12-${d}T18:56:00.000Z`;
    await insertCv("CV11", 11, "draft", "ai_repair", GOOD(11), legacySummary(true), "CV01", t(10));
    await insertCv("CV12", 12, "draft", "ai_repair", BAD(12), legacySummary(false), "CV01", t(11));
    await insertCv("CV13", 13, "draft", "ai_repair", BAD(13), legacySummary(false), "CV01", t(12));

    // Workflow の autoApply と同じ手順：比較 → 過去の案は再検証 → 適用
    const plan = await planAutofix(env, SUB);
    expect(plan.assessments.map((a) => [a.version, a.eligible])).toEqual([
      [11, true],
      [13, false],
      [12, false],
    ]);
    const re = await recheckCandidate(env, SUB, "CV11", probeOk(), probeOk(), detailOk());
    expect(re).toMatchObject({ eligible: true, revalidated: true });
    const { runId } = await applyCandidate(env, started[0].attemptId, SUB, "CV11", plan.assessments);

    // 本番設定が v11 に切り替わり、確認クロールが v11 で投入されている（古い設定で走り続けない）
    expect((await sub()).active_config_version_id).toBe("CV11");
    expect(await cvState("CV01")).toBe("superseded");
    const queued = await db.prepare("SELECT trigger, config_version_id FROM crawl_runs WHERE id = ?").bind(runId).first<{ trigger: string; config_version_id: string }>();
    expect(queued).toEqual({ trigger: "activation", config_version_id: "CV11" });
    let a = (await attempts())[0];
    expect(a.status).toBe("applied");
    expect(a.reason).toContain("v11");
    expect(a.reason).toContain("v13");

    // 確認クロールが成功 → 復旧を記録、エラー状態と連続失敗回数が解消、採らなかった案は片付く
    await crawl(hooks, true);
    a = (await attempts())[0];
    expect(a.status).toBe("recovered");
    expect(a.verify_result).toContain("復旧");
    const s = await sub();
    expect(s).toMatchObject({ health: "ok", consecutive_failures: 0, consecutive_extract_failures: 0, active_config_version_id: "CV11" });
    expect(await cvState("CV12")).toBe("rejected");
    expect(await cvState("CV13")).toBe("rejected");
    // 以後の定期クロールも v11
    const next = (await enqueueCrawl(env, s, "scheduled"))!;
    expect((await db.prepare("SELECT config_version_id FROM crawl_runs WHERE id = ?").bind(next.runId).first<{ config_version_id: string }>())!.config_version_id).toBe("CV11");
  });

  it("適用後のクロールが失敗したら元の設定に戻し、同じ設定は二度と自動適用しない", async () => {
    const started: { kind: string; attemptId: string }[] = [];
    const hooks = hooksFor(started);
    await insertCv("CV11", 11, "draft", "ai_repair", GOOD(11), legacySummary(true), "CV01", "2026-12-10T18:56:00.000Z");
    await crawl(hooks, false);
    await crawl(hooks, false);
    // 検証済みの修正案があるので AI を使わずに再利用
    expect(started.map((x) => x.kind)).toEqual(["autofix"]);
    const plan = await planAutofix(env, SUB);
    await applyCandidate(env, started[0].attemptId, SUB, "CV11", plan.assessments);
    expect((await sub()).active_config_version_id).toBe("CV11");

    await crawl(hooks, false); // 確認クロールが抽出エラー
    const a = (await attempts())[0];
    expect(a.status).toBe("rolled_back");
    expect(a.verify_result).toContain("元の設定に戻しました");
    expect((await sub()).active_config_version_id).toBe("CV01");
    expect(await cvState("CV01")).toBe("active");
    expect(await cvState("CV11")).toBe("rejected");

    // 同じ設定の案が再び作られても、ロールバックした設定とは判定する
    await insertCv("CV12", 12, "draft", "ai_repair", GOOD(11), legacySummary(true), "CV01", "2026-12-13T18:56:00.000Z");
    const again = await planAutofix(env, SUB);
    expect(again.assessments[0]).toMatchObject({ id: "CV12", eligible: false });
    expect(again.assessments[0].reasons.join()).toContain("以前に自動適用して");
  });
});

describe("自動修復の無限ループ防止", () => {
  const now = Date.parse("2026-12-05T00:00:00.000Z");
  const failing = async () => ({ ...(await sub()), consecutive_extract_failures: 3 });
  const addAi = async (at: string, status = "not_applied") => {
    const id = await createAttempt(env, { subId: SUB, kind: "ai", status: status as "not_applied", errorDetail: ERROR });
    await db.prepare("UPDATE autofix_attempts SET created_at = ? WHERE id = ?").bind(at, id).run();
  };

  it("同じ原因の AI 修正は間隔を倍にし、上限に達したら人の確認を求める（1度だけ）", async () => {
    expect((await decideRepair(env, await failing(), ERROR, now)).action).toBe("ai");
    await addAi("2026-12-04T10:00:00.000Z"); // 14時間前
    expect(await decideRepair(env, await failing(), ERROR, now)).toMatchObject({ action: "skip" });
    expect((await decideRepair(env, await failing(), ERROR, now + 7 * 3600_000)).action).toBe("ai"); // 21時間後
    await addAi("2026-12-05T07:00:00.000Z");
    // 2回目以降は同じ原因なので 40 時間待つ
    expect((await decideRepair(env, await failing(), ERROR, now + 30 * 3600_000)).action).toBe("skip");
    expect((await decideRepair(env, await failing(), ERROR, now + 48 * 3600_000)).action).toBe("ai");
    await addAi("2026-12-07T00:00:00.000Z");
    const d = await decideRepair(env, await failing(), ERROR, now + 200 * 3600_000);
    expect(d.action).toBe("needs_human");

    // フック経由：needs_human は1度だけ記録し、以後は何もしない
    const started: { kind: string; attemptId: string }[] = [];
    const start = async (kind: "repair" | "autofix", _u: string, attemptId: string) => (started.push({ kind, attemptId }), "x");
    await triggerAutofix(env, await failing(), "R1", ERROR, start);
    await triggerAutofix(env, await failing(), "R2", ERROR, start);
    const rows = await attempts();
    expect(rows.filter((r) => r.status === "needs_human")).toHaveLength(1);
    expect(started).toHaveLength(0);
  });

  it("検証済みの修正案があれば AI を使わずに再利用し、同じ案を何度も試さない", async () => {
    await insertCv("CV11", 11, "draft", "ai_repair", GOOD(11), legacySummary(true), "CV01", "2026-12-10T18:56:00.000Z");
    const d1 = await decideRepair(env, await failing(), ERROR, now);
    expect(d1.action).toBe("reuse");
    const id = await createAttempt(env, { subId: SUB, kind: "reuse", status: "not_applied", errorDetail: ERROR });
    const plan = await planAutofix(env, SUB);
    await db.prepare("UPDATE autofix_attempts SET decision_json = ? WHERE id = ?").bind(JSON.stringify(plan.assessments), id).run();
    expect((await decideRepair(env, await failing(), ERROR, now)).action).toBe("ai");
  });

  it("復旧（成功）すれば試行回数は数え直す", async () => {
    for (const at of ["2026-12-01T00:00:00.000Z", "2026-12-03T00:00:00.000Z", "2026-12-06T00:00:00.000Z"]) await addAi(at);
    expect((await decideRepair(env, await failing(), ERROR, now)).action).toBe("needs_human");
    await db.prepare("UPDATE subscriptions SET last_success_at = '2026-12-10T00:00:00.000Z' WHERE id = ?").bind(SUB).run();
    expect((await decideRepair(env, await failing(), ERROR, now)).action).toBe("ai");
  });
});
