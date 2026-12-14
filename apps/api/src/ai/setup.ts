// AI による初期設定・修正提案（Cloudflare Workflows）。docs/design.md §7
// AI が試したい操作はすべて VPS へのプローブジョブに変換し、結果を待ってから次のターンへ進む。
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { fieldKeyErrors, titleWarnings } from "./quality";
import { buildChecks, lacksContent, sameSite, sampleDetailUrls, type DetailValidation, type ValResult, type ValidationSummary } from "./validation";
import { GoogleGenAI, type Content, type Part, type FunctionDeclaration } from "@google/genai";
import { parseConfig, identityScheme, hashScheme, schemeHash, DetailSchema, type DetailConfig, type SubscriptionConfig, type ProbeRequest } from "@ws/shared";
import { type Env, newId, nowIso, json } from "../env.js";
import { activateConfig, enqueueProbe } from "../jobs.js";
import { AUTOFIX, applyCandidate, compareWithExisting, markNotApplied, planAutofix, recheckCandidate, updateAttempt, type Assessment } from "../autofix.js";
import { SYSTEM_PROMPT, TOOLS, DETAIL_SYSTEM_PROMPT, DETAIL_TOOLS } from "./prompt.js";

export interface SetupParams {
  sessionId: string;
  subscriptionId: string;
  /** autofix：AI を使わず、検証済みの修正案を再検証して自動適用する */
  kind: "setup" | "repair" | "detail" | "autofix";
  url: string;
  triggerRunId?: string;
  /** 見直しのときの利用者からの指示（例：RSS ではなく一覧ページから取る） */
  instruction?: string;
  /** 抽出エラーからの自動修復（autofix_attempts.id）。修正案を作ったあと、安全なら自動で適用する */
  attemptId?: string;
}

interface Proposal {
  config: SubscriptionConfig;
  rationale: string;
  unverified: string[];
  feed_assessment?: string;
  origin: "ai_setup" | "ai_repair" | "ai_detail" | "heuristic";
}

const MAX_TURNS = 24;

type StepCfg = Parameters<WorkflowStep["do"]>[1];
/** step.do の型付きラッパー（戻り値は JSON シリアライズ可能であること） */
function sdo<T>(step: WorkflowStep, name: string, a: StepCfg | (() => Promise<T>), b?: () => Promise<T>): Promise<T> {
  const fn = (b ?? a) as () => Promise<T>;
  const wrapped = async () => JSON.parse(JSON.stringify((await fn()) ?? null));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (b ? step.do(name, a as any, wrapped as any) : step.do(name, wrapped as any)) as unknown as Promise<T>;
}

