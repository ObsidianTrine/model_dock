// paths.mjs 单测：layout v4 状态面/项目面解析（1.0.0 起只认新布局，无旧路径回退）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadLayout,
  resetLayoutCache,
  stateRoot,
  queueDir,
  auditFile,
  goalsFile,
  projectPath,
  worktreesRoot,
  externalContractPath,
} from '../scripts/orchestrator/paths.mjs';

function tmpRepo(manifest = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paths-'));
  fs.mkdirSync(path.join(dir, '.dockmaster'), { recursive: true });
  if (manifest) fs.writeFileSync(path.join(dir, '.dockmaster', 'engine-manifest.json'), JSON.stringify(manifest));
  resetLayoutCache();
  return dir;
}

const MANIFEST = {
  layout: {
    version: 4,
    state: '.dockmaster/state',
    project: '.dockmaster/project',
    worktrees: '.dockmaster/worktrees',
    externalContracts: { collisionMarker: '.dockmaster/orchestrator/.orch-collision.flag' },
  },
};

test('无 manifest：缺省 layout v4 路径，状态面未创建时指向新路径', () => {
  const repo = tmpRepo();
  const l = loadLayout(repo);
  assert.equal(l.state, '.dockmaster/state');
  assert.equal(l.project, '.dockmaster/project');
  assert.equal(stateRoot(repo), path.join(repo, '.dockmaster', 'state'));
  assert.equal(queueDir(repo), path.join(repo, '.dockmaster', 'state', 'queue'));
});

test('旧状态目录存在也不回退：stateRoot 只认 manifest.layout.state', () => {
  const repo = tmpRepo(MANIFEST);
  fs.mkdirSync(path.join(repo, '.dockmaster', 'orchestrator', 'queue'), { recursive: true });
  resetLayoutCache();
  assert.equal(stateRoot(repo), path.join(repo, '.dockmaster', 'state'));
  assert.equal(queueDir(repo), path.join(repo, '.dockmaster', 'state', 'queue'));
});

test('审计账固定为 state/audit/policy.jsonl（不读旧文件）', () => {
  const repo = tmpRepo(MANIFEST);
  fs.mkdirSync(path.join(repo, '.dockmaster', 'policy'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.dockmaster', 'policy', 'audit.jsonl'), '{}\n');
  resetLayoutCache();
  assert.equal(auditFile(repo), path.join(repo, '.dockmaster', 'state', 'audit', 'policy.jsonl'));
});

test('goals.md 固定为 project/goals.md（不读旧状态面）', () => {
  const repo = tmpRepo(MANIFEST);
  fs.mkdirSync(path.join(repo, '.dockmaster', 'orchestrator'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.dockmaster', 'orchestrator', 'goals.md'), '# goals\n');
  resetLayoutCache();
  assert.equal(goalsFile(repo), path.join(repo, '.dockmaster', 'project', 'goals.md'));
});

test('project/worktrees/外部契约路径按 manifest 解析', () => {
  const repo = tmpRepo(MANIFEST);
  assert.equal(projectPath(repo, 'gate', 'test-gate.py'), path.join(repo, '.dockmaster', 'project', 'gate', 'test-gate.py'));
  assert.equal(worktreesRoot(repo), path.join(repo, '.dockmaster', 'worktrees'));
  assert.equal(
    externalContractPath(repo, 'collisionMarker'),
    path.join(repo, '.dockmaster', 'orchestrator', '.orch-collision.flag'),
  );
});
