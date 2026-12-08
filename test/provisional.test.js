import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { canonical, hash } from '../drill/wire/data.js';
import { frameDigest } from '../drill/wire/frames.js';
import { setup, after } from './setup.js';
import { audit } from '../drill/review/archive.js';
import {
  createProvisional, exportProvisional, listProvisional, narrowProvisional,
  recheckProvisional, showProvisional, verifyProvisionalDocument
} from '../drill/review/provisional.js';

// 搭建教学分歧弧：
// 发布端 N1(序号1) -> N2(序号2) 为双方共有前段；
// 序号3 出现两份同序号有效签名 N3a/N3b（同一前序 N2，内容不同）。
// 安全答复 A_safe 经 D2(展示 N2) 回到共有前段；
// 受影响答复 A_branch 经 D3a(展示 N3a 分支) 间接落到分歧端点。
function buildArc(s) {
  const N1 = s.notice('briefing');
  const N2 = s.notice('shared-point', N1);
  const N3a = s.notice('plan-a', N2);
  const N3b = s.frame('publisher', 'notice', { id: 'plan-b', cue: 'practice-end' }, { prior: N2 });
  const N1alt = s.notice('briefing-alt');

  const D1 = s.display(N1);
  const D2 = s.display(N2, 'shown', D1);
  const D3a = s.display(N3a, 'shown', D2);

  const A_safe = s.answer(D2);
  const A_branch = s.answer(D3a, 'reviewed', A_safe);

  for (const envelope of [N1, D1, A_safe, N2, D2, N3a]) s.receive(envelope);
  assert.equal(s.receive(N3b).state, 'forked');
  const d3 = s.receive(D3a);
  assert.equal(d3.issue, 'parent_under_review');
  const aBranch = s.receive(A_branch);
  assert.equal(aBranch.issue, 'waiting_parent');

  return {
    N1, N2, N3a, N3b, N1alt, D1, D2, D3a, A_safe, A_branch,
    d: {
      N1: frameDigest(N1), N2: frameDigest(N2), N3a: frameDigest(N3a), N3b: frameDigest(N3b),
      N1alt: frameDigest(N1alt), D1: frameDigest(D1), D2: frameDigest(D2), D3a: frameDigest(D3a),
      A_safe: frameDigest(A_safe), A_branch: frameDigest(A_branch)
    }
  };
}

function maxLogOrdinal(s) {
  return s.db.prepare('SELECT max(ordinal) AS m FROM log WHERE session=?').get(s.id).m;
}

test('临时复查只放行因果链完全落在已知分歧共有前段内的答复', t => {
  const s = setup(t);
  const arc = buildArc(s);
  const now = after + 100;
  const doc = createProvisional(s.db, s.id, { note: '课后先答复未受分歧影响的学员' }, now);

  assert.equal(doc.format, 'drill-provisional/v1');
  assert.equal(doc.mode, 'assess');
  assert.equal(doc.session, s.id);
  assert.equal(doc.createdAt, now);
  assert.equal(doc.trustHash, s.trustHash);
  assert.equal(doc.receipt.logOrdinal, maxLogOrdinal(s));
  assert.equal(doc.watermarkHash, hash(canonical(doc.receipt)));

  assert.deepEqual(doc.receipt.disputes.map(item => item.key), ['publisher@3']);
  const dispute = doc.receipt.disputes[0];
  assert.equal(dispute.original.digest, arc.d.N3a);
  assert.deepEqual(dispute.alternatives.map(item => item.digest), [arc.d.N3b]);
  assert.equal(dispute.alternatives[0].logOrdinal,
    s.db.prepare("SELECT ordinal FROM log WHERE session=? AND action='forked' AND detail LIKE ?")
      .get(s.id, '%' + arc.d.N3b + '%').ordinal);

  const prefix = doc.basis.prefixes[0];
  assert.equal(prefix.key, 'publisher@3');
  assert.equal(prefix.complete, true);
  assert.equal(prefix.boundarySequence, 2);
  assert.deepEqual(prefix.common.map(item => item.digest), [arc.d.N1, arc.d.N2]);

  const byDigest = Object.fromEntries(doc.answers.map(verdict => [verdict.digest, verdict]));
  assert.equal(byDigest[arc.d.A_safe].decision, 'cleared');
  assert.deepEqual(byDigest[arc.d.A_safe].trace.chains.publisher, [arc.d.N1, arc.d.N2]);
  assert.deepEqual(byDigest[arc.d.A_safe].trace.chains.display, [arc.d.D1, arc.d.D2]);
  assert.equal(byDigest[arc.d.A_branch].decision, 'contested');
  const hit = byDigest[arc.d.A_branch].blockers.find(b => b.code === 'uses_disputed_branch');
  assert.ok(hit, '受影响答复必须定位到具体分歧分支');
  assert.equal(hit.dispute, 'publisher@3');
  assert.equal(hit.digest, arc.d.N3a);
  assert.equal(hit.branch, 'original');
  assert.deepEqual(doc.scope, [arc.d.A_safe]);

  // 结论内嵌全部签名原件，可离线重算
  assert.deepEqual(doc.materials[arc.d.N3b], arc.N3b);
  assert.deepEqual(doc.materials[arc.d.A_safe], arc.A_safe);
  const verified = verifyProvisionalDocument(doc, s.trustHash);
  assert.equal(verified.verified, true);
  assert.deepEqual(verified.scope, [arc.d.A_safe]);
  assert.equal(verified.decisions[arc.d.A_branch], 'contested');
  assert.equal(verified.watermark.logOrdinal, doc.receipt.logOrdinal);
  assert.deepEqual(verified.watermark.disputes, [
    { key: 'publisher@3', role: 'publisher', sequence: 3, alternatives: 1 }
  ]);

  // 落库与查询
  const listed = listProvisional(s.db, s.id);
  assert.equal(listed.entries.length, 1);
  assert.deepEqual(listed.entries[0].scope, [arc.d.A_safe]);
  assert.deepEqual(listed.entries[0].decisions, { cleared: 1, contested: 1 });
  assert.deepEqual(exportProvisional(s.db, s.id, doc.id), doc);
  assert.equal(showProvisional(s.db, s.id, doc.id).rechecks.length, 0);
  assert.deepEqual(verified.prefixes[0].common.map(item => item.digest), [arc.d.N1, arc.d.N2]);

  // 新增操作表不破坏收件库重建审计
  assert.deepEqual(audit(s.db, s.id), { id: s.id, ok: true, issues: [] });

  // 篡改范围或绑定错误信任摘要都必须被离线复核拒绝
  const tampered = structuredClone(doc);
  tampered.scope.push(arc.d.A_branch);
  assert.throws(() => verifyProvisionalDocument(tampered, s.trustHash), { code: 'provisional_tampered' });
  assert.throws(() => verifyProvisionalDocument(doc, '0'.repeat(64)), { code: 'trust_mismatch' });
});

