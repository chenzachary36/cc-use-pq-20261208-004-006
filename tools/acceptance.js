import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'classroom-evidence-'));
const example = JSON.parse(readFileSync(new URL('../fixtures/classroom.json', import.meta.url)));
const db = join(root, 'receiver.sqlite');
const roles = ['publisher', 'display', 'learner'];
const { id, opensAt, endsAt } = example;

function write(name, data) {
  const path = join(root, name + '.json');
  writeFileSync(path, JSON.stringify(data));
  return path;
}

function cli(action, options, expectedExit = 0) {
  const args = Object.entries(options).flatMap(([k, v]) => ['--' + k, String(v)]);
  const result = spawnSync(process.execPath, ['drill/cli.js', action, ...args], { encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedExit, action + ': ' + result.stderr);
  if (expectedExit) return JSON.parse(result.stderr.split('\n')[0]);
  return JSON.parse(result.stdout);
}

function acceptance() {
  const endpoints = [];
  const participants = {};
  for (const role of roles) {
    const keyring = cli('keygen', { path: join(root, role) });
    const publicKey = JSON.parse(readFileSync(keyring.publicPath)).publicKey;
    endpoints.push({ role, actor: role + '-desk', key: publicKey });
    participants[role] = { db: join(root, role + '.sqlite'), key: keyring.privatePath, sequence: 0 };
  }
  const input = write('registration', { id, opensAt, endsAt, endpoints });
  const trusted = cli('register', { db, input, now: opensAt });
  for (const role of roles) {
    assert.equal(cli('outbox-bind', {
      db: participants[role].db, input, role, trust: trusted.trustHash
    }).replayed, false);
  }

  let happened = opensAt + 1;
  const sent = [];
  function send(role, kind, data) {
    const owner = participants[role];
    const request = 'request-' + (owner.sequence + 1);
    const event = write(role + '-' + request, { request, at: happened++, kind, data });
    const args = { db: owner.db, key: owner.key, input: event };
    const outcome = cli('outbox-issue', args);
    const retry = cli('outbox-issue', args);
    assert.deepEqual(retry, { ...outcome, replayed: true });
    owner.sequence++;
    sent.push({ role, ...outcome });
    return outcome.digest;
  }

  for (const item of example.notices) {
    const notice = send('publisher', 'notice', { id: item.id, cue: item.cue });
    if (item.display) {
      const display = send('display', 'display', { notice, outcome: item.display });
      if (item.answer) send('learner', 'answer', { display, outcome: item.answer });
    }
  }
  for (const role of roles) send(role, 'seal', { count: participants[role].sequence });

  const bundles = {};
  for (const role of roles) {
    bundles[role] = cli('outbox-send', { db: participants[role].db, mode: 'retry' }).frames;
  }
  const receivedAt = endsAt + 500;
  const reversed = [...bundles.learner, ...bundles.display, ...bundles.publisher].reverse();
  const answer = sent.find(item => item.envelope.body.kind === 'answer');
  const early = write('early', answer.envelope);
  assert.equal(cli('receive', { db, input: early, now: receivedAt }).state, 'pending');
  const todo = cli('worklist', { db, id, role: 'learner' });
  assert.equal(todo.entries[0].nextStep, 'request_referenced_frame');
  assert.equal(cli('finalize', { db, id, now: receivedAt }).closure, 'waiting');

  const collection = cli('collect', { db, input: write('collection', { frames: reversed }), now: receivedAt + 1 });
  assert.deepEqual(collection.denied, []);
  assert.equal(collection.handled.length, sent.length);
  assert.equal(collection.handled.find(item => item.digest === answer.digest).replayed, true);
  for (const role of roles) {
    const history = cli('frames', { db, id, role });
    assert.ok(history.entries.every(entry => entry.state === 'accepted'));
    const entries = history.entries.map(({ digest, state }) => ({ digest, state }));
    cli('outbox-record', {
      db: participants[role].db, input: write('receipt-' + role, { session: id, role, entries }), now: receivedAt + 2
    });
    assert.deepEqual(cli('outbox-send', { db: participants[role].db, mode: 'retry' }).frames, []);
  }

  const closed = cli('finalize', { db, id, now: receivedAt + 10 });
  assert.ok(closed.root);
  const externalReceipt = cli('receipt', { db, id });
  const receipt = write('independent-receipt', externalReceipt);
  const archive = cli('export', { db, id });
  const verified = cli('verify', { input: write('archive', archive), trust: trusted.trustHash, receipt });
  assert.equal(verified.root, closed.root);
  assert.equal(verified.archiveHash, externalReceipt.archiveHash);
  assert.deepEqual(verified.states, { reviewed: 1, unavailable: 1, no_display_evidence: 1 });
  assert.deepEqual(cli('audit', { db, id }), { id, ok: true, issues: [] });

  archive.closedAt += 1000;
  const tampered = cli('verify', { input: write('tampered', archive), trust: trusted.trustHash, receipt }, 1);
  assert.equal(tampered.error, 'archive_mismatch');
  process.stdout.write(JSON.stringify({
    session: id,
    signedFrames: sent.length,
    states: verified.states,
    closureVerified: true,
    replayAudit: 'ok',
    alteredTransportRecord: 'refused'
  }) + '\n');
}

try {
  acceptance();
} finally {
  rmSync(root, { recursive: true, force: true });
}
