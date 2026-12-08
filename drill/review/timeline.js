import { expect,integer,oneOf,word } from '../wire/data.js';
import { roles,genesis,maxSequence } from '../wire/frames.js';
import { atomic } from '../session/database.js';
import { sessionRow } from '../session/registry.js';
import { streamProgress } from '../inbox/causality.js';
import { assessClosure } from '../session/closure.js';

function gaps(db,id,stream) {
  if (stream.sealed) return [];
  const found=db.prepare('SELECT sequence FROM frames WHERE session=? AND role=? AND sequence>? ORDER BY sequence')
    .all(id,stream.role,stream.sequence);
  const missing=[];
  let expected=stream.sequence+1;
  for (const row of found) {
    if (row.sequence>expected) missing.push({from:expected,to:row.sequence-1});
    expected=row.sequence+1;
  }
  return missing;
}

export function status(db,id) {
  word(id,'演练编号');
  return atomic(db,()=>{
    const row=sessionRow(db,id);
    const streams=streamProgress(db,id).map(s=>({
      role:s.role,seq:s.sequence,digest:s.digest,sealed:Boolean(s.sealed),forked:Boolean(s.forked),
      missing:gaps(db,id,s)
    }));
    return {
      id,trustHash:row.trust_hash,registeredAt:row.registered,
      opensAt:row.config.opensAt,endsAt:row.config.endsAt,
      state:row.closed===null?'collecting':'closed',
      closedAt:row.closed,commitment:row.closure?JSON.parse(row.closure):null,
      streams,issues:assessClosure(db,row)
    };
  },true);
}

function claim(db,id,role,target) {
  return db.prepare(`
    SELECT f.* FROM claims c JOIN frames f ON f.session=c.session AND f.digest=c.digest
    WHERE c.session=? AND c.role=? AND c.target=?
  `).get(id,role,target)??null;
}

function view(row) {
  if (!row) return null;
  const body=JSON.parse(row.document).body;
  return {digest:row.digest,sequence:row.sequence,time:row.happened,linkedAt:row.linked,observation:body.data.outcome??body.data.cue};
}

function renderNotice(db,session,row,forked) {
  const display=claim(db,session.id,'display',row.digest);
  const answer=display?claim(db,session.id,'learner',display.digest):null;
  const seen=view(display);
  const received=view(answer);
  const notice=JSON.parse(row.document).body.data;
  let state='issued';
  if (forked) state='contested';
  else if (received) state=received.observation;
  else if (seen) state=seen.observation==='unavailable'?'unavailable':session.closed?'shown_without_answer':'shown';
  else if (session.closed) state='no_display_evidence';
  return {id:notice.id,cue:notice.cue,state,notice:view(row),display:seen,answer:received};
}

export function notices(db,id,{after=0,limit=50}={}) {
  word(id,'演练编号');
  integer(after,0,maxSequence,'提示上一页序号');
  integer(limit,1,100,'每页数量');
  return atomic(db,()=>{
    const row=sessionRow(db,id);
    const forked=streamProgress(db,id).some(s=>s.forked);
    const records=db.prepare(`
      SELECT * FROM frames WHERE session=? AND state='accepted' AND kind='notice' AND sequence>?
      ORDER BY sequence LIMIT ?
    `).all(id,after,limit+1);
    const entries=records.slice(0,limit).map(item=>renderNotice(db,row,item,forked));
    return {id,state:row.closed===null?'collecting':'closed',entries,
      next:records.length>limit?entries.at(-1).notice.sequence:null};
  },true);
}

export function readNotice(db,id,noticeId) {
  word(id,'演练编号');
  word(noticeId,'提示编号');
  return atomic(db,()=>{
    const session=sessionRow(db,id);
    const row=claim(db,id,'publisher',noticeId);
    expect(row,'unknown_notice','该提示不存在或还有链缺口');
    return renderNotice(db,session,row,streamProgress(db,id).some(s=>s.forked));
  },true);
}

export function nextFrame(db,id,role) {
  word(id,'演练编号');
  oneOf(role,roles,'角色');
  return atomic(db,()=>{
    const session=sessionRow(db,id);
    const stream=streamProgress(db,id).find(item=>item.role===role);
    const found=db.prepare('SELECT 1 FROM frames WHERE session=? AND role=? AND sequence=?')
      .get(id,role,stream.sequence+1);
    expect(session.closed===null&&!stream.sealed&&!stream.forked&&!found&&stream.sequence<maxSequence,
      'stream_blocked','该角色无法生成下一次连续签发建议');
    return {session:id,actor:session.config.endpoints.find(item=>item.role===role).actor,
      role,seq:stream.sequence+1,prior:stream.digest??genesis,previousAt:stream.time};
  },true);
}
