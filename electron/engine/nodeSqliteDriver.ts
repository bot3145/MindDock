// @joplin/lib DatabaseDriver 实现（node:sqlite 后端，零原生依赖）
// lib 的 Database 包装层只调用：open/close/selectOne/selectAll/exec/sqliteErrorToJsError
// 注意：经 createRequire 加载 node:sqlite（vite/vitest 的 ESM 解析器不识别该内建模块）
import { requireLocal } from './localRequire';

const require_ = requireLocal;
const DatabaseSync = require_('node:sqlite').DatabaseSync as new (file: string) => {
  exec(sql: string): void;
  prepare(sql: string): { get(...p: unknown[]): unknown; all(...p: unknown[]): unknown[]; run(...p: unknown[]): unknown };
  close(): void;
};

export class DatabaseDriverNodeSqlite {
  private db_: InstanceType<typeof DatabaseSync> | null = null;

  async open(options: { name: string }): Promise<void> {
    this.db_ = new DatabaseSync(options.name);
    this.db_.exec('PRAGMA journal_mode = WAL;');
    this.db_.exec('PRAGMA foreign_keys = ON;');
  }

  async close(): Promise<void> {
    this.db_?.close();
    this.db_ = null;
  }

  async deleteDatabase(options: { name: string }): Promise<void> {
    try {
      const fs = await import('node:fs');
      fs.unlinkSync(options.name);
    } catch {
      // 不存在则忽略
    }
  }

  sqliteErrorToJsError(error: Error, sql: string = '', params: unknown = null): Error {
    const msg = [String(error), sql, JSON.stringify(params)].join(' : ');
    const output: Error & { code?: string } = new Error(msg);
    if ((error as { code?: string }).code) output.code = (error as { code?: string }).code;
    return output;
  }

  async selectOne(sql: string, params?: (string | number | boolean | null)[]): Promise<unknown> {
    if (!this.db_) return undefined; // 库已关闭（后台定时器残余调用），静默忽略
    return this.db_.prepare(sql).get(...(params ?? []));
  }

  async selectAll(sql: string, params?: (string | number | boolean | null)[]): Promise<unknown> {
    if (!this.db_) return [];
    return this.db_.prepare(sql).all(...(params ?? []));
  }

  async exec(sql: string, params?: (string | number | boolean | null)[]): Promise<void> {
    if (!this.db_) return;
    if (params && params.length > 0) {
      this.db_.prepare(sql).run(...params);
    } else {
      this.db_.exec(sql);
    }
  }
}

export default DatabaseDriverNodeSqlite;
