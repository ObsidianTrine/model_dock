import { confirm } from '@inquirer/prompts'
import { c, t } from '../util/index.js'
import { getSecret, setSecret, defaultStore } from '../config/secrets.js'
import { mutateConfig, loadConfig } from '../config/store.js'
import { DEFAULT_UPDATE_REPO } from '../config/types.js'
import { checkUpdate, cleanUpdateRemnants, runUpdate } from '../update/run.js'
import { runRestore } from '../update/rollback.js'
import { acquireUpdateLock } from '../update/lock.js'

/** PAT 在 secrets 里的固定 id（key_ref 存 config.toml [update].token_ref） */
export const UPDATE_TOKEN_SECRET_ID = 'update-token'

/** modeldock update：检查 → 确认 → 下载校验 → 替换 → 重启（实施基准 docs/design/design-auto-update.md §5.6）。
 *  匿名更新/PAT 取舍口径见 config UpdateConfig.token_ref 注（types.ts） */
export async function cmdUpdate(opts: { check?: boolean; yes?: boolean; token?: string; clean?: boolean; json?: boolean; restore?: boolean }): Promise<void> {
  // 互斥收口（review 2026-12-14 P3）：--clean/--restore/--check 此前按实现序 hard-return 静默吞掉
  // 后者——`update --check --restore` 会直接执行还原（--yes 下连确认栅栏都没有）
  const excl = [opts.clean && '--clean', opts.restore && '--restore', opts.check && '--check'].filter(Boolean) as string[]
  if (excl.length > 1) {
    console.error(c.red(t('✗ {flags} 不能同时使用，请只选一个动作', '✗ {flags} cannot be combined; pick one action', { flags: excl.join(' / ') })))
    process.exitCode = 1
    return
  }
  // --clean 纯本地清理，不需要令牌与网络；但必须持更新锁——恰逢另一 update 在 rename dance
  // （旧 exe 已改名 .old、新 exe 未落位）或 mac 回滚窗口时，裸删 .old 会让失败回滚无从执行
  if (opts.clean) {
    const release = await acquireUpdateLock()
    try {
      await cleanUpdateRemnants(process.execPath)
    } finally {
      release()
    }
    return
  }

  // --restore 纯本地对换（零下载），同样不需要令牌与网络；锁由 runRestore 自持
  if (opts.restore) {
    const confirmFn = opts.yes ? async () => true : (message: string) => confirm({ message })
    try {
      await runRestore({ yes: opts.yes === true, confirm: confirmFn })
    } catch (e) {
      // 与更新链同款收尾：exitCode 语义 + UpdateError hint 两行式
      const err = e as Error & { hint?: string }
      console.error(c.red(`✗ ${err.message}`))
      if (err.hint) console.error(c.yellow(t('提示: {h}', 'Hint: {h}', { h: err.hint })))
      process.exitCode = 1
    }
    return
  }

  const cfg = await loadConfig()

  // --token：先存令牌（secrets.json / keychain，config 只存引用），随后直接用
  let token: string | null = null
  if (opts.token) {
    const backend = cfg.security?.store ?? (await defaultStore())
    const ref = await setSecret(UPDATE_TOKEN_SECRET_ID, opts.token, backend)
    await mutateConfig((c2) => {
      c2.update = { ...c2.update, token_ref: ref }
    })
    token = opts.token
    console.log(c.green(t('✓ 更新令牌已保存', '✓ Update token saved')))
  }

  // 未显式给 --token 时读已存的；都没有就走匿名（公开仓库 releases 匿名可读）
  if (!token) {
    const ref = cfg.update?.token_ref
    token = ref ? await getSecret(ref) : null
  }

  const repo = cfg.update?.repo ?? DEFAULT_UPDATE_REPO
  const confirmFn = opts.yes ? async () => true : (message: string) => confirm({ message })

  try {
    if (opts.check) {
      // --json：吞人类文案、末行单行 JSON（win 托盘 CheckViaCli 解析，语言无关）
      await checkUpdate(repo, token, { json: opts.json === true })
      return
    }
    await runUpdate({ repo, token, yes: opts.yes === true, confirm: confirmFn })
  } catch (e) {
    // 语义特殊：保持 process.exitCode 而非立即 exit——更新链可能还有子进程/输出待收尾，不照搬 exitWithError；
    // UpdateError 带 hint，手动补打「提示: …」行（与 exitWithError 同款两行式）
    const err = e as Error & { hint?: string }
    console.error(c.red(`✗ ${err.message}`))
    if (err.hint) console.error(c.yellow(t('提示: {h}', 'Hint: {h}', { h: err.hint })))
    process.exitCode = 1
  }
}
