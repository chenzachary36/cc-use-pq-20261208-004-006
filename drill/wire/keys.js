import { createPrivateKey,createPublicKey,generateKeyPairSync,sign,verify } from 'node:crypto';
import { canonical,EvidenceError,expect,record } from './data.js';

function serial(key) {
  return key.export({type:'spki',format:'der'}).toString('base64');
}

export function createIdentity() {
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  return {publicKey:serial(publicKey),privateKey:privateKey.export({format:'pem',type:'pkcs8'})};
}

export function parsePublic(value) {
  expect(typeof value==='string' && /^[A-Za-z0-9+/]{59}=$/u.test(value),'invalid_key','需使用规范 Base64 SPKI');
  let key;
  try {
    key=createPublicKey({key:Buffer.from(value,'base64'),format:'der',type:'spki'});
  } catch {
    throw new EvidenceError('invalid_key','公钥无法解析');
  }
  expect(key.asymmetricKeyType==='ed25519' && serial(key)===value,'invalid_key','公钥类型或编码不符');
  return key;
}

function signatureBytes(purpose,body) {
  return Buffer.from('drill-exchange/v1/'+purpose+'\n'+canonical(body),'utf8');
}

export function signEnvelope(purpose,body,pem,expected) {
  let signer;
  try {
    signer=createPrivateKey(pem);
  } catch {
    throw new EvidenceError('invalid_key','私钥读取失败');
  }
  expect(signer.asymmetricKeyType==='ed25519'&&serial(createPublicKey(signer))===expected,
    'invalid_key','私钥与登记身份不符');
  return {body,signature:sign(null,signatureBytes(purpose,body),signer).toString('base64')};
}

export function verifyEnvelope(purpose,value,publicKey,parse) {
  record(value,['body','signature'],'签名凭证');
  parse(value.body);
  expect(typeof value.signature==='string'&&/^[A-Za-z0-9+/]{85}[AQgw]==$/u.test(value.signature),
    'invalid_signature','签名编码不规范');
  expect(verify(null,signatureBytes(purpose,value.body),parsePublic(publicKey),Buffer.from(value.signature,'base64')),
    'invalid_signature','签名不属于登记身份或用途');
  return value.body;
}
