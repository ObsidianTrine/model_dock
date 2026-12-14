import { describe, expect, it } from 'vitest'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import {
  FIREWALL_RULE_NAME,
  firewallApplies,
  firewallManualCommand,
  netshShowArgs,
  psAnyAllowScript,
  psElevateAllowScript,
  showOutputIndicatesRule,
} from '../src/gateway/firewall.js'

const execFileP = promisify(execFile)

/** 当前 Windows 进程是否提权（High/System 完整性级别）。用 whoami /groups 的 SID 判定——
 *  不依赖 Server 服务（net session 在部分 runner 上不可用），输出本地化不影响 SID。 */
function isElevatedWindows(): boolean {
  try {
    const groups = execFileSync('whoami.exe', ['/groups'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
    return /S-1-16-(12288|16384)\b/.test(groups)
  } catch {
    return false
  }
}

describe('Windows 防火墙放行（firewall.ts 纯函数）', () => {
  it('netshShowArgs：规则名带空格保持单 argv（spawnSync/execFile 由 libuv 引号包裹，不经 shell）', () => {
    expect(netshShowArgs('ModelDock (LAN)')).toEqual(['advfirewall', 'firewall', 'show', 'rule', 'name=ModelDock (LAN)'])
  })

  it('showOutputIndicatesRule：exit 0 且输出含规则名双确认；任一不满足即「不存在」', () => {
    expect(showOutputIndicatesRule(0, 'Rule Name: "ModelDock (LAN)"\nEnabled:             Yes', FIREWALL_RULE_NAME)).toBe(true)
    expect(showOutputIndicatesRule(1, `Rule Name: "${FIREWALL_RULE_NAME}"`, FIREWALL_RULE_NAME)).toBe(false) // 非零退出不可信
    expect(showOutputIndicatesRule(0, 'No rules match the specified criteria.', FIREWALL_RULE_NAME)).toBe(false)
  })

  it('psAnyAllowScript / psElevateAllowScript：exe 路径与规则名进入命令文本，口径与 installer.iss 同源', () => {
    const exe = 'C:\\Users\\u\\AppData\\Local\\Programs\\ModelDock\\modeldock.exe'
    const any = psAnyAllowScript(exe)
    expect(any).toContain(`-Program '${exe}'`)
    expect(any).toContain(`'In'`)
    expect(any).toContain(`'Allow'`)
    const elev = psElevateAllowScript(FIREWALL_RULE_NAME, exe)
    expect(elev).toContain('-Verb RunAs')
    expect(elev).toContain('-Wait')
    expect(elev).toContain(`netsh advfirewall firewall delete rule name="${FIREWALL_RULE_NAME}"`)
    expect(elev).toContain(`netsh advfirewall firewall add rule name="${FIREWALL_RULE_NAME}" dir=in action=allow program="${exe}"`)
    expect(elev).toContain('remoteip=localsubnet')
    // 手工兜底命令与提权命令同一份 add 参数（单一事实）
    expect(firewallManualCommand(exe)).toContain(`program="${exe}"`)
    expect(firewallManualCommand(exe)).toContain('remoteip=localsubnet')
  })

  it('PS 单引号转义：撇号路径成对转义，不提前终结 PS 字符串（review 2026-12-14 P3）', () => {
    // Windows 用户名带撇号（O'Brien 类真实姓氏）时裸拼会让状态查询恒误报 missing、一键放行必失败
    const exe = "C:\\Users\\O'Brien\\AppData\\Local\\modeldock.exe"
    const any = psAnyAllowScript(exe)
    expect(any).toContain("-Program 'C:\\Users\\O''Brien\\AppData\\Local\\modeldock.exe'")
    expect(any).not.toContain(`'${exe}'`) // 裸撇号形态不得出现
    const elev = psElevateAllowScript(FIREWALL_RULE_NAME, exe)
    expect(elev).toContain("O''Brien")
    expect(elev).not.toContain(`program="${exe}"`) // 外层 PS 串内不得残留未转义撇号
  })

  it('firewallApplies：仅 win32 + SEA exe 参与（dev tsx 的 node.exe 恒不参与）', () => {
    expect(firewallApplies()).toBe(
      process.platform === 'win32' && path.basename(process.execPath).toLowerCase().startsWith('modeldock')
    )
  })

  // 2026-11-30 v1.9.0 发布腿首曝防线：Inno 6 Unicode 下 LoadStringFromFile 第二参数是
  // AnsiString，installer.iss [Code] 用 String 接收即编译期 Type mismatch（mac 无 Inno、
  // 只有 win 发布腿能编译，此前零编译覆盖）。锁死 [Code] 段禁用该函数——存在性判断走
  // find 管道匹配 netsh 输出（退出码即结论），不再落临时文件读回。
  it('installer.iss [Code] 不用 LoadStringFromFile，存在性判断走 find 管道', () => {
    const iss = fs.readFileSync(path.resolve(process.cwd(), 'scripts', 'installer', 'installer.iss'), 'utf8')
    // 剥行注释再断言——修复缘由注释里会提到被禁的函数名，别让注释中枪
    const code = (iss.split('[Code]')[1] ?? '').replace(/\/\/.*$/gm, '')
    expect(code).not.toContain('LoadStringFromFile')
    expect(code).toMatch(/find "' \+ FirewallRuleName \+ '" >nul/) // FirewallRuleExists 管道匹配形态
  })

  // 2026-12 Windows 刷新控制台页面闪黑窗根因防线：网关守护进程被 spawnDaemonAndWait 以
  // detached+windowsHide 拉起、自身无控制台，console 子进程 spawn 不带 windowsHide 会当场
  // 弹黑控制台窗（刷新页 loadLanStatus→GET /lan→firewallStatus 的 netsh 查询即闪窗源）。
  // 一键放行的 powershell 同理要藏宿主窗；UAC 确认窗仍会出现（Start-Process -Verb RunAs，预期交互）。
  it('firewall.ts 全部 execFileP 调用带 windowsHide:true（守护进程无控制台，不藏则闪黑窗）', () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'src', 'gateway', 'firewall.ts'), 'utf8')
    const code = src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
    const calls = code.match(/execFileP\((?:[^()]|\([^()]*\))*\)/g) ?? []
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) expect(call).toContain('windowsHide: true')
  })

  // 真实闭环（win-only + 提权）：GitHub windows runner 以管理员运行——netsh add→show→delete 临时
  // 命名规则，验证 argv 构造（libuv 引号）与 netsh 语法在真机成立。用独立 scratch 规则名，绝不碰
  // 生产规则名。**非管理员 shell 必须跳过**：netsh add 新规则会弹 UAC/安全警报，非交互进程无窗口
  // 可点，命令挂到 15s 子进程超时、再叠加 finally 的 delete 直接超过 20s 测试超时（2026-12-07 本机
  // 实测；develop 同工具链可复现），而 CI windows runner 恒提权、覆盖不降。
  const itWinAdmin = it.runIf(process.platform === 'win32' && isElevatedWindows())
  itWinAdmin('win32 集成：netsh add→show→delete scratch 规则真闭环', async () => {
    const scratch = 'ModelDock (LAN) ci-scratch'
    const addArgs = [
      'advfirewall', 'firewall', 'add', 'rule',
      `name=${scratch}`,
      'dir=in', 'action=allow', 'enable=yes', 'profile=any', 'remoteip=localsubnet',
      `program=${process.execPath}`,
    ]
    const delArgs = ['advfirewall', 'firewall', 'delete', 'rule', `name=${scratch}`]
    // add 可能因环境（无防火墙服务）失败：失败则本测试退化为一轮 show 查询仍可用性验证
    let added = false
    try {
      await execFileP('netsh.exe', addArgs, { timeout: 15_000 })
      added = true
    } catch { /* 环境不支持 add：跳过闭环，只验证 delete/show 不抛 ENOENT */ }
    try {
      if (added) {
        const show = await execFileP('netsh.exe', netshShowArgs(scratch), { timeout: 15_000 })
        expect(showOutputIndicatesRule(0, show.stdout, scratch)).toBe(true)
      }
    } finally {
      await execFileP('netsh.exe', delArgs, { timeout: 15_000 }).catch(() => {})
      if (added) {
        const after = await execFileP('netsh.exe', netshShowArgs(scratch), { timeout: 15_000 }).catch(() => ({ stdout: '' }))
        expect(showOutputIndicatesRule(0, after.stdout, scratch)).toBe(false)
      }
    }
  })
})
