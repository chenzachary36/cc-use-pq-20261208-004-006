// 临时复查合成演练：
// 同一序号出现两份内容不同的有效签名后，值班员出具只覆盖双方共有前段的
// 临时结论；更早序号的新分歧到达后重查并收窄范围；旧结论仍可离线复核。
// 全程使用合成密钥与数据，结束后删除临时目录。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIdentity } from '../drill/wire/keys.js';
import { frameDigest, genesis, roles, signedFrame } from '../drill/wire/frames.js';
import { connect } from '../drill/session/database.js';
import { register } from '../drill/session/registry.js';
import { receive } from '../drill/inbox/receive.js';
import {
  createProvisional, narrowProvisional, recheckProvisional,
  verifyProvisionalDocument
} from '../drill/review/provisional.js';

const start = 1796688000000;
const end = start + 60000;
const t1 = end + 1000;
const t2 = end + 2000;
const t3 = end + 3000;

const root = mkdtempSync(join(tmpdir(), 'provisional-demo-'));
const dbPath = join(root, 'receiver.sqlite');
const db = connect(dbPath);

try {
  const identities = Object.fromEntries(roles.map(role => [role, createIdentity()]));
  const config = {
    id: 'yard-provisional',
    opensAt: start,
    endsAt: end,
    endpoints: roles.map(role => ({ role, actor: role + '-desk', key: identities[role].publicKey }))
  };
  const { trustHash } = register(db, config, start);

  function frame(role, kind, data, options = {}) {
    const parent = options.prior;
    const body = {
      session: config.id,
      actor: role + '-desk',
      role,
      seq: parent ? parent.body.seq + 1 : 1,
      prior: parent ? frameDigest(parent) : genesis,
      at: start + (parent ? parent.body.seq + 1 : 1),
      kind,
      data,
      ...options.body
    };
    return signedFrame(config, body, identities[role].privateKey);
  }
  const notice = (id, prior) => frame('publisher', 'notice', { id, cue: 'hands-on' }, { prior });
  const display = (parent, prior) => frame('display', 'display',
    { notice: frameDigest(parent), outcome: 'shown' }, { prior, body: { at: parent.body.at + 1 } });
  const answer = (parent, prior) => frame('learner', 'answer',
    { display: frameDigest(parent), outcome: 'reviewed' }, { prior, body: { at: parent.body.at + 1 } });

  // 共有前段 N1 -> N2；序号 3 两份同序号有效签名 N3a/N3b。
  const N1 = notice('briefing');
  const N2 = notice('shared-point', N1);
  const N3a = notice('plan-a', N2);
  const N3b = frame('publisher', 'notice', { id: 'plan-b', cue: 'practice-end' }, { prior: N2 });
  // 更早就绪但迟交的序号 1 备选分支。
  const N1alt = notice('briefing-alt');

  const D1 = display(N1);
  const D2 = display(N2, D1);
  const D3a = display(N3a, D2);
  const A_safe = answer(D2);
  const A_affected = answer(D3a, A_safe);

  for (const envelope of [N1, D1, A_safe, N2, D2, N3a]) receive(db, envelope, t1);
  const forkAt3 = receive(db, N3b, t1);
  receive(db, D3a, t1);
  receive(db, A_affected, t1);
  if (forkAt3.state !== 'forked') throw new Error('演练前提：序号 3 分歧应被保留');

  // 第一次办理：只放行因果链落在 publisher@3 共有前段内的 A_safe。
  const pv1 = createProvisional(db, config.id, { id: 'pv-demo-1', note: '课后先答复未受影响学员' }, t1);
  const v1 = verifyProvisionalDocument(pv1, trustHash);
  writeFileSync(join(root, 'pv-demo-1.json'), JSON.stringify(pv1, null, 2));

  // 后来收到更早序号 1 的有据分歧。
  const earlierFork = receive(db, N1alt, t2);
  if (earlierFork.state !== 'forked') throw new Error('演练前提：更早序号分歧应被保留');

  const recheck = recheckProvisional(db, config.id, { conclusion: 'pv-demo-1' }, t2 + 1);
  const pv2 = narrowProvisional(db, config.id, {
    conclusion: 'pv-demo-1',
    include: [frameDigest(A_safe)],
    reason: 'publisher@1 出现更早有效分歧，原共有前段不再覆盖该答复'
  }, t3);
  const v2 = verifyProvisionalDocument(pv2, trustHash);
  writeFileSync(join(root, 'pv-demo-2-narrow.json'), JSON.stringify(pv2, null, 2));

  // 旧结论不被改写：离线仍能证明它当时的办理范围与收件进度。
  const v1History = verifyProvisionalDocument(pv1, trustHash);

  const report = {
    session: config.id,
    tempDir: root,
    arc: {
      forkAt3: { role: 'publisher', sequence: 3, original: frameDigest(N3a), alternative: frameDigest(N3b) },
      earlierForkAt1: { role: 'publisher', sequence: 1, original: frameDigest(N1), alternative: frameDigest(N1alt) }
    },
    firstConclusion: {
      id: pv1.id,
      watermarkOrdinal: pv1.receipt.logOrdinal,
      disputes: pv1.receipt.disputes.map(d => d.key),
      sharedPrefixAt3: pv1.basis.prefixes[0].common.map(item => item.sequence + ':' + item.digest.slice(0, 12)),
      scope: pv1.scope.map(d => d.slice(0, 16)),
      decisions: v1.decisions,
      offlineVerified: v1.verified
    },
    recheckAfterEarlierFork: {
      stillUsable: recheck.stillUsable,
      newDisputes: recheck.newDisputes.map(d => d.key),
      changedAnswers: recheck.answers.filter(a => a.changed).map(a => ({
        digest: a.digest.slice(0, 16), from: a.originalDecision, to: a.currentDecision
      }))
    },
    narrowedConclusion: {
      id: pv2.id,
      parent: pv2.parent,
      watermarkOrdinal: pv2.receipt.logOrdinal,
      disputes: pv2.receipt.disputes.map(d => d.key),
      scope: pv2.scope,
      offlineVerified: v2.verified
    },
    historicalConclusionStillVerifies: {
      id: v1History.id,
      scope: v1History.scope.map(d => d.slice(0, 16)),
      disputes: v1History.watermark.disputes.map(d => d.key),
      logOrdinal: v1History.watermark.logOrdinal
    }
  };
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
