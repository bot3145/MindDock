// Vault 索引库（ADR-7 细则 2）：SQLite 只做索引/映射/CAS，可随时从 Vault 重建。
// 后端：优先 node:sqlite（零原生依赖）；不可用则回退 better-sqlite3。
// 表：
//   map    — 路径⇄条目 id 映射（kind: folder|note|resource），orig_path 存净化前原名
//   cas    — 内容哈希表（rel_path, hash, size, mtime），判定双向「谁改了谁」
//   kv     — 应用级键值（Vault 路径、卡片布局、同步配置缓存等）
//   ext_md — 外部散落 MD 本地索引（8-6，默认关），ext_fts 为其 FTS5 全文表
import path from 'node:path';
import { requireLocal } from '../engine/localRequire';

const require_ = requireLocal;

export interface SqliteBackend {
  exec(sql: string): void;
  prepare(sql: string): { get(...p: unknown[]): unknown; all(...p: unknown[]): unknown[]; run(...p: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint } };
  close(): void;
}

function openBackend(file: string): SqliteBackend {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DatabaseSync } = require_('node:sqlite');
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL;');
    return {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => ({
        get: (...p) => db.prepare(sql).get(...p),
        all: (...p) => db.prepare(sql).all(...p),
        run: (...p) => db.prepare(sql).run(...p),
      }),
      close: () => db.close(),
    };
  } catch {
    const Database = require_('better-sqlite3');
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    return {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => ({
        get: (...p) => db.prepare(sql).get(...p),
        all: (...p) => db.prepare(sql).all(...p),
        run: (...p) => db.prepare(sql).run(...p),
      }),
      close: () => db.close(),
    };
  }
}

export interface MapRow {
  id: string;
  kind: 'folder' | 'note' | 'resource';
  relPath: string;
  origPath: string | null;
}

export interface CasRow {
  relPath: string;
  id: string;
  hash: string;
  ehash: string | null; // 引擎体哈希（入库时的引擎 body），三方比对用
  size: number;
  mtime: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS map (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  rel_path TEXT UNIQUE NOT NULL,
  orig_path TEXT
);
CREATE INDEX IF NOT EXISTS idx_map_kind ON map(kind);
CREATE TABLE IF NOT EXISTS cas (
  rel_path TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  hash TEXT NOT NULL,
  ehash TEXT,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS ext_md (
  rel_path TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  mtime INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS ext_fts USING fts5(path UNINDEXED, title, body);
CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(path UNINDEXED, hash UNINDEXED, title, body);
`;

export function ftsQueryEscape(q: string): string {
  const terms = q.trim().split(/\s+/u).filter(Boolean).map((t) => `"${t.replace(/"/g, '""')}"`);
  return terms.join(' ');
}

export class VaultIndex {
  private db: SqliteBackend | null = null;
  filePath = '';

