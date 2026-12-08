import { canonical,expect,hash,time,word } from '../wire/data.js';
import { streamProgress } from '../inbox/causality.js';
import { atomic } from './database.js';
import { advance,appendLog,sessionRow } from './registry.js';

export function assessClosure(db,row) {
  const issues=[];
  for (const stream of streamProgress(db,row.id)) {
    if (stream.forked) issues.push({role:stream.role,reason:'forked'});
    if (!stream.sealed) issues.push({role:stream.role,reason:'no_seal'});
  }
  const remaining=db.prepare(`
    SELECT role,sequence,state,issue FROM frames WHERE session=? AND state<>'accepted' ORDER BY role,sequence
  `).all(row.id);
  for (const frame of remaining) {
    issues.push({role:frame.role,sequence:frame.sequence,reason:frame.issue??frame.state});
  }
  return issues;
}

export function commitment(db,row) {
  const heads=streamProgress(db,row.id).map(stream=>({
    role:stream.role,seq:stream.sequence,digest:stream.digest
  }));
  const counts=db.prepare(`
    SELECT kind,count(*) AS count FROM frames WHERE session=? AND state='accepted' GROUP BY kind
  `).all(row.id);
  const facts=Object.fromEntries(counts.map(entry=>[entry.kind,entry.count]));
  return {id:row.id,trustHash:row.trust_hash,heads,counts:facts};
}

export function finalize(db,id,now) {
  word(id,'演练编号');
  time(now);
  return atomic(db,()=>{
    const row=sessionRow(db,id);
    if (row.closed!==null) return {closedAt:row.closed,...JSON.parse(row.closure),replayed:true};
    expect(now>=row.config.endsAt,'still_running','演练窗口尚未结束');
    const issues=assessClosure(db,row);
    if (issues.length) return {id,closure:'waiting',issues,replayed:false};
    advance(db,row,now);
    const manifest=commitment(db,row);
    const sealed={manifest,root:hash(manifest)};
    db.prepare('UPDATE sessions SET closed=?,closure=? WHERE id=?').run(now,canonical(sealed),id);
    appendLog(db,id,now,'closed',{root:sealed.root});
    return {closedAt:now,...sealed,replayed:false};
  });
}
