import { frameDigest, genesis as GENESIS } from '../wire/frames.js';

// 临时复查的纯判定核心。
// 同一个判定既用于收件库实时办理，也用于复核人员离线重算：
// 输入只有“按摘要解析到的签名原件”和“当时已知的签名分歧”，不依赖数据库。

const undeterminedCodes = new Set([
  'answer_missing', 'missing_display', 'missing_notice', 'missing_prior', 'prefix_not_established'
]);
const notUsableCodes = new Set([
  'wrong_parent_kind', 'display_unavailable', 'causal_time', 'chain_link', 'sequence_link'
]);

export function classifyDecision(blockers) {
  if (blockers.some(item => undeterminedCodes.has(item.code))) return 'undetermined';
  if (blockers.some(item => notUsableCodes.has(item.code))) return 'not_usable';
  if (blockers.length) return 'contested';
  return 'cleared';
}

function blocker(code, fields = {}) {
  return { code, ...fields };
}

// 沿一帧的 prior 指针走完整条本端签名链。
// 返回的 nodes 按“根帧 -> 前序 -> … -> 首帧”的倒序排列。
export function walkPrior(resolve, start) {
  const nodes = [];
  const missing = [];
  const seen = new Set();
  let current = start;
  for (let hops = 0; hops <= 257; hops += 1) {
    if (!current || !current.envelope) {
      return { nodes, missing, complete: false, broken: 'start_missing' };
    }
    if (seen.has(current.digest)) {
      return { nodes, missing, complete: false, broken: 'cycle' };
    }
    seen.add(current.digest);
    const body = current.envelope.body;
    nodes.push({
      digest: current.digest,
      role: body.role,
      sequence: body.seq,
      kind: body.kind,
      at: body.at,
      origin: current.origin ?? 'stream'
    });
    if (body.prior === GENESIS) return { nodes, missing, complete: true };
    const parentDigest = body.prior;
    const parent = resolve(parentDigest);
    if (!parent) {
      missing.push({ digest: parentDigest, neededBy: current.digest, expectedSequence: body.seq - 1 });
      return { nodes, missing, complete: false };
    }
    if (frameDigest(parent.envelope) !== parentDigest || parent.digest !== parentDigest) {
      missing.push({ digest: parentDigest, neededBy: current.digest, expectedSequence: body.seq - 1 });
      return { nodes, missing, complete: false, broken: 'digest_mismatch' };
    }
    if (parent.envelope.body.seq !== body.seq - 1 || parent.envelope.body.role !== body.role) {
      return {
        nodes, missing, complete: false,
        broken: 'sequence_link',
        link: { from: current.digest, claimedPrior: parentDigest,
          childSequence: body.seq, parentSequence: parent.envelope.body.seq,
          childRole: body.role, parentRole: parent.envelope.body.role }
      };
    }
    current = parent;
  }
  return { nodes, missing, complete: false, broken: 'too_long' };
}

function forwardDigests(walk) {
  return walk.nodes.map(node => node.digest).reverse();
}

// 计算同一序号各签名字段分支的“双方共有前段”。
// 只承认所有分支按 prior 链逐序号共同持有的同一摘要；
// 材料缺失或链路不一致时 complete=false，绝不猜测哪条分支正确。
export function commonPrefix(dispute, resolve) {
  const walks = dispute.variants.map(variant => ({
    variant,
    walk: walkPrior(resolve, variant)
  }));
  const seqMaps = walks.map(({ walk }) => {
    const map = new Map();
    for (const node of walk.nodes) map.set(node.sequence, node.digest);
    return map;
  });
  const common = [];
  const missing = [];
  let boundarySequence = 0;
  let divergenceSequence = null;
  let complete = true;
  for (const { walk } of walks) missing.push(...walk.missing);
  const maxSequence = dispute.sequence;
  for (let seq = 1; seq <= maxSequence; seq += 1) {
    const digests = seqMaps.map(map => map.get(seq));
    if (digests.some(digest => digest === undefined)) {
      complete = false;
      divergenceSequence = divergenceSequence ?? seq;
      break;
    }
    if (digests.every(digest => digest === digests[0])) {
      common.push({ sequence: seq, digest: digests[0] });
      boundarySequence = seq;
    } else {
      divergenceSequence = seq;
      break;
    }
  }
  if (walks.some(({ walk }) => !walk.complete && walk.broken)) complete = false;
  return {
    key: dispute.key,
    role: dispute.role,
    sequence: dispute.sequence,
    common,
    commonDigests: common.map(item => item.digest),
    complete,
    boundarySequence,
    divergenceSequence,
    missing: missing.filter((item, index, array) =>
      array.findIndex(other => other.digest === item.digest && other.neededBy === item.neededBy) === index)
  };
}

