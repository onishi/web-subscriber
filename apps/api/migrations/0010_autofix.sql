-- 自動修復の試行記録（抽出エラー → 修正案 → 判定 → 自動適用 → 適用後のクロールで確認）
CREATE TABLE autofix_attempts (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  kind TEXT NOT NULL,                  -- ai（AI で修正案を作る）| reuse（検証済みの修正案を再検証して使う）| none（試行しない）
  status TEXT NOT NULL,                -- running | applied | recovered | rolled_back | not_applied | needs_human | failed
  trigger_run_id TEXT,
  error_signature TEXT,                -- 原因の識別（数字を除いたエラー内容）
  error_detail TEXT,
  setup_session_id TEXT,
  config_version_id TEXT,              -- 自動適用した版
  config_hash TEXT,                    -- 自動適用した設定（ロールバックしたら同じ設定は再適用しない）
  previous_config_version_id TEXT,     -- 適用前に稼働していた版（ロールバック先）
  decision_json TEXT,                  -- 修正案ごとの判定（版・適用可否・理由）
  reason TEXT,                         -- 適用した理由／しなかった理由
  verify_run_id TEXT,                  -- 適用後の確認クロール
  verify_result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX autofix_attempts_sub ON autofix_attempts(subscription_id, created_at DESC);
