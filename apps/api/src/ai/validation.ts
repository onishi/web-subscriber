// 設定案の検証結果（VPS のプローブ結果）から検証項目を組み立てる。AI 設定・修正提案・自動修復の再検証で共通
import type { SubscriptionConfig } from "@ws/shared";
import { titleWarnings } from "./quality";

export interface ValResult {
  outcome: { traversal: string; end_reason: string; extract_status: string; error_detail: string | null };
  pages: unknown[];
  item_count: number;
  valid_items: number;
  identity_missing: number;
  identity_unique: boolean;
  field_fill: Record<string, number>;
  items: unknown[];
  all_keys: string[];
}

export interface DetailValidation {
  method: string;
  page_count: number;
  ok_pages: number;
  field_fill: Record<string, number>;
  pages: { url: string; ok: boolean; http_status?: number | null; error?: string; values?: unknown; failures?: unknown }[];
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/** 自動修復の判定に使う数値（validation_summary_json.metrics） */
export interface ValidationMetrics {
  valid_items: number;
  identity_missing: number;
  identity_unique: boolean;
  stable: boolean;
  list_fill: Record<string, number>;
  detail: { ok_pages: number; page_count: number; field_fill: Record<string, number> } | null;
  generic_og: string | null;
  /** AI を使わない自動推定の設定案 */
  heuristic: boolean;
}

export interface ValidationSummary {
  checks: Check[];
  unverified: string[];
  comparison: { candidate_items: number; matched_existing: number; would_be_new: number } | null;
  item_count: number;
  method: string;
  metrics?: ValidationMetrics;
  /** 自動修復で現在のページに対して再検証した日時 */
  revalidated_at?: string;
}

/** 一覧の item に本文がない：content が無く、summary も無いか短い */
export function lacksContent(v: ValResult): boolean {
  if (v.item_count === 0 || (v.field_fill.content ?? 0) > 0) return false;
  if ((v.field_fill.summary ?? 0) < 0.5) return true;
  const items = v.items as { summary?: string }[];
  const lens = items.map((i) => (i.summary ?? "").length);
  return lens.reduce((a, b) => a + b, 0) / (lens.length || 1) < 60;
}

export function sameSite(a: string, b: string): boolean {
  try {
    const ha = new URL(a).hostname.replace(/^www\./, "");
    const hb = new URL(b).hostname.replace(/^www\./, "");
    return ha === hb || ha.endsWith("." + hb) || hb.endsWith("." + ha);
  } catch {
    return false;
  }
}

/** 詳細ページのサンプル：一覧の閲覧URLのうち購読先と同じサイトのもの */
export function sampleDetailUrls(v: ValResult, siteUrl: string): string[] {
  const urls = (v.items as { link?: string }[]).map((i) => i.link).filter((u): u is string => !!u && /^https?:\/\//.test(u) && sameSite(u, siteUrl));
  return [...new Set(urls)].slice(0, 6);
}

/** 検証項目を組み立てる。main は採用方式での1回目、again は2回目（安定性）、other はもう一方の方式 */
export function buildChecks(
  config: SubscriptionConfig,
  v1: Record<string, ValResult | { error: string }>,
  v2: Record<string, ValResult | { error: string }>,
  detail: DetailValidation | null,
  genericOg: string | null,
): { main: ValResult; checks: Check[]; unverified: string[]; metrics: Omit<ValidationMetrics, "heuristic"> } {
  const m = config.fetch.method;
  const main = v1[m];
  const again = v2[m];
  const other = m === "http" ? v1.browser : v1.http;
  const unverified: string[] = [];
  const checks: Check[] = [];
  if (!main || "error" in main) throw new Error(`検証実行に失敗: ${(main as { error?: string })?.error ?? "no result"}`);
  checks.push({ name: "取得・抽出", ok: main.outcome.extract_status === "success", detail: `${main.outcome.traversal} / ${main.outcome.end_reason}${main.outcome.error_detail ? " / " + main.outcome.error_detail : ""}` });
  checks.push({ name: "item件数", ok: main.item_count > 0, detail: `${main.item_count}件（有効 ${main.valid_items}）` });
  checks.push({ name: "識別キー", ok: main.identity_unique && main.identity_missing === 0, detail: main.identity_unique ? `一意（欠落 ${main.identity_missing}）` : "重複あり" });
  const sameKeys = !!again && !("error" in again) && JSON.stringify([...(again.all_keys ?? [])].sort()) === JSON.stringify([...(main.all_keys ?? [])].sort());
  checks.push({ name: "再実行での安定性", ok: sameKeys, detail: sameKeys ? "2回の実行で同じitem集合" : "2回の実行でitem集合が異なる" });
  if (other && !("error" in other)) {
    checks.push({ name: `${m === "http" ? "browser" : "http"}方式との比較`, ok: true, detail: `${m}: ${main.item_count}件 / ${m === "http" ? "browser" : "http"}: ${other.item_count}件（${other.outcome.extract_status}）` });
  }
  if (config.paging.mode !== "none") {
    const pages = main.pages.length;
    if (!["no_next", "next_disabled", "max_items"].includes(main.outcome.end_reason)) unverified.push(`最終ページまでは未到達（検証は${pages}ページで打ち切り）`);
  }
  if (detail) {
    const rate = detail.page_count ? detail.ok_pages / detail.page_count : 0;
    checks.push({ name: "詳細ページの取得", ok: rate >= 0.8, detail: `${detail.ok_pages}/${detail.page_count} ページで取得` });
    const fill = Object.entries(detail.field_fill);
    // 本文を補うためのルールなら summary / content、画像のためだけのルール（一覧で本文が取れている）なら image が取れていればよい
    const imageOnly = !!genericOg && !lacksContent(main);
    checks.push({
      name: "詳細ページのフィールド",
      ok: fill.some(([k, v]) => (k === "summary" || k === "content" || (imageOnly && k === "image")) && v >= 0.8),
      detail: fill.map(([k, v]) => `${k} ${Math.round(v * 100)}%`).join(" / "),
    });
  }
  if (genericOg) {
    // サイト共通の og:image の代わりに、詳細ページの代表画像がページごとに取れているか
    // 詳細ページの値：標準外のフィールド（image など）は extracted の下に入る
    const imgOf = (x: unknown) => {
      const v = x as { image?: unknown; extracted?: { image?: unknown } } | undefined;
      const i = v?.extracted?.image ?? v?.image;
      return typeof i === "string" ? i : Array.isArray(i) ? String(i[0] ?? "") : "";
    };
    const imgs = (detail?.pages ?? []).map((x) => imgOf(x.values)).filter(Boolean);
    const distinct = new Set(imgs.filter((u) => u !== genericOg)).size;
    checks.push({ name: "画像", ok: !!detail && imgs.length >= Math.ceil(detail.page_count * 0.8) && distinct >= Math.min(2, imgs.length), detail: `og:image がサイト共通（${genericOg}）。詳細ページの代表画像 ${imgs.length}/${detail?.page_count ?? 0} ページ・異なる画像 ${distinct} 種` });
  }
  const tw = titleWarnings(main.items as { title?: unknown }[]);
  checks.push({ name: "タイトル", ok: tw.length === 0, detail: tw.length ? tw.map((w) => w.split("。")[0]).join(" / ") : "見出しらしいタイトルが取れている" });
  const ff = main.field_fill;
  if (ff && ff.published_at < 0.5) unverified.push(`公開日時を取得できたitemは ${Math.round(ff.published_at * 100)}%`);
  return {
    main,
    checks,
    unverified,
    metrics: {
      valid_items: main.valid_items,
      identity_missing: main.identity_missing,
      identity_unique: main.identity_unique,
      stable: sameKeys,
      list_fill: main.field_fill ?? {},
      detail: detail ? { ok_pages: detail.ok_pages, page_count: detail.page_count, field_fill: detail.field_fill } : null,
      generic_og: genericOg,
    },
  };
}
