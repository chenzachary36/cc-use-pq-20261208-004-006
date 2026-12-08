import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDocument, hash } from '../drill/wire/data.js';
import { finalize } from '../drill/session/closure.js';
import { readNotice, notices } from '../drill/review/timeline.js';
import { audit, exportFinal, verifyFinal } from '../drill/review/archive.js';
import { archiveReceipt, verifyReceipt } from '../drill/review/receipt.js';
import { after, complete, setup } from './setup.js';

test('empty signed streams are different from unsealed streams', t => {
  const s = setup(t);
  assert.throws(() => exportFinal(s.db, s.id), { code: 'not_closed' });
  s.receive(s.seal('publisher'));
  s.receive(s.seal('display'));
  assert.equal(finalize(s.db, s.id, after).closure, 'waiting');
  s.receive(s.seal('learner'));
  assert.ok(finalize(s.db, s.id, after).root);
  assert.deepEqual(verifyFinal(exportFinal(s.db, s.id), s.trustHash).states, {});
  assert.equal(audit(s.db, s.id).ok, true);
});

test('sealed summary reports absence and observed unresolved evidence distinctly', t => {
  const s = setup(t);
  const first = s.notice('negative');
  const second = s.notice('missing', first);
  const third = s.notice('unanswered', second);
  const unavailable = s.display(first, 'unavailable');
  const shown = s.display(third, 'shown', unavailable);
  for (const frame of [first, second, third, unavailable, shown]) s.receive(frame);
  assert.equal(readNotice(s.db, s.id, 'missing').state, 'issued');
  s.receive(s.seal('publisher', third));
  s.receive(s.seal('display', shown));
  s.receive(s.seal('learner'));
  finalize(s.db, s.id, after);
  const page = notices(s.db, s.id, { limit: 2 });
  assert.deepEqual(page.entries.map(entry => entry.state), ['unavailable', 'no_display_evidence']);
  assert.equal(page.next, 2);
  const last = notices(s.db, s.id, { after: page.next, limit: 2 });
  assert.equal(last.next, null);
  assert.equal(last.entries[0].state, 'shown_without_answer');
  const verified = verifyFinal(exportFinal(s.db, s.id), s.trustHash);
  assert.deepEqual(verified.states, { unavailable: 1, no_display_evidence: 1, shown_without_answer: 1 });
});

test('archive rejects untrusted registration and a merely recomputed manifest', t => {
  const s = setup(t);
  complete(s);
  finalize(s.db, s.id, after);
  const authentic = exportFinal(s.db, s.id);
  assert.throws(() => verifyFinal(authentic, '0'.repeat(64)), { code: 'trust_mismatch' });
  const counterfeit = structuredClone(authentic);
  counterfeit.closure.manifest.counts.answer = 0;
  counterfeit.closure.root = hash(counterfeit.closure.manifest);
  assert.throws(() => verifyFinal(counterfeit, s.trustHash), { code: 'archive_corrupt' });
  const removed = structuredClone(authentic);
  removed.entries.splice(2, 1);
  assert.throws(() => verifyFinal(removed, s.trustHash), { code: 'archive_corrupt' });
  assert.equal(verifyFinal(authentic, s.trustHash).verified, true);
});

test('an independently copied receipt detects changed unsigned arrival records', t => {
  const s = setup(t);
  complete(s);
  finalize(s.db, s.id, after + 100);
  const doc = exportFinal(s.db, s.id);
  const original = archiveReceipt(s.db, s.id);
  assert.equal(verifyReceipt(doc, s.trustHash, original).archiveHash, original.archiveHash);
  const modified = structuredClone(doc);
  modified.entries.at(-1).arrivedAt = after + 10;
  assert.equal(verifyFinal(modified, s.trustHash).root, original.root);
  assert.throws(() => verifyReceipt(modified, s.trustHash, original), { code: 'archive_mismatch' });
  assert.throws(() => verifyReceipt(doc, s.trustHash, { ...original, root: 'a'.repeat(64) }), { code: 'closure_mismatch' });
});

test('archive rejects reordered clocks, repeated evidence and broken signatures', t => {
  const s = setup(t);
  complete(s);
  finalize(s.db, s.id, after + 10);
  const doc = exportFinal(s.db, s.id);
  const disorder = structuredClone(doc);
  disorder.entries[0].arrivedAt = after + 1;
  assert.throws(() => verifyFinal(disorder, s.trustHash), { code: 'archive_order' });
  const duplicated = structuredClone(doc);
  duplicated.entries.push(duplicated.entries.at(-1));
  assert.throws(() => verifyFinal(duplicated, s.trustHash), { code: 'archive_duplicate' });
  const tampered = structuredClone(doc);
  tampered.entries[0].envelope.body.data.id = 'tampered';
  assert.throws(() => verifyFinal(tampered, s.trustHash), { code: 'invalid_signature' });
});

test('receiver audit reconstructs stream, claims and timeline journal from authentic material', t => {
  const s = setup(t, true);
  complete(s);
  finalize(s.db, s.id, after);
  s.reopen();
  assert.equal(audit(s.db, s.id).ok, true);
  s.db.prepare('DELETE FROM claims WHERE session=? AND role=?').run(s.id, 'learner');
  s.db.prepare('UPDATE streams SET sealed=0 WHERE session=? AND role=?').run(s.id, 'learner');
  s.db.prepare("UPDATE log SET detail='{}' WHERE session=? AND action='linked'").run(s.id);
  s.db.prepare('UPDATE sessions SET touched=touched+1 WHERE id=?').run(s.id);
  const result = audit(s.db, s.id);
  assert.equal(result.ok, false);
  assert.deepEqual(result.issues.sort(), ['journal_projection', 'state_claims', 'state_status', 'state_touched']);
});

test('file reader admits UTF-8 JSON once and rejects alternate encodings or hidden repeated keys', t => {
  const s = setup(t);
  const path = join(s.temp, 'untrusted.json');
  writeFileSync(path, '{"value":"中文","other":[{"a":1}]}');
  assert.equal(readDocument(path).value, '中文');
  writeFileSync(path, '{"outer":[{"key":1,"k\\u0065y":2}]}');
  assert.throws(() => readDocument(path), { code: 'invalid_json' });
  writeFileSync(path, Buffer.from([0x22, 0xc0, 0x22]));
  assert.throws(() => readDocument(path), { code: 'invalid_json' });
  writeFileSync(path, '['.repeat(35) + '0' + ']'.repeat(35));
  assert.throws(() => readDocument(path), { code: 'invalid_json' });
  assert.throws(() => readDocument(path, 8), { code: 'invalid_file' });
});
