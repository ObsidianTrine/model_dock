import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { fakeHome, REPO_ROOT, TSX_LOADER } from './helpers.js'
import { errorReply } from '../src/gateway/server.js'
import { ConfigError } from '../src/config/store.js'
import { SecretsError } from '../src/config/secrets.js'
import { AdapterError } from '../src/adapters/types.js'
import { isQuotaError, UpstreamError } from '../src/gateway/relay.js'
import { UpdateError } from '../src/update/check.js'

// 错误类型体系统一（专家审查方案 P0-2）回归：
// ① 五类业务错误经网关 errorReply 映射出正确 status/hint；
// ② CLI 顶层 catch 对带 hint 的业务错误输出「✗ message + 提示: hint」两行（真实 CLI 子进程 + 独立沙箱，
//    配方与 test/reset.test.ts 一致：tsx loader + MODELRDOCK_FAKE_HOME，进程内零 mock，不踩共享注册表）。

describe('errorReply：业务错误类 → status/hint 映射', () => {
  it('ConfigError → 400 + hint', () => {
    expect(errorReply(new ConfigError('配置坏了', '运行 modeldock config edit 修复'))).toEqual({
      status: 400,
      message: '配置坏了',
      hint: '运行 modeldock config edit 修复',
    })
  })

  it('SecretsError → 400 + hint', () => {
    expect(errorReply(new SecretsError('密钥库损坏', '请备份后重新设置各密钥'))).toEqual({
      status: 400,
      message: '密钥库损坏',
      hint: '请备份后重新设置各密钥',
    })
  })

  it('AdapterError → 400 + hint', () => {
    expect(errorReply(new AdapterError('未找到 claude 命令', '请先安装 Claude Code 后再接入'))).toEqual({
      status: 400,
      message: '未找到 claude 命令',
      hint: '请先安装 Claude Code 后再接入',
    })
  })

  it('UpdateError → 500 + hint', () => {
    expect(errorReply(new UpdateError('GitHub API 返回 502', '稍后重试'))).toEqual({
      status: 500,
      message: 'GitHub API 返回 502',
      hint: '稍后重试',
    })
  })

  it('UpstreamError 保持 status 数值透出（如 413）并带 hint', () => {
    expect(errorReply(new UpstreamError(413, '请求体超限', '在 config.toml [gateway] 设置 max_body_mb'))).toEqual({
      status: 413,
      message: '请求体超限',
      hint: '在 config.toml [gateway] 设置 max_body_mb',
    })
  })

  it('不带 hint 的业务错误：hint 为 undefined，不产生「提示」形状', () => {
    expect(errorReply(new ConfigError('缺字段'))).toEqual({ status: 400, message: '缺字段', hint: undefined })
    expect(errorReply(new SecretsError('锁超时'))).toEqual({ status: 400, message: '锁超时', hint: undefined })
    expect(errorReply(new AdapterError('pack 无效'))).toEqual({ status: 400, message: 'pack 无效', hint: undefined })
    expect(errorReply(new UpdateError('下载失败'))).toEqual({ status: 500, message: '下载失败', hint: undefined })
  })

  it('裸 Error 带数值 status：按原状态透出（不吞成 500）', () => {
    expect(errorReply(Object.assign(new Error('too large'), { status: 413 }))).toEqual({
      status: 413,
      message: 'too large',
    })
  })

  it('未知错误 → 500「网关内部错误」，且裸 Error 上的 hint 不再被 duck 读逃逸', () => {
    const r = errorReply(new Error('boom'))
    expect(r.status).toBe(500)
    expect(r.message).toContain('网关内部错误')
    expect(r.message).toContain('boom')
    expect(r.hint).toBeUndefined()
    // duck-typing 逃逸口已移除：裸 Error 挂 hint 不再影响映射
    const r2 = errorReply(Object.assign(new Error('boom'), { hint: '假的提示' }))
    expect(r2.status).toBe(500)
    expect(r2.hint).toBeUndefined()
    // 非 Error 值也不炸
    expect(errorReply('plain string').status).toBe(500)
  })
})

