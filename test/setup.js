import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIdentity, signEnvelope } from '../drill/wire/keys.js';
import { frameDigest, genesis, roles, signedFrame } from '../drill/wire/frames.js';
import { connect } from '../drill/session/database.js';
import { register } from '../drill/session/registry.js';
import { receive } from '../drill/inbox/receive.js';

export const start = 1796688000000;
export const end = start + 10000;
export const after = end + 1000;

export function setup(t, disk = false) {
  const id = 'test-exercise';
  const identities = Object.fromEntries(roles.map(role => [role, createIdentity()]));
  const config = {
    id,
    opensAt: start,
    endsAt: end,
    endpoints: roles.map(role => ({ role, actor: role + '-a', key: identities[role].publicKey }))
  };
  const temp = mkdtempSync(join(tmpdir(), 'evidence-suite-'));
  const path = disk ? join(temp, 'inbox.sqlite') : ':memory:';
  let db = connect(path);
  const { trustHash } = register(db, config, start);
  t.after(() => {
    db.close();
    rmSync(temp, { recursive: true, force: true });
  });
  function frame(role, kind, data, options = {}) {
    const parent = options.prior;
    const body = {
      session: id,
      role,
      actor: role + '-a',
      seq: parent ? parent.body.seq + 1 : 1,
      prior: parent ? frameDigest(parent) : genesis,
      at: start + (parent ? parent.body.seq + 1 : 1),
      kind,
      data,
      ...options.body
    };
    return signedFrame(config, body, identities[role].privateKey);
  }
  function trustBypass(body, role) {
    const key = identities[role];
    return signEnvelope('frame', body, key.privateKey, key.publicKey);
  }
  const notice = (name = 'brake', prior) => frame('publisher', 'notice', { id: name, cue: 'hands-on' }, { prior });
  const display = (parent, outcome = 'shown', prior) => frame('display', 'display',
    { notice: frameDigest(parent), outcome }, { prior, body: { at: parent.body.at + 1 } });
  const answer = (parent, outcome = 'reviewed', prior) => frame('learner', 'answer',
    { display: frameDigest(parent), outcome }, { prior, body: { at: parent.body.at + 1 } });
  function seal(role, prior) {
    return frame(role, 'seal', { count: prior?.body.seq ?? 0 }, { prior, body: { at: end - 1 } });
  }
  return {
    id, config, trustHash, identities, temp, path, notice, display, answer, seal, frame, trustBypass,
    get db() { return db; },
    receive(envelope, now = after) { return receive(db, envelope, now); },
    reopen() {
      db.close();
      db = connect(path);
    }
  };
}

export function complete(session) {
  const notice = session.notice();
  const display = session.display(notice);
  const answer = session.answer(display);
  const all = [
    notice, display, answer,
    session.seal('publisher', notice), session.seal('display', display), session.seal('learner', answer)
  ];
  for (const envelope of all) session.receive(envelope);
  return { notice, display, answer, all };
}
