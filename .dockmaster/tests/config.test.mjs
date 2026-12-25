// workflow-config.mjs 单测：descriptor v2 键解析与缺省回落。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadWorkflowConfig, KNOWN_TOP_LEVEL_KEYS } from '../scripts/workflow-config.mjs';

function tmpRepo(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-'));
  fs.mkdirSync(path.join(dir, '.dockmaster'), { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

test('缺省：画像回落 src/、onboardingDocs=[AGENTS.md]、各观测面关闭', () => {
  const repo = tmpRepo();
  const cfg = loadWorkflowConfig(repo);
  assert.deepEqual(cfg.layout.codeRoots, ['src/']);
  assert.deepEqual(cfg.onboardingDocs, ['AGENTS.md']);
  assert.equal(cfg.knownIssuesDoc, null);
  assert.deepEqual(cfg.productPaths, []);
  assert.deepEqual(cfg.pushReviewNotes, []);
  assert.deepEqual(cfg.securityScan, { cmd: null, format: 'npm-audit' });
  assert.deepEqual(cfg.ci, { workflowName: 'test' });
  assert.deepEqual(cfg.obs, { apiPrefix: null, adminHeader: null, homeDir: null, homeEnvs: [], displayName: null });
});

test('显式配置全链生效', () => {
  const repo = tmpRepo({
    '.dockmaster/workflow.json': JSON.stringify({
      layout: { testRoots: ['tests/'], codeExts: ['.py'], commentSyntax: ['#'] },
      onboardingDocs: ['CONTRIBUTING.md'],
      knownIssuesDoc: 'BUGS.md',
      productPaths: ['app/'],
      pushReviewNotes: ['红线 A'],
      securityScan: { cmd: 'pip-audit -f json', format: 'pip-audit' },
      ci: { workflowName: 'ci' },
      obs: { apiPrefix: '/_gw', adminHeader: 'x-gw-admin', homeDir: '.mygw', homeEnvs: ['MYGW_HOME'], displayName: 'MyGw' },
    }),
  });
  const cfg = loadWorkflowConfig(repo);
  assert.deepEqual(cfg.layout.testRoots, ['tests/']);
  assert.deepEqual(cfg.layout.codeExts, ['.py']);
  assert.deepEqual(cfg.onboardingDocs, ['CONTRIBUTING.md']);
  assert.equal(cfg.knownIssuesDoc, 'BUGS.md');
  assert.deepEqual(cfg.productPaths, ['app/']);
  assert.deepEqual(cfg.pushReviewNotes, ['红线 A']);
  assert.equal(cfg.obs.apiPrefix, '/_gw');
  assert.equal(cfg.obs.homeDir, '.mygw');
});

test('engineGuard 是已知顶层键', () => {
  assert.equal(KNOWN_TOP_LEVEL_KEYS.has('engineGuard'), true);
  assert.equal(KNOWN_TOP_LEVEL_KEYS.has('layout'), true);
  assert.equal(KNOWN_TOP_LEVEL_KEYS.has('obs'), true);
});

test('BOM 容错', () => {
  const repo = tmpRepo({ '.dockmaster/workflow.json': '﻿{"projectName":"x"}' });
  const cfg = loadWorkflowConfig(repo);
  assert.equal(cfg.projectName, 'x');
});

test('autoApprove 缺省关：「超时即替人批准合并」只允许显式 opt-in（2026-12-19 审查）', () => {
  // init new 生成的 workflow.json 不写这个键——此前缺省开，新宿主漏配即生效
  const off = loadWorkflowConfig(tmpRepo({ '.dockmaster/workflow.json': '{"version":1}' }));
  assert.equal(off.autoApprove.enabled, false);
  assert.equal(off.autoApprove.timeoutMinutes, 3, '窗口与限次的缺省不变，只是不再默认启用');
  const on = loadWorkflowConfig(tmpRepo({ '.dockmaster/workflow.json': '{"version":1,"autoApprove":{"enabled":true,"timeoutMinutes":5}}' }));
  assert.deepEqual(on.autoApprove, { enabled: true, timeoutMinutes: 5, maxAutoRetry: 1, specBuild: { enabled: false } });
});
