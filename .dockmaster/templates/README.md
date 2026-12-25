# 引擎模板面（templates/）

这里存放**随引擎分发**的项目根配置模板：它们不是 `.dockmaster` 运行期的一部分，而是
`init init` 落盘到项目根的「默认值」。

## 目录约定

```
.dockmaster/templates/
└── <模板名>/
    ├── <文件>          ← 模板本体
    └── README.md       ← 来源/版本/定制说明
```

画像（`.dockmaster/profiles/*.json` 或 `.dockmaster/project/profiles/*.json`）用 `format` 声明：

```json
"format": [
  { "template": "clang-format/clang-format", "to": ".clang-format" }
]
```

- `template` 相对 `.dockmaster/templates/`；
- `to` 是项目根下的相对路径；
- `mergeProfiles` 按 `JSON.stringify` 并集去重；项目画像可按 `id` 覆盖引擎画像。

## 落盘语义（只补缺、不覆盖）

`init init` 遍历命中画像的 `format` 声明，逐项调用 `ensureTemplateFile`：

| 目标状态 | 行为 |
|---|---|
| 不存在 | 按字节复制（临时文件 + rename，原子）落盘 |
| 已存在 | **保持不动**（项目定制优先），只打印提示 |
| 源模板缺失 | 告警并跳过，不中断 init |
| `to` 非法（绝对路径/含 `..`） | 告警并跳过 |

`--dry-run` 只打印计划；`--skip-templates` 整体跳过。`init doctor` 对缺失项给
`warn`（不让存量项目因未采用模板而门禁变红）。

## 硬约束：模板文件不得以点开头

引擎有两处会**静默跳过** `.` 开头的条目：

- `init.mjs` 的 `copyRecursive`（`upgrade --from` 复制引擎面时过滤点文件）；
- `scripts/lib/lock.mjs` 的 `walk()`（引擎锁指纹不收录点条目）。

所以模板本体命名为 `clang-format`，由 `format.to` 映射到项目根的 `.clang-format`。
**不要**把模板直接命名为 `.clang-format`，否则升级与漂移检查都会漏掉它。

## 升级语义

`init upgrade --from <源>` 只更新 `.dockmaster/templates/`，**不回写**项目根已落盘的
副本。升级后是否同步由项目人工 diff 决定——这是刻意设计，避免冲掉项目定制。

## 扩展

新栈加模板只需两步：建 `templates/<名>/` 目录 + 在对应画像加 `format` 声明。
`init` 不含任何语言字面量。

## docs/（式样模板，docs-style V2，2026-12-17）

`templates/docs/*.tmpl` 是**文档式样模板**（README/CHANGELOG/概要设计/详细设计/调研报告），
与上面的「落盘模板」语义不同：它们不进画像 `format`，而是两条消费路——**卡面引用**
（worker 按引用自读）与 **prompt 追加式注入**（research / spec builder 读到即附加式样段，
缺失回落内嵌缺省）。导览、lint 清单（scripts/docs-lint.mjs，review 口径起步）与
release-propose 不接注入的理由见 `conventions/docs-style.md`。

