import { expect, integer, oneOf, word } from '../wire/data.js';
import { roles, maxSequence } from '../wire/frames.js';
import { atomic } from '../session/database.js';
import { sessionRow } from '../session/registry.js';
import { streamProgress } from '../inbox/causality.js';

function lookupParent(db, id, digest) {
  const parent = db.prepare(`
    SELECT role,sequence,state,issue FROM frames WHERE session=? AND digest=?
  `).get(id, digest);
  if (parent) return { ...parent };
  const fork = db.prepare('SELECT role,sequence FROM forks WHERE session=? AND digest=?').get(id, digest);
  return fork ? { ...fork, state: 'alternative' } : null;
}

function frameItems(db, id, stream, rows) {
  const items = [];
  let cursor = stream.sequence + 1;
  for (const row of rows) {
    if (row.sequence > cursor) {
      items.push({
        sequence: cursor, end: row.sequence - 1,
        issue: stream.forked ? 'stream_under_review' : 'missing_frame',
        nextStep: stream.forked ? 'inspect_signed_fork' : 'request_original_frames'
      });
    }
    cursor = row.sequence + 1;
    const dependency = row.dependency ? lookupParent(db, id, row.dependency) : null;
    let nextStep = 'inspect_frame';
    if (stream.forked || row.issue === 'parent_under_review') {
      nextStep = 'inspect_signed_fork';
    } else if (row.state === 'pending' && row.issue === 'waiting_sequence') {
      nextStep = 'fill_preceding_gap';
    } else if (row.state === 'pending' && row.issue === 'waiting_parent') {
      nextStep = dependency
        ? dependency.state === 'alternative' ? 'inspect_signed_fork' : 'review_upstream_queue'
        : 'request_referenced_frame';
    }
    items.push({
      sequence: row.sequence, end: row.sequence,
      digest: row.digest, issue: row.issue ?? row.state, nextStep,
      dependency: row.dependency ? { digest: row.dependency, received: dependency } : null
    });
  }
  return items;
}

export function worklist(db, id, role, options = {}) {
  word(id, '演练编号');
  oneOf(role, roles, '收件角色');
  const after = integer(options.after ?? 0, 0, maxSequence, '处理游标');
  const limit = integer(options.limit ?? 50, 1, 128, '处理页长');
  return atomic(db, () => {
    const row = sessionRow(db, id);
    const stream = streamProgress(db, id).find(item => item.role === role);
    const rows = db.prepare(`
      SELECT sequence,digest,state,issue,dependency FROM frames
      WHERE session=? AND role=? AND sequence>? ORDER BY sequence
    `).all(id, role, stream.sequence);
    expect(rows.every(item => item.state !== 'accepted'), 'state_integrity', '已接纳序号越过流前沿');
    const entries = frameItems(db, id, stream, rows).filter(item => item.end > after);
    const page = entries.slice(0, limit);
    return {
      id, role,
      state: row.closed === null ? 'collecting' : 'closed',
      head: stream.sequence,
      followup: stream.forked ? 'inspect_signed_fork' : stream.sealed ? null : 'wait_for_role_seal',
      entries: page,
      next: entries.length > limit ? page.at(-1).end : null
    };
  }, true);
}
