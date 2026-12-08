import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { bindOutbox, openOutbox } from '../drill/dispatch/store.js';
import { issue } from '../drill/dispatch/issue.js';
import { attempts, outgoing, outgoingBundle } from '../drill/dispatch/transport.js';
import { auditOutbox } from '../drill/dispatch/integrity.js';
import { retransmit } from '../drill/dispatch/retransmit.js';
import { importBatch } from '../drill/inbox/receive.js';
import { frameDigest, maxSequence } from '../drill/wire/frames.js';
import { worklist } from '../drill/review/recovery.js';
import { after, setup, start } from './setup.js';

function box(t, s, role = 'publisher') {
  const path = join(s.temp, role + '-outbox.sqlite');
  let db = openOutbox(path);
  t.after(() => db.close());
  bindOutbox(db, s.config, role, s.trustHash);
  return {
    get db() { return db; },
    reopen() {
      db.close();
      db = openOutbox(path);
    },
    issue(request, at, kind, data) {
      return issue(db, { request, at, kind, data }, s.identities[role].privateKey);
    },
    notice(id, at = start + 1) {
      return this.issue(id, at, 'notice', { id, cue: 'hands-on' });
    }
  };
}

test('outbox binds to the external trust digest and cannot be opened as the other database role', t => {
  const s = setup(t, true);
  const b = box(t, s);
  assert.throws(() => openOutbox(s.path), { code: 'database_role' });
  assert.throws(() => bindOutbox(b.db, s.config, 'publisher', 'a'.repeat(64)), { code: 'trust_mismatch' });
  assert.throws(() => bindOutbox(b.db, s.config, 'display', s.trustHash), { code: 'outbox_bound' });
  assert.equal(bindOutbox(b.db, s.config, 'publisher', s.trustHash).replayed, true);
  assert.deepEqual(outgoing(b.db).entries, []);
});

test('request replay after restart reproduces exact wire material without spending another sequence', t => {
  const s = setup(t);
  const b = box(t, s);
  const first = b.notice('first');
  b.reopen();
  const same = b.notice('first');
  assert.deepEqual(same, { ...first, replayed: true });
  assert.throws(() => b.notice('first', start + 2), { code: 'request_conflict' });
  const second = b.notice('second', start + 2);
  assert.equal(second.envelope.body.seq, 2);
  assert.equal(second.envelope.body.prior, first.digest);
  assert.equal(auditOutbox(b.db).ok, true);
});

test('refused signing attempts leave sequencing intact and a local seal is final', t => {
  const s = setup(t);
  const b = box(t, s);
  const first = b.notice('first', start + 5);
  assert.throws(() => b.notice('wrong-time', start + 4), { code: 'backward_event' });
  const wrongKey = s.identities.display.privateKey;
  const candidate = { request: 'second', at: start + 7, kind: 'notice', data: { id: 'second', cue: 'hands-on' } };
  assert.throws(() => issue(b.db, candidate, wrongKey), { code: 'invalid_key' });
  assert.throws(() => b.issue('stop', start + 7, 'seal', { count: 2 }), { code: 'seal_count' });
  const seal = b.issue('stop', start + 7, 'seal', { count: 1 });
  assert.equal(seal.envelope.body.prior, first.digest);
  assert.equal(seal.envelope.body.seq, 2);
  assert.throws(() => b.notice('after-stop', start + 8), { code: 'outbox_sealed' });
  assert.equal(b.issue('stop', start + 7, 'seal', { count: 1 }).replayed, true);
});

test('sender reserves the last sequence for closure', t => {
  const s = setup(t);
  const b = box(t, s);
  for (let n = 1; n < maxSequence; n++) b.notice('id-' + n, start + n);
  assert.throws(() => b.notice('extra', start + maxSequence), { code: 'outbox_full' });
  const seal = b.issue('stop', start + maxSequence, 'seal', { count: maxSequence - 1 });
  assert.equal(seal.envelope.body.seq, maxSequence);
  const page = outgoing(b.db, { after: maxSequence - 2, limit: 1 });
  assert.equal(page.next, maxSequence - 1);
  const last = outgoing(b.db, { after: page.next, limit: 1 });
  assert.equal(last.entries[0].digest, seal.digest);
  assert.equal(last.next, null);
});

