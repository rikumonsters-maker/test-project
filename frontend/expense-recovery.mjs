import { expenseValue, MAX_CLOUD_AMOUNT, readFinanceBackup } from './finance-backup.mjs';
import { idPattern, validateExpenseRecord } from './expense-sync.mjs';

export const MAX_RECOVERY_BYTES = 32 * 1024 * 1024;
const format = 'daysync-finance-recovery';
const id = value => typeof value === 'string' && idPattern.test(value);
const counter = value => Number.isSafeInteger(value) && value >= 0;
const fail = () => { throw new Error('復旧用ファイルの形式・所有者・同期履歴を確認してください。'); };
const array = value => Array.isArray(value) && value.length <= 200000 ? value : fail();

function unique(rows, key) {
  if (rows.length !== new Set(rows.map(row=>row[key])).size) fail();
  return rows;
}

function operation(op) {
  if (!id(op?.id) || !id(op.operationId) || !counter(op.version) ||
      !['create','import','update','delete'].includes(op.action) ||
      (['create','import'].includes(op.action) !== (op.version===0)) ||
      (op.sourceOperationId!==undefined && !id(op.sourceOperationId)) ||
      (op.minimumCursor!==undefined && !counter(op.minimumCursor)) ||
      (op.action==='delete' && op.value!==null)) fail();
  let resolution;
  if (op.resolution!==undefined) {
    if (!['cloud','local','copy'].includes(op.resolution?.choice) || typeof op.resolution.at!=='string' ||
        !Number.isFinite(Date.parse(op.resolution.at))) fail();
    const cloud = op.resolution.cloud===null ? null : validateExpenseRecord(op.resolution.cloud);
    if (cloud && cloud.id!==op.id) fail();
    resolution = {choice:op.resolution.choice,cloud,at:op.resolution.at};
  }
  return {id:op.id,operationId:op.operationId,action:op.action,version:op.version,
    value:op.action==='delete' ? null : expenseValue(op.value,MAX_CLOUD_AMOUNT),
    ...(op.conflict===true ? {conflict:true} : {}),...(op.blocked===true ? {blocked:true} : {}),
    ...(op.minimumCursor!==undefined ? {minimumCursor:op.minimumCursor} : {}),
    ...(op.sourceOperationId ? {sourceOperationId:op.sourceOperationId} : {}),
    ...(resolution ? {resolution} : {})};
}

function regular(file, ownerId) {
  const data = readFinanceBackup(JSON.stringify(file),ownerId);
  return {format:'daysync-finances',version:1,createdAt:file.createdAt,ownerId,data};
}

function summary(value) {
  if (!counter(value?.count)) fail();
  const months = array(value.months).map(row=>{
    if (typeof row?.month!=='string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(row.month) ||
        typeof row.total!=='string' || !/^\d{1,24}$/.test(row.total)) fail();
    return {month:row.month,total:row.total};
  });
  return {count:value.count,months:unique(months,'month')};
}

function migration(job) {
  if (job === null) return null;
  if (!id(job?.id) || !counter(job.next)) fail();
  const operations = unique(unique(array(job.operations).map(operation),'operationId'),'id');
  if (job.next > operations.length || operations.some(op=>op.action!=='import')) fail();
  const outcomes = array(job.outcomes);
  if (outcomes.length !== job.next ||
      outcomes.some(value=>!['applied','duplicate','conflict','operation-id-conflict'].includes(value))) fail();
  let report = null;
  if (job.report !== null) {
    if (job.next !== operations.length || !counter(job.report?.added) || !counter(job.report.duplicates)) fail();
    const byId = new Map(operations.map(op=>[op.id,op]));
    const held = unique(array(job.report.held).map(entry=>{
      const op = byId.get(entry?.id);
      if (!op) fail();
      const remote = entry.remote===null ? null : validateExpenseRecord(entry.remote);
      if (remote && remote.id!==op.id) fail();
      return {id:op.id,source:op.value,remote};
    }),'id');
    report = {source:summary(job.report.source),verified:summary(job.report.verified),added:job.report.added,
      duplicates:job.report.duplicates,held};
  }
  return {id:job.id,next:job.next,operations,outcomes,report};
}

