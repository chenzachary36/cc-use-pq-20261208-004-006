import { roles } from '../wire/frames.js';

export function dependencyOf(body) {
  switch (body.kind) {
    case 'display': return body.data.notice;
    case 'answer': return body.data.display;
    default: return null;
  }
}

export function claimOf(body) {
  if (body.kind==='notice') return body.data.id;
  if (body.kind==='seal') return null;
  return dependencyOf(body);
}

function parentCheck(db,frame,body) {
  const required=dependencyOf(body);
  if (!required) return null;
  const parent=db.prepare('SELECT kind,document,state,happened,role FROM frames WHERE session=? AND digest=?')
    .get(frame.session,required);
  if (!parent || parent.state==='pending') return 'waiting_parent';
  if (parent.state!=='accepted') return 'ineligible_parent';
  const origin=db.prepare('SELECT forked FROM streams WHERE session=? AND role=?').get(frame.session,parent.role);
  if (origin.forked) return 'parent_under_review';
  const expected=body.kind==='display'?'notice':'display';
  if (parent.kind!==expected) return 'wrong_parent_type';
  if (body.at<parent.happened) return 'causal_time';
  if (expected==='display' && JSON.parse(parent.document).body.data.outcome!=='shown') {
    return 'not_shown';
  }
  return null;
}

export function classifyFrame(db,frame,head,body) {
  if (head.forked) return 'stream_under_review';
  if (head.sealed) return 'after_seal';
  if (frame.sequence!==head.sequence+1) return 'waiting_sequence';
  if (body.prior!==head.digest) return 'discontinuous_chain';
  if (body.at<head.time) return 'backward_event';
  const relation=parentCheck(db,frame,body);
  if (relation) return relation;
  const target=claimOf(body);
  if (target!==null && db.prepare('SELECT 1 FROM claims WHERE session=? AND role=? AND target=?')
    .get(frame.session,frame.role,target)) {
    return 'duplicate_business_claim';
  }
  return 'accepted';
}

export function streamProgress(db,id) {
  const get=db.prepare('SELECT * FROM streams WHERE session=? AND role=?');
  return roles.map(role=>get.get(id,role));
}
