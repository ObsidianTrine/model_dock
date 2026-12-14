import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { t } from '../util/i18n.js'

const execFileP = promisify(execFile)

/** Windows 防火墙入站放行：状态检测 + 一键放行（2026-11）。
 *  规则口径与 scripts/installer/installer.iss 的 EnsureFirewallRule 同源单一事实：name="ModelDock (LAN)"、
 *  program=当前 SEA exe、dir=in action=allow profile=any remoteip=localsubnet、不限协议不限端口
 *  （LAN TCP 端口冲突顺延 8787→8788… 与 UDP 8787 beacon 一并盖住）。
 *  仅 SEA 安装版进程参与规则管理：tsx dev 进程是 node.exe，程序级规则会放行全部 node 应用，
 *  越权面不可接受 → 一律 'unknown'（前端隐藏警示与按钮）。
 *  查询（netsh show / Get-NetFirewall*）不需管理员；写入经 PowerShell Start-Process -Verb RunAs
 *  弹一次 UAC（用户点确认即写规则，取消视为未放行）。查询全走 async execFile——网关事件循环
 *  不被子进程阻塞（spawnSync 会在转发热路径上卡 1-3s，禁止）。execFile 一律带 windowsHide：
 *  网关守护进程被 spawnDaemonAndWait 以 detached+windowsHide 拉起、自身无控制台，console 子进程
 *  不隐藏会当场弹黑控制台窗（2026-12 Windows 刷新控制台页面闪窗实证）。 */

export const FIREWALL_RULE_NAME = 'ModelDock (LAN)'

export type FirewallStatus = 'ok' | 'missing' | 'unknown'

/** netsh 查询 argv（纯函数便于单测）：show 指定名规则；exit code 语义跨版本不稳，配合 parse 用 */
export function netshShowArgs(ruleName: string): string[] {
  return ['advfirewall', 'firewall', 'show', 'rule', `name=${ruleName}`]
}

/** 规则存在判定（纯函数）：exit 0 且输出含规则名双确认——单看退出码或单看输出都会误判 */
export function showOutputIndicatesRule(code: number, output: string, ruleName: string): boolean {
  return code === 0 && output.includes(ruleName)
}

/** PowerShell 广谱查询脚本（纯函数）：该 exe 是否已有任一启用的入站 Allow 规则
 *  （覆盖用户在「允许应用通过防火墙」手动加过的机器）。exit 0=有，1=无。 */
/** PowerShell 单引号串转义（'' 成对）：exePath 来自本机 execPath，Windows 用户名带撇号
 *  （O'Brien 类真实常见姓氏）时裸拼会提前终结 PS 字符串——状态查询恒误报 missing、
 *  一键放行必失败（review 2026-12-14 P3） */
