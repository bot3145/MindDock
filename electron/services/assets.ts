// 资产服务（M7，功能清单 5-3/8-3）：资产笔记 = Vault 内 MindDock/资产.md
// 数据形态：YAML front-matter（minddock: asset, assets: [...]）+ 任意正文。
// 写路径铁律：一切修改经 vault.updateNoteBodyUI / createNoteUI 先落 Vault 文件，再由映射层同步进库。
// 探活：node:net TCP connect（3s 超时），结果回写 lastStatus/lastCheck。
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import YAML from 'yaml';
import type { VaultService } from '../vault/vault';
import type { Asset, AssetLink, AssetCred, NavGroup } from '../../shared/types';

export const ASSET_NOTE_PATH = 'MindDock/资产.md';
export const NAV_NOTE_PATH = 'MindDock/导航.md';

const ASSET_NOTE_TEMPLATE = [
  '---',
  'minddock: asset',
  'assets: []',
  '---',
  '',
  '# 资产',
  '',
  '> 此文件上方的 YAML 数据块由资产卡维护，请勿手工改动字段结构；下方正文可自由书写。',
  '',
].join('\n');

const NAV_NOTE_TEMPLATE = [
  '---',
  'minddock: nav',
  'groups: []',
  '---',
  '',
  '# 导航',
  '',
  '> groups/links 由导航卡维护。',
  '',
].join('\n');

function splitFrontMatter(raw: string): { data: Record<string, unknown>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!m) return { data: {}, body: raw };
  try {
    const parsed = YAML.parse(m[1]);
    return { data: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}, body: m[2] ?? '' };
  } catch {
    return { data: {}, body: m[2] ?? raw };
  }
}

function composeFrontMatter(data: Record<string, unknown>, body: string): string {
  return `---\n${YAML.stringify(data).trimEnd()}\n---\n${body.startsWith('\n') || body === '' ? body : '\n' + body}`;
}

function ensureNote(vault: VaultService, relPath: string, template: string): string {
  try {
    return vault.readNoteBody(relPath);
  } catch {
    // 惰性创建（同步写；后续由 watcher 对账进库）
    void vault
      .createNoteUI(relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '', relPath.slice(relPath.lastIndexOf('/') + 1).replace(/\.md$/, ''), template)
      .catch(() => undefined);
    return template;
  }
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? fallback : String(v);
}

function parseAsset(raw: unknown): Asset {
  const o = (raw ?? {}) as Record<string, unknown>;
  const links: AssetLink[] = Array.isArray(o.links)
    ? (o.links as Record<string, unknown>[]).map((l) => ({ label: str(l?.label), url: str(l?.url) }))
    : [];
  const credentials: AssetCred[] = Array.isArray(o.credentials)
    ? (o.credentials as Record<string, unknown>[]).map((c) => ({
        id: str(c?.id),
        type: str(c?.type, 'password'),
        label: str(c?.label),
        username: str(c?.username),
        secret: str(c?.secret) || undefined,
        expires: str(c?.expires) || undefined,
      }))
    : [];
  return {
    id: str(o.id) || randomUUID().slice(0, 6),
    name: str(o.name),
    host: str(o.host),
    port: str(o.port),
    grp: str(o.grp),
    project: str(o.project),
    note: str(o.note),
    links,
    credentials,
    lastStatus: str(o.lastStatus, 'unknown'),
    lastCheck: str(o.lastCheck),
  };
}

/** 读取资产列表（不存在惰性创建） */
export function assetsList(vault: VaultService): Asset[] {
  const raw = ensureNote(vault, ASSET_NOTE_PATH, ASSET_NOTE_TEMPLATE);
  const { data } = splitFrontMatter(raw);
  const arr = Array.isArray(data.assets) ? (data.assets as unknown[]) : [];
  return arr.map(parseAsset);
}

async function writeAssets(vault: VaultService, assets: Asset[]): Promise<void> {
  const raw = vault.readNoteBody(ASSET_NOTE_PATH);
  const { data, body } = splitFrontMatter(raw);
  data.minddock = 'asset';
  data.assets = assets as unknown as Record<string, unknown>[];
  await vault.updateNoteBodyUI(ASSET_NOTE_PATH, composeFrontMatter(data, body));
}

/** 新增或更新（按 id 匹配） */
export async function assetSave(vault: VaultService, asset: Asset): Promise<Asset[]> {
  ensureNote(vault, ASSET_NOTE_PATH, ASSET_NOTE_TEMPLATE);
  const assets = assetsList(vault);
  const i = assets.findIndex((a) => a.id === asset.id);
  const next: Asset = { ...asset, id: asset.id || randomUUID().slice(0, 6) };
  if (i >= 0) assets[i] = next;
  else assets.push(next);
  await writeAssets(vault, assets);
  return assets;
}

export async function assetDelete(vault: VaultService, id: string): Promise<Asset[]> {
  const raw = vault.readNoteBody(ASSET_NOTE_PATH);
  const { data, body } = splitFrontMatter(raw);
  const arr = Array.isArray(data.assets) ? (data.assets as unknown[]).map(parseAsset) : [];
  const next = arr.filter((a) => a.id !== id);
  data.assets = next as unknown as Record<string, unknown>[];
  await vault.updateNoteBodyUI(ASSET_NOTE_PATH, composeFrontMatter(data, body));
  return next;
}

/** TCP 探活（3s 超时）→ 回写 lastStatus/lastCheck */
export async function assetCheck(vault: VaultService, id: string): Promise<{ status: string; lastCheck: string }> {
  const assets = assetsList(vault);
  const a = assets.find((x) => x.id === id);
  if (!a) throw new Error('资产不存在');
  const status = a.host ? await tcpProbe(a.host, Number(a.port) || 80, 3000) : 'down';
  const lastCheck = new Date().toISOString();
  a.lastStatus = status;
  a.lastCheck = lastCheck;
  const i = assets.findIndex((x) => x.id === id);
  if (i >= 0) assets[i] = a;
  await writeAssets(vault, assets);
  return { status, lastCheck };
}

export function tcpProbe(host: string, port: number, timeoutMs = 3000): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: string) => {
      if (settled) return;
      settled = true;
      try {
        s.destroy();
      } catch {
        // 忽略
      }
      resolve(r);
    };
    const s = net.connect({ host, port });
    s.setTimeout(timeoutMs);
    s.on('connect', () => finish('up'));
    s.on('timeout', () => finish('down'));
    s.on('error', () => finish('down'));
  });
}

// —— 导航卡数据（MindDock/导航.md）——
export function navGroups(vault: VaultService): NavGroup[] {
  const raw = ensureNote(vault, NAV_NOTE_PATH, NAV_NOTE_TEMPLATE);
  const { data } = splitFrontMatter(raw);
  const arr = Array.isArray(data.groups) ? (data.groups as Record<string, unknown>[]) : [];
  return arr.map((g) => ({
    title: str(g?.title, '未分组'),
    links: Array.isArray(g?.links)
      ? (g.links as Record<string, unknown>[]).map((l) => ({ label: str(l?.label), url: str(l?.url) }))
      : [],
  }));
}