test('缺少必要前序时结论如实标记尚不能确定的范围，不猜测分支', t => {
  const s = setup(t);
  const missingNotice = s.notice('gap-root');
  const gapDisplay = s.display(missingNotice);
  const gapAnswer = s.answer(gapDisplay);
  assert.equal(s.receive(gapDisplay).issue, 'waiting_parent');
  assert.equal(s.receive(gapAnswer).issue, 'waiting_parent');

  const doc = createProvisional(s.db, s.id, {}, after + 50);
  assert.equal(doc.answers.length, 1);
  const verdict = doc.answers[0];
  assert.equal(verdict.digest, frameDigest(gapAnswer));
  assert.equal(verdict.decision, 'undetermined');
  assert.ok(verdict.blockers.some(b => b.code === 'missing_notice' && b.digest === frameDigest(missingNotice)));
  const edge = verdict.trace.edges.find(item => item.edge === 'data.notice');
  assert.equal(edge.to, frameDigest(missingNotice));
  assert.equal(edge.resolved, false);
  assert.deepEqual(doc.scope, []);

  const verified = verifyProvisionalDocument(doc, s.trustHash);
  assert.equal(verified.verified, true);
  assert.deepEqual(verified.scope, []);
  assert.equal(verified.decisions[frameDigest(gapAnswer)], 'undetermined');
  assert.deepEqual(listProvisional(s.db, s.id).entries[0].decisions, { undetermined: 1 });

  // 完全缺少展示原件时同样归入不能确定
  const s2 = setup(t);
  const ghostNotice = s2.notice('ghost');
  const ghostDisplay = s2.display(ghostNotice);
  const ghostAnswer = s2.answer(ghostDisplay);
  s2.receive(ghostAnswer);
  const doc2 = createProvisional(s2.db, s2.id, {}, after + 60);
  assert.equal(doc2.answers[0].decision, 'undetermined');
  assert.ok(doc2.answers[0].blockers.some(b => b.code === 'missing_display'));
  assert.throws(() => createProvisional(s2.db, s2.id, { answers: ['not-a-digest'] }, after + 61),
    { code: 'invalid_input' });
});

