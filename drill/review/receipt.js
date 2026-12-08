import { expect, hash, hashString, record } from '../wire/data.js';
import { exportFinal, verifyFinal } from './archive.js';

export function archiveReceipt(db, id) {
  const doc = exportFinal(db, id);
  const digest = hash(doc);
  return {
    id: doc.registration.id,
    trustHash: doc.closure.manifest.trustHash,
    root: doc.closure.root,
    archiveHash: digest
  };
}

export function verifyReceipt(doc, expectedTrust, receipt) {
  record(receipt, ['id', 'trustHash', 'root', 'archiveHash'], '外存归档回执');
  hashString(receipt.root, '外存链摘要');
  hashString(receipt.archiveHash, '外存档案摘要');
  expect(receipt.trustHash === expectedTrust, 'trust_mismatch', '归档回执属于其他登记');
  const verified = verifyFinal(doc, expectedTrust);
  expect(receipt.id === verified.id && receipt.root === verified.root,
    'closure_mismatch', '封存内容与外存回执不符');
  expect(receipt.archiveHash === hash(doc), 'archive_mismatch', '来件顺序或取证记录与外存回执不符');
  return { ...verified, archiveHash: receipt.archiveHash };
}