function addNodes(bucket, walk) {
  for (const node of walk.nodes) bucket.set(node.digest, node);
}

// 判定一条学员答复能否在给定收件进度（已知分歧集合）下先行使用。
export function evaluateAnswer({ answerDigest, resolve, disputes = [] }) {
  const blockers = [];
  const answer = resolve(answerDigest);
  if (!answer) {
    return {
      digest: answerDigest, decision: 'undetermined',
      blockers: [blocker('answer_missing', { digest: answerDigest })],
      trace: null, prefixes: {}
    };
  }
  const answerBody = answer.envelope.body;
  const answerWalk = walkPrior(resolve, answer);

  const edges = [];
  const nodeMap = new Map();
  addNodes(nodeMap, answerWalk);

  if (answerBody.role !== 'learner' || answerBody.kind !== 'answer') {
    blockers.push(blocker('wrong_parent_kind', {
      digest: answerDigest, expected: 'learner/answer',
      actual: answerBody.role + '/' + answerBody.kind
    }));
  }

  const displayDigest = answerBody.data?.display;
  if (typeof displayDigest !== 'string') {
    blockers.push(blocker('missing_display', { digest: displayDigest ?? null }));
  }
  const display = typeof displayDigest === 'string' ? resolve(displayDigest) : null;
  edges.push({ from: answerDigest, edge: 'data.display', to: displayDigest ?? null, resolved: Boolean(display) });
  if (typeof displayDigest === 'string' && !display) {
    blockers.push(blocker('missing_display', { digest: displayDigest }));
  }

  let displayWalk = null;
  let notice = null;
  let noticeWalk = null;
  let noticeDigest = null;
  if (display) {
    displayWalk = walkPrior(resolve, display);
    addNodes(nodeMap, displayWalk);
    if (!displayWalk.complete) {
      for (const item of displayWalk.missing) blockers.push(blocker('missing_prior', { chain: 'display', ...item }));
      if (displayWalk.broken === 'sequence_link') {
        blockers.push(blocker('sequence_link', { chain: 'display', ...displayWalk.link }));
      } else if (displayWalk.broken === 'digest_mismatch') {
        blockers.push(blocker('chain_link', { chain: 'display', digest: displayDigest }));
      }
    }
    const displayBody = display.envelope.body;
    if (displayBody.role !== 'display' || displayBody.kind !== 'display') {
      blockers.push(blocker('wrong_parent_kind', {
        digest: display.digest, expected: 'display/display',
        actual: displayBody.role + '/' + displayBody.kind
      }));
    }
    if (displayBody.data?.outcome !== 'shown') {
      blockers.push(blocker('display_unavailable', { digest: display.digest, outcome: displayBody.data?.outcome ?? null }));
    }
    if (answerBody.at < displayBody.at) {
      blockers.push(blocker('causal_time', { child: answerDigest, childAt: answerBody.at, parent: display.digest, parentAt: displayBody.at }));
    }

    noticeDigest = displayBody.data?.notice;
    if (typeof noticeDigest !== 'string') {
      blockers.push(blocker('missing_notice', { digest: noticeDigest ?? null }));
    } else {
      notice = resolve(noticeDigest);
      edges.push({ from: display.digest, edge: 'data.notice', to: noticeDigest, resolved: Boolean(notice) });
      if (!notice) blockers.push(blocker('missing_notice', { digest: noticeDigest }));
    }
  }

  if (notice) {
    noticeWalk = walkPrior(resolve, notice);
    addNodes(nodeMap, noticeWalk);
    if (!noticeWalk.complete) {
      for (const item of noticeWalk.missing) blockers.push(blocker('missing_prior', { chain: 'publisher', ...item }));
      if (noticeWalk.broken === 'sequence_link') {
        blockers.push(blocker('sequence_link', { chain: 'publisher', ...noticeWalk.link }));
      } else if (noticeWalk.broken === 'digest_mismatch') {
        blockers.push(blocker('chain_link', { chain: 'publisher', digest: notice.digest }));
      }
    }
    const noticeBody = notice.envelope.body;
    if (noticeBody.role !== 'publisher' || noticeBody.kind !== 'notice') {
      blockers.push(blocker('wrong_parent_kind', {
        digest: notice.digest, expected: 'publisher/notice',
        actual: noticeBody.role + '/' + noticeBody.kind
      }));
    }
    if (display && display.envelope.body.at < noticeBody.at) {
      blockers.push(blocker('causal_time', {
        child: display.digest, childAt: display.envelope.body.at,
        parent: notice.digest, parentAt: noticeBody.at
      }));
    }
  }

  if (!answerWalk.complete) {
    for (const item of answerWalk.missing) blockers.push(blocker('missing_prior', { chain: 'learner', ...item }));
    if (answerWalk.broken === 'sequence_link') {
      blockers.push(blocker('sequence_link', { chain: 'learner', ...answerWalk.link }));
    } else if (answerWalk.broken === 'digest_mismatch') {
      blockers.push(blocker('chain_link', { chain: 'learner', digest: answerDigest }));
    }
  }

  const trace = {
    answer: { digest: answer.digest, role: answerBody.role, sequence: answerBody.seq, kind: answerBody.kind },
    display: display ? { digest: display.digest, role: display.envelope.body.role, sequence: display.envelope.body.seq, kind: display.envelope.body.kind } : null,
    notice: notice ? { digest: notice.digest, role: notice.envelope.body.role, sequence: notice.envelope.body.seq, kind: notice.envelope.body.kind } : null,
    edges,
    chains: {
      learner: forwardDigests(answerWalk),
      display: displayWalk ? forwardDigests(displayWalk) : [],
      publisher: noticeWalk ? forwardDigests(noticeWalk) : []
    },
    nodes: [...nodeMap.values()]
  };

  const prefixes = {};
  for (const dispute of disputes) {
    const prefix = commonPrefix(dispute, resolve);
    prefixes[dispute.key] = prefix;
    const variantDigests = new Set(dispute.variants.map(variant => variant.digest));
    const roleNodes = trace.nodes.filter(node => node.role === dispute.role);
    const hit = roleNodes.find(node => variantDigests.has(node.digest));
    if (hit) {
      const which = dispute.variants.find(variant => variant.digest === hit.digest);
      blockers.push(blocker('uses_disputed_branch', {
        dispute: dispute.key, digest: hit.digest, sequence: hit.sequence,
        branch: which?.origin === 'alternative' ? 'alternative' : 'original'
      }));
      continue;
    }
    const safe = new Set(prefix.commonDigests);
    for (const node of roleNodes) {
      if (safe.has(node.digest)) continue;
      if (!prefix.complete) {
        blockers.push(blocker('prefix_not_established', {
          dispute: dispute.key, digest: node.digest, sequence: node.sequence,
          boundarySequence: prefix.boundarySequence, missing: prefix.missing
        }));
      } else {
        blockers.push(blocker('outside_common_prefix', {
          dispute: dispute.key, digest: node.digest, sequence: node.sequence,
          boundarySequence: prefix.boundarySequence, divergenceSequence: prefix.divergenceSequence
        }));
      }
    }
  }

  return { digest: answerDigest, decision: classifyDecision(blockers), blockers, trace, prefixes };
}
