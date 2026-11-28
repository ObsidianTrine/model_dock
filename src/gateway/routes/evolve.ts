import { bi, t } from '../../util/i18n.js'
import { AdminCtx, jsonRequestBody, sendError } from '../admin-shared.js'
import { approveEvolveProposal, listEvolutionProposals, rejectEvolveProposal, type EvolutionProposal } from '../../evolve/review.js'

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

/** GET /_modeldock/evolve/proposals：未决提案清单 + 总闸读数（admin 门内只读）。enabled=false 时
 *  proposals 恒为空（检测器未跑），面板据 enabled 显示引导文案而非空态。 */
export async function hEvolveProposals(c: AdminCtx): Promise<void> {
  const { rt, res } = c
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true, enabled: rt.config.evolve?.enabled === true, proposals: listEvolutionProposals() }))
  return
}
