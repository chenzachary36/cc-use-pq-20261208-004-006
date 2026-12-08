import { randomBytes } from 'node:crypto';
import { atomic } from '../session/database.js';
import {
  canonical, EvidenceError, expect, hash, hashString, record, time, word
} from '../wire/data.js';
import { frameDigest, trustedFrame } from '../wire/frames.js';
import { registration, sessionRow } from '../session/registry.js';
import { streamProgress } from '../inbox/causality.js';
import { commonPrefix, evaluateAnswer } from './provisional-core.js';

export const DOCUMENT_FORMAT = 'drill-provisional/v1';
const MAX_TEXT = 300;
const MAX_ANSWERS = 768;
const DOCUMENT_KEYS = [
  'format', 'id', 'session', 'mode', 'parent', 'reason', 'note', 'createdAt',
  'trustHash', 'registration', 'sessionState', 'receipt', 'watermarkHash',
  'basis', 'materials', 'answers', 'scope', 'hash'
];

function text(value, label, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    expect(!required, 'invalid_input', label + '不能为空');
    return null;
  }
  expect(typeof value === 'string' && [...value].length <= MAX_TEXT,
    'invalid_input', label + '须为不超过 ' + MAX_TEXT + ' 字的文本');
  return value;
}

function digestList(value, label, { required = true } = {}) {
  if (value === undefined) {
    expect(!required, 'invalid_input', label + '缺失');
    return undefined;
  }
  expect(Array.isArray(value) && value.length >= 1 && value.length <= MAX_ANSWERS,
    'invalid_input', label + '须含 1 至 ' + MAX_ANSWERS + ' 个摘要');
  return [...new Set(value)].map(item => hashString(item, label));
}

function parseAssessInput(raw) {
  expect(raw && typeof raw === 'object' && Object.getPrototypeOf(raw) === Object.prototype,
    'invalid_input', '临时复查输入必须是 JSON 对象');
  const allowed = new Set(['id', 'note', 'reason', 'answers']);
  for (const key of Object.keys(raw)) {
    expect(allowed.has(key), 'invalid_input', '办理输入含未知字段 ' + key);
  }
  return {
    id: raw.id === undefined ? undefined : word(raw.id, '临时结论编号'),
    note: text(raw.note, '值班备注'),
    answers: digestList(raw.answers, '答复摘要', { required: false })
  };
}

function parseNarrowInput(raw) {
  expect(raw && typeof raw === 'object' && Object.getPrototypeOf(raw) === Object.prototype,
    'invalid_input', '收窄输入必须是 JSON 对象');
  const allowed = new Set(['id', 'conclusion', 'include', 'reason', 'note']);
  for (const key of Object.keys(raw)) {
    expect(allowed.has(key), 'invalid_input', '收窄输入含未知字段 ' + key);
  }
  const conclusion = word(raw.conclusion ?? '', '原临时结论编号');
  const include = digestList(raw.include, '收窄答复摘要');
  const reason = text(raw.reason, '收窄理由', { required: true });
  return {
    id: raw.id === undefined ? undefined : word(raw.id, '新临时结论编号'),
    conclusion, include, reason,
    note: text(raw.note, '值班备注')
  };
}

function uniqueId(db) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = 'pv-' + randomBytes(8).toString('hex');
    if (!db.prepare('SELECT 1 FROM provisional WHERE id=?').get(id)) return id;
  }
  throw new EvidenceError('provisional_id', '无法生成唯一临时结论编号');
}