  open(file: string): void {
    this.filePath = file;
    this.db = openBackend(file);
    this.db.exec(SCHEMA);
    // 旧索引库迁移：补 ehash 列
    const cols = this.db.prepare('PRAGMA table_info(cas)').all() as any[];
    if (!cols.some((c) => c.name === 'ehash')) {
      this.db.exec('ALTER TABLE cas ADD COLUMN ehash TEXT');
    }
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  get isOpen(): boolean {
    return this.db !== null;
  }

  private q(sql: string) {
    if (!this.db) throw new Error('VaultIndex not open');
    return this.db.prepare(sql);
  }

  // —— map ——
  getMapByPath(relPath: string): MapRow | null {
    const r = this.q('SELECT id, kind, rel_path, orig_path FROM map WHERE rel_path = ?').get(relPath) as any;
    return r ? { id: r.id, kind: r.kind, relPath: r.rel_path, origPath: r.orig_path } : null;
  }

  getMapById(id: string): MapRow | null {
    const r = this.q('SELECT id, kind, rel_path, orig_path FROM map WHERE id = ?').get(id) as any;
    return r ? { id: r.id, kind: r.kind, relPath: r.rel_path, origPath: r.orig_path } : null;
  }

  getMapByPrefix(prefix: string): MapRow[] {
    const rows = this.q("SELECT id, kind, rel_path, orig_path FROM map WHERE rel_path LIKE ? ESCAPE '\\'").all(likeEscape(prefix) + '%') as any[];
    return rows.map((r) => ({ id: r.id, kind: r.kind, relPath: r.rel_path, origPath: r.orig_path }));
  }

  upsertMap(row: MapRow): void {
    this.q(
      'INSERT INTO map (id, kind, rel_path, orig_path) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, rel_path = excluded.rel_path, orig_path = excluded.orig_path'
    ).run(row.id, row.kind, row.relPath, row.origPath);
  }

  deleteMapById(id: string): void {
    this.q('DELETE FROM map WHERE id = ?').run(id);
  }

  deleteMapByPath(relPath: string): void {
    this.q('DELETE FROM map WHERE rel_path = ?').run(relPath);
  }

  // 目录重命名时级联更新子路径（按路径前缀）
  renamePathPrefix(oldPrefix: string, newPrefix: string): number {
    const rows = this.getMapByPrefix(oldPrefix === '' ? '' : oldPrefix);
    let n = 0;
    for (const row of rows) {
      const newPath = row.relPath === oldPrefix
        ? newPrefix
        : newPrefix + row.relPath.slice(oldPrefix.length);
      this.q('UPDATE map SET rel_path = ? WHERE id = ?').run(newPath, row.id);
      this.q('UPDATE cas SET rel_path = ? WHERE rel_path = ?').run(newPath, row.relPath);
      n++;
    }
    return n;
  }

  listMap(kind?: string): MapRow[] {
    const rows = kind
      ? (this.q('SELECT id, kind, rel_path, orig_path FROM map WHERE kind = ?').all(kind) as any[])
      : (this.q('SELECT id, kind, rel_path, orig_path FROM map').all() as any[]);
    return rows.map((r) => ({ id: r.id, kind: r.kind, relPath: r.rel_path, origPath: r.orig_path }));
  }

  // —— cas ——
  getCas(relPath: string): CasRow | null {
    const r = this.q('SELECT rel_path, id, hash, ehash, size, mtime FROM cas WHERE rel_path = ?').get(relPath) as any;
    return r ? { relPath: r.rel_path, id: r.id, hash: r.hash, ehash: r.ehash ?? null, size: r.size, mtime: r.mtime } : null;
  }

  setCas(row: CasRow): void {
    this.q(
      'INSERT INTO cas (rel_path, id, hash, ehash, size, mtime) VALUES (?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(rel_path) DO UPDATE SET id = excluded.id, hash = excluded.hash, ehash = excluded.ehash, size = excluded.size, mtime = excluded.mtime'
    ).run(row.relPath, row.id, row.hash, row.ehash, row.size, row.mtime);
  }

  deleteCas(relPath: string): void {
    this.q('DELETE FROM cas WHERE rel_path = ?').run(relPath);
  }

  listCas(): CasRow[] {
    const rows = this.q('SELECT rel_path, id, hash, ehash, size, mtime FROM cas').all() as any[];
    return rows.map((r) => ({ relPath: r.rel_path, id: r.id, hash: r.hash, ehash: r.ehash ?? null, size: r.size, mtime: r.mtime }));
  }

  // —— kv ——
  kvGet(key: string): string | null {
    const r = this.q('SELECT value FROM kv WHERE key = ?').get(key) as any;
    return r ? r.value : null;
  }

  kvSet(key: string, value: string): void {
    this.q('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  kvDelete(key: string): void {
    this.q('DELETE FROM kv WHERE key = ?').run(key);
  }

  // —— 外部 MD 索引（8-6）——
  upsertExtMd(row: { relPath: string; hash: string; title: string; body: string; mtime: number }): void {
    this.q(
      'INSERT INTO ext_md (rel_path, hash, title, body, mtime) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(rel_path) DO UPDATE SET hash = excluded.hash, title = excluded.title, body = excluded.body, mtime = excluded.mtime'
    ).run(row.relPath, row.hash, row.title, row.body, row.mtime);
    this.q('DELETE FROM ext_fts WHERE path = ?').run(row.relPath);
    this.q('INSERT INTO ext_fts (path, title, body) VALUES (?, ?, ?)').run(row.relPath, row.title, row.body);
  }

  deleteExtMd(relPath: string): void {
    this.q('DELETE FROM ext_md WHERE rel_path = ?').run(relPath);
    this.q('DELETE FROM ext_fts WHERE path = ?').run(relPath);
  }

  listExtMd(): { relPath: string; hash: string; title: string; mtime: number }[] {
    const rows = this.q('SELECT rel_path, hash, title, mtime FROM ext_md').all() as any[];
    return rows.map((r) => ({ relPath: r.rel_path, hash: r.hash, title: r.title, mtime: r.mtime }));
  }

  searchExtMd(query: string, limit = 50): { relPath: string; title: string; snippet: string }[] {
    const esc = ftsQueryEscape(query);
    if (!esc) return [];
    const rows = this.q(
      "SELECT path, title, snippet(ext_fts, 2, '​', '​', '…', 12) AS snippet FROM ext_fts WHERE ext_fts MATCH ? LIMIT ?"
    ).all(esc, limit) as any[];
    return rows.map((r) => ({ relPath: r.path, title: r.title, snippet: r.snippet }));
  }

  // —— Vault 笔记 FTS（fs 明文形态检索，M3 全文搜索）——
  upsertNoteFts(relPath: string, hash: string, title: string, body: string): void {
    this.q('DELETE FROM notes_fts WHERE path = ?').run(relPath);
    this.q('INSERT INTO notes_fts (path, hash, title, body) VALUES (?, ?, ?, ?)').run(relPath, hash, title, body);
  }

  hasNoteFts(relPath: string, hash: string): boolean {
    const r = this.q('SELECT 1 AS x FROM notes_fts WHERE path = ? AND hash = ?').get(relPath, hash) as any;
    return !!r;
  }

  deleteNoteFts(relPath: string): void {
    this.q('DELETE FROM notes_fts WHERE path = ?').run(relPath);
  }

  renameNoteFts(oldPath: string, newPath: string, hash: string, title: string, body: string): void {
    this.deleteNoteFts(oldPath);
    this.upsertNoteFts(newPath, hash, title, body);
  }

  searchNotes(query: string, limit = 50): { relPath: string; title: string; snippet: string }[] {
    const esc = ftsQueryEscape(query);
    if (!esc) return [];
    const rows = this.q(
      "SELECT path, title, snippet(notes_fts, 3, '​', '​', '…', 12) AS snippet FROM notes_fts WHERE notes_fts MATCH ? ORDER BY rank LIMIT ?"
    ).all(esc, limit) as any[];
    return rows.map((r) => ({ relPath: r.path, title: r.title, snippet: r.snippet }));
  }

  metaGet(key: string): string | null {
    const r = this.q('SELECT value FROM meta WHERE key = ?').get(key) as any;
    return r ? r.value : null;
  }

  metaSet(key: string, value: string): void {
    this.q('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  wipe(): void {
    // 索引重建入口：清空全部映射与哈希（Vault 文件不动）
    this.db!.exec('DELETE FROM map; DELETE FROM cas; DELETE FROM ext_md; DELETE FROM ext_fts; DELETE FROM notes_fts;');
  }
}

export function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (c) => '\\' + c);
}

export function joinPath(...parts: string[]): string {
  const p = path.posix.join(...parts);
  return p === '.' ? '' : p;
}
