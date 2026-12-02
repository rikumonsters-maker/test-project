import {expect,test} from '@playwright/test';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {extname} from 'node:path';

const app = 'http://127.0.0.1:5500';
const worker = 'http://127.0.0.1:8787';
const date = '2026-12-01';
const fixedClock = new Date('2026-12-02T03:00:00Z');
const legacy = {id:'legacy-pwa-4930',amount:4930,category:'食費',note:'元の明細'};
const password = 'Synthetic-finance-test-123';

async function contextFor(browser) {
  const context = await browser.newContext({serviceWorkers:'block',acceptDownloads:true,timezoneId:'Asia/Tokyo'});
  await context.route('**/*',async route=>{
    const url = new URL(route.request().url());
    if (url.origin === app) return route.continue();
    if (url.origin !== worker || !url.pathname.startsWith('/api/')) return route.abort();
    await route.fulfill({response:await route.fetch({maxRedirects:0})});
  });
  return context;
}

async function signIn(context, email, register = false) {
  const response = await context.request.post(worker+'/api/auth/'+(register?'register':'login'),{
    data:{displayName:'合成データ',email,password,passwordConfirm:password},headers:{Origin:app},maxRedirects:0,
  });
  expect(response.status(),`Synthetic ${register?'registration':'login'}`).toBe(200);
  return (await response.json()).user;
}

async function logout(page) {
  await page.locator('#account-open').click();
  const result = page.waitForResponse(response=>new URL(response.url()).pathname==='/api/auth/logout');
  await page.locator('#logout-button').click();
  expect((await result).status()).toBe(200);
  await expect(page.locator('#auth-shell')).toBeVisible();
  await expect(page.locator('#expense-list')).toBeEmpty();
}