test('receipt bookkeeping is monotonic, transactional and separate from authenticated delivery', t => {
  const s = setup(t);
  const b = box(t, s);
  const first = b.notice('first');
  const second = b.notice('second', start + 2);
  const admitted = { digest: first.digest, state: 'accepted' };
  const buffered = { digest: second.digest, state: 'pending' };
  const note = entries => ({ session: s.id, role: 'publisher', entries });
  assert.throws(() => attempts(b.db, note([admitted, { ...buffered, digest: 'a'.repeat(64) }]), after),
    { code: 'receipt_unknown' });
  assert.deepEqual(outgoing(b.db, { mode: 'retry' }).entries.map(item => item.observed), [null, null]);
  attempts(b.db, note([admitted, buffered]), after);
  assert.equal(worklist(s.db, s.id, 'publisher').head, 0);
  assert.deepEqual(outgoingBundle(b.db, { mode: 'retry' }).frames, [second.envelope]);
  attempts(b.db, note([{ ...admitted, state: 'pending' }]), after + 1);
  assert.throws(() => attempts(b.db, note([{ ...admitted, state: 'forked' }]), after + 2), { code: 'receipt_conflict' });
  assert.throws(() => attempts(b.db, note([buffered]), after - 1), { code: 'clock_regression' });
  assert.equal(outgoing(b.db).entries[0].observed, 'accepted');
  assert.equal(outgoing(b.db).entries[0].observedAt, after);
});

test('retransmission fills a range from original signed material and reports unresolved digests', t => {
  const s = setup(t);
  const b = box(t, s);
  const first = b.notice('first');
  const second = b.notice('second', start + 2);
  const third = b.notice('third', start + 3);
  s.receive(third.envelope);
  const missing = worklist(s.db, s.id, 'publisher').entries[0];
  assert.deepEqual({ from: missing.sequence, to: missing.end }, { from: 1, to: 2 });
  const response = retransmit(b.db, {
    id: s.id, role: 'publisher',
    ranges: [{ from: missing.sequence, to: missing.end }, { from: 2, to: 2 }, { from: 4, to: 4 }],
    digests: [second.digest, 'f'.repeat(64)]
  });
  assert.deepEqual(response.frames.map(frameDigest), [first.digest, second.digest]);
  assert.deepEqual(response.unavailable, { sequences: [4], digests: ['f'.repeat(64)] });
  const collection = importBatch(s.db, { frames: response.frames }, after + 1);
  assert.deepEqual(collection.denied, []);
  assert.ok(collection.handled.at(-1).linked.includes(third.digest));
  assert.equal(worklist(s.db, s.id, 'publisher').head, 3);
  assert.throws(() => retransmit(b.db, { id: s.id, role: 'display', ranges: [{ from: 1, to: 2 }], digests: [] }),
    { code: 'request_origin' });
});

test('outbox audit reports corruption of persisted request, head and receipt bookkeeping', t => {
  const s = setup(t);
  const b = box(t, s);
  b.notice('first');
  b.notice('second', start + 2);
  assert.equal(auditOutbox(b.db).ok, true);
  b.db.prepare("UPDATE outgoing SET request='modified',observed_at=? WHERE sequence=1").run(after);
  b.db.prepare('UPDATE origin SET digest=?').run('d'.repeat(64));
  b.reopen();
  assert.deepEqual(auditOutbox(b.db).issues, [
    { sequence: 1, reason: 'request' },
    { sequence: 1, reason: 'receipt_metadata' },
    { reason: 'head_digest' }
  ]);
});
