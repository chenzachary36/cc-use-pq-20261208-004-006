import { mkdirSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { expect,readDocument,word } from './wire/data.js';
import { createIdentity } from './wire/keys.js';
import { signedFrame } from './wire/frames.js';
import { connect } from './session/database.js';
import { register,sessionRow } from './session/registry.js';
import { finalize } from './session/closure.js';
import { receive,importBatch } from './inbox/receive.js';
import { nextFrame,notices,readNotice,status } from './review/timeline.js';
import { audit,exportFinal,verifyFinal } from './review/archive.js';
import { bindOutbox,openOutbox } from './dispatch/store.js';
import { issue } from './dispatch/issue.js';
import { attempts,outgoing,outgoingBundle } from './dispatch/transport.js';
import { auditOutbox } from './dispatch/integrity.js';
import { retransmit } from './dispatch/retransmit.js';
import { evidenceByDigest } from './review/evidence.js';
import { worklist } from './review/recovery.js';
import { archiveReceipt,verifyReceipt } from './review/receipt.js';
import { divergent,eventHistory,frameHistory } from './review/indexes.js';
import {
  createProvisional, exportProvisional, listProvisional,
  narrowProvisional, recheckProvisional, showProvisional, verifyProvisionalDocument
} from './review/provisional.js';

function writeKeyring(path) {
  mkdirSync(path,{mode:0o700});
  const keys=createIdentity();
  const publicPath=join(path,'public.json');
  const privatePath=join(path,'private.json');
  writeFileSync(privatePath,JSON.stringify({privateKey:keys.privateKey}),{mode:0o600,flag:'wx'});
  writeFileSync(publicPath,JSON.stringify({publicKey:keys.publicKey}),{mode:0o644,flag:'wx'});
  return {publicPath,privatePath};
}

const handlers={
  'keygen':[false,['path'],[],a=>writeKeyring(a.path)],
  'register':[true,['input'],['now'],(a,db)=>register(db,a.input,a.now)],
  'next':[true,['id','role'],[],(a,db)=>nextFrame(db,a.id,a.role)],
  'sign':[true,['id','input','key'],[],(a,db)=>signedFrame(sessionRow(db,word(a.id,'演练')).config,a.input,a.key)],
  'receive':[true,['input'],['now'],(a,db)=>receive(db,a.input,a.now)],
  'collect':[true,['input'],['now'],(a,db)=>importBatch(db,a.input,a.now)],
  'outbox-bind':['outbox',['input','role','trust'],[],(a,db)=>bindOutbox(db,a.input,a.role,a.trust)],
  'outbox-issue':['outbox',['input','key'],[],(a,db)=>issue(db,a.input,a.key)],
  'outbox-list':['outbox',[],['after','limit','mode'],(a,db)=>outgoing(db,a)],
  'outbox-send':['outbox',[],['after','limit','mode'],(a,db)=>outgoingBundle(db,a)],
  'outbox-record':['outbox',['input'],['now'],(a,db)=>attempts(db,a.input,a.now)],
  'outbox-audit':['outbox',[],[],(a,db)=>auditOutbox(db)],
  'outbox-retransmit':['outbox',['input'],[],(a,db)=>retransmit(db,a.input)],
  'worklist':[true,['id','role'],['after','limit'],(a,db)=>worklist(db,a.id,a.role,a)],
  'evidence':[true,['id','digest'],[],(a,db)=>evidenceByDigest(db,a.id,a.digest)],
  'receipt':[true,['id'],[],(a,db)=>archiveReceipt(db,a.id)],
  'status':[true,['id'],[],(a,db)=>status(db,a.id)],
  'notices':[true,['id'],['after','limit'],(a,db)=>notices(db,a.id,a)],
  'notice':[true,['id','notice'],[],(a,db)=>readNotice(db,a.id,a.notice)],
  'events':[true,['id'],['after','limit'],(a,db)=>eventHistory(db,a.id,a.after,a.limit)],
  'frames':[true,['id','role'],['after','limit'],(a,db)=>frameHistory(db,a.id,a.role,a.after,a.limit)],
  'fork':[true,['id','role','seq'],[],(a,db)=>divergent(db,a.id,a.role,a.seq)],
  'finalize':[true,['id'],['now'],(a,db)=>finalize(db,a.id,a.now)],
  'provisional-create':[true,['id','input'],['now'],(a,db)=>createProvisional(db,a.id,a.input,a.now)],
  'provisional-narrow':[true,['id','input'],['now'],(a,db)=>narrowProvisional(db,a.id,a.input,a.now)],
  'provisional-recheck':[true,['id','input'],['now'],(a,db)=>recheckProvisional(db,a.id,a.input,a.now)],
  'provisional-list':[true,['id'],[],(a,db)=>listProvisional(db,a.id)],
  'provisional-show':[true,['id','conclusion'],[],(a,db)=>showProvisional(db,a.id,a.conclusion)],
  'provisional-export':[true,['id','conclusion'],[],(a,db)=>exportProvisional(db,a.id,a.conclusion)],
  'provisional-verify':[false,['input','trust'],[],a=>verifyProvisionalDocument(a.input,a.trust)],
  'audit':[true,['id'],[],(a,db)=>audit(db,a.id)],
  'export':[true,['id'],[],(a,db)=>exportFinal(db,a.id)],
  'verify':[false,['input','trust'],['receipt'],a=>a.receipt?verifyReceipt(a.input,a.trust,a.receipt):verifyFinal(a.input,a.trust)]
};

function fields([usesDB,required,optional]) {
  return {required:usesDB?['db',...required]:required,optional};
}

function help() {
  process.stdout.write('训程信证\n');
  for (const [name,spec] of Object.entries(handlers)) {
    const args=fields(spec);
    const rendered=[...args.required.map(key=>'--'+key+' <值>'),...args.optional.map(key=>'[--'+key+' <值>]')];
    process.stdout.write(name+' '+rendered.join(' ')+'\n');
  }
}

function run(argv) {
  const [action,...parameters]=argv;
  if (!action || action==='--help') return help();
  expect(Object.hasOwn(handlers,action),'usage','没有此操作');
  const spec=handlers[action];
  const [needsDB,,,handler]=spec;
  const {required,optional}=fields(spec);
  const options=Object.fromEntries([...required,...optional].map(key=>[key,{type:'string',multiple:true}]));
  const {values}=parseArgs({args:parameters,options});
  for (const field of required) expect(values[field]?.[0],'usage','缺少 --'+field);
  const input=Object.create(null);
  for (const [name,items] of Object.entries(values)) {
    expect(items.length===1,'usage','重复参数 --'+name);
    const [value]=items;
    if (['now','after','limit','seq'].includes(name)) {
      expect(/^\d+$/u.test(value),'usage','参数不是十进制整数');
      input[name]=Number(value);
    } else if (name==='input' || name==='receipt') input[name]=readDocument(value);
    else if (name==='key') input[name]=readDocument(value,4096).privateKey;
    else input[name]=value;
  }
  if (optional.includes('now')) input.now??=Date.now();
  const db=needsDB==='outbox'?openOutbox(input.db):needsDB?connect(input.db):null;
  try {
    const outcome=handler(input,db);
    process.stdout.write(JSON.stringify(outcome)+'\n');
    if ((action==='audit'||action==='outbox-audit')&&!outcome.ok) process.exitCode=2;
  } finally {
    db?.close();
  }
}

try {
  run(process.argv.slice(2));
} catch(error) {
  process.stderr.write(JSON.stringify({error:error.code??'failure',message:error.message})+'\n');
  process.exitCode=1;
}
