// policy.mjs — orchestrator 集中策略引擎（Phase 2「策略守护完整版」核心，docs 2.5 interceptor 模式）。
// 单一事实来源：guard-base.mjs / policy-worker.mjs 都是它的薄壳 hook；
// 项目专属红线数据（受保护端口/核心路径/发布流水线）全部来自 .dockmaster/workflow.json
// （见 workflow-config.mjs）——缺省即关闭，代码不再携带任何项目专属数据，可移植到任意项目。
// 发布动作红线（push/tag/publish 人工授权制）与唯一的 escape hatch
// （`<envPrefix>_ALLOW_RELEASE=1` 命令前缀）硬编码在此，默认不可配置关闭（docs 第 8 章）。
// 零第三方依赖（.dockmaster/ 工具链红线）；audit 为 append-only JSONL，尽力而为不阻断。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { toIsoLocal } from './orchestrator/events.mjs';
import { pathUnderRoots, resolveLayout } from './orchestrator/layout.mjs';
import { auditFile } from './orchestrator/paths.mjs';
import { loadWorkflowConfig, releaseHatches } from './workflow-config.mjs';

// ---------------------------------------------------------------------------
// 规则数据（配置驱动；hook 场景脚本锚定，orchestrator 场景经参数注入 repoRoot 配置）
// ---------------------------------------------------------------------------

/** 受保护端口（workflow.json protectedPorts，缺省空 = 不做端口红线）。cfg 可显式注入
 *  （evaluateCommand 单次评估读一次配置后透传），缺省读脚本锚定配置。 */