// 读取当前收件进度：证据日志游标、日志哈希、三条链头与全部已知签名分歧。
function loadReceipt(db, id) {
  const row = sessionRow(db, id);
  const logRows = db.prepare('SELECT ordinal,at,action,detail FROM log WHERE session=? ORDER BY ordinal')
    .all(id)
    .map(item => ({ ordinal: item.ordinal, at: item.at, action: item.action, detail: JSON.parse(item.detail) }));
  const forkedOrdinal = new Map();
  for (const entry of logRows) {
    if (entry.action === 'forked' && entry.detail?.alternative) {
      forkedOrdinal.set(entry.detail.alternative, entry.ordinal);
    }
  }
  const heads = streamProgress(db, id).map(stream => ({
    role: stream.role,
    sequence: stream.sequence,
    digest: stream.digest,
    time: stream.time,
    sealed: Boolean(stream.sealed),
    forked: Boolean(stream.forked)
  }));
  const forkRows = db.prepare(`
    SELECT role,sequence,original,digest AS alternative_digest,alternative AS document,detected
    FROM forks WHERE session=? ORDER BY role,sequence,detected,digest
  `).all(id);
  const groups = new Map();
  for (const item of forkRows) {
    const key = item.role + '@' + item.sequence;
    if (!groups.has(key)) {
      groups.set(key, { key, role: item.role, sequence: item.sequence, originalDigest: item.original, alternatives: [] });
    }
    groups.get(key).alternatives.push({
      digest: item.alternative_digest,
      envelope: JSON.parse(item.document),
      detectedAt: item.detected,
      logOrdinal: forkedOrdinal.get(item.alternative_digest) ?? null
    });
  }
  const disputes = [...groups.values()].map(group => {
    const originalRow = db.prepare('SELECT document,digest FROM frames WHERE session=? AND role=? AND sequence=?')
      .get(id, group.role, group.sequence);
    expect(originalRow && originalRow.digest === group.originalDigest,
      'archive_corrupt', '分歧首件原件与分歧记录不符');
    const originalEnvelope = JSON.parse(originalRow.document);
    return {
      key: group.key,
      role: group.role,
      sequence: group.sequence,
      original: { digest: group.originalDigest, envelope: originalEnvelope },
      alternatives: group.alternatives,
      variants: [
        { digest: group.originalDigest, envelope: originalEnvelope, origin: 'stream' },
        ...group.alternatives.map(alt => ({ digest: alt.digest, envelope: alt.envelope, origin: 'alternative' }))
      ]
    };
  });
  const receipt = {
    logOrdinal: logRows.at(-1)?.ordinal ?? 0,
    logHash: hash(canonical(logRows)),
    touched: row.touched,
    heads,
    disputes: disputes.map(dispute => ({
      key: dispute.key,
      role: dispute.role,
      sequence: dispute.sequence,
      original: { digest: dispute.original.digest },
      alternatives: dispute.alternatives.map(alt => ({
        digest: alt.digest, detectedAt: alt.detectedAt, logOrdinal: alt.logOrdinal
      }))
    }))
  };
  return { row, receipt, watermarkHash: hash(canonical(receipt)), disputes };
}

// 数据库摘要解析器：命中后重新验签，保证进入判定的材料都是已登记身份的有效签名。
function makeResolver(db, id, config, materials) {
  const cache = new Map();
  return function resolve(digest) {
    if (cache.has(digest)) return cache.get(digest);
    let material = null;
    const frame = db.prepare(`
      SELECT document,digest,role,sequence,kind,state FROM frames WHERE session=? AND digest=?
    `).get(id, digest);
    if (frame) {
      const envelope = JSON.parse(frame.document);
      trustedFrame(config, envelope);
      expect(frameDigest(envelope) === frame.digest, 'state_integrity', '取证摘要与签名原件不符');
      materials.set(digest, envelope);
      material = {
        digest: frame.digest, envelope, role: frame.role, sequence: frame.sequence,
        kind: frame.kind, origin: 'stream', state: frame.state
      };
    } else {
      const fork = db.prepare(`
        SELECT alternative AS document,digest,role,sequence,detected
        FROM forks WHERE session=? AND digest=?
      `).get(id, digest);
      if (fork) {
        const envelope = JSON.parse(fork.document);
        trustedFrame(config, envelope);
        expect(frameDigest(envelope) === fork.digest, 'state_integrity', '分歧备选摘要与签名原件不符');
        materials.set(digest, envelope);
        material = {
          digest: fork.digest, envelope, role: fork.role, sequence: fork.sequence,
          kind: envelope.body.kind, origin: 'alternative', detectedAt: fork.detected
        };
      }
    }
    cache.set(digest, material);
    return material;
  };
}

