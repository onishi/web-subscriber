import type { Env } from "./env.js";
import { nowIso } from "./env.js";
import type { CompleteHooks } from "./ingest.js";
import type { SubRow } from "./jobs.js";
import { startSession, addProgress } from "./ai/setup.js";
import { triggerAutofix, verifyAutofix } from "./autofix.js";

/** プローブ完了を、待っている Workflow に通知 */
export async function notifyProbe(env: Env, probeId: string) {
  const p = await env.DB.prepare("SELECT session_id FROM probes WHERE id = ?").bind(probeId).first<{ session_id: string | null }>();
  if (!p?.session_id || p.session_id.startsWith("cv:")) return;
  try {
    const inst = await env.SETUP_WORKFLOW.get(p.session_id);
    await inst.sendEvent({ type: `probe-${probeId}`, payload: { probeId } });
  } catch (e) {
    console.warn("sendEvent failed", probeId, String(e));
  }
}

export async function markProbeFailed(env: Env, probeId: string, err: string) {
  await env.DB.prepare("UPDATE probes SET status = 'error', error = ?, finished_at = ? WHERE id = ? AND status NOT IN ('ok','error')").bind(err, nowIso(), probeId).run();
  await notifyProbe(env, probeId);
}

export function completeHooks(env: Env): CompleteHooks {
  return {
    // 抽出の連続失敗：自動修復。検証済みの修正案があれば AI を使わずに再検証して適用し、
    // なければ AI に修正案を作らせる（回数・間隔に上限）。安全と判断できない案は適用せず人の確認に回す
    async onExtractFailure(sub: SubRow, runId: string, errorDetail: string | null) {
      await triggerAutofix(env, sub, runId, errorDetail, async (kind, url, attemptId, note) => {
        const sid = await startSession(env, sub.id, kind, url, runId, undefined, attemptId);
        await addProgress(env, sid, "trigger", "info", note);
        return sid;
      });
    },
    async onRunFinalized(sub: SubRow, r) {
      await verifyAutofix(env, sub.id, r);
    },
  };
}