test('更早序号的新分歧触发重查与收窄，旧结论仍可离线说明当时办理依据', t => {
  const s = setup(t, true);
  const arc = buildArc(s);
  const pv1 = createProvisional(s.db, s.id, { id: 'pv-arc-one', note: '第一次临时复查' }, after + 100);
  assert.deepEqual(pv1.scope, [arc.d.A_safe]);
  const pv1Snapshot = structuredClone(pv1);

  // 后来在更早的序号 1 收到一份有据的同序号分歧
  assert.equal(s.receive(arc.N1alt, after + 200).state, 'forked');

  const report = recheckProvisional(s.db, s.id, { conclusion: 'pv-arc-one' }, after + 300);
  assert.equal(report.stillUsable, false);
  assert.equal(report.recommendation, 'reissue_narrowed_conclusion');
  assert.deepEqual(report.newDisputes.map(item => item.key), ['publisher@1']);
  const safeRow = report.answers.find(item => item.digest === arc.d.A_safe);
  assert.equal(safeRow.originalDecision, 'cleared');
  assert.equal(safeRow.currentDecision, 'contested');
  assert.equal(safeRow.changed, true);
  assert.ok(safeRow.blockers.some(b => b.code === 'uses_disputed_branch'
    && b.dispute === 'publisher@1' && b.digest === arc.d.N1));
  const branchRow = report.answers.find(item => item.digest === arc.d.A_branch);
  assert.equal(branchRow.currentDecision, 'contested');
  assert.ok(branchRow.blockers.some(b => b.dispute === 'publisher@1'));

  const history = showProvisional(s.db, s.id, 'pv-arc-one');
  assert.equal(history.rechecks.length, 1);
  assert.equal(history.rechecks[0].report.stillUsable, false);

  // 依新证据收窄：原安全答复此刻已落入更早分歧端点，新范围为空
  const pv2 = narrowProvisional(s.db, s.id, {
    conclusion: 'pv-arc-one',
    include: [arc.d.A_safe],
    reason: 'publisher@1 出现更早的有效分歧，共有前段不再覆盖原放行答复',
    note: '课后第二次办理'
  }, after + 400);
  assert.equal(pv2.mode, 'narrow');
  assert.equal(pv2.parent, 'pv-arc-one');
  assert.deepEqual(pv2.scope, []);
  assert.equal(pv2.answers[0].decision, 'contested');
  assert.deepEqual(pv2.receipt.disputes.map(item => item.key), ['publisher@1', 'publisher@3']);
  assert.equal(pv2.basis.prefixes.length, 2);
  assert.equal(verifyProvisionalDocument(pv2, s.trustHash).verified, true);

  // 按当前全部答复重新办理，得到同样的收窄后范围
  const pv3 = createProvisional(s.db, s.id, { id: 'pv-arc-two' }, after + 450);
  assert.deepEqual(pv3.scope, []);
  assert.deepEqual(pv3.answers.map(v => v.decision).sort(), ['contested', 'contested']);

  // 旧结论不被改写：离线仍能验证它当时只依据 publisher@3 放行 A_safe
  const oldVerified = verifyProvisionalDocument(pv1Snapshot, s.trustHash);
  assert.equal(oldVerified.id, 'pv-arc-one');
  assert.deepEqual(oldVerified.scope, [arc.d.A_safe]);
  assert.deepEqual(oldVerified.watermark.disputes.map(item => item.key), ['publisher@3']);
  assert.notEqual(oldVerified.watermark.logOrdinal, pv2.receipt.logOrdinal);

  const entries = listProvisional(s.db, s.id).entries;
  assert.deepEqual(entries.map(item => item.id).sort(),
    [pv2.id, 'pv-arc-one', 'pv-arc-two'].sort());

  // 收窄只能取自原结论评估过的对象，且必须写明理由
  assert.throws(() => narrowProvisional(s.db, s.id, {
    conclusion: 'pv-arc-one', include: ['b'.repeat(64)], reason: 'x'
  }, after + 460), { code: 'narrow_scope' });
  assert.throws(() => narrowProvisional(s.db, s.id, {
    conclusion: 'pv-arc-one', include: [arc.d.A_safe]
  }, after + 461), { code: 'invalid_input' });
  assert.throws(() => recheckProvisional(s.db, s.id, { conclusion: 'pv-missing' }, after + 462),
    { code: 'provisional_unknown' });
  assert.throws(() => createProvisional(s.db, s.id, { id: 'pv-arc-one' }, after + 463),
    { code: 'provisional_exists' });
});