function answerDigests(db, id, requested) {
  if (requested) {
    const find = db.prepare(`
      SELECT 1 AS found FROM frames WHERE session=? AND role='learner' AND kind='answer' AND digest=?
    `);
    for (const digest of requested) {
      expect(find.get(id, digest), 'provisional_unknown_answer', '指定答复不在收件库的已签答案中：' + digest);
    }
    return [...requested];
  }
  return db.prepare(`
    SELECT digest FROM frames WHERE session=? AND role='learner' AND kind='answer'
    ORDER BY sequence ASC, digest ASC
  `).all(id).map(row => row.digest);
}

function buildDocument(db, id, spec, now) {
  const { row, receipt, watermarkHash, disputes } = loadReceipt(db, id);
  const materials = new Map();
  for (const dispute of disputes) {
    materials.set(dispute.original.digest, dispute.original.envelope);
    for (const alt of dispute.alternatives) materials.set(alt.digest, alt.envelope);
  }
  const resolve = makeResolver(db, id, row.config, materials);
  const digests = answerDigests(db, id, spec.answers ?? spec.include);
  const answers = digests.map(digest => evaluateAnswer({ answerDigest: digest, resolve, disputes }));
  const prefixes = disputes.map(dispute => {
    const prefix = commonPrefix(dispute, resolve);
    return {
      key: prefix.key, role: prefix.role, sequence: prefix.sequence,
      common: prefix.common, complete: prefix.complete,
      boundarySequence: prefix.boundarySequence, divergenceSequence: prefix.divergenceSequence,
      missing: prefix.missing
    };
  });
  const scope = answers.filter(verdict => verdict.decision === 'cleared').map(verdict => verdict.digest);
  const payload = {
    format: DOCUMENT_FORMAT,
    id: spec.id,
    session: id,
    mode: spec.mode,
    parent: spec.parent ?? null,
    reason: spec.reason ?? null,
    note: spec.note ?? null,
    createdAt: now,
    trustHash: row.trust_hash,
    registration: row.config,
    sessionState: row.closed === null ? 'collecting' : 'closed',
    receipt,
    watermarkHash,
    basis: { prefixes },
    materials: Object.fromEntries(materials),
    answers,
    scope
  };
  return { ...payload, hash: hash(canonical(payload)) };
}

