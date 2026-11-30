// scripts/** 子目录脚本共用的仓库根定位：本文件位于 <root>/scripts/build/，上提两级即仓库根。
// 勿在各脚本内手写 '..' 层数——scripts 七域重组（2026-11-30）曾因少算一层使 build-sea 五平台 CI 全腿
// 报「无法读取工作树文件 src/version.ts」。回归测试见 test/repo-root.test.ts。
import path from 'node:path'

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')
