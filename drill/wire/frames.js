import { expect,hash,hashString,integer,oneOf,record,time,word } from './data.js';
import { signEnvelope,verifyEnvelope } from './keys.js';

export const roles=['publisher','display','learner'];
export const genesis='0'.repeat(64);
export const maxSequence=256;
const cueCodes=['attention-boundary','hands-on','practice-end'];
const primaryKinds={publisher:'notice',display:'display',learner:'answer'};

export function parseFrame(body) {
  record(body,['session','actor','role','seq','prior','at','kind','data'],'通信帧');
  word(body.session,'会话');
  word(body.actor,'端');
  oneOf(body.role,roles,'角色');
  integer(body.seq,1,maxSequence,'序号');
  hashString(body.prior,'前序摘要');
  time(body.at);
  oneOf(body.kind,[primaryKinds[body.role],'seal'],'角色签发用途');
  expect((body.seq===1)===(body.prior===genesis),'wrong_prior','首帧必须且只能使用起始摘要');
  switch (body.kind) {
    case 'notice':
      record(body.data,['id','cue'],'教学提示');
      word(body.data.id,'提示编号');
      oneOf(body.data.cue,cueCodes,'提示类别');
      break;
    case 'display':
      record(body.data,['notice','outcome'],'渲染声明');
      hashString(body.data.notice,'提示摘要');
      oneOf(body.data.outcome,['shown','unavailable'],'显示状态');
      break;
    case 'answer':
      record(body.data,['display','outcome'],'学员答题');
      hashString(body.data.display,'显示摘要');
      oneOf(body.data.outcome,['reviewed','declined'],'答题结论');
      break;
    case 'seal':
      record(body.data,['count'],'发端封口');
      integer(body.data.count,0,maxSequence-1,'发端事件数');
      expect(body.data.count===body.seq-1,'seal_count','封口必须确认此前所有本端序号');
      break;
  }
}

function endpoint(session,role) {
  oneOf(role,roles,'角色');
  return session.endpoints.find(item=>item.role===role);
}

export function enforceBinding(session,body) {
  const participant=endpoint(session,body.role);
  expect(body.session===session.id && body.actor===participant.actor,'wrong_actor','帧不属于本演练登记角色');
  expect(body.at>=session.opensAt && body.at<session.endsAt,'outside_window','事件时点不在演练范围内');
  return participant.key;
}

export function signedFrame(session,body,privateKey) {
  parseFrame(body);
  return signEnvelope('frame',body,privateKey,enforceBinding(session,body));
}

export function trustedFrame(session,envelope) {
  parseFrame(envelope?.body);
  return verifyEnvelope('frame',envelope,enforceBinding(session,envelope.body),parseFrame);
}

export function frameDigest(envelope) {
  return hash(envelope);
}