function persistDocument(db, doc) {
  db.prepare(`
    INSERT INTO provisional
      (id,session,mode,parent,reason,note,created,watermark_ordinal,watermark_hash,document)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run(
    doc.id, doc.session, doc.mode, doc.parent, doc.reason, doc.note,
    doc.createdAt, doc.receipt.logOrdinal, doc.watermarkHash, canonical(doc)
  );
  const insertAnswer = db.prepare(`
    INSERT INTO provisional_answers(conclusion,answer_digest,decision,included,detail)
    VALUES (?,?,?,?,?)
  `);
  for (const verdict of doc.answers) {
    insertAnswer.run(
      doc.id, verdict.digest, verdict.decision, Number(doc.scope.includes(verdict.digest)), canonical(verdict)
    );
  }
}

// 办理：按当前收件进度出具只覆盖共有前段的临时复查结论。
export function createProvisional(db, sessionId, raw = {}, now = Date.now()) {
  word(sessionId, '演练编号');
  time(now, '办理时刻');
  const input = parseAssessInput(raw);
  return atomic(db, () => {
    sessionRow(db, sessionId);
    const id = input.id ?? uniqueId(db);
    expect(!db.prepare('SELECT 1 FROM provisional WHERE id=?').get(id),
      'provisional_exists', '临时结论编号已存在');
    const doc = buildDocument(db, sessionId, {
      id, mode: 'assess', note: input.note, answers: input.answers
    }, now);
    persistDocument(db, doc);
    return doc;
  });
}

// 收窄：以既有结论评估过的答复为可选范围，按当前证据重新判定后出具派生结论。
export function narrowProvisional(db, sessionId, raw = {}, now = Date.now()) {
  word(sessionId, '演练编号');
  time(now, '收窄时刻');
  const input = parseNarrowInput(raw);
  return atomic(db, () => {
    sessionRow(db, sessionId);
    const parentRow = db.prepare('SELECT document FROM provisional WHERE id=? AND session=?')
      .get(input.conclusion, sessionId);
    expect(parentRow, 'provisional_unknown', '原临时结论不存在或不属于本演练');
    const parent = JSON.parse(parentRow.document);
    const assessed = new Set(parent.answers.map(verdict => verdict.digest));
    for (const digest of input.include) {
      expect(assessed.has(digest), 'narrow_scope',
        '收窄范围只能取自原结论评估过的答复，不能加入未复查对象：' + digest);
    }
    const id = input.id ?? uniqueId(db);
    expect(!db.prepare('SELECT 1 FROM provisional WHERE id=?').get(id),
      'provisional_exists', '临时结论编号已存在');
    const doc = buildDocument(db, sessionId, {
      id, mode: 'narrow', parent: input.conclusion,
      reason: input.reason, note: input.note, include: input.include
    }, now);
    persistDocument(db, doc);
    return doc;
  });
}

// 重查：用当前收件进度重算原结论的全部答复，记录新分歧与范围变化；不改动原结论。
export function recheckProvisional(db, sessionId, raw = {}, now = Date.now()) {
  word(sessionId, '演练编号');
  time(now, '重查时刻');
  expect(raw && typeof raw === 'object' && Object.getPrototypeOf(raw) === Object.prototype,
    'invalid_input', '重查输入必须是 JSON 对象');
  const conclusion = word(raw.conclusion ?? '', '临时结论编号');
  return atomic(db, () => {
    const session = sessionRow(db, sessionId);
    const row = db.prepare('SELECT document FROM provisional WHERE id=? AND session=?')
      .get(conclusion, sessionId);
    expect(row, 'provisional_unknown', '临时结论不存在或不属于本演练');
    const original = JSON.parse(row.document);
    const { receipt, watermarkHash, disputes } = loadReceipt(db, sessionId);
    const materials = new Map();
    for (const dispute of disputes) {
      materials.set(dispute.original.digest, dispute.original.envelope);
      for (const alt of dispute.alternatives) materials.set(alt.digest, alt.envelope);
    }
    const resolve = makeResolver(db, sessionId, session.config, materials);
    const current = new Map(original.answers.map(saved => [
      saved.digest, evaluateAnswer({ answerDigest: saved.digest, resolve, disputes })
    ]));
    const oldKeys = new Set(original.receipt.disputes.map(dispute => dispute.key));
    const newDisputes = receipt.disputes.filter(dispute => !oldKeys.has(dispute.key));
    const answers = original.answers.map(saved => {
      const fresh = current.get(saved.digest);
      return {
        digest: saved.digest,
        originalDecision: saved.decision,
        currentDecision: fresh.decision,
        changed: fresh.decision !== saved.decision,
        blockers: fresh.blockers
      };
    });
    const stillUsable = original.scope.every(digest => current.get(digest)?.decision === 'cleared');
    const report = {
      format: 'drill-provisional-recheck/v1',
      id: original.id,
      session: sessionId,
      recheckedAt: now,
      original: {
        createdAt: original.createdAt,
        watermarkOrdinal: original.receipt.logOrdinal,
        watermarkHash: original.watermarkHash,
        scope: original.scope
      },
      current: {
        watermarkOrdinal: receipt.logOrdinal,
        watermarkHash,
        disputes: receipt.disputes
      },
      newDisputes,
      answers,
      stillUsable,
      recommendation: stillUsable ? 'remain_in_force' : 'reissue_narrowed_conclusion'
    };
    db.prepare(`
      INSERT INTO provisional_rechecks(conclusion,at,watermark_ordinal,report)
      VALUES (?,?,?,?)
    `).run(conclusion, now, receipt.logOrdinal, canonical(report));
    return report;
  });
}

export function listProvisional(db, sessionId) {
  word(sessionId, '演练编号');
  return atomic(db, () => {
    sessionRow(db, sessionId);
    const rows = db.prepare(`
      SELECT id,mode,parent,reason,note,created,watermark_ordinal,watermark_hash,document
      FROM provisional WHERE session=? ORDER BY created DESC,rowid DESC
    `).all(sessionId);
    return {
      id: sessionId,
      entries: rows.map(row => {
        const doc = JSON.parse(row.document);
        const decisions = {};
        for (const verdict of doc.answers) decisions[verdict.decision] = (decisions[verdict.decision] ?? 0) + 1;
        return {
          id: row.id,
          mode: row.mode,
          parent: row.parent,
          reason: row.reason,
          note: row.note,
          createdAt: row.created,
          watermarkOrdinal: row.watermark_ordinal,
          watermarkHash: row.watermark_hash,
          answerCount: doc.answers.length,
          decisions,
          scope: doc.scope
        };
      })
    };
  }, true);
}

export function showProvisional(db, sessionId, conclusionId) {
  word(sessionId, '演练编号');
  word(conclusionId, '临时结论编号');
  return atomic(db, () => {
    const row = db.prepare('SELECT document FROM provisional WHERE id=? AND session=?')
      .get(conclusionId, sessionId);
    expect(row, 'provisional_unknown', '临时结论不存在或不属于本演练');
    const recheckRows = db.prepare(`
      SELECT seq,at,watermark_ordinal,report FROM provisional_rechecks
      WHERE conclusion=? ORDER BY seq
    `).all(conclusionId);
    return {
      document: JSON.parse(row.document),
      rechecks: recheckRows.map(item => ({
        seq: item.seq, at: item.at, watermarkOrdinal: item.watermark_ordinal,
        report: JSON.parse(item.report)
      }))
    };
  }, true);
}

export function exportProvisional(db, sessionId, conclusionId) {
  return showProvisional(db, sessionId, conclusionId).document;
}

// 离线复核：仅凭结论档案内嵌的登记、签名原件与分歧快照重算水印、共同前段和逐条判定。
export function verifyProvisionalDocument(doc, expectedTrust) {
  hashString(expectedTrust, '外部登记摘要');
  record(doc, DOCUMENT_KEYS, '临时复查结论档案');
  expect(doc.format === DOCUMENT_FORMAT, 'provisional_version', '不支持的临时结论版本');
  time(doc.createdAt, '结论办理时刻');
  hashString(doc.watermarkHash, '收件进度水印');
  const { hash: storedHash, ...payload } = doc;
  expect(typeof storedHash === 'string' && /^[a-f0-9]{64}$/u.test(storedHash),
    'provisional_tampered', '临时结论缺少有效哈希');
  expect(hash(canonical(payload)) === storedHash,
    'provisional_tampered', '临时结论哈希不符：依据、范围或原件被改动');

  const config = registration(doc.registration);
  expect(hash(config) === expectedTrust && doc.trustHash === expectedTrust,
    'trust_mismatch', '临时结论绑定的登记摘要与独立可信渠道不符');

  record(doc.receipt, ['logOrdinal', 'logHash', 'touched', 'heads', 'disputes'], '收件进度水印');
  expect(Number.isSafeInteger(doc.receipt.logOrdinal) && doc.receipt.logOrdinal >= 0,
    'provisional_watermark', '收件日志游标异常');
  hashString(doc.receipt.logHash, '收件日志哈希');
  expect(hash(canonical(doc.receipt)) === doc.watermarkHash,
    'provisional_watermark', '收件进度水印与记录内容不符');

  const materials = new Map();
  for (const [digest, envelope] of Object.entries(doc.materials ?? {})) {
    hashString(digest, '内嵌材料摘要');
    expect(envelope && typeof envelope === 'object' && Object.getPrototypeOf(envelope) === Object.prototype,
      'provisional_material', '内嵌材料必须是签名信封对象');
    expect(frameDigest(envelope) === digest, 'provisional_material', '材料摘要与签名原件不符');
    trustedFrame(config, envelope);
    materials.set(digest, envelope);
  }
  const alternativeDigests = new Set();
  for (const dispute of doc.receipt.disputes) {
    for (const alt of dispute.alternatives ?? []) alternativeDigests.add(alt.digest);
  }
  const resolve = digest => {
    const envelope = materials.get(digest);
    if (!envelope) return null;
    return {
      digest, envelope,
      role: envelope.body.role, sequence: envelope.body.seq, kind: envelope.body.kind,
      origin: alternativeDigests.has(digest) ? 'alternative' : 'stream'
    };
  };

  const disputes = doc.receipt.disputes.map(saved => {
    record(saved, ['key', 'role', 'sequence', 'original', 'alternatives'], '签名分歧记录');
    const originalEnvelope = materials.get(saved.original.digest);
    expect(originalEnvelope, 'provisional_material', '缺少分歧首件签名原件');
    const variants = [{ digest: saved.original.digest, envelope: originalEnvelope, origin: 'stream' }];
    for (const alt of saved.alternatives ?? []) {
      hashString(alt.digest, '分歧备选摘要');
      const envelope = materials.get(alt.digest);
      expect(envelope, 'provisional_material', '缺少分歧备选签名原件：' + alt.digest);
      variants.push({ digest: alt.digest, envelope, origin: 'alternative' });
    }
    return { key: saved.key, role: saved.role, sequence: saved.sequence, variants };
  });

  expect(doc.basis && Array.isArray(doc.basis.prefixes), 'provisional_basis', '结论缺少共同前段依据');
  for (const savedPrefix of doc.basis.prefixes) {
    const dispute = disputes.find(item => item.key === savedPrefix.key);
    expect(dispute, 'provisional_basis', '共同前段依据引用了未知分歧：' + savedPrefix.key);
    const fresh = commonPrefix(dispute, resolve);
    const stripped = {
      key: fresh.key, role: fresh.role, sequence: fresh.sequence,
      common: fresh.common, complete: fresh.complete,
      boundarySequence: fresh.boundarySequence, divergenceSequence: fresh.divergenceSequence,
      missing: fresh.missing
    };
    expect(canonical(stripped) === canonical(savedPrefix),
      'provisional_recompute', '共同前段重算结果与结论依据不一致：' + savedPrefix.key);
  }

  for (const savedVerdict of doc.answers) {
    const fresh = evaluateAnswer({ answerDigest: savedVerdict.digest, resolve, disputes });
    expect(canonical(fresh) === canonical(savedVerdict),
      'provisional_recompute', '答复判定离线重算与结论记录不一致：' + savedVerdict.digest);
  }
  const recomputedScope = doc.answers
    .filter(verdict => verdict.decision === 'cleared')
    .map(verdict => verdict.digest);
  expect(canonical(doc.scope) === canonical(recomputedScope),
    'provisional_scope', '可用范围与逐条判定不一致');

  return {
    verified: true,
    format: doc.format,
    id: doc.id,
    session: doc.session,
    mode: doc.mode,
    parent: doc.parent,
    createdAt: doc.createdAt,
    sessionState: doc.sessionState,
    watermark: {
      logOrdinal: doc.receipt.logOrdinal,
      logHash: doc.receipt.logHash,
      watermarkHash: doc.watermarkHash,
      disputes: doc.receipt.disputes.map(dispute => ({
        key: dispute.key, role: dispute.role, sequence: dispute.sequence,
        alternatives: dispute.alternatives.length
      }))
    },
    prefixes: doc.basis.prefixes.map(prefix => ({
      key: prefix.key, complete: prefix.complete,
      boundarySequence: prefix.boundarySequence,
      divergenceSequence: prefix.divergenceSequence,
      common: prefix.common
    })),
    scope: doc.scope,
    decisions: Object.fromEntries(doc.answers.map(verdict => [verdict.digest, verdict.decision])),
    answerCount: doc.answers.length
  };
}