test('值班员可在仍有效时主动收窄到部分答复，不能把已受影响答复收进范围', t => {
  const s = setup(t);
  const arc = buildArc(s);
  const pv1 = createProvisional(s.db, s.id, { id: 'pv-first' }, after + 100);
  assert.deepEqual(pv1.scope, [arc.d.A_safe]);

  const pvNarrow = narrowProvisional(s.db, s.id, {
    conclusion: 'pv-first',
    include: [arc.d.A_safe],
    reason: '仅先答复该学员，其余等待分歧调查结论'
  }, after + 200);
  assert.equal(pvNarrow.mode, 'narrow');
  assert.equal(pvNarrow.parent, 'pv-first');
  assert.deepEqual(pvNarrow.scope, [arc.d.A_safe]);
  assert.equal(verifyProvisionalDocument(pvNarrow, s.trustHash).scope[0], arc.d.A_safe);

  // 试图收窄到原本就 contested 的答复：新结论如实记录为不可用，范围不包含它
  const pvBad = narrowProvisional(s.db, s.id, {
    conclusion: 'pv-first',
    include: [arc.d.A_safe, arc.d.A_branch],
    reason: '尝试扩大'
  }, after + 300);
  assert.deepEqual(pvBad.scope, [arc.d.A_safe]);
  const branch = pvBad.answers.find(v => v.digest === arc.d.A_branch);
  assert.equal(branch.decision, 'contested');
});

function cli(args, expectedExit = 0) {
  const result = spawnSync(process.execPath, ['drill/cli.js', ...args], { encoding: 'utf8' });
  assert.equal(result.status, expectedExit, args.join(' ') + '\n' + result.stderr);
  if (expectedExit !== 0) return JSON.parse(result.stderr.split('\n')[0]);
  return JSON.parse(result.stdout);
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value));
  return path;
}

test('CLI 可离线办理、验证、导出、列表、重查和收窄临时结论', t => {
  const s = setup(t, true);
  const arc = buildArc(s);
  const root = s.temp;

  const emptyInput = writeJson(join(root, 'create-input.json'), { note: 'CLI 办理' });
  const created = cli([
    'provisional-create', '--db', s.path, '--id', s.id,
    '--input', emptyInput, '--now', String(after + 100)
  ]);
  assert.match(created.id, /^pv-[a-f0-9]{16}$/u);
  assert.deepEqual(created.scope, [arc.d.A_safe]);
  const pvFile = writeJson(join(root, created.id + '.json'), created);

  const verified = cli(['provisional-verify', '--input', pvFile, '--trust', s.trustHash]);
  assert.equal(verified.verified, true);
  assert.deepEqual(verified.scope, [arc.d.A_safe]);

  const exported = cli([
    'provisional-export', '--db', s.path, '--id', s.id, '--conclusion', created.id
  ]);
  assert.deepEqual(exported, created);

  const listed = cli(['provisional-list', '--db', s.path, '--id', s.id]);
  assert.equal(listed.entries[0].id, created.id);
  assert.equal(listed.entries[0].watermarkOrdinal, created.receipt.logOrdinal);

  const recheckInput = writeJson(join(root, 'recheck-input.json'), { conclusion: created.id });
  const okRecheck = cli([
    'provisional-recheck', '--db', s.path, '--id', s.id,
    '--input', recheckInput, '--now', String(after + 300)
  ]);
  assert.equal(okRecheck.stillUsable, true);
  assert.equal(okRecheck.newDisputes.length, 0);

  // 更早分歧到达后，经 CLI 重查并收窄
  s.receive(arc.N1alt, after + 400);
  const badRecheck = cli([
    'provisional-recheck', '--db', s.path, '--id', s.id,
    '--input', recheckInput, '--now', String(after + 500)
  ]);
  assert.equal(badRecheck.stillUsable, false);
  assert.deepEqual(badRecheck.newDisputes.map(d => d.key), ['publisher@1']);

  const narrowInput = writeJson(join(root, 'narrow-input.json'), {
    conclusion: created.id,
    include: [arc.d.A_safe],
    reason: 'CLI 收窄：更早分歧改变可用范围'
  });
  const narrowed = cli([
    'provisional-narrow', '--db', s.path, '--id', s.id,
    '--input', narrowInput, '--now', String(after + 600)
  ]);
  assert.equal(narrowed.mode, 'narrow');
  assert.deepEqual(narrowed.scope, []);
  const narrowFile = writeJson(join(root, 'narrow-' + narrowed.id + '.json'), narrowed);
  const narrowVerify = cli(['provisional-verify', '--input', narrowFile, '--trust', s.trustHash]);
  assert.equal(narrowVerify.verified, true);
  assert.deepEqual(narrowVerify.scope, []);

  // 被篡改的结论档案在 CLI 离线复核下以退出码 1 拒绝
  const tampered = structuredClone(created);
  tampered.note = '被改动的备注';
  const tamperFile = writeJson(join(root, 'tampered.json'), tampered);
  const failure = cli(['provisional-verify', '--input', tamperFile, '--trust', s.trustHash], 1);
  assert.equal(failure.error, 'provisional_tampered');

  const shown = cli([
    'provisional-show', '--db', s.path, '--id', s.id, '--conclusion', created.id
  ]);
  assert.equal(shown.document.id, created.id);
  assert.equal(shown.rechecks.length, 2);
});
