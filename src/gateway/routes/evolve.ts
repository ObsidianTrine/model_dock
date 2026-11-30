import { bi, t } from '../../util/i18n.js'
import { AdminCtx, jsonRequestBody, sendError } from '../admin-shared.js'
import { approveEvolveProposal, listEvolutionProposals, rejectEvolveProposal, type EvolutionProposal } from '../../evolve/review.js'
import { ctxPendingConfirmSweep, ctxPendingConfirmTake } from '../probe/ctxgate.js'

/** 元数据进化端点（model-meta-evolution 任务 6）：差异提案的审阅面。鉴权走 handleAdmin 的 admin 门
 *  （路由表分派即已过门）；固化/拒绝语义全部在 src/evolve/review.ts（与 CLI 任务 5 同一函数，
 *  design §2.1「两端只是视图」），本文件只做 HTTP 包装与审计留痕。 */

/** POST /evolve/approve|reject 的公共体：读 id → 调同一固化/拒绝函数 → 审计 + 应答。 */
async function hEvolveDecision(c: AdminCtx, op: 'approve' | 'reject'): Promise<void> {
  const { req, res, audit } = c
  const b = await jsonRequestBody(req)
  const id = typeof b.id === 'string' ? b.id.trim() : ''
  if (!id) {
    return sendError(res, 400, t('缺少提案 id', 'Missing proposal id'), t('示例：{"id":"<提案文件名（不含 .json）>"}', 'Example: {"id":"<proposal file name without .json>"}'))
  }
  let p: EvolutionProposal
  try {
    p = (op === 'approve' ? await approveEvolveProposal(id) : await rejectEvolveProposal(id)).proposal
  } catch (e) {
    const err = e as Error & { cause?: unknown }
    if (err.cause === 'not_found') {
      return sendError(res, 404, err.message, t('GET /_modeldock/evolve/proposals 的 proposals[].id 为可用值', 'proposals[].id in GET /_modeldock/evolve/proposals lists the valid ids'))
    }
    return sendError(res, 400, err.message)
  }
  audit(
    op === 'approve' ? bi('元数据提案已批准', 'Metadata proposal approved') : bi('元数据提案已拒绝', 'Metadata proposal rejected'),
    p.id,
    bi('{provider}/{model} · {field}', '{provider}/{model} · {field}', { provider: p.provider, model: p.model, field: p.field })
  )
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, proposal: p }))
}

/** POST /_modeldock/evolve/approve：固化提案（settle 类写 L4 沉淀层 model-meta.json）并使提案离队。 */
export async function hEvolveApprove(c: AdminCtx): Promise<void> {
  return hEvolveDecision(c, 'approve')
}

/** POST /_modeldock/evolve/reject：提案入拒绝记忆（同 (字段,旧值,新值) 永不再提）并使提案离队。 */
export async function hEvolveReject(c: AdminCtx): Promise<void> {
  return hEvolveDecision(c, 'reject')
}

/** GET /_modeldock/evolve/proposals：未决提案清单 + 模式读数 + 待确认单（admin 门内只读）。
 *  mode：'off'（enabled=false，proposals 恒空——检测器未跑，面板显示引导文案）/ 'confirm'
 *  （缺省：确认模式，pendings 为 ctx 待确认花费单）/ 'auto'（enabled=true 全自动）。 */
export async function hEvolveProposals(c: AdminCtx): Promise<void> {
  const { rt, res } = c
  const raw = rt.config.evolve?.enabled
  const mode = raw === false ? 'off' : raw === true ? 'auto' : 'confirm'
  // 读面顺带清扫过期票（review 2026-11-30 P1）：过期单批准必 404，渲染出来是死按钮；
  // scheduler 每日 tick 另有兜底（长期无人打开面板的场景）
  ctxPendingConfirmSweep(rt)
  const pendings = mode === 'confirm' ? [...(rt.ctxPendingConfirms?.entries() ?? [])].map(([id, e]) => ({ id, ...e })) : []
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, mode, enabled: mode !== 'off', pendings, proposals: listEvolutionProposals() }))
  return
}

/** POST /_modeldock/evolve/confirm：用户确认待确认花费单（admin 门内写路径，审计留痕）。
 *  确认后 30 分钟内该 (provider, model) 的 ctx 垫包放行（单次运行，含降档重试）。 */
export async function hEvolveConfirm(c: AdminCtx): Promise<void> {
  const { rt, req, res, audit } = c
  const b = await jsonRequestBody(req)
  const id = typeof b.id === 'string' ? b.id.trim() : ''
  if (!id) {
    return sendError(res, 400, t('缺少待确认单 id', 'Missing pending-confirm id'), t('GET /_modeldock/evolve/proposals 的 pendings[].id 为可用值', 'pendings[].id in GET /_modeldock/evolve/proposals lists the valid ids'))
  }
  const taken = ctxPendingConfirmTake(rt, id)
  if (!taken) {
    return sendError(res, 404, t('待确认单不存在或已过期（30 分钟有效）', 'Pending-confirm does not exist or has expired (valid for 30 minutes)'), t('重跑一次探测会生成新的待确认单', 'Rerun the probe to create a fresh pending-confirm'))
  }
  audit(
    bi('垫包探测已确认', 'Padded probe confirmed'),
    `${taken.provider}/${taken.model}`,
    bi('预估 {n} tokens，30 分钟内放行', '~{n} tokens estimated; released for 30 minutes', { n: taken.estimate })
  )
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, provider: taken.provider, model: taken.model, estimate: taken.estimate }))
  return
}

/** POST /_modeldock/evolve/sweep-pendings：清理过期待确认单（admin 门内维护动作；返回清理数）。 */
export async function hEvolveSweepPendings(c: AdminCtx): Promise<void> {
  const { rt, res } = c
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, swept: ctxPendingConfirmSweep(rt) }))
  return
}
