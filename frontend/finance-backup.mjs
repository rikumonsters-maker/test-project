import { EXPENSE_CATEGORIES } from './budget-charts.mjs';

export const MAX_CLOUD_AMOUNT = 1_000_000_000;
export const MAX_BACKUP_BYTES = 5 * 1024 * 1024;
const MAX_ROWS = 20_000;
const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(id);
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function validDate(date) {
  if (typeof date !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date)) return false;
  const value = new Date(date + 'T00:00:00Z');
  return Number.isFinite(+value) && value.toISOString().slice(0,10) === date;
}

export function expenseValue(input, limit = Number.MAX_SAFE_INTEGER) {
  if (!object(input) || !validDate(input.date) ||
      !Number.isSafeInteger(input.amount) || input.amount < 1 || input.amount > limit ||
      !EXPENSE_CATEGORIES.includes(input.category) || typeof input.note !== 'string' || input.note.length > 80) {
    throw new Error('支出の日付・金額・分類・メモを確認してください。元データは保持されています。');
  }
  return {date:input.date, amount:input.amount, category:input.category, note:input.note};
}

export function sameExpense(a, b) {
  return a?.date === b?.date && a?.amount === b?.amount && a?.category === b?.category && a?.note === b?.note;
}

function expenseRow(input) {
  if (!validId(input?.id)) throw new Error('支出IDを確認できません。元データは保持されています。');
  return {id:input.id,...expenseValue(input)};
}

export function expenseRows(map) {
  if (!object(map)) throw new Error('支出データ形式を確認できません。');
  const rows = Object.entries(map).flatMap(([date, entries]) => {
    if (!Array.isArray(entries)) throw new Error('支出データ形式を確認できません。');
    return entries.map(row => expenseRow({...row,date,note:row?.note ?? ''}));
  });
  checkExpenseIds(rows);
  return rows;
}

function checkExpenseIds(rows) {
  if (rows.length > MAX_ROWS || new Set(rows.map(row => row.id)).size !== rows.length) {
    throw new Error('支出件数または重複IDを確認してください。元データは保持されています。');
  }
}

function shiftRows(map) {
  if (!object(map) || Object.keys(map).length > MAX_ROWS) throw new Error('シフトの形式を確認してください。');
  return Object.fromEntries(Object.entries(map).map(([date,row]) => {
    if (!validDate(date) || !object(row) || !time.test(row.start) || !time.test(row.end)) {
      throw new Error('シフトの日付または時刻を確認してください。');
    }
    const breakMinutes = row.breakMinutes ?? 0;
    if (!Number.isSafeInteger(breakMinutes) || breakMinutes < 0 || breakMinutes >= 1440) {
      throw new Error('シフトの休憩時間を確認してください。');
    }
    return [date,{start:row.start,end:row.end,breakMinutes}];
  }));
}

function settings(input) {
  if (!object(input) || !['manual','auto'].includes(input.incomeMode)) throw new Error('予算設定の形式を確認してください。');
  const output = {incomeMode:input.incomeMode};
  for (const key of ['fixed','saving','manualIncome','hourly']) {
    const value = input[key];
    if (value !== '' && ((typeof value !== 'number' && typeof value !== 'string') ||
        !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > Number.MAX_SAFE_INTEGER ||
        (typeof value === 'string' && (value.trim() === '' || value.length > 32)))) {
      throw new Error('予算または時給の設定値を確認してください。');
    }
    output[key] = String(value);
  }
  return output;
}

function stateSettings(state) {
  return settings({
    fixed:state.budget.fixed, saving:state.budget.saving, incomeMode:state.incomeMode,
    manualIncome:state.manualIncome, hourly:state.hourly,
  });
}

export function makeFinanceBackup(ownerId, state, expenses = state.expenses) {
  if (!ownerId) throw new Error('ログイン中のアカウントを確認してください。');
  return {format:'daysync-finances',version:1,createdAt:new Date().toISOString(),ownerId,data:{
    expenses:expenseRows(expenses),shifts:shiftRows(state.shifts),settings:stateSettings(state),
  }};
}

export function readFinanceBackup(text, ownerId) {
  if (typeof text !== 'string' || new TextEncoder().encode(text).byteLength > MAX_BACKUP_BYTES) {
    throw new Error('バックアップは5MB以下にしてください。');
  }
  let file;
  try { file = JSON.parse(text); } catch { throw new Error('JSONファイルを読み取れません。'); }
  if (!object(file) || file.format !== 'daysync-finances' || file.version !== 1 ||
      typeof file.createdAt !== 'string' || !Number.isFinite(Date.parse(file.createdAt)) ||
      !object(file.data) || !Array.isArray(file.data.expenses) || file.data.expenses.length > MAX_ROWS) {
    throw new Error('DaySyncの家計簿バックアップ形式を確認してください。');
  }
  if (!ownerId || file.ownerId !== ownerId) throw new Error('別のアカウントのバックアップは復元できません。');
  const expenses = file.data.expenses.map(expenseRow);
  checkExpenseIds(expenses);
  return {expenses,shifts:shiftRows(file.data.shifts),settings:settings(file.data.settings)};
}

export function expenseSummary(rows) {
  const months = new Map();
  for (const row of rows) {
    const month = row.date.slice(0,7);
    // Preserve exact totals even for very large legacy values.
    months.set(month,(months.get(month) ?? 0n) + BigInt(row.amount));
  }
  return {count:rows.length, months:[...months.entries()].sort().map(([month,total])=>({month,total:total.toString()}))};
}

export function restorePlan(state, inputs, knownExpenses = []) {
  const current = new Map(expenseRows(state.expenses).map(row => [row.id,row]));
  for (const row of knownExpenses) current.set(row.id,row);
  const expenses = {...state.expenses};
  const shifts = {...state.shifts};
  const budget = {...state.budget};
  const values = stateSettings(state);
  const defaultIncomeMode = values.incomeMode === 'auto' && values.manualIncome === '' &&
    values.fixed === '' && values.saving === '';
  let addedExpenses = 0, addedShifts = 0, duplicate = 0, conflicts = 0, filledSettings = 0;
  for (const row of inputs.expenses) {
    const prior = current.get(row.id);
    if (prior) {
      if (!prior.deleted && sameExpense(prior,row)) duplicate++;
      else conflicts++;
      continue;
    }
    const {date,...entry} = row;
    expenses[date] = [...(expenses[date] || []),entry];
    addedExpenses++;
  }
  for (const [date,row] of Object.entries(inputs.shifts)) {
    const prior = shifts[date];
    if (!prior) { shifts[date] = row; addedShifts++; }
    else if (row.start !== prior.start || row.end !== prior.end || row.breakMinutes !== (prior.breakMinutes ?? 0)) conflicts++;
    else duplicate++;
  }
  for (const [key,value] of Object.entries(inputs.settings)) {
    if (values[key] === value || value === '') continue;
    if (values[key] === '' || (key === 'incomeMode' && defaultIncomeMode)) { values[key] = value; filledSettings++; }
    else conflicts++;
  }
  budget.fixed = values.fixed;
  budget.saving = values.saving;
  return {patch:{expenses,shifts,budget,hourly:values.hourly,manualIncome:values.manualIncome,incomeMode:values.incomeMode},
    addedExpenses,addedShifts,duplicate,conflicts,filledSettings};
}
