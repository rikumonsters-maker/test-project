import { createExpenseStore } from './expense-store.mjs';
import { createExpenseSync } from './expense-sync.mjs';
import { expenseSummary, makeFinanceBackup, MAX_BACKUP_BYTES, readFinanceBackup, restorePlan, sameExpense } from './finance-backup.mjs';
import { userStorageKey } from './storage.mjs';
import { makeExpenseRecovery, readExpenseRecovery, recoveryCandidates, MAX_RECOVERY_BYTES } from './expense-recovery.mjs';

const yen = new Intl.NumberFormat('ja-JP',{style:'currency',currency:'JPY'});
const summaryText = summary => [
  `支出 ${summary.count}件`,
  ...summary.months.map(({month,total})=>`${month} ${yen.format(BigInt(total))}`),
].join(' ／ ');

function download(backup, name, limit = MAX_BACKUP_BYTES) {
  const file = new Blob([JSON.stringify(backup,null,2)],{type:'application/json'});
  if (file.size > limit) throw new Error('書き出し上限を超えています。端末のデータは保持されています。');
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
  let restorePreview = null;
  let recoveryInput = null;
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

  function describe(row) {
    return row ? `${row.date}、${yen.format(row.amount)}、${row.category}${row.note ? '、'+row.note : ''}` : '明細なし';
  }

  function compare(item) {
    const local = item.local.value ? describe(item.local.value) : '削除する操作';
    const cloud = item.cloud?.deleted ? `削除済み（版 ${item.cloud.version}）`
      : item.cloud ? `${describe(item.cloud)}（版 ${item.cloud.version}）` : '明細なし';
    return [`クラウド　${cloud}`,`端末　${local}`];
  }

  async function decide(key, choice, label) {
    if (busy) return;
    busy = true;
    try {
      guard();
      const latest = await sync.inspectConflict(key);
      guard();
      const [cloud,local] = compare(latest);
      if (!window.confirm([`「${label}」を実行しますか？`,cloud,local,
        '確認後にクラウドの内容が変わった場合、上書きせず保留します。'].join('\n'))) return;
      await sync.resolveConflict(latest,choice);
      syncNote('選択した対応を端末に保存しました。');
    } catch (error) { syncNote(error.message); }
    finally { busy = false; }
  }

  function render() {
    if (closed) return;
    const current = sync.status();
    $('expense-sync-state').textContent = current.status;
    $('expense-sync-help').textContent = current.failure ||
      (current.waitingMigration ? `取り込みの送信 ${current.migrationProgress.sent}/${current.migrationProgress.total}件。続きは「取り込みを再開」から送信できます。` :
        current.active ? '同期状態はこの端末のものです。別端末の未移行データは、その端末から取り込んでください。' : '現在は端末に保存しています。');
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
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.decision : null;
    list.replaceChildren();
    for (const entry of current.conflicts) {
      const item = document.createElement('li');
      const title = document.createElement('strong');
      title.textContent = entry.source==='edit' ? '編集・削除の競合'
        : entry.source==='import' ? '取り込みの保留' : '復旧・保留中の明細';
      item.append(title);
      for (const value of compare(entry)) {
        const line = document.createElement('p');
        line.textContent = value;
        item.append(line);
      }
      const actions = document.createElement('div');
      actions.className = 'actions';
      const choices = [['cloud','クラウドの内容を使う']];
      if (entry.canApply) {
        choices.push(['local','最新を確認して端末の内容を反映']);
      }
      if (entry.local.value && (!entry.cloud || entry.cloud.deleted || !sameExpense(entry.cloud,entry.local.value))) {
        choices.push(['copy','別明細として保存']);
      }
      choices.push(['later','判断を保留']);
      for (const [key,label] of choices) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'action-button';
        button.textContent = label;
        button.dataset.decision = entry.key+':'+key;
        button.addEventListener('click',()=>key==='later' ? syncNote('判断を保留しました。元の内容は保持しています。')
          : void decide(entry.key,key,label));
        actions.append(button);
      }
      item.append(actions);
      list.append(item);
    }
    list.hidden = !list.childElementCount;
    if (focused) {
      const target = [...list.querySelectorAll('button')].find(button=>button.dataset.decision===focused);
      (target || $('expense-sync-retry')).focus({preventScroll:true});
    }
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
      if (sync.isActive() && rows.length===0) {
        syncNote('新しく取り込む明細はありません。保留中の明細は下の一覧で確認できます。');
        return;
      }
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
  listen($('finance-recovery-export'),'click',async ()=>{
    try {
      guard();
      const original = makeFinanceBackup(ownerId,state);
      const stored = await store.readRecovery();
      guard();
      download(makeExpenseRecovery(ownerId,makeId(),original,stored),'daysync-finance-recovery.json',MAX_RECOVERY_BYTES);
      note('原本・同期履歴・保留中の操作を復旧用ファイルに書き出しました。');
    } catch (error) { note(error.message); }
  });
  listen($('finance-recovery-import'),'click',()=>$('finance-recovery-file').click());
  listen($('finance-recovery-file'),'change',async event=>{
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || busy) return;
    busy = true;
    recoveryInput = null;
    $('finance-recovery-confirm').hidden = true;
    $('finance-recovery-original').hidden = true;
    try {
      guard();
      if (file.size>MAX_RECOVERY_BYTES) throw new Error('復旧用ファイルは32MB以下にしてください。');
      const backup = readExpenseRecovery(await file.text(),ownerId);
      // Offline files can be inspected and archived; an existing ID requires verified live history.
      const current = await sync.refreshForReview().catch(()=>null);
      const candidates = await recoveryCandidates(backup,current);
      guard();
      recoveryInput = {backup,candidates};
      $('finance-recovery-confirm').hidden = false;
      $('finance-recovery-original').hidden = false;
      note(`端末原本 ${summaryText(expenseSummary(backup.original.data.expenses))} ／ クラウド記録 ${backup.records.length}件 ／ 復旧候補 ${candidates.length}件。確認すると復旧候補をこの端末に保管します。`);
    } catch (error) { note(error.message); }
    finally { busy = false; }
  });
  listen($('finance-recovery-original'),'click',()=>{
    try {
      guard();
      if (recoveryInput) download(recoveryInput.backup.original,'daysync-finances-device.json');
    } catch (error) { note(error.message); }
  });
  listen($('finance-recovery-confirm'),'click',async ()=>{
    if (busy || !recoveryInput) return;
    busy = true;
    try {
      guard();
      if (!window.confirm('この端末に復旧候補を保管します。クラウドへの反映は、家計簿で最新の明細と比較して1件ずつ確認してください。続けますか？')) return;
      await sync.stageRecovery(recoveryInput.backup,recoveryInput.candidates);
      guard();
      $('finance-recovery-confirm').hidden = true;
      note('復旧候補を端末に保管しました。家計簿の同期欄で内容を確認できます。');
    } catch (error) { note(error.message); }
    finally { busy = false; }
  });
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
      await sync.refreshForReview();
      guard();
      const impact = restorePlan(state,input,sync.knownRecords());
      restoreInput = input;
      restorePreview = JSON.stringify(impact);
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
      await sync.refreshForReview();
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
      if (JSON.stringify(impact) !== restorePreview) throw new Error('復元対象が変わりました。ファイルを選び直してください。');
      if (!window.confirm(`端末へ支出${impact.addedExpenses}件、シフト${impact.addedShifts}件、未設定の設定${impact.filledSettings}項目を追加します。既存の記録は上書きしません。よろしいですか？`)) return;
      await sync.refreshForReview();
      guard();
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
      try { app.saveState({writeExpenses:true,expectedExpenses:previous.expenses}); } catch (error) { Object.assign(state,previous); throw error; }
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
      recoveryInput = null;
      sync.close();
      for (const remove of listeners) remove();
      $('finance-backup-confirm').hidden = true;
      $('finance-recovery-confirm').hidden = true;
      $('finance-recovery-original').hidden = true;
      $('finance-backup-status').textContent = '';
      $('expense-import-result').textContent = '';
      $('expense-conflicts').replaceChildren();
      $('expense-sync-message').textContent = '';
    },
  };
}
