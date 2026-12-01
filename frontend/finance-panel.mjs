import { createExpenseStore } from './expense-store.mjs';
import { createExpenseSync } from './expense-sync.mjs';
import { expenseSummary, makeFinanceBackup, MAX_BACKUP_BYTES, readFinanceBackup, restorePlan } from './finance-backup.mjs';
import { userStorageKey } from './storage.mjs';

const yen = new Intl.NumberFormat('ja-JP',{style:'currency',currency:'JPY'});
const summaryText = summary => [
  `支出 ${summary.count}件`,
  ...summary.months.map(({month,total})=>`${month} ${yen.format(BigInt(total))}`),
].join(' ／ ');

function download(backup, name) {
  const file = new Blob([JSON.stringify(backup,null,2)],{type:'application/json'});
  if (file.size > MAX_BACKUP_BYTES) throw new Error('5MBを超えるため書き出せません。端末のデータは保持されています。');
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

export function initFinancePanel(app, ownerId, {onChange,onRestore,onOwnerChanged}) {
  const { $,state,requestJson,makeId } = app;
  const store = createExpenseStore(ownerId);
  const storageKey = userStorageKey(ownerId);
  const sync = createExpenseSync({ownerId,store,requestJson,makeId,onOwnerChanged,
    getLegacy:()=>state.expenses,onChange:refreshExpenses=>{ render(); if (refreshExpenses) onChange(); }});
  let restoreInput = null;
  let restoreOwnerId = null;
  let busy = false;
  let closed = false;
  const guard = ()=> {
    if (closed || app.getCurrentUserId() !== ownerId) throw new Error('ログイン中のアカウントを確認してください。');
  };
  const note = text => { if (!closed) $('finance-backup-status').textContent = text; };
  const syncNote = text => { if (!closed) $('expense-sync-message').textContent = text; };
  const visible = () => !document.hidden && !$('app-root').hidden && !$('page-money').hidden && !$('page-budget').hidden;
  const react = ()=> { if (visible()) void sync.sync(); };
  const reconnect = ()=> { if (visible()) void sync.sync({force:true}); };
  const offline = ()=> { if (visible()) void sync.sync({force:true}); };
  const listeners = [];
  function listen(target,event,handler) {
    target.addEventListener(event,handler);
    listeners.push(()=>target.removeEventListener(event,handler));
  }

  function render() {
    if (closed) return;
    const current = sync.status();
    $('expense-sync-state').textContent = current.status;
    $('expense-sync-help').textContent = current.failure ||
      (current.waitingMigration ? `取り込みの送信 ${current.migrationProgress.sent}/${current.migrationProgress.total}件。続きは「取り込みを再開」から送信できます。` :
        current.active ? '支出明細をこのアカウントの端末間で同期します。' : '現在は端末に保存しています。');
    $('expense-sync-start').hidden = current.waitingMigration || current.unavailable;
    $('expense-sync-start').textContent = current.active ? 'この端末の明細を取り込む' : 'クラウド同期を開始';
    $('expense-sync-retry').textContent = current.waitingMigration ? '取り込みを再開' : '今すぐ同期';
    const report = current.report;
    const resultText = report
      ? `確認済み ${report.verified.count}/${report.source.count}件（追加 ${report.added}、重複 ${report.duplicates}、保留 ${report.held.length}）。元データ ${summaryText(report.source)}。再取得 ${summaryText(report.verified)}。`
      : '';
    $('expense-import-result').textContent = resultText;
    $('expense-import-result').hidden = !report;
    const list = $('expense-conflicts');
    list.replaceChildren();
    const conflictIds = new Set();
    for (const op of [...current.conflicts].reverse()) {
      if (conflictIds.has(op.id)) continue;
      conflictIds.add(op.id);
      const item = document.createElement('li');
      item.textContent = op.value ? `${op.value.date}・${yen.format(op.value.amount)}の変更を保留しました。` : '削除操作を保留しました。';
      const keep = document.createElement('button');
      keep.type = 'button';
      keep.className = 'action-button';
      keep.textContent = 'クラウドの内容を使う';
      keep.addEventListener('click',()=>{
        if (window.confirm('保留中の変更を送信せず、クラウドの内容を表示しますか？')) {
          void sync.keepCloud(op.id).catch(error=>syncNote(error.message));
        }
      });
      item.append(' ',keep);
      list.append(item);
    }
    for (const entry of report?.held || []) {
      const item = document.createElement('li');
      item.textContent = `${entry.source.date}・${yen.format(entry.source.amount)}の取り込みを保留しました。端末の原本は保持されています。`;
      list.append(item);
    }
    list.hidden = !list.childElementCount;
  }

  listen($('expense-sync-retry'),'click',()=>void sync.sync({force:true}));
  listen($('expense-sync-start'),'click',async ()=>{
    if (busy) return;
    busy = true;
    syncNote('');
    try {
      guard();
      await sync.load();
      guard();
      const rows = sync.legacyCandidates();
      const summary = expenseSummary(rows);
      const backup = makeFinanceBackup(ownerId,state);
      const text = [
        '支出明細をログイン中のアカウントのクラウドに保存し、同じアカウントの端末で使えるようにします。',
        summaryText(summary),
        '元データと予算・時給・シフトはこの端末に残ります。同じIDの相違や削除済みの明細は保留します。続けますか？',
      ].join('\n');
      if (window.confirm(text)) {
        await sync.beginMigration(rows,backup);
        syncNote('取り込み内容と原本を端末に保存しました。');
      }
    } catch (error) { syncNote(error.message); }
    finally { busy = false; }
  });
  listen($('finance-backup-original'),'click',()=>{
    try {
      guard();
      const backup = makeFinanceBackup(ownerId,state);
      download(backup,'daysync-finances-device.json');
      note(`端末の原本を書き出しました。 ${summaryText(expenseSummary(backup.data.expenses))} ／ シフト ${Object.keys(backup.data.shifts).length}件。`);
    } catch (error) { note(error.message); }
  });
  listen($('finance-backup-export'),'click',async ()=>{
    try {
      guard();
      await sync.load();
      guard();
      const backup = makeFinanceBackup(ownerId,state,sync.visibleExpenses());
      download(backup,'daysync-finances.json');
      note(`家計簿・シフト・設定を書き出しました。 ${summaryText(expenseSummary(backup.data.expenses))} ／ シフト ${Object.keys(backup.data.shifts).length}件。`);
    } catch (error) { note(error.message); }
  });
  listen($('finance-backup-import'),'click',()=>$('finance-backup-file').click());
  listen($('finance-backup-file'),'change',async event=>{
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || busy) return;
    busy = true;
    restoreInput = null;
    $('finance-backup-confirm').hidden = true;
    try {
      guard();
      if (file.size > MAX_BACKUP_BYTES) throw new Error('バックアップは5MB以下にしてください。');
      const text = await file.text();
      guard();
      const input = readFinanceBackup(text,ownerId);
      await sync.load();
      guard();
      const impact = restorePlan(state,input,sync.knownRecords());
      restoreInput = input;
      restoreOwnerId = ownerId;
      note(`${summaryText(expenseSummary(input.expenses))} ／ シフト ${Object.keys(input.shifts).length}件。追加予定は支出 ${impact.addedExpenses}件、シフト ${impact.addedShifts}件、設定 ${impact.filledSettings}項目。重複 ${impact.duplicate}件、相違 ${impact.conflicts}件は保持します。`);
      $('finance-backup-confirm').hidden = false;
    } catch (error) { note(error.message); }
    finally { busy = false; }
  });
  listen($('finance-backup-confirm'),'click',async ()=>{
    if (busy || !restoreInput || restoreOwnerId !== ownerId) return;
    busy = true;
    try {
      guard();
      const stored = localStorage.getItem(storageKey);
      const original = makeFinanceBackup(ownerId,state);
      if (stored !== null) {
        const raw = JSON.parse(stored);
        const current = makeFinanceBackup(ownerId,{
          ...state, ...raw, budget:{...state.budget,...raw.budget},
        });
        if (JSON.stringify(current.data) !== JSON.stringify(original.data)) {
          throw new Error('別のタブで端末データが変わりました。再読み込みしてから復元してください。');
        }
      }
      const impact = restorePlan(state,restoreInput,sync.knownRecords());
      if (!window.confirm(`端末へ支出${impact.addedExpenses}件、シフト${impact.addedShifts}件、未設定の設定${impact.filledSettings}項目を追加します。既存の記録は上書きしません。よろしいですか？`)) return;
      await store.change(saved=>saved || {cursor:0,complete:false,active:false,records:{},pending:[],reviewed:{},migration:null},
        {id:makeId(),value:original});
      guard();
      if (localStorage.getItem(storageKey) !== stored ||
          JSON.stringify(makeFinanceBackup(ownerId,state).data) !== JSON.stringify(original.data)) {
        throw new Error('端末のデータが変更されました。ファイルを選び直してください。');
      }
      const latest = restorePlan(state,restoreInput,sync.knownRecords());
      if (JSON.stringify(latest) !== JSON.stringify(impact)) throw new Error('同期結果が変わりました。ファイルを選び直してください。');
      const previous = {...state};
      Object.assign(state,latest.patch);
      try { app.saveState(); } catch (error) { Object.assign(state,previous); throw error; }
      restoreInput = null;
      $('finance-backup-confirm').hidden = true;
      onRestore();
      note('端末に追加しました。支出をクラウドに追加する場合は、家計簿から取り込みを確認してください。');
    } catch (error) { note(error.message); }
    finally { busy = false; }
  });
  listen(window,'online',reconnect);
  listen(window,'offline',offline);
  listen(window,'focus',react);
  listen(document,'visibilitychange',react);

  render();
  return {
    sync,
    open:()=>void sync.sync(),
    close:()=>{
      closed = true;
      restoreInput = null;
      sync.close();
      for (const remove of listeners) remove();
      $('finance-backup-confirm').hidden = true;
      $('finance-backup-status').textContent = '';
      $('expense-import-result').textContent = '';
      $('expense-conflicts').replaceChildren();
      $('expense-sync-message').textContent = '';
    },
  };
}
