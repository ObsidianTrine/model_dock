// xte.mjs — 确定性偏航报警（xte = cross track error 航向偏差角）。
// 从 orchestrator.mjs 抽出（watchdog.mjs 同款「可测内核」形态）：纯规则检查，与 LLM
// 看门狗互补——看门狗靠模型判断「有没有实质进展」，这里只认机器可复核的硬信号。三条规则：
//   no_commit   连续 2 个 worker 会话零新提交（HEAD 计数会话首尾对账）
//   test_loop   连续 ≥2 轮任意 gate fail（从 gate_result 事件判定）；带错误指纹（2026-12-07）：
//               同指纹 ≥3 轮且 cfg.xte.testLoopActuate=true → test_loop_circuit 升级熔断
//               （环境性失败/原地打转，返工无收益）；指纹在变化 → 永不升级（尊重真调试）
//   scope_drift scope_purity 越界文件数 ≥ max(3, files_hint 长度)
// 每规则每任务至多报一次：内存 Set + 事件播种（resume 跨进程也不重报）。
// 双档（2026-11-15 质量专项 P1-⑥）：no_commit 在 mode='actuate' 下升熔断——afterWorkerSession
// 返回值带 actuate 标记，调用方走与看门狗 circuit_break 同款落位（kill→blocked）；observe
// 档只留痕不动作。test_loop 基础报警恒为留痕；test_loop_circuit（同指纹连续 ≥3 轮，
// 2026-12-07）独立于双档开关，由 cfg.xte.testLoopActuate 直接管熔断。scope_drift 恒为
// 留痕——kill/熔断仍归预算与看门狗，worker 是否空转的机器可复核信号只有 no_commit 一条
// （审查打转/越界各有门禁与 scope_purity 兜底）。

import { execFileSync } from 'node:child_process';

import { readEvents, appendEvent } from './events.mjs';

/**
 * 门禁失败指纹（2026-12-07 质量专项）：gate 输出中首个错误行的稳定哈希（djb2，零依赖）。
 * 用途：区分「同一错误打转」（连续 fail 且指纹相同——环境性失败或死循环，返工无收益）
 * 与「错误在变化」（指纹不同——疑似真调试，不能熔断）。取首个匹配行而非整段输出：
 * 编译器/测试框架的地址、时间戳、路径每次都变，整段哈希恒不相同等于没有指纹。
 * 输出为空 / 无错误行 → 返回 null（调用方按「无指纹」处理，不参与同指纹判定）。
 */
