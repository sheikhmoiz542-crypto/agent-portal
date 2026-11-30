#!/bin/bash
# Shift Desk verified database backup.
# Uses the SQLite backup API (safe while the portal is running, including WAL),
# verifies integrity, and keeps 30 days of backups.
set -euo pipefail

APP_DIR="${SHIFT_DESK_DIR:-$HOME/agent-portal}"
BACKUP_DIR="${SHIFT_DESK_BACKUP_DIR:-$HOME/shift-desk-backups}"
DB_PATH="${SHIFT_DESK_DB:-$APP_DIR/database.db}"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
OUT="$BACKUP_DIR/shift-desk-$STAMP.db"

mkdir -p "$BACKUP_DIR"

python3 - "$DB_PATH" "$OUT" <<'PY'
import sqlite3, sys
src_path, out_path = sys.argv[1], sys.argv[2]
src = sqlite3.connect(f"file:{src_path}?mode=ro", uri=True)
dst = sqlite3.connect(out_path)
src.backup(dst)
result = dst.execute("PRAGMA integrity_check").fetchone()
users = dst.execute("SELECT COUNT(*) FROM users").fetchone()[0]
links = dst.execute("SELECT COUNT(*) FROM links").fetchone()[0]
dst.close(); src.close()
if not result or result[0] != "ok":
    raise SystemExit(f"integrity check failed: {result}")
print(f"backup ok: {out_path} users={users} links={links}")
PY

# Retention: keep the newest 30 daily backups.
find "$BACKUP_DIR" -name 'shift-desk-*.db' -type f -mtime +30 -delete
