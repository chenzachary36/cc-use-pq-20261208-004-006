import { canonical,expect,hash,hashString,record,time,word } from '../wire/data.js';
import { maxSequence,roles } from '../wire/frames.js';
import { atomic,connect } from '../session/database.js';
import { finalize } from '../session/closure.js';
import { register,registration,sessionRow } from '../session/registry.js';
import { receive } from '../inbox/receive.js';
import { notices,status } from './timeline.js';

const maxFrames=roles.length*maxSequence;

function getEntries(db,id) {
  const statements={
    received:db.prepare('SELECT document AS file,arrived AS at FROM frames WHERE session=? AND digest=?'),
    forked:db.prepare('SELECT alternative AS file,detected AS at FROM forks WHERE session=? AND digest=?')
  };
  const logs=db.prepare("SELECT action,at,detail FROM log WHERE session=? AND action IN ('received','forked') ORDER BY ordinal")
    .all(id);
  const ids=new Set();
  return logs.map(log=>{
    const detail=JSON.parse(log.detail);
    const digest=log.action==='forked'?detail.alternative:detail.digest;
    expect(!ids.has(digest),'archive_corrupt','来件顺序日志有重复');
    ids.add(digest);
    const row=statements[log.action].get(id,digest);
    expect(row && row.at===log.at,'archive_corrupt','来件没有对应的原始材料');
    const envelope=JSON.parse(row.file);
    expect(hash(envelope)===digest,'archive_corrupt','原始材料不匹配来件日志');
    return {arrivedAt:row.at,envelope};
  });
}

function metadata(row,entries) {
  return {
    version:1,registration:row.config,registeredAt:row.registered,closedAt:row.closed,
    entries,closure:row.closure===null?null:JSON.parse(row.closure)
  };
}

export function exportFinal(db,id) {
  word(id,'演练编号');
  return atomic(db,()=>{
    const row=sessionRow(db,id);
    expect(row.closed!==null,'not_closed','只有封存演练可以导出正式档案');
    const entries=getEntries(db,id);
    const {count}=db.prepare('SELECT count(*) count FROM frames WHERE session=?').get(id);
    expect(entries.length===count,'archive_corrupt','有材料未包含在来件日志');
    return metadata(row,entries);
  },true);
}

function importEntries(db,doc) {
  register(db,doc.registration,doc.registeredAt);
  const seen=new Set();
  let previous=doc.registeredAt;
  for (const item of doc.entries) {
    record(item,['arrivedAt','envelope'],'档案来件');
    time(item.arrivedAt,'归档来件时间');
    expect(item.arrivedAt>=previous,'archive_order','档案来件时间倒序');
    if (doc.closedAt!==null) expect(item.arrivedAt<=doc.closedAt,'archive_order','档案材料晚于封存');
    previous=item.arrivedAt;
    const entry=receive(db,item.envelope,item.arrivedAt);
    expect(!seen.has(entry.digest)&&!entry.replayed,'archive_duplicate','档案重复包含来件');
    seen.add(entry.digest);
  }
}

export function verifyFinal(doc,expectedTrust) {
  hashString(expectedTrust,'外部登记摘要');
  record(doc,['version','registration','registeredAt','closedAt','entries','closure'],'封存档案');
  expect(doc.version===1,'archive_version','不支持的档案版本');
  time(doc.registeredAt,'登记时间');
  time(doc.closedAt,'封存时间');
  const config=registration(doc.registration);
  expect(hash(config)===expectedTrust,'trust_mismatch','档案使用的不是预先登记的可信身份');
  expect(Array.isArray(doc.entries)&&doc.entries.length<=maxFrames,'archive_size','档案来件数量异常');
  record(doc.closure,['manifest','root'],'密码封存');
  const db=connect(':memory:');
  try {
    importEntries(db,doc);
    const closed=finalize(db,config.id,doc.closedAt);
    expect(closed.root && canonical({manifest:closed.manifest,root:closed.root})===canonical(doc.closure),
      'archive_corrupt','原始签名来件不能重新得到此封存状态');
    const report=notices(db,config.id,{limit:100});
    const states={};
    let page=report;
    while (true) {
      for (const notice of page.entries) states[notice.state]=(states[notice.state]??0)+1;
      if (page.next===null) break;
      page=notices(db,config.id,{after:page.next,limit:100});
    }
    return {verified:true,id:config.id,root:closed.root,states,streams:status(db,config.id).streams};
  } finally {
    db.close();
  }
}

function snapshot(db,id) {
  const frame=db.prepare(`
    SELECT role,sequence,digest,state,issue,arrived,linked FROM frames WHERE session=? ORDER BY role,sequence
  `).all(id).map(row=>({...row}));
  const claims=db.prepare('SELECT role,target,digest FROM claims WHERE session=? ORDER BY role,target').all(id).map(row=>({...row}));
  const forks=db.prepare('SELECT role,sequence,original,digest,detected FROM forks WHERE session=? ORDER BY role,sequence,digest')
    .all(id).map(row=>({...row}));
  return {frame,claims,forks,status:statusInside(db,id)};
}

function journal(db,id) {
  return db.prepare('SELECT at,action,detail FROM log WHERE session=? ORDER BY ordinal')
    .all(id).map(row=>({at:row.at,action:row.action,detail:JSON.parse(row.detail)}));
}

function statusInside(db,id) {
  return db.prepare('SELECT role,sequence,digest,time,sealed,forked FROM streams WHERE session=? ORDER BY role')
    .all(id).map(row=>({...row}));
}

export function audit(db,id) {
  word(id,'演练编号');
  return atomic(db,()=>{
    const row=sessionRow(db,id);
    const issues=[];
    if (hash(registration(row.config))!==row.trust_hash) issues.push('registration_digest');
    const reconstruction=connect(':memory:');
    try {
      const entries=getEntries(db,id);
      const doc=metadata(row,entries);
      const size=snapshot(db,id);
      if (size.frame.length+size.forks.length!==entries.length) issues.push('journal_count');
      importEntries(reconstruction,doc);
      if (row.closed!==null) {
        const result=finalize(reconstruction,id,row.closed);
        if (!result.root || canonical(doc.closure)!==canonical({manifest:result.manifest,root:result.root})) {
          issues.push('closure_digest');
        }
      }
      const copy=snapshot(reconstruction,id);
      if (canonical(journal(db,id))!==canonical(journal(reconstruction,id))) issues.push('journal_projection');
      const reconstructed=sessionRow(reconstruction,id);
      if (row.touched!==reconstructed.touched) issues.push('state_touched');
      for (const key of Object.keys(size)) {
        if (canonical(size[key])!==canonical(copy[key])) issues.push('state_'+key);
      }
    } catch(error) {
      if (typeof error.code!=='string' && !(error instanceof SyntaxError)) throw error;
      issues.push(error.code??'unreadable');
    } finally {
      reconstruction.close();
    }
    return {id,ok:issues.length===0,issues};
  },true);
}
