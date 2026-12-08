import { atomic } from './database.js';
import { canonical,expect,hash,record,time,word,oneOf } from '../wire/data.js';
import { parsePublic } from '../wire/keys.js';
import { roles,genesis } from '../wire/frames.js';

export function registration(value) {
  record(value,['id','opensAt','endsAt','endpoints'],'演练登记');
  word(value.id,'演练编号');
  time(value.opensAt,'开始');
  time(value.endsAt,'结束');
  expect(value.endsAt>value.opensAt && value.endsAt-value.opensAt<=7200000,
    'invalid_window','演练窗口必须为正且至多两小时');
  expect(Array.isArray(value.endpoints)&&value.endpoints.length===roles.length,'invalid_endpoints','每种角色须登记一个端');
  const actors=new Set();
  const keys=new Set();
  const endpoints=new Map();
  for (const endpoint of value.endpoints) {
    record(endpoint,['role','actor','key'],'角色登记');
    oneOf(endpoint.role,roles,'角色');
    word(endpoint.actor,'端标识');
    parsePublic(endpoint.key);
    expect(!actors.has(endpoint.actor)&&!keys.has(endpoint.key)&&!endpoints.has(endpoint.role),
      'invalid_endpoints','端标识、角色及签名身份均须独立');
    actors.add(endpoint.actor);
    keys.add(endpoint.key);
    endpoints.set(endpoint.role,endpoint);
  }
  return {...value,endpoints:roles.map(role=>endpoints.get(role))};
}

export function appendLog(db,id,now,action,detail) {
  db.prepare('INSERT INTO log(session,at,action,detail) VALUES(?,?,?,?)').run(id,now,action,canonical(detail));
}

export function sessionRow(db,id) {
  const row=db.prepare('SELECT * FROM sessions WHERE id=?').get(id);
  expect(row,'unknown_session','演练编号未登记');
  return {...row,config:JSON.parse(row.registration)};
}

export function advance(db,row,now) {
  time(now,'入账时刻');
  expect(now>=row.touched,'clock_regression','入账时刻早于最近的已记事实');
  db.prepare('UPDATE sessions SET touched=? WHERE id=?').run(now,row.id);
}

export function register(db,raw,now) {
  time(now,'登记时间');
  const config=registration(raw);
  const trustHash=hash(config);
  return atomic(db,()=>{
    const prior=db.prepare('SELECT trust_hash FROM sessions WHERE id=?').get(config.id);
    if (prior) {
      expect(prior.trust_hash===trustHash,'registration_conflict','演练编号已绑定其他登记');
      return {id:config.id,trustHash,replayed:true};
    }
    db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,NULL,NULL)').run(config.id,canonical(config),trustHash,now,now);
    const add=db.prepare('INSERT INTO streams VALUES(?,?,0,?,?,0,0)');
    for (const role of roles) add.run(config.id,role,genesis,config.opensAt);
    appendLog(db,config.id,now,'registered',{trustHash});
    return {id:config.id,trustHash,replayed:false};
  });
}