describe('CLI 顶层出口：带 hint 的业务错误输出两行（真实子进程）', () => {
  const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'cli.ts')

  it('config.toml 解析失败（ConfigError 带 hint）：✗ message 与 提示: hint 分行透出，退出码 1', () => {
    const h = fakeHome()
    try {
      // 造一份解析必炸的 config.toml（未闭合的表头）
      fs.mkdirSync(path.join(h.home, '.modeldock'), { recursive: true })
      fs.writeFileSync(path.join(h.home, '.modeldock', 'config.toml'), 'version = 1\n[providers\n', 'utf8')

      const env: NodeJS.ProcessEnv = { ...process.env, MODELRDOCK_FAKE_HOME: h.home, MODELRDOCK_LANG: 'zh' }
      delete env.MODELRDOCK_HOME
      const r = spawnSync(process.execPath, ['--import', TSX_LOADER, CLI_ENTRY, 'provider', 'list'], {
        cwd: h.home,
        env,
        encoding: 'utf8',
        timeout: 120_000,
      })
      const output = `${r.stdout ?? ''}${r.stderr ?? ''}`
      const lines = output.split(/\r?\n/)

      expect(r.status, output).toBe(1)
      const errLine = lines.find((l) => l.startsWith('✗'))
      const hintLine = lines.find((l) => l.startsWith('提示: '))
      expect(errLine, output).toBeTruthy()
      expect(errLine).toContain('config.toml 解析失败')
      expect(errLine).not.toContain('config edit') // 建议已挪进 hint，message 保持简洁
      expect(hintLine, output).toBeTruthy()
      expect(hintLine).toContain('modeldock config edit')
      expect(hintLine).toContain('modeldock restore')
    } finally {
      h.restore()
    }
  })
})

describe('isQuotaError：额度判定共享导出（provider-probe-suite 任务 2）', () => {
  it('402 无条件判额度；429 需错误体带 quota/insufficient 特征；500 带特征不算', () => {
    expect(isQuotaError(402, '')).toBe(true)
    expect(isQuotaError(429, 'AccountQuotaExceeded')).toBe(true)
    expect(isQuotaError(429, 'insufficient quota')).toBe(true)
    expect(isQuotaError(429, 'rate limited')).toBe(false)
    expect(isQuotaError(500, 'quota')).toBe(false)
  })

  it('429 结构化判别（fix-misroute-chain ③）：type/code 明示 rate_limit → 普通限流，solution 文案「剩余配额」不再误判额度', () => {
    // 2026-12-29 真实事故报文（火山系个人限流）：type=rate_limit_error、solution 带「剩余配额」
    // ——旧全文扫描口径把这条判成 quota 类，熔断冷却 2 分钟被放大成 15 分钟
    const body =
      '{"error":{"message":"请求速率达到上限：个人限流规则触发，请求过多","type":"rate_limit_error","param":null,"code":"rate_limit_exceeded","cause":"个人限流规则触发，请求过多","solution":"降低请求频率；查看 GET /rule/remaining 剩余配额","http_status":429}}'
    expect(isQuotaError(429, body)).toBe(false)
    // 中文额度体在 message：结构化无特征时退回 message 字段匹配（中文特征保留，扫描面收窄）
    expect(isQuotaError(429, '{"error":{"message":"该模型当前额度已耗尽，请充值后重试"}}')).toBe(true)
    expect(isQuotaError(429, '{"error":{"message":"该模型当前欠费，请充值"}}')).toBe(true)
    // 结构化明示额度（OpenAI insufficient_quota / 火山 AccountQuotaExceeded）
    expect(isQuotaError(429, '{"error":{"type":"insufficient_quota","code":"insufficient_quota","message":"You exceeded your current quota"}}')).toBe(true)
    expect(isQuotaError(429, '{"error":{"code":"AccountQuotaExceeded","message":"account quota exceeded"}}')).toBe(true)
    // JSON 体但 message 无特征、solution/hint 带「配额」→ 不算（hint 字段不进扫描面）
    expect(isQuotaError(429, '{"error":{"message":"too many requests","solution":"查看剩余配额"}}')).toBe(false)
    // 非 JSON 体维持全文扫描（旧行为）
    expect(isQuotaError(429, 'Insufficient Balance')).toBe(true)
    // 顶层 message 形态（无 error 包装）也能匹配
    expect(isQuotaError(429, '{"message":"余额不足"}')).toBe(true)
  })
})
