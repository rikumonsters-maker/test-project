import { expenseRows, expenseSummary, expenseValue, MAX_CLOUD_AMOUNT, sameExpense } from './finance-backup.mjs';

const empty = () => ({cursor:0, complete:false, active:false, records:{}, pending:[], reviewed:{}, migration:null});
export const idPattern = /^[A-Za-z0-9_.:-]{1,80}$/;
const owns = (object,id) => Object.hasOwn(object,id) ? object[id] : undefined;
const signature = ({date,amount,category,note}) => JSON.stringify({date,amount,category,note});

export function validateExpenseRecord(row) {
  if (!row || typeof row.id !== 'string' || !idPattern.test(row.id) ||
      !Number.isSafeInteger(row.version) || row.version < 1 || typeof row.deleted !== 'boolean') {
    throw new Error('同期応答の形式を確認できません。');
  }
  return {id:row.id,...expenseValue(row,MAX_CLOUD_AMOUNT),version:row.version,deleted:row.deleted};
}

function conflictsFor(data) {
  const choices = new Map();
  function include(op, source) {
    const key = source + ':' + op.id;
    const current = choices.get(key);
    if (current) current.operations.push(op);
    else choices.set(key,{key,id:op.id,source,operations:[op]});
  }
  for (const op of data.pending) if (op.conflict) include(op,'edit');
  const imports = new Map((data.migration?.operations || []).map(op=>[op.id,op]));
  for (const item of data.migration?.report?.held || []) {
    const op = imports.get(item.id);
    if (op) include(op,'import');
  }
  for (const op of data.recovery || []) include(op,'recovery');
  return [...choices.values()].map(item=>{
    const local = item.operations.at(-1);
    const cloud = owns(data.records,item.id) || null;
    return {...item,local,cloud,canApply:!cloud?.deleted && !local.blocked &&
      (local.minimumCursor ?? 0)<=data.cursor && Boolean(cloud || local.version===0)};
  });
}

function decisionToken(item) {
  return JSON.stringify([item.operations.map(op=>op.operationId),item.cloud]);
}

function acceptRecord(records,row) {
  const prior = owns(records,row.id);
  if (!prior || prior.version <= row.version) Object.defineProperty(records,row.id,{
    value:row, writable:true, enumerable:true, configurable:true,
  });
}

function projected(data,id) {
  let row = owns(data.records,id);
  for (const op of data.pending) {
    if (op.id !== id || op.conflict) continue;
    row = {...(op.value || row),id,version:op.version+1,deleted:op.action==='delete'};
  }
  return row;
}