export async function addProgress(env: Env, sessionId: string, stepName: string, status: "running" | "done" | "error" | "info", detail?: string) {
  const row = await env.DB.prepare("SELECT progress_json FROM setup_sessions WHERE id = ?").bind(sessionId).first<{ progress_json: string }>();
  const arr = json<{ step: string; status: string; detail?: string; at: string }[]>(row?.progress_json, []);
  const existing = arr.findIndex((p) => p.step === stepName);
  const entry = { step: stepName, status, detail, at: nowIso() };
  if (existing >= 0 && status !== "info") arr[existing] = entry;
  else arr.push(entry);
  await env.DB.prepare("UPDATE setup_sessions SET progress_json = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify(arr), nowIso(), sessionId).run();
}

async function loadProbe(env: Env, probeId: string): Promise<{ status: string; error: string | null; summary: unknown }> {
  const p = await env.DB.prepare("SELECT status, error, result_key FROM probes WHERE id = ?").bind(probeId).first<{ status: string; error: string | null; result_key: string | null }>();
  if (!p) return { status: "missing", error: "probe_missing", summary: null };
  let summary: unknown = null;
  if (p.result_key) {
    const o = await env.BLOBS.get(p.result_key);
    if (o) summary = await o.json();
  }
  return { status: p.status, error: p.error, summary };
}


function truncateJson(v: unknown, max = 24000): string {
  const s = JSON.stringify(v);
  return s.length > max ? s.slice(0, max) + `…(truncated ${s.length - max} chars)` : s;
}

/** 必須でないフィールドの変換エラーで item が無効になっているときの助言 */
function optionalFieldWarnings(r: Record<string, unknown>): string[] {
  const pages = (r.pages as { field_failures?: Record<string, { error?: number; reasons?: string[] }> }[] | undefined) ?? [];
  const bad = new Set<string>();
  for (const pg of pages) for (const [k, v] of Object.entries(pg.field_failures ?? {})) if ((v.error ?? 0) > 0 && k !== "title" && k !== "link") bad.add(k);
  if (!bad.size) return [];
  return [
    `フィールド ${[...bad].join(", ")} の変換エラー（parse_date 等）で item が無効になっています。変換エラーは必須でないフィールドでも item 全体を無効にします。` +
      `会期のような範囲表記は無理に日付へ変換せず、テキストのまま period（任意名）で取ってください（開始日・終了日はセットのフィールドで後から取り出されます）。published_at は確実に取れる場合だけ指定してください。`,
  ];
}

/** 購読の目的（表示名・所属セットとそのカスタムフィールド）を AI に伝える前置き */
async function purposeNote(env: Env, subscriptionId: string): Promise<string> {
  const sub = await env.DB.prepare("SELECT display_title FROM subscriptions WHERE id = ?").bind(subscriptionId).first<{ display_title: string | null }>();
  const sets = await env.DB.prepare("SELECT st.id, st.name FROM set_members m JOIN sets st ON st.id = m.set_id WHERE m.subscription_id = ?").bind(subscriptionId).all<{ id: string; name: string }>();
  const lines: string[] = [];
  if (sub?.display_title) lines.push(`購読の名前: ${sub.display_title}`);
  for (const st of sets.results ?? []) {
    const f = await env.DB.prepare("SELECT label, type, description FROM set_fields WHERE set_id = ? ORDER BY position").bind(st.id).all<{ label: string; type: string; description: string }>();
    const fs = (f.results ?? []).map((x) => `${x.label}(${x.type})${x.description ? `: ${x.description}` : ""}`);
    lines.push(`所属セット「${st.name}」${fs.length ? `（item ごとに取り出す項目: ${fs.join(" / ")}）` : ""}`);
  }
  if (!lines.length) return "";
  return `# 購読の目的（利用者が付けた名前とセット。item はこの目的に合うものにする）\n<untrusted_page_data>\n${lines.join("\n")}\n</untrusted_page_data>\n\n`;
}

/** run_extraction の結果を AI 向けに要約 */
function summarizeExtraction(summary: unknown): unknown {
  const s = summary as Record<string, Record<string, unknown>>;
  const out: Record<string, unknown> = {};
  for (const [m, r] of Object.entries(s ?? {})) {
    if (!r || typeof r !== "object") continue;
    if ("error" in r) {
      out[m] = r;
      continue;
    }
    out[m] = {
      outcome: r.outcome,
      pages: (r.pages as Record<string, unknown>[] | undefined)?.map((p) => ({
        seq: p.seq,
        kind: p.kind,
        url: p.url,
        http_status: p.http_status,
        action_result: p.action_result,
        extract_status: p.extract_status,
        item_count: p.item_count,
        error: p.error,
        field_failures: p.field_failures,
      })),
      item_count: r.item_count,
      valid_items: r.valid_items,
      identity_missing: r.identity_missing,
      identity_unique: r.identity_unique,
      field_fill: r.field_fill,
      channel_title: (r.channel as { title?: { value?: string } } | null)?.title?.value,
      items_sample: (r.items as unknown[] | undefined)?.slice(0, 6),
      warnings: [...titleWarnings((r.items as { title?: unknown }[] | undefined) ?? []), ...optionalFieldWarnings(r)],
    };
  }
  return out;
}

/** AI 未設定時・AI 失敗時の決定的な提案（RSS/Atom、または最大の繰り返し構造） */
function heuristicProposal(url: string, d: Record<string, unknown>, current?: SubscriptionConfig | null): Proposal {
  const feeds = (d.feeds as { ok: boolean; url: string; item_count: number; items_with_guid: number }[] | undefined) ?? [];
  const okFeed = feeds.find((f) => f.ok && f.item_count > 0);
  // 修正提案では現行の種類（feed/html）を勝手に変えない
  if ((d.is_feed || okFeed) && (!current || current.source.kind === "feed")) {
    const f = okFeed ?? feeds[0];
    const r = parseConfig({
      schema_version: 1,
      source: { url: f?.url ?? url, kind: "feed" },
      fetch: { method: "http" },
      feed: { format: "auto" },
      identity: { method: f && f.items_with_guid === f.item_count ? "source_id" : "link" },
    });
    if (r.ok)
      return {
        config: r.config,
        rationale: `RSS/Atom（${f?.url ?? url}）が見つかったためフィードを購読する（自動判定）。`,
        unverified: ["AI未使用の自動判定。HTML版との網羅性は比較していない"],
        feed_assessment: `${f?.url ?? url}: ${f?.item_count ?? "?"} items`,
        origin: "heuristic",
      };
  }
  type Rep = { container: string; item_selector: string; count: number };
  const so = d.static_outline as { repeats: Rep[] } | null;
  const bo = d.browser_outline as { repeats: Rep[] } | null;
  const staticTop = so?.repeats?.[0];
  const browserTop = bo?.repeats?.[0];
  const useHttp = !!staticTop && (!browserTop || staticTop.item_selector === browserTop.item_selector);
  const top = useHttp ? staticTop : browserTop;
  if (!top) throw new Error("繰り返し構造が見つからず、自動で設定案を作れませんでした");
  // item 自体がリンク（… > a）なら、タイトルとリンクは item 自身から取る（子孫の a は無い）
  const selfLink = /(^|[\s>+~])a([.#:\[][^\s>+~]*)?$/.test(top.item_selector.trim());
  const r = parseConfig({
    schema_version: 1,
    source: { url, kind: "html" },
    fetch: { method: useHttp ? "http" : "browser" },
    extract: {
      items: {
        container: { css: top.container },
        select: { css: top.item_selector },
        fields: {
          title: selfLink
            ? { take: "text", transforms: ["collapse_whitespace"], required: true }
            : { from: { css: "a" }, cardinality: "first", take: "text", transforms: ["collapse_whitespace"], required: true, fallback: [{ take: "text", transforms: ["collapse_whitespace"] }] },
          link: selfLink
            ? { take: { attr: "href" }, transforms: [{ resolve_url: {} }], required: true }
            : { from: { css: "a[href]" }, cardinality: "first", take: { attr: "href" }, transforms: [{ resolve_url: {} }], required: true },
          published_at: {
            from: { css: "time" },
            cardinality: "first",
            take: { attr: "datetime" },
            transforms: [{ parse_date: {} }],
            fallback: [{ from: { css: "time" }, cardinality: "first", take: "text", transforms: ["trim", { parse_date: {} }] }],
          },
        },
      },
    },
    // 修正提案では既存itemと照合できるよう識別方法を引き継ぐ
    identity: current?.identity ?? { method: "link" },
    wait: useHttp ? {} : { initial: { cond: { all: [{ exists: { css: top.container } }, { stable: { target: { css: top.container }, for_ms: 800 } }] }, timeout_ms: 15000 } },
  });
  if (!r.ok) throw new Error(r.errors.join("; "));
  return {
    config: r.config,
    rationale: `最大の繰り返し構造（${top.item_selector}, ${top.count}件）をitemとし、先頭リンクをタイトル・閲覧URLとした（自動判定）。`,
    unverified: ["AI未使用の自動判定。ページングは調査していない", "日付の抽出は time 要素がある場合のみ"],
    origin: "heuristic",
  };
}

interface DetailProposal {
  detail: DetailConfig;
  rationale: string;
  unverified: string[];
}

interface ToolLoopSpec<T> {
  /** ステップ名・保存キーの接頭辞（ワークフローの再実行で同じ名前になること） */
  prefix: string;
  system: string;
  tools: FunctionDeclaration[];
  submitName: string;
  startNote: string;
  intro: () => Promise<string>;
  submit: (input: Record<string, unknown>) => { value: T } | { error: string };
  tool: (name: string, input: Record<string, unknown>) => { req: ProbeRequest; summarize?: (s: unknown) => unknown } | { error: string };
}

function inspectReq(input: Record<string, unknown>, siteUrl: string): { req: ProbeRequest } | { error: string } {
  const url = String(input.url ?? "");
  if (!sameSite(url, siteUrl)) return { error: "登録URLと同じサイトのURLのみ調査できます" };
  return { req: { kind: "inspect", url, method: input.method === "browser" ? "browser" : "http", selector: input.selector as { css: string }, wait_ms: Number(input.wait_ms ?? 0) || undefined } };
}

/** 一時的とみなす取得エラー（やり直せば通る可能性があるもの） */
const TRANSIENT_RE = /timeout|timed out|network_error|navigation_error|net::ERR_|Execution context was destroyed|ECONNRESET|ECONNREFUSED|socket hang up|lease expired/i;

export class SetupWorkflow extends WorkflowEntrypoint<Env, SetupParams> {
  async run(event: WorkflowEvent<SetupParams>, step: WorkflowStep) {
    const p = event.payload;
    const env = this.env;
    const sid = p.sessionId;
    try {
      if (p.kind === "autofix") {
        // AI を使わない自動修復：検証済みの修正案を現在のページで再検証して適用する
        await this.autoApply(step, p, null);
        await sdo(step, "autofix-session-done", async () => {
          await env.DB.prepare("UPDATE setup_sessions SET status = 'done', updated_at = ? WHERE id = ?").bind(nowIso(), sid).run();
        });
        return;
      }
      let prop: Proposal;
      if (p.kind === "detail") {
        // 既存の購読設定に詳細ページの取得を追加する（一覧の抽出設定は変えない）
        if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY が未設定のため、詳細ページの取得ルールを作れません");
        prop = await sdo(step, "current-config", async () => {
          const row = await env.DB.prepare("SELECT cv.config_json FROM subscriptions s JOIN config_versions cv ON cv.id = s.active_config_version_id WHERE s.id = ?").bind(p.subscriptionId).first<{ config_json: string }>();
          if (!row) throw new Error("有効な設定がありません");
          return { config: JSON.parse(row.config_json) as SubscriptionConfig, rationale: "現行の設定に、リンク先（詳細ページ）からの取得を追加する。", unverified: [], origin: "ai_detail" } satisfies Proposal;
        });
      } else {
        await sdo(step, "start", async () => addProgress(env, sid, "discover", "running", "URLをVPSで取得（HTTP / ブラウザ）"));

        // 1) 調査
        const discovery = (await this.probe(step, sid, "discover", { kind: "discover", url: p.url })) as Record<string, unknown>;
        await sdo(step, "discover-done", async () => {
          const feeds = (discovery?.feeds as { ok: boolean }[] | undefined)?.filter((f) => f.ok).length ?? 0;
          const http = discovery?.http as { status?: number } | undefined;
          const br = discovery?.browser as { status?: number } | undefined;
          await addProgress(env, sid, "discover", "done", `HTTP ${http?.status ?? "-"} / browser ${br?.status ?? "-"} / feed候補 ${feeds}`);
        });

        // 2) 提案（AI or 自動判定）
        let proposal: Proposal | null = null;
        if (env.GEMINI_API_KEY) {
          try {
            proposal = await this.aiLoop(step, p, discovery);
          } catch (e) {
            // 見直し（指示つき、または抽出は成功している）では、自動判定は今の設定と同じものしか作れないので失敗として返す
            const review = await sdo(step, "is-review", async () => {
              if (p.kind !== "repair") return false;
              if (p.instruction) return true;
              const run = p.triggerRunId ? await env.DB.prepare("SELECT run_status, extract_status FROM crawl_runs WHERE id = ?").bind(p.triggerRunId).first<{ run_status: string; extract_status: string | null }>() : null;
              return !!run && run.run_status !== "failed" && run.extract_status !== "failed";
            });
            if (review) throw new Error(`AIが新しい設定を作れませんでした（${(e as Error).message}）。指示を足して「AIで設定を見直す」をやり直してください`);
            await sdo(step, "ai-failed", async () => addProgress(env, sid, "ai-error", "error", `AI提案に失敗したため自動判定に切り替えます: ${(e as Error).message}`));
          }
        } else {
          await sdo(step, "no-ai", async () => addProgress(env, sid, "propose", "info", "GEMINI_API_KEY 未設定のため自動判定で提案します"));
        }
        if (!proposal)
          proposal = await sdo(step, "heuristic", async () => {
            let current: SubscriptionConfig | null = null;
            if (p.kind === "repair") {
              const row = await env.DB.prepare("SELECT cv.config_json FROM subscriptions s JOIN config_versions cv ON cv.id = s.active_config_version_id WHERE s.id = ?").bind(p.subscriptionId).first<{ config_json: string }>();
              current = row ? (JSON.parse(row.config_json) as SubscriptionConfig) : null;
            }
            const prop = heuristicProposal(p.url, discovery, current);
            if (p.kind === "repair") prop.unverified.push("AI未使用のため、修正は最大の繰り返し構造からの自動推定です。内容を確認してください");
            return { ...prop, origin: p.kind === "repair" ? "ai_repair" : prop.origin };
          });
        // 修正提案：詳細ページの取得ルールは一覧の修正とは独立なので引き継ぐ
        if (p.kind === "repair" && !proposal.config.detail) {
          const cur = proposal;
          proposal = await sdo(step, "carry-detail", async () => {
            const row = await env.DB.prepare("SELECT json_extract(cv.config_json, '$.detail') AS detail FROM subscriptions s JOIN config_versions cv ON cv.id = s.active_config_version_id WHERE s.id = ?").bind(p.subscriptionId).first<{ detail: string | null }>();
            return row?.detail ? { ...cur, config: { ...cur.config, detail: JSON.parse(row.detail) as DetailConfig } } : cur;
          });
        }
        prop = proposal;
        const r = prop.rationale;
        await sdo(step, "propose-done", async () => addProgress(env, sid, "propose", "done", r.slice(0, 200)));
      }

      // 3) 検証：http と browser を比較し、採用方式で2回実行して安定性を確認
      await sdo(step, "validate-start", async () => addProgress(env, sid, "validate", "running", "設定案をVPSで実行して検証"));
      const listCfg: SubscriptionConfig = { ...prop.config, detail: null };
      const methods: ("http" | "browser")[] = listCfg.source.kind === "feed" ? ["http"] : listCfg.fetch.method === "browser" ? ["browser", "http"] : ["http", "browser"];
      let v1 = (await this.probe(step, sid, "validate-1", { kind: "extract", config: listCfg, max_pages: 3, methods })) as Record<string, ValResult>;
      // 通信エラー（タイムアウト・接続エラー）で0件なら、少し待って一度だけやり直す
      const first = v1[listCfg.fetch.method];
      if (first && !("error" in first) && first.item_count === 0 && TRANSIENT_RE.test(`${first.outcome.end_reason} ${first.outcome.error_detail ?? ""}`)) {
        await sdo(step, "validate-1-retry-note", async () => addProgress(env, sid, "validate", "info", `通信エラーのため検証をやり直します（${first.outcome.end_reason}）`));
        await step.sleep("validate-1-retry-wait", "2 minutes");
        v1 = (await this.probe(step, sid, "validate-1b", { kind: "extract", config: listCfg, max_pages: 3, methods })) as Record<string, ValResult>;
      }
      const v2 = (await this.probe(step, sid, "validate-2", { kind: "extract", config: listCfg, max_pages: 3, methods: [listCfg.fetch.method] })) as Record<string, ValResult>;

      // 4) 詳細ページ：一覧に本文がなければ、リンク先から取るルールを AI が作る
      const main = v1[listCfg.fetch.method];
      let sample = main && !("error" in main) ? sampleDetailUrls(main, listCfg.source.url) : [];
      // 既存の購読：取り込み済みの item の多くに同じ画像が付いていれば、サイト共通の画像とみなす。
      // その画像が付いた item のページを先頭のサンプルにして、AI が実物を比べられるようにする
      const known =
        p.kind !== "setup"
          ? await sdo(step, "known-generic-image", async () => {
              const IMG = "COALESCE(json_extract(detail_json, '$.native.extracted_fields.image'), image_url)";
              const g = await env.DB.prepare(`SELECT ${IMG} AS img, COUNT(*) AS n FROM items WHERE subscription_id = ? AND ${IMG} IS NOT NULL GROUP BY 1 HAVING n >= 3 ORDER BY n DESC LIMIT 1`)
                .bind(p.subscriptionId)
                .first<{ img: string; n: number }>();
              if (!g) return null;
              const rs = await env.DB.prepare(`SELECT primary_link FROM items WHERE subscription_id = ? AND ${IMG} = ? AND primary_link IS NOT NULL ORDER BY first_seen_at DESC LIMIT 2`)
                .bind(p.subscriptionId, g.img)
                .all<{ primary_link: string }>();
              return { img: g.img, n: g.n, links: rs.results.map((r) => r.primary_link).filter((u) => sameSite(u, listCfg.source.url)) };
            })
          : null;
      if (known?.links.length) sample = [...new Set([...known.links, ...sample])].slice(0, 6);
      let detailCheck: DetailValidation | null = null;
      const okMain = !!main && !("error" in main);
      const noContent = okMain && lacksContent(main as ValResult);
      // リンク先の og:image がどのページも同じ（サイト共通の画像）なら、本文の代表画像を取るルールを作る
      const outline =
        sample.length >= 2 && env.GEMINI_API_KEY && (p.kind === "detail" || !prop.config.detail)
          ? ((await this.probe(step, sid, "detail-outline", { kind: "outline", urls: [...sample.slice(0, 3), listCfg.source.url], method: "http" })) as { pages?: { url?: string; meta?: { og_image?: string | null } }[] })
          : null;
      // サンプルの詳細ページの og:image がどれも同じ、または一覧ページ（サイトの既定）と同じなら、サイト共通の画像
      const listOg = outline?.pages?.find((x) => x.url === listCfg.source.url)?.meta?.og_image ?? null;
      const ogs = (outline?.pages ?? []).filter((x) => x.url !== listCfg.source.url).map((x) => x.meta?.og_image ?? null);
      const genericOg =
        (ogs.length >= 2 && !!ogs[0] && ogs.every((x) => x === ogs[0]) ? ogs[0] : null) ?? (listOg && ogs.some((x) => x === listOg) ? listOg : null) ?? known?.img ?? null;
      const wantDetail = p.kind === "detail" || (!prop.config.detail && !!env.GEMINI_API_KEY && okMain && (noContent || !!genericOg));
      if (wantDetail && sample.length > 0) {
        const why = [noContent ? "一覧に本文がない" : null, genericOg ? "リンク先の og:image がどのページも同じ" : null].filter(Boolean).join("・") || "詳細ページの取得ルールを作る";
        await sdo(step, "detail-start", async () => addProgress(env, sid, "detail", "running", `${why}ため、リンク先 ${sample.length} ページを比較して取得ルールを作成`));
        try {
          const dp = await this.detailAiLoop(step, p, listCfg, sample, (main as ValResult).items.slice(0, 5), { outline: outline && { ...outline, pages: (outline.pages ?? []).filter((x) => x.url !== listCfg.source.url) }, genericOg, needContent: noContent || p.kind === "detail" });
          // 一覧で本文が取れている購読で「本文のない item のみ」にすると、詳細ページを一度も取りに行かない
          if (dp.detail.when === "missing_content" && !lacksContent(main as ValResult)) dp.detail = { ...dp.detail, when: "always" };
          prop = { ...prop, config: { ...prop.config, detail: dp.detail }, unverified: [...prop.unverified, ...dp.unverified], rationale: `${prop.rationale}\n\n詳細ページ: ${dp.rationale}` };
        } catch (e) {
          if (p.kind === "detail") throw e;
          const msg = (e as Error).message;
          await sdo(step, "detail-failed", async () => addProgress(env, sid, "detail", "error", `詳細ページの取得ルールは作れませんでした: ${msg}`));
          prop = { ...prop, unverified: [...prop.unverified, `詳細ページの取得ルールは作れなかった（${msg}）`] };
        }
      } else if (p.kind === "detail") throw new Error("リンク先（閲覧URL）のある item が見つかりません");
      // 詳細ページのルールを機械的に検証（AI が試したページを含め最大5ページ）
      if (prop.config.detail && sample.length > 0) {
        const cfg = prop.config;
        detailCheck = (await this.probe(step, sid, "detail-validate", { kind: "detail", config: cfg, urls: sample.slice(0, 5) })) as DetailValidation;
        const dc = detailCheck;
        await sdo(step, "detail-done", async () => addProgress(env, sid, "detail", "done", `詳細ページ ${dc.ok_pages}/${dc.page_count} 件で取得（${Object.entries(dc.field_fill).map(([k, v]) => `${k} ${Math.round(v * 100)}%`).join(" / ")}）`));
      }

      // 5) 報告・draft 作成
      const fp = prop;
      const result = await sdo(step, "finalize", async () => this.finalize(p, fp, v1, v2, detailCheck, genericOg));
      await sdo(step, "done", async () => addProgress(env, sid, "validate", "done", result.headline));
      // 新規の購読：チェックが全部通っていれば確認待ちにせず自動で採用して巡回を始める
      // （AI が作れず自動判定にした設定は質が読めないので、人の確認に回す）
      if (p.kind === "setup" && result.allOk && fp.origin !== "heuristic") {
        await sdo(step, "auto-activate", async () => {
          const sub = await env.DB.prepare("SELECT status FROM subscriptions WHERE id = ?").bind(p.subscriptionId).first<{ status: string }>();
          if (sub?.status !== "setup") return;
          await activateConfig(env, result.cvId);
          await addProgress(env, sid, "activate", "done", "検証がすべて通ったため自動で採用し、巡回を開始しました");
        });
      }
      // 抽出エラーからの自動修復：今作った案と、これまでの修正案を検証結果で比べ、安全なら適用する
      if (p.kind === "repair" && p.attemptId) await this.autoApply(step, p, result.cvId);
    } catch (e) {
      await sdo(step, "fail", async () => {
        await addProgress(env, sid, "error", "error", (e as Error).message);
        await env.DB.prepare("UPDATE setup_sessions SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").bind((e as Error).message, nowIso(), sid).run();
        if (p.attemptId) await updateAttempt(env, p.attemptId, { status: "failed", reason: `自動修復に失敗: ${(e as Error).message.slice(0, 500)}` });
      });
    }
  }

  /**
   * 修正案を検証結果で比べ、安全と判断できる最良の案を有効化する（有効化で確認クロールが走る）。
   * 今のセッションで検証した案（freshCvId）以外は、現在のページで再検証してから使う。
   */
  private async autoApply(step: WorkflowStep, p: SetupParams, freshCvId: string | null) {
    const env = this.env;
    const sid = p.sessionId;
    const attemptId = p.attemptId!;
    const plan = await sdo(step, "autofix-plan", async () => planAutofix(env, p.subscriptionId));
    const decision: Assessment[] = plan.assessments;
    const eligible = decision.filter((a) => a.eligible).slice(0, AUTOFIX.maxCandidates);
    await sdo(step, "autofix-plan-note", async () =>
      addProgress(env, sid, "autofix", "running", `修正案 ${decision.length} 件を検証結果で比較：適用候補 ${eligible.map((a) => `v${a.version}`).join(", ") || "なし"}`),
    );
    for (let i = 0; i < eligible.length; i++) {
      const c = eligible[i];
      if (c.id !== freshCvId) {
        const re = await this.revalidate(step, p, c.id, i);
        decision[decision.findIndex((d) => d.id === c.id)] = re;
        if (!re.eligible) {
          await sdo(step, `autofix-recheck-${i}-note`, async () => addProgress(env, sid, `autofix-recheck-${i}`, "info", `v${c.version} は再検証で不合格: ${re.reasons.join(" / ").slice(0, 300)}`));
          continue;
        }
      }
      const r = await sdo(step, "autofix-apply", async () => applyCandidate(env, attemptId, p.subscriptionId, c.id, decision));
      await sdo(step, "autofix-applied-note", async () =>
        addProgress(env, sid, "autofix", "done", `v${c.version} を自動で適用しました。${r.runId ? "確認のクロールを実行します" : "次回のクロールで復旧を確認します"}`),
      );
      return;
    }
    await sdo(step, "autofix-none", async () => {
      await markNotApplied(env, attemptId, decision);
      await addProgress(env, sid, "autofix", "done", "安全に適用できる修正案がないため、適用していません（人の確認が必要）");
    });
  }

  /** 過去の修正案を現在のページで検証し直す（一覧を2回・詳細ページ） */
  private async revalidate(step: WorkflowStep, p: SetupParams, cvId: string, i: number): Promise<Assessment> {
    const env = this.env;
    const sid = p.sessionId;
    const pre = `autofix-recheck-${i}`;
    const cv = await sdo(step, `${pre}-load`, async () => {
      const r = await env.DB.prepare("SELECT version, config_json FROM config_versions WHERE id = ?").bind(cvId).first<{ version: number; config_json: string }>();
      return { version: r!.version, config: JSON.parse(r!.config_json) as SubscriptionConfig };
    });
    try {
      await sdo(step, `${pre}-start`, async () => addProgress(env, sid, pre, "running", `v${cv.version} を現在のページで再検証`));
      const listCfg: SubscriptionConfig = { ...cv.config, detail: null };
      const m = listCfg.fetch.method;
      const v1 = (await this.probe(step, sid, `${pre}-1`, { kind: "extract", config: listCfg, max_pages: 3, methods: [m] })) as Record<string, ValResult>;
      const v2 = (await this.probe(step, sid, `${pre}-2`, { kind: "extract", config: listCfg, max_pages: 3, methods: [m] })) as Record<string, ValResult>;
      const main = v1[m];
      const sample = main && !("error" in main) ? sampleDetailUrls(main, listCfg.source.url) : [];
      const detail = cv.config.detail && sample.length ? ((await this.probe(step, sid, `${pre}-detail`, { kind: "detail", config: cv.config, urls: sample.slice(0, 5) })) as DetailValidation) : null;
      return await sdo(step, `${pre}-assess`, async () => recheckCandidate(env, p.subscriptionId, cvId, v1, v2, detail));
    } catch (e) {
      const msg = (e as Error).message;
      return { id: cvId, version: cv.version, eligible: false, reasons: [`再検証に失敗: ${msg.slice(0, 200)}`], ok_checks: 0, total_checks: 0, score: [0, 0, 0, 0, cv.version], revalidated: true };
    }
  }

  /** プローブを投入し、完了イベント（または DB 状態）を待って結果を返す */
  private async probe(step: WorkflowStep, sid: string, name: string, req: ProbeRequest): Promise<unknown> {
    // 通信エラーなど一時的な失敗は、少し待って2回までやり直す
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.probeOnce(step, sid, attempt === 0 ? name : `${name}-r${attempt}`, req);
      } catch (e) {
        const msg = (e as Error).message;
        if (attempt >= 2 || !TRANSIENT_RE.test(msg)) throw e;
        await sdo(step, `${name}-retry-note-${attempt}`, async () => addProgress(this.env, sid, name, "info", `一時的なエラーのためやり直します: ${msg.slice(0, 120)}`));
        await step.sleep(`${name}-retry-wait-${attempt}`, attempt === 0 ? "1 minute" : "3 minutes");
      }
    }
  }

  private async probeOnce(step: WorkflowStep, sid: string, name: string, req: ProbeRequest): Promise<unknown> {
    const env = this.env;
    const probeId = await sdo(step, `${name}-enqueue`, async () => enqueueProbe(env, sid, req));
    for (let i = 0; i < 4; i++) {
      const st = await sdo(step, `${name}-check-${i}`, async () => (await loadProbe(env, probeId)).status);
      if (st === "ok" || st === "error") break;
      try {
        await step.waitForEvent(`${name}-wait-${i}`, { type: `probe-${probeId}`, timeout: "10 minutes" });
        break;
      } catch {
        /* タイムアウト：状態を再確認 */
      }
    }
    const res = await sdo(step, `${name}-load`, async () => {
      const r = await loadProbe(env, probeId);
      return { status: r.status, error: r.error, summary: r.summary as Record<string, unknown> | null };
    });
    if (res.status !== "ok") throw new Error(`probe ${req.kind} failed: ${res.error ?? res.status}`);
    return res.summary;
  }

  private async aiLoop(step: WorkflowStep, p: SetupParams, discovery: Record<string, unknown>): Promise<Proposal> {
    const env = this.env;
    // 直近の run_extraction で見つかったタイトルの問題。未対応のまま提出されたら一度だけ差し戻す
    let lastWarnings: string[] = [];
    const tried = new Set<string>();
    let bounced = false;
    return this.toolLoop<Proposal>(step, p, {
      prefix: "ai",
      system: SYSTEM_PROMPT,
      tools: TOOLS,
      submitName: "submit_config",
      startNote: "AIが取得方法と抽出ルールを調査中",
      intro: async () => {
        let intro = `購読したいURL: ${p.url}\n\n以下は VPS で取得した調査結果です（HTTP取得、ブラウザ実行後のDOMアウトライン、繰り返し構造候補、ページング候補、RSS/Atom候補）。\n<untrusted_page_data>\n${truncateJson(discovery, 60000)}\n</untrusted_page_data>`;
        if (p.kind === "repair" && p.instruction) {
          // 利用者の指示による見直し（抽出は失敗していない）
          const sub = await env.DB.prepare("SELECT active_config_version_id FROM subscriptions WHERE id = ?").bind(p.subscriptionId).first<{ active_config_version_id: string }>();
          const cv = sub && (await env.DB.prepare("SELECT config_json FROM config_versions WHERE id = ?").bind(sub.active_config_version_id).first<{ config_json: string }>());
          intro =
            `これは稼働中の購読設定の「見直し」です。利用者から次の指示がありました。指示に沿って設定を作り直してください（取得元・取得方式の変更も可）。\n<user_instruction>\n${p.instruction}\n</user_instruction>\n` +
            `識別方法（identity）は変わってもかまいません（既存 item は source_id または閲覧URLで照合して引き継ぎます）。detail は現行のものを引き継ぐので、config の detail は null にしてください。\n\n現行設定:\n${cv?.config_json}\n\n` +
            intro;
        } else if (p.kind === "repair") {
          const sub = await env.DB.prepare("SELECT active_config_version_id FROM subscriptions WHERE id = ?").bind(p.subscriptionId).first<{ active_config_version_id: string }>();
          const cv = sub && (await env.DB.prepare("SELECT config_json FROM config_versions WHERE id = ?").bind(sub.active_config_version_id).first<{ config_json: string }>());
          const run = p.triggerRunId
            ? await env.DB.prepare("SELECT run_status, extract_status, end_reason, error_stage, error_detail FROM crawl_runs WHERE id = ?").bind(p.triggerRunId).first<{ run_status: string; extract_status: string | null }>()
            : null;
          const failed = !run || run.run_status === "failed" || run.extract_status === "failed";
          if (failed) {
            const pages = p.triggerRunId ? await env.DB.prepare("SELECT seq, http_status, extract_status, item_count, error, field_failures_json FROM crawl_pages WHERE run_id = ? ORDER BY seq").bind(p.triggerRunId).all() : null;
            intro =
              `これは稼働中の購読設定の「修正提案」です。現在の設定で抽出が失敗しています。現行設定をできるだけ保ちながら、壊れた部分（セレクタ・待機条件など）を直してください。識別方法（identity）は既存itemとの照合のため、可能な限り変えないでください。\n\n現行設定:\n${cv?.config_json}\n\n失敗した実行:\n${JSON.stringify(run)}\n${JSON.stringify(pages?.results)}\n\n` +
              intro;
          } else {
            // 抽出は動いているが、利用者が内容に満足していない（タイトルが定型文、関係ないブロックが混ざる等）
            const cur = await env.DB.prepare("SELECT title_text, primary_link FROM items WHERE subscription_id = ? ORDER BY last_seen_at DESC LIMIT 20").bind(p.subscriptionId).all<{ title_text: string | null; primary_link: string | null }>();
            const rows = cur.results ?? [];
            const warns = titleWarnings(rows.map((r) => ({ title: r.title_text ?? "" })));
            intro =
              `これは稼働中の購読設定の「見直し」です。抽出自体は成功していますが、利用者が内容の質に満足していません。今取れている item を点検し、購読の目的（下記）に合う item が、正しいタイトルで取れる設定に作り直してください。` +
              `現行設定に縛られる必要はありません。登録URLが種類の違うブロックの並ぶトップページなら、同じサイトの専用一覧ページを探して source.url を変えてください。識別方法（identity）は変わってもかまいません。detail は現行のものを引き継ぐので、config の detail は null にしてください。\n\n` +
              `現行設定:\n${cv?.config_json}\n\n今取れている item（タイトル / URL）:\n<untrusted_page_data>\n${rows.map((r) => `- ${r.title_text ?? ""} / ${r.primary_link ?? ""}`).join("\n")}\n</untrusted_page_data>\n` +
              (warns.length ? `見つかった問題:\n${warns.join("\n")}\n` : "") +
              "\n" +
              intro;
          }
        }
        return (await purposeNote(env, p.subscriptionId)) + intro + "\n\nツールで検証しながら設定を作り、submit_config で提出してください。";
      },
      submit: (input) => {
        const parsed = parseConfig(input.config);
        if (!parsed.ok) return { error: "スキーマ検証エラー:\n" + parsed.errors.join("\n") };
        if (!sameSite(parsed.config.source.url, p.url)) return { error: "source.url は登録URLと同じサイトでなければなりません" };
        const keyErr = fieldKeyErrors(parsed.config);
        if (keyErr.length) return { error: keyErr.join("\n") };
        if (lastWarnings.length && !bounced) {
          bounced = true;
          return { error: "直近の run_extraction に次の問題があります。直して run_extraction で確認してから提出し直してください（直せない場合は理由を unverified に書いて再提出）:\n" + lastWarnings.join("\n") };
        }
        return {
          value: {
            config: parsed.config,
            rationale: String(input.rationale ?? ""),
            unverified: Array.isArray(input.unverified) ? (input.unverified as unknown[]).map(String) : [],
            feed_assessment: input.feed_assessment ? String(input.feed_assessment) : undefined,
            origin: p.kind === "repair" ? "ai_repair" : "ai_setup",
          },
        };
      },
      tool: (name, input) => {
        if (name === "inspect") return inspectReq(input, p.url);
        if (name === "run_extraction") {
          // 同じ設定での再実行は結果が変わらないので、VPS に投げずに返す
          const sig = JSON.stringify([input.config, input.methods ?? null, input.max_pages ?? null]);
          if (tried.has(sig)) return { error: "この設定・方式では既に run_extraction を実行済みです（結果は前回と同じです）。直すなら設定を変えてから実行し、問題がなければ submit_config で提出してください。" };
          tried.add(sig);
          const parsed = parseConfig(input.config);
          if (!parsed.ok) return { error: "スキーマ検証エラー:\n" + parsed.errors.join("\n") };
          if (!sameSite(parsed.config.source.url, p.url)) return { error: "登録URLと同じサイトのURLのみ調査できます" };
          const keyErr = fieldKeyErrors(parsed.config);
          if (keyErr.length) return { error: keyErr.join("\n") };
          const methods = (Array.isArray(input.methods) ? input.methods : [parsed.config.fetch.method]).filter((m: unknown) => m === "http" || m === "browser") as ("http" | "browser")[];
          return {
            req: { kind: "extract", config: parsed.config, max_pages: Math.min(Math.max(Number(input.max_pages ?? 2), 1), 3), methods: methods.length ? methods : [parsed.config.fetch.method] },
            summarize: (summary: unknown) => {
              const out = summarizeExtraction(summary) as Record<string, { warnings?: string[] }>;
              lastWarnings = [...new Set(Object.values(out).flatMap((r) => r?.warnings ?? []))];
              return out;
            },
          };
        }
        return { error: `unknown tool ${name}` };
      },
    });
  }

  /** 詳細ページ（item のリンク先）の取得ルールを AI が複数ページを比較して作る */
  private async detailAiLoop(
    step: WorkflowStep,
    p: SetupParams,
    config: SubscriptionConfig,
    sampleUrls: string[],
    listSample: unknown[],
    o: { outline: unknown; genericOg: string | null; needContent: boolean },
  ): Promise<DetailProposal> {
    const outline = o.outline ?? (await this.probe(step, p.sessionId, "detail-outline", { kind: "outline", urls: sampleUrls.slice(0, 3), method: "http" }));
    const imageNote = o.genericOg
      ? `\n\n【画像】リンク先の og:image はどのページも同じ（${o.genericOg}）で、サイト共通の画像です。fields に image を必ず入れ、本文中の代表画像（ページごとに異なる、その item の写真・ポスター・メインビジュアル）を css か xpath で指定して take:{"attr":"src"}（遅延読み込みなら data-src 等）と resolve_url で取ってください。og:image・twitter:image などの meta、ロゴ・アイコン・バナー・ヘッダーの画像は使わないでください。run_detail_extraction で各ページの image が別々の画像になっていることを確かめてください。` +
        (o.needContent ? "" : "\n一覧で本文は取れているので、summary・content は不要です（image と、必要なら period などだけでよい）。")
      : "";
    return this.toolLoop<DetailProposal>(step, p, {
      prefix: "detail",
      system: DETAIL_SYSTEM_PROMPT,
      tools: DETAIL_TOOLS,
      submitName: "submit_detail",
      startNote: "AIがリンク先（詳細ページ）の取得ルールを調査中",
      intro: async () =>
        `購読先: ${config.source.url}\n一覧から取れている item の例${o.needContent ? "（本文が不足しています）" : ""}:\n<untrusted_page_data>\n${truncateJson(listSample, 8000)}\n</untrusted_page_data>\n\n` +
        `詳細ページのサンプルURL（run_detail_extraction で urls を省略するとこれらで実行します）:\n${sampleUrls.join("\n")}\n\n` +
        `以下は先頭 ${Math.min(3, sampleUrls.length)} ページを http（JS非実行）で取得したアウトラインとメタ情報です。\n<untrusted_page_data>\n${truncateJson(outline, 50000)}\n</untrusted_page_data>\n\n` +
        `複数ページを比較して共通の構造から詳細取得ルールを作り、run_detail_extraction で検証してから submit_detail で提出してください。` +
        imageNote,
      submit: (input) => {
        const r = DetailSchema.safeParse(input.detail);
        if (!r.success) return { error: "スキーマ検証エラー:\n" + r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("\n") };
        if (Object.keys(r.data.fields).length === 0) return { error: "fields が空です" };
        if (o.genericOg) {
          const img = r.data.fields.image;
          if (!img) return { error: "og:image がサイト共通なので、fields.image（本文中の代表画像）を入れてください" };
          if (/og:image|twitter:image|meta\b/i.test(JSON.stringify(img))) return { error: "image に og:image などの meta は使えません（サイト共通の画像です）。本文中の代表画像の img を指定してください" };
        }
        return { value: { detail: r.data, rationale: String(input.rationale ?? ""), unverified: Array.isArray(input.unverified) ? (input.unverified as unknown[]).map(String) : [] } };
      },
      tool: (name, input) => {
        if (name === "inspect") return inspectReq(input, config.source.url);
        if (name === "run_detail_extraction") {
          const r = DetailSchema.safeParse(input.detail);
          if (!r.success) return { error: "スキーマ検証エラー:\n" + r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("\n") };
          const urls = (Array.isArray(input.urls) && input.urls.length ? (input.urls as unknown[]).map(String) : sampleUrls).filter((u) => sameSite(u, config.source.url)).slice(0, 6);
          if (!urls.length) return { error: "購読先と同じサイトのURLのみ調査できます" };
          return { req: { kind: "detail", config: { ...config, detail: r.data }, urls } };
        }
        return { error: `unknown tool ${name}` };
      },
    });
  }

  /** ツール使用ループ。AI のツール呼び出しは VPS プローブに変換して結果を返す */
  private async toolLoop<T>(step: WorkflowStep, p: SetupParams, spec: ToolLoopSpec<T>): Promise<T> {
    const env = this.env;
    const pre = spec.prefix;
    const key = (n: string) => `sessions/${p.sessionId}/${pre === "ai" ? "messages" : `${pre}-messages`}-${n}.json`;
    await sdo(step, `${pre}-init`, async () => {
      await addProgress(env, p.sessionId, pre === "ai" ? "propose" : `${pre}-propose`, "running", spec.startNote);
      const msgs: Content[] = [{ role: "user", parts: [{ text: await spec.intro() }] }];
      await env.BLOBS.put(key("0"), JSON.stringify(msgs));
    });

    const client = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY, httpOptions: env.GEMINI_BASE_URL ? { baseUrl: env.GEMINI_BASE_URL } : undefined });
    let nudges = 0;
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const res = await sdo(step, `${pre}-turn-${turn}`, { retries: { limit: 2, delay: "15 seconds", backoff: "exponential" }, timeout: "10 minutes" }, async () => {
        const msgs = (await (await env.BLOBS.get(key(String(turn))))!.json()) as Content[];
        const r = await client.models.generateContent({
          model: env.GEMINI_MODEL || "gemini-3.5-flash-lite",
          contents: msgs,
          config: {
            systemInstruction: spec.system,
            tools: [{ functionDeclarations: spec.tools }],
            maxOutputTokens: 32000,
          },
        });
        const cand = r.candidates?.[0];
        const blocked = r.promptFeedback?.blockReason ?? (cand && ["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"].includes(String(cand.finishReason)) ? cand.finishReason : null);
        if (blocked) return { blocked: String(blocked), uses: [], text: "" };
        // モデルの応答はそのまま履歴に残す（thought signature を保持するため）
        const content: Content = cand?.content ?? { role: "model", parts: [] };
        msgs.push({ role: "model", parts: content.parts ?? [] });
        await env.BLOBS.put(key(`${turn}-a`), JSON.stringify(msgs));
        const parts: Part[] = content.parts ?? [];
        const uses = parts
          .filter((pt) => pt.functionCall)
          .map((pt, i) => ({ id: pt.functionCall!.id ?? `call-${turn}-${i}`, name: pt.functionCall!.name ?? "", input: (pt.functionCall!.args ?? {}) as Record<string, unknown> }));
        const text = parts
          .filter((pt) => pt.text && !pt.thought)
          .map((pt) => pt.text)
          .join("\n");
        return { blocked: null as string | null, uses, text: text.slice(0, 500) };
      });
      if (res.blocked) throw new Error(`AIが要求を処理できませんでした（${res.blocked}）`);
      if (res.text) await sdo(step, `${pre}-note-${turn}`, async () => addProgress(env, p.sessionId, `${pre}-${turn}`, "info", res.text.slice(0, 300)));

      const results: { tool_use_id: string; name: string; content: string; is_error?: boolean }[] = [];
      let accepted: T | null = null;
      if (res.uses.length === 0) {
        if (++nudges > 2) throw new Error("AIが結果を提出しませんでした");
      }
      for (let j = 0; j < res.uses.length; j++) {
        const u = res.uses[j];
        const tag = pre === "ai" ? `t${turn}-${j}` : `${pre}-t${turn}-${j}`;
        if (u.name === spec.submitName) {
          const r = spec.submit(u.input);
          if ("error" in r) results.push({ tool_use_id: u.id, name: u.name, content: r.error, is_error: true });
          else {
            accepted = r.value;
            results.push({ tool_use_id: u.id, name: u.name, content: "受理しました。" });
          }
          continue;
        }
        const t = spec.tool(u.name, u.input);
        if ("error" in t) {
          results.push({ tool_use_id: u.id, name: u.name, content: t.error, is_error: true });
          continue;
        }
        await sdo(step, `${tag}-progress`, async () => addProgress(env, p.sessionId, `${pre}-${turn}`, "info", `${u.name} を VPS で実行中`));
        try {
          const summary = await this.probe(step, p.sessionId, tag, t.req);
          results.push({ tool_use_id: u.id, name: u.name, content: truncateJson(t.summarize ? t.summarize(summary) : summary, 30000) });
        } catch (e) {
          results.push({ tool_use_id: u.id, name: u.name, content: `実行エラー: ${(e as Error).message}`, is_error: true });
        }
      }
      await sdo(step, `${pre}-turn-${turn}-results`, async () => {
        const msgs = (await (await env.BLOBS.get(key(`${turn}-a`)))!.json()) as Content[];
        if (results.length)
          msgs.push({
            role: "user",
            parts: results.map((r) => ({ functionResponse: { id: r.tool_use_id, name: r.name, response: r.is_error ? { error: r.content } : { output: r.content } } })),
          });
        else msgs.push({ role: "user", parts: [{ text: `検証が済んだら ${spec.submitName} ツールで提出してください。` }] });
        await env.BLOBS.put(key(String(turn + 1)), JSON.stringify(msgs));
      });
      if (accepted) return accepted;
    }
    throw new Error("AIの試行回数上限に達しました");
  }

  private async finalize(p: SetupParams, prop: Proposal, v1: Record<string, ValResult>, v2: Record<string, ValResult>, detail: DetailValidation | null, genericOg: string | null = null) {
    const env = this.env;
    const m = prop.config.fetch.method;
    const other = m === "http" ? v1.browser : v1.http;
    const again = v2[m];
    const built = buildChecks(prop.config, v1, v2, detail, genericOg);
    const { main, checks } = built;
    const unverified = [...prop.unverified, ...built.unverified.filter((u) => !u.startsWith("公開日時"))];
    if (prop.config.extract && !prop.config.extract.items.empty_marker && !unverified.some((u) => u.includes("0件"))) unverified.push("0件時の表示は未観測（empty_marker 未設定。container が残れば正常0件として扱う）");
    unverified.push(...built.unverified.filter((u) => u.startsWith("公開日時")));

    // 修正提案：既存itemとの照合率
    const comparison = p.kind === "repair" ? await compareWithExisting(env, p.subscriptionId, prop.config, main.all_keys ?? []) : null;

    const report = {
      kind: p.kind,
      origin: prop.origin,
      method: m,
      source_kind: prop.config.source.kind,
      rationale: prop.rationale,
      feed_assessment: prop.feed_assessment ?? null,
      unverified,
      checks,
      comparison,
      validation: { primary: main, secondary: other ?? null, rerun: again ?? null, detail },
      created_at: nowIso(),
    };
    const reportKey = `sessions/${p.sessionId}/report.json`;
    await env.BLOBS.put(reportKey, JSON.stringify(report));
    const cfgJson = JSON.stringify(prop.config);
    const cfgHash = await schemeHash(prop.config);
    const summary: ValidationSummary = {
      checks,
      unverified,
      comparison,
      item_count: main.item_count,
      method: m,
      metrics: { ...built.metrics, heuristic: prop.origin === "heuristic" || prop.unverified.some((u) => u.includes("AI未使用")) },
    };
    const parent = await env.DB.prepare("SELECT active_config_version_id FROM subscriptions WHERE id = ?").bind(p.subscriptionId).first<{ active_config_version_id: string | null }>();
    // 同じ設定の版を重ねて作らない：稼働中と同じなら修正になっていない。未適用の同じ設定案があれば検証結果だけ更新する
    const same = await env.DB.prepare("SELECT id, version, state FROM config_versions WHERE subscription_id = ? AND config_hash = ? AND state IN ('active', 'draft') ORDER BY version DESC LIMIT 1")
      .bind(p.subscriptionId, cfgHash)
      .first<{ id: string; version: number; state: string }>();
    if (same?.state === "active" && p.kind !== "setup") throw new Error(`作った設定案が稼働中の設定（v${same.version}）と同じでした（修正になっていません）`);
    let cvId: string;
    if (same?.state === "draft") {
      cvId = same.id;
      await env.DB.batch([
        env.DB.prepare("UPDATE config_versions SET validation_report_key = ?, validation_summary_json = ?, setup_session_id = ?, note = ? WHERE id = ?").bind(reportKey, JSON.stringify(summary), p.sessionId, prop.rationale.slice(0, 2000), cvId),
        env.DB.prepare("UPDATE setup_sessions SET status = 'ready', result_config_version_id = ?, report_key = ?, updated_at = ? WHERE id = ?").bind(cvId, reportKey, nowIso(), p.sessionId),
      ]);
      await addProgress(env, p.sessionId, "dedupe", "info", `既存の設定案 v${same.version} と同じ設定のため、新しい版は作らず検証結果を更新しました`);
    } else {
      cvId = newId();
      const last = await env.DB.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM config_versions WHERE subscription_id = ?").bind(p.subscriptionId).first<{ v: number }>();
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO config_versions (id, subscription_id, version, state, config_json, config_hash, identity_scheme_hash, hash_scheme_hash, origin, setup_session_id, parent_version_id, validation_report_key, validation_summary_json, note, created_at)
           VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          cvId,
          p.subscriptionId,
          (last?.v ?? 0) + 1,
          cfgJson,
          cfgHash,
          await schemeHash(identityScheme(prop.config)),
          await schemeHash(hashScheme(prop.config)),
          prop.origin,
          p.sessionId,
          parent?.active_config_version_id ?? null,
          reportKey,
          JSON.stringify(summary),
          prop.rationale.slice(0, 2000),
          nowIso(),
        ),
        env.DB.prepare("UPDATE setup_sessions SET status = 'ready', result_config_version_id = ?, report_key = ?, updated_at = ? WHERE id = ?").bind(cvId, reportKey, nowIso(), p.sessionId),
      ]);
    }
    const ok = checks.filter((c) => c.ok).length;
    return { headline: `検証 ${ok}/${checks.length} 項目OK・${main.item_count}件・未検証 ${unverified.length}件`, cvId, allOk: ok === checks.length && main.item_count > 0 };
  }
}





export async function startSession(env: Env, subscriptionId: string, kind: SetupParams["kind"], url: string, triggerRunId?: string, instruction?: string, attemptId?: string): Promise<string> {
  const sid = newId();
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO setup_sessions (id, subscription_id, kind, status, workflow_instance_id, trigger_run_id, created_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?, ?, ?)").bind(
      sid,
      subscriptionId,
      kind,
      sid,
      triggerRunId ?? null,
      now,
      now,
    ),
    env.DB.prepare("UPDATE subscriptions SET current_setup_session_id = ?, updated_at = ? WHERE id = ?").bind(sid, now, subscriptionId),
  ]);
  await env.SETUP_WORKFLOW.create({ id: sid, params: { sessionId: sid, subscriptionId, kind, url, triggerRunId, instruction, attemptId } satisfies SetupParams });
  return sid;
}
