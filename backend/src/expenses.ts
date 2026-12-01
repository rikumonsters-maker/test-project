import { sha256, type SessionUser } from './auth';

const categories = new Set(['食費', '交通', '娯楽', '買い物', '交際費', '固定費', 'その他']);
const maxBodyBytes = 32 * 1024;
const maxOperations = 20;
const pageSize = 200;
const idValid = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(value);
const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});
type Input = { date: string; amount: number; category: string; note: string };
type Operation = { id: string; operationId: string; action: 'create' | 'update' | 'delete' | 'import'; version: number; value: Input | null };
type Receipt = { operation_id: string; request_hash: string; outcome: string; record_json: string | null };

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function expenseInput(value: unknown): Input | null {
  if (!object(value)) return null;
  const { date, amount, category, note } = value;
  if (typeof date !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date)) return null;
  const instant = new Date(date + 'T00:00:00Z');
  if (!Number.isFinite(+instant) || instant.toISOString().slice(0, 10) !== date) return null;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 1 || amount > 1_000_000_000) return null;
  if (typeof category !== 'string' || !categories.has(category) || typeof note !== 'string' || note.length > 80) return null;
  return { date, amount, category, note };
}

function operationInput(raw: unknown): Operation | null {
  if (!object(raw)) return null;
  const { id, operationId, action, version } = raw;
  if (!idValid(id) || !idValid(operationId) ||
      (action !== 'create' && action !== 'update' && action !== 'delete' && action !== 'import')) return null;
  const isNew = action === 'create' || action === 'import';
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || (isNew ? version !== 0 : version < 1)) return null;
  const value = action === 'delete' ? null : expenseInput(raw.value);
  if (action !== 'delete' && !value) return null;
  return { id, operationId, action, version, value };
}

async function readBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get('content-length')) > maxBodyBytes) throw new RangeError();
  const reader = request.body?.getReader();
  if (!reader) throw new SyntaxError();
  const bytes = new Uint8Array(maxBodyBytes);
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.byteLength > maxBodyBytes) {
      await reader.cancel().catch(() => {});
      throw new RangeError();
    }
    bytes.set(value, length);
    length += value.byteLength;
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes.subarray(0, length)));
}

const snapshotSql = `json_object('id',id,'date',expense_date,'amount',amount,'category',category,'note',note,
  'version',version,'deleted',json(CASE WHEN deleted=1 THEN 'true' ELSE 'false' END))`;

async function applyOperations(db: D1Database, owner: string, operations: Operation[]) {
  const hashes = await Promise.all(operations.map(op => sha256(JSON.stringify(op))));
  const statements = operations.flatMap((op, index) => {
    const unused = 'NOT EXISTS (SELECT 1 FROM expense_sync_operations WHERE user_id=?1 AND operation_id=?3)';
    const v = op.value;
    const insert = op.action === 'create' || op.action === 'import';
    const change = insert
      ? db.prepare(`INSERT OR IGNORE INTO account_expenses
          (user_id,id,last_operation,expense_date,amount,category,note,version)
          SELECT ?1,?2,?3,?4,?5,?6,?7,1 WHERE ${unused}`)
          .bind(owner, op.id, op.operationId, v!.date, v!.amount, v!.category, v!.note)
      : op.action === 'delete'
        ? db.prepare(`UPDATE account_expenses SET last_operation=?3,version=version+1,deleted=1
            WHERE user_id=?1 AND id=?2 AND version=?4 AND deleted=0 AND ${unused}`)
            .bind(owner, op.id, op.operationId, op.version)
        : db.prepare(`UPDATE account_expenses
            SET last_operation=?3,version=version+1,expense_date=?5,amount=?6,category=?7,note=?8
            WHERE user_id=?1 AND id=?2 AND version=?4 AND deleted=0 AND ${unused}`)
            .bind(owner, op.id, op.operationId, op.version, v!.date, v!.amount, v!.category, v!.note);
    // Persist rejections too. A replay of a rejected version cannot become a new write.
    const duplicate = op.action === 'import'
      ? "WHEN deleted=0 AND expense_date=?5 AND amount=?6 AND category=?7 AND note=?8 THEN 'duplicate'"
      : '';
    const receipt = db.prepare(`INSERT OR IGNORE INTO expense_sync_operations
      (user_id,operation_id,request_hash,outcome,record_json)
      SELECT ?1,?3,?4,CASE WHEN last_operation=?3 THEN 'applied' ${duplicate} ELSE 'conflict' END,
        CASE WHEN id IS NOT NULL THEN ${snapshotSql} END
      FROM (SELECT 1) LEFT JOIN account_expenses ON user_id=?1 AND id=?2`);
    return [
      change,
      op.action === 'import'
        ? receipt.bind(owner, op.id, op.operationId, hashes[index], v!.date, v!.amount, v!.category, v!.note)
        : receipt.bind(owner, op.id, op.operationId, hashes[index]),
    ];
  });
  // Changes and receipts commit together, including when the client loses the response.
  const slots = operations.map(() => '?').join(',');
  const results = await db.batch([
    ...statements,
    db.prepare(`SELECT operation_id,request_hash,outcome,record_json FROM expense_sync_operations
      WHERE user_id=? AND operation_id IN (${slots})`).bind(owner, ...operations.map(op => op.operationId)),
  ]);
  const receipts = new Map((results.at(-1)!.results as Receipt[]).map(row => [row.operation_id, row]));
  return operations.map((op, index) => {
    const receipt = receipts.get(op.operationId);
    if (!receipt) throw new Error('Missing expense sync receipt');
    if (receipt.request_hash === hashes[index]) {
      return { operationId: op.operationId, outcome: receipt.outcome,
        record: receipt.record_json === null ? null : JSON.parse(receipt.record_json) };
    }
    return { operationId: op.operationId, outcome: 'operation-id-conflict', record: null };
  });
}

