import { atomic } from '../session/database.js';
import { expect, hashString, integer, oneOf, record, time, word } from '../wire/data.js';
import { frameDigest, maxSequence, roles } from '../wire/frames.js';
import { origin } from './store.js';
import { selectOutgoing } from './issue.js';

const observations = ['pending', 'accepted', 'rejected', 'forked'];

export function outgoing(db, options = {}) {
  integer(options.after ?? 0, 0, maxSequence, '待寄游标');
  integer(options.limit ?? 50, 1, 128, '待寄页长');
  oneOf(options.mode ?? 'all', ['all', 'retry'], '待寄查询模式');
  return selectOutgoing(db, options);
}

export function outgoingBundle(db, options) {
  const page = outgoing(db, options);
  return { frames: page.entries.map(row => row.envelope) };
}

export function attempts(db, input, now) {
  record(input, ['session', 'role', 'entries'], '收件回执整理单');
  word(input.session, '收件演练编号');
  oneOf(input.role, roles, '收件角色');
  time(now, '回执整理时刻');
  expect(Array.isArray(input.entries) && input.entries.length > 0 && input.entries.length <= 128,
    'invalid_receipt', '整理单每批须含 1 至 128 项');
  const unique = new Set();
  for (const item of input.entries) {
    record(item, ['digest', 'state'], '收件观察');
    hashString(item.digest, '回执帧摘要');
    oneOf(item.state, observations, '收件观察状态');
    expect(!unique.has(item.digest), 'receipt_duplicate', '整理单含重复摘要');
    unique.add(item.digest);
  }
  return atomic(db, () => {
    const owner = origin(db);
    expect(input.session === owner.session && input.role === owner.role,
      'receipt_origin', '回执整理单不属于本发端');
    const find = db.prepare('SELECT * FROM outgoing WHERE digest=?');
    const save = db.prepare('UPDATE outgoing SET observed=?,observed_at=? WHERE digest=?');
    const results = [];
    for (const item of input.entries) {
      const row = find.get(item.digest);
      expect(row && frameDigest(JSON.parse(row.envelope)) === row.digest,
        'receipt_unknown', '整理单包含本端未签发的摘要');
      const envelope = JSON.parse(row.envelope);
      expect(now >= (row.observed_at ?? envelope.body.at), 'clock_regression', '回执整理时刻早于本端签发或已知观察');
      const conflict = row.observed && row.observed !== 'pending' && row.observed !== item.state;
      expect(!conflict || item.state === 'pending', 'receipt_conflict', '终态观察彼此不一致');
      if (!conflict && row.observed !== item.state) save.run(item.state, now, item.digest);
      results.push({ digest: item.digest, state: conflict ? row.observed : item.state });
    }
    return { id: owner.session, role: owner.role, entries: results };
  });
}
