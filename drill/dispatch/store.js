import { DatabaseSync } from 'node:sqlite';
import { atomic } from '../session/database.js';
import { registration } from '../session/registry.js';
import { canonical, expect, hash, hashString, oneOf } from '../wire/data.js';
import { genesis, roles } from '../wire/frames.js';

const schema = `
  CREATE TABLE origin(
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    session TEXT NOT NULL,
    trust TEXT NOT NULL,
    registration TEXT NOT NULL,
    role TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    digest TEXT NOT NULL,
    at INTEGER NOT NULL,
    sealed INTEGER NOT NULL CHECK(sealed IN (0,1))
  ) STRICT;
  CREATE TABLE outgoing(
    sequence INTEGER PRIMARY KEY,
    request TEXT NOT NULL UNIQUE,
    intent TEXT NOT NULL,
    digest TEXT NOT NULL UNIQUE,
    envelope TEXT NOT NULL,
    observed TEXT,
    observed_at INTEGER
  ) STRICT;
  CREATE INDEX outgoing_transport ON outgoing(observed,sequence);
`;

export function openOutbox(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF');
    atomic(db, () => {
      const { user_version: version } = db.prepare('PRAGMA user_version').get();
      expect(version === 0 || version === 405, 'database_role', '文件不是发端待寄库');
      if (version === 0) {
        const { n } = db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get();
        expect(n === 0, 'database_role', '不能初始化已有数据结构');
        db.exec(schema);
        db.exec('PRAGMA user_version=405');
      }
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function origin(db) {
  const row = db.prepare('SELECT * FROM origin WHERE singleton=1').get();
  expect(row, 'outbox_unbound', '发端待寄库尚未绑定');
  return { ...row, config: JSON.parse(row.registration) };
}

export function bindOutbox(db, raw, role, expectedTrust) {
  oneOf(role, roles, '发端角色');
  hashString(expectedTrust, '外部登记摘要');
  const config = registration(raw);
  expect(hash(config) === expectedTrust, 'trust_mismatch', '待寄库必须采用预先登记的身份');
  return atomic(db, () => {
    const existing = db.prepare('SELECT trust,role FROM origin WHERE singleton=1').get();
    if (existing) {
      expect(existing.trust === expectedTrust && existing.role === role, 'outbox_bound', '待寄库已绑定其他角色或演练');
    } else {
      db.prepare('INSERT INTO origin VALUES(1,?,?,?,?,0,?,?,0)')
        .run(config.id, expectedTrust, canonical(config), role, genesis, config.opensAt);
    }
    return { id: config.id, role, trustHash: expectedTrust, replayed: Boolean(existing) };
  });
}
