#!/usr/bin/env node
// policy-audit.mjs — 项目级人工会话的 Bash 红线**审计** hook（只留痕，不拦截）。
//
// 背景（2026-12-07 架构审查 P1）：项目级 .claude/settings.json 此前只注册
// guard-base.mjs（matcher 仅 Edit|Write|MultiEdit|NotebookEdit），Bash 侧没有任何
// hook——人工会话执行 `git push` / `git tag` / 监听受保护端口既无拦截也无审计，
// state/audit/policy.jsonl 里看不到任何痕迹。发布红线只在自治 worker 侧闭合
// （policy-worker.mjs 经 `claude --settings` 注入，不进项目级 settings）。
//
// 为什么是「只审计不拦截」：
//   - policy-worker.mjs 的注释点明了顾虑——项目级注册对人工会话同样生效，会误伤日常操作
//     （临时 push 自己的分支、临时起个服务在保护端口上排查问题）。
//   - 拦截权仍归人：hook 只把「这条命令命中了红线」写进审计账并在 stderr 提示一次，
//     永远 exit 0（allow）。人工会话的授权主体是屏幕前的人，不是 hook。
//   - 真正的硬拦截仍在自治侧（worker/reviewer 会话），那里没有人看着。
//
// 审计口径：只记「本会被拦」的裁决（allowed === false），放行命令不落账——
// 人工会话命令量大，全量留痕会把审计账灌成噪音，淹没真正要看的红线命中。
//
// Hook contract（与 guard-base.mjs 一致）：exit 0 = allow；exit 2 = block。
// 本 hook 恒 exit 0。

import {
  evaluateCommand,
  audit,
} from '../scripts/policy.mjs';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

let input;
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0); // 无法解析的事件不归我们管
}

const cmd = String(input.tool_input?.command ?? '');
if (!cmd) process.exit(0);

let verdict;
try {
  verdict = evaluateCommand(cmd);
} catch {
  process.exit(0); // 策略层异常不阻断人工会话（审计是尽力而为，与 notify 同哲学）
}

if (verdict && verdict.allowed === false) {
  audit({
    hook: 'policy-audit',
    tool: 'Bash',
    decision: 'would-block',
    reason: verdict.reason,
    target: cmd.slice(0, 200),
  });
  // stderr 提示（exit 0 → 不阻断，仅告知）。人工会话看到即可自行判断是否继续。
  console.error(`[policy-audit] 提示：该命令命中红线（未拦截，仅审计）\n  ${verdict.reason}\n  命令：${cmd.slice(0, 200)}`);
}

process.exit(0);
