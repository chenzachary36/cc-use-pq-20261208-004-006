import { atomic } from '../session/database.js';
import { registration } from '../session/registry.js';
import { canonical, EvidenceError, hash, record, time, word } from '../wire/data.js';
import { frameDigest, genesis, trustedFrame } from '../wire/frames.js';
import { origin } from './store.js';

function inspectEntry(item, current, previous) {
  const problems = [];
  const stored = JSON.parse(item.envelope);
  const body = trustedFrame(current.config, stored);
  const intent = JSON.parse(item.intent);
  record(intent, ['request', 'at', 'kind', 'data'], '签发请求');
  word(intent.request, '签发请求编号');
  if (body.role !== current.role) problems.push('wrong_role');
  if (item.sequence !== body.seq || body.seq !== previous.sequence + 1) problems.push('sequence');
  if (body.prior !== previous.digest) problems.push('prior');
  if (body.at < previous.at) problems.push('event_time');
  if (previous.sealed) problems.push('after_seal');
  const digest = frameDigest(stored);
  if (digest !== item.digest) problems.push('digest');
  const expectedIntent = { request: item.request, at: body.at, kind: body.kind, data: body.data };
  if (canonical(intent) !== canonical(expectedIntent)) problems.push('request');
  if (item.observed === null) {
    if (item.observed_at !== null) problems.push('receipt_metadata');
  } else {
    time(item.observed_at, '回执时刻');
    if (item.observed_at < body.at || !['pending', 'accepted', 'rejected', 'forked'].includes(item.observed)) {
      problems.push('receipt_metadata');
    }
  }
  return { problems, head: { sequence: body.seq, digest, at: body.at, sealed: Number(body.kind === 'seal') } };
}

export function auditOutbox(db) {
  return atomic(db, () => {
    const current = origin(db);
    const issues = [];
    if (hash(registration(current.config)) !== current.trust || current.session !== current.config.id) {
      issues.push({ reason: 'registration_digest' });
    }
    let head = { sequence: 0, digest: genesis, at: current.config.opensAt, sealed: 0 };
    for (const item of db.prepare('SELECT * FROM outgoing ORDER BY sequence').iterate()) {
      try {
        const entry = inspectEntry(item, current, head);
        issues.push(...entry.problems.map(reason => ({ sequence: item.sequence, reason })));
        head = entry.head;
      } catch (error) {
        if (!(error instanceof EvidenceError || error instanceof SyntaxError)) throw error;
        issues.push({ sequence: item.sequence, reason: error.code ?? 'unreadable' });
      }
    }
    for (const field of Object.keys(head)) {
      if (head[field] !== current[field]) issues.push({ reason: 'head_' + field });
    }
    return { id: current.session, role: current.role, ok: issues.length === 0, issues };
  }, true);
}
