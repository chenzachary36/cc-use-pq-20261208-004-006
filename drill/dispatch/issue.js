import { atomic } from '../session/database.js';
import { canonical, expect, record, time, word } from '../wire/data.js';
import { frameDigest, maxSequence, signedFrame, trustedFrame } from '../wire/frames.js';
import { origin } from './store.js';

function intentOf(input) {
  record(input, ['request', 'at', 'kind', 'data'], '签发请求');
  word(input.request, '签发请求编号');
  time(input.at, '签发时刻');
  return canonical(input);
}

function checkedEnvelope(row, config) {
  const envelope = JSON.parse(row.envelope);
  const body = trustedFrame(config, envelope);
  expect(frameDigest(envelope) === row.digest && body.seq === row.sequence,
    'outbox_integrity', '待寄库记录与签名材料不符');
  return envelope;
}

export function issue(db, input, privateKey) {
  const intent = intentOf(input);
  return atomic(db, () => {
    const current = origin(db);
    const existing = db.prepare('SELECT * FROM outgoing WHERE request=?').get(input.request);
    if (existing) {
      expect(existing.intent === intent, 'request_conflict', '同一请求编号已用于其他签发');
      return {
        digest: existing.digest,
        envelope: checkedEnvelope(existing, current.config),
        replayed: true
      };
    }
    expect(!current.sealed, 'outbox_sealed', '本端已经封口');
    expect(input.at >= current.at, 'backward_event', '签发时刻不能早于本端上一件');
    const sequence = current.sequence + 1;
    expect(sequence < maxSequence || (sequence === maxSequence && input.kind === 'seal'),
      'outbox_full', '剩余序号须保留给封口');
    const { actor } = current.config.endpoints.find(entry => entry.role === current.role);
    const body = {
      session: current.session,
      actor,
      role: current.role,
      seq: sequence,
      prior: current.digest,
      at: input.at,
      kind: input.kind,
      data: input.data
    };
    const envelope = signedFrame(current.config, body, privateKey);
    const digest = frameDigest(envelope);
    db.prepare('INSERT INTO outgoing VALUES(?,?,?,?,?,NULL,NULL)')
      .run(sequence, input.request, intent, digest, canonical(envelope));
    db.prepare('UPDATE origin SET sequence=?,digest=?,at=?,sealed=? WHERE singleton=1')
      .run(sequence, digest, body.at, Number(body.kind === 'seal'));
    return { digest, envelope, replayed: false };
  });
}

export function selectOutgoing(db, options) {
  const after = options.after ?? 0;
  const limit = options.limit ?? 50;
  const mode = options.mode ?? 'all';
  const filter = mode === 'retry'
    ? "AND (observed IS NULL OR observed='pending')"
    : '';
  return atomic(db, () => {
    const current = origin(db);
    const rows = db.prepare(`
      SELECT * FROM outgoing WHERE sequence>? ${filter} ORDER BY sequence LIMIT ?
    `).all(after, limit + 1);
    const page = rows.slice(0, limit);
    return {
      id: current.session,
      role: current.role,
      entries: page.map(row => ({
        sequence: row.sequence,
        digest: row.digest,
        request: row.request,
        observed: row.observed,
        observedAt: row.observed_at,
        envelope: checkedEnvelope(row, current.config)
      })),
      next: rows.length > limit ? page.at(-1).sequence : null
    };
  }, true);
}