function snapshot(file, ownerId) {
  if (file?.format!==format || file.version!==1 || !id(file.backupId) || file.ownerId!==ownerId ||
      typeof file.createdAt!=='string' || !Number.isFinite(Date.parse(file.createdAt)) ||
      !counter(file.cursor) || typeof file.complete!=='boolean') fail();
  return {format,version:1,backupId:file.backupId,createdAt:file.createdAt,ownerId,cursor:file.cursor,complete:file.complete,
    original:regular(file.original,ownerId),records:unique(array(file.records).map(validateExpenseRecord),'id'),
    pending:unique(array(file.pending).map(operation),'operationId'),
    resolved:array(file.resolved).map(operation),recovery:unique(array(file.recovery).map(operation),'operationId'),
    migration:migration(file.migration),reviewed:array(file.reviewed).map(value=>id(value) ? value : fail())};
}

function validate(file, ownerId) {
  const result = snapshot(file,ownerId);
  const archives = unique(array(file.archives).map(entry=>{
    if (!id(entry?.id) || entry.id===result.backupId) fail();
    const value = entry.value?.format===format ? snapshot(entry.value,ownerId) : regular(entry.value,ownerId);
    if (value.format===format && value.backupId!==entry.id) fail();
    return {id:entry.id,value};
  }),'id');
  return {...result,archives};
}

export function makeExpenseRecovery(ownerId, backupId, original, {account,archives}) {
  return validate({format,version:1,backupId,createdAt:new Date().toISOString(),ownerId,original,archives,
    cursor:account?.cursor ?? 0,complete:Boolean(account?.complete && !account.partial && !account.historyBlocked),
    records:Object.values(account?.records || {}),pending:account?.pending || [],resolved:account?.reviewedConflicts || [],
    recovery:account?.recovery || [],migration:account?.migration ?? null,
    reviewed:original.data.expenses.filter(row=>Object.hasOwn(account?.reviewed || {},row.id) &&
      account.reviewed[row.id]===JSON.stringify(expenseValue(row))).map(row=>row.id)},ownerId);
}

export function readExpenseRecovery(text, ownerId) {
  if (!ownerId || typeof text!=='string' || new TextEncoder().encode(text).byteLength>MAX_RECOVERY_BYTES) fail();
  let file;
  try { file = JSON.parse(text); } catch { fail(); }
  return validate(file,ownerId);
}

async function recoveryOperationId(kind, row) {
  const key = new TextEncoder().encode(JSON.stringify(row));
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',key)),
    byte=>byte.toString(16).padStart(2,'0')).join('');
  return kind+'-'+hash;
}

export async function recoveryCandidates(backup, current) {
  const known = new Set(backup.reviewed);
  const tombstones = new Set(backup.records.filter(row=>row.deleted).map(row=>row.id));
  const recorded = new Set(backup.records.map(row=>row.id));
  const resolved = new Set(backup.resolved.map(op=>op.operationId));
  const operations = new Map();
  const cloud = new Map((current?.records || []).map(row=>[row.id,row]));
  if (current) {
    for (const row of backup.records) {
      if (row.deleted || cloud.has(row.id)) continue;
      const value = expenseValue(row,MAX_CLOUD_AMOUNT);
      const operationId = await recoveryOperationId('cache',[row.id,row.version,value]);
      operations.set(row.id,{id:row.id,operationId,action:'update',version:row.version,value,blocked:true});
    }
  }
  for (const row of backup.original.data.expenses) {
    if (known.has(row.id) || recorded.has(row.id) || row.amount>MAX_CLOUD_AMOUNT) continue;
    const value = expenseValue(row,MAX_CLOUD_AMOUNT);
    const operationId = await recoveryOperationId('device',[row.id,value]);
    const op = {id:row.id,operationId,action:'import',version:0,value};
    if (!resolved.has(op.operationId)) operations.set(op.id,op);
  }
  const job = backup.migration;
  const held = new Set(job?.report?.held.map(entry=>entry.id));
  const imports = (job?.operations || []).filter((op,index)=>held.has(op.id) || index>=job.next ||
    (!job.report && !['applied','duplicate'].includes(job.outcomes[index])));
  for (const op of [...imports,...backup.recovery,...backup.pending]) operations.set(op.id,op);
  return [...operations.values()].filter(op=>!resolved.has(op.operationId)).map(op=>({
    ...op,minimumCursor:Math.max(backup.cursor,op.minimumCursor ?? 0),...(tombstones.has(op.id) ? {blocked:true} : {}),
  }));
}
