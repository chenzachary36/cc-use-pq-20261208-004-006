import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { frameDigest, genesis } from '../drill/wire/frames.js';
import { importBatch } from '../drill/inbox/receive.js';
import { register } from '../drill/session/registry.js';
import { finalize } from '../drill/session/closure.js';
import { readNotice, status } from '../drill/review/timeline.js';
import { divergent, eventHistory, frameHistory } from '../drill/review/indexes.js';
import { worklist } from '../drill/review/recovery.js';
import { audit } from '../drill/review/archive.js';
import { after, complete, end, setup, start } from './setup.js';

test('registration sorts roles, refuses identity reuse and protects an existing session', t => {
  const s = setup(t);
  const reordered = { ...s.config, endpoints: [...s.config.endpoints].reverse() };
  assert.deepEqual(register(s.db, reordered, after), { id: s.id, trustHash: s.trustHash, replayed: true });
  const modified = { ...s.config, endsAt: end + 5 };
  assert.throws(() => register(s.db, modified, after), { code: 'registration_conflict' });
  const shared = structuredClone(s.config);
  shared.endpoints[2].key = shared.endpoints[1].key;
  assert.throws(() => register(s.db, shared, after), { code: 'invalid_endpoints' });
  const collided = structuredClone(s.config);
  collided.endpoints[2].actor = collided.endpoints[1].actor;
  assert.throws(() => register(s.db, collided, after), { code: 'invalid_endpoints' });
  assert.equal(status(s.db, s.id).endsAt, end);
  assert.deepEqual(eventHistory(s.db, s.id).entries.map(row => row.action), ['registered']);
});

test('authentication rejects altered claims, impersonation, wrong role purpose and unregistered exercise', t => {
  const s = setup(t);
  const notice = s.notice();
  const tampered = structuredClone(notice);
  tampered.body.data.cue = 'practice-end';
  assert.throws(() => s.receive(tampered), { code: 'invalid_signature' });
  assert.throws(() => s.receive(s.trustBypass(notice.body, 'display')), { code: 'invalid_signature' });
  assert.throws(() => s.receive(s.trustBypass({ ...notice.body, actor: 'other' }, 'publisher')), { code: 'wrong_actor' });
  assert.throws(() => s.receive(s.trustBypass({ ...notice.body, role: 'learner' }, 'learner')), { code: 'invalid_input' });
  assert.throws(() => s.receive(s.trustBypass({ ...notice.body, session: 'away' }, 'publisher')), { code: 'unknown_session' });
  assert.equal(frameHistory(s.db, s.id, 'publisher').entries.length, 0);
  assert.equal(s.receive(notice).state, 'accepted');
});

test('missing frame ranges and missing parent are distinct and resolve across roles after reboot', t => {
  const s = setup(t, true);
  const first = s.notice('first');
  const second = s.notice('second', first);
  const shown = s.display(second);
  const resolved = s.answer(shown);
  assert.equal(s.receive(resolved).issue, 'waiting_parent');
  assert.equal(s.receive(s.seal('publisher', second)).issue, 'waiting_sequence');
  assert.equal(s.receive(shown).issue, 'waiting_parent');
  assert.equal(s.receive(second).issue, 'waiting_sequence');
  const page = worklist(s.db, s.id, 'publisher', { limit: 1 });
  assert.equal(page.next, 1);
  assert.deepEqual(page.entries, [{ sequence: 1, end: 1, issue: 'missing_frame', nextStep: 'request_original_frames' }]);
  const learner = worklist(s.db, s.id, 'learner');
  assert.equal(learner.entries[0].nextStep, 'review_upstream_queue');
  assert.equal(learner.entries[0].dependency.received.role, 'display');
  s.reopen();
  const linked = s.receive(first, after + 1).linked;
  assert.equal(linked.length, 5);
  assert.ok(linked.includes(frameDigest(resolved)));
  const evidence = readNotice(s.db, s.id, 'second');
  assert.equal(evidence.state, 'reviewed');
  assert.equal(evidence.notice.time, second.body.at);
  assert.equal(evidence.answer.linkedAt, after + 1);
  assert.deepEqual(worklist(s.db, s.id, 'publisher').entries, []);
  assert.equal(audit(s.db, s.id).ok, true);
});

