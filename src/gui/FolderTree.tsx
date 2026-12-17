// 笔记本树（Obsidian 式）：顶部新建按钮 / 目录+文件同树展示 / 右键菜单（重命名·删除·资源管理器）/ 拖拽移动
// 液态玻璃选中胶囊（提示词 1）；一切编辑操作走 App 传回的回调（先落 Vault 文件铁律）
// 笔记的附件层级（<笔记名>.assets 文件夹）不单独占一行：显示在它的笔记下方，点笔记前的小箭头展开
import React, { useRef, useState } from 'react';
import { isTextEntry, type DirEntry } from '../ipc';
import { ASSETS_SUFFIX, isAssetsDirName } from '../../shared/assets';
import { SlideCapsule } from './motion';

type EntryKind = 'folder' | 'note' | 'file';

interface Props {
  entries: DirEntry[];
  tree: Record<string, DirEntry[]>;
  expanded: Set<string>;
  currentDir: string;
  onOpenDir: (rel: string) => void;
  /** 只展开/收起某一行（不切换当前目录）：用于笔记下方的附件层级 */
  onToggleExpand: (rel: string) => void;
  onOpenNote: (rel: string) => void;
  onOpenFile: (rel: string) => void;
  onNewNote: () => void;
  onNewFolder: () => void;
  onRenameEntry: (rel: string, kind: EntryKind) => void;
  onDeleteEntry: (rel: string, kind: EntryKind) => void;
  onMoveEntry: (rel: string, newParentRel: string) => void;
  /** 从系统（资源管理器等）把文件拖到树的某一行上：进该行对应的文件夹；是保险库 / 分组文件夹则加密入库 */
  onDropFiles: (rel: string, files: File[]) => void;
  /** 右键「粘贴文件到这里」：把剪贴板里的文件放进该行对应的文件夹（保险库 / 分组文件夹 = 加密入库） */
  onPasteFiles: (rel: string) => void;
  onReveal: (rel: string) => void;
  toast: (m: string) => void;
  privateList: string[];
  isLocked: (rel: string) => boolean;
  onTogglePrivate: (rel: string, on: boolean) => void;
  /** 保险库（凭据加密存储）在树里的虚拟路径；该节点及其条目不属于笔记库：不重命名、不删除；文件可在保险库分组之间拖动。
   *  保险库里的文件（保险库/f/…）点击即直接在右侧编辑器里查看 / 修改（内容走主进程加解密） */
  vaultRel: string;
  boxUnlocked: boolean;
  onOpenVaultPanel: () => void;
  /** 在凭据面板里查看某个保险库文件（文件相对路径，不含 保险库/f/ 前缀） */
  onOpenVaultFile: (file: string) => void;
  /** 在保险库节点 / 分组文件夹里新建一份凭据文档（加密入库），rel = 该文件夹的虚拟路径 */
  onNewVaultDoc: (rel: string) => void;
  onLockVault: () => void;
}

interface CtxMenu {
  x: number;
  y: number;
  rel: string;
  kind: EntryKind;
}

function stemOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

