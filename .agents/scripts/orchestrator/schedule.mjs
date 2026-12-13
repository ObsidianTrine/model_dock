// schedule.mjs — nightly 定时调度的三平台注册（macOS launchd / Linux crontab / Windows schtasks）。
// 设计：调度器只负责定时拉起一个 wrapper 脚本（.agents/orchestrator/nightly-runner.sh|cmd），
// wrapper 内编码仓库绝对路径、node 绝对路径与 nightly 参数——launchd/schtasks 的执行环境
// PATH 极瘦（git 都可能不在），绝不能依赖环境发现，install 时刻全部解析成绝对路径固化。
//
// 纯函数（build*）与执行层（install/uninstall/status）分离：测试只测纯函数与 --dry-run，
// 绝不真注册开发机的 launchd/crontab/schtasks。

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { displayProjectName, loadWorkflowConfig } from '../workflow-config.mjs';

// 调度标识随项目派生（workflow.json scheduleId 显式指定 > com.<slug(projectName)>.orchestrator-nightly），
// projectName 缺省取 package.json name（见 workflow-config.mjs）——拷到其他项目自动换名，
// 代码不携带任何项目专属标识。
export function slugify(name) {
  return (
    String(name ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'project'
  );
}

export function scheduleId(repoRoot) {
  const cfg = loadWorkflowConfig(repoRoot);
  if (cfg.scheduleId) return cfg.scheduleId;
  return `com.${slugify(cfg.projectName)}.orchestrator-nightly`;
}

/** Windows schtasks 任务名（展示名派生）。 */
export function winTaskName(repoRoot) {
  return `${displayProjectName(loadWorkflowConfig(repoRoot).projectName)} Orchestrator Nightly`;
}

// 改名前的旧标识：install 换名后 uninstall 兼容清理用（避免留下孤儿计划任务）。
// 永久兼容承诺（portability-lint allowlist 豁免项，engine-manifest.json permanent-compat 节）：
// 本项目历史安装写死的 Windows 计划任务名——只要存在存量安装，uninstall 就必须认得它。
const LEGACY_WIN_TASK_NAME = 'ModelDock Orchestrator Nightly';

/** Linux crontab 标记段（install 整段替换 / uninstall 精确摘除）。 */
export function cronMarkers(repoRoot) {
  const id = scheduleId(repoRoot);
  return { begin: `# BEGIN ${id}`, end: `# END ${id}` };
}

export function runnerPath(repoRoot) {
  return path.join(repoRoot, '.agents', 'orchestrator', process.platform === 'win32' ? 'nightly-runner.cmd' : 'nightly-runner.sh');
}

export function nightlyLogPath(repoRoot) {
  return path.join(repoRoot, '.agents', 'orchestrator', 'logs', 'nightly.log');
}

/** webhook 钥匙串服务名：workflow.json notify.keychainService 显式指定 >
 *  `${scheduleId(repoRoot)}.webhook` 派生（零项目专属假设：拷到其他项目自动换名）。 */
export function keychainServiceName(repoRoot) {
  const notify = loadWorkflowConfig(repoRoot).notify;
  const explicit = typeof notify?.keychainService === 'string' ? notify.keychainService.trim() : '';
  return explicit || `${scheduleId(repoRoot)}.webhook`;
}

/** 服务名/envPrefix 进 wrapper 前的白名单：超集即放弃钥匙串解析（宁可缺通知，
 *  不可把任意字符串带进 shell——wrapper 是生成时刻固化的字面量）。 */
const KEYCHAIN_SAFE_RE = /^[A-Za-z0-9._-]+$/;

/**
 * unix wrapper 的钥匙串解析块（\n，无尾换行；仅 darwin 实际生效）。
 * launchd/cron 环境变量极瘦的正解：exec 前用 `security find-generic-password` 把
 * webhook URL 从钥匙串读出并 export（env 已设时不覆盖；无条目/无 security 命令
 * 静默跳过，绝不阻断调度）。Linux 上 security 不存在 → if 守卫空转，行为不变。
 */
export function buildKeychainSh(repoRoot) {
  const cfg = loadWorkflowConfig(repoRoot);
  const service = keychainServiceName(repoRoot);
  const prefix = cfg.envPrefix || 'AGENTS';
  if (!KEYCHAIN_SAFE_RE.test(service) || !KEYCHAIN_SAFE_RE.test(prefix)) return '';
  return [
    `# webhook 钥匙串解析（launchd/cron 环境极瘦；无条目静默跳过，不阻断调度）`,
    `if command -v security >/dev/null 2>&1; then`,
    `  _mdk_wh="$(security find-generic-password -s "${service}" -w 2>/dev/null)" || _mdk_wh=''`,
    `  if [ -n "$_mdk_wh" ]; then`,
    `    [ -n "$${prefix}_NIGHTLY_WEBHOOK" ] || export ${prefix}_NIGHTLY_WEBHOOK="$_mdk_wh"`,
    `    [ -n "$${prefix}_ORCH_WEBHOOK" ] || export ${prefix}_ORCH_WEBHOOK="$_mdk_wh"`,
    `  fi`,
    `  unset _mdk_wh`,
    `fi`,
  ].join('\n');
}

/**
 * sail 时长参数：--minutes N（正整数）优先，其次 --duration（如 2h / 90m / 1h30m / 90s）。
 * duration 在此做格式白名单（sail 运行时还会再校验）——wrapper 生成时刻全部固化为
 * 字面量，宽格式会把任意字符串带进 shell。白名单与 parseDurationMinutes 可解析形态
 * 逐一对应（h+m、m+s 可组合；h+m+s 运行时不可解析，同样拒收）。
 * @returns {string[]} ['--minutes', N] 或 ['--duration', s]；两者都缺/非法抛错。
 */
export function sailDurationArgs(opts = {}) {
  if (Number.isInteger(opts.minutes) && opts.minutes > 0) return ['--minutes', String(opts.minutes)];
  const dur = typeof opts.duration === 'string' ? opts.duration.trim() : '';
  if (/^\d+h(?:\d+m)?$|^\d+m(?:\d+s)?$|^\d+$|^\d+s$/i.test(dur) && /\d/.test(dur)) return ['--duration', dur];
  throw new Error('sail 模式需要 --minutes N（正整数）或 --duration（如 2h / 90m / 1h30m / 90s）');
}

/**
 * 调度 CLI 参数（nightly/watch/sail/schedule install 共用一份拼装，保证 wrapper 与手动跑行为一致）。
 * opts: { mode: 'nightly'|'watch'|'sail', tests, auto, interval, minutes, duration, backend, reviewBackend }
 * mode=watch 注册常驻循环（interval 分钟/周期）；mode=sail 注册每日定时自由航行
 * （时长 --minutes/--duration 必填；不带 nightly 的 --tests/--auto——sail 无此参数）。
 */
export function nightlyArgs(opts = {}) {
  if (opts.mode === 'watch') {
    const args = ['watch'];
    if (Number.isInteger(opts.interval) && opts.interval > 0) args.push('--interval', String(opts.interval));
    if (opts.backend) args.push('--backend', opts.backend);
    if (opts.reviewBackend) args.push('--review-backend', opts.reviewBackend);
    return args;
  }
  if (opts.mode === 'sail') {
    const args = ['sail', ...sailDurationArgs(opts)];
    // 燃油上限透传（定时巡航计费船的必要护栏）：>0 才带上
    if (Number(opts.maxCostUsd) > 0) args.push('--max-cost-usd', String(opts.maxCostUsd));
    if (opts.backend) args.push('--backend', opts.backend);
    if (opts.reviewBackend) args.push('--review-backend', opts.reviewBackend);
    return args;
  }
  const args = ['nightly'];
  if (opts.tests) args.push('--tests');
  if (Number.isInteger(opts.auto) && opts.auto > 0) args.push('--auto', String(opts.auto));
  if (opts.backend) args.push('--backend', opts.backend);
  if (opts.reviewBackend) args.push('--review-backend', opts.reviewBackend);
  return args;
}

/** unix wrapper 内容（\n 换行）。exec 由调用方 /bin/sh 执行，无需依赖可执行位。
 *  exec 前嵌钥匙串 webhook 解析块（linux 无 security 命令时 if 守卫空转，行为不变）。 */
export function buildRunnerUnix(repoRoot, nodePath, args) {
  const log = nightlyLogPath(repoRoot);
  const lines = [
    '#!/bin/sh',
    `# ${scheduleId(repoRoot)} wrapper（schedule install 生成；重装请跑 orchestrator.mjs schedule install）`,
    `cd "${repoRoot}" || exit 1`,
  ];
  const keychain = buildKeychainSh(repoRoot);
  if (keychain) lines.push(keychain);
  lines.push(
    `exec "${nodePath}" "${path.join(repoRoot, '.agents', 'scripts', 'orchestrator.mjs')}" ${args.join(' ')} >> "${log}" 2>&1`,
    '',
  );
  return lines.join('\n');
}

/** Windows wrapper 内容（\r\n 换行；cd /d 跨盘符）。 */
export function buildRunnerWin(repoRoot, nodePath, args) {
  const log = nightlyLogPath(repoRoot);
  const lines = [
    '@echo off',
    `rem ${scheduleId(repoRoot)} wrapper (generated by schedule install)`,
    `cd /d "${repoRoot}" || exit /b 1`,
    `"${nodePath}" "${path.join(repoRoot, '.agents', 'scripts', 'orchestrator.mjs')}" ${args.join(' ')} >> "${log}" 2>&1`,
    '',
  ];
  return lines.join('\r\n');
}

/** macOS launchd plist 内容。ProgramArguments 用 /bin sh 显式解释 wrapper（不依赖 chmod +x）。 */
export function buildPlist(repoRoot, { hour, minute }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${scheduleId(repoRoot)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${runnerPath(repoRoot)}</string>
  </array>
  <key>WorkingDirectory</key><string>${repoRoot}</string>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>${hour}</integer>
    <key>Minute</key><integer>${minute}</integer>
  </dict>
  <key>StandardOutPath</key><string>${nightlyLogPath(repoRoot)}</string>
  <key>StandardErrorPath</key><string>${nightlyLogPath(repoRoot)}</string>
</dict>
</plist>
`;
}

export function plistPath(repoRoot) {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${scheduleId(repoRoot)}.plist`);
}

/** Linux crontab 标记段内容（install 时整段替换，天然幂等）。 */
export function buildCronBlock(repoRoot, { hour, minute }) {
  const line = `${minute} ${hour} * * * /bin/sh "${runnerPath(repoRoot)}"`;
  const { begin, end } = cronMarkers(repoRoot);
  return `${begin}\n${line}\n${end}`;
}

/** Windows schtasks 创建参数（/TR 值带内层引号，仓库路径含空格也正确）。 */
export function buildSchtasksCreateArgs(repoRoot, { hour, minute }) {
  return [
    '/Create', '/F',
    '/TN', winTaskName(repoRoot),
    '/SC', 'DAILY',
    '/ST', `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    '/TR', `"${runnerPath(repoRoot)}"`,
  ];
}

export function buildSchtasksDeleteArgs(repoRoot) {
  return ['/Delete', '/F', '/TN', winTaskName(repoRoot)];
}

// ---------------------------------------------------------------------------
// 执行层
// ---------------------------------------------------------------------------

function writeRunner(repoRoot, args) {
  fs.mkdirSync(path.dirname(runnerPath(repoRoot)), { recursive: true });
  fs.mkdirSync(path.dirname(nightlyLogPath(repoRoot)), { recursive: true });
  const content = process.platform === 'win32' ? buildRunnerWin(repoRoot, process.execPath, args) : buildRunnerUnix(repoRoot, process.execPath, args);
  fs.writeFileSync(runnerPath(repoRoot), content);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(runnerPath(repoRoot), 0o755);
    } catch {
      // chmod 失败不阻断：plist/cron 都经 /bin/sh 显式解释，可执行位非必需
    }
  }
}

/** 校验调度时刻参数（CLI 层已解析，这里再守一道：dry-run 与测试复用）。 */
export function validHourMinute(hour, minute) {
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 && Number.isInteger(minute) && minute >= 0 && minute <= 59;
}

/**
 * 安装调度。opts: { mode: 'nightly'|'watch'|'sail', hour, minute, tests, auto, interval, minutes, duration, backend, dryRun }
 * mode=sail 时 minutes/duration 必填其一（sailDurationArgs 校验，缺失/非法抛错、不写任何文件）。
 * dryRun：零落盘——只打印注册计划与 wrapper 预览（wrapper 是已装调度的在线文件，dry-run
 * 覆写它=静默改真实行为，CORRECT-13，2026-11-04 夜航实锤），不触碰系统调度。
 */
export function installSchedule(repoRoot, opts = {}) {
  const hour = opts.hour ?? 2;
  const minute = opts.minute ?? 30;
  if (!validHourMinute(hour, minute)) throw new Error(`调度时刻不合法：hour=${hour} minute=${minute}（hour 0-23、minute 0-59）`);
  const args = nightlyArgs(opts);

  const plat = process.platform;
  const when = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  if (opts.dryRun) {
    const plan =
      plat === 'darwin'
        ? `写 ${plistPath(repoRoot)} 并 launchctl load（每天 ${when}）`
        : plat === 'win32'
          ? `schtasks ${buildSchtasksCreateArgs(repoRoot, { hour, minute }).join(' ')}`
          : `crontab 追加标记段（每天 ${when}）：\n${buildCronBlock(repoRoot, { hour, minute })}`;
    const wrapper = plat === 'win32' ? buildRunnerWin(repoRoot, process.execPath, args) : buildRunnerUnix(repoRoot, process.execPath, args);
    return { dryRun: true, runner: runnerPath(repoRoot), plan, wrapper };
  }
  writeRunner(repoRoot, args);

  if (plat === 'darwin') {
    fs.mkdirSync(path.dirname(plistPath(repoRoot)), { recursive: true });
    fs.writeFileSync(plistPath(repoRoot), buildPlist(repoRoot, { hour, minute }));
    execFileSync('launchctl', ['unload', plistPath(repoRoot)], { stdio: 'ignore' }); // 幂等重装：先卸旧（未装时失败忽略）
    execFileSync('launchctl', ['load', plistPath(repoRoot)], { stdio: 'inherit' });
    return { runner: runnerPath(repoRoot), plist: plistPath(repoRoot), when };
  }
  if (plat === 'win32') {
    const r = spawnSync('schtasks', buildSchtasksCreateArgs(repoRoot, { hour, minute }), { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`schtasks 注册失败：${(r.stderr || r.stdout || '').trim()}`);
    return { runner: runnerPath(repoRoot), when };
  }
  // Linux：读旧 crontab → 剔除旧标记段 → 追加新段 → 写回
  const { begin, end } = cronMarkers(repoRoot);
  const cur = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
  const lines = cur.status === 0 ? (cur.stdout || '').split('\n') : [];
  const cleaned = [];
  let inBlock = false;
  for (const l of lines) {
    if (l.trim() === begin) { inBlock = true; continue; }
    if (l.trim() === end) { inBlock = false; continue; }
    if (!inBlock) cleaned.push(l);
  }
  while (cleaned.length && cleaned[cleaned.length - 1].trim() === '') cleaned.pop();
  const next = `${cleaned.join('\n').replace(/\n*$/, '')}\n${buildCronBlock(repoRoot, { hour, minute })}\n`;
  const w = spawnSync('crontab', ['-'], { input: next, encoding: 'utf8' });
  if (w.status !== 0) throw new Error(`crontab 写入失败：${(w.stderr || '').trim()}`);
  return { runner: runnerPath(repoRoot), when };
}

/** 卸载调度（runner 文件保留——重新 install 复用，删除仓库内文件交给 reset 类命令）。 */
export function uninstallSchedule(repoRoot) {
  const plat = process.platform;
  if (plat === 'darwin') {
    try {
      execFileSync('launchctl', ['unload', plistPath(repoRoot)], { stdio: 'ignore' });
    } catch {}
    const existed = fs.existsSync(plistPath(repoRoot));
    if (existed) fs.rmSync(plistPath(repoRoot));
    return { removed: existed };
  }
  if (plat === 'win32') {
    // 当前名 + 改名前旧标识都试一遍：调度器标识随项目配置改名后，旧任务也能被清掉
    let removed = false;
    for (const name of [...new Set([winTaskName(repoRoot), LEGACY_WIN_TASK_NAME])]) {
      const r = spawnSync('schtasks', ['/Delete', '/F', '/TN', name], { encoding: 'utf8' });
      if (r.status === 0) removed = true;
    }
    return { removed };
  }
  const { begin, end } = cronMarkers(repoRoot);
  const cur = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
  if (cur.status !== 0) return { removed: false };
  const lines = (cur.stdout || '').split('\n');
  const cleaned = [];
  let inBlock = false;
  let removed = false;
  for (const l of lines) {
    if (l.trim() === begin) { inBlock = true; removed = true; continue; }
    if (l.trim() === end) { inBlock = false; continue; }
    if (!inBlock) cleaned.push(l);
  }
  if (!removed) return { removed: false };
  const w = spawnSync('crontab', ['-'], { input: `${cleaned.join('\n').replace(/\n*$/, '')}\n`, encoding: 'utf8' });
  if (w.status !== 0) throw new Error(`crontab 写入失败：${(w.stderr || '').trim()}`);
  return { removed: true };
}

/** 查询调度注册状态（只读；platform 分支与 install 一一对应）。 */
export function scheduleStatus(repoRoot) {
  const plat = process.platform;
  const runner = runnerPath(repoRoot);
  const runnerReady = fs.existsSync(runner);
  if (plat === 'darwin') {
    const p = plistPath(repoRoot);
    if (!fs.existsSync(p)) return { installed: false, runnerReady, runner };
    const m = /<key>Hour<\/key><integer>(\d+)<\/integer>/.exec(fs.readFileSync(p, 'utf8'));
    return { installed: true, when: m ? `每天 ${m[1]}:?? ` : '每天（时刻见 plist）', plist: p, runnerReady, runner };
  }
  if (plat === 'win32') {
    const r = spawnSync('schtasks', ['/Query', '/TN', winTaskName(repoRoot)], { encoding: 'utf8' });
    return { installed: r.status === 0, runnerReady, runner };
  }
  const cur = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
  const installed = cur.status === 0 && (cur.stdout || '').includes(cronMarkers(repoRoot).begin);
  return { installed, runnerReady, runner };
}
