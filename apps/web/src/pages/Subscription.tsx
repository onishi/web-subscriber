import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, fmtRelative, fmtTime, RUN_LABEL, CHANGE_LABEL, END_LABEL, TRIGGER_LABEL, AUTOFIX_LABEL, AUTOFIX_CLASS, AUTOFIX_KIND_LABEL } from "../api.js";
import { useApi } from "../hooks.js";
import { HealthBadge, methodLabel } from "./Subscriptions.js";
import { ItemList } from "./Items.js";
import { SetMembership } from "./Sets.js";

export function RunsTable({ subId }: { subId: string }) {
  const { data } = useApi<{ runs: any[] }>(`/subscriptions/${subId}/runs`, { pollMs: 10000 });
  return (
    <div className="table-wrap">
      <table className="small">
        <thead>
          <tr>
            <th>開始</th>
            <th>種別</th>
            <th>設定</th>
            <th>実行状態</th>
            <th>HTTP</th>
            <th>抽出</th>
            <th>変更</th>
            <th>新規/更新/確認</th>
            <th>ページ/操作</th>
            <th>終了理由</th>
            <th>エラー</th>
          </tr>
        </thead>
        <tbody>
          {data?.runs.map((r) => (
            <tr key={r.id}>
              <td>
                <Link to={`/runs/${r.id}`}>{fmtTime(r.started_at ?? r.queued_at)}</Link>
              </td>
              <td>{TRIGGER_LABEL[r.trigger] ?? r.trigger}</td>
              <td>v{r.config_version}</td>
              <td>
                <span className={`badge ${r.run_status === "completed" ? "ok" : r.run_status === "failed" ? "err" : r.run_status === "partial" ? "warn" : ""}`}>{RUN_LABEL[r.run_status] ?? r.run_status}</span>
              </td>
              <td>{r.first_http_status ?? (r.finished_at ? "未取得" : "")}</td>
              <td>{r.extract_status ?? ""}</td>
              <td>
                {r.change_status && <span className={`badge ${r.change_status === "changed" ? "accent" : r.change_status === "unknown" ? "warn" : ""}`}>{CHANGE_LABEL[r.change_status]}</span>}
                {!!r.baseline_incomplete && <div className="warn small">基準データ未完成</div>}
                {!!r.rebaseline && <div className="muted small">再基準化</div>}
              </td>
              <td>
                {r.new_items}/{r.updated_items}/{r.seen_items}
              </td>
              <td>
                {r.pages_fetched}/{r.actions_performed}
              </td>
              <td>{r.end_reason ? END_LABEL[r.end_reason] ?? r.end_reason : ""}</td>
              <td className="error">{r.error_stage ? `[${r.error_stage}] ${r.error_detail ?? ""}` : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** 表示名：ソースのタイトル（channel.title）はそのまま残し、画面上の名前だけ差し替える */
function DisplayTitle({ sub, original, reload }: { sub: any; original: string | null; reload: () => Promise<unknown> }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const save = async (display_title: string | null) => {
    try {
      await api(`/subscriptions/${sub.id}`, { method: "PATCH", json: { display_title } });
      setEditing(false);
      void reload();
    } catch (e) {
      alert((e as Error).message);
    }
  };
  if (editing)
    return (
      <form
        className="row display-title-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save(value);
        }}
      >
        <input type="text" autoFocus value={value} maxLength={120} placeholder={original ?? sub.input_url} onChange={(e) => setValue(e.target.value)} />
        <button type="submit" className="primary">保存</button>
        <button type="button" onClick={() => setEditing(false)}>キャンセル</button>
      </form>
    );
  return (
    <div className="display-title">
      <h2>
        {sub.display_title || original || sub.input_url}
        <button
          type="button"
          className="link small"
          title="表示名を設定"
          onClick={() => {
            setValue(sub.display_title ?? original ?? "");
            setEditing(true);
          }}
        >
          ✎ 表示名
        </button>
      </h2>
      {sub.display_title && (
        <div className="small muted">
          元のタイトル：{original ?? "（未取得）"}
          <button type="button" className="link small" onClick={() => void save(null)}>
            元に戻す
          </button>
        </div>
      )}
    </div>
  );
}

export function SubscriptionPage() {
  const { id } = useParams();
  const { data, reload } = useApi<any>(`/subscriptions/${id}`, { pollMs: 10000 });
  const [tab, setTab] = useState("items");
  // 「AIで設定を見直す」の指示（null は閉じている）
  const [review, setReview] = useState<string | null>(null);
  if (!data) return <p className="muted">読み込み中…</p>;
  const s = data.subscription;
  const cfg = data.active_config?.config;
  const drafts = data.versions.filter((v: any) => v.state === "draft");
  return (
    <div>
      <div className="row">
        {data.channel?.logo?.url && <img className="logo" src={data.channel.logo.url} alt="" referrerPolicy="no-referrer" onError={(e) => (e.currentTarget.style.display = "none")} />}
        <DisplayTitle sub={s} original={data.channel?.title?.value ?? null} reload={reload} />
        <span className="spacer" />
        {s.status === "active" && (
          <button
            disabled={!!data.active_job}
            onClick={async () => {
              await api(`/subscriptions/${s.id}/crawl`, { method: "POST" }).catch((e) => alert(e.message));
              void reload();
            }}
          >
            {data.active_job ? "実行待ち/中…" : "今すぐ取得"}
          </button>
        )}
        {(s.status === "active" || s.status === "paused") && (
          <button
            onClick={async () => {
              await api(`/subscriptions/${s.id}`, { method: "PATCH", json: { status: s.status === "active" ? "paused" : "active" } });
              void reload();
            }}
          >
            {s.status === "active" ? "一時停止" : "再開"}
          </button>
        )}
        <button onClick={() => setReview(review === null ? "" : null)}>AIで設定を見直す</button>
        {s.active_config_version_id && (
          <button
            title="一覧に本文がないとき、リンク先の複数ページを AI が比較して取得ルールを作ります"
            onClick={async () => {
              try {
                const r = await api<any>(`/subscriptions/${s.id}/detail-setup`, { method: "POST" });
                location.href = `/setup/${r.setup_session_id}`;
              } catch (e) {
                alert((e as Error).message);
              }
            }}
          >
            {cfg?.detail ? "リンク先の取得ルールを作り直す" : "リンク先から本文を取得（AI）"}
          </button>
        )}
      </div>
      {review !== null && (
        <form
          className="panel review-box"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const r = await api<any>(`/subscriptions/${s.id}/repair`, { method: "POST", json: review.trim() ? { instruction: review.trim() } : {} });
              location.href = `/setup/${r.setup_session_id}`;
            } catch (e) {
              alert((e as Error).message);
            }
          }}
        >
          <label className="small">
            AI への指示（任意）
            <textarea
              rows={2}
              maxLength={1000}
              value={review}
              placeholder="例：RSS には開催中の展覧会が載っていないので、一覧ページ（HTML）から取るようにして"
              onChange={(e) => setReview(e.target.value)}
            />
          </label>
          <p className="small muted" style={{ margin: "4px 0 8px" }}>
            指示を書くと、登録した URL から調べ直して設定案を作ります（取得元の切り替えもできます）。空のままなら、今の設定の壊れた部分を直します。設定案は確認してから保存します。
          </p>
          <div className="row">
            <button className="primary">見直しを開始</button>
            <button type="button" onClick={() => setReview(null)}>
              やめる
            </button>
          </div>
        </form>
      )}
      <div className="panel">
        <div className="kv small">
          <div>URL</div>
          <div className="mono">{s.input_url}</div>
          <div>状態</div>
          <div className="row">
            <span className="badge">{s.status === "active" ? "稼働中" : s.status === "paused" ? "一時停止" : s.status === "setup" ? "設定中" : s.status}</span>
            {s.status !== "setup" && <HealthBadge health={s.health} detail={s.health_detail} />}
            {s.health_detail && <span className="muted">{s.health_detail}</span>}
          </div>
          <div>現在の取得方式</div>
          <div>
            {cfg ? `${methodLabel(cfg.source.kind, cfg.fetch.method)}（設定 v${data.active_config.version}）` : "未設定"}
            {cfg?.detail && <span className="muted">・リンク先から {Object.keys(cfg.detail.fields).join(", ")} を取得</span>}
          </div>
          <div>最終試行</div>
          <div>{fmtTime(s.last_attempt_at)}</div>
          <div>最終成功</div>
          <div>{fmtTime(s.last_success_at)}</div>
          <div>最終更新検知</div>
          <div>{fmtTime(s.last_change_at)}</div>
          <div>次回予定</div>
          <div>{s.status === "active" ? `${fmtTime(s.next_run_at)}（${fmtRelative(s.next_run_at)}）` : "—"}</div>
          <div>セット</div>
          <div>
            <SetMembership subscriptionId={s.id} setIds={data.set_ids ?? []} onChange={() => void reload()} />
            <FieldStatus rows={data.field_status ?? []} reload={reload} />
          </div>
          <div>item 画像</div>
          <div className="row">
            <select
              value={s.item_image_mode ?? ""}
              onChange={async (e) => {
                await api(`/subscriptions/${s.id}`, { method: "PATCH", json: { item_image_mode: e.target.value || null } });
                void reload();
              }}
            >
              <option value="">自動判定（次回の取得で試行）</option>
              <option value="og_image">リンク先の og:image を取得する</option>
              <option value="off">取得しない</option>
            </select>
            <span className="muted">配信元に画像の指定がない item だけ、リンク先を確認します</span>
          </div>
          <div>基準データ</div>
          <div>{s.baseline_status === "complete" ? "作成済み" : s.baseline_status === "partial" ? "未完成（初回巡回が途中で終了）" : "未作成"}</div>
        </div>
        {data.current_session && data.current_session.status !== "failed" && data.current_session.status !== "done" && (
          <p className="small">
            {data.current_session.kind === "repair" ? "修正提案" : data.current_session.kind === "autofix" ? "自動修復" : "AI設定"}：<Link to={`/setup/${data.current_session.id}`}>{data.current_session.status === "running" ? "実行中" : "結果を確認"}</Link>
          </p>
        )}
        {drafts.length > 0 && (
          <p className="small">
            <span className="badge warn">未適用の設定案</span>{" "}
            {drafts.map((v: any) => (
              <Link key={v.id} to={`/configs/${v.id}`} style={{ marginRight: 8 }}>
                v{v.version}（{v.origin}）
              </Link>
            ))}
            抽出エラーの修正案は、検証で安全と判断できたものだけ自動で適用されます（それ以外は確認してから有効化してください）。
          </p>
        )}
        <AutofixLatest attempts={data.autofix_attempts ?? []} health={s.health} />
      </div>
      <div className="tabs">
        {[
          ["items", "item"],
          ["runs", "クロール履歴"],
          ["config", "設定"],
          ["autofix", "自動修復"],
        ].map(([k, l]) => (
          <button key={k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
            {l}
          </button>
        ))}
      </div>
      {tab === "items" && <ItemList subscriptionId={s.id} showViewTabs />}
      {tab === "runs" && <RunsTable subId={s.id} />}
      {tab === "autofix" && <AutofixTable attempts={data.autofix_attempts ?? []} />}
      {tab === "config" && (
        <div className="panel table-wrap">
          <table className="small">
            <thead>
              <tr>
                <th>版</th>
                <th>状態</th>
                <th>作成元</th>
                <th>作成</th>
                <th>有効化</th>
                <th>メモ</th>
              </tr>
            </thead>
            <tbody>
              {data.versions.map((v: any) => (
                <tr key={v.id}>
                  <td>
                    <Link to={`/configs/${v.id}`}>v{v.version}</Link>
                  </td>
                  <td>
                    <span className={`badge ${v.state === "active" ? "ok" : v.state === "draft" ? "warn" : ""}`}>{v.state}</span>
                  </td>
                  <td>{v.origin}</td>
                  <td>{fmtTime(v.created_at)}</td>
                  <td>{fmtTime(v.activated_at)}</td>
                  <td className="muted">{(v.note ?? "").slice(0, 120)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

type FieldStatusRow = { set_id: string; set_name: string; field_count: number; total: number; done: number; errors: number; with_values: number; last_error: string | null; last_at: string | null; ai: boolean };

/** 入っているセットごとの、カスタムフィールドの抽出状況（ページの自動更新で進み具合が変わる） */
function FieldStatus({ rows, reload }: { rows: FieldStatusRow[]; reload: () => Promise<unknown> }) {
  const [started, setStarted] = useState<string | null>(null);
  if (!rows.length) return null;
  return (
    <ul className="field-status small">
      {rows.map((r) => {
        const pending = r.total - r.done - r.errors;
        const state = r.field_count === 0 ? "none" : pending > 0 ? "running" : r.errors > 0 ? "error" : "ok";
        return (
          <li key={r.set_id} className="row">
            <Link to={`/sets/${r.set_id}`}>{r.set_name}</Link>
            {state === "none" ? (
              <span className="muted">カスタムフィールドなし</span>
            ) : (
              <>
                <span className={`badge ${state === "ok" ? "ok" : state === "error" ? "err" : "warn"}`}>{state === "ok" ? "抽出済み" : state === "error" ? "失敗あり" : "抽出待ち"}</span>
                <span>
                  {r.done} / {r.total} 件
                  {pending > 0 && `・未抽出 ${pending} 件`}
                  {r.errors > 0 && `・失敗 ${r.errors} 件`}
                </span>
                <span className="muted" title="1つ以上のフィールドに値が入った item の数">
                  値あり {r.with_values} 件
                </span>
                {r.done > 0 && r.with_values === 0 && <span className="muted">（本文にフィールドの情報が見つかっていません）</span>}
                {pending > 0 && <span className="muted">5分ごとに少しずつ進みます</span>}
                {r.errors > 0 && r.last_error && (
                  <span className="error" title={r.last_error}>
                    {r.last_error.slice(0, 60)}
                  </span>
                )}
                {r.ai && pending + r.errors > 0 && (
                  <button
                    className="small"
                    disabled={started === r.set_id}
                    onClick={async () => {
                      setStarted(r.set_id);
                      await api(`/sets/${r.set_id}/fields/extract`, { method: "POST" });
                      setTimeout(() => {
                        setStarted(null);
                        void reload();
                      }, 15000);
                    }}
                  >
                    {started === r.set_id ? "抽出中…" : "今すぐ抽出"}
                  </button>
                )}
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** 直近の自動修復：エラーのままなら状態と、人の対応が必要かを示す */
function AutofixLatest({ attempts, health }: { attempts: any[]; health: string }) {
  const a = attempts[0];
  if (!a) return null;
  // 復旧済みで、今は正常なら表示しない（履歴はタブで見られる）
  if (a.status === "recovered" && health === "ok") return null;
  const human = ["not_applied", "needs_human", "rolled_back", "failed"].includes(a.status);
  return (
    <p className="small">
      <span className={`badge ${AUTOFIX_CLASS[a.status] ?? ""}`}>自動修復: {AUTOFIX_LABEL[a.status] ?? a.status}</span> <span className="muted">{fmtTime(a.updated_at)}</span> {a.reason}
      {a.verify_result && <span className="muted">（{a.verify_result}）</span>}
      {human && health !== "ok" && <strong>　人による確認が必要です。</strong>}
    </p>
  );
}

function AutofixTable({ attempts }: { attempts: any[] }) {
  if (!attempts.length) return <p className="muted">自動修復の記録はありません（抽出エラーが続くと自動で修復を試みます）。</p>;
  return (
    <div className="panel table-wrap">
      <table className="small">
        <thead>
          <tr>
            <th>実行</th>
            <th>方法</th>
            <th>結果</th>
            <th>エラーの原因</th>
            <th>判定（修正案ごと）</th>
            <th>適用した理由／しなかった理由</th>
            <th>適用後のクロール</th>
          </tr>
        </thead>
        <tbody>
          {attempts.map((a) => (
            <tr key={a.id}>
              <td>
                {fmtTime(a.created_at)}
                {a.setup_session_id && (
                  <div>
                    <Link to={`/setup/${a.setup_session_id}`}>経過</Link>
                  </div>
                )}
              </td>
              <td>{AUTOFIX_KIND_LABEL[a.kind] ?? a.kind}</td>
              <td>
                <span className={`badge ${AUTOFIX_CLASS[a.status] ?? ""}`}>{AUTOFIX_LABEL[a.status] ?? a.status}</span>
                {a.config_version_id && (
                  <div>
                    <Link to={`/configs/${a.config_version_id}`}>適用した設定</Link>
                  </div>
                )}
              </td>
              <td className="mono">{a.error_detail ?? "—"}</td>
              <td>
                {(a.decision ?? []).map((d: any) => (
                  <div key={d.id}>
                    <Link to={`/configs/${d.id}`}>v{d.version}</Link> {d.eligible ? <span className="badge ok">適用可</span> : <span className="badge warn">不可</span>} 検証 {d.ok_checks}/{d.total_checks}
                    {d.revalidated ? "（再検証）" : ""}
                    {!d.eligible && <span className="muted">：{d.reasons.join(" / ")}</span>}
                  </div>
                ))}
              </td>
              <td>{a.reason ?? "—"}</td>
              <td>
                {a.verify_result ?? "—"}
                {a.status === "rolled_back" && <div className="badge err">ロールバック済み</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
