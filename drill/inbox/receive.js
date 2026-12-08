import { atomic } from '../session/database.js';
import { advance,appendLog,sessionRow } from '../session/registry.js';
import { canonical,EvidenceError,expect,record,time } from '../wire/data.js';
import { frameDigest,trustedFrame } from '../wire/frames.js';
import { dependencyOf } from './causality.js';
import { drain } from './link.js';

function gateFork(db,row,old,body,frame,digest,now) {
  const seen=db.prepare('SELECT 1 FROM forks WHERE session=? AND digest=?').get(row.id,digest);
  if (seen) return {digest,state:'forked',linked:[],replayed:true};
  const { count }=db.prepare('SELECT count(*) count FROM forks WHERE session=?').get(row.id);
  expect(count<256,'fork_capacity','签名分歧保留已达到演练上限');
  advance(db,row,now);
  db.prepare('INSERT INTO forks VALUES(?,?,?,?,?,?,?)')
    .run(row.id,body.role,body.seq,old.digest,canonical(frame),digest,now);
  db.prepare('UPDATE streams SET forked=1 WHERE session=? AND role=?').run(row.id,body.role);
  appendLog(db,row.id,now,'forked',{role:body.role,sequence:body.seq,original:old.digest,alternative:digest});
  return {digest,state:'forked',linked:[],replayed:false};
}

export function receive(db,frame,now) {
  time(now,'入账时间');
  record(frame,['body','signature'],'签名帧');
  record(frame.body,['session','actor','role','seq','prior','at','kind','data'],'帧');
  return atomic(db,()=>{
    const row=sessionRow(db,frame.body.session);
    const body=trustedFrame(row.config,frame);
    expect(now>=body.at,'future_frame','入账不能早于事件');
    const id=row.id;
    const digest=frameDigest(frame);
    const old=db.prepare('SELECT * FROM frames WHERE session=? AND role=? AND sequence=?').get(id,body.role,body.seq);
    if (old?.digest===digest) {
      return {digest,state:old.state,issue:old.issue,linked:[],replayed:true};
    }
    expect(row.closed===null,'closed_session','演练已封存，只接受原帧幂等确认');
    if (old) return gateFork(db,row,old,body,frame,digest,now);
    advance(db,row,now);
    db.prepare("INSERT INTO frames VALUES(?,?,?,?,?,?,?,?,?,'pending',NULL,NULL)")
      .run(id,body.role,body.seq,body.kind,dependencyOf(body),digest,canonical(frame),body.at,now);
    appendLog(db,id,now,'received',{role:body.role,sequence:body.seq,digest});
    const linked=drain(db,id,now);
    const after=db.prepare('SELECT state,issue FROM frames WHERE session=? AND digest=?').get(id,digest);
    return {digest,...after,linked,replayed:false};
  });
}

export function importBatch(db,input,now) {
  time(now);
  record(input,['frames'],'来件批次');
  expect(Array.isArray(input.frames)&&input.frames.length>0&&input.frames.length<=128,
    'invalid_batch','每批须含 1 至 128 份来件');
  const handled=[];
  const denied=[];
  for (const [index,frame] of input.frames.entries()) {
    try {
      handled.push({index,...receive(db,frame,now)});
    } catch(error) {
      if (!(error instanceof EvidenceError)) throw error;
      denied.push({index,code:error.code,message:error.message});
    }
  }
  return {handled,denied};
}
