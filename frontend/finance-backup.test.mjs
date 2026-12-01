import assert from 'node:assert/strict';
import test from 'node:test';
import {expenseSummary,makeFinanceBackup,readFinanceBackup,restorePlan} from './finance-backup.mjs';

const owner = '00000000-0000-4000-8000-000000000001';
const date = '2026-12-01';
const entry = {id:'legacy-id',amount:4930,category:'食費',note:'確認'};
const backupState = () => ({expenses:{[date]:[entry]},shifts:{[date]:{start:'22:00',end:'06:00',breakMinutes:60}},
  hourly:'1500',manualIncome:'100000',incomeMode:'manual',budget:{fixed:'0',saving:'5000'},session:'DO_NOT_EXPORT'});
const blank = () => ({expenses:{},shifts:{},hourly:'',manualIncome:'',incomeMode:'auto',budget:{fixed:'',saving:''}});

test('finance backup exports only allowed fields with an owner, a version, and exact monthly totals',()=>{
  const state = backupState();
  const before = structuredClone(state);
  const text = JSON.stringify(makeFinanceBackup(owner,state));
  assert.doesNotMatch(text,/DO_NOT_EXPORT|session|password|cookie/i);
  assert.deepEqual(state,before);
  const backup = readFinanceBackup(text,owner);
  assert.deepEqual(expenseSummary(backup.expenses),{count:1,months:[{month:'2026-12',total:'4930'}]});
  assert.equal(backup.shifts[date].breakMinutes,60);
  assert.throws(()=>readFinanceBackup(text,'different-account'),/別のアカウント/);
  assert.throws(()=>readFinanceBackup('{"version":2}',owner),/形式/);
});

test('preview adds missing values, never overwrites conflicting rows, and treats 0 as a value',()=>{
  const input = readFinanceBackup(JSON.stringify(makeFinanceBackup(owner,backupState())),owner);
  const result = restorePlan(blank(),input);
  assert.equal(result.addedExpenses,1);
  assert.equal(result.addedShifts,1);
  assert.equal(result.patch.budget.fixed,'0');
  assert.equal(result.patch.incomeMode,'manual');
  const current = {...blank(),expenses:{[date]:[{...entry,amount:2000}]},hourly:'0'};
  const preserved = restorePlan(current,input);
  assert.equal(preserved.addedExpenses,0);
  assert.equal(preserved.patch.expenses[date][0].amount,2000);
  assert.equal(preserved.patch.hourly,'0');
  assert.ok(preserved.conflicts>=2);
  assert.equal(restorePlan(blank(),input,[{...input.expenses[0],deleted:true}]).addedExpenses,0);
});

test('distinct IDs with the same date and amount survive local restore',()=>{
  const input = readFinanceBackup(JSON.stringify(makeFinanceBackup(owner,backupState())),owner);
  const state = {...blank(),expenses:{[date]:[{...entry,id:'distinct'}]}};
  const first = restorePlan(state,input);
  assert.equal(first.patch.expenses[date].length,2);
  assert.equal(restorePlan({...state,...first.patch},input).addedExpenses,0);
});
