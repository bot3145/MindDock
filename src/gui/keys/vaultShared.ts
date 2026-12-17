// 保险库 / 凭据：界面侧共用的小工具（与主进程 services/vaultStore 的数据结构对应）
import { api, type VaultEntryT } from '../../ipc';

export { ENTRY_KINDS, accountOf, hostOf, inferKind, isEncEnvelope, kindDef, linkify, linkOf, linksOf, normalizeLegacyEntry, parseLegacyCred, urlOfField, urlsIn, type EntryKindDef, type EntryLink } from '../../../shared/vaultKinds';

/** 笔记本树里保险库节点的路径（虚拟路径，不对应磁盘上的笔记库文件） */
export const VAULT_REL = '保险库';
export const DEFAULT_GROUP = '未分组';

export const vaultEntryRel = (id: string): string => `${VAULT_REL}/${id}`;
export const isVaultPath = (rel: string): boolean => rel === VAULT_REL || rel.startsWith(VAULT_REL + '/');
export const vaultIdOf = (rel: string): string | null => (rel.startsWith(VAULT_REL + '/') ? rel.slice(VAULT_REL.length + 1) : null);

/** 目录树里保险库文件的虚拟路径：保险库/f/<相对路径>（相对路径 = "a.md.enc" 或 "分组/a.md.enc"，与磁盘布局一致） */
export const VAULT_FILE_PREFIX = `${VAULT_REL}/f/`;
export const vaultFileRel = (file: string): string => `${VAULT_FILE_PREFIX}${file}`;
export const vaultFileOf = (rel: string): string | null => (rel.startsWith(VAULT_FILE_PREFIX) ? rel.slice(VAULT_FILE_PREFIX.length) : null);

/** 目录树里保险库分组文件夹的虚拟路径：保险库/g/<分组名>（分组 = 磁盘上的子文件夹） */
export const VAULT_GROUP_PREFIX = `${VAULT_REL}/g/`;
export const vaultGroupRel = (group: string): string => `${VAULT_GROUP_PREFIX}${group}`;
export const vaultGroupOf = (rel: string): string | null => (rel.startsWith(VAULT_GROUP_PREFIX) ? rel.slice(VAULT_GROUP_PREFIX.length) : null);

/** 目录树里某个路径对应保险库的哪个分组：保险库 本身 / 分组文件夹 → 分组名（'' = 未分组）；不是保险库路径返回 undefined */
export function vaultDropGroupOf(rel: string): string | undefined {
  if (rel === VAULT_REL) return '';
  return vaultGroupOf(rel) ?? undefined;
}

/** 凭据里的「主密码」：第一个有值的敏感字段 */
export function primarySecret(e: Pick<VaultEntryT, 'fields'>): VaultEntryT['fields'][number] | undefined {
  return e.fields.find((f) => f.secret && f.v);
}

export function maskSecret(v: string): string {
  if (!v) return '';
  return v.length <= 4 ? '••••' : `${v.slice(0, 2)}${'•'.repeat(Math.min(10, Math.max(4, v.length - 4)))}${v.slice(-1)}`;
}

/** 列表里一律整段打码（不露首尾字符） */
export const MASK = '••••••••';

export const copyToClipboard = (text: string) => api.clipboard(text);
