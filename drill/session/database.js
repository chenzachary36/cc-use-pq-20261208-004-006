import { DatabaseSync } from 'node:sqlite';
import { expect } from '../wire/data.js';

const schema=`
  CREATE TABLE sessions(
    id TEXT PRIMARY KEY, registration TEXT NOT NULL, trust_hash TEXT NOT NULL, registered INTEGER NOT NULL,
    touched INTEGER NOT NULL, closed INTEGER, closure TEXT
  ) STRICT;
  CREATE TABLE streams(
    session TEXT NOT NULL REFERENCES sessions(id), role TEXT NOT NULL, sequence INTEGER NOT NULL,
    digest TEXT NOT NULL, time INTEGER NOT NULL, sealed INTEGER NOT NULL, forked INTEGER NOT NULL,
    PRIMARY KEY(session,role)
  ) STRICT;
  CREATE TABLE frames(
    session TEXT NOT NULL REFERENCES sessions(id), role TEXT NOT NULL, sequence INTEGER NOT NULL,
    kind TEXT NOT NULL, dependency TEXT, digest TEXT NOT NULL, document TEXT NOT NULL,
    happened INTEGER NOT NULL, arrived INTEGER NOT NULL, state TEXT NOT NULL, issue TEXT, linked INTEGER,
    PRIMARY KEY(session,role,sequence), UNIQUE(session,digest)
  ) STRICT;
  CREATE INDEX dependencies ON frames(session,dependency,state);
  CREATE TABLE claims(
    session TEXT NOT NULL REFERENCES sessions(id), role TEXT NOT NULL, target TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(session,role,target),
    FOREIGN KEY(session,digest) REFERENCES frames(session,digest)
  ) STRICT;
  CREATE TABLE forks(
    session TEXT NOT NULL REFERENCES sessions(id), role TEXT NOT NULL, sequence INTEGER NOT NULL,
    original TEXT NOT NULL, alternative TEXT NOT NULL, digest TEXT NOT NULL, detected INTEGER NOT NULL,
    PRIMARY KEY(session,digest)
  ) STRICT;
  CREATE INDEX frame_review ON frames(session,state,kind,sequence);
  CREATE TABLE log(
    ordinal INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id), at INTEGER NOT NULL,
    action TEXT NOT NULL, detail TEXT NOT NULL
  ) STRICT;
  CREATE INDEX session_log ON log(session,ordinal);
`;

export function atomic(db,work,queryOnly=false) {
  db.exec(queryOnly?'BEGIN':'BEGIN IMMEDIATE');
  try {
    const value=work();
    db.exec('COMMIT');
    return value;
  } catch(error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function connect(path) {
  const database=new DatabaseSync(path);
  try {
    database.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000');
    atomic(database,()=>{
      const {user_version:version}=database.prepare('PRAGMA user_version').get();
      expect(version===0 || version===404,'database_role','文件不是此演练证据库');
      if (version===0) {
        const {n}=database.prepare("SELECT count(*) n FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get();
        expect(!n,'database_role','不能初始化已有数据结构');
        database.exec(schema);
        database.exec('PRAGMA user_version=404');
      }
    });
    return database;
  } catch(error) {
    database.close();
    throw error;
  }
}
