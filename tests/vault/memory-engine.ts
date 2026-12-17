import { sha256Hex } from '../../electron/vault/cas';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EnginePort } from "../../electron/vault/vault";
import type { EngineSnapshot } from "../../electron/vault/mapper";
// 内存引擎（模拟 @joplin/lib 条目模型）——测试共用
export class MemoryEngine implements EnginePort {
  getClientId(): string {
    return 'memory-engine-fixed';
  }
  folders = new Map<string, { id: string; parentId: string | null; title: string; trashed: boolean }>();
  notes = new Map<string, { id: string; parentId: string | null; title: string; body: string; trashed: boolean }>();
  resources = new Map<string, { id: string; title: string; mime: string; trashed: boolean; data: Buffer | null }>();
  private n = 0;
  private id() {
    return Array.from({ length: 30 }, (_, i) => (((this.n * 7 + i * 13 + 1) % 16)).toString(16)).join('') + String(this.n++).padStart(2, '0');
  }
  /** 模拟「同步到达」的附件：引擎里已有条目与数据、本地还没有文件 */
  async createResource(title: string, mime: string, data: Buffer): Promise<string> {
    const id = this.id();
    this.resources.set(id, { id, title, mime, trashed: false, data });
    return id;
  }
  /** 模拟「只有登记信息、没有数据文件」的附件（如 Dock 图标、尚未下载的资源） */
  async createResourceMetaOnly(title: string, mime: string): Promise<string> {
    const id = this.id();
    this.resources.set(id, { id, title, mime, trashed: false, data: null });
    return id;
  }

  async snapshot(): Promise<EngineSnapshot> {
    return {
      folders: [...this.folders.values()].filter((f) => !f.trashed).map((f) => ({ id: f.id, parentId: f.parentId ?? '', title: f.title })),
      notes: [...this.notes.values()].filter((x) => !x.trashed).map((x) => ({ id: x.id, parentId: x.parentId ?? '', title: x.title, body: x.body })),
      resources: [...this.resources.values()].filter((r) => !r.trashed).map((r) => ({
        id: r.id, title: r.title, mime: r.mime, blobHash: r.data ? sha256Hex(r.data) : undefined, hasBlob: r.data !== null,
      })),
    };
  }
  async createFolder(parentId: string | null, title: string): Promise<string> {
    const id = this.id();
    this.folders.set(id, { id, parentId, title, trashed: false });
    return id;
  }
  async renameFolder(id: string, title: string): Promise<void> {
    const f = this.folders.get(id)!;
    f.title = title;
  }
  async trashFolder(id: string): Promise<void> {
    this.folders.get(id)!.trashed = true;
    // 级联
    for (const f of this.folders.values()) if (f.parentId === id) f.trashed = true;
    for (const n of this.notes.values()) if (n.parentId === id) n.trashed = true;
  }
  async createNote(parentId: string | null, title: string, body: string): Promise<string> {
    const id = this.id();
    this.notes.set(id, { id, parentId, title, body, trashed: false });
    return id;
  }
  async updateNote(id: string, patch: { title?: string; body?: string; parentId?: string }): Promise<void> {
    const n = this.notes.get(id)!;
    if (patch.title !== undefined) n.title = patch.title;
    if (patch.body !== undefined) n.body = patch.body;
    if (patch.parentId !== undefined) n.parentId = patch.parentId;
  }
  async trashNote(id: string): Promise<void> {
    this.notes.get(id)!.trashed = true;
  }
  async ensureResource(absPath: string, id: string | null, title: string, mime: string): Promise<string> {
    if (id && this.resources.has(id)) {
      const r = this.resources.get(id)!;
      r.data = fs.readFileSync(absPath);
      r.title = title;
      return id;
    }
    const newId = this.id();
    this.resources.set(newId, { id: newId, title, mime, trashed: false, data: fs.readFileSync(absPath) });
    return newId;
  }
  async renameResource(id: string, title: string): Promise<void> {
    this.resources.get(id)!.title = title;
  }
  async deleteResource(id: string): Promise<void> {
    this.resources.get(id)!.trashed = true;
  }
  async resourceAbsPath(id: string): Promise<string | null> {
    const r = this.resources.get(id);
    if (!r || r.trashed) return null;
    // 引擎「资源目录」里的 blob：落到系统临时目录（Vault 之外），执行器据此把文件写进 Vault
    const p = path.join(os.tmpdir(), `mdk-mem-res-${id}`);
    const data = r.data;
    if (!data) throw new Error(`memory resource ${id} has no blob`);
    fs.writeFileSync(p, data);
    return p;
  }
}


