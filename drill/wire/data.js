import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';

export class EvidenceError extends Error {
  constructor(code,message) {
    super(message);
    this.code=code;
  }
}

export function expect(condition,code,message) {
  if (!condition) throw new EvidenceError(code,message);
}

export function record(value, required, label) {
  expect(value && typeof value==='object' && Object.getPrototypeOf(value)===Object.prototype,
    'invalid_input', `${label} 必须是 JSON 对象`);
  expect(Object.keys(value).length===required.length && required.every(key=>Object.hasOwn(value,key)),
    'invalid_input', `${label} 字段与协议不符`);
  return value;
}

export function integer(value,min,max,label) {
  expect(Number.isSafeInteger(value)&&value>=min&&value<=max,'invalid_input',`${label} 超出整数范围`);
  return value;
}

export function word(value,label) {
  expect(typeof value==='string'&&/^[a-z][a-z0-9-]{0,47}$/u.test(value),
   'invalid_input',`${label} 需要小写标识`);
  return value;
}

export function oneOf(value,variants,label) {
  expect(variants.includes(value),'invalid_input',`${label} 超出许可取值`);
  return value;
}

export function hashString(value,label) {
  expect(typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value),'invalid_input',`${label} 需要 SHA-256 小写十六进制`);
  return value;
}

export function time(value,label='时刻') {
  return integer(value,1577836800000,4102444799999,label);
}

export function canonical(value) {
  if (value===null || typeof value==='boolean' || typeof value==='string' || Number.isSafeInteger(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '['+value.map(canonical).join(',')+']';
  }
  expect(value && Object.getPrototypeOf(value)===Object.prototype,'invalid_input','不支持的规范编码类型');
  return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
}

export function hash(value) {
  return createHash('sha256').update(canonical(value),'utf8').digest('hex');
}

function checkSyntax(source) {
  const stack=[];
  for (const match of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/gsu)) {
    const [token]=match;
    if (token==='[' || token==='{') {
      stack.push(token==='{'?new Set():null);
      expect(stack.length<=32,'invalid_json','输入嵌套超限');
      continue;
    }
    if (token===']' || token==='}') {
      stack.pop();
      continue;
    }
    const keys=stack.at(-1);
    if (keys) {
      let end=match.index+token.length;
      while (/\s/u.test(source[end]??'')) end++;
      if (source[end]===':') {
        const key=JSON.parse(token);
        expect(!keys.has(key),'invalid_json','输入含重复 JSON 字段');
        keys.add(key);
      }
    }
  }
}

export function readDocument(filename,limit=4*1024*1024) {
  const fd=openSync(filename,constants.O_RDONLY|constants.O_NONBLOCK);
  try {
    const stat=fstatSync(fd);
    expect(stat.isFile() && stat.size<=limit,'invalid_file','必须为未超限的常规文件');
    const buffer=Buffer.allocUnsafe(stat.size+1);
    let offset=0;
    while (offset<buffer.length) {
      const n=readSync(fd,buffer,offset,buffer.length-offset,null);
      if (!n) break;
      offset+=n;
    }
    expect(offset<=stat.size,'invalid_file','读取时内容超过文件记录大小');
    let source, parsed;
    try {
      source=new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,offset));
      parsed=JSON.parse(source);
    } catch {
      throw new EvidenceError('invalid_json','仅接收 UTF-8 JSON');
    }
    checkSyntax(source);
    return parsed;
  } finally {
    closeSync(fd);
  }
}