export async function handleExpenses(request: Request, db: D1Database, path: string, user: SessionUser): Promise<Response> {
  try {
    if (!['/api/expenses/sync', '/api/expenses/activate', '/api/expenses/operations'].includes(path)) {
      return reply({ error: 'APIが見つかりません' }, 404);
    }
    if (path.endsWith('/sync')) {
      if (request.method !== 'GET') return reply({ error: 'GETメソッドを使用してください' }, 405);
      const cursorText = new URL(request.url).searchParams.get('cursor') ?? '0';
      const cursor = Number(cursorText);
      if (!/^\d{1,16}$/.test(cursorText) || !Number.isSafeInteger(cursor)) return reply({ error: '同期位置が正しくありません' }, 400);
      const [active, high, page] = await db.batch([
        db.prepare('SELECT 1 FROM expense_sync_users WHERE user_id=?').bind(user.id),
        db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM expense_sync_operations WHERE user_id=? AND outcome='applied'").bind(user.id),
        db.prepare("SELECT seq,record_json FROM expense_sync_operations WHERE user_id=? AND outcome='applied' AND seq>? ORDER BY seq LIMIT ?")
          .bind(user.id, cursor, pageSize + 1),
      ]);
      const upper = Number((high.results[0] as { seq: number }).seq);
      if (cursor > upper) return reply({ error: '同期位置を確認できません', resetCursor: true }, 409);
      const rows = page.results as { seq: number; record_json: string }[];
      const hasMore = rows.length > pageSize;
      const values = rows.slice(0, pageSize);
      return reply({ ownerId: user.id, active: Boolean(active.results.length),
        records: values.map(row => JSON.parse(row.record_json)), cursor: hasMore ? values.at(-1)!.seq : upper, hasMore });
    }
    if (request.method !== 'POST') return reply({ error: 'POSTメソッドを使用してください' }, 405);
    if (!request.headers.get('origin') || !/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
      return reply({ error: 'DaySyncの画面から操作してください' }, 403);
    }
    let body: unknown;
    try { body = await readBody(request); }
    catch (error) {
      return reply({ error: 'リクエストの形式またはサイズを確認してください' }, error instanceof RangeError ? 413 : 400);
    }
    // The expected owner is an anti-race assertion, never a query scope.
    if (!object(body)) return reply({ error: '入力形式を確認してください' }, 400);
    if (body.ownerId !== user.id) return reply({ error: 'ログイン中のアカウントが変わりました' }, 403);
    if (path.endsWith('/activate')) {
      if (body.confirmed !== true) return reply({ error: 'クラウドに保存する前に確認してください' }, 400);
      await db.prepare('INSERT OR IGNORE INTO expense_sync_users VALUES (?,?)').bind(user.id, new Date().toISOString()).run();
      return reply({ ownerId: user.id, active: true });
    }
    if (!Array.isArray(body.operations) || body.operations.length < 1 || body.operations.length > maxOperations) {
      return reply({ error: '操作は1回につき1〜20件です' }, 400);
    }
    const operations: Operation[] = [];
    for (const raw of body.operations) {
      const op = operationInput(raw);
      if (!op || operations.some(other => other.id === op.id || other.operationId === op.operationId)) {
        return reply({ error: '操作の内容またはIDを確認してください' }, 400);
      }
      operations.push(op);
    }
    if (operations.some(op => op.action === 'import') && body.importConfirmed !== true) {
      return reply({ error: '取り込み内容を確認してください' }, 400);
    }
    if (!await db.prepare('SELECT 1 FROM expense_sync_users WHERE user_id=?').bind(user.id).first()) {
      return reply({ error: '先に家計簿のクラウド同期を開始してください' }, 409);
    }
    return reply({ ownerId: user.id, outcomes: await applyOperations(db, user.id, operations) });
  } catch {
    return reply({ error: '家計簿を同期できませんでした。端末内のデータを保持しています。' }, 500);
  }
}
