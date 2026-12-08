import { expect, hashString, word } from '../wire/data.js';
import { frameDigest, trustedFrame } from '../wire/frames.js';
import { atomic } from '../session/database.js';
import { sessionRow } from '../session/registry.js';

function findMaterial(db, id, digest) {
  const lead = db.prepare(`
    SELECT document,arrived,state,issue,linked,NULL original
    FROM frames WHERE session=? AND digest=?
  `).get(id, digest);
  if (lead) return lead;
  return db.prepare(`
    SELECT alternative document,detected arrived,'alternative' state,
      'signed_divergence' issue,NULL linked,original
    FROM forks WHERE session=? AND digest=?
  `).get(id, digest);
}

function describe(row, config, digest) {
  const envelope = JSON.parse(row.document);
  const body = trustedFrame(config, envelope);
  expect(digest === frameDigest(envelope), 'state_integrity', '取证摘要与原始签名凭证不符');
  return {
    digest,
    role: body.role,
    sequence: body.seq,
    state: row.state,
    issue: row.issue,
    arrivedAt: row.arrived,
    linkedAt: row.linked,
    alternateTo: row.original,
    envelope
  };
}

function references(db, id, digest) {
  return db.prepare(`
    SELECT digest,role,sequence,kind,state,issue
    FROM frames WHERE session=? AND dependency=? ORDER BY role,sequence
  `).all(id, digest).map(row => ({ ...row }));
}

function priorFor(db, id, config, body) {
  if (body.seq === 1) return null;
  const material = findMaterial(db, id, body.prior);
  if (!material) return { digest: body.prior, state: 'missing' };
  const { role, sequence, state } = describe(material, config, body.prior);
  return { digest: body.prior, role, sequence, state };
}

export function evidenceByDigest(db, id, digest) {
  word(id, '演练编号');
  hashString(digest, '取证摘要');
  return atomic(db, () => {
    const session = sessionRow(db, id);
    const material = findMaterial(db, id, digest);
    expect(material, 'unknown_frame', '本演练没有此摘要的原始材料');
    const base = describe(material, session.config, digest);
    return {
      id,
      ...base,
      prior: priorFor(db, id, session.config, base.envelope.body),
      referencedBy: references(db, id, digest)
    };
  }, true);
}