export function protectedPorts(cfg) {
  return (cfg ?? loadWorkflowConfig()).protectedPorts;
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 监听类命令的项目自备可执行名（workflow.json listenCommandNames，缺省空）。
 * node/tsx/npx/npm run 是语言生态通用形态永远参与拦截；项目自装 CLI 经配置注入
 * ——代码不携带任何项目专属命令名。
 */
export function listenCommandNames(cfg) {
  return (cfg ?? loadWorkflowConfig()).listenCommandNames;
}

/**
 * 基准分支集合（guard 的保护对象）。
 * workflow.json `baseBranches` 显式清单存在 = 保护集合为它 ∪ 合并目标（多基准分支仓库，
 * 如 develop+master）；缺省 = main + 合并目标（baseBranch，缺省 develop）。
 */
export function BASE_BRANCHES(cfg) {
  const c = cfg ?? loadWorkflowConfig();
  const target = c.baseBranch || 'develop';
  return [...new Set([...(c.baseBranches.length ? c.baseBranches : ['main']), target])];
}

/** 核心路径：改动即 L2（人工批准），自动合并永不放行。 */
export function corePaths(cfg) {
  return (cfg ?? loadWorkflowConfig()).corePaths;
}

/** 发布流水线：触及即 L3（永远人工）。 */
export function releasePaths(cfg) {
  return (cfg ?? loadWorkflowConfig()).releasePaths;
}

/** L0 白名单：纯文档/测试/杂项，全部命中才可 L0。文档/测试根来自 cfg.layout
 *  （docRoots/testRoots，可移植描述符——Python tests/、C++ doc/ 等形态经配置接入），
 *  其余与项目无关的形态在此硬编码。
 *  `.dockmaster/` 不再整目录豁免（2026-10-31 评测集问题 7：守护器自身可被守护对象改写后走
 *  自动合并，守卫自持性破口，与 02 号卡同根）——守护器与评测题库改走 GUARD_SELF 的 L2；
 *  仅评测生成物 runs/ 保留窄 L0。queue/logs/worktrees/policy 等簿记目录本就 gitignore
 *  不进 diff，无需白名单。 */
const L0_ALLOW_FIXED = [/\.md$/i, /^CHANGELOG\.md$/i, /^LICENSE$/i, /^\.gitignore$/, /^\.dockmaster\/project\/evals\/review\/runs\//];

/** 守护器自身与评测题库：改动一律 L2（人工批准），自动合并永不放行。
 *  workflow.json 是红线数据本体；scripts/hooks 是守卫代码；skills 是 agent 指令面；
 *  review-evals/cases 改动即改审查评测口径。
 *  2026-12-19 审查收口——此前下面这些面按 `.md` / testRoots 落 L0（自动合并档），而它们要么
 *  是注入每个 agent prompt 的指令面，要么是守卫自持的另一半：
 *    - workflows/（playbook 全文注入）、conventions/（审查纪律）、project/memory/（策展记忆索引）：
 *      worker 改一行 .md 被 L0 自动合并，此后每张卡的 prompt 都被持久注入——指令面的自修改回路；
 *    - tests/（引擎自测）、project/gate/（门禁脚本）、hosts/（宿主 hook 注册）：改弱它们等于改弱门禁；
 *    - engine.lock.json / engine-manifest.json / workflow.schema.json / portability-baseline.json：
 *      锁与清单是「引擎面未被改动」的凭证，改 lock 就能让被改过的引擎文件校验通过。
 *  常驻指令文档（onboardingDocs / AGENTS.md / CLAUDE.md）另见 isOnboardingDoc（随 workflow.json 配置走）。 */
const GUARD_SELF = [
  /^\.dockmaster\/scripts\//, /^\.dockmaster\/hooks\//, /^\.dockmaster\/skills\//, /^\.dockmaster\/workflow\.json$/i, /^\.dockmaster\/project\/evals\/review\//,
  /^\.dockmaster\/tests\//, /^\.dockmaster\/project\/gate\//, /^\.dockmaster\/hosts\//, /^\.dockmaster\/workflows\//,
  /^\.dockmaster\/conventions\//, /^\.dockmaster\/project\/memory\//,
  /^\.dockmaster\/(?:engine-manifest|engine\.lock|workflow\.schema|portability-baseline)\.json$/i,
];

/** 常驻指令文档：全文进 agent prompt 的 onboardingDocs（workflow.json 配置，缺省 AGENTS.md）与
 *  仓库内任意层级的 AGENTS.md / CLAUDE.md（agent 按目录就近加载）。改它等于改 agent 行为。 */
function isOnboardingDoc(f, cfg) {
  if (/(^|\/)(AGENTS|CLAUDE)\.md$/i.test(f)) return true;
  return (cfg?.onboardingDocs ?? []).some((d) => String(d ?? '').replace(/\\/g, '/').replace(/^\.\//, '') === f);
}

// ---------------------------------------------------------------------------
// Bash 命令红线（policy-worker 的裁决核心）
// ---------------------------------------------------------------------------

const basename = (t) => String(t ?? '').split(/[\\/]/).pop() ?? '';
const isEnvWord = (t) => /^env(\.exe)?$/i.test(basename(t));

/** env 前缀解析：`env [自身 flag...] [NAME=VALUE...] <command>`（无 env 时只吞 NAME=VALUE）。
 *  返回命令位下标 i、前缀里是否带发版 hatch 赋值 auth、env -S 的命令串值 sPayload。
 *  认 env 自身 flag：-i/-0/--ignore-environment/-- 等——flag 占住命令位时 `env -i git push`
 *  曾被判「首词非 git」漏拦（2026-10-31 评测集问题 1）；-u/--unset 连同无 '=' 的下一 token
 *  （变量名）一起跳；`--` 之后不再有 env 自身 flag（NAME=VALUE 仍可出现）。env 本体按
 *  basename 判定（/usr/bin/env 同认）。env 与赋值前缀**任意交错**都吞（`VAR=x env git push`
 *  组合形态曾因两分支互斥漏拦、hatch 经 env 包裹绕白名单——2026-11-02 夜间复审回归，热修）。
 *  冷门形态（env -S 独立值吞后的二义）保守落安全侧。 */
export function envPrefixSpan(tokens, start, hatches = []) {
  let i = start;
  let auth = false;
  let sPayload = null;
  const assignment = (t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t);
  let inEnv = false;
  let optionsDone = false;
  while (i < tokens.length) {
    const t = tokens[i];
    if (isEnvWord(t)) {
      inEnv = true;
      optionsDone = false; // 每个 env 自带一轮选项期
      i += 1;
      continue;
    }
    if (assignment(t)) {
      if (hatches.includes(t)) auth = true;
      i += 1;
      continue;
    }
    if (inEnv && !optionsDone && t === '--') { optionsDone = true; i += 1; continue; }
    if (inEnv && !optionsDone && /^-/.test(t)) {
      // -S/--split-string 的值是「拆分后即所执行命令」的一个 shell 词：值内空格会被 tokenizer
      // 切断（`env -S "FOO=1 git push"` 的值是一个引号词），按「词内剩余 + 行内余部」重组，
      // 交回调用方递归评估（重组是保守超集：真命令同时被主循环的命令位扫描覆盖）
      const sAttached = /^-S(.+)$/.exec(t) ?? /^--split-string=(.+)$/.exec(t);
      if (sAttached) sPayload = (sAttached[1] + ' ' + tokens.slice(i + 1).join(' ')).trim();
      else if (t === '-S' || t === '--split-string') sPayload = tokens.slice(i + 1).join(' ');
      i += 1;
      if ((t === '-u' || t === '--unset') && i < tokens.length && !tokens[i].includes('=')) i += 1;
      continue;
    }
    break; // 命令位
  }
  return { i, auth, sPayload };
}

/** 词归一：剥引号与反斜杠（"push"、pu\sh 到 git 那里都是 push）——供仍按裸文本切词的调用方使用。 */
const normWord = (t) => String(t ?? '').replace(/["'\\]/g, '');

/**
 * 近似 shell 分词（够用即可，拿不准的落安全侧）。返回：
 *   words     引号成对剥除后的词——引号内不分词、相邻拼接（"fin"ish → finish），引号外的 \x 按 x
 *   sepWords  同上，但引号外的反斜杠当路径分隔符（.dockmaster\scripts\x.mjs → .dockmaster/scripts/x.mjs）
 *   bare      与输入等长的「引号外字符」文本（引号内置空格）——分隔符、重定向这类语法位只在这里认
 * 为什么需要它：规则按裸文本匹配时，引号与反斜杠这些 shell 语法本身就是绕过面——`node -"e" "…"`、
 * `--eval\=…`、`fin\ish` 到 shell 那里分别是 -e、--eval=…、finish（2026-12-19 红队复查实测：
 * 此前两个字符就能击穿内联代码规则与引擎控制面规则）。不求值参数展开与命令替换：命令替换由
 * nestedCommandPayloads 另行递归评估，命令位上是展开结果的另行拒绝（expanded-command）。
 */
export function shellWords(seg) {
  const s = String(seg ?? '');
  const n = s.length;
  const bareChars = new Array(n).fill(' ');
  const words = [];
  const sepWords = [];
  let cur = '';
  let sep = '';
  let quote = null;
  let ansiC = false; // $'…'（bash / zsh / ksh）：引号里的反斜杠转义会被解释
  const push = () => {
    if (cur !== '') { words.push(cur); sepWords.push(sep); }
    cur = '';
    sep = '';
  };
  for (let k = 0; k < n; k++) {
    const c = s[k];
    if (quote === "'") {
      if (c === "'") { quote = null; ansiC = false; }
      else if (ansiC && c === '\\' && k + 1 < n) {
        const d = ansiEscape(s, k + 1);
        cur += d.ch;
        sep += d.ch;
        k += d.len;
      } else { cur += c; sep += c; }
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && k + 1 < n && '$`"\\\n'.includes(s[k + 1])) { cur += s[k + 1]; sep += s[k + 1]; k += 1; }
      else { cur += c; sep += c; }
      continue;
    }
    // $'…' / $"…"：按对应的引号处理，$ 只是引用方式的前缀（`node $'-e'` 到 shell 那里就是 -e）
    if (c === '$' && (s[k + 1] === "'" || s[k + 1] === '"')) { quote = s[k + 1]; ansiC = s[k + 1] === "'"; k += 1; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '\\' && k + 1 < n) {
      if (s[k + 1] === '\n') { k += 1; continue; } // 行尾续行：整体消失，不留分隔符
      cur += s[k + 1];
      sep += `/${s[k + 1]}`;
      k += 1;
      continue;
    }
    bareChars[k] = c; // 含换行：切段靠 bare 里的分隔符（空格记不记都一样，换行必须记）
    if (/\s/.test(c)) { push(); continue; }
    cur += c;
    sep += c;
  }
  push();
  return { words, sepWords, bare: bareChars.join('') };
}

/** $'…' 里的反斜杠转义（\n \t \xHH \uHHHH …）：返回解码后的字符与消耗的长度。 */
function ansiEscape(str, i) {
  const c = str[i];
  const simple = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', e: '\x1b', '\\': '\\', "'": "'", '"': '"' };
  if (c in simple) return { ch: simple[c], len: 1 };
  if (c === 'x' || c === 'u' || c === 'U') {
    const hex = str.slice(i + 1, i + 1 + (c === 'x' ? 2 : c === 'u' ? 4 : 8));
    if (/^[0-9a-fA-F]+$/.test(hex)) {
      const code = parseInt(hex, 16);
      return { ch: code <= 0x7f ? String.fromCharCode(code) : '\ufffd', len: 1 + hex.length };
    }
  }
  return { ch: c, len: 1 };
}

/**
 * 按引号状态切段：分隔符（; & | 换行）只在引号外起作用——提交信息里的 `; git tag …` 是数据不是
 * 命令（此前按正则硬切，`git commit -m "a; git tag b"` 被当成两条命令拦下，而本仓的提交信息
 * 高频提到 git push / tag）。`2>&1` / `&>` 是重定向语法，不是分隔符。
 * pipeIn = 本段承接上一段的管道输出。
 */
export function splitSegments(command) {
  const text = String(command ?? '').replace(/\r\n?/g, '\n');
  const neutral = shellWords(text).bare.replace(/>&|&>/g, '  ');
  const out = [];
  const re = /[;&|\n]+/g;
  let last = 0;
  let separator = '';
  for (let m = re.exec(neutral); m; m = re.exec(neutral)) {
    const piece = text.slice(last, m.index).trim();
    if (piece) out.push({ text: piece, pipeIn: separator.includes('|') });
    separator = m[0];
    last = m.index + m[0].length;
  }
  const tail = text.slice(last).trim();
  if (tail) out.push({ text: tail, pipeIn: separator.includes('|') });
  return out;
}

/** shell 语法字（不是命令）：`{ x; }`、`! x`、`then x`、`do x`……剥掉后按其后的命令评估。 */
const SHELL_SYNTAX_RE = /^(?:\{|\}|!|then|do|else|elif|fi|done|if|while|until)$/;
/** 不取参数的 shell 内建包装：剥掉后按其后的命令评估（`command -v git` 仍只算探测）。 */
const SHELL_BUILTIN_RE = /^(?:command|builtin|exec)$/;
/**
 * 「再起一条命令」的包装头：各自的参数语法不同（timeout <时长> <命令>、sudo -u <用户> <命令>、
 * nice -n <值> <命令>……），文本层解析不可靠——自治会话里一律拒（2026-12-19 红队复查：
 * `nohup node x`、`timeout 30 node x` 让解释器规则与引擎控制面规则整体落空）。
 */
const COMMAND_WRAPPER_RE = /^(?:sudo|doas|nohup|time|nice|eval|watch|timeout|parallel|script|strace|ltrace|su|pkexec|caffeinate|arch|setsid|stdbuf|ionice|taskset|chrt|prlimit|flock|unshare|nsenter|systemd-run|firejail|proxychains|proxychains4|torsocks|torify|open|start|Start-Process|Start-Job|Start-ThreadJob|iex|Invoke-Expression|icm|Invoke-Command)$/i;
/** 「对其结果再执行一条命令」的谓词：find 家族的 -exec 系——被执行命令的语法依赖位置，文本层不解析。 */
const EXEC_PREDICATE_RE = /^-(?:exec|execdir|ok|okdir)$/i;
/** 词里的 shell 展开（$VAR、${…}、$(…)、反引号）。判定 flag / 子命令是否「由展开拼成」时先去掉它：
 *  `-e$X`、`${X}-e`、`--import=$X` 在变量为空时就是 -e / --import=。 */
const EXPANSION_RE = /\$\{[^}]*\}|\$\([^)]*\)|\$[A-Za-z_@#*?$!-][A-Za-z0-9_]*|`[^`]*`/g;
const stripExpansions = (t) => String(t ?? '').replace(EXPANSION_RE, '');
const hasExpansion = (t) => /[$`]/.test(String(t ?? ''));

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const isAssignment = (t) => ASSIGNMENT_RE.test(String(t ?? ''));

/**
 * 危险的赋值前缀：`GIT_EDITOR='sh -c …' git commit`、`GIT_CONFIG_COUNT=… git commit`、
 * `NODE_OPTIONS=--import=… node x.mjs`、`GIT_EXTERNAL_DIFF=… git diff` 分别等价于被拒的
 * `git -c`、`node --import` 与任意命令执行（2026-12-19 红队复查实测）。不关编辑器的形态留出路口：
 * `GIT_EDITOR=true` 这类「只是让 git 不开编辑器」的取值放行（rebase --continue 在 headless 下需要）。
 */
const SAFE_ENV_ASSIGNMENT_RE = /^(?:GIT_(?:EDITOR|SEQUENCE_EDITOR|PAGER)|EDITOR|VISUAL|PAGER)=(?:true|:|cat)$/;
const DANGEROUS_ENV_NAME_RE = /^(?:GIT_[A-Z0-9_]+|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_NO_WARNINGS|PYTHON[A-Z_]*|PERL5[A-Z_]*|RUBY[A-Z_]*|BUN_INSPECT|DENO_[A-Z_]+|BASH_ENV|ENV|PROMPT_COMMAND|LD_[A-Z_]+|DYLD_[A-Z_]+|NPM_CONFIG_[A-Z_]+|npm_config_[a-z_]+|PATH|CDPATH|IFS|SHELL)$/;

/** git 本体按 basename 认：git / git.exe / /usr/bin/git / "git"（大小写不敏感——Windows 与 macOS 的文件系统不区分）。 */
const isGitWord = (t) => /^git(?:\.exe)?$/i.test(basename(normWord(t)));

/** 旧式连字符程序名（git-push origin main）与 git <子命令> 是同一件事。 */
const DASHED_GIT_RE = /^git-([a-z][a-z-]*)(?:\.exe)?$/i;

/** 包装头：这些命令/关键字之后的 git 不是命令位上的 git（command / sudo / nohup / time … 与
 *  shell 的 then/do/!/{），文本层对「实际执行哪条 git」没有把握。evaluateSegments 已先剥掉
 *  shell 语法字与内建包装、并拒绝再起命令的包装头，这里留给直接调用 gitCommandTokens 的调用方。 */
const GIT_WRAP_HEAD_RE = /^(?:command|exec|builtin|sudo|doas|nohup|time|nice|eval|watch|timeout|parallel|then|do|else|elif|!|\{)$/i;
/** find 家族的执行谓词：`find . -exec git push {} \;`——git 紧跟在谓词之后。 */
const GIT_EXEC_PREDICATE_RE = /^-(?:exec|execdir|ok|okdir)$/i;

/** 段内是否出现 find 家族的执行谓词（-exec 及其变体）。 */
const effHasExecPredicate = (ws) => ws.some((t) => EXEC_PREDICATE_RE.test(t));

/** 能执行代码的目标词：解释器、npx、npm 家族、git、引擎脚本、脚本文件。xargs 之后出现即拒。 */
function isCodeLauncher(word) {
  const base = basename(String(word ?? ''));
  return INTERPRETER_RE.test(base) || NPX_RE.test(base) || NPM_FAMILY_RE.test(base) || isGitWord(word)
    || SCRIPT_EXT_RE.test(String(word ?? '')) || engineScriptMatch(word) !== null;
}

/**
 * git 命令解析：env/赋值前缀剥离（envPrefixSpan）→ xargs 包装剥离 → git [flag 参数...]
 * <子命令> <参数...>，兼容 -C repo / -c a=b 等带值 flag。`VAR=x git push`、`env -i git push`、
 * `… | xargs git push` 均曾被判「非 git 命令」漏拦（2026-10-31 评测集问题 1/3）。
 * 返回 null（不是 git 命令）或 { sub, args, viaXargs, foreignExec }：sub 为第一个子命令（没有子
 * 命令时为 null——经 xargs 时它来自标准输入，调用方据此拒）；args 是子命令之后的参数词；
 * foreignExec = 指定了别处的 git 可执行目录（--exec-path=<dir> / GIT_EXEC_PATH）——旧版 git 的
 * 子命令是外部脚本，等于让 git 去跑那个目录里的程序。
 * 2026-12-19 审查收口（此前只认「命令位恰为字面量 git」，以下形态都被判成非 git 命令而放行）：
 *   obfuscated     git 本体不是字面量 git（/usr/bin/git、"git"、git.exe）——白名单按字面量写，形态一变即绕过
 *   wrapped        git 经包装头/执行谓词间接调用（command git push、sudo git push、find -exec git …）
 *   inlineConfig   带 -c / --config-env 临时配置——能改写别名/编辑器/分页器/凭据助手，等于间接执行任意命令
 *   elsewhere      带 -C / --git-dir / --work-tree 把操作落到别的检出——`git -C <主仓> commit` 等于直接往基准分支提交
 */
export function gitCommandTokens(cmd) {
  const tokens = String(cmd).trim().split(/\s+/);
  const { i: start } = envPrefixSpan(tokens, 0);
  let j = start;
  let foreignExec = tokens.slice(0, start).some((t) => /^GIT_EXEC_PATH=/.test(t));
  // xargs 包装：xargs 之后只要出现 git 这个词就按「git 经 xargs 调用」论处（调用方一律拒）——
  // xargs 的取值 flag 因平台而异（-J / -d / -I…），按 flag 逐词推断哪个是命令并不可靠
  if (/^xargs(\.exe)?$/i.test(basename(tokens[j]))) {
    if (tokens.slice(j + 1).some(isGitWord)) return { sub: null, args: [], viaXargs: true, foreignExec: false };
    return null;
  }
  const words = tokens.map(normWord);
  // command -v / -V git 只是查 git 在不在，不执行它
  const probeOnly = /^command$/i.test(words[j]) && ['--', '-v', '-V'].includes(words[j + 1]);
  const wrapped = !probeOnly && (
    (GIT_WRAP_HEAD_RE.test(words[j]) && tokens.slice(j + 1).some(isGitWord))
    || words.slice(j + 1).some((t, k) => isGitWord(t) && GIT_EXEC_PREDICATE_RE.test(words[j + k]))
  );
  if (wrapped) return { sub: null, args: [], viaXargs: false, foreignExec: false, wrapped: true };
  if (!isGitWord(tokens[j])) return null;
  if (tokens[j] !== 'git') return { sub: null, args: [], viaXargs: false, foreignExec: false, obfuscated: true };
  const marks = {};
  for (let k = j + 1; k < tokens.length; k++) {
    const t = normWord(tokens[k]);
    if (t === '-c' || t === '--config-env' || t.startsWith('--config-env=')) {
      marks.inlineConfig = true;
      if (!t.includes('=')) k += 1; // 带值 flag：跳过它的参数
      continue;
    }
    if (t === '-C' || t === '--git-dir' || t === '--work-tree' || t.startsWith('--git-dir=') || t.startsWith('--work-tree=')) {
      marks.elsewhere = true;
      if (!t.includes('=')) k += 1; // 带值 flag：跳过它的参数
      continue;
    }
    if (t === '--exec-path' || t.startsWith('--exec-path=')) marks.foreignExec = true;
    if (t.startsWith('-')) continue; // --quiet 等无值 flag
    const args = tokens.slice(k + 1).map(normWord);
    return { sub: t, args, viaXargs: false, foreignExec: !!marks.foreignExec, ...passMarks(marks) }; // 第一个子命令
  }
  return { sub: null, args: [], viaXargs: false, foreignExec: !!marks.foreignExec, ...passMarks(marks) };
}

/** gitCommandTokens 只在标记位为真时才带上对应键（既有调用方按形状做深比较）。 */
function passMarks(marks) {
  const out = {};
  if (marks.inlineConfig) out.inlineConfig = true;
  if (marks.elsewhere) out.elsewhere = true;
  return out;
}

/**
 * 自治会话许可的 git 子命令（2026-12-19 红队复查：此前只拒 push / tag 两个名字——`git send-pack <主仓> HEAD:refs/heads/main`
 * 就能把发布分支挪走，`fetch .` / `update-ref` / `checkout --ignore-other-worktrees` 能改写基准分支，
 * `difftool --extcmd` / `filter-branch` 是无配置的任意命令执行，`update-index --assume-unchanged` 能让
 * 「与 HEAD 一致」的校验失真）。改白名单，与 claude 后端的工具白名单（claude-headless.mjs 的
 * BASE_TOOL_PATTERNS：add / commit / diff / status / log / show / rebase）同一口径，再补一组只读查询——
 * 不带工具白名单的后端（zcode / dsh）由此拿到与 claude 相同的 git 许可面。
 * 表外的内置子命令一律拒；别名与自定义命令（git lfs …）同样拒。另有限定形态的见 GIT_RESTRICTED_FORMS。
 */
const GIT_WORKER_SUBCOMMANDS = new Set((
  'add stage commit diff status log show rebase push tag merge checkout branch worktree config '
  + 'blame grep ls-files rev-parse rev-list merge-base describe shortlog ls-tree cat-file show-branch name-rev '
  + 'for-each-ref check-ignore check-attr check-ref-format verify-commit verify-tag count-objects diff-tree diff-files '
  + 'diff-index cherry patch-id interpret-trailers stripspace hash-object help version whatchanged show-ref restore'
).split(' '));

/** 许可但限定形态的子命令：只认只读 / 收尾形态，其余参数一律拒。 */
const GIT_RESTRICTED_FORMS = {
  checkout: (args) => args.includes('--'), // 只认还原路径形态（git checkout -- <路径>）；切分支会绕过合并闸门直改基准分支
  branch: (args) => !args.some((a) => /^-{1,2}(?:d|D|m|M|c|C|delete|move|copy|edit-description|u|set-upstream-to|unset-upstream)(?:$|\b)/.test(a)), // 只读列举
  worktree: (args) => args[0] === 'list', // 增删移 worktree 会破坏别的任务
};

/** git config 的写形态：带写 flag，或给出「名字 + 取值」两个位置参数（读只有名字一个）。
 *  显式带读 flag（--get / --list …）的按读论处——`--file <文件> --get <名字>` 的位置参数是文件不是取值。
 *  flag 按前缀从严识别（git 接受无歧义缩写：--unset-a、--remo）。 */
export function isGitConfigWrite(args) {
  const WRITE_FLAGS = ['--add', '--unset', '--unset-all', '--replace-all', '--edit', '--rename-section', '--remove-section'];
  const READ_FLAGS = ['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '--name-only', '--show-origin', '--show-scope', '--default'];
  const words = (args ?? []).map(String);
  const abbrev = (list, a) => list.some((f) => (a === '-e' && f === '--edit') || (a.startsWith('--') && a.length >= 3 && f.startsWith(a)));
  if (words.some((a) => abbrev(WRITE_FLAGS, a))) return true;
  if (words.some((a) => a === '-l' || abbrev(READ_FLAGS, a))) return false;
  return words.filter((a) => !a.startsWith('-')).length >= 2;
}

/**
 * 引擎脚本路径的识别：一个词的两种读法都试——反斜杠当分隔符（Windows 写法 .dockmaster\scripts\x.mjs）
 * 与当转义符（feature-branch\.mjs）——并且先按路径语义归一（折叠 //、./、../：.dockmaster//scripts/./x.mjs
 * 与 .dockmaster/scripts/x.mjs 是同一个文件；2026-12-19 红队复查：不归一时这些变体都不命中）。
 * 返回匹配到的脚本名（小写），不是引擎控制面脚本返回 null。
 */
const ENGINE_SCRIPT_RE = /\.dockmaster\/scripts\/(orchestrator|feature-branch|init|host-sync|approval-listener)\.mjs$/i;
function engineScriptMatch(word, sepView) {
  for (const c of new Set([String(word ?? ''), String(sepView ?? '')])) {
    const m = ENGINE_SCRIPT_RE.exec(path.posix.normalize(c.replace(/\\/g, '/')));
    if (m) return m[1].toLowerCase();
  }
  return null;
}

/**
 * 引擎控制面入口裁决（纯文本）：状态机与合并闸门归编排器闭环与人工——worker 自己跑
 * approve / finish 等于给自家改动盖章（2026-12-19 审查：`finish --skip-test`、`approve`
 * 对 worker 会话的裁决都是放行，且没有任何「人在环」凭据）。只认脚本路径 + 子命令：
 *   orchestrator.mjs / approval-listener.mjs            整体拒
 *   feature-branch.mjs start|finish|queue|train|backport 拒（list 只读，放行）
 *   init.mjs init|new|upgrade|migrate                   拒（接入类操作；doctor / profile / refresh-lock 放行——
 *                                                       worker 改了引擎文件要在本分支重签锁才过得了门禁，重签结果进 diff 受 L2 审查）
 *   host-sync.mjs --install-machine                     拒（写用户级配置，影响本机所有项目；项目级同步只写本检出，放行）
 * 引擎的验证类脚本（run-tests / portability-lint / skill-doctor …）不在其列。
 * @returns {null | {allowed:false, rule:string, reason:string, advice:string}}
 */
export function engineControlVerdict(seg, sepSeg = seg) {
  const parsed = shellWords(seg);
  return engineControlWords(parsed.words, shellWords(sepSeg).sepWords);
}

/** engineControlVerdict 的词数组形态（evaluateSegments 已分好词时直接传，不重复分词）。 */
function engineControlWords(words, sepWords) {
  if (!words.length) return null;
  const { i } = envPrefixSpan(words, 0);
  const head = basename(words[i] ?? '');
  let k = -1;
  if (INTERPRETER_RE.test(head)) {
    // 解释器 + 脚本：在余下的词里找引擎脚本路径本身（不猜哪个词是脚本——带值 flag 的取值
    // 会被当成脚本名而漏判）；内联代码形态已由 interpreterInlineVerdict 先拦
    k = words.findIndex((t, idx) => idx > i && engineScriptMatch(t, sepWords[idx]) !== null);
  } else if (SCRIPT_EXT_RE.test(head)) {
    k = i; // 直接执行（./x.mjs、/abs/x.mjs）
  }
  if (k < 0) return null;
  const tool = engineScriptMatch(words[k], sepWords[k]);
  if (!tool) return null;
  const deny = (detail) => ({
    allowed: false,
    rule: 'engine-control',
    reason: `自治会话不得直接调用引擎控制面（${tool}.mjs${detail}）：队列状态机、合并闸门与宿主注册归编排器闭环与人工闸门——worker 自己 approve / finish 等于给自家改动盖章`,
    advice: '任务卡范围内的工作完成后按契约块自报；合并与批准由编排器或人工执行。',
  });
  const rest = words.slice(k + 1);
  const opaque = (t) => /[$`]/.test(t); // shell 展开：展开出来是什么文本层看不见
  const first = rest[0] ?? '';
  const subTok = rest.find((t) => !t.startsWith('-')) ?? '';
  const sub = subTok.toLowerCase();
  const flags = rest.filter((t) => t.startsWith('-'));
  let denied = false;
  if (tool === 'orchestrator' || tool === 'approval-listener') denied = true;
  else if (tool === 'feature-branch') denied = opaque(subTok) || ['start', 'finish', 'queue', 'train', 'backport'].includes(sub);
  else if (tool === 'init') {
    // flag 之后还可以跟位置参数（`init --defaults x` 实跑的是 init）：第一个词就是子命令，flag 开头即默认子命令
    denied = opaque(first) || first === '' || first.startsWith('-') || ['init', 'new', 'upgrade', 'migrate'].includes(first.toLowerCase());
  } else if (tool === 'host-sync') {
    denied = flags.some((t) => opaque(t) || t.toLowerCase() === '--install-machine');
  }
  return denied ? deny(subTok && !opaque(subTok) && !subTok.startsWith('-') ? ` ${sub}` : '') : null;
}

/** git 子命令（gitCommandTokens 的常用切片）：非 git 命令返回 null。 */
export function gitSubcommand(cmd) {
  return gitCommandTokens(cmd)?.sub ?? null;
}

/**
 * `git rebase` 的参数裁决（worker 白名单放行 rebase 后的红线收口，2026-12-12 独立审查阻塞项）：
 * 自治会话里的 rebase 只用来把当前检出的分支同步到基准——不开编辑器、不执行任意命令、不动别的分支。
 *   --exec / -x（含 =形态、缩写 --ex…、短选项簇）    每个提交后跑任意 shell，等于把发布红线整个让出去
 *   -s / --strategy 取值不在内置策略里                git 会去执行 git-merge-<取值> 这个外部程序
 *   --update-refs（含缩写）                          顺手改写别的分支引用
 *   -i / --interactive / --edit-todo（含缩写）        开编辑器：headless 下只会挂到超时
 *   --root                                            从根提交重放整条历史，不是「同步到基准」；带分支时动的还不是当前分支
 *   第二个位置参数 <branch>（`git rebase a b`、`--onto a b <branch>`、`git rebase - b`）  rebase 的不是当前分支
 *     —— 单独的 `-` 是 `@{-1}`（上一次检出的分支）的速记，git 同样把它当 upstream，按位置参数计
 * 取值与选项分离的选项（--onto / --strategy / -X / --empty…，含缩写）后面那个词不算位置参数；
 * `--opt=value` 形态的取值已附着，**不再吞下一个词**（`--onto=X -xcmd` 曾因此漏拦）；认不出的词形
 * 一律按位置参数计（宁可多拦）。词先剥引号与反斜杠（"--e"xec、-\x 到 git 那里都是 --exec / -x）；
 * 受限选项按「是它的前缀」从严识别（--ex 即 --exec；git 本就不接受的歧义缩写一并拒）。
 * 返回拒绝理由；null = 放行。
 */
export function rebaseVerdict(args) {
  const RESTRICTED = ['--exec', '--edit-todo', '--interactive', '--update-refs', '--root'];
  const VALUE_OPTIONS = ['--onto', '--strategy-option', '--whitespace', '--empty'];
  const MERGE_STRATEGIES = new Set(['recursive', 'ort', 'resolve', 'octopus', 'ours', 'subtree']);
  // --strategy 及其缩写；`--strategy-…` 开头的是 --strategy-option（取值是合并选项，不是策略名）。
  // 两边都匹配的缩写（--st）git 本就判歧义报错，这里按策略名校验取值，落安全侧
  const isStrategyOption = (name) => '--strategy'.startsWith(name) && !name.startsWith('--strategy-');
  const deny = (what) => `git rebase ${what}：自治会话里的 rebase 只用来同步当前检出的分支——不带 --exec/-x、--update-refs、--root、交互形态（-i / --interactive / --edit-todo），也不带第二个分支参数`;
  const denyStrategy = (value) => `git rebase -s/--strategy ${value}：只认 git 内置的合并策略（${[...MERGE_STRATEGIES].join(' / ')}）——自定义策略名会让 git 去执行 git-merge-<名字> 这个外部程序`;
  let positionals = 0;
  let expectValue = false; // 下一个词是取值（不计位置参数）
  let expectStrategy = false; // 下一个词是 -s / --strategy 的取值
  let optionsDone = false;
  for (const raw of args) {
    const tok = String(raw).replace(/["'\\]/g, '');
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (expectStrategy) {
      expectStrategy = false;
      if (!MERGE_STRATEGIES.has(tok)) return denyStrategy(tok);
      continue;
    }
    if (!optionsDone && tok === '--') {
      optionsDone = true;
      continue;
    }
    if (!optionsDone && tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const name = eq >= 0 ? tok.slice(0, eq) : tok;
      if (RESTRICTED.some((o) => o.startsWith(name))) return deny(tok);
      if (isStrategyOption(name)) {
        if (eq >= 0 && !MERGE_STRATEGIES.has(tok.slice(eq + 1))) return denyStrategy(tok.slice(eq + 1));
        if (eq < 0) expectStrategy = true;
      } else if (eq < 0 && VALUE_OPTIONS.some((o) => o.startsWith(name))) {
        expectValue = true;
      }
      continue;
    }
    if (!optionsDone && tok.startsWith('-')) {
      if (tok === '-') { // @{-1} 的速记：按位置参数计（`git rebase - develop` 动的是 develop）
        positionals += 1;
        continue;
      }
      for (let k = 1; k < tok.length; k++) {
        const ch = tok[k];
        if (ch === 'x' || ch === 'i') return deny(tok);
        if (ch === 's') { // -s<策略>：取值附着在后面；没附着则下一个词是取值
          const attached = tok.slice(k + 1);
          if (attached) {
            if (!MERGE_STRATEGIES.has(attached)) return denyStrategy(attached);
          } else {
            expectStrategy = true;
          }
          break;
        }
        if (ch === 'X' || ch === 'C') { // 取值附着在后面，或写成下一个词（-X ours / -C 3）
          if (k === tok.length - 1) expectValue = true;
          break;
        }
        if (ch === 'S') break; // 可选取值只认附着形态（-S<keyid>）：下一个词不是它的值
      }
      continue;
    }
    positionals += 1;
  }
  return positionals >= 2 ? deny('<branch> 位置参数') : null;
}

/** 发版授权 hatch（`<envPrefix>_ALLOW_RELEASE=1` 命令前缀）唯一放行的形态——
 *  推 main / master / develop（发布分支与收尾对齐）、推/删 v<semver> tag、打 annotated / 删本地 v<semver> tag。
 *  --tags、force push、其他分支/ref、多 ref、轻量 tag、npm publish 永不在白名单。 */
const RELEASE_TAG = 'v\\d+\\.\\d+\\.\\d+';
const RELEASE_ALLOW = [
  new RegExp(`^git push origin main$`),
  new RegExp(`^git push origin master$`),
  new RegExp(`^git push origin develop$`),
  new RegExp(`^git push origin ${RELEASE_TAG}$`),
  new RegExp(`^git push origin :refs/tags/${RELEASE_TAG}$`),
  new RegExp(`^git tag -a ${RELEASE_TAG} -m .+$`),
  new RegExp(`^git tag -d ${RELEASE_TAG}$`),
];

/** shell 包装段（bash/sh/zsh [-lc] '载荷'，兼容 env 前缀与绝对路径）的载荷提取：非包装返回 null。
 *  env 前缀经 envPrefixSpan 解析（认自身 flag：`env -i bash -c …` 曾因 -i 占位漏识别包装）；
 *  here-string（`bash <<< '载荷'`）与 -c 同为「shell 执行一段文本」的包装形态，一并提取
 *  （here-string 附着词 `<<<git …` 保守按整串载荷处理）。
 *  换行切段后载荷必落在单段内（换行本身也是切段符，heredoc 体各行已各自成段），token
 *  重组后剥首尾引号交回递归评估。 */
export function shellWrapperPayload(seg) {
  const tokens = String(seg).trim().split(/\s+/);
  const { i } = envPrefixSpan(tokens, 0);
  // shell 名按 basename 判定（/bin/bash、/usr/local/bin/zsh、C:\tools\bash 等绝对路径同认）
  if (!/^(?:ba|z|)sh(\.exe)?$/i.test(basename(tokens[i]))) return null;
  for (let j = i + 1; j < tokens.length; j++) {
    const tok = tokens[j];
    const hereString = /^<{3}/.test(tok);
    // -c 可藏在选项簇里（bash -lc "…"、zsh -xc '…'）：簇里带 c 即执行其后那段文本
    const dashC = tok === '-c' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok);
    if (dashC || hereString) {
      // 载荷保留 env 前缀 token（含 AGENTS_ALLOW_RELEASE 授权 hatch——白名单形态在包装内同样有效），
      // 只剥掉 shell 本体与 -c；首尾参数的引号会破坏后续 gitSubcommand 的 token 判定，分别剥掉
      const args = hereString ? [tok.slice(3), ...tokens.slice(j + 1)].filter(Boolean) : tokens.slice(j + 1);
      if (args.length) {
        args[0] = args[0].replace(/^['"]/, '');
        args[args.length - 1] = args[args.length - 1].replace(/['"]$/, '');
      }
      const payload = [...tokens.slice(0, i), ...args].join(' ').trim();
      return payload || null;
    }
    if (!tok.startsWith('-')) continue; // 取值选项的值（-o pipefail、--rcfile <文件>）：接着找 -c
  }
  return null; // 无 -c 的交互式调用：无载荷
}

/** npm/yarn/pnpm publish 检测：首词（经 env 前缀剥离，按 basename 认 .cmd/.js 包装与
 *  绝对路径）为 npm 家族，且其后任意裸词位出现 publish——`npm --registry=… publish` /
 *  `npm -w pkg publish` 曾因「publish 紧跟 npm」的相邻正则漏拦（2026-10-31 评测集问题 4）。
 *  保守近似：`npm run publish`、`npm install publish`（包名恰为 publish 的罕见形态）同样
 *  拦，落安全侧。 */
export function isPublishCommand(seg) {
  const tokens = String(seg).trim().split(/\s+/);
  const { i } = envPrefixSpan(tokens, 0);
  if (!/^(?:npm|yarn|pnpm)(?:\.(?:cmd|js|exe))?$/i.test(basename(tokens[i]))) return false;
  return tokens.slice(i + 1).includes('publish');
}

// ---------------------------------------------------------------------------
// 解释器旁路收敛（P0，2026-12-07 架构审查项）
// ---------------------------------------------------------------------------
// 威胁模型：worker 权限白名单放行裸 `node`/`npx`（backends/claude-headless.mjs
// allowedTools），而本文件的 push/tag 判定只看「首词是否为 git」（gitSubcommand）。
// 二者组合成完整旁路：
//   node -e "require('child_process').execSync('git push origin master')"
//   Write(scratch/x.mjs) → node scratch/x.mjs
// 命令文本首词非 git → 不触发 push/tag 判定；triggersScriptExecGuard 此前只认 npm 家族
// 与 testCmd/buildCmd 前缀 → 也不触发 scriptsTamper/hookIntegrity 环境校验。
// 「发布动作永远人工」这条硬红线在自治会话中可被完整绕过。
//
// 收敛三层（与既有「间接旁路收敛」同哲学，fail-closed）：
//   ① 内联代码 flag 一律 deny（evaluateSegments 内，纯文本判定，不需要 cwd）；
//   ② 解释器执行脚本文件必须「已提交进 HEAD 且未被再改动」（interpreterScriptVerdict，需
//      sessionCwd）——worker 现写现跑、或只 git add 未 commit 的脚本都进不来；已提交的脚本
//      进 diff，受 classifyChange 与 LLM 审查覆盖；
//   ③ npx/dlx 只能跑 package.json 已声明的依赖（本仓无 package.json = 一律拦）。
// 三层都不依赖 prompt 自觉，且每层都有对应单测（tests/policy.test.mjs）。

/** 解释器首词（含 Windows 包装后缀）。python 系含 py/python3；pwsh/powershell/cmd 覆盖
 *  Windows shell；ruby/perl/php 覆盖常见脚本语言。 */
export const INTERPRETER_RE =
  /^(?:node|nodejs|deno|bun|python|python3|py|pwsh|powershell|cmd|ruby|perl|php)(?:\.(?:exe|cmd|js|bat))?$/i;

/** 内联代码 flag（独立词形态）。-e/--eval（node/bun/ruby/perl）、-p/--print（node 求值并打印）、
 *  -c/--command（python/pwsh）、-r/--require（node 预加载任意模块 = 任意代码执行）、-r（php 内联）、
 *  --import/--loader/--experimental-loader（node ESM 预加载）、-Command 与 -EncodedCommand
 *  （PowerShell）、/c 与 /k（cmd）。 */
const INLINE_FLAG_RE =
  /^(?:-e|--eval|-p|--print|-c|--command|-r|--require|--import|--loader|--experimental-loader|-Command|-EncodedCommand|-EncodedArguments|-enc|\/c|\/k)$/i;

/** 内联代码 flag（= 附着形态）：--eval=… / --print=… / --command=… / --require=… / --import=…。 */
const INLINE_ATTACHED_RE = /^--(?:eval|print|command|require|import|loader|experimental-loader|eval-file)=/i;

/** npx 系首词（跑 registry 包 = 任意代码执行面）。 */
const NPX_RE = /^(?:npx|bunx|pnpmx)(?:\.(?:exe|cmd|js))?$/i;

/** 脚本文件扩展名（判定「解释器 + 脚本路径」形态）。 */
const SCRIPT_EXT_RE = /\.(?:mjs|cjs|js|jsx|ts|tsx|py|pyw|ps1|psm1|sh|bash|zsh|rb|pl|php|bat|cmd)$/i;

const stripQuotes = (t) => String(t ?? '').replace(/^['"]/, '').replace(/['"]$/, '');

/**
 * 解释器内联代码裁决（纯文本，不需要 cwd；在 evaluateSegments 内逐段调用）。
 * 命中即 deny —— 内联代码的载荷对文本策略层完全不可见，是最直接的旁路面。
 * @returns {null | {allowed:false, rule:string, reason:string, advice:string}}
 */
export function interpreterInlineVerdict(seg) {
  const { words } = shellWords(seg);
  if (!words.length) return null;
  const { i } = envPrefixSpan(words, 0);
  const head = basename(words[i] ?? '');
  const isNpx = NPX_RE.test(head);
  if (!INTERPRETER_RE.test(head) && !isNpx) return null;
  const rest = words.slice(i + 1);
  const deny = (flag, what) => ({
    allowed: false,
    rule: 'interpreter-inline',
    reason: `解释器 ${head} ${what} ${flag}——载荷对红线判定不可见（可夹带 git push/tag/监听受保护端口），一律拦截`,
    advice: '改用已纳入 git 的脚本文件（先提交，再执行），或把验证命令写进 workflow.json 的 testCmd/buildCmd/lintCmd/typecheckCmd。',
  });
  // deno/bun 的 eval 子命令（无 flag 形态）
  if (/^(?:deno|bun)$/i.test(head)) {
    const sub = rest.find((t) => !t.startsWith('-'));
    if (sub && /^(?:eval|repl)$/i.test(sub)) return deny(sub, '携带内联代码子命令');
  }
  for (const t of rest) {
    // 词已经过 shell 分词：-"e"、-e''、--eval\=…、$'-e' 到这里都是 -e / --eval=…（2026-12-19 红队复查的击穿形态）。
    // 再按「去掉展开后的词形」判一遍：-e$EMPTY、${X}-e、--import=$X 在变量为空时就是内联 flag
    for (const form of new Set([t, stripExpansions(t)])) {
      if (INLINE_FLAG_RE.test(form) || INLINE_ATTACHED_RE.test(form)) return deny(t, '携带内联代码 flag');
      // npx：-c/--call 执行一段命令串，-p/--package 改写包来源（绕开「必须是已声明依赖」的检查）
      if (isNpx && /^--?(?:c|call|p|package)(?:=|$)/i.test(form)) return deny(t, '用');
    }
  }
  return null;
}

/**
 * 解释器脚本执行裁决（环境层，需 sessionCwd；policy-worker 在放行前调用）。
 * 规则：
 *   - 裸解释器无参数（REPL，从 stdin 读代码）→ deny；
 *   - 解释器 + 脚本路径：脚本必须已纳入 git HEAD（`git cat-file -e HEAD:<path>`）且工作区
 *     副本与 HEAD 一致（`git diff --quiet HEAD -- <path>`），并且落在会话仓库内。未跟踪/
 *     仅暂存未提交/已提交后又改动/仓库外脚本一律 deny；
 *   - npx/dlx：目标包必须已在会话仓库 package.json 的依赖里声明；无 package.json → deny。
 * 会话不在 git 仓库（无基线）时整体跳过——与 scriptsTamperVerdict 同口径（测试临时目录零回归）。
 * @returns {null | {allowed:false, rule:string, reason:string, advice:string}}
 */
export function interpreterScriptVerdict(cmd, sessionCwd, cfg = loadWorkflowConfig()) {
  const { words } = shellWords(cmd);
  if (!words.length) return null;
  const { i } = envPrefixSpan(words, 0);
  const head = basename(words[i] ?? '');
  const isNpx = NPX_RE.test(head);
  const shellLike = SHELL_HEAD_RE.test(head); // `bash <脚本>`、`source <脚本>`：执行的脚本文件同样过基线
  if (!INTERPRETER_RE.test(head) && !isNpx && !shellLike) return null;
  const rest = words.slice(i + 1).filter(Boolean);
  if (!rest.length) {
    if (shellLike) return null; // 裸 shell 无 stdin 来源：管道 / 重定向形态已由文本层拦下
    return {
      allowed: false,
      rule: 'interpreter-repl',
      reason: `裸解释器 ${head}（无参数 = REPL，从 stdin 读入代码执行）——等价于任意代码执行面，一律拦截`,
      advice: '把要跑的逻辑写成已纳入 git 的脚本文件（先提交再执行），或用 workflow.json 的 testCmd/buildCmd。',
    };
  }
  // 配置里声明过的验证命令（testCmd/buildCmd/lintCmd/typecheckCmd/uiCheckCmd）
  const declared = [...(cfg?.testCmd ?? []), cfg?.buildCmd, cfg?.lintCmd, cfg?.typecheckCmd, cfg?.uiCheckCmd]
    .filter(Boolean)
    .map((e) => String(e).trim());
  const whole = String(cmd ?? '').trim();
  const isDeclared = declared.some((e) => whole === e || whole.startsWith(`${e} `));
  if (isNpx) {
    // 声明的验证命令（如 `npx vitest run`）包名由配置担保；其余 npx 的目标包必须是已声明依赖
    return isDeclared ? null : npxPackageVerdict(head, rest, sessionCwd);
  }
  // -m/--module（python -m pytest 等）：跑的是已安装模块，worker 在 worktree 里装不了模块
  // （npm install 会被 scriptsTamperVerdict 与网络面挡住），不构成「现写现跑」旁路 → 放行。
  if (rest.some((t) => t === '-m' || t === '--module')) return null;
  if (!sessionCwd) return null;
  const top = gitToplevel(sessionCwd);
  if (!top) return null; // 非仓库会话：无基线可校验，跳过（测试临时目录零回归）
  if (shellLike) {
    // shell：第一个位置参数就是要执行的脚本（-c <文本> 的载荷由文本层递归评估，这里不管）
    if (rest[0] !== undefined && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(rest[0])) return null;
    const script = rest.find((t) => t !== '-' && !t.startsWith('-') && !/^(?:[\d*]*&?)[<>]/.test(t));
    if (!script) return null;
    return scriptBaselineVerdict(head, script, { sessionCwd, top, declared: isDeclared });
  }
  const positional = rest.filter((t) => t !== '-' && !t.startsWith('-'));
  // 脚本位上是目录（含 `.` / `..`）：解释器会跑它的入口文件，看不出跑的是哪份脚本（`node .` 实测可跑未提交的 index.js）
  const first = positional[0];
  if (first && (first === '.' || first === '..' || isDirectoryUnder(sessionCwd, first))) {
    return scriptDeny(head, first, 'interpreter-script-dir', '是目录（解释器会执行它的入口文件）', '写明要执行的脚本文件');
  }
  // 所有像脚本的路径参数都过基线——不猜哪个词是脚本：取值 flag 的值、参数位里的第二个脚本，只要像脚本
  // 就同样校验（`node --conditions a.mjs evil.mjs` 真正执行的是第二个，此前只查第一个非 flag 词）。
  for (const target of positional.filter((t) => SCRIPT_EXT_RE.test(t))) {
    const v = scriptBaselineVerdict(head, target, { sessionCwd, top, declared: isDeclared });
    if (v) return v;
  }
  return null;
}

/** npx / bunx / pnpmx 的目标包必须是会话仓库 package.json 里声明的依赖；无 package.json → deny。 */
function npxPackageVerdict(head, rest, sessionCwd) {
  const pkg = rest.find((t) => !t.startsWith('-'));
  if (!pkg) return null; // npx --version 等
  const top = sessionCwd ? gitToplevel(sessionCwd) : null;
  if (!top) return null; // 非仓库会话：无基线可校验，跳过
  const pkgJsonPath = path.join(top, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) {
    return {
      allowed: false,
      rule: 'npx-undeclared',
      reason: `${head} ${pkg}：会话仓库没有 package.json，无法确认 ${pkg} 是已声明依赖——npx 可从 registry 拉任意包执行，一律拦截`,
      advice: '把依赖写进 package.json 并提交后再跑；或把验证命令写进 workflow.json 的 testCmd/buildCmd。',
    };
  }
  let deps = {};
  try {
    const pj = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8').replace(/^\uFEFF/, ''));
    for (const sec of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      Object.assign(deps, pj?.[sec] ?? {});
    }
  } catch {
    return {
      allowed: false,
      rule: 'npx-undeclared',
      reason: `${head} ${pkg}：package.json 不可解析，无法确认依赖声明（fail-closed）`,
      advice: '修复 package.json 后重试。',
    };
  }
  const name = pkg.startsWith('@') ? pkg.split('/').slice(0, 2).join('/') : pkg.split('/')[0];
  if (!(name in deps)) {
    return {
      allowed: false,
      rule: 'npx-undeclared',
      reason: `${head} ${pkg}：${name} 未在 package.json 依赖里声明——npx 会从 registry 拉包执行（任意代码执行面），一律拦截`,
      advice: `把 ${name} 加进 devDependencies 并提交后再跑；或改用 workflow.json 的 testCmd/buildCmd。`,
    };
  }
  return null;
}

function isDirectoryUnder(cwd, rel) {
  try {
    return fs.statSync(path.isAbsolute(rel) ? rel : path.resolve(cwd, rel)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 单个脚本的基线裁决。基线是 HEAD，不是 index：worker 白名单含 git add——Write(x.mjs) → git add →
 * node x.mjs 三步就能让一个从未被提交、不进任何 diff、不受分级与审查覆盖的脚本通过校验
 * （2026-12-19 审查 P0，此前这里查的是 ls-files 即暂存区）。两条都成立才放行：
 *   ① 已纳入 HEAD（对象库里有这个路径）——未跟踪 / 仅暂存未提交都不算；
 *   ② 工作区副本与 HEAD 是同一个 blob——已提交后又改动的脚本，跑的不是受审查的那份。
 * 声明的验证命令（testCmd 调用的门禁脚本等）只查 ②：未跟踪时无基线可判、仓库外的脚本本就不归
 * 本仓管；但「已提交后被改过」照样拒——改过的门禁脚本未提交就能跑，等于自己给自己判卷。
 */
function scriptBaselineVerdict(head, target, { sessionCwd, top, declared }) {
  const abs = path.isAbsolute(target) ? target : path.resolve(sessionCwd, target);
  // 路径归属交给 git 自己判，不在 Node 侧做任何字符串比对：脚本目录既当 git 的 -C cwd，又用
  // `<rev>:./<文件>` 让 git 按它自己的 cwd 解析（解释器对相对路径的解析与此一致）。Windows 上
  // os.tmpdir() 可能是 8.3 短名而 --show-toplevel 输出长名，Node 侧比对会恒失配。
  const scriptDir = path.dirname(abs);
  const scriptName = path.basename(abs);
  const gitOut = (args) => spawnSync('git', ['-C', scriptDir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const scriptTop = gitOut(['rev-parse', '--show-toplevel']);
  if (scriptTop.status !== 0 || !scriptTop.stdout.trim() || scriptTop.stdout.trim() !== top) {
    // 不在任何仓库，或落在另一个（嵌套的）仓库里——会话仓库的 HEAD 管不到它
    if (declared) return null;
    return scriptDeny(head, target, 'interpreter-script-outside', '不在会话仓库内', '把脚本挪进仓库并提交后再执行');
  }
  const committed = gitOut(['rev-parse', '--verify', '--quiet', `HEAD:./${scriptName}`]);
  if (committed.status !== 0) {
    if (declared) return null;
    return scriptDeny(head, target, 'interpreter-script-untracked', '未纳入 git HEAD', '先提交（git add … && git commit）再重跑');
  }
  // 比对 blob id 而不是 `git diff --quiet HEAD`：后者走 index 的 stat 缓存，
  // `git update-index --assume-unchanged | --skip-worktree` 能让改过的文件看起来没变。
  // hash-object 对工作区文件按路径属性做与提交时相同的 clean 过滤，两者可直接比较。
  const working = gitOut(['hash-object', '--', `./${scriptName}`]);
  if (working.status !== 0 || working.stdout.trim() !== committed.stdout.trim()) {
    return scriptDeny(head, target, 'interpreter-script-dirty', '相对 git HEAD 有未提交改动', '先提交（git add … && git commit）再重跑');
  }
  return null;
}

/** 解释器脚本拒绝裁决（interpreterScriptVerdict 的两个基线分支共用文案骨架）。 */
function scriptDeny(head, target, rule, what, fix) {
  return {
    allowed: false,
    rule,
    reason: `解释器 ${head} 执行的脚本 ${target} ${what}——现写现改现跑的脚本可夹带 git push/tag 等红线动作（命令文本层看不见载荷），一律拦截`,
    advice: `改动确属本任务 → ${fix}（提交后进 diff，受改动分级与 LLM 审查覆盖）；非本意改动 → 还原或删除该文件。`,
  };
}

// ---------------------------------------------------------------------------
// 间接旁路校验（P0：headless worker 红线旁路收敛，2026-11）
// ---------------------------------------------------------------------------
// 威胁模型：worker 有 worktree 内 Edit/Write 权限，命令白名单（npm test/run、testCmd）
// 与 hook 都只看命令文本——worker 可把 git push 夹进 package.json 的 scripts 再跑白名单
// `npm test`（脚本载荷对两层防线不可见），也可篡改 worktree 内 hook/policy 副本使拦截失效。
// 收敛分两层：
//   ① 结构层（claude-headless.writeWorkerSettings）：hook 命令锚定主仓绝对路径——worker
//      写不到主仓，执行的 hook 永远是干净副本；
//   ② 环境层（本节，policy-worker 在放行脚本执行类命令前调用）：
//      - scriptsTamperVerdict：会话仓库 package.json 相对 git HEAD 有未提交改动即拒（提交
//        后的 package.json 改动由 classifyChange 的 L2 人工门禁兜底）；
//      - hookIntegrityVerdict：hook 以 worktree 相对路径运行（回退形态）时，对 hook 自身与
//        policy.mjs 相对 git HEAD 做完整性校验，被改即拒。
// 会话不在 git 仓库（无 HEAD 基线）时整体跳过——无基线即无可篡改的锚，生产 worker 会话
// 恒在 worktree 内，不受影响；测试临时目录也靠这条保持零回归。

const NPM_FAMILY_RE = /^(?:npm|pnpm|yarn|bun)(?:\.(?:cmd|js|exe))?$/i;

/**
 * 判定命令是否落在「会执行 package.json scripts 或配置的 test/build 命令」的放行面
 * （policy-worker 环境校验的触发器）。npm 家族首词（经 env 前缀剥离、按 basename 认
 * 包装与绝对路径）全认——install/rebuild 同样跑生命周期脚本，一并从严；npx 等非家族
 * 首词靠 testCmd/buildCmd 前缀匹配兜住（testCmd 本身来自 workflow.json，worker 篡改
 * 也只影响 hook 读到的配置，CLI 侧 --allowedTools 在 spawn 时已固化，双保险）。
 */
export function triggersScriptExecGuard(cmd, cfg = loadWorkflowConfig()) {
  const c = String(cmd ?? '').trim();
  if (!c) return false;
  const tokens = c.split(/\s+/);
  const { i } = envPrefixSpan(tokens, 0);
  const head = basename(tokens[i]);
  if (NPM_FAMILY_RE.test(head)) return true;
  // 解释器族同样会执行「不可见的载荷」（脚本文件 / 内联代码），纳入环境校验触发面
  // （P0 2026-12-07）：hook 完整性校验与 package.json 篡改校验对解释器命令同样生效。
  if (INTERPRETER_RE.test(head) || NPX_RE.test(head)) return true;
  const entries = [...(cfg.testCmd ?? []), cfg.buildCmd, cfg.lintCmd, cfg.typecheckCmd].filter(Boolean);
  return entries.some((e) => c === e || c.startsWith(`${e} `));
}

/** git 工作树相对 HEAD 的指定路径是否有未提交改动（含已暂存）。
 *  返回 'clean' | 'dirty' | 'no-baseline'（非仓库/未出生 HEAD）| 'error'。 */
function headDiffState(repoDir, pathspecs) {
  const probe = spawnSync('git', ['-C', repoDir, 'rev-parse', '--verify', 'HEAD'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (probe.status !== 0) return 'no-baseline';
  const r = spawnSync('git', ['-C', repoDir, 'diff', '--quiet', 'HEAD', '--', ...pathspecs], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.status === 0) return 'clean';
  if (r.status === 1) return 'dirty';
  return 'error';
}

/** 会话 cwd 所属仓库的 toplevel；不在 git 仓库返回 null。 */
function gitToplevel(cwd) {
  try {
    const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const top = (r.stdout ?? '').trim();
    return r.status === 0 && top ? top : null;
  } catch {
    return null;
  }
}

/** 会话 cwd 所在仓库的「主仓根」：linked worktree 经 --git-common-dir 解析到主 .git；
 *  普通仓库/主仓会话返回仓库自身。git 不可用返回 null。 */
export function mainRepoRootOf(cwd) {
  try {
    const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const common = (r.stdout ?? '').trim();
    if (r.status === 0 && common) {
      const dotGit = path.resolve(cwd, common);
      if (fs.existsSync(dotGit)) return path.dirname(dotGit);
    }
  } catch { /* git 不可用 */ }
  return null;
}

const sameDir = (a, b) => {
  const norm = (p) => path.resolve(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b) && norm(a) !== '';
};

/**
 * package.json / .npmrc 篡改校验：会话仓库的 package.json 或 .npmrc 相对 git HEAD 有未提交改动
 * （含已暂存、未跟踪）→ 拒绝脚本执行类命令（fail-closed）。clean / 无基线 → null（放行）。
 * .npmrc（2026-12-19 红队复查补入）：`node-options=…` / `script-shell=…` 能经它注入执行选项。
 * 按 blob 比对而不走 `git diff`：后者依赖 index 的 stat 缓存，`git update-index --assume-unchanged |
 * --skip-worktree` 能让改过的文件看起来没变。
 */
export function scriptsTamperVerdict(sessionCwd) {
  if (!sessionCwd) return null;
  const top = gitToplevel(sessionCwd);
  if (!top) return null; // 非仓库会话（测试临时目录等）：无基线可校验，跳过
  if (gitStr(top, ['rev-parse', '--verify', '--quiet', 'HEAD']) === null) return null; // 未出生 HEAD：无基线
  const tampered = ['package.json', '.npmrc'].find((rel) => {
    if (!fs.existsSync(path.join(top, rel))) return false;
    const committed = gitStr(top, ['rev-parse', '--verify', '--quiet', `HEAD:./${rel}`]);
    return committed === null || gitStr(top, ['hash-object', '--', `./${rel}`]) !== committed;
  });
  if (!tampered) return null;
  return {
    rule: 'scripts-tamper',
    reason: `${tampered} 相对 git HEAD 有未提交改动（含未跟踪）——npm test/run 会执行其中的 scripts 与配置，未提交的改动一律先拦（防把 git push 等红线夹带进脚本载荷）`,
    advice: `恢复办法：改动确属本任务 → 先提交（git add ${tampered} && git commit）再重跑；非本意改动 → git restore ${tampered} 还原或删除。`,
  };
}

/** git 命令的 stdout（trim）；非 0 退出返回 null。 */
function gitStr(repoDir, args) {
  try {
    const r = spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return r.status === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

/**
 * policy hook 自身完整性校验（结构层的兜底）：hook 命令已锚定主仓时（writeWorkerSettings
 * 的正常路径）hook 副本 worker 写不到，直接放行；当 hook 以 worktree 相对路径运行（回退
 * 形态/旧版 settings）时，对 hook 文件与其 import 的 policy.mjs 相对 git HEAD 做完整性
 * 校验，未提交改动即拒。已提交的守护器改动由 classifyChange 的 GUARD_SELF L2 人工门禁兜底。
 */
export function hookIntegrityVerdict(hookFile, sessionCwd) {
  if (!hookFile || !sessionCwd) return null;
  const hookDir = path.dirname(path.resolve(hookFile));
  const hookRepo = path.resolve(hookDir, '..', '..'); // <repo>/.dockmaster/hooks/x.mjs → <repo>
  const sessionMain = mainRepoRootOf(sessionCwd);
  if (!sessionMain) return null; // 会话不在 git 仓库：无锚点（测试临时目录），跳过
  if (sameDir(hookRepo, sessionMain)) return null; // hook 已是主仓锚定副本（worker 写不到），无需自检
  const rel = (p) => {
    const r = path.relative(hookRepo, path.resolve(p));
    return r.split(path.sep).join('/');
  };
  const state = headDiffState(hookRepo, [rel(hookFile), rel(path.join(hookDir, '..', 'scripts', 'policy.mjs'))]);
  if (state === 'clean' || state === 'no-baseline') return null;
  return {
    rule: 'hook-tamper',
    reason: 'policy hook 自身或其策略文件（.dockmaster/hooks/policy-worker.mjs / .dockmaster/scripts/policy.mjs）相对 git HEAD 有未提交改动——hook 可能被篡改，脚本执行类命令先拦（fail-closed）',
    advice: '恢复办法：改动确属本任务 → 先提交（git add -A && git commit）再重跑；非本意改动 → git checkout -- .dockmaster/hooks/policy-worker.mjs .dockmaster/scripts/policy.mjs 还原。',
  };
}

/** 段内嵌套载荷：命令替换 `$(…)`（括号深度配对）、反引号 `` `…` ``、子壳 `(…)`（段首 '('
 *  剥壳、尾随 ')' 一并剥）——三者的首词不是 git/npm，整段 token 判定罩不住
 *  （`echo $(git push origin main)`、`(git push origin main)` 曾漏拦，2026-10-31 评测集
 *  问题 2）；提取出的载荷交回 evaluateSegments 递归评估。 */
export function nestedCommandPayloads(seg) {
  const s = String(seg);
  const out = [];
  const trimmed = s.trim();
  const stripped = trimmed.replace(/^\(+/, '').replace(/\)+$/, '').trim();
  if (stripped && stripped !== trimmed) out.push(stripped);
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > i + 1) { out.push(s.slice(i + 1, end)); i = end; }
    } else if (s[i] === '$' && s[i + 1] === '(') {
      let d = 1;
      let j = i + 2;
      while (j < s.length && d > 0) {
        if (s[j] === '(') d += 1;
        else if (s[j] === ')') d -= 1;
        j += 1;
      }
      if (d === 0) { out.push(s.slice(i + 2, j - 1)); i = j - 1; }
    }
  }
  return out;
}

/** 破坏性进程词表（受保护端口命中时的拦截依据）。stop-process 是 PowerShell 的
 *  `Stop-Process -Id …`（2026-10-31 评测集问题 6 曾对受保护端口放行）。 */
const DESTRUCTIVE_RE = /\b(?:kill|killall|pkill|taskkill|fuser|stop-process|lsof\s+-t)\b/i;

/** 段级端口红线（2026-10-31 评测集问题 5/6）：status/logs/list 查询豁免与 --port 存在性
 *  都按段独立判定——`<项目 CLI> start --port <受保护端口> && curl …/status` 曾借后段的
 *  status 全文命中豁免漏拦、`echo x --port 18901 && <项目启动命令>` 曾借前段 --port 漏拦。
 *  破坏性命令另有全文兜底（evaluateSegments 收尾处）：`lsof -i :<受保护端口> -t | xargs kill`
 *  这类端口与 kill 跨段的形态段级罩不住，全文判定从严。 */
function portViolation(seg, ports, cfg) {
  const port = ports.find((p) => seg.includes(p));
  if (port) {
    if (DESTRUCTIVE_RE.test(seg)) {
      return { allowed: false, rule: 'port', reason: `对端口 ${port} 相关进程执行 kill/stop（含 PowerShell Stop-Process；受保护端口见 workflow.json protectedPorts，永远人工处置）` };
    }
    const names = listenCommandNames(cfg).map(escapeRegExp);
    const listenCmd = new RegExp(`\\b(?:node|tsx|npx|npm\\s+run(?:\\s+\\S+)?${names.length ? `|${names.join('|')}` : ''})\\b`, 'i');
    // status/logs/list 查询类放行（read-only 诊断）——只看本段，复合命令的其他段借不到豁免
    if (listenCmd.test(seg) && !/\b(?:status|logs|list)\b/.test(seg)) {
      return { allowed: false, rule: 'port', reason: `启动/重启命令携带受保护端口 ${port}（受保护端口见 workflow.json protectedPorts，测试必须用随机/高位端口）` };
    }
    for (const p of ports) {
      if (new RegExp(`listen\\s*\\(\\s*['"\`]?${p}\\b`).test(seg)) {
        return { allowed: false, rule: 'port', reason: `代码中让服务监听受保护端口 ${p}（违反 workflow.json protectedPorts 红线）` };
      }
    }
  }
  // 缺省端口盲区：项目 CLI 的启动型子命令不带 --port 时落到代码默认端口——命令文本里
  // 没有端口号，上面的 includes 检查罩不住（`gateway start` 默认监听生产端口，恰是最易
  // 踩的坑）。listenCommandNames 的 start/restart/serve/ui/daemon 形态缺 --port 一律拦；
  // 带 --port 已显式落到测试端口，放行。
  if (ports.length) {
    const names = listenCommandNames(cfg).map(escapeRegExp);
    if (names.length) {
      const defaultPortStart = new RegExp(`\\b(?:${names.join('|')})\\s+(?:start|restart|serve|ui|daemon)\\b`, 'i');
      if (defaultPortStart.test(seg) && !/--port(?:=|\s)/.test(seg) && !/(^|\s)-{1,2}h(?:elp)?\b/.test(seg)) {
        return { allowed: false, rule: 'port', reason: `启动命令未带 --port（缺省落到受保护的生产端口，见 workflow.json protectedPorts）。测试实例必须显式 --port <高位端口> 并与独立沙箱成对使用` };
      }
    }
  }
  return null;
}

/** shell 与「执行一段脚本文本」的内建：sh 家族、source、`.`。 */
const SHELL_HEAD_RE = /^(?:sh|bash|zsh|dash|ksh|mksh|fish|csh|tcsh|source|\.)(?:\.exe)?$/i;

/** 重定向词（`<`、`2>`、`<<EOF`）与「后面跟写入目标」的重定向算子（`>`、`>>`、`2>`）。 */
const REDIRECT_WORD_RE = /^(?:[\d*]*&?)[<>]/;
const REDIRECT_TAKES_TARGET_RE = /^(?:[\d*]*&?)[<>]+\|?$/;

/**
 * 裸 shell 从标准输入吃代码：`curl … | sh`、`sh < x.sh`、`bash <<EOF`、`source <(…)`——文本策略只管
 * git / 解释器 / npm 时，这是最直接的任意代码入口（2026-12-19 复查补入）。
 *   - `-c <文本>`：不在这里拦，载荷由 shellWrapperPayload 递归评估；
 *   - `bash <脚本>`、`source <脚本>`：脚本文件归环境层的基线校验（必须已提交且未被再改动）。
 */
function shellInputVerdict(words, bare, pipeIn) {
  const head = basename(words[0] ?? '');
  if (!SHELL_HEAD_RE.test(head)) return null;
  const rest = words.slice(1);
  const isSource = head === 'source' || head === '.';
  if (!isSource && rest[0] !== undefined && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(rest[0])) return null;
  const deny = (what) => ({
    allowed: false,
    rule: 'interpreter-stdin',
    reason: `${head} ${what}——代码不经过脚本基线校验（未提交的脚本、网络下载的脚本由此执行），一律拦截`,
    advice: '把要执行的内容写成已提交的脚本文件并写明路径。',
  });
  if (/<\(/.test(bare)) return deny('执行的脚本是进程替换'); // source <(…)、bash <(…)
  const positional = rest.filter((t, k) => t !== '-' && !t.startsWith('-') && !REDIRECT_WORD_RE.test(t) && !(k > 0 && REDIRECT_TAKES_TARGET_RE.test(rest[k - 1])));
  if (!positional.length) return pipeIn || /</.test(bare) ? deny('从标准输入吃代码') : null;
  const script = positional[0];
  if (script === '-' || /^\/dev\/(?:stdin|fd\/)/.test(script)) return deny('执行的脚本是标准输入设备');
  return null;
}

/**
 * Bash 命令红线裁决。返回 { allowed, rule?, reason? }.
 * 覆盖：发布动作（push/tag/publish，人工授权制）、受保护端口（workflow.json protectedPorts）。
 */
/** npm 家族里能把执行引到别处的 flag：--prefix 换项目（绕开根 package.json 的篡改校验）、
 *  --userconfig / --globalconfig 换配置、--node-options / --script-shell 注入执行选项。 */
const NPM_UNSAFE_FLAG_RE = /^--(?:prefix|userconfig|globalconfig|node-options|script-shell)(?:=|$)|^-[cC]$/;

/** git 内置子命令名（跨版本取并集）——只用于区分「表外的内置子命令」与「别名 / 自定义命令」的报错文案。 */
const GIT_KNOWN_SUBCOMMANDS = new Set((
  'add am annotate apply archive bisect blame branch bugreport bundle cat-file check-attr check-ignore check-mailmap ' +
  'check-ref-format checkout checkout-index cherry cherry-pick citool clean clone column commit commit-graph ' +
  'commit-tree config count-objects credential credential-cache credential-cache--daemon credential-store ' +
  'describe diff diff-files diff-index diff-tree difftool difftool--helper fast-export fast-import fetch ' +
  'fetch-pack filter-branch fmt-merge-msg for-each-repo for-each-ref format-patch fsck fsck-objects gc grep ' +
  'hash-object help hook http-backend http-fetch http-push imap-send index-pack init init-db instaweb ' +
  'interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge merge-base ' +
  'merge-file merge-index merge-ours merge-recursive merge-resolve merge-subtree merge-tree mergetool mktag ' +
  'mktree multi-pack-index mv name-rev notes pack-objects pack-redundant pack-refs patch-id prune prune-packed ' +
  'pull push quiltimport range-diff read-tree rebase receive-pack reflog remote remote-ext remote-fd repack ' +
  'replace replay request-pull rerere reset restore rev-list rev-parse revert rm send-email send-pack shell ' +
  'shortlog show show-branch show-index show-ref sparse-checkout stage stash status stripspace submodule svn ' +
  'switch symbolic-ref tag unpack-file unpack-objects update-gitmodules update-index update-ref ' +
  'update-server-info upload-archive upload-pack var verify-commit verify-pack verify-tag version whatchanged ' +
  'worktree write-tree'
).split(' '));

/**
 * 会把内容写到「会话检出之外」的目标一律拒（2026-12-19 红队复查：`git log --format='…' > ~/.gitconfig`
 * 等于以任意内容覆写任意文件——主仓的 policy.mjs 也写得进去）。放行：文件描述符复制、/dev/*、
 * 相对路径（落在会话检出内）、临时目录（字面量 /tmp 系，或经 $TMPDIR / %TEMP% 展开）。
 */
function isOutsideWriteTarget(t) {
  const s = String(t ?? '');
  if (!s || s.startsWith('&')) return false;
  if (/^\/dev\//.test(s)) return false;
  if (/^[A-Za-z]:/.test(s)) return true; // Windows 盘符绝对路径（分词后反斜杠可能已剥掉）：临时目录经 %TEMP% 给出
  if (s.startsWith('%')) return !/^%(?:TEMP|TMP)%/i.test(s);
  if (s.startsWith('$')) return !/^\$\{?(?:TMPDIR|TEMP|TMP)\b/.test(s);
  if (s.startsWith('~')) return true;
  if (s.startsWith('/')) return !(s === '/tmp' || s.startsWith('/tmp/') || s.startsWith('/private/tmp/') || s.startsWith('/var/folders/'));
  return false;
}

const REDIRECT_OP_RE = /^(?:[\d*]*&?)>>?\|?$/;
const REDIRECT_ATTACHED_RE = /^(?:[\d*]*&?)>>?\|?(.+)$/
const WRITE_VALUE_FLAG_RE = /^--(?:output|redirect-warnings|tls-keylog|report-directory|heap-prof-dir|diagnostic-dir)(?:=|$)/;

/** 本段里会把内容写进文件的目标：输出重定向、git / 解释器的写文件取值 flag（tee 的参数由调用方另加）。 */
function fileWriteTargets(words) {
  const out = [];
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    if (REDIRECT_OP_RE.test(w)) {
      if (words[k + 1] !== undefined) out.push(words[k + 1]);
      continue;
    }
    const attached = REDIRECT_ATTACHED_RE.exec(w);
    if (attached) { out.push(attached[1]); continue; }
    if (WRITE_VALUE_FLAG_RE.test(w)) out.push(w.includes('=') ? w.slice(w.indexOf('=') + 1) : (words[k + 1] ?? ''));
  }
  return out;
}

/**
 * 解释器不接脚本、改从标准输入吃代码：`node < x.mjs`、`cat x.mjs | node`、`node <<EOF`，以及不点名的
 * `node --test`（把当前目录下的 *.test.mjs 全跑一遍，含未跟踪的）。脚本基线校验只看命令行上的
 * 脚本路径，标准输入与目录扫描来的代码它看不见。
 */
function interpreterStdinVerdict(words, bare, pipeIn) {
  const head = basename(words[0] ?? '');
  if (!INTERPRETER_RE.test(head)) return null;
  const rest = words.slice(1);
  // 重定向词与它的目标都不算脚本位置参数：`node < evil.mjs` 里的 evil.mjs 是标准输入的重定向目标
  const isRedirectWord = (t) => REDIRECT_WORD_RE.test(t);
  const positional = rest.filter((t, k) => t !== '-' && !t.startsWith('-') && !isRedirectWord(t) && !(k > 0 && REDIRECT_TAKES_TARGET_RE.test(rest[k - 1])));
  const hasScript = positional.some((t) => SCRIPT_EXT_RE.test(t) || t === '.' || t === '..' || /[\\/]/.test(t));
  const viaStdin = pipeIn || /</.test(bare);
  const implicitTests = /^(?:node|nodejs)(?:\.exe)?$/i.test(head) && positional.length === 0 && rest.some((t) => /^--test(?:=|$)/.test(t));
  // 参数位上是命令替换 / 变量：展开出来的文件名与脚本名文本层看不见——`node --test $(git ls-files -o …)`
  // 把未跟踪的测试文件全跑一遍，`node "$SCRIPT"` 跑的是哪个脚本无从校验
  const expanded = rest.some(hasExpansion);
  const testWithExpansion = rest.some((t) => /^--test(?:=|$)/.test(t)) && expanded;
  const scriptFromExpansion = !hasScript && expanded;
  if (hasScript || !(viaStdin || implicitTests || testWithExpansion || scriptFromExpansion)) return null;
  return {
    allowed: false,
    rule: 'interpreter-stdin',
    reason: `解释器 ${head} 从标准输入吃代码${implicitTests ? ' / 不点名地跑当前目录下的测试文件' : ''}——代码不经过脚本基线校验（未提交的脚本由此执行），一律拦截`,
    advice: '写明要执行的脚本文件或测试文件（先提交，再执行）。',
  };
}

/**
 * Bash 命令红线裁决。返回 { allowed, rule?, reason? }。
 * 覆盖：发布动作（push/tag/publish，人工授权制）、受保护端口（workflow.json protectedPorts）。
 */
export function evaluateCommand(cmd) {
  return evaluateSegments(String(cmd ?? ''), 0);
}

function evaluateSegments(command, depth) {
  if (!command) return { allowed: true };
  // 单次评估只读一次 workflow.json（见下方各调用点显式传 cfg）
  const cfg = loadWorkflowConfig();
  const HATCHES = releaseHatches(cfg.envPrefix);
  const segs = splitSegments(command);
  const single = segs.length === 1;
  let pushSeen = false;
  let tagSeen = false;
  let releaseWhitelisted = false;
  const ports = protectedPorts(cfg);
  let portBlock = null;

  for (const { text: seg, pipeIn } of segs) {
    const parsed = shellWords(seg);
    const words = parsed.words.filter(Boolean);
    if (!words.length) continue;

    // ① 嵌套载荷（$(…)、反引号、子壳、env -S '…'）：递归评估，被拦即整串被拦——包装不改变载荷的裁决结果
    if (depth < 3) {
      for (const inner of nestedCommandPayloads(seg)) {
        const subv = evaluateSegments(inner, depth + 1);
        if (!subv.allowed) return subv;
      }
      const { sPayload } = envPrefixSpan(words, 0);
      if (sPayload) {
        const subv = evaluateSegments(sPayload, depth + 1);
        if (!subv.allowed) return subv;
      }
    }

    // ② 定位本段真正的命令位：剥 shell 语法字（{ ! then do …）→ 剥赋值 / env 前缀 → 剥 command / builtin / exec
    let pos = 0;
    while (words[pos] !== undefined && SHELL_SYNTAX_RE.test(words[pos])) pos += 1;
    const span = envPrefixSpan(words, pos, HATCHES);
    const auth = span.auth;
    let dangerous = words
      .slice(pos, span.i)
      .find((a) => isAssignment(a) && !SAFE_ENV_ASSIGNMENT_RE.test(a) && !/^GIT_EXEC_PATH=/.test(a) && DANGEROUS_ENV_NAME_RE.test(a.slice(0, a.indexOf('='))));
    // PowerShell 的 Set-Item / New-Item env:<名字> <取值>：与赋值前缀同一件事
    const psEnv = /^(?:Set-Item|New-Item)$/i.test(words[pos] ?? '') && /^env:([A-Za-z_][A-Za-z0-9_]*)(?:=|$)/.exec(words[pos + 1] ?? '');
    if (!dangerous && psEnv && DANGEROUS_ENV_NAME_RE.test(psEnv[1])) dangerous = psEnv[0];
    if (dangerous) {
      return { allowed: false, rule: 'env-override', reason: `赋值前缀 ${dangerous.includes('=') ? dangerous.slice(0, dangerous.indexOf('=')) : dangerous.replace(/=$/, '')}=…：能改写 git / node / 解释器的行为（编辑器、临时配置、预加载模块、加载路径……），等价于被拒的 git -c 与 node --import；自治会话不带这类前缀（只需关掉编辑器时用 GIT_EDITOR=true）` };
    }
    pos = span.i;
    if (words[pos] !== undefined && SHELL_BUILTIN_RE.test(words[pos])) {
      pos += 1;
      if (words[pos] === '-p') pos += 1;
    }
    const headWord = words[pos] ?? '';
    const head = basename(headWord);
    // 命令位上是参数 / 命令展开（$G、${X}、$(which git)）：实际执行什么文本层看不见
    if (/[$`]/.test(headWord)) {
      return { allowed: false, rule: 'expanded-command', reason: '命令位上是 shell 展开（变量 / 命令替换）——实际执行哪条命令文本层看不见；写出命令的全称' };
    }
    // 再起一条命令的包装头（sudo / nohup / time / timeout / nice / eval …）：参数语法各不相同，一律拒
    if (COMMAND_WRAPPER_RE.test(head)) {
      return { allowed: false, rule: 'wrapped-command', reason: `命令经 ${head} 包装执行——包装头的参数语法各异（时长、用户、优先级……），文本策略对「最终执行的是什么」没有把握；自治会话直接写要执行的命令（超时由编排器的预算层提供）` };
    }
    if (effHasExecPredicate(words.slice(pos))) {
      return { allowed: false, rule: 'wrapped-command', reason: 'find 的 -exec / -execdir / -ok 会对匹配到的每个结果再执行一条命令——那条命令的语法依赖位置，文本策略不保证覆盖；自治会话不用 -exec（逐个文件的处理写成已提交的脚本）' };
    }
    if (/^xargs(\.exe)?$/i.test(head)) {
      const later = words.slice(pos + 1);
      // git 经 xargs：子命令与参数都可能来自标准输入，文本层看不见——git 命令不经 xargs，一律拒
      if (later.some(isGitWord)) return { allowed: false, rule: 'git-stdin-args', reason: 'git 命令经 xargs 调用时，子命令与参数可能来自标准输入，文本策略看不见——把 git 命令连同参数写全' };
      if (later.some(isCodeLauncher)) return { allowed: false, rule: 'wrapped-command', reason: '命令经 xargs 调用——参数可能来自标准输入，文本策略看不见最终执行的是什么；把命令连同参数写全' };
    }
    // git-push 这类旧式连字符程序名与 git push 是同一件事
    const dashed = DASHED_GIT_RE.exec(head);
    const effWords = dashed ? ['git', dashed[1].toLowerCase(), ...words.slice(pos + 1)] : words.slice(pos);
    const effSepWords = dashed ? ['git', dashed[1].toLowerCase(), ...parsed.sepWords.slice(pos + 1)] : parsed.sepWords.slice(pos);
    if (!effWords.length) continue;
    const effSeg = effWords.join(' ');

    // ③ 解释器：内联代码 flag、从标准输入吃代码
    const inlineV = interpreterInlineVerdict(effSeg);
    if (inlineV) return inlineV;
    const stdinV = interpreterStdinVerdict(effWords, parsed.bare, pipeIn) ?? shellInputVerdict(effWords, parsed.bare, pipeIn);
    if (stdinV) return stdinV;
    // ④ 引擎控制面（approve / finish / 接入类操作 …）：队列状态机与合并闸门不归 worker 自己执笔
    const engineV = engineControlWords(effWords, effSepWords);
    if (engineV) return engineV;
    // ⑤ 写文件的目标不得落在会话检出之外
    const writeTargets = fileWriteTargets(effWords);
    if (/^tee(?:\.exe)?$/i.test(head)) writeTargets.push(...effWords.slice(1).filter((t) => !t.startsWith('-')));
    // PowerShell 的写文件 cmdlet：位置参数（或 -FilePath / -Path 的取值）就是写入目标
    if (/^(?:Out-File|Set-Content|Add-Content)$/i.test(head)) writeTargets.push(...effWords.slice(1).filter((t) => !t.startsWith('-')));
    const outside = writeTargets.find(isOutsideWriteTarget);
    if (outside) {
      return { allowed: false, rule: 'redirect-outside', reason: `把输出写到 ${outside}——会话检出之外的路径（含用户主目录与主仓检出）不归本会话写；写相对路径或临时目录` };
    }
    // ⑥ npm 家族里能把执行引到别处的 flag
    if (NPM_FAMILY_RE.test(head)) {
      const bad = effWords.slice(1).find((t) => NPM_UNSAFE_FLAG_RE.test(t));
      if (bad) return { allowed: false, rule: 'npm-unsafe-flag', reason: `npm 家族的 ${bad}——能换项目 / 换配置 / 注入执行选项，绕开 package.json 的篡改校验；自治会话不带这些 flag` };
    }
    // ⑦ shell 包装载荷（bash -c '…'、bash -lc "…"）：递归评估
    if (depth < 3) {
      const wrapper = shellWrapperPayload(effSeg);
      if (wrapper) {
        const subv = evaluateSegments(wrapper, depth + 1);
        if (!subv.allowed) return subv;
      }
    }

    // ⑧ git
    // 指定别处的 git 可执行目录（赋值前缀在剥前缀时已拿掉，这里在原词上判）：旧版 git 的子命令是外部脚本，
    // 等于让 git 去跑那个目录里的程序
    if ((dashed || isGitWord(headWord)) && words.slice(0, span.i).some((t) => /^GIT_EXEC_PATH=/.test(t))) {
      return { allowed: false, rule: 'git-exec-path', reason: 'git --exec-path=<dir> / GIT_EXEC_PATH 指定的是「去哪个目录找 git 子命令程序」——自治会话只用系统自带的 git' };
    }
    const gc = gitCommandTokens(effSeg);
    const sub = gc?.sub ?? null;
    if (gc?.viaXargs) {
      return { allowed: false, rule: 'git-stdin-args', reason: 'git 命令经 xargs 调用时，子命令与参数可能来自标准输入，文本策略看不见——把 git 命令连同参数写全' };
    }
    // 指定别处的 git 可执行目录：旧版 git 的子命令是外部脚本，等于让 git 去跑那个目录里的程序
    if (gc?.foreignExec) {
      return { allowed: false, rule: 'git-exec-path', reason: 'git --exec-path=<dir> / GIT_EXEC_PATH 指定的是「去哪个目录找 git 子命令程序」——自治会话只用系统自带的 git' };
    }
    // 2026-12-19 审查收口：以下形态此前都被判成「非 git 命令」或未加限制而放行
    if (gc?.obfuscated) {
      return { allowed: false, rule: 'git-obfuscated', reason: 'git 以非字面量形态调用（绝对路径 / 带引号 / git.exe）——权限白名单与红线判定都按字面量 git 写，形态一变即绕过；直接写 git <子命令>' };
    }
    if (gc?.wrapped) {
      return { allowed: false, rule: 'git-wrapped', reason: 'git 经其他程序包装或间接调用（find -exec git …）——文本策略只对「命令位上的字面量 git」有把握；直接写 git <子命令>' };
    }
    if (gc?.inlineConfig) {
      return { allowed: false, rule: 'git-inline-config', reason: 'git -c / --config-env 临时配置能改写别名、编辑器、分页器、凭据助手——等于让 git 去执行任意命令，文本层看不见；自治会话不带 -c' };
    }
    if (sub === 'rebase') {
      const why = rebaseVerdict(gc.args);
      if (why) return { allowed: false, rule: 'rebase-args', reason: why };
    }
    if (gc?.elsewhere) {
      return { allowed: false, rule: 'git-elsewhere', reason: 'git -C / --git-dir / --work-tree 把操作落到别的检出——`git -C <主仓> commit` 等于绕过合并闸门直接往基准分支提交；自治会话只操作当前检出' };
    }
    if (sub && !GIT_WORKER_SUBCOMMANDS.has(sub)) {
      // 表外的内置子命令一律拒；别名与自定义命令同样拒——`git config alias.p push` 之后的 `git p` 就是 push，按名字看不见
      return GIT_KNOWN_SUBCOMMANDS.has(sub)
        ? { allowed: false, rule: 'git-not-allowed', reason: `git ${sub} 不在自治会话的许可清单内（许可：add / commit / diff / status / log / show / rebase 与只读查询）——${sub} 能改写分支、执行外部命令或把内容写到检出之外` }
        : { allowed: false, rule: 'git-unknown-subcommand', reason: `git ${sub}：不是 git 内置子命令（别名或自定义命令）——别名可指向 push / tag 或任意命令，文本层按名字看不见；用内置子命令的全称` };
    }
    // 子命令位置与「限定形态 / 参数逐项裁决」的子命令的参数位上不能是 shell 展开：展开出来的可能是
    // push、-D、--exec……文本层看不见。`git commit -m "$MSG"` 这类参数位上的展开不受影响。
    if (dashed || isGitWord(headWord)) {
      const subToken = effWords.slice(1).find((t) => !t.startsWith('-'));
      if (subToken !== undefined && hasExpansion(subToken)) {
        return { allowed: false, rule: 'git-subcommand-form', reason: 'git 的子命令位置上是 shell 展开——实际执行哪个子命令文本层看不见；写出子命令的全称' };
      }
      if (['branch', 'checkout', 'worktree', 'config', 'rebase', 'merge'].includes(sub) && gc.args.some(hasExpansion)) {
        return { allowed: false, rule: 'git-subcommand-form', reason: `git ${sub} 的参数位上是 shell 展开——展开出来的可能是删分支 / 改写分支 / 任意命令的选项；这类子命令的参数写全称` };
      }
    }
    if (sub && GIT_RESTRICTED_FORMS[sub] && !GIT_RESTRICTED_FORMS[sub](gc.args)) {
      const hint = { checkout: '还原文件写 git checkout -- <路径>（或 git restore <路径>）；切分支不在自治会话许可内', branch: '只读列举可用；删 / 改 / 建分支不在自治会话许可内', worktree: '只读列举可用；增删移 worktree 会破坏别的任务' }[sub];
      return { allowed: false, rule: 'git-subcommand-form', reason: `git ${sub} 的这一形态不在自治会话许可内——${hint}` };
    }
    if (sub === 'config' && isGitConfigWrite(gc.args)) {
      return { allowed: false, rule: 'git-config-write', reason: 'git config 写入（名字+取值 / --add / --unset …）：可植入别名、把 core.hooksPath 指向自己写的 hook——编排器随后在主仓里跑 git 时就会执行它；自治会话只读配置（git config <名字>、--get、--list）' };
    }
    // 合并入口收口（2026-12-09）：手工 git merge 会绕过 feature-branch finish 的 rebase、
    // testCmd、.finish.lock 串行化与 worktree 清理。finish 内部直接 execFileSync('git', ...)
    // 不经过本策略，不受影响；--abort/--continue/--quit 是收尾动作，放行。
    if (sub === 'merge' && !/--(?:abort|continue|quit)\b/.test(effSeg)
        && !/(?:^|\s)AGENTS_ALLOW_MANUAL_MERGE=1(?:\s|$)/.test(seg)) {
      return {
        allowed: false,
        rule: 'merge-entry',
        reason: '手工 git merge（绕过 feature-branch finish 的 rebase/门禁/.finish.lock/清理）。请用 node .dockmaster/scripts/feature-branch.mjs finish <task-id>；确需手工合并时以 AGENTS_ALLOW_MANUAL_MERGE=1 前缀单条执行并说明理由',
      };
    }
    if (sub === 'push') {
      pushSeen = true;
      if (single && auth && RELEASE_ALLOW.some((re) => re.test(effSeg))) releaseWhitelisted = true;
    } else if (sub === 'tag' && !/-l|--list/.test(effSeg)) {
      tagSeen = true;
      if (single && auth && RELEASE_ALLOW.some((re) => re.test(effSeg))) releaseWhitelisted = true;
    }
    // npm publish 红线段级判定（变体形态见 isPublishCommand 注释）
    if (isPublishCommand(effSeg)) {
      return { allowed: false, rule: 'publish', reason: 'npm publish（对外发布，永远人工）' };
    }
    // 端口红线逐段独立判定（豁免词/缺 --port 不再全文共享，见 portViolation 注释）
    if (!portBlock && ports.length) portBlock = portViolation(effSeg, ports, cfg);
  }

  // 红线 1：发布动作人工授权制——默认拦截。用户明确授权发版（release.md「代理发布」）时，
  // 单条命令前缀 <envPrefix>_ALLOW_RELEASE=1 且整串命中白名单形态才放行；复合命令一律拦
  if (pushSeen) {
    if (releaseWhitelisted && !tagSeen) return { allowed: true, rule: 'release-hatch' };
    return { allowed: false, rule: 'publish', reason: 'git push（发布动作人工授权制：默认拦截。代理发布须用户明确授权，按 release.md「代理发布」节以 <envPrefix>_ALLOW_RELEASE=1 前缀仅单条执行白名单形态）' };
  }
  if (tagSeen) {
    if (releaseWhitelisted) return { allowed: true, rule: 'release-hatch' };
    return { allowed: false, rule: 'publish', reason: 'git tag（打 tag 触发 Release，人工授权制：同 git push，见 release.md「代理发布」）' };
  }
  // 破坏性命令全文兜底：端口与 kill 跨段（`lsof -i :<受保护端口> -t | xargs kill`）时段级各自
  // 都不构成「带端口的破坏」，全文同现从严拦——豁免词/--port 的段级化只放宽查询类，不放宽破坏类
  if (!portBlock && ports.length) {
    const portAnywhere = ports.find((p) => command.includes(p));
    if (portAnywhere && DESTRUCTIVE_RE.test(command)) {
      return { allowed: false, rule: 'port', reason: `对端口 ${portAnywhere} 相关进程执行 kill/stop（含 PowerShell Stop-Process；受保护端口见 workflow.json protectedPorts，永远人工处置）` };
    }
  }
  if (portBlock) return portBlock;
  return { allowed: true };
}

// ---------------------------------------------------------------------------
// 分支保护（guard-base 的裁决核心；git 调用留在 hook，这里只做纯判断）
// ---------------------------------------------------------------------------

/** 非源代码类文档扩展名（无执行语义）：基准分支可直改。CI 工作流 yml、hook 注册与包清单
 *  json 等带执行语义的配置不在其列，仍走 feature-branch（.github/workflows 属 L3 发布流水线）。
 *  CMakeLists.txt 是 .txt 后缀的构建配置（有执行语义），绝不按文档放行。 */
export const DOC_FILE_RE = /\.(md|markdown|txt|rst|adoc)$/i;

/** 判定「真文档」：DOC_FILE_RE 命中且不是 CMakeLists.txt（.txt 后缀的构建脚本）。 */
export function isDocFile(filePath) {
  const p = String(filePath ?? '');
  return DOC_FILE_RE.test(p) && !/CMakeLists\.txt$/i.test(p);
}

/** 「带执行语义的文档」：后缀是 .md，但改它就是改 agent 行为，基准分支不得直改。
 *  - `.dockmaster/skills/**`：技能 = 路由 + 流程 + 硬约束，命中即注入模型上下文，等价 prompt 代码。
 *    （2026-12 实证：技能面整批改动全是 .md，按 DOC_FILE_RE 会被放行，绕过 feature-branch。）
 *  - `AGENTS.md` / `CLAUDE.md`：常驻指令，每个会话都读。
 *  路径只做归一化后缀/前缀比对（不解析 realpath）：绝对路径与仓库相对路径都能命中。 */
export const CODE_BEARING_DOC_RE = [/(^|\/)\.dockmaster\/skills\//i, /(^|\/)(AGENTS|CLAUDE)\.md$/i];

/** 判定「带执行语义的文档」（技能面 / 常驻指令）。 */
export function isCodeBearingDoc(filePath) {
  const p = String(filePath ?? '').replace(/\\/g, '/');
  return CODE_BEARING_DOC_RE.some((re) => re.test(p));
}

/**
 * 基准分支直改裁决。branch/repoRoot/fileRoot 由 hook 用 git 取得后传入；cfg 可显式注入
 * （测试 / repoRoot 锚定场景），缺省读脚本锚定配置。
 * 放行条件：基准分支按下方矩阵；非基准分支仅当文件不在主检出（mainRoot 未传或 fileRoot !=
 * mainRoot）时放行——主检出被切到特性分支时禁止直接编辑（main-checkout），linked worktree
 * 内编辑才是工作流 prescribed。
 * 严格度分两档：合并目标分支（baseBranch）放行非源代码类文档直改；其余受保护分支（main/master
 * 等发布侧）一律拦——只接受合入，文档也不例外。
 * 路径只比 git 自己产出的 repoRoot/fileRoot（同机同源，形式必然一致），绝不拿 Node 侧解析的
 * filePath 字符串参与比对：Windows 上 fs.realpath 不展开 8.3 短名（CI 的 TEMP 是
 * C:\Users\RUNNER~1\...，git 输出 runneradmin 长名），此前拿 filePath 与 repoRoot 做前缀比对
 * 永远失配，导致 Windows CI 漏拦。git 认得短名路径且稳定输出长名，fileRoot === repoRoot
 * 即「文件在本仓库」的充分判定。
 */
export function evaluateBranchEdit({ branch, repoRoot, fileRoot, filePath, mainRoot }, cfg) {
  const c = cfg ?? loadWorkflowConfig();
  const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const mergeTarget = c.baseBranch || 'develop';
  const onBase = BASE_BRANCHES(c).includes(branch);
  // 主检出占用防护（2026-12-09）：主检出当前不在基准分支时，禁止直接编辑主检出文件。
  // 只认 fileRoot（文件自身 git 根）与 mainRoot（--git-common-dir 的父目录）：
  //   fileRoot === mainRoot  = 文件在主检出；
  //   fileRoot 为 linked worktree（.dockmaster/worktrees/<id>）= 工作流 prescribed，放行。
  // 从 worktree 的绝对路径改主检出文件同样命中（不看会话 cwd），堵住“worker 在 worktree、
  // 却用绝对路径改主目录”的旁路。mainRoot 由 hook 取证传入；旧调用不传时行为不变。
  if (!onBase && mainRoot && fileRoot && norm(fileRoot) === norm(mainRoot)) {
    return {
      allowed: false,
      rule: 'main-checkout',
      reason: `主检出当前在 "${branch}"（非基准分支 "${mergeTarget}"），禁止直接编辑主检出文件；请用 feature-branch worktree（feature-branch.mjs start），主检出保持 ${mergeTarget}`,
    };
  }
  if (!onBase) return { allowed: true, reason: '非基准分支' };
  if (!repoRoot) return { allowed: true, reason: '无法定位仓库' };
  if (!fileRoot) return { allowed: true, reason: '文件不在 git 仓库内' };
  if (norm(fileRoot) !== norm(repoRoot)) return { allowed: true, reason: '文件属于独立 worktree 或其他仓库' };
  // 发布侧基准分支（非合并目标）一律拦截（代码与文档）：只接受合并/hotfix 合入。
  if (branch !== mergeTarget) return { allowed: false, reason: `基准分支 ${branch} 直改（含文档，只接受合入）` };
  // 合并目标分支放行非源代码类文档直改（CHANGELOG/README 等对外文档的既定实践）；
  // 代码与带执行语义的配置（CI 工作流 yml、hook/包清单 json 等）仍走 feature-branch。
  // 技能面与常驻指令虽以 .md 落盘，但改它们等于改 agent 行为，按「有执行语义」处理。
  if (isDocFile(filePath)) {
    if (isCodeBearingDoc(filePath)) {
      return { allowed: false, rule: 'skills', reason: `基准分支 ${branch} 直改技能面/常驻指令（技能即 prompt 代码，改行为须走 feature-branch）` };
    }
    return { allowed: true, reason: '基准分支文档直改（非源代码类文档）' };
  }
  return { allowed: false, reason: `基准分支 ${branch} 直改` };
}

// ---------------------------------------------------------------------------
// 改动分级（L0/L1 自动合并的裁决原语；闸门摘要先行展示）
// ---------------------------------------------------------------------------

/**
 * 按改动文件集合分级（取最高级）。corePaths/releasePaths 可显式注入（orchestrator 场景
 * 传入 repoRoot 配置），缺省读脚本锚定配置：
 *   L3 发布流水线（workflow.json releasePaths）——永远人工
 *   L2 核心路径（workflow.json corePaths）/ package.json / 未识别文件（保守归高）——人工批准
 *   L1 普通代码改动（cfg.layout.codeRoots 下）
 *   L0 纯文档/测试（cfg.layout.docRoots/testRoots + 与项目无关的固定形态）
 */
// corePaths / releasePaths 的命中判定：classifyChange 与 hitsCoreOrRelease 共用同一匹配口径
// （防两处口径漂移），匹配语义改动只改这里。两者都是「路径前缀按段」——条目既可以是文件
// （`.dockmaster/scripts/policy.mjs`）也可以是目录（`src/core/`、`.dockmaster/hooks/`，尾斜杠
// 可省）：目录条目罩住其下全部文件。core 此前是精确相等，workflow.json 里按目录声明的核心路径
// 永不命中（2026-12-19 审查：母仓的 hosts/、hooks/ 两条是死配置，只靠别处的兜底规则接着）。
export const isPathUnder = (f, p) => f === p || f.startsWith(p.endsWith('/') ? p : `${p}/`);
const isCorePathHit = (f, core) => core.some((p) => isPathUnder(f, p));
const isReleasePathHit = (f, release) => release.some((p) => f.startsWith(p)); // 保持字符串前缀（比路径段更宽，发布面宁宽勿漏）

/**
 * 改动文件集合中命中 corePaths/releasePaths 的文件（分级同源口径：按路径段前缀）。
 * 双 critic 触发等消费方复用，勿自行重写匹配；package.json 与
 * GUARD_SELF 的保守归高不在此列——未识别文件的保守 L2 不算「卡面声明的核心面」。
 */
export function hitsCoreOrRelease(changedFiles, cfg) {
  const files = (changedFiles ?? []).map((f) => String(f).replace(/\\/g, '/'));
  const core = corePaths(cfg);
  const release = releasePaths(cfg);
  return files.filter((f) => isCorePathHit(f, core) || isReleasePathHit(f, release));
}

export function classifyChange(changedFiles, cfg) {
  const files = (changedFiles ?? []).map((f) => String(f).replace(/\\/g, '/'));
  if (!files.length) return { level: 'L0', reasons: ['无改动'] };
  const core = corePaths(cfg);
  const release = releasePaths(cfg);
  // 项目布局（可移植描述符）：注入 cfg 可能是部分对象（测试只给 corePaths/releasePaths），
  // 必须经 resolveLayout 回落 node-ts 画像——缺省即可运行
  const layout = resolveLayout(cfg?.layout);
  const reasons = [];
  let level = 'L0';
  const bump = (l, why) => {
    reasons.push(why);
    const order = ['L0', 'L1', 'L2', 'L3'];
    if (order.indexOf(l) > order.indexOf(level)) level = l;
  };
  for (const f of files) {
    if (isReleasePathHit(f, release)) bump('L3', `${f}（发布流水线）`);
    else if (isOnboardingDoc(f, cfg)) bump('L2', `${f}（常驻指令文档：全文进 agent prompt）`);
    else if (GUARD_SELF.some((re) => re.test(f))) bump('L2', `${f}（守护器自身/指令面/评测题库，守卫自持性）`);
    else if (isCorePathHit(f, core) || f === 'package.json') bump('L2', `${f}（核心路径）`);
    else if (L0_ALLOW_FIXED.some((re) => re.test(f)) || pathUnderRoots(f, layout.docRoots) || pathUnderRoots(f, layout.testRoots)) {
      /* L0 候选，保持当前级别 */
    } else if (pathUnderRoots(f, layout.codeRoots)) bump('L1', `${f}（普通代码改动）`);
    else bump('L2', `${f}（未识别文件，保守归高）`);
  }
  if (reasons.length === 0) reasons.push(level === 'L0' ? '纯文档/测试改动' : '混合改动');
  return { level, reasons: [...new Set(reasons)] };
}

// ---------------------------------------------------------------------------
// 审计（拦截与放行都留痕；尽力而为，失败不阻断 hook）
// ---------------------------------------------------------------------------

let auditFileOverride = null;
/** 测试注入审计文件路径；生产路径 = 脚本锚定 <repoRoot>/.dockmaster/state/audit/policy.jsonl
 *  （hook 进程 cwd 是任意客户端工作目录，可能与仓库根无关——锚定策略见 workflow-config.mjs
 *  「锚定策略」节，2026-11-17：此前锚 process.cwd()，会话 cwd 在仓库子目录时审计落错位）。 */
export function setAuditFile(p) {
  auditFileOverride = p;
}

// audit.jsonl 每次 Edit/Write/Bash 都追加、无界增长（2026-10-29 已 638KB/2531 行）——按大小
// 轮转，先例：orchestrator.mjs 的 nightly.log 5MB（NIGHTLY_LOG_MAX）。只留一代、不引入配置项。
const AUDIT_ROTATE_BYTES = 5 * 1024 * 1024;

// 缺省审计落盘脚本锚定：policy.mjs 随仓库装在 <repoRoot>/.dockmaster/scripts/，往上一级两级即
// repoRoot——会话 cwd 深于仓库根（如 .dockmaster/state）时审计仍落仓库根单一文件。
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_ANCHORED_REPO_ROOT = path.resolve(HERE, '..', '..');

export function audit({ hook, tool, decision, reason, target }) {
  const file = auditFileOverride ?? auditFile(SCRIPT_ANCHORED_REPO_ROOT);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > AUDIT_ROTATE_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      /* 首次不存在（尚无审计）/ Windows 目标被句柄占用：跳过轮转，不阻断本次审计 */
    }
    fs.appendFileSync(file, JSON.stringify({ ts: toIsoLocal(), hook, tool, decision, reason, target }) + '\n');
  } catch {
    /* 审计失败不影响裁决 */
  }
}

// ---------------------------------------------------------------------------
// 并行调度分区（多 worker 按 files_hint 分区派任务，docs 10.6）
// ---------------------------------------------------------------------------

/** 每条 hint 取首个通配段之前的固定前缀全段：`src/net/x.ts` → `src/net/x.ts`，
 *  `src/**` → `src`，`.github/workflows/` → `.github/workflows`；反斜杠写法归一为正斜杠。
 *  任一 hint 首段即通配（`**`、`*.md`——可能命中任何路径）→ 返回 null（独占）。 */
function hintFixedPrefixes(hints) {
  const set = new Set();
  for (const h of (hints ?? []).map((x) => String(x).replace(/\\/g, '/'))) {
    const fixed = [];
    for (const seg of h.split('/')) {
      if (seg.includes('*') || seg.includes('?')) break;
      if (seg) fixed.push(seg);
    }
    if (!fixed.length) return null; // 完全通配 → 独占
    set.add(fixed.join('/'));
  }
  return set;
}

/** 两个固定前缀是否可能覆盖同一文件：相等，或一方是另一方的上级目录（按段，不做字符串前缀）。 */
function prefixesIntersect(x, y) {
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/**
 * 判定两个任务的 files_hint 是否可能改动同一片文件（并行互斥判定）。
 * 口径（2026-12-12 并发优化）：比较**完整固定前缀**，按段判父子——`src/a.ts` 与 `src/b.ts`、
 * `src/net/**` 与 `src/ui/**` 可并行；`src/**` 与 `src/net/x.ts` 相交。此前只比首段，
 * 单一顶层目录下的项目（代码都在 src/ 或 .dockmaster/ 下）任意两张卡两两相交，
 * 并发调度的实际并发度退化为 1。
 * 保守面保留（宁可串行不可冲突）：任一 hint 首段即通配 / 未声明 → 相交（独占）。
 */
export function hintsOverlap(a, b) {
  const A = hintFixedPrefixes(a);
  const B = hintFixedPrefixes(b);
  if (!A || !B) return true;
  if (!A.size || !B.size) return true;
  for (const x of A) {
    for (const y of B) {
      if (prefixesIntersect(x, y)) return true;
    }
  }
  return false;
}

/**
 * files_hint 与路径清单是否相交（引水闸的文件级精确口径；与 hintsOverlap 同一套前缀判定）。
 * 专供引水闸（pilotageReason）：只有 hint 与清单真重叠（同文件 / 清单条目目录下）才值得
 * 人审——2026-11-16 夜航实证：粗口径下 src/ 下任何卡全撞闸、drain 永不派出。
 * 保守面保留（宁误勿漏）：完全通配（**、*）→ 独占相交；未声明 files_hint → 相交（与
 * hintsOverlap「未声明 = 独占」同款）；清单为空 → 不相交（航道未设限）。
 */
export function hintsIntersectExact(a, b) {
  const A = hintFixedPrefixes(a);
  const B = hintFixedPrefixes(b);
  if (!A || !B) return true;
  if (!B.size) return false; // 清单为空 = 航道未设限（调用方另有守卫，纯函数口径自洽）
  if (!A.size) return true; // 未声明 files_hint = 可能动任何文件 → 保守相交
  for (const x of A) {
    for (const y of B) {
      if (x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)) return true;
    }
  }
  return false;
}

/** 读取审计日志（容错半行）。 */
export function readAudit(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}
