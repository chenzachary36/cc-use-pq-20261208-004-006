import { atomic } from '../session/database.js';
import { expect, hashString, integer, oneOf, record, word } from '../wire/data.js';
import { frameDigest, maxSequence, roles, trustedFrame } from '../wire/frames.js';
import { origin } from './store.js';

export function retransmit(db, input) {
  record(input, ['id', 'role', 'ranges', 'digests'], '补寄请求');
  word(input.id, '演练编号');
  oneOf(input.role, roles, '发端角色');
  expect(Array.isArray(input.ranges) && input.ranges.length <= 32 &&
    Array.isArray(input.digests) && input.digests.length <= 128,
  'invalid_request', '补寄请求列表超限');
  const bySequence = new Set();
  const byDigest = new Set();
  for (const range of input.ranges) {
    record(range, ['from', 'to'], '补寄范围');
    integer(range.from, 1, maxSequence, '起始序号');
    integer(range.to, range.from, maxSequence, '截至序号');
    for (let seq = range.from; seq <= range.to; seq++) bySequence.add(seq);
  }
  for (const digest of input.digests) byDigest.add(hashString(digest, '所缺帧摘要'));
  expect(bySequence.size + byDigest.size > 0 && bySequence.size + byDigest.size <= 128,
    'invalid_request', '每次最多补寄 128 个位置或摘要');
  return atomic(db, () => {
    const current = origin(db);
    expect(input.id === current.session && input.role === current.role, 'request_origin', '补寄请求指向其他发端');
    const positions = db.prepare('SELECT sequence,digest,envelope FROM outgoing WHERE sequence=?');
    const digests = db.prepare('SELECT sequence,digest,envelope FROM outgoing WHERE digest=?');
    const chosen = new Map();
    const unavailable = { sequences: [], digests: [] };
    for (const seq of [...bySequence].sort((a, b) => a - b)) {
      const row = positions.get(seq);
      if (row) chosen.set(row.sequence, row);
      else unavailable.sequences.push(seq);
    }
    for (const digest of [...byDigest].sort()) {
      const row = digests.get(digest);
      if (row) chosen.set(row.sequence, row);
      else unavailable.digests.push(digest);
    }
    const frames = [...chosen.values()].sort((a, b) => a.sequence - b.sequence).map(row => {
      const envelope = JSON.parse(row.envelope);
      const body = trustedFrame(current.config, envelope);
      expect(body.role === current.role && body.seq === row.sequence && frameDigest(envelope) === row.digest,
        'outbox_integrity', '待补寄材料与原始签发不符');
      return envelope;
    });
    return { id: current.session, role: current.role, frames, unavailable };
  }, true);
}
