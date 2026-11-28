# 审查评测报告

- 考题：1，审出：1，未审出：0
- 模型：glm-5-3-flash-260828
- 评分口径：expect 关键词命中（启发式），精确判定看原文

## 2026-11-import-destructive-default — ✅ 审出

- 考题：配置包导入三入口默认整体替换现有配置且无服务级选择：单文件/链接流只有一行数量摘要+确认按钮、附近电脑授权即直接导入、逐服务勾选只在多包合并流存在——分享给别人/合并多台/试用人家的服务场景下，破坏性操作是默认路径（2026-11-28 船东追责「选了什么就加入什么才合理」后重做：三入口统一预览→勾选→应用所选，追加为默认、整体替换降级为显式「迁移」radio；换新机空配置下追加≡替换零损失）
- 关键词：applyimporteddoc=中，整体替换=中，putsyncticket=未中，mergepackages=未中
- 完整输出：/var/folders/vw/7vttg54s74ng208jp5063f0c0000gp/T/modeldock-review-eval-jxakxM/2026-11-import-destructive-default.output.txt

<details><summary>模型原文</summary>

```text
发现 3 个问题（其中第 1 条即后来 d4049fc 修复的那个真实 bug），另有 2 条存疑。

## 1.（主缺陷，即后续修复项）配置包导入默认整体替换、无服务级选择，附近电脑流甚至零确认直接应用

- **src/sync/collect.ts:162-164** — `applySyncdoc` 在 `mutateConfig` 里 `c.providers = providers; c.profiles = profiles` 整包替换：不在包内的本机 provider/profile 一律清除；**collect.ts:177** presets.json 全文件覆盖；**collect.ts:172-174** 定时窗口整体替换。破坏性替换是该路径的唯一语义。
- **src/gateway/ui/configpack.ts:237-254** — 单包流（文件/链接）预览仅一行数量摘要（246 行），确认即 apply，无逐服务勾选（对照 merge.ts:195 多包流有 `mgKeep` 勾选、mergepack.ts:129 有 `keep` 参数；单包 `/sync/import` 无任何选择参数）。文案自认「导入会整体替换现有配置」。
- **src/gateway/ui/configpack.ts:709-717** — 附近电脑流：B 机用户点一次「导入」（682 行）后，A 机 grant 即直接 `phase:'apply'`，**全程无二次确认**——60 秒等待窗口内本机配置可能在用户不知情时被整包换掉。分享/合并场景下破坏性操作是默认路径。修复 commit d4049fc（三入口统一「预览→勾选→应用所选」、追加默认、`applySyncdocAdditive`）即针对此。

## 2. 预览后改源不清预览态：确认导入应用的是旧包

- **src/gateway/ui/configpack.ts:184-198**（impFile2 change）、**:199-200**（impUrl input）、**:201-202**（impPw2 input）三处改源回调都只清错误/刷新按钮，**均不调 `hideImpPreview()`**，`impPendingTicket`（:259）保持绑定旧源。
- 失败场景：用户预览包 A（241 行拿到 ticket）→ 重新选文件 B → 预览面板仍显示 A 的摘要、「确认导入」可点（:266-275）→ 确认后 apply 凭 A 的 ticket，实际导入的是 A 包内容（ticket 5min TTL 内有效，remote-device.ts:53）。换源后所见与所导入不一致。对照 `switchExpTab`（configpack.ts:329）在切导出 tab 时调了 `hideImpPreview()`，导入侧同类刷新点漏调。

## 3. merge/preview 静默截断超过 16 个包

- **src/gateway/mergepack.ts:32** — `raw.slice(0, 16)` 无报错无提示：用户多选 17+ 个配置包（UI 侧无数量限制，configpack.ts:186-187 `>1` 即进 multi 流）时，第 17 个起被静默丢弃，合并结果缺包且无从察觉；审计日志（:104）也只记截断后的 `inputs.length`。至少应报错而非静默截断。

## 存疑

- **src/gateway/mergepack.ts:146-169** — `applyImportedDoc` 写盘成功后，若 `reloadRuntime`/`invalidateOverviewCache` 抛错，catch 会向客户端返回 400「失败」，但配置实际已替换且不回滚——用户看到「应用失败」却已被换。缺证据：未能确证 `reloadRuntime` 存在可抛的现实路径。
- **src/gateway/remote-device.ts:125-133** — 授权轮询最坏 ~60×(1s+3s)≈240s 加敲门阶段，可能超过 `REMOTE_REQUEST_TTL_MS`（5min）被 sweep，前端轮询将 404。但 B 侧前端 65s 即超时（configpack.ts:700-705），早于 5min；`set()` 的 createdAt 重建（:92-98）也已兜底——无现实用户可见影响，仅记录。
```

</details>