test('a frame can be late as transport only, and a rejected call does not move the receiver clock', t => {
  const s = setup(t);
  const notice = s.notice();
  assert.throws(() => s.receive(notice, start), { code: 'future_frame' });
  const outside = s.trustBypass({ ...notice.body, at: end }, 'publisher');
  assert.throws(() => s.receive(outside, after + 90), { code: 'outside_window' });
  assert.equal(s.receive(notice, after).state, 'accepted');
  const display = s.display(notice);
  assert.throws(() => s.receive(display, after - 1), { code: 'clock_regression' });
  assert.equal(s.receive(display, after + 1).state, 'accepted');
  assert.equal(s.receive(notice, after - 1).replayed, true);
  assert.equal(readNotice(s.db, s.id, 'brake').state, 'shown');
});

test('a duplicate business notice occupies its position and does not replace the original meaning', t => {
  const s = setup(t);
  const notice = s.notice();
  const duplicate = s.frame('publisher', 'notice', { id: 'brake', cue: 'practice-end' }, { prior: notice });
  assert.equal(s.receive(notice).state, 'accepted');
  assert.equal(s.receive(duplicate).issue, 'duplicate_business_claim');
  const view = readNotice(s.db, s.id, 'brake');
  assert.equal(view.cue, 'hands-on');
  assert.equal(view.notice.digest, frameDigest(notice));
  const held = finalize(s.db, s.id, after);
  assert.equal(held.closure, 'waiting');
  assert.ok(held.issues.some(item => item.reason === 'duplicate_business_claim'));
  assert.equal(audit(s.db, s.id).ok, true);
});

test('an unavailable display cannot authorize an answer and is visible as unavailable', t => {
  const s = setup(t);
  const notice = s.notice();
  const absence = s.display(notice, 'unavailable');
  const attestation = s.answer(absence);
  assert.equal(s.receive(attestation).state, 'pending');
  s.receive(notice);
  s.receive(absence);
  const result = s.receive(attestation);
  assert.equal(result.issue, 'not_shown');
  assert.equal(result.state, 'rejected');
  const view = readNotice(s.db, s.id, 'brake');
  assert.equal(view.state, 'unavailable');
  assert.equal(view.answer, null);
  assert.equal(worklist(s.db, s.id, 'learner').entries[0].nextStep, 'inspect_frame');
});

test('matching a concrete digest cannot bypass parent type or causal event time', t => {
  const s = setup(t);
  const notice = s.notice();
  s.receive(notice);
  const wrong = s.frame('learner', 'answer', { display: frameDigest(notice), outcome: 'reviewed' });
  assert.equal(s.receive(wrong).issue, 'wrong_parent_type');
  const future = s.frame('publisher', 'notice', { id: 'second', cue: 'practice-end' }, {
    prior: notice, body: { at: start + 20 }
  });
  s.receive(future);
  const tooSoon = s.frame('display', 'display', { notice: frameDigest(future), outcome: 'shown' });
  assert.equal(s.receive(tooSoon).issue, 'causal_time');
  assert.equal(readNotice(s.db, s.id, 'second').state, 'issued');
  assert.equal(status(s.db, s.id).issues.filter(entry => entry.sequence).length, 2);
});

test('signed discontinuity and backwards event are permanent rejections at the next position', t => {
  const s = setup(t);
  const first = s.frame('publisher', 'notice', { id: 'first', cue: 'hands-on' }, { body: { at: start + 30 } });
  s.receive(first);
  const disconnected = s.frame('publisher', 'notice', { id: 'second', cue: 'hands-on' }, {
    prior: first, body: { prior: 'a'.repeat(64), at: start + 40 }
  });
  assert.equal(s.receive(disconnected).issue, 'discontinuous_chain');
  const shown = s.display(first);
  s.receive(shown);
  const previous = s.frame('display', 'display', { notice: frameDigest(first), outcome: 'shown' }, {
    prior: shown, body: { at: start + 29 }
  });
  assert.equal(s.receive(previous).issue, 'backward_event');
  assert.ok(status(s.db, s.id).streams.every(stream => !stream.forked));
});

test('different bytes from the same role create a persistent whole-session evidence hold', t => {
  const s = setup(t, true);
  const old = s.notice('original');
  const alt = s.notice('alternate');
  const display = s.display(old);
  s.receive(old);
  s.receive(display);
  assert.equal(s.receive(alt).state, 'forked');
  assert.equal(s.receive(alt).replayed, true);
  s.reopen();
  const trace = divergent(s.db, s.id, 'publisher', 1);
  assert.equal(trace.original.digest, frameDigest(old));
  assert.deepEqual(trace.alternatives.map(item => item.envelope), [alt]);
  const view = readNotice(s.db, s.id, 'original');
  assert.equal(view.state, 'contested');
  assert.equal(view.display.observation, 'shown');
  assert.equal(s.receive(s.seal('publisher', old)).issue, 'stream_under_review');
  assert.ok(finalize(s.db, s.id, after).issues.some(item => item.reason === 'forked'));
  assert.deepEqual(audit(s.db, s.id).issues, []);
});

