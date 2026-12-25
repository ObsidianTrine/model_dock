// skill-doctor.test.mjs — 技能面校验器回归：宿主静默跳过的三种死法必须被门禁抓住。
// 事故背景：`description: 甲 Use when: 乙` 的裸标量让 YAML 把后半截当嵌套映射，
// 整条 frontmatter 解析失败，技能在会话目录里彻底消失而人眼看不出来。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkSkill, checkSkills } from '../scripts/skill-doctor.mjs';

function makeSkill(root, dirName, frontmatter, body = '\n# 标题\n\n正文。\n') {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, `---\n${frontmatter}\n---\n${body}`, 'utf8');
  return { name: dirName, root, dir, file, kind: 'dir' };
}

function tmpRoot(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `skill-doctor-${label}-`));
  return dir;
}

test('合法技能（>- 折叠描述、name 与目录一致）无 error', () => {
  const root = tmpRoot('ok');
  const skill = makeSkill(
    root,
    'demo-skill',
    ['name: demo-skill', 'description: >-', '  做一件具体的事，当用户说「跑一下」时使用。'].join('\n'),
  );
  const r = checkSkill(skill, {});
  assert.deepEqual(r.errors, []);
  assert.equal(r.info.descLength > 0, true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('裸标量描述含 ": " 判死（YAML 嵌套映射）', () => {
  const root = tmpRoot('bad');
  const skill = makeSkill(root, 'demo-skill', 'name: demo-skill\ndescription: 甲做某事。Use when: user asks 乙');
  const r = checkSkill(skill, {});
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].code, 'frontmatter.description');
  assert.match(r.errors[0].message, /裸标量/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('引号包裹的 ": " 不算违规', () => {
  const root = tmpRoot('quoted');
  const skill = makeSkill(root, 'demo-skill', 'name: demo-skill\ndescription: "甲做某事。Use when: user asks 乙"');
  const r = checkSkill(skill, {});
  assert.deepEqual(r.errors, []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('缺少 description / name 与目录不一致 / 描述超 500 都算 error', () => {
  const root = tmpRoot('multi');
  const noDesc = makeSkill(root, 'a-skill', 'name: a-skill');
  assert.ok(checkSkill(noDesc, {}).errors.some((e) => e.code === 'frontmatter.description'));

  const mismatch = makeSkill(root, 'b-skill', 'name: other-skill\ndescription: 描述够长足够长足够长足够长足够长');
  assert.ok(checkSkill(mismatch, {}).errors.some((e) => /不一致/.test(e.message)));

  const tooLong = makeSkill(root, 'c-skill', `name: c-skill\ndescription: ${'长'.repeat(520)}`);
  assert.ok(checkSkill(tooLong, {}).errors.some((e) => e.code === 'description.length'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('正文引用的 references/ 不存在即 error', () => {
  const root = tmpRoot('ref');
  const skill = makeSkill(
    root,
    'demo-skill',
    ['name: demo-skill', 'description: >-', '  做一件具体的事，细节见 references/missing.md。'].join('\n'),
  );
  // 引用写在正文里才算「正文引用」——frontmatter 只是路由元数据。
  fs.appendFileSync(skill.file, '\n细节读 `references/missing.md`。\n', 'utf8');
  const r = checkSkill(skill, {});
  assert.ok(r.errors.some((e) => e.code === 'body.resource'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('跨根同名技能判重复', () => {
  const root = tmpRoot('dup');
  const a = makeSkill(root, 'same-skill', ['name: same-skill', 'description: >-', '  甲，够长够长够长够长够长。'].join('\n'), '\n甲\n');
  const b = makeSkill(root, 'same-skill-b', ['name: same-skill', 'description: >-', '  乙，够长够长够长够长够长。'].join('\n'), '\n乙\n');
  const r = checkSkills({ skills: [a, b], manifestEntries: [] });
  assert.ok(r.errors.some((e) => e.code === 'duplicate'));
  fs.rmSync(root, { recursive: true, force: true });
});
