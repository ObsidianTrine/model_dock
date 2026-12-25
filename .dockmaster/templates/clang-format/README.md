# clang-format 模板

- 本体：`clang-format`（LLVM 派生，C++11，4 空格缩进 / 90 列 / 指针右对齐）。
- 落盘目标：项目根 `.clang-format`，由 `cmake` / `qt-qmake` / `meson` 画像声明。
- 与宿主项目自己的 C/C++ 风格规范的分工：`.clang-format` 是机器可执行的权威，
  宿主风格规范是给人和 LLM 的精简说明（含命名、函数设计等无法机器化的约定）。

## 版本要求

模板使用 clang-format 15+ 的键（`InsertBraces`、`PackConstructorInitializers`、
`RequiresClausePosition`、`SpacesInLineCommentPrefix` 等）。更老版本会忽略未知键
（只告警），`InsertBraces` 等行为不生效。建议 15+，17+ 最佳。

## 相对上游的改动

- `ReflowComments: true` → `false`：clang-format 按 ASCII 列宽重排注释，中文全角字符
  容易折行错乱；中文注释项目建议保持关闭。
- 其余保持 LLVM 派生配置不变。

## 定制

项目可直接修改落盘后的 `<项目根>/.clang-format`（`init` 不会覆盖）。修改不会回灌本模板；
如需作为新项目默认值，改这里的模板并 `node .dockmaster/scripts/init.mjs refresh-lock`。