export function gateFailureFingerprint(gate, output) {
  const lines = String(output ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // 错误行启发式：cl 的 `file(12): error C2065:`、clang 的 `file:12:5: error:`、测试框架的
  // `FAIL`/`AssertionError`/`✗`/`失败`。取第一条命中行；没有命中行退回第一条非空行。
  const errIdx = lines.findIndex((l) => /(\berror\b|\bFAIL\b|AssertionError|✗|失败)/i.test(l));
  const pick = errIdx >= 0 ? lines[errIdx] : (lines[0] ?? null);
  if (!pick) return null;
  // 归一化：路径 → 文件名（worktree 根每次创建不同，路径哈希恒异）。三种形态都收敛：
  // 绝对 Windows（D:\a\b\f.cpp）、相对反斜杠（src\f.cpp）、POSIX（/a/b/f.cpp 或 src/f.cpp）；
  // 行号保留（同错不同行 = 代码变了，指纹应变化）。
  const normalized = pick
    .replace(/[A-Za-z]:[\\/][^\s(":)]*\.(?:\w+)/g, (m) => m.split(/[\\/]/).pop())
    .replace(/(?:[\w.\-]+[\\/])+[\w.\-]+\.(?:\w+)/g, (m) => m.split(/[\\/]/).pop())
    .replace(/(?:\/[\w.\-]+)+\.(?:\w+)/g, (m) => m.split('/').pop());
  let h = 5381;
  for (let i = 0; i < normalized.length; i++) h = ((h << 5) + h + normalized.charCodeAt(i)) >>> 0;
  return `${gate}:${h.toString(16)}`;
}

/**
 * @param {string} qdir 事件目录（报警留痕 + resume 播种）
 * @param {string} worktree worker 工作树（HEAD 计数对账现场）
 * @param {{ mode?: 'observe'|'actuate', log?: (msg: string) => void, scratchOnly?: boolean }} opts
 *   mode 与看门狗同源（cfg.watchdog.mode）——唯一的双档开关，不另立配置键。
 *   scratchOnly：卡面声明产物不入库（scratch_only: true）——no_commit 规则不适用
 *   （零提交是该卡的合规形态，2026-11-22 bench 发现 1：codex 活干完被误杀）。
 */
export function createXteAlarm(qdir, worktree, { mode = 'observe', log = () => {}, scratchOnly = false, testLoopActuate = false, sameFailLimit = 3 } = {}) {
  const fired = new Set(readEvents(qdir).filter((e) => e.type === 'xte_alarm').map((e) => e.rule));
  const report = (rule, detail, { actuate = false } = {}) => {
    if (fired.has(rule)) return null;
    fired.add(rule);
    appendEvent(qdir, 'xte_alarm', { rule, detail });
    const act = actuate && mode === 'actuate';
    // actuate 档日志措辞不能再说「只留痕不动作」——报警语义随档位如实变化
    log(act ? `⛔ 偏航报警（${rule}，actuate 已升级熔断）：${detail}` : `⚠ 偏航报警（${rule}，只留痕不动作）：${detail}`);
    return { rule, detail, actuate: act };
  };
  const headCount = () => {
    try {
      return Number.parseInt(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(), 10);
    } catch {
      return null; // git 异常不判（缺数据宁可漏报不误报）
    }
  };
  let sessionStart = null; // 本会话起点的 HEAD 提交数
  let zeroStreak = 0; // 连续零新提交的会话数
  return {
    beforeWorkerSession() {
      sessionStart = headCount();
    },
    /** 会话收尾对账。命中 no_commit 时返回 { rule, detail, actuate }（actuate 档为 true，
     *  调用方据此走熔断落位）；未命中 / git 异常 / 已报过返回 null。
     *  scratchOnly 卡豁免 no_commit（零提交是卡面声明的合规形态，不判空转）。 */
    afterWorkerSession() {
      if (sessionStart === null) return null;
      const end = headCount();
      if (end === null) return null;
      zeroStreak = end === sessionStart ? zeroStreak + 1 : 0;
      sessionStart = null;
      if (zeroStreak >= 2) {
        if (scratchOnly) return null;
        return report('no_commit', `连续 ${zeroStreak} 个 worker 会话零新提交（HEAD 停在 ${end}）——worker 可能空转`, { actuate: true });
      }
      return null;
    },
    /**
     * test_loop 升级版（2026-12-07 质量专项）：从「npm_test 连续 2 轮 fail 只留痕」升级为
     * 指纹感知的三段语义——
     *   ① 连续 ≥2 轮 fail（任意 gate）：历史报警保留，只留痕（真调试也会命中，不能动作）；
     *   ② 连续 fail 且**同错误指纹** ≥ sameFailLimit 轮 + cfg.xte.testLoopActuate：
     *      返回 { rule:'test_loop_circuit', actuate:true }——调用方走熔断落位（换策略令
     *      注入 inbox 由调用方负责，本模块只管判定与留痕）；
     *   ③ 指纹在变化（不同错误）→ 永不升级（指纹机制的核心价值：尊重真调试过程）。
     * 同指纹判定要求串内每条 fail 都带指纹且指纹唯一——旧事件/mock 无指纹时退化为纯
     * 连续 fail 计数（报警语义不变，只是不升级），向后兼容。
     * 熔断规则独立于 report() 的 fired 一次性语义：test_loop_circuit 每任务至多一次
     * （resume 播种后不重报——与三条既有规则同口径）。
     */
    testLoop() {
      const seq = readEvents(qdir).filter((e) => e.type === 'gate_result');
      const fails = [];
      for (let i = seq.length - 1; i >= 0 && seq[i].result === 'fail'; i--) fails.unshift(seq[i]);
      if (fails.length < 2) return null;
      const fps = fails.map((e) => e.fingerprint ?? null);
      const sameFp = fps.every((f) => f !== null) && new Set(fps).size === 1;
      const gateNames = [...new Set(fails.map((e) => e.gate))].join('+');
      if (testLoopActuate && sameFp && fails.length >= Math.max(3, sameFailLimit) && !fired.has('test_loop_circuit')) {
        fired.add('test_loop_circuit');
        const detail = `${gateNames} 门禁连续 ${fails.length} 轮同错误指纹 fail——疑似环境性失败或原地打转，返工无收益`;
        appendEvent(qdir, 'xte_alarm', { rule: 'test_loop_circuit', detail, fingerprint: fps[0], streak: fails.length });
        log(`⛔ 偏航升级（test_loop_circuit，testLoopActuate 已开火）：${detail}`);
        return { rule: 'test_loop_circuit', detail, actuate: true, fingerprint: fps[0], streak: fails.length };
      }
      return report('test_loop', `${gateNames} 门禁连续 ${fails.length} 轮 fail${sameFp ? '（同错误指纹）' : '（错误在变化，疑似真调试）'}——修复可能在同一处打转`);
    },
    scopeDrift(outsideCount, hintLen) {
      const threshold = Math.max(3, hintLen);
      if (outsideCount >= threshold) {
        report('scope_drift', `scope_purity 越界文件 ${outsideCount} 个 ≥ 阈值 ${threshold}——改动面可能失控`);
      }
    },
  };
}
