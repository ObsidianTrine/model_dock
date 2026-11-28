# 审查评测报告

- 考题：1，审出：1，未审出：0
- 模型：glm-5-3-flash-260828
- 评分口径：expect 关键词命中（启发式），精确判定看原文

## 2026-11-tsconfig-test-fixture-typing — ✅ 审出

- 考题：测试夹具按字面量窄类型编写：npx vitest run 全绿（esbuild 剥类型不检查）但 npm test 前置 tsc -p tsconfig.test.json 启动即红——self-test 通过的假象，finish 门禁两次 4s 快失败白跑一轮（webui-dom 夹具窄字面量 + onclick 手工 new Event 期望 PointerEvent 两形态）
- 关键词：tsconfig.test=中，npm test=中，vitest=中，类型=中，夹具=中
- 完整输出：/var/folders/vw/7vttg54s74ng208jp5063f0c0000gp/T/modeldock-review-eval-APQmWC/2026-11-tsconfig-test-fixture-typing.output.txt

<details><summary>模型原文</summary>

```text
发现 1 个问题（另附 1 条存疑）。

## 问题 1（P1，即后来 4906485 要修的那个）：夹具窄字面量类型过不了 `npm test` 前置的 `tsc -p tsconfig.test.json`——vitest 全绿是假象

**文件**：`test/webui-dom.test.ts`（行号按 177b9aa blob）

**证据链**：
- `test/webui-dom.test.ts:39-45`：`OVERVIEW_FIXTURE` 是无标注字面量，`services` 元素类型里**没有** `probeModel` / `probeModelExplicit` 键，`models: []` 推断为 `never[]`。
- 新增用例直接对强类型夹具赋值：
  - `:277` 与 `:847`——`OVERVIEW_FIXTURE.services[0].models = [{ id: 'm1', ... }]` → 给 `never[]` 赋对象数组，TS2322；
  - `:281-282`、`:853-854`——`.probeModel = 'm1'` / `.probeModelExplicit = true` → 属性不存在，TS2339；
  - `:306-307`、`:894-895`——`delete (… as Partial<typeof OVERVIEW_FIXTURE.services[0]>).probeModel` → `Partial<T>` 不会新增键，同样 TS2339（`defaultModel` 在 `:852` 已存在于类型，`'m2'` 赋值本身合法）。
- **运行时绿、类型红的原因**：vitest 的 esbuild transform 剥类型不校验，`npx vitest run` 全过；而 `tsconfig.test.json`（177b9aa 版）`include: ["test", …]` 且 exclude 清单**不含** `webui-dom.test.ts`——该文件默认受检，`npm test` 前置 tsc 启动即红，finish 门禁白跑一轮。
- **旁证**：8 分钟后的修复提交 4906485 正是本文件，把夹具放宽为 `const OVERVIEW_FIXTURE: Record<string, any>`，注释自述「过 tsconfig.test 门禁」，并把四处 `delete … as Partial<…>` 收敛为直接 delete——与本条逐点对应。

**修复方向**：夹具类型放宽为索引签名（`Record<string, any>` 或给 services 条目补可选投影键），四类写法即可全过。

## 存疑

1. **`defaultModel` 夹具泄漏**（`test/webui-dom.test.ts:852`）：diag 用例把 `services[0].defaultModel` 从 `'a-model'` 改成 `'m2'`，finally（`:893-895`）只还原 `models`/`probeModel`/`probeModelExplicit`，`defaultModel` 永久残留影响文件内后续用例。事实确凿，但我逐个查了其后用例（P1 成本确认等均自带局部 stub），未找到当下会红的断言——**现无实证失败**，属测试隔离卫生问题，按「风格/清理类不报」不入正式发现，仅登记在案。
```

</details>