test('batch import reports denial without undoing other authenticated evidence', t => {
  const s = setup(t);
  const notice = s.notice();
  const shown = s.display(notice);
  const wrong = { ...notice, signature: 'bad' };
  const result = importBatch(s.db, { frames: [shown, wrong, notice, notice] }, after);
  assert.deepEqual(result.handled.map(item => item.index), [0, 2, 3]);
  assert.equal(result.denied[0].index, 1);
  assert.equal(result.denied[0].code, 'invalid_signature');
  assert.equal(result.handled[2].replayed, true);
  assert.equal(readNotice(s.db, s.id, 'brake').state, 'shown');
});

test('seal count and event window are enforced before linking, and closed sessions only accept original retries', t => {
  const s = setup(t);
  const { notice, all } = complete(s);
  const falseSeal = s.trustBypass({
    session: s.id, role: 'publisher', actor: 'publisher-a', seq: 1, prior: genesis,
    at: start + 1, kind: 'seal', data: { count: 1 }
  }, 'publisher');
  assert.throws(() => s.receive(falseSeal), { code: 'seal_count' });
  assert.throws(() => finalize(s.db, s.id, end - 1), { code: 'still_running' });
  const closed = finalize(s.db, s.id, after);
  assert.equal(closed.manifest.counts.seal, 3);
  assert.equal(finalize(s.db, s.id, after + 1).root, closed.root);
  assert.equal(s.receive(all.at(-1), after + 2).replayed, true);
  assert.throws(() => s.receive(s.notice('other', notice), after + 2), { code: 'closed_session' });
});

function parallelReceive(path, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      'drill/cli.js', 'receive', '--db', path, '--input', input, '--now', String(after)
    ]);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code) reject(new Error(stderr));
      else resolve(JSON.parse(stdout));
    });
  });
}

test('concurrent conflicting imports yield one original frame and one preserved signed alternative', async t => {
  const s = setup(t, true);
  const candidates = [s.notice('east'), s.notice('west')];
  const files = candidates.map((item, index) => {
    const path = join(s.temp, 'candidate-' + index + '.json');
    writeFileSync(path, JSON.stringify(item));
    return path;
  });
  const answers = await Promise.all(files.map(file => parallelReceive(s.path, file)));
  assert.deepEqual(answers.map(value => value.state).sort(), ['accepted', 'forked']);
  assert.equal(frameHistory(s.db, s.id, 'publisher').entries.length, 1);
  const trace = divergent(s.db, s.id, 'publisher', 1);
  const digests = [trace.original.digest, trace.alternatives[0].digest];
  assert.deepEqual(digests.sort(), candidates.map(frameDigest).sort());
  assert.equal(audit(s.db, s.id).ok, true);
});

test('evidence lookup distinguishes a verified alternative from a parent accepted into the stream', async t => {
  const { evidenceByDigest } = await import('../drill/review/evidence.js');
  const s = setup(t);
  const first = s.notice('first');
  const alternative = s.notice('alternative');
  const upcoming = s.notice('upcoming', first);
  const observed = s.display(first);
  s.receive(upcoming);
  assert.deepEqual(evidenceByDigest(s.db, s.id, frameDigest(upcoming)).prior,
    { digest: frameDigest(first), state: 'missing' });
  s.receive(first);
  s.receive(observed);
  s.receive(alternative, after + 1);
  const original = evidenceByDigest(s.db, s.id, frameDigest(first));
  assert.equal(original.state, 'accepted');
  assert.equal(original.referencedBy[0].digest, frameDigest(observed));
  const fallback = evidenceByDigest(s.db, s.id, frameDigest(alternative));
  assert.equal(fallback.state, 'alternative');
  assert.equal(fallback.alternateTo, frameDigest(first));
  assert.deepEqual(fallback.referencedBy, []);
  assert.deepEqual(fallback.envelope, alternative);
  assert.equal(evidenceByDigest(s.db, s.id, frameDigest(upcoming)).prior.state, 'accepted');
  assert.throws(() => evidenceByDigest(s.db, s.id, 'f'.repeat(64)), { code: 'unknown_frame' });
});
