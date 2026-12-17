// VaultService 的真实引擎端口：把 @joplin/lib 条目模型适配成 EnginePort 接口
// 快照排除项（ADR-4 红线）：回收站条目 + 加密笔记本子树（保险库）不出现在 Vault 流程
import * as FolderNS from '@joplin/lib/models/Folder';
const Folder = d(FolderNS);
import * as NoteNS from '@joplin/lib/models/Note';
const Note = d(NoteNS);
import * as ResourceNS from '@joplin/lib/models/Resource';
const Resource = d(ResourceNS);
import * as SettingNS from '@joplin/lib/models/Setting';
const Setting = d(SettingNS);
import { FolderEntity, NoteEntity, ResourceEntity } from '@joplin/lib/services/database/types';
import { engine } from './engine';
import { d } from './interop';
import * as getTrashFolderIdNS from '@joplin/lib/services/trash/getTrashFolderId';
const getTrashFolderId = d(getTrashFolderIdNS);
import type { EnginePort } from '../vault/vault';
import type { EngineSnapshot, EngineFolder, EngineNote, EngineResource } from '../vault/mapper';
import { sha256Hex } from '../vault/cas';

// 附件数据文件的哈希缓存（key = 路径|大小|修改时间）：每轮对账都生成快照，没变的文件不重读
const blobHashCache = new Map<string, { key: string; hash: string }>();

async function folderSubtreeIds(rootId: string): Promise<Set<string>> {
  const folders = (await Folder.all()) as FolderEntity[];
  const byParent = new Map<string, FolderEntity[]>();
  for (const f of folders) {
    const p = f.parent_id ?? '';
    if (!byParent.has(p)) byParent.set(p, []);
    byParent.get(p)!.push(f);
  }
  const out = new Set<string>();
  const walk = (id: string) => {
    out.add(id);
    for (const c of byParent.get(id) ?? []) walk(String(c.id ?? ''));
  };
  walk(rootId);
  return out;
}

export class EngineVaultPort implements EnginePort {
  getClientId(): string {
    return engine.getClientId();
  }
  private excludedFolderIds_: Set<string> | null = null;

  /** 保险库等加密笔记本及其子树（ADR-4：跳过索引与 AI 上下文，不出 Vault） */
  private async excludedFolderIds(): Promise<Set<string>> {
    const folders = (await Folder.all()) as (FolderEntity & { master_key_id?: string })[];
    const excluded = new Set<string>();
    for (const f of folders) {
      if (f.master_key_id && f.id) {
        const sub = await folderSubtreeIds(f.id);
        for (const id of sub) excluded.add(id);
      }
    }
    return excluded;
  }

  async snapshot(): Promise<EngineSnapshot> {
    const excluded = await this.excludedFolderIds();
    const trashId = getTrashFolderId();
    // 已进回收站（deleted_time > 0）的文件夹必须剔除：否则 map 行删除后，
    // mapper 把它们当「引擎新目录」→ mkdirFromEngine 把目录原样重建回 Vault（删除复活）
    const foldersAll = (await Folder.all()) as (FolderEntity & { master_key_id?: string; deleted_time?: number })[];
    const trashedFolders = new Set<string>();
    for (const f of foldersAll) {
      if (f.id && f.deleted_time && f.deleted_time > 0) trashedFolders.add(String(f.id));
    }
    const folders: EngineFolder[] = [];
    for (const f of foldersAll) {
      if (!f.id || f.id === trashId) continue;
      if (trashedFolders.has(String(f.id))) continue;
      if (excluded.has(f.id)) continue;
      const parentId = String(f.parent_id ?? '');
      if (parentId && (parentId === trashId || excluded.has(parentId) || trashedFolders.has(parentId))) continue;
      folders.push({ id: String(f.id ?? ''), parentId, title: String(f.title ?? '') });
    }

    const notes: EngineNote[] = [];
    const notesAll = (await Note.all({ includeConflicts: false })) as NoteEntity[];
    for (const n of notesAll) {
      if (n.deleted_time && n.deleted_time > 0) continue;
      const parentId = String(n.parent_id ?? '');
      if (parentId === trashId || excluded.has(parentId) || trashedFolders.has(parentId)) continue;
      notes.push({ id: String(n.id ?? ''), parentId, title: String(n.title ?? ''), body: String(n.body ?? '') });
    }

    const resources: EngineResource[] = [];
    const resourcesAll = (await Resource.all()) as (ResourceEntity & { title: string })[];
    for (const r of resourcesAll) {
      const blobPath = Resource.fullPath(r);
      let blobHash: string | undefined;
      let hasBlob = false;
      try {
        const fs = await import('node:fs');
        // 哈希按「路径 + 大小 + 修改时间」缓存：每轮对账都要生成快照，附件多时全量重读会把 CPU 吃满
        const st = fs.statSync(blobPath);
        hasBlob = true;
        const key = `${blobPath}|${st.size}|${Math.trunc(st.mtimeMs)}`;
        const cached = blobHashCache.get(blobPath);
        if (cached && cached.key === key) {
          blobHash = cached.hash;
        } else {
          blobHash = sha256Hex(fs.readFileSync(blobPath));
          blobHashCache.set(blobPath, { key, hash: blobHash });
        }
      } catch {
        blobHash = undefined;
        hasBlob = false;
      }
      resources.push({ id: String(r.id ?? ''), title: String(r.title ?? r.filename ?? r.id ?? ''), mime: String(r.mime ?? ''), blobHash, hasBlob });
    }

    return { folders, notes, resources };
  }

  async createFolder(parentId: string | null, title: string): Promise<string> {
    return engine.createFolder(title, parentId);
  }

  async renameFolder(id: string, title: string): Promise<void> {
    await engine.renameFolder(id, title);
  }

  async trashFolder(id: string): Promise<void> {
    await engine.trashFolder(id);
  }

  async createNote(parentId: string | null, title: string, body: string): Promise<string> {
    return engine.createNote(title, parentId, body);
  }

  async updateNote(id: string, patch: { title?: string; body?: string; parentId?: string }): Promise<void> {
    await engine.updateNote(id, patch);
  }

  async trashNote(id: string): Promise<void> {
    await engine.trashNote(id);
  }

  async ensureResource(absPath: string, id: string | null, title: string, mime: string): Promise<string> {
    return engine.ensureResource(absPath, id, title, mime);
  }

  async renameResource(id: string, title: string): Promise<void> {
    await engine.renameResource(id, title);
  }

  async deleteResource(id: string): Promise<void> {
    await engine.deleteResource(id);
  }

  async resourceAbsPath(id: string): Promise<string | null> {
    return engine.resourceAbsPath(id);
  }
}