function psq(s: string): string {
  return s.replace(/'/g, "''")
}

export function psAnyAllowScript(exePath: string): string {
  return (
    `$f=Get-NetFirewallApplicationFilter -Program '${psq(exePath)}' -ErrorAction SilentlyContinue | ` +
    `Get-NetFirewallRule -ErrorAction SilentlyContinue | ` +
    `Where-Object {$_.Enabled -and $_.Direction -eq 'In' -and $_.Action -eq 'Allow'}; if($f){exit 0}else{exit 1}`
  )
}

/** UAC 提权写入脚本（纯函数）：Start-Process -Verb RunAs 拉起 cmd「先删后加」（幂等 + 自愈旧路径规则）。
 *  -Wait 等提权进程结束，返回后即可复查翻转状态；UAC 取消 → Start-Process 抛错 → 非零退出。 */
export function psElevateAllowScript(ruleName: string, exePath: string): string {
  const cmdline =
    `netsh advfirewall firewall delete rule name="${ruleName}" >nul 2>&1 & ` +
    `netsh advfirewall firewall add rule name="${ruleName}" dir=in action=allow program="${exePath}" enable=yes profile=any remoteip=localsubnet`
  // 整条 cmdline 嵌在 PS 单引号串里：撇号路径经 psq 成对转义后才不会提前终结外层串
  return `Start-Process -FilePath 'cmd.exe' -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '/C ${psq(cmdline)}'`
}

/** 是否参与防火墙规则管理：win32 且 SEA exe（execPath 名以 modeldock 开头，与 cli.ts isSEA 同口径） */
export function firewallApplies(): boolean {
  return process.platform === 'win32' && path.basename(process.execPath).toLowerCase().startsWith('modeldock')
}

let cache: { at: number; status: FirewallStatus } | null = null
const CACHE_TTL_MS = 30_000

/** 防火墙放行状态（30s 缓存；fix 流程传 refresh=true 立即重查）。
 *  'ok'：自有规则存在，或该 exe 已有任一启用的入站 Allow 规则（用户手动加的也算数）；
 *  'missing'：确认无任何放行 → 前端警示 + 一键放行；'unknown'：非 win32 / 非 SEA / 查询工具不可用。 */
export async function firewallStatus(refresh = false): Promise<FirewallStatus> {
  if (!refresh && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.status
  const status = await checkFirewallStatus()
  cache = { at: Date.now(), status }
  return status
}

async function checkFirewallStatus(): Promise<FirewallStatus> {
  if (!firewallApplies()) return 'unknown'
  // promisified execFile：退出码 0 → resolve（结果无 status 字段，显式按 0 判）；非 0 → reject
  // （退出码在 err.code，ENOENT 等基建故障在 err.code 为字符串）
  try {
    const show = await execFileP('netsh.exe', netshShowArgs(FIREWALL_RULE_NAME), { timeout: 10_000, windowsHide: true })
    if (showOutputIndicatesRule(0, show.stdout ?? '', FIREWALL_RULE_NAME)) return 'ok'
  } catch (e) {
    const err = e as { code?: unknown; stdout?: unknown }
    if (typeof err.code === 'string') return 'unknown' // ENOENT 等：netsh 缺失，检测能力不可用
    if (showOutputIndicatesRule(typeof err.code === 'number' ? err.code : -1, typeof err.stdout === 'string' ? err.stdout : '', FIREWALL_RULE_NAME)) return 'ok'
  }
  // 自有规则缺失 → 广谱查（PowerShell 缺失/受限按「无」处理：宁可多弹一次 UAC 也不漏放行）
  // execFile resolve 即退出码 0（存在任一放行规则）
  try {
    await execFileP('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psAnyAllowScript(process.execPath)], { timeout: 15_000, windowsHide: true })
    return 'ok'
  } catch {
    /* 工具不可用/非零退出：按「无规则」走 missing */
  }
  return 'missing'
}

export interface FirewallFixResult { ok: boolean; status: FirewallStatus; message: string }

/** 一键放行：UAC 提权写规则（用户确认一次），完成后重查翻转状态。UAC 取消/失败给可操作报错。 */
export async function firewallFix(): Promise<FirewallFixResult> {
  if (!firewallApplies()) return { ok: false, status: 'unknown', message: t('仅 Windows 安装版支持一键放行', 'One-click allow is only available on a Windows install') }
  const script = psElevateAllowScript(FIREWALL_RULE_NAME, process.execPath)
  try {
    await execFileP('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 120_000, windowsHide: true })
  } catch (e) {
    const err = e as { code?: unknown; killed?: boolean }
    if (err.killed) {
      return { ok: false, status: await firewallStatus(true), message: t('放行超时：UAC 确认窗未及时响应', 'Timed out: the UAC prompt was not confirmed in time') }
    }
    return {
      ok: false,
      status: await firewallStatus(true),
      message: t('未放行：UAC 确认被取消或失败。可在 Windows 防火墙「允许应用通过防火墙」里手动添加，或重装/更新一次由安装器自动放行', 'Not allowed: the UAC prompt was cancelled or failed. Add ModelDock manually under Windows Firewall "Allow an app through", or reinstall/update once for the installer to allow it'),
    }
  }
  const status = await firewallStatus(true)
  if (status !== 'ok') {
    return { ok: false, status, message: t('放行命令已执行但规则仍不可见，请用 doctor 复查或手动添加', 'The allow command ran but the rule is not visible; re-check with doctor or add it manually') }
  }
  return { ok: true, status, message: t('已放行：附近电脑与手机现在可以连上本机', 'Allowed: nearby computers and phones can now reach this machine') }
}

/** doctor / CLI 文案：给用户可直接复制执行的等价 netsh 命令（免装版/提权失败的兜底指引） */
export function firewallManualCommand(exePath = process.execPath): string {
  return `netsh advfirewall firewall add rule name="${FIREWALL_RULE_NAME}" dir=in action=allow program="${exePath}" enable=yes profile=any remoteip=localsubnet`
}