export function createExpenseSync({ownerId,store,requestJson,getLegacy,makeId,onChange=()=>{},onOwnerChanged=()=>{},
  online=()=>globalThis.navigator?.onLine!==false,now=()=>Date.now()}) {
  let data = empty();
  let loading, working, timer;
  let lastAttempt = -Infinity;
  let closed = false;
  let unavailable = false;
  let failure = '';
  let status = '未取得';
  let rerun = false;
  const abort = new AbortController();

  function update(message, refreshExpenses = false) {
    status = message;
    if (!closed) onChange(refreshExpenses);
  }

  function ensureCurrent() {
    if (closed) throw new Error('ログイン中のアカウントを確認してください。');
  }

  function checkOwner(response) {
    ensureCurrent();
    if (response?.ownerId !== ownerId) {
      if (typeof response?.ownerId === 'string') onOwnerChanged();
      throw new Error('同期応答のアカウントを確認できません。');
    }
  }

  async function change(transform, archive) {
    ensureCurrent();
    data = await store.change(saved => {
      ensureCurrent();
      return transform(saved || empty());
    },archive);
    ensureCurrent();
    return data;
  }

  function load() {
    if (!loading) loading = store.read().then(saved => {
      ensureCurrent();
      if (saved) data = saved;
      update(data.active ? '未送信' : '未取得',true);
    }).catch(error => { loading = null; throw error; });
    return loading;
  }

  function visibleExpenses() {
    if (!data.active && !data.complete) return getLegacy();
    const result = {};
    const pendingIds = new Set(data.pending.map(op=>op.id));
    for (const [date, rows] of Object.entries(getLegacy())) {
      if (!Array.isArray(rows)) continue;
      const remaining = rows.filter(row=>{
        if (owns(data.records,row?.id) || pendingIds.has(row?.id)) return false;
        const reviewed = owns(data.reviewed,row?.id);
        return !reviewed || reviewed!==signature({...row,date,note:row?.note ?? ''});
      });
      if (remaining.length) result[date] = remaining;
    }
    const rowsById = new Map(Object.entries(data.records));
    for (const op of data.pending) {
      if (op.conflict) continue;
      rowsById.set(op.id,{...(op.value || rowsById.get(op.id)),id:op.id,
        version:op.version+1,deleted:op.action==='delete'});
    }
    for (const row of rowsById.values()) {
      if (!row || row.deleted) continue;
      const {date,...expense} = row;
      (result[date] ||= []).push(expense);
    }
    return result;
  }

  function legacyCandidates() {
    const held = new Set(conflictsFor(data).filter(item=>item.source!=='edit').map(item=>item.id));
    return expenseRows(getLegacy()).filter(row=>{
      const reviewed = owns(data.reviewed,row.id);
      const remote = owns(data.records,row.id);
      return !held.has(row.id) && reviewed !== signature(row) && (remote?.deleted || !remote || !sameExpense(remote,row));
    });
  }

  function activeOrRequested() {
    return data.active || Boolean(data.migration && !data.migration.report);
  }

  function canShowZero(dateOrMonth) {
    // A failed or incomplete cloud read must not present an empty month as confirmed.
    return data.complete && !data.partial && !data.historyBlocked && (data.active || (!failure && online())) && !data.pending.some(op=>!op.conflict &&
      (op.value?.date || owns(data.records,op.id)?.date)?.startsWith(dateOrMonth));
  }

  async function pull() {
    for (let page = 0; page < 120; page++) {
      ensureCurrent();
      const before = (await store.read()) || empty();
      if (before.historyBlocked) {
        data = before;
        throw new Error('クラウドの同期履歴の確認が必要です。端末の記録を保持し、送信を停止しています。');
      }
      let response;
      try {
        response = await requestJson('/api/expenses/sync?cursor='+before.cursor,{
          method:'GET', signal:abort.signal, cache:'no-store',
        });
      } catch (error) {
        if (error.status === 409 && error.data?.resetCursor === true) {
          await change(saved=>({...saved,historyBlocked:true}));
          throw new Error('クラウドの同期履歴が後退しました。端末の記録を保持し、送信を停止しています。');
        }
        throw error;
      }
      checkOwner(response);
      if ((Number.isSafeInteger(response.cursor) && response.cursor < before.cursor) ||
          (before.active && response.active===false)) {
        await change(saved=>({...saved,historyBlocked:true}));
        throw new Error('クラウドの同期履歴が後退しました。');
      }
      if (typeof response.active !== 'boolean' || typeof response.hasMore !== 'boolean' ||
          !Array.isArray(response.records) || response.records.length > 200 ||
          !Number.isSafeInteger(response.cursor) || (response.hasMore && response.cursor === before.cursor)) {
        throw new Error('同期応答の形式または履歴を確認できません。');
      }
      const records = response.records.map(validateExpenseRecord);
      let written = false;
      await change(saved=>{
        if (saved.cursor !== before.cursor) return saved;
        for (const row of records) acceptRecord(saved.records,row);
        saved.active = response.active;
        saved.cursor = response.cursor;
        saved.partial = response.hasMore;
        if (!response.hasMore) {
          saved.complete = true;
          saved.historyBlocked = false;
        }
        written = true;
        return saved;
      });
      if (written && !response.hasMore) return;
    }
    throw new Error('同期の残りは次回に続行します。');
  }

  function validateOutcomes(response, operations) {
    checkOwner(response);
    if (!Array.isArray(response.outcomes) || response.outcomes.length !== operations.length) {
      throw new Error('操作の同期結果を確認できません。');
    }
    return operations.map((op,index)=>{
      const outcome = response.outcomes[index];
      if (outcome?.operationId !== op.operationId ||
          !['applied','duplicate','conflict','operation-id-conflict'].includes(outcome.outcome)) {
        throw new Error('操作の同期結果を確認できません。');
      }
      const row = outcome.record === null ? null : validateExpenseRecord(outcome.record);
      if ((row && row.id !== op.id) || (!row && ['applied','duplicate'].includes(outcome.outcome))) {
        throw new Error('操作の同期結果を確認できません。');
      }
      return {kind:outcome.outcome,row};
    });
  }

  async function send(operations, importing) {
    ensureCurrent();
    const saved = await store.read();
    if (saved?.partial || saved?.historyBlocked) throw new Error('同期履歴の確認後に送信します。');
    const response = await requestJson('/api/expenses/operations',{
      signal:abort.signal,
      payload:{ownerId,importConfirmed:importing,operations:operations.map(({id,operationId,action,version,value})=>
        ({id,operationId,action,version,value}))},
    });
    return validateOutcomes(response,operations);
  }

  async function advanceMigration() {
    const job = data.migration;
    if (!job || job.report) return;
    if (!data.active) {
      const activated = await requestJson('/api/expenses/activate',{
        signal:abort.signal,payload:{ownerId,confirmed:true},
      });
      checkOwner(activated);
      if (activated.active !== true) throw new Error('同期を開始できませんでした。');
      await change(saved=>({...saved,active:true}));
    }
    // Each cursor advance is durable. If the response or local commit is lost,
    // the same operation IDs are replayed without double counting.
    for (let batch = 0; batch < 10 && data.migration?.id === job.id && data.migration.next < job.operations.length; batch++) {
      const start = data.migration.next;
      const ops = job.operations.slice(start,start+20);
      const outcomes = await send(ops,true);
      await change(saved=>{
        const current = saved.migration;
        if (current?.id === job.id && current.next === start && !current.report) {
          current.next += ops.length;
          current.outcomes.push(...outcomes.map(outcome=>outcome.kind));
        }
        return saved;
      });
    }
    if (data.migration?.id !== job.id || data.migration.next !== job.operations.length) return;
    await pull();
    await change(saved=>{
      const current = saved.migration;
      if (current?.id !== job.id || current.report || current.next !== current.operations.length) return saved;
      const source = [], verified = [];
      const held = [];
      current.operations.forEach((op,index)=>{
        source.push(op.value);
        const row = owns(saved.records,op.id);
        if (['applied','duplicate'].includes(current.outcomes[index]) && row && !row.deleted && sameExpense(row,op.value)) {
          verified.push(row);
          Object.defineProperty(saved.reviewed,op.id,{value:signature(op.value),writable:true,enumerable:true,configurable:true});
        } else {
          held.push({id:op.id,source:op.value,remote:row || null});
        }
      });
      current.report = {source:expenseSummary(source),verified:expenseSummary(verified),held,
        added:current.outcomes.filter(x=>x==='applied').length, duplicates:current.outcomes.filter(x=>x==='duplicate').length};
      return saved;
    });
  }

  async function flushPending() {
    for (let batch = 0; batch < 8; batch++) {
      const firstById = new Map();
      for (const op of data.pending) if (!firstById.has(op.id)) firstById.set(op.id,op);
      const operations = [...firstById.values()].filter(op=>!op.conflict).slice(0,20);
      if (!operations.length) return;
      const outcomes = await send(operations,operations.some(op=>op.action==='import'));
      await change(saved=>{
        operations.forEach((op,index)=>{
          const queued = saved.pending.find(item=>item.operationId===op.operationId);
          if (!queued) return;
          const {kind,row} = outcomes[index];
          if (row) acceptRecord(saved.records,row);
          if (kind === 'applied' || kind === 'duplicate') {
            saved.pending = saved.pending.filter(item=>item.operationId!==op.operationId);
          } else {
            // Preserve the submitted content and subsequent local edits for review.
            for (const later of saved.pending) if (later.id === op.id) later.conflict = true;
          }
        });
        return saved;
      });
    }
  }

  async function run() {
    try {
      await load();
      if (!online()) { update('オフライン',!data.active); return; }
      failure = '';
      update('同期中');
      await pull();
      unavailable = false;
      if (data.migration && !data.migration.report) await advanceMigration();
      if (data.active && data.pending.some(op=>!op.conflict)) {
        await flushPending();
        await pull();
      }
      let unreviewed = false;
      if (data.active) {
        try { unreviewed = legacyCandidates().length > 0; }
        catch { unreviewed = true; }
      }
      const conflict = conflictsFor(data).length > 0;
      const importing = data.migration && !data.migration.report;
      update(conflict ? '競合あり' : data.pending.length || unreviewed || importing ? '未送信' : data.active ? '同期済み' : '端末保存',true);
    } catch (error) {
      if (closed) return;
      failure = data.historyBlocked ? 'クラウドの同期履歴が後退しました。復旧用バックアップを保存してください。送信は停止しています。' : error.status === 404
        ? 'クラウド同期はまだ利用できません。端末内のデータを保持しています。'
        : '同期を完了できませんでした。端末内のデータと未送信の変更を保持しています。';
      if (error.status === 404 && !activeOrRequested()) unavailable = true;
      update(online() ? '同期エラー' : 'オフライン',true);
    }
  }

  function sync({force=false} = {}) {
    if (closed) return Promise.resolve();
    if (working) { if (force) rerun = true; return working; }
    if (!force && now()-lastAttempt < 30_000) return Promise.resolve();
    lastAttempt = now();
    working = run().finally(()=>{
      working = null;
      if (rerun && !closed) { rerun = false; void sync({force:true}); }
    });
    return working;
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(()=>void sync({force:true}),350);
  }

  function beginMigration(rows, originalBackup) {
    const jobId = makeId();
    const operations = rows.map(row=>({id:row.id,operationId:makeId(),action:'import',version:0,
      value:expenseValue(row,MAX_CLOUD_AMOUNT)}));
    if (new Set(operations.map(op=>op.id)).size !== operations.length) throw new Error('支出IDが重複しています。');
    return load().then(()=>change(saved=>{
      if (saved.migration && !saved.migration.report) throw new Error('進行中の取り込みを再開してください。');
      const held = new Set(saved.migration?.report?.held.map(entry=>entry.id));
      saved.recovery = [...(saved.recovery || []),...(saved.migration?.operations || []).filter(op=>held.has(op.id))];
      saved.migration = {id:jobId,operations,next:0,outcomes:[],report:null};
      return saved;
    },{id:jobId,value:originalBackup})).then(()=>{
      update('未送信');
      schedule();
    });
  }

  async function write(id, value, expectedVersion) {
    await load();
    await change(saved=>{
      if (!saved.active) throw new Error('クラウド同期の開始を確認してください。');
      if (saved.pending.length >= 5000) throw new Error('未送信の変更が多いため、同期後に操作してください。');
      if (saved.pending.some(op=>op.id===id && op.conflict)) throw new Error('先に競合している変更を確認してください。');
      const current = projected(saved,id);
      if ((current?.version || 0) !== expectedVersion || current?.deleted) {
        throw new Error('明細が更新されました。内容を開き直してください。');
      }
      if (!value && !current) throw new Error('削除する明細が見つかりません。');
      saved.pending.push({id,operationId:makeId(),action:value ? (current ? 'update' : 'create') : 'delete',
        version:expectedVersion,value:value ? expenseValue(value,MAX_CLOUD_AMOUNT) : null});
      return saved;
    });
    update('未送信',true);
    schedule();
  }

  async function inspectConflict(key) {
    await load();
    await pull(); // A review only fetches. Pending writes wait for the normal sync path.
    const item = conflictsFor(data).find(entry=>entry.key===key);
    if (!item) throw new Error('競合は別の画面で処理されました。');
    return {...item,token:decisionToken(item)};
  }

  async function refreshForReview() {
    await load();
    await pull();
    return {cursor:data.cursor,records:Object.values(data.records)};
  }

  async function stageRecovery(backup, candidates) {
    await load();
    const {archives,...snapshot} = backup;
    await change(saved=>{
      const known = new Set([...(saved.reviewedConflicts || []),...saved.pending,...(saved.recovery || []),
        ...(saved.migration?.operations || []),...backup.resolved].map(op=>op.operationId));
      const additions = candidates.filter(op=>!known.has(op.operationId));
      saved.recovery = [...(saved.recovery || []),...additions];
      const archived = new Set((saved.reviewedConflicts || []).map(op=>op.operationId));
      const newEvidence = backup.resolved.filter(op=>{
        if (archived.has(op.operationId)) return false;
        archived.add(op.operationId);
        return true;
      });
      saved.reviewedConflicts = [...(saved.reviewedConflicts || []),...newEvidence];
      return saved;
    },[...archives,{id:backup.backupId,value:snapshot}]);
    update(conflictsFor(data).length ? '競合あり' : status);
  }

  async function resolveConflict(item, choice) {
    const sourceOperationId = item.local.sourceOperationId || item.local.operationId;
    const copyId = choice==='copy'
      ? 'recovered-'+Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
        new TextEncoder().encode(sourceOperationId))),byte=>byte.toString(16).padStart(2,'0')).join('')
      : null;
    await change(saved=>{
      const current = conflictsFor(saved).find(entry=>entry.key===item.key);
      if (!current || decisionToken(current)!==item.token || saved.partial || saved.historyBlocked) {
        throw new Error('確認後に明細が更新されました。最新の内容を確認してください。');
      }
      const {id,cloud,local,operations,source} = current;
      let next;
      if (choice==='local') {
        if (!current.canApply) {
          throw new Error('このIDの明細は復元できません。');
        }
        if (cloud && (!local.value || !sameExpense(cloud,local.value))) {
          next = {id,operationId:makeId(),action:local.value ? 'update' : 'delete',version:cloud.version,value:local.value};
        } else if (!cloud) {
          // Keep the original operation identity when recovering an unacknowledged insertion.
          next = {id,operationId:local.operationId,action:local.action,version:0,value:local.value};
        }
      } else if (choice==='copy' && local.value && (!cloud || cloud.deleted || !sameExpense(cloud,local.value))) {
        const prior = owns(saved.records,copyId);
        if (prior && (prior.deleted || !sameExpense(prior,local.value))) throw new Error('別明細として保存したIDに相違があります。');
        if (!prior) next = {id:copyId,operationId:makeId(),action:'import',version:0,value:local.value};
      } else if (choice!=='cloud') throw new Error('選択した操作を確認してください。');
      const ids = new Set(operations.map(op=>op.operationId));
      if (next && (!saved.active || saved.pending.some(op=>op.id===next.id && !ids.has(op.operationId)) ||
          saved.pending.length >= 5000)) throw new Error('先に別の変更を同期してください。');
      const resolution = {choice,cloud,at:new Date(now()).toISOString()};
      saved.reviewedConflicts = [...(saved.reviewedConflicts || []),...operations.map(op=>({...op,resolution}))];
      if (source==='edit') saved.pending = saved.pending.filter(op=>!ids.has(op.operationId));
      if (source==='recovery') saved.recovery = saved.recovery.filter(op=>!ids.has(op.operationId));
      if (source==='import') saved.migration.report.held = saved.migration.report.held.filter(entry=>entry.id!==id);
      if (source!=='edit') {
        const original = expenseRows(getLegacy()).find(row=>row.id===id);
        if (original && sameExpense(original,local.value)) {
          Object.defineProperty(saved.reviewed,id,{value:signature(original),enumerable:true,writable:true,configurable:true});
        }
      }
      if (next) saved.pending.push({...next,sourceOperationId});
      return saved;
    });
    update(conflictsFor(data).length ? '競合あり' : '未送信',true);
    schedule();
  }

  return {
    load,sync,beginMigration,write,inspectConflict,resolveConflict,refreshForReview,stageRecovery,visibleExpenses,legacyCandidates,canShowZero,
    hasCompleteView:()=>data.complete && !data.partial && !data.historyBlocked && (data.active || (!failure && online())),
    isActive:()=>data.active,
    isKnownId:id=>Boolean(owns(data.records,id) || data.pending.some(op=>op.id===id)),
    knownRecords:()=>[...new Set([...Object.keys(data.records),...data.pending.map(op=>op.id)])]
      .map(id=>projected(data,id)).filter(Boolean),
    status:()=>({status,failure,active:data.active,unavailable,waitingMigration:Boolean(data.migration && !data.migration.report),
      migrationProgress:data.migration && {sent:data.migration.next,total:data.migration.operations.length},
      report:data.migration?.report,conflicts:conflictsFor(data)}),
    close:()=>{ closed = true; clearTimeout(timer); abort.abort(); },
  };
}
