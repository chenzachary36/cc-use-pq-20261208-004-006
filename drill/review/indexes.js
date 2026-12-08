import { expect,integer,oneOf,word } from '../wire/data.js';
import { maxSequence,roles } from '../wire/frames.js';
import { sessionRow } from '../session/registry.js';
import { atomic } from '../session/database.js';

export function eventHistory(db,id,after=0,limit=50) {
  word(id,'演练编号');
  integer(after,0,Number.MAX_SAFE_INTEGER,'事件游标');
  integer(limit,1,200,'事件页长');
  sessionRow(db,id);
  const rows=db.prepare('SELECT * FROM log WHERE session=? AND ordinal>? ORDER BY ordinal LIMIT ?')
    .all(id,after,limit+1);
  const page=rows.slice(0,limit).map(row=>({...row,detail:JSON.parse(row.detail)}));
  return {id,entries:page,next:rows.length>limit?page.at(-1).ordinal:null};
}

export function frameHistory(db,id,role,after=0,limit=50) {
  word(id,'演练编号');
  oneOf(role,roles,'角色');
  integer(after,0,maxSequence,'来件游标');
  integer(limit,1,128,'页长');
  return atomic(db,()=>{
    sessionRow(db,id);
    const rows=db.prepare(`
      SELECT sequence,kind,digest,arrived,state,issue,linked,dependency FROM frames
      WHERE session=? AND role=? AND sequence>? ORDER BY sequence LIMIT ?
    `).all(id,role,after,limit+1);
    const entries=rows.slice(0,limit).map(row=>({...row}));
    return {id,role,entries,next:rows.length>limit?entries.at(-1).sequence:null};
  },true);
}

export function divergent(db,id,role,seq) {
  word(id,'演练编号');
  oneOf(role,roles,'角色');
  integer(seq,1,maxSequence,'冲突序号');
  return atomic(db,()=>{
    sessionRow(db,id);
    const base=db.prepare('SELECT digest,document FROM frames WHERE session=? AND role=? AND sequence=?').get(id,role,seq);
    expect(base,'unknown_frame','没有该位置的首份来件');
    const rows=db.prepare(`
      SELECT digest,alternative,detected FROM forks WHERE session=? AND role=? AND sequence=? ORDER BY detected,digest
    `).all(id,role,seq);
    return {
      id,role,sequence:seq,original:{digest:base.digest,envelope:JSON.parse(base.document)},
      alternatives:rows.map(row=>({digest:row.digest,envelope:JSON.parse(row.alternative),detectedAt:row.detected}))
    };
  },true);
}
