CREATE TABLE expense_sync_users (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  activated_at TEXT NOT NULL
);

CREATE TABLE account_expenses (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  expense_date TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount BETWEEN 1 AND 1000000000),
  category TEXT NOT NULL,
  note TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  last_operation TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);

-- Atomic write receipts also serve as the ordered delta feed. Keep tombstones
-- and receipts while offline clients can still retry or re-import.
CREATE TABLE expense_sync_operations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'duplicate', 'conflict')),
  record_json TEXT,
  UNIQUE (user_id, operation_id)
);

CREATE INDEX expense_sync_user_cursor ON expense_sync_operations (user_id, seq) WHERE outcome='applied';