// memo：父组件因为提示条、同步状态、编辑内容等重渲染时，树的入参没变就不重新渲染整棵树（也不重新量选中滑块）
export const FolderTree = React.memo(function FolderTree(p: Props): React.ReactElement {
  const treeRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<CtxMenu | null>(null);
  const [dragRel, setDragRel] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ rel: string; kind: EntryKind } | null>(null);

  // Del 键删除：文件夹仅空目录可删，笔记/文件确认后删除；保险库里的条目不走这里
  const inVault = (rel: string): boolean => rel === p.vaultRel || rel.startsWith(p.vaultRel + '/');
  const deleteSelected = () => {
    if (!selected || inVault(selected.rel)) return;
    const childCount = selected.rel === '' ? p.entries.length : (p.tree[selected.rel]?.length ?? 0);
    if (selected.kind === 'folder' && childCount > 0) {
      p.toast('文件夹非空：Del 仅删除空文件夹；含内容的文件夹请用右键删除');
      return;
    }
    p.onDeleteEntry(selected.rel, selected.kind);
  };

  const openMenu = (e: React.MouseEvent, rel: string, kind: EntryKind) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, rel, kind });
  };
  const closeMenu = () => setMenu(null);

  const row = (rel: string, kind: EntryKind, label: string, depth: number, caret: 'none' | 'open' | 'closed', onClick: () => void, onCaret?: () => void) => {
    const isFolder = kind === 'folder';
    const vaultFile = inVault(rel) && !isFolder && rel !== p.vaultRel; // 保险库里的加密文件：可在保险库分组之间拖动
    const droppable = isFolder && dragRel !== null && dragRel !== rel && !rel.startsWith(dragRel + '/');
    const selectedNow = selected?.rel === rel;
    return (
      <div
        key={rel}
        className={[
          'tree-item',
          isFolder && p.currentDir === rel ? 'active' : '',
          selectedNow ? 'selected' : '',
          isFolder && dropTarget === rel ? 'drop-target' : '',
        ].filter(Boolean).join(' ')}
        style={{ paddingLeft: 10 + depth * 16 }}
        onClick={() => {
          setSelected({ rel, kind });
          onClick();
        }}
        onContextMenu={(e) => {
          setSelected({ rel, kind });
          openMenu(e, rel, kind);
        }}
        draggable={vaultFile || !inVault(rel)}
        onDragStart={(e) => {
          e.dataTransfer.setData('text/mdk-tree', rel);
          e.dataTransfer.effectAllowed = 'move';
          setDragRel(rel);
        }}
        onDragEnd={() => {
          setDragRel(null);
          setDropTarget(null);
        }}
        onDragOver={(e) => {
          if (!isFolder) return;
          // 系统拖进来的文件：任何文件夹行都能接（保险库 / 分组文件夹 = 加密入库）
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            setDropTarget(rel);
            return;
          }
          if (!e.dataTransfer.types.includes('text/mdk-tree')) return;
          if (dragRel !== null && (rel === dragRel || rel.startsWith(dragRel + '/'))) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          setDropTarget(rel);
        }}
        onDragLeave={() => setDropTarget((cur) => (cur === rel ? null : cur))}
        onDrop={(e) => {
          setDropTarget(null);
          if (!isFolder) return;
          const files = Array.from(e.dataTransfer.files ?? []);
          if (files.length > 0) {
            // 外部文件：交给 App（保险库 → 加密入库；笔记本文件夹 → 导入）；别让窗口级 drop 再导一次
            e.preventDefault();
            e.stopPropagation();
            p.onDropFiles(rel, files);
            return;
          }
          const src = e.dataTransfer.getData('text/mdk-tree');
          if (!src || src === rel || rel.startsWith(src + '/')) return;
          e.preventDefault();
          e.stopPropagation();
          setDragRel(null);
          p.onMoveEntry(src, rel);
        }}
      >
        <span
          className="caret"
          style={onCaret ? { cursor: 'pointer' } : undefined}
          title={onCaret ? '这篇笔记的图片和附件' : undefined}
          onClick={onCaret ? (e) => { e.stopPropagation(); onCaret(); } : undefined}
        >
          {caret === 'open' ? '▾' : caret === 'closed' ? '▸' : ''}
        </span>
        <span className="icon">
          {rel === p.vaultRel ? (p.boxUnlocked ? '🔐' : '🔒') : inVault(rel) ? (isFolder ? '📁' : '🔑') : isFolder && p.isLocked(rel) ? '🔒' : isFolder ? '📁' : isTextEntry(kind, rel) ? '📄' : '📎'}
        </span>
        <span className="name" title={rel === p.vaultRel ? '保险库：凭据等私密内容，用主口令加密保存在本机（点击展开 / 收起；未解锁时先输入主口令）' : undefined}>{label}</span>
      </div>
    );
  };

  const renderLevel = (rel: string, depth: number): React.ReactNode[] => {
    if (rel !== '' && p.isLocked(rel)) return []; // 锁定子树不渲染内容
    const children = rel === '' ? p.entries : p.tree[rel] ?? [];
    // 附件层级（<笔记名>.assets）跟着它的笔记走：渲染在笔记下方，不单独占一行（找不到对应笔记的照旧当文件夹显示）
    const assetsByStem = new Map<string, DirEntry>();
    const noteStems = new Set<string>();
    for (const e of children) {
      if (e.kind === 'folder' && isAssetsDirName(e.name)) assetsByStem.set(e.name.slice(0, -ASSETS_SUFFIX.length), e);
      else if (e.kind === 'note') noteStems.add(e.name);
    }
    const out: React.ReactNode[] = [];
    for (const e of children) {
      if (e.kind === 'folder') {
        if (isAssetsDirName(e.name) && noteStems.has(e.name.slice(0, -ASSETS_SUFFIX.length))) continue;
        // 保险库锁定时内容被隐藏：小箭头一律画成「收起」，点击 = 解锁并展开（与笔记本一致可再点收起）
        const open = p.expanded.has(e.relPath) && !(e.relPath === p.vaultRel && !p.boxUnlocked);
        out.push(
          row(
            e.relPath,
            'folder',
            e.name,
            depth,
            open ? 'open' : 'closed',
            () => p.onOpenDir(e.relPath),
          ),
        );
        if (p.expanded.has(e.relPath)) out.push(...renderLevel(e.relPath, depth + 1));
      } else {
        const assets = e.kind === 'note' ? assetsByStem.get(e.name) : undefined;
        const open = assets !== undefined && p.expanded.has(assets.relPath);
        out.push(
          row(
            e.relPath,
            e.kind,
            e.name,
            depth,
            open ? 'open' : assets ? 'closed' : 'none',
            () => (isTextEntry(e.kind, e.relPath) ? p.onOpenNote(e.relPath) : p.onOpenFile(e.relPath)),
            assets ? () => p.onToggleExpand(assets.relPath) : undefined,
          ),
        );
        if (assets && open) {
          // 这篇笔记的图片和附件：缩进显示在笔记下方
          for (const f of p.tree[assets.relPath] ?? []) {
            out.push(
              row(
                f.relPath,
                f.kind,
                f.name,
                depth + 1,
                'none',
                () => (isTextEntry(f.kind, f.relPath) ? p.onOpenNote(f.relPath) : p.onOpenFile(f.relPath)),
              ),
            );
          }
        }
      }
    }
    return out;
  };

  return (
    <div className="side-wrap">
      <div className="side-top">
        <button className="side-new no-drag" title="新建笔记（当前目录）" onClick={p.onNewNote}>＋笔记</button>
        <button className="side-new no-drag" title="新建笔记本（当前目录）" onClick={p.onNewFolder}>＋笔记本</button>
      </div>
      <div className="tree capsule-layer" ref={treeRef} onClick={closeMenu} tabIndex={0} onKeyDown={(e) => { if (e.key === 'Delete') { e.preventDefault(); deleteSelected(); } }}>
        <SlideCapsule containerRef={treeRef} activeKey={p.currentDir} deps={[p.entries, p.tree, p.expanded, p.currentDir]} />
        {row('', 'folder', '全部笔记', 0, p.expanded.has('') ? 'open' : 'closed', () => p.onOpenDir(''))}
        {/* 根行的 active 由 currentDir==='' 控制，row() 内已处理 */}
        {renderLevel('', 1)}
      </div>
      {menu && inVault(menu.rel) && (
        <div className="ctx-menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()}>
          {menu.rel.startsWith(`${p.vaultRel}/f/`) ? (
            // 保险库里的文件：点击行 = 直接在编辑器里查看 / 修改
            <>
              <button onClick={() => { p.onOpenNote(menu.rel); closeMenu(); }}>打开（直接编辑）</button>
              <button onClick={() => { p.onOpenVaultFile(menu.rel.slice(p.vaultRel.length + 3)); closeMenu(); }} title="在凭据面板里查看这份文件">在凭据面板中查看</button>
              <button onClick={() => { p.onRenameEntry(menu.rel, 'note'); closeMenu(); }}>
                重命名（{menu.rel.slice(menu.rel.lastIndexOf('/') + 1).replace(/\.md(\.enc)?$/i, '')}）
              </button>
              <button className="ctx-danger" onClick={() => { p.onDeleteEntry(menu.rel, 'note'); closeMenu(); }}>删除</button>
            </>
          ) : (
            <>
              <button onClick={() => { p.onNewVaultDoc(menu.rel); closeMenu(); }} title="在这个分组里新建一份凭据文档（加密入库），并直接在编辑器里打开">✎ 新建凭据文档</button>
            </>
          )}
          <button onClick={() => { p.onOpenVaultPanel(); closeMenu(); }}>打开凭据面板</button>
          {/* 落点是保险库节点或分组文件夹时才有「粘贴」：粘贴进来的文件按主口令加密存进保险库 */}
          {menu.kind === 'folder' && (
            <button onClick={() => { p.onPasteFiles(menu.rel); closeMenu(); }} title="把剪贴板里的文件按主口令加密存进保险库（未解锁会先要求输入主口令）">
              📋 粘贴文件到这里（加密入库）
            </button>
          )}
          {p.boxUnlocked && <button onClick={() => { p.onLockVault(); closeMenu(); }}>🔒 锁定保险库</button>}
        </div>
      )}
      {menu && !inVault(menu.rel) && (
        <div className="ctx-menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()}>
          {menu.kind === 'folder' && (
            <>
              <button onClick={() => { p.onNewNote(); closeMenu(); }}>新建笔记</button>
              <button onClick={() => { p.onNewFolder(); closeMenu(); }}>新建笔记本</button>
              {/* 也可以直接把文件拖到这一行上，或在选中这个笔记本后按 Ctrl+V */}
              <button onClick={() => { p.onPasteFiles(menu.rel); closeMenu(); }} title="把剪贴板里复制的文件放进这个笔记本（同名不覆盖，自动改名）；也可以直接把文件拖到这一行上，或选中它后按 Ctrl+V">
                📋 粘贴文件到这里
              </button>
              <hr />
            </>
          )}
          {menu.kind === 'folder' && menu.rel !== '' && (
            <>
              <button onClick={() => { p.onTogglePrivate(menu.rel, !p.privateList.includes(menu.rel)); closeMenu(); }}>
                {p.privateList.includes(menu.rel) ? '取消私密' : '设为私密'}
              </button>
              <hr />
            </>
          )}
          {menu.rel !== '' && (
            <>
              <button onClick={() => { p.onRenameEntry(menu.rel, menu.kind); closeMenu(); }}>
                重命名（{stemOf(menu.rel.slice(menu.rel.lastIndexOf('/') + 1))}）
              </button>
              <button className="ctx-danger" onClick={() => { p.onDeleteEntry(menu.rel, menu.kind); closeMenu(); }}>删除</button>
            </>
          )}
          <hr />
          <button onClick={() => { p.onReveal(menu.rel); closeMenu(); }}>在资源管理器中显示</button>
        </div>
      )}
    </div>
  );
});