async function openBudget(context, {legacyFrontend=false} = {}) {
  const page = await context.newPage();
  if (legacyFrontend) {
    const mime = {'.html':'text/html; charset=utf-8','.js':'application/javascript','.mjs':'application/javascript',
      '.css':'text/css','.json':'application/json','.png':'image/png','.svg':'image/svg+xml'};
    await page.route(app+'/**',route=>{
      const pathname = decodeURIComponent(new URL(route.request().url()).pathname);
      if (pathname.includes('..')) return route.abort();
      const path = 'frontend'+(pathname==='/'?'/index.html':pathname);
      try {
        const body = execFileSync('git',['show','e4185b114bab133d79e51bf0b8b639d1d84345e8:'+path],
          {maxBuffer:8*1024*1024,stdio:['ignore','pipe','ignore']});
        return route.fulfill({status:200,contentType:mime[extname(path)] || 'application/octet-stream',body});
      } catch { return route.fulfill({status:404}); }
    });
  }
  await page.clock.setFixedTime(fixedClock);
  await page.goto(app);
  await expect(page.locator('#home-four-card-section')).toBeVisible();
  await page.evaluate(()=>window.__daysyncHomeCards.setAnimationTime(3));
  await page.locator('#home-card-budget').click();
  await expect(page.locator('#page-budget')).toBeVisible();
  if (!legacyFrontend) await page.locator('#expense-sync-panel summary').click();
  await page.locator('#expense-calendar').getByRole('gridcell',{name:/12月1日\(/}).click();
  return page;
}

async function seed(context, user) {
  await context.addInitScript(({app,id,date,legacy})=>{
    if (location.origin !== app) return;
    const key = 'daysync-user-'+id;
    if (!localStorage.getItem(key)) localStorage.setItem(key,JSON.stringify({expenses:{[date]:[legacy]}}));
  },{app,id:user.id,date,legacy});
}

async function activate(page) {
  let prompt;
  page.once('dialog',dialog=>{prompt=dialog.message();return dialog.accept();});
  await page.locator('#expense-sync-start').click();
  return prompt;
}

async function refresh(page) {
  const received = page.waitForResponse(response=>new URL(response.url()).pathname==='/api/expenses/sync');
  await page.locator('#expense-sync-retry').click();
  await received;
}

const total = page=>page.locator('#expense-month-total');
const state = page=>page.locator('#expense-sync-state');
const conflicts = page=>page.locator('#expense-conflicts');

async function operate(context,user,operations) {
  const receipt = await context.request.post(worker+'/api/expenses/operations',{
    headers:{Origin:app},data:{ownerId:user.id,importConfirmed:true,operations},
  });
  expect(receipt.status()).toBe(200);
  return (await receipt.json()).outcomes;
}

async function settings(context) {
  const page = await context.newPage();
  await page.goto(app);
  await page.locator('#settings-open').click();
  await expect(page.locator('#page-settings')).toBeVisible();
  return page;
}

async function addExpense(page, amount, note) {
  await page.locator('#open-expense-dialog').click();
  await page.locator('#expense-amount').fill(String(amount));
  await page.locator('#expense-note').fill(note);
  await page.locator('#save-expense').click();
  await expect(page.locator('#expense-dialog')).toBeHidden();
}

async function editExpense(page, note, amount) {
  await page.getByRole('button',{name:note+'を編集',exact:true}).click();
  await page.locator('#expense-amount').fill(String(amount));
  await page.locator('#save-expense').click();
  await expect(page.locator('#expense-dialog')).toBeHidden();
}

test('same account in two isolated storage areas safely migrates 4,930 yen and converges after create, update and delete',async({browser})=>{
  test.setTimeout(90_000);
  const pwa = await contextFor(browser);
  const safari = await contextFor(browser);
  try {
    const email = crypto.randomUUID()+'@example.invalid';
    const user = await signIn(pwa,email,true);
    await signIn(safari,email);
    await seed(pwa,user);
    const a = await openBudget(pwa);
    const b = await openBudget(safari);
    await expect(state(a)).toHaveText('端末保存');
    await expect(total(a)).toContainText('4,930');
    await expect(state(b)).toHaveText('端末保存');
    await expect(total(b)).toHaveText('¥0');

    const confirmation = await activate(a);
    expect(confirmation).toContain('4,930');
    await expect(a.locator('#expense-import-result')).toContainText('確認済み 1/1件');
    await refresh(b);
    await expect(total(b)).toContainText('4,930');
    await expect(total(a)).toContainText('4,930');
    const raw = await a.evaluate(id=>JSON.parse(localStorage.getItem('daysync-user-'+id)),user.id);
    expect(raw.expenses[date]).toEqual([legacy]);

    await addExpense(a,4930,'独立した同額の明細');
    await expect(state(a)).toHaveText('同期済み');
    await refresh(b);
    await expect(total(b)).toContainText('9,860');
    await editExpense(a,'独立した同額の明細',5100);
    await expect(state(a)).toHaveText('同期済み');
    await refresh(b);
    await expect(total(b)).toContainText('10,030');

    await b.getByRole('button',{name:'独立した同額の明細を編集',exact:true}).click();
    await b.locator('#expense-amount').fill('6100');
    await editExpense(a,'独立した同額の明細',5200);
    await expect(state(a)).toHaveText('同期済み');
    await b.locator('#save-expense').click();
    await expect(state(b)).toHaveText('競合あり');
    await expect(total(b)).toContainText('10,130');
    const committedDeletion = a.waitForResponse(response=>
      new URL(response.url()).pathname === '/api/expenses/operations' &&
      response.request().postDataJSON()?.operations?.some(operation=>operation.action==='delete'));
    await a.getByRole('button',{name:'独立した同額の明細を削除',exact:true}).click();
    // The prior sync status can still be visible while the new deletion is queued.
    const receipt = await committedDeletion;
    expect(receipt.status()).toBe(200);
    expect((await receipt.json()).outcomes[0]).toMatchObject({outcome:'applied',record:{deleted:true}});
    await expect(state(a)).toHaveText('同期済み');
    await refresh(b);
    await expect(total(b)).toContainText('4,930');
    await expect(b.getByRole('button',{name:'独立した同額の明細を編集',exact:true})).toHaveCount(0);
    await expect(state(b)).toHaveText('競合あり');
    await logout(b);
    await b.close();
    await signIn(safari,email);
    const again = await openBudget(safari);
    await expect(total(again)).toHaveText('¥4,930');
    await expect(conflicts(again)).toContainText('6,100');
  } finally {
    await pwa.close();
    await safari.close();
  }
});

test('lost import response resumes with the same operation ID and errors preserve the last verified record',async({browser})=>{
  test.setTimeout(90_000);
  const pwa = await contextFor(browser);
  const empty = await contextFor(browser);
  try {
    const email = crypto.randomUUID()+'@example.invalid';
    const user = await signIn(pwa,email,true);
    await signIn(empty,email);
    await seed(pwa,user);
    await pwa.route(worker+'/api/expenses/operations',async route=>{
      const response = await route.fetch({maxRedirects:0});
      expect(response.ok()).toBe(true);
      await route.abort('connectionreset');
    },{times:1});
    let a = await openBudget(pwa);
    await expect(state(a)).toHaveText('端末保存');
    await activate(a);
    await expect(state(a)).toHaveText('同期エラー');
    await expect(total(a)).toContainText('4,930');
    await a.close();
    a = await openBudget(pwa);
    await expect(a.locator('#expense-import-result')).toContainText('確認済み 1/1件');
    await expect(total(a)).toContainText('4,930');
    const server = await pwa.request.get(worker+'/api/expenses/sync?cursor=0');
    const rows = (await server.json()).records;
    expect(rows).toHaveLength(1);
    expect(rows[0].amount).toBe(4930);

    await empty.route(worker+'/api/expenses/sync?*',route=>route.abort('internetdisconnected'));
    const b = await openBudget(empty);
    await expect(state(b)).toHaveText('同期エラー');
    await expect(total(b)).toHaveText('未取得');
    await empty.unroute(worker+'/api/expenses/sync?*');
    await refresh(b);
    await expect(total(b)).toContainText('4,930');
    await empty.route(worker+'/api/expenses/sync?*',route=>route.abort('internetdisconnected'));
    await b.locator('#expense-sync-retry').click();
    await expect(state(b)).toHaveText('同期エラー');
    await expect(total(b)).toContainText('4,930');

    await a.getByRole('button',{name:'元の明細を削除',exact:true}).click();
    await refresh(a);
    await expect(state(a)).toHaveText('同期済み',{timeout:15000});
    await expect(total(a)).toHaveText('¥0');
    // The original is retained but a repeated import cannot resurrect the deleted ID.
    const old = await pwa.request.post(worker+'/api/expenses/operations',{
      headers:{Origin:app},
      data:{ownerId:user.id,importConfirmed:true,operations:[{id:legacy.id,operationId:'reimport-after-delete',
        action:'import',version:0,value:{...legacy,date}}]},
    });
    expect((await old.json()).outcomes[0]).toMatchObject({outcome:'conflict',record:{deleted:true}});

    await logout(a);
    await signIn(pwa,crypto.randomUUID()+'@example.invalid',true);
    await a.close();
    const different = await openBudget(pwa);
    await expect(state(different)).toHaveText('端末保存');
    await expect(total(different)).toHaveText('¥0');
    await expect(different.getByText('元の明細',{exact:true})).toHaveCount(0);
  } finally {
    await pwa.close();
    await empty.close();
  }
});

test('finance JSON is owner-bound, previews its impact and restores without overwriting existing records',async({browser})=>{
  const source = await contextFor(browser);
  const target = await contextFor(browser);
  try {
    const email = crypto.randomUUID()+'@example.invalid';
    const user = await signIn(source,email,true);
    await signIn(target,email);
    await seed(source,user);
    const a = await settings(source);
    const ready = a.waitForEvent('download');
    await a.locator('#finance-backup-original').click();
    const download = await ready;
    const file = JSON.parse(await readFile(await download.path(),'utf8'));
    expect(file).toMatchObject({format:'daysync-finances',version:1,ownerId:user.id});
    expect(Object.keys(file.data).sort()).toEqual(['expenses','settings','shifts']);
    expect(file.data.expenses).toEqual([{...legacy,date}]);
    const submission = backup=>({name:'synthetic.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(backup))});
    const b = await settings(target);
    const input = b.locator('#finance-backup-file');
    await input.setInputFiles(submission({...file,ownerId:crypto.randomUUID()}));
    await expect(b.locator('#finance-backup-status')).toContainText('別のアカウント');
    await expect(b.locator('#finance-backup-confirm')).toBeHidden();
    await input.setInputFiles(submission(file));
    await expect(b.locator('#finance-backup-status')).toContainText('4,930');
    b.once('dialog',dialog=>dialog.accept());
    await b.locator('#finance-backup-confirm').click();
    await expect(b.locator('#finance-backup-status')).toContainText('端末に追加しました');
    await input.setInputFiles(submission(file));
    await expect(b.locator('#finance-backup-status')).toContainText('重複 1件');
    const untouchedCloud = await target.request.get(worker+'/api/expenses/sync?cursor=0');
    expect(await untouchedCloud.json()).toMatchObject({active:false,records:[]});

    const changed = {...file,data:{...file.data,expenses:[{...legacy,id:'changed-during-restore',date}]}};
    await input.setInputFiles(submission(changed));
    await expect(b.locator('#finance-backup-status')).toContainText('追加予定は支出 1件');
    const activation = await source.request.post(worker+'/api/expenses/activate',{headers:{Origin:app},data:{ownerId:user.id,confirmed:true}});
    expect(activation.status()).toBe(200);
    await operate(source,user,[{id:'changed-during-restore',operationId:'changed-before-confirm',action:'create',version:0,
      value:{...legacy,date,amount:5111}}]);
    await b.locator('#finance-backup-confirm').click();
    await expect(b.locator('#finance-backup-status')).toContainText('復元対象が変わりました');
  } finally { await source.close(); await target.close(); }
});

test('import conflicts can be backed up, staged without writes, reconfirmed, held on another edit and copied once',async({browser})=>{
  test.setTimeout(90_000);
  const source = await contextFor(browser), target = await contextFor(browser);
  try {
    const email = crypto.randomUUID()+'@example.invalid';
    const user = await signIn(source,email,true);
    await signIn(target,email);
    await seed(source,user);
    const activation = await target.request.post(worker+'/api/expenses/activate',{headers:{Origin:app},data:{ownerId:user.id,confirmed:true}});
    expect(activation.status()).toBe(200);
    const cloud = {...legacy,date,amount:5100};
    const base = {id:legacy.id,operationId:'first-cloud',version:0,action:'create',value:cloud};
    expect((await operate(target,user,[base]))[0].outcome).toBe('applied');
    const a = await openBudget(source);
    await expect(total(a)).toContainText('5,100');
    await activate(a);
    await expect(conflicts(a)).toContainText('取り込みの保留');
    await expect(conflicts(a)).toContainText('4,930');
    await conflicts(a).getByRole('button',{name:'判断を保留'}).click();
    await expect(conflicts(a)).toContainText('5,100');

    const exporter = await settings(source);
    const saved = exporter.waitForEvent('download');
    await exporter.locator('#finance-recovery-export').click();
    const payload = await readFile(await (await saved).path());
    const backup = JSON.parse(payload);
    expect(backup.records[0]).toMatchObject({id:legacy.id,version:1});
    expect(backup.migration.report.held).toHaveLength(1);
    expect(backup.archives).toHaveLength(1);
    const reader = await settings(target);
    const restore = async ()=>{
      await reader.locator('#finance-recovery-file').setInputFiles({name:'synthetic-recovery.json',mimeType:'application/json',buffer:payload});
      reader.once('dialog',dialog=>dialog.accept());
      await reader.locator('#finance-recovery-confirm').click();
      await expect(reader.locator('#finance-backup-status')).toContainText('復旧候補を端末に保管しました');
    };
    await restore();
    await restore();
    const snapshot = await (await target.request.get(worker+'/api/expenses/sync?cursor=0')).json();
    expect(snapshot.records).toHaveLength(1);
    const b = await openBudget(target);
    await expect(conflicts(b).locator('li')).toHaveCount(1);
    const update = (operationId,version,amount)=>({...base,operationId,version,action:'update',value:{...cloud,amount}});
    await operate(source,user,[update('another-before-review',1,5200)]);
    await b.route(worker+'/api/expenses/operations',async route=>{
      await operate(source,user,[update('another-after-review',2,5400)]);
      await route.fulfill({response:await route.fetch()});
    },{times:1});
    let reviewed = '';
    b.once('dialog',dialog=>{reviewed=dialog.message();return dialog.accept();});
    await conflicts(b).getByRole('button',{name:'最新を確認して端末の内容を反映'}).click();
    await expect(conflicts(b)).toContainText('5,400',{timeout:15000});
    expect(reviewed).toContain('5,200');
    await expect(total(b)).toContainText('5,400');
    b.once('dialog',dialog=>dialog.accept());
    await conflicts(b).getByRole('button',{name:'別明細として保存'}).click();
    await expect(total(b)).toContainText('10,330');
    await expect(state(b)).toHaveText('同期済み');
    await restore();
    const final = await (await target.request.get(worker+'/api/expenses/sync?cursor=0')).json();
    const unique = new Map(final.records.map(row=>[row.id,row]));
    expect([...unique.values()].map(row=>row.amount)).toEqual([5400,4930]);
    const bReloaded = await openBudget(target);
    await expect(conflicts(bReloaded)).toBeHidden();

    expect((await operate(source,user,[{...base,operationId:'delete-after-conflict',action:'delete',version:3,value:null}]))[0].outcome).toBe('applied');
    await refresh(a);
    await expect(conflicts(a)).toContainText('削除済み');
    await expect(conflicts(a).getByRole('button',{name:'最新を確認して端末の内容を反映'})).toHaveCount(0);
    a.once('dialog',dialog=>dialog.accept());
    await conflicts(a).getByRole('button',{name:'クラウドの内容を使う'}).click();
    await expect(conflicts(a)).toBeHidden();
    await expect(total(a)).toContainText('4,930');
  } finally { await source.close(); await target.close(); }
});

test('an interrupted first pull marks a partial total and withholds budget balance until the other device addition arrives',async({browser})=>{
  test.setTimeout(60_000);
  const source = await contextFor(browser), target = await contextFor(browser);
  try {
    const email = crypto.randomUUID()+'@example.invalid';
    const user = await signIn(source,email,true);
    await signIn(target,email);
    await target.addInitScript(({origin,owner})=>{
      if (location.origin!==origin) return;
      const key = 'daysync-user-'+owner;
      if (localStorage.getItem(key)===null) localStorage.setItem(key,JSON.stringify({
        incomeMode:'manual',manualIncome:'10000',budget:{fixed:'0',saving:'0'},
      }));
    },{origin:app,owner:user.id});
    const activation = await source.request.post(worker+'/api/expenses/activate',{headers:{Origin:app},data:{ownerId:user.id,confirmed:true}});
    expect(activation.status()).toBe(200);
    const operation = (id,amount)=>({id,operationId:id,action:'create',version:0,value:{...legacy,date,amount}});
    await operate(source,user,[operation('first-page',4930)]);
    await target.route(worker+'/api/expenses/sync?*',async route=>{
      const incoming = new URL(route.request().url());
      if (incoming.searchParams.get('cursor')!=='0') return route.abort('connectionreset');
      const response = await route.fetch();
      await route.fulfill({response,json:{...await response.json(),hasMore:true}});
    });
    const page = await openBudget(target);
    await expect(state(page)).toHaveText('同期エラー');
    await expect(total(page)).toContainText('4,930（一部）');
    await expect(page.locator('#remaining')).toHaveText('—');
    await operate(source,user,[operation('other-device-after-first-page',400)]);
    await target.unroute(worker+'/api/expenses/sync?*');
    await refresh(page);
    await expect(total(page)).toHaveText('¥5,330');
    await expect(state(page)).toHaveText('同期済み');
    await expect(page.locator('#remaining')).toContainText('4,670');
  } finally { await source.close(); await target.close(); }
});

test('migration verification holds a record edited and deleted on another device after the import commits',async({browser})=>{
  test.setTimeout(60_000);
  const source = await contextFor(browser), target = await contextFor(browser);
  try {
    const email = crypto.randomUUID()+'@example.invalid';
    const user = await signIn(source,email,true);
    await signIn(target,email);
    await seed(source,user);
    await source.route(worker+'/api/expenses/operations',async route=>{
      const response = await route.fetch();
      const base = {id:legacy.id,operationId:'edit-during-verify',action:'update',version:1,value:{...legacy,date,amount:5400}};
      expect((await operate(target,user,[base]))[0].outcome).toBe('applied');
      expect((await operate(target,user,[{...base,operationId:'delete-during-verify',action:'delete',version:2,value:null}]))[0].outcome).toBe('applied');
      await route.fulfill({response});
    },{times:1});
    const page = await openBudget(source);
    await expect(state(page)).toHaveText('端末保存');
    await activate(page);
    await expect(page.locator('#expense-import-result')).toContainText('確認済み 0/1件');
    await expect(conflicts(page)).toContainText('削除済み');
    await expect(conflicts(page)).toContainText('4,930');
    await expect(conflicts(page).getByRole('button',{name:'最新を確認して端末の内容を反映'})).toHaveCount(0);
    await expect(total(page)).toHaveText('¥0');
  } finally { await source.close(); await target.close(); }
});

test('same-browser tabs reject a stale edit and keep the form open if IndexedDB cannot persist it',async({browser})=>{
  test.setTimeout(75_000);
  const context = await contextFor(browser);
  try {
    const user = await signIn(context,crypto.randomUUID()+'@example.invalid',true);
    await seed(context,user);
    const a = await openBudget(context);
    await activate(a);
    await expect(a.locator('#expense-import-result')).toContainText('確認済み 1/1件');
    const b = await openBudget(context);
    await expect(total(b)).toHaveText('¥4,930');
    const openEditor = page=>page.getByRole('button',{name:'元の明細を編集',exact:true}).click();
    await openEditor(a);
    await openEditor(b);
    await a.locator('#expense-amount').fill('5200');
    await a.evaluate(()=>{
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name==='accounts') {
          IDBObjectStore.prototype.put = put;
          throw new DOMException('合成の保存容量不足','QuotaExceededError');
        }
        return put.apply(this,args);
      };
    });
    await a.locator('#save-expense').click();
    await expect(a.locator('#expense-form-error')).toContainText('保存容量不足');
    await expect(a.locator('#expense-amount')).toHaveValue('5200');
    await expect(total(a)).toHaveText('¥4,930');
    await a.locator('#save-expense').click();
    await expect(a.locator('#expense-dialog')).toBeHidden();
    await expect(state(a)).toHaveText('同期済み');
    await b.locator('#expense-amount').fill('6100');
    await b.locator('#save-expense').click();
    await expect(b.locator('#expense-form-error')).toContainText('明細が更新されました');
    await expect(b.locator('#expense-amount')).toHaveValue('6100');
    const snapshot = await (await context.request.get(worker+'/api/expenses/sync?cursor=0')).json();
    expect(snapshot.records.at(-1)).toMatchObject({amount:5200,version:2});
  } finally { await context.close(); }
});

test('offline edits survive closing the page and the previous frontend cannot overwrite the cloud',async({browser})=>{
  test.setTimeout(90_000);
  const context = await contextFor(browser);
  try {
    const user = await signIn(context,crypto.randomUUID()+'@example.invalid',true);
    await seed(context,user);
    let page = await openBudget(context);
    await activate(page);
    await expect(page.locator('#expense-import-result')).toContainText('確認済み 1/1件');

    await context.route(worker+'/api/expenses/sync?*',route=>route.abort('internetdisconnected'));
    await addExpense(page,700,'オフラインの追加');
    await expect(total(page)).toContainText('5,630');
    await expect(state(page)).toHaveText('同期エラー');
    await page.close();
    page = await openBudget(context);
    await expect(total(page)).toContainText('5,630');
    await expect(state(page)).toHaveText('同期エラー');
    await context.unroute(worker+'/api/expenses/sync?*');
    await refresh(page);
    await expect(state(page)).toHaveText('同期済み');
    await page.close();

    const old = await openBudget(context,{legacyFrontend:true});
    await expect(total(old)).toContainText('4,930');
    await addExpense(old,300,'旧画面の端末保存');
    await expect(total(old)).toContainText('5,230');
    await old.close();
    const result = await context.request.get(worker+'/api/expenses/sync?cursor=0');
    expect((await result.json()).records.map(row=>row.amount)).toEqual([4930,700]);
    page = await openBudget(context);
    await expect(total(page)).toContainText('5,930');
    await expect(state(page)).toHaveText('未送信');
    await activate(page);
    await expect(state(page)).toHaveText('同期済み');
    await expect(total(page)).toContainText('5,930');
  } finally { await context.close(); }
});
