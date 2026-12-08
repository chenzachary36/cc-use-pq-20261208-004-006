import { appendLog } from '../session/registry.js';
import { claimOf,classifyFrame,streamProgress } from './causality.js';

const temporary=new Set(['waiting_parent','waiting_sequence','stream_under_review','parent_under_review']);

function linkOne(db,frame,head,now) {
  const {body}=JSON.parse(frame.document);
  const state=classifyFrame(db,frame,head,body);
  if (temporary.has(state)) {
    db.prepare("UPDATE frames SET issue=? WHERE session=? AND digest=? AND COALESCE(issue,'')<>?")
      .run(state,frame.session,frame.digest,state);
    return null;
  }
  if (state!=='accepted') {
    db.prepare("UPDATE frames SET state='rejected',issue=?,linked=? WHERE session=? AND digest=?")
      .run(state,now,frame.session,frame.digest);
    appendLog(db,frame.session,now,'rejected',{role:frame.role,sequence:frame.sequence,digest:frame.digest,reason:state});
    return false;
  }
  db.prepare("UPDATE frames SET state='accepted',issue=NULL,linked=? WHERE session=? AND digest=?")
    .run(now,frame.session,frame.digest);
  db.prepare('UPDATE streams SET sequence=?,digest=?,time=?,sealed=? WHERE session=? AND role=?')
    .run(frame.sequence,frame.digest,frame.happened,Number(frame.kind==='seal'),frame.session,frame.role);
  const target=claimOf(body);
  if (target!==null) {
    db.prepare('INSERT INTO claims VALUES(?,?,?,?)').run(frame.session,frame.role,target,frame.digest);
  }
  appendLog(db,frame.session,now,'linked',{role:frame.role,sequence:frame.sequence,digest:frame.digest});
  return true;
}

export function drain(db,id,now) {
  const next=db.prepare("SELECT * FROM frames WHERE session=? AND role=? AND state='pending' ORDER BY sequence LIMIT 1");
  const activated=[];
  let changed;
  do {
    changed=false;
    for (const head of streamProgress(db,id)) {
      const row=next.get(id,head.role);
      if (!row) continue;
      const outcome=linkOne(db,row,head,now);
      if (outcome!==null) changed=true;
      if (outcome===true) activated.push(row.digest);
    }
  } while (changed);
  return activated;
}
