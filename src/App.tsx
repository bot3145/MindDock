import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './ipc';
import type { DirEntry } from './ipc';
import type { ThemePref, SyncStatusT } from './ipc';
import { buildLinkMarkdown } from './mdLinks';
import { FolderTree } from './gui/FolderTree';
import { Editor, type EditorHandle } from './gui/Editor';
import { MdPreview } from './gui/MdPreview';
import { SearchPanel } from './gui/SearchPanel';
import { FirstRun } from './gui/FirstRun';
import { Toolbar, type AccentMode } from './gui/Toolbar';
import { Preview } from './gui/Preview';
import { InputDialog } from './gui/InputDialog';
import { NoteHistory } from './gui/NoteHistory';
import { CardHost } from './gui/cards/CardHost';
import { SettingsPanel } from './gui/SettingsPanel';
import { Launchpad, warmupFavicons, type LaunchKind } from './gui/launchpad/Launchpad';
import { KeysPanel } from './gui/keys/KeysPanel';
import { VAULT_REL, isVaultPath, vaultDropGroupOf, vaultFileOf, vaultFileRel, vaultGroupOf, vaultGroupRel } from './gui/keys/vaultShared';
import type { VaultFileT, VaultStatusT } from './ipc';

// 主题偏好（v4.1 设置面板）：light/dark/system；resolved = system 经 matchMedia 解析后的实际主题
export type ThemeMode = 'light' | 'dark';
export type { AccentMode };

// 卡片路由（M6）：?card=<kind> → 该窗口渲染卡片而非主界面
const urlCard = new URLSearchParams(location.search).get('card');

// 旧版构建（2026-11-23 更名前）持久化键为 wt_theme/wt_accent：升到 md_ 键后原选择丢失 → 迁移
function migrateLegacyThemeKeys(): void {
  if (!localStorage.getItem('md_theme') && localStorage.getItem('wt_theme')) {
    localStorage.setItem('md_theme', localStorage.getItem('wt_theme')!);
  }
  if (!localStorage.getItem('md_accent') && localStorage.getItem('wt_accent')) {
    localStorage.setItem('md_accent', localStorage.getItem('wt_accent')!);
  }
}

/** 粘贴板图片 → base64（去掉 dataURL 前缀） */
function fileToBase64(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^;]+;base64,/, ''));
    reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'));
    reader.readAsDataURL(f);
  });
}

export default function App(): React.ReactElement {
  // —— 集成点：卡片/截图/贴图窗口直接渲染卡片宿主（本窗口 URL 恒定，钩子顺序稳定）——
  if (urlCard) return <CardHost kind={urlCard} />;

  const [status, setStatus] = useState<{ initialized: boolean; root: string; noteCount: number; folderCount: number; resourceCount: number } | null>(null);
  const [tree, setTree] = useState<Record<string, DirEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set(['']));
  const [currentDir, setCurrentDir] = useState('');
  const [currentNote, setCurrentNote] = useState<string | null>(null);
  const [body, setBody] = useState('');
  const [dirty, setDirty] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const saveTimer = useRef<number | null>(null);
  /** 编辑序号 / 打开序号：异步保存、读取返回时用它判断「期间用户又输入了 / 又打开了别的文档」，过期结果不覆盖界面 */
  const editSeq = useRef(0);
  const openSeq = useRef(0);
  const editorRef = useRef<EditorHandle | null>(null);
  // —— 主题（v4.1）：偏好三态 + 解析后实际主题；容错空串/非法值（?? 不拦空串的旧坑）——
  const [themePref, setThemePref] = useState<ThemePref>(() => {
    migrateLegacyThemeKeys();
    const v = localStorage.getItem('md_theme');
    return v === 'dark' || v === 'system' ? v : 'light';
  });
  const [accent, setAccent] = useState<AccentMode>(() => {
    const v = localStorage.getItem('md_accent');
    return v === 'pink' || v === 'green' ? v : 'blue';
  });
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const resolved: ThemeMode = themePref === 'system' ? (systemDark ? 'dark' : 'light') : themePref;
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 工作区页面（工具栏以下、红框区域内展示）：应用导航 / 网站导航 / 凭据。null = 笔记工作区
  const [launchKind, setLaunchKind] = useState<LaunchKind | null>(null);
  // 切换工作区页面：点当前页收起，点其它页切换（工具栏入口与主进程广播共用）
  const toggleLaunch = useCallback((k: LaunchKind) => setLaunchKind((cur) => (cur === k ? null : k)), []);
  const [splitPreview, setSplitPreview] = useState(false); // TODO 2.3：md 渲染预览分屏
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  // 标题栏同步状态（设计稿：已同步 HH:MM）
  const [syncState, setSyncState] = useState<SyncStatusT | null>(null);
  // 私密笔记本：标记列表（kv 持久化）。解锁会话由主进程的保险库（凭据加密存储）持有 —— 与保险库共用同一个主口令
  const [privateList, setPrivateList] = useState<string[]>([]);
  // 保险库状态：configured / unlocked / 邮箱等；树顶部的「保险库」节点据此显示锁与内容
  const [boxStatus, setBoxStatus] = useState<VaultStatusT | null>(null);
  // 保险库文件（目录树「保险库」节点的子项；点击 → 打开凭据面板并弹出该文件详情）与分组（= 磁盘上的子文件夹）
  const [boxFiles, setBoxFiles] = useState<VaultFileT[]>([]);
  const [boxGroups, setBoxGroups] = useState<string[]>([]);
  const [boxOpenFile, setBoxOpenFile] = useState<string | null>(null);
  // 状态 / 文件 / 分组与上次相同时不触发重渲染：这个刷新每 15 秒一次、窗口每次获得焦点一次，
  // 目录树、凭据面板都不该因为「内容没变的新对象」整棵重渲染（每次重渲染还会重新量一遍目录树的滑块位置）
  const boxSig = useRef({ status: '', files: '', groups: '' });
  const refreshBox = useCallback(async (): Promise<VaultStatusT | null> => {
    try {
      const st = await api.lockboxStatus();
      const sig = JSON.stringify(st);
      if (sig !== boxSig.current.status) {
        boxSig.current.status = sig;
        setBoxStatus(st);
      }
      if (st.configured && st.unlocked) {
        try {
          const [files, groups] = await Promise.all([api.lockboxFiles(), api.lockboxGroups()]);
          const gs = groups.filter((g) => g !== '未分组');
          const fileSig = JSON.stringify(files);
          const groupSig = JSON.stringify(gs);
          if (fileSig !== boxSig.current.files || groupSig !== boxSig.current.groups) {
            boxSig.current.files = fileSig;
            boxSig.current.groups = groupSig;
            setBoxFiles(files);
            setBoxGroups(gs);
          }
        } catch {
          if (boxSig.current.files !== '[]' || boxSig.current.groups !== '[]') {
            boxSig.current.files = '[]';
            boxSig.current.groups = '[]';
            setBoxFiles([]);
            setBoxGroups([]);
          }
        }
      } else if (boxSig.current.files !== '[]' || boxSig.current.groups !== '[]') {
        boxSig.current.files = '[]';
        boxSig.current.groups = '[]';
        setBoxFiles([]);
        setBoxGroups([]);
      }
      return st;
    } catch {
      return null;
    }
  }, []);
  useEffect(() => {
    void refreshBox();
    // 解锁会话到期（主进程计时）后自动回到锁定显示；窗口重新获得焦点时也刷新一次
    const t = window.setInterval(() => void refreshBox(), 15000);
    const onFocus = () => void refreshBox();
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(t);
      window.removeEventListener('focus', onFocus);
    };
  }, [refreshBox]);
  useEffect(() => {
    // 解锁后树里的「保险库」节点自动展开一次（锁定时内容本来就被隐藏）；之后由用户点击展开 / 收起
    if (boxStatus?.unlocked) setExpanded((prev) => (prev.has(VAULT_REL) ? prev : new Set(prev).add(VAULT_REL)));
  }, [boxStatus?.unlocked]);
  // 应用内输入对话框（Electron 渲染进程不支持 window.prompt，一律走此对话框）
  const [dialog, setDialog] = useState<{ title: string; value: string; password?: boolean; resolve: (v: string | null) => void } | null>(null);
  const promptText = useCallback(
    (title: string, value = '', password = false) => new Promise<string | null>((resolve) => setDialog({ title, value, password, resolve })),
    [],
  );

  // toast 计时器存 ref：新提示出现时先取消上一条的计时 —— 否则上一条的定时器会把刚出现的后一条提前清掉
  //（真机探针复现：第二条提示只显示了不到 300ms 就没了，看起来就是「点了没反应」）
  const toastTimer = useRef<number | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    // 文案越长停留越久（基础 2.4s，超出 12 字的部分每字 +90ms），带操作结果的提示来得及读完
    const ms = 2400 + Math.max(0, msg.length - 12) * 90;
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = null;
      setToast(null);
    }, ms);
  }, []);

  const statusRef = useRef(status);
  statusRef.current = status; // loadDir 闭包读取最新状态（deps 不含 status，防过期闭包卡死树加载）

  const isLocked = useCallback((rel: string) => {
    // 保险库节点：未解锁即锁定；私密笔记本与它共用同一个解锁会话（主进程 10 分钟计时）
    const unlocked = !!boxStatus?.unlocked;
    if (rel === VAULT_REL) return !unlocked;
    if (!privateList.some((p) => rel === p || rel.startsWith(p + '/'))) return false;
    return !unlocked;
  }, [privateList, boxStatus]);

  // 保险库主口令：还没设置 → 打开凭据面板完成设置（主口令 + 找回邮箱）；否则输入口令，由主进程校验并开启解锁会话
  const unlockFlow = useCallback(async (): Promise<boolean> => {
    try {
      const st = (await refreshBox()) ?? boxStatus;
      if (!st) return false;
      if (!st.configured) {
        showToast('请先设置保险库：主口令和找回邮箱');
        setLaunchKind('keys');
        return false;
      }
      if (st.unlocked) return true;
      const pw = await promptText('输入保险库主口令', '', true);
      if (!pw) return false;
      const r = await api.lockboxUnlock(pw);
      if (!r.ok) {
        showToast(r.error ?? '口令错误');
        return false;
      }
      await refreshBox();
      showToast('保险库已解锁（10 分钟内免输）');
      return true;
    } catch (e) {
      showToast('解锁失败：' + (e as Error).message);
      return false;
    }
  }, [promptText, showToast, refreshBox, boxStatus]);

  /** 读一篇文档：笔记本里的笔记走笔记库；保险库里的凭据文档（保险库/f/…）由主进程解密后给出全文 */
  const readDoc = useCallback(async (rel: string): Promise<string> => {
    const file = vaultFileOf(rel);
    if (file !== null) return (await api.lockboxFileRead(file)).text;
    return api.noteRead(rel);
  }, []);

  /** 存一篇文档：笔记直接落盘；凭据文档交给主进程按主口令加密后写回（明文不落盘）。
   *  保险库在编辑期间自动上锁了，就先让用户重新输入主口令再存，刚输入的内容不会丢 */
  const saveDoc = useCallback(
    async (rel: string, text: string): Promise<void> => {
      const file = vaultFileOf(rel);
      if (file === null) {
        await api.noteSave(rel, text);
        return;
      }
      try {
        await api.lockboxFileWrite(file, text);
      } catch (e) {
        if (!/锁定|主口令/.test(String((e as Error).message))) throw e;
        if (!(await unlockFlow())) throw e;
        await api.lockboxFileWrite(file, text);
      }
      await refreshBox();
    },
    [unlockFlow, refreshBox],
  );
  const loadDir = useCallback(async (rel: string, deep = false) => {
    if (!statusRef.current?.initialized) return;
    let r: { entries: DirEntry[] } = { entries: [] };
    try {
      r = await api.vaultList(rel);
    } catch {
      return; // Vault 尚未就绪（初始化时序），忽略
    }
    setTree((prev) => ({ ...prev, [rel]: r.entries }));
    if (deep) setExpanded((prev) => new Set(prev).add(rel));
    if (deep) {
      // 递归展开首层子目录（体验：打开目录即见笔记）
      for (const e of r.entries) {
        if (e.kind === 'folder' && !expanded.has(e.relPath)) {
          void loadDir(e.relPath);
        }
      }
    }
  }, [expanded]);

  const refreshAll = useCallback(async () => {
    const st = await api.vaultStatus();
    setStatus(st);
    if (st.initialized) {
      await loadDir('', false);
    }
  }, [loadDir]);

  // status 就绪即加载根树（对账事件可能早于页面挂载错过，无此触发点树会一直为空）
  useEffect(() => {
    if (status?.initialized) void loadDir('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.initialized]);

  useEffect(() => {
    void refreshAll();
    void api.syncStatus().then(setSyncState);
    const off = window.api.onEvent((ev) => {
      if (ev.channel === 'vault:changed') {
        void loadDir('');
        // 当前目录与当前笔记若打开中，刷新其内容（外部编辑可见）；正在输入（未保存）时不覆盖，免得把刚打的字冲掉
        void loadDir(currentDir);
        if (currentNote && !dirty) {
          void readDoc(currentNote).then((b) => {
            setBody(b);
          });
        }
      } else if (ev.channel === 'sync:status') {
        setSyncState((ev.payload ?? null) as SyncStatusT | null);
      } else if (ev.channel === 'app:toast') {
        // 主进程发来的提示（长截图保存位置等）
        const t = (ev.payload ?? {}) as { text?: string };
        if (t.text) showToast(t.text);
      }
    }, ['vault:changed', 'sync:status', 'app:toast']);
    return off;
  }, [refreshAll, loadDir, currentDir, currentNote, dirty, readDoc, showToast]);

  // —— 主题（v4.1）：实际主题上 DOM；偏好落 localStorage + 主进程（nativeTheme/窗口底色/卡片窗广播）——
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const h = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', h);
    return () => mq.removeEventListener('change', h);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = resolved;
    localStorage.setItem('md_theme', themePref);
  }, [resolved, themePref]);

  useEffect(() => {
    void api.settingsSet({ theme: themePref }).catch(() => {
      /* 主进程不可用时仅降级为渲染层主题 */
    });
  }, [themePref]);

  // —— 主题 accent（M12）：三色循环 + 持久化 ——
  useEffect(() => {
    document.documentElement.dataset.accent = accent;
    localStorage.setItem('md_accent', accent);
  }, [accent]);

  // 网站图标缓存预热：启动后在后台读一遍磁盘缓存，第一次打开网站导航时图标立即显示
  useEffect(() => {
    if (status?.initialized) void warmupFavicons();
  }, [status?.initialized]);

  // 加载私密标记列表（status 就绪后）
  useEffect(() => {
    if (status?.initialized) {
      void api.privateFoldersGet().then((r) => setPrivateList(r.list));
    }
  }, [status?.initialized]);

  const openDir = useCallback(async (rel: string) => {
    if (rel === VAULT_REL) {
      // 保险库节点：与笔记本一致，点击切换展开 / 收起；锁定时先解锁（解锁后一定展开，不让「解锁后反而收起」）
      const wasLocked = !boxStatus?.unlocked;
      if (wasLocked) {
        const ok = await unlockFlow();
        if (!ok) return;
      }
      if (!wasLocked && expanded.has(VAULT_REL)) {
        setExpanded((prev) => {
          const n = new Set(prev);
          n.delete(VAULT_REL);
          return n;
        });
      } else {
        setExpanded((prev) => new Set(prev).add(VAULT_REL));
      }
      await refreshBox();
      return;
    }
    if (vaultGroupOf(rel) !== null) {
      // 保险库里的分组文件夹：子项（该分组的加密文件）在内存里现成，只需切换展开 / 收起，并把它设为当前目录（拖放 / 粘贴的目标）
      setExpanded((prev) => {
        const n = new Set(prev);
        if (n.has(rel)) n.delete(rel);
        else n.add(rel);
        return n;
      });
      setCurrentDir(rel);
      return;
    }
    if (isLocked(rel)) {
      const ok = await unlockFlow();
      if (!ok) return;
    }
    if (expanded.has(rel)) {
      setExpanded((prev) => {
        const n = new Set(prev);
        n.delete(rel);
        return n;
      });
    } else {
      setExpanded((prev) => new Set(prev).add(rel));
      if (!tree[rel]) await loadDir(rel);
    }
    setCurrentDir(rel);
  }, [expanded, tree, loadDir, isLocked, unlockFlow, boxStatus, refreshBox]);

  /** 只展开 / 收起树里的一行（不切换当前目录）：笔记下方的附件层级用 */
  const toggleExpand = useCallback(async (rel: string) => {
    if (isLocked(rel)) return;
    if (expanded.has(rel)) {
      setExpanded((prev) => {
        const n = new Set(prev);
        n.delete(rel);
        return n;
      });
    } else {
      setExpanded((prev) => new Set(prev).add(rel));
      if (!tree[rel]) await loadDir(rel);
    }
  }, [expanded, tree, loadDir, isLocked]);

  /** 把编辑器里还没落盘的输入先存掉：重命名 / 移动 / 删除当前笔记之前必须做，否则延后的自动保存会写回旧文件 */
  const flushPendingSave = useCallback(async () => {
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (currentNote && dirty) {
      await saveDoc(currentNote, body);
      setDirty(false);
    }
  }, [currentNote, dirty, body, saveDoc]);

  /** 丢弃还没落盘的输入（当前笔记即将被删除时用） */
  const discardPendingSave = useCallback(() => {
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    editSeq.current++;
    setDirty(false);
  }, []);

  /** 刷新某篇笔记所在目录的树（插入附件后，笔记下方要能看到它的附件层级） */
  const reloadNoteDir = useCallback(async (noteRel: string) => {
    const cut = noteRel.lastIndexOf('/');
    await loadDir(cut > 0 ? noteRel.slice(0, cut) : '');
  }, [loadDir]);

  const openNote = useCallback(
    async (relPath: string) => {
      // 切换文档前先把上一篇没落盘的输入存掉（凭据文档同样要加密落盘），不然 600ms 内的自动保存会被下面清掉
      try {
        await flushPendingSave();
      } catch (e) {
        showToast('上一篇的修改没有保存成功：' + (e as Error).message);
      }
      const file = vaultFileOf(relPath);
      if (file !== null) {
        // 保险库里的凭据文档：直接在编辑器里打开、可直接修改（全文只在解锁后由主进程解密给出；未解锁先走解锁流程）
        if (!boxStatus?.unlocked && !(await unlockFlow())) return;
        const seq = ++openSeq.current;
        if (saveTimer.current) {
          window.clearTimeout(saveTimer.current);
          saveTimer.current = null;
        }
        const text = await readDoc(relPath);
        if (openSeq.current !== seq) return; // 期间又打开了别的文档
        setPreviewPath(null);
        const cut = relPath.lastIndexOf('/');
        const parent = cut > 0 ? relPath.slice(0, cut) : VAULT_REL;
        setCurrentNote(relPath);
        setCurrentDir(parent); // 树形导航：当前笔记本跟随所选文档
        setExpanded((prev) => (prev.has(parent) ? prev : new Set(prev).add(parent)));
        localStorage.setItem('md_current_note', ''); // 截图「插入当前笔记」不指向凭据文档（截图是明文文件，不能带出保险库内容）
        setBody(text);
        setDirty(false);
        return;
      }
      if (isVaultPath(relPath)) return;
      const seq = ++openSeq.current;
      if (saveTimer.current) {
        window.clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }
      setPreviewPath(null); // 从文件预览切回笔记
      setCurrentNote(relPath);
      const cut = relPath.lastIndexOf('/');
      setCurrentDir(cut > 0 ? relPath.slice(0, cut) : ''); // 树形导航：当前笔记本跟随所选笔记（新建笔记落点）
      localStorage.setItem('md_current_note', relPath); // 截图「插入当前笔记」上下文
      const b = await api.noteRead(relPath);
      if (openSeq.current !== seq) return;
      setBody(b);
      setDirty(false);
    },
    [boxStatus, flushPendingSave, unlockFlow, readDoc, showToast],
  );

  // —— 集成点：menu:open-card（卡片点击笔记 → 主窗口打开）+ snip:capture-ready（F1 全局截图）——
  useEffect(() => {
    const off = window.api.onEvent((ev) => {
      if (ev.channel === 'menu:open-card') {
        const p = (ev.payload ?? {}) as { relPath?: string };
        if (p.relPath) void openNote(p.relPath);
      } else if (ev.channel === 'menu:open-settings') {
        setSettingsOpen(true);
      } else if (ev.channel === 'menu:open-launch') {
        const k = (ev.payload ?? {}) as { kind?: string };
        if (k.kind === 'apps' || k.kind === 'nav' || k.kind === 'keys') setLaunchKind(k.kind);
        // 启动台不再霸屏：旧流程里关闭时调用的 main_window_restore 没有保存的尺寸可还原，这里不用处理
      } else if (ev.channel === 'snip:capture-ready') {
        void api.snipStart();
      }
    }, ['menu:open-card', 'menu:open-settings', 'menu:open-launch', 'snip:capture-ready']);
    return off;
  }, [openNote]);

  const onEdit = useCallback((v: string) => {
    setBody(v);
    setDirty(true);
    const seq = ++editSeq.current;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(async () => {
      saveTimer.current = null;
      if (!currentNote) return;
      try {
        await saveDoc(currentNote, v);
      } catch (e) {
        showToast('保存失败：' + (e as Error).message);
        return;
      }
      // 保存期间又输入了新内容：这一版已经不是最新，继续显示「未保存」（下一次自动保存会存最新的）
      if (editSeq.current === seq) setDirty(false);
    }, 600);
  }, [currentNote, saveDoc, showToast]);

  const manualSave = useCallback(async () => {
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (currentNote && dirty) {
      try {
        await saveDoc(currentNote, body);
      } catch (e) {
        showToast('保存失败：' + (e as Error).message);
        return;
      }
      setDirty(false);
      showToast('已保存');
    }
  }, [currentNote, dirty, body, saveDoc, showToast]);

  /** 保险库里的凭据文档不收图片 / 附件：附件是明文文件、放在笔记库的 .assets 里，等于把保险库内容带出去 */
  const vaultDocBlocked = useCallback((): boolean => {
    if (currentNote && vaultFileOf(currentNote) !== null) {
      showToast('保险库里的文档不能插入图片 / 附件（附件是明文存放的）；可以把文件拖到保险库的分组里加密保存');
      return true;
    }
    return false;
  }, [currentNote, showToast]);

  // —— 内联媒体（双端基础能力）：插图（文件选择/粘贴）、附件、网页链接 ——
  // 文件放进这篇笔记自己的附件层级（<笔记名>.assets 文件夹），笔记内写 <笔记名>.assets/<文件名> 的链接
  const insertMedia = useCallback(
    async (kind: 'image' | 'file' = 'image') => {
      if (!currentNote || vaultDocBlocked()) return;
      try {
        const r = await api.mediaInsert(currentNote, { pick: kind });
        if (r.snippets.length > 0) {
          editorRef.current?.insert('\n' + r.snippets.join('\n') + '\n');
          showToast(kind === 'image' ? `已插入 ${r.snippets.length} 张图片` : `已插入 ${r.snippets.length} 个文件`);
          await reloadNoteDir(currentNote);
        }
      } catch (e) {
        showToast((kind === 'image' ? '插图失败：' : '插入附件失败：') + (e as Error).message);
      }
    },
    [currentNote, showToast, reloadNoteDir, vaultDocBlocked],
  );

  const insertLink = useCallback(async () => {
    const raw = await promptText('插入网页链接（可写：标题 https://地址）', 'https://');
    if (raw === null) return;
    const snippet = buildLinkMarkdown(raw);
    if (!snippet) {
      showToast('链接格式无效（示例：知乎 https://zhihu.com）');
      return;
    }
    editorRef.current?.insert(snippet);
  }, [promptText, showToast]);

  // 粘贴 / 拖入编辑器的文件 → 放进这篇笔记的附件层级，并在光标处插入 <笔记名>.assets/<文件名> 的链接
  const insertDroppedFiles = useCallback(
    (files: File[]) => {
      if (!currentNote || files.length === 0 || vaultDocBlocked()) return;
      void (async () => {
        try {
          const items: { name: string; b64: string }[] = [];
          let i = 1;
          for (const f of files) {
            const b64 = await fileToBase64(f);
            items.push({ name: f.name || `粘贴文件-${Date.now()}-${i++}`, b64 });
          }
          const r = await api.mediaInsert(currentNote, { files: items });
          if (r.snippets.length > 0) {
            editorRef.current?.insert('\n' + r.snippets.join('\n') + '\n');
            showToast(`已插入 ${r.snippets.length} 个文件`);
            await reloadNoteDir(currentNote);
          }
        } catch (e) {
          showToast('插入文件失败：' + (e as Error).message);
        }
      })();
    },
    [currentNote, showToast, reloadNoteDir, vaultDocBlocked],
  );

  /** 编辑器右上角的「删除」：保险库里的凭据文档走保险库的删除（密文文件直接删掉，不可恢复） */
  const deleteNote = useCallback(async () => {
    if (!currentNote) return;
    const vFile = vaultFileOf(currentNote);
    if (vFile !== null) {
      const name = vFile.slice(vFile.lastIndexOf('/') + 1).replace(/\.md(\.enc)?$/i, '');
      if (!window.confirm(`删除保险库里的凭据文档「${name}」？删除后无法恢复。`)) return;
      discardPendingSave();
      try {
        await api.lockboxFileDelete(vFile);
      } catch (e) {
        showToast('删除失败：' + (e as Error).message);
        return;
      }
      openSeq.current++;
      setCurrentNote(null);
      setBody('');
      await refreshBox();
      showToast('已删除');
      return;
    }
    if (!window.confirm(`删除笔记 ${currentNote}？（这篇笔记的图片和附件、笔记条目一并删除）`)) return;
    discardPendingSave(); // 笔记即将删除：丢弃未保存输入，避免延后的自动保存把它重新写出来
    await api.noteDelete(currentNote);
    openSeq.current++;
    setCurrentNote(null);
    setBody('');
    await loadDir(currentDir);
    showToast('已删除');
  }, [currentNote, loadDir, currentDir, showToast, discardPendingSave, refreshBox]);

  const renameNote = useCallback(async () => {
    if (!currentNote) return;
    const vFile = vaultFileOf(currentNote);
    if (vFile !== null) {
      // 凭据文档改名：同一个分组内改文件名，密文不动
      const stem = vFile.slice(vFile.lastIndexOf('/') + 1).replace(/\.md(\.enc)?$/i, '');
      const title = await promptText('重命名凭据文档', stem);
      if (!title || title === stem) return;
      await flushPendingSave();
      try {
        const r = await api.lockboxFileRename(vFile, title);
        await refreshBox();
        setCurrentNote(vaultFileRel(r.file));
      } catch (e) {
        showToast('重命名失败：' + (e as Error).message);
      }
      return;
    }
    const stem = currentNote.slice(currentNote.lastIndexOf('/') + 1).replace(/\.md$/i, '');
    const title = await promptText('重命名笔记', stem);
    if (!title || title === stem) return;
    await flushPendingSave(); // 先落盘，再改名（改名后正文里的附件链接会更新，需重新读取）
    const dir = currentNote.slice(0, currentNote.lastIndexOf('/'));
    const r = await api.noteRename(currentNote, title);
    await loadDir(dir);
    await openNote(r.relPath);
  }, [currentNote, loadDir, openNote, promptText, flushPendingSave, refreshBox]);

  const createNote = useCallback(async () => {
    const title = await promptText('新笔记标题');
    if (!title) return;
    const r = await api.noteCreate(currentDir, title);
    await loadDir(currentDir);
    await openNote(r.relPath);
  }, [currentDir, loadDir, openNote, promptText]);

  const createFolder = useCallback(async () => {
    const title = await promptText('新笔记本名称');
    if (!title) return;
    await api.folderCreate(currentDir, title);
    await loadDir(currentDir);
  }, [currentDir, loadDir, promptText]);

  // —— 侧栏条目编辑（右键/拖拽，Obsidian 式）：统一走 Vault 文件层 + 定向刷新树 ——
  const reloadDirs = useCallback(async (dirs: string[]) => {
    for (const d of new Set(dirs)) await loadDir(d);
  }, [loadDir]);

  const renameEntry = useCallback(async (rel: string, kind: 'folder' | 'note' | 'file') => {
    const vFile = vaultFileOf(rel);
    if (vFile !== null) {
      // 保险库里的凭据文档：同一个分组内改名（密文不动）
      const stem = vFile.slice(vFile.lastIndexOf('/') + 1).replace(/\.md(\.enc)?$/i, '');
      const title = await promptText('重命名凭据文档', stem);
      if (!title || title === stem) return;
      if (currentNote === rel) await flushPendingSave();
      try {
        const r = await api.lockboxFileRename(vFile, title);
        await refreshBox();
        if (currentNote === rel) setCurrentNote(vaultFileRel(r.file));
      } catch (e) {
        showToast('重命名失败：' + (e as Error).message);
      }
      return;
    }
    if (isVaultPath(rel)) return; // 保险库节点 / 分组文件夹不参与笔记库的重命名（分组改名在凭据面板里）
    const base = rel.slice(rel.lastIndexOf('/') + 1);
    const dot = base.lastIndexOf('.');
    const stem = kind === 'folder' || dot <= 0 ? base : base.slice(0, dot);
    const title = await promptText(kind === 'folder' ? '重命名笔记本' : '重命名', stem);
    if (!title || title === stem) return;
    const dir = rel.slice(0, rel.lastIndexOf('/'));
    let newRel = rel;
    try {
      if (kind === 'note') await flushPendingSave(); // 先落盘再改名
      if (kind === 'folder') newRel = (await api.folderRename(rel, title)).relPath;
      else if (kind === 'note') newRel = (await api.noteRename(rel, title)).relPath;
      else newRel = (await api.fileRename(rel, title)).relPath;
    } catch (e) {
      showToast('重命名失败：' + (e as Error).message);
      return;
    }
    await reloadDirs([dir]);
    // 被改名的是当前打开的笔记：重新读取（它的附件层级随之改名，正文里的附件链接已更新）
    if (currentNote === rel) {
      if (kind === 'note') await openNote(newRel);
      else setCurrentNote(newRel);
    }
    if (currentDir === rel || currentDir.startsWith(rel + '/')) setCurrentDir(newRel);
  }, [promptText, reloadDirs, currentNote, currentDir, showToast, flushPendingSave, openNote, refreshBox]);

  const deleteEntry = useCallback(async (rel: string, kind: 'folder' | 'note' | 'file') => {
    const vFile = vaultFileOf(rel);
    if (vFile !== null) {
      // 保险库里的凭据文档：删除密文文件（不可恢复）；正打开着它就一并关掉
      const name = vFile.slice(vFile.lastIndexOf('/') + 1).replace(/\.md(\.enc)?$/i, '');
      if (!window.confirm(`删除保险库里的凭据文档「${name}」？删除后无法恢复。`)) return;
      if (currentNote === rel) discardPendingSave();
      else await flushPendingSave();
      try {
        await api.lockboxFileDelete(vFile);
      } catch (e) {
        showToast('删除失败：' + (e as Error).message);
        return;
      }
      if (currentNote === rel) {
        openSeq.current++;
        setCurrentNote(null);
        setBody('');
      }
      await refreshBox();
      showToast('已删除');
      return;
    }
    if (isVaultPath(rel)) return; // 保险库节点 / 分组文件夹只能在凭据面板里删除（删除分组不删文件）
    const n = kind === 'folder' ? '笔记本（含全部子内容）' : kind === 'note' ? '笔记（连同它的图片和附件）' : '文件';
    if (!window.confirm(`删除${n} ${rel}？此操作将文件与引擎条目一并删除。`)) return;
    const dir = rel.slice(0, rel.lastIndexOf('/'));
    const openGone = currentNote === rel || (kind === 'folder' && currentNote?.startsWith(rel + '/'));
    if (openGone) discardPendingSave(); // 当前笔记即将删除：丢弃未保存输入，避免自动保存把它重新写出来
    else await flushPendingSave();
    try {
      if (kind === 'folder') await api.folderDelete(rel);
      else if (kind === 'note') await api.noteDelete(rel);
      else await api.fileDelete(rel);
    } catch (e) {
      showToast('删除失败：' + (e as Error).message);
      return;
    }
    if (openGone) {
      setCurrentNote(null);
      setBody('');
    }
    await reloadDirs([dir, currentDir]);
    showToast('已删除');
  }, [reloadDirs, currentNote, currentDir, showToast, discardPendingSave, flushPendingSave, refreshBox]);

  /** 在保险库的某个分组里新建一份凭据文档（加密入库），并直接在编辑器里打开 */
  const createVaultDoc = useCallback(
    async (rel: string) => {
      const g = vaultDropGroupOf(rel);
      if (g === undefined) return;
      if (!boxStatus?.unlocked && !(await unlockFlow())) return;
      try {
        const r = await api.lockboxFileCreate(g || null, '新建凭据', '');
        await refreshBox();
        await openNote(vaultFileRel(r.file));
      } catch (e) {
        showToast('新建失败：' + (e as Error).message);
      }
    },
    [boxStatus, unlockFlow, refreshBox, openNote, showToast],
  );

  const moveEntry = useCallback(async (rel: string, newParent: string) => {
    // 保险库里的文件只能在保险库的分组之间移动（换子文件夹，密文不动）；不能拖进笔记本（那等于把密文当笔记）
    const vFile = vaultFileOf(rel);
    if (vFile !== null) {
      const g = vaultDropGroupOf(newParent);
      if (g === undefined) {
        showToast('保险库里的文件只能在保险库的分组之间移动');
        return;
      }
      try {
        if (currentNote === rel) await flushPendingSave(); // 正编辑着它：先把输入加密落盘，再挪文件
        const r = await api.lockboxFileSetGroup(vFile, g || null);
        await refreshBox();
        if (currentNote === rel) setCurrentNote(vaultFileRel(r.file)); // 编辑器继续跟着这份文档（路径已换分组）
        showToast(g ? `已移动到「${g}」` : '已移动到「未分组」');
      } catch (e) {
        showToast('移动失败：' + (e as Error).message);
      }
      return;
    }
    // 笔记本里的条目拖进保险库 = 复制一份按主口令加密入库（原笔记不动）
    const vGroup = vaultDropGroupOf(newParent);
    if (vGroup !== undefined) {
      if (isVaultPath(rel)) return;
      await dropToVault([rel], vGroup);
      return;
    }
    if (isVaultPath(rel) || isVaultPath(newParent)) return;
    const oldDir = rel.slice(0, rel.lastIndexOf('/'));
    if (oldDir === newParent) return;
    try {
      await flushPendingSave(); // 先落盘再移动
      const r = await api.vaultMove(rel, newParent);
      await reloadDirs([oldDir, newParent]);
      if (currentNote === rel) setCurrentNote(r.relPath);
      showToast(`已移动到 ${newParent || '全部笔记'}`);
    } catch (e) {
      showToast('移动失败：' + (e as Error).message);
    }
  }, [reloadDirs, currentNote, currentDir, showToast, flushPendingSave, refreshBox, status, unlockFlow, boxStatus]);

  const revealEntry = useCallback((rel: string) => {
    void api.fileReveal(rel);
  }, []);

  // 快捷键：Ctrl+S 保存 / Ctrl+P 搜索 / Ctrl+R 预览分屏（TODO 2.3）/ Esc 退出分屏
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void manualSave();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        setSearchOpen(true);
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        if (currentNote) setSplitPreview((v) => !v);
      }
      if (e.key === 'Escape' && splitPreview && !dialog) {
        setSplitPreview(false);
      }
      // 工作区页面开着时 Esc 回到笔记工作区（页面里有输入框焦点时同样生效；系统对话框 / 右键菜单另算）
      if (e.key === 'Escape' && launchKind && !dialog) {
        setLaunchKind(null);
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [manualSave, currentNote, splitPreview, dialog, launchKind]);

  // M4：拖入文件 / 粘贴文件 → 落到「对应的文件夹」：
  //   · 拖到目录树的某一行上 → 由 FolderTree 的行级 drop 先处理（stopPropagation），进那一行对应的文件夹
  //   · 拖到窗口其它位置（编辑区 / 空白处）→ 进当前选中的目录
  //   · 目标是保险库（或它的分组文件夹）→ 先解锁，再按主口令加密入库（lockbox_file_import_paths），不走笔记库
  //   · 目标是笔记本文件夹 → 走 vault.importExternal（写路径铁律）
  // 文件路径经 preload 的 webUtils.getPathForFile 取（Electron 32 起 File.path 已移除，取不到就是空串）。
  const filesOf = (list: FileList | File[] | undefined | null): string[] => {
    const out: string[] = [];
    for (const f of Array.from(list ?? [])) {
      const p = window.api.pathForFile?.(f) ?? '';
      if (p) out.push(p);
    }
    return out;
  };
  /** 把一批条目（笔记本里的相对路径）复制进保险库并按主口令加密；group '' = 未分组 */
  const dropToVault = useCallback(
    async (rels: string[], group: string) => {
      try {
        if (!boxStatus?.configured) {
          showToast('请先设置保险库：主口令和找回邮箱');
          setLaunchKind('keys');
          return;
        }
        if (!boxStatus.unlocked) {
          const ok = await unlockFlow();
          if (!ok) return;
        }
        // 先把正在编辑的内容落盘，再读文件加密 —— 否则入库的是上一次自动保存时的旧内容
        await flushPendingSave();
        const root = status?.root ?? '';
        const paths = rels.map((r) => (root ? `${root}/${r}` : r));
        const r = await api.lockboxFileImportPaths(paths, group);
        const n = r.imported.length;
        const bad = r.failed.length;
        await refreshBox();
        showToast((n > 0 ? `已加密存入保险库${group ? `「${group}」` : ''} ${n} 个` : '') + (bad > 0 ? `${n > 0 ? '，' : ''}${bad} 个未导入（${r.failed[0]?.error ?? ''}）` : '') || '没有可导入的文件');
      } catch (err) {
        showToast('导入保险库失败：' + (err as Error).message);
      }
    },
    [boxStatus, status, unlockFlow, refreshBox, showToast, flushPendingSave],
  );
  /** 外部文件（绝对路径）落到某个目录：保险库 → 加密入库；笔记本文件夹 → 复制进该文件夹（同名不覆盖，自动加 -2） */
  const dropFilesTo = useCallback(
    async (rel: string, files: string[]) => {
      if (files.length === 0) {
        showToast('没拿到文件路径（拖入的可能是文本或文件夹以外的内容）');
        return;
      }
      const vGroup = vaultDropGroupOf(rel);
      if (vGroup !== undefined) {
        try {
          if (!boxStatus?.configured) {
            showToast('请先设置保险库：主口令和找回邮箱');
            setLaunchKind('keys');
            return;
          }
          if (!boxStatus.unlocked) {
            const ok = await unlockFlow();
            if (!ok) return;
          }
          const r = await api.lockboxFileImportPaths(files, vGroup);
          await refreshBox();
          const n = r.imported.length;
          const bad = r.failed.length;
          showToast((n > 0 ? `已加密存入保险库${vGroup ? `「${vGroup}」` : ''} ${n} 个` : '') + (bad > 0 ? `${n > 0 ? '，' : ''}${bad} 个未导入（${r.failed[0]?.error ?? ''}）` : '') || '没有可导入的文件');
        } catch (err) {
          showToast('导入保险库失败：' + (err as Error).message);
        }
        return;
      }
      if (isVaultPath(rel)) return;
      try {
        // 目标是锁着的私密笔记本：先解锁（私密笔记本与保险库共用同一个解锁会话），没解锁就不往里放
        if (isLocked(rel)) {
          const ok = await unlockFlow();
          if (!ok) return;
        }
        const r = await api.importExternal(files, rel);
        await loadDir(rel);
        await loadDir('');
        const base = (x: string) => x.slice(Math.max(x.lastIndexOf('/'), x.lastIndexOf('\\')) + 1);
        const names = r.imported.map(base);
        // 与拖入文件的名字对不上的 = 目标里已有同名条目、被自动改过名的那几个（点名说清，别让用户以为全都改了名）
        const srcNames = new Set(files.map(base));
        const renamed = names.filter((n) => !srcNames.has(n));
        showToast(`已放入 ${rel || '全部笔记'}：${names.slice(0, 3).join('、')}${names.length > 3 ? ` 等 ${names.length} 项` : ''}${renamed.length ? `（同名未覆盖，改名为 ${renamed.slice(0, 3).join('、')}${renamed.length > 3 ? ` 等` : ''}）` : ''}`);
      } catch (err) {
        showToast('导入失败：' + (err as Error).message);
      }
    },
    [boxStatus, unlockFlow, refreshBox, loadDir, showToast, isLocked],
  );
  useEffect(() => {
    const h = async (e: DragEvent) => {
      e.preventDefault();
      if (e.defaultPrevented) return; // 目录树的行级 drop 已处理
      // 目录树内部的拖动（笔记 / 笔记本换位置）落到了文件夹以外的位置：不算导入，也不提示
      if (e.dataTransfer?.types.includes('text/mdk-tree')) return;
      await dropFilesTo(currentDir, filesOf(e.dataTransfer?.files));
    };
    const prevent = (e: DragEvent) => e.preventDefault();
    window.addEventListener('drop', h as unknown as EventListener);
    window.addEventListener('dragover', prevent as unknown as EventListener);
    return () => {
      window.removeEventListener('drop', h as unknown as EventListener);
      window.removeEventListener('dragover', prevent as unknown as EventListener);
    };
  }, [currentDir, dropFilesTo]);

  // 粘贴文件（剪贴板里是文件而不是文字）→ 进当前选中的目录；目标是保险库 → 加密入库。
  // 编辑器里粘贴文件由 Editor 自己处理（落盘并插入链接，会阻止默认行为），这里让开
  // 目标目录用一个 ref 记着：粘贴事件到来时取最新的 currentDir，不必因为切换目录而反复解除 / 重新监听
  const currentDirRef = useRef(currentDir);
  currentDirRef.current = currentDir;
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const files = filesOf(e.clipboardData?.files);
      if (files.length === 0) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA'].includes(t.tagName))) {
        if (t.closest('.cm-host')) return; // 编辑器已处理
      }
      e.preventDefault();
      void dropFilesToRef.current(currentDirRef.current, files);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);
  /** 目录树右键「粘贴文件到这里」：把这一行设为当前目录，再让主窗口执行一次粘贴（页面照常收到 paste 事件并落到这个目录） */
  const pasteFilesTo = useCallback(async (rel: string) => {
    if (vaultFileOf(rel) !== null) return; // 保险库里的文件行不是落点（落点 = 笔记本文件夹 / 保险库节点 / 分组文件夹）
    const parent = rel.slice(0, rel.lastIndexOf('/'));
    if (parent) setExpanded((prev) => (prev.has(parent) ? prev : new Set(prev).add(parent)));
    setCurrentDir(rel);
    currentDirRef.current = rel; // setState 要到下一次渲染才生效，粘贴事件可能先到：先记下来
    try {
      await api.mainPaste();
    } catch (err) {
      showToast('粘贴失败：' + (err as Error).message);
    }
  }, [showToast]);

  // 回调保持稳定（内部读 ref 拿最新值）：目录树是 memo 组件，父组件因提示 / 同步状态等重渲染时不带着整棵树重渲染
  const dropFilesToRef = useRef(dropFilesTo);
  dropFilesToRef.current = dropFilesTo;
  const onDropFiles = useCallback((rel: string, files: File[]) => void dropFilesToRef.current(rel, filesOf(files)), []);
  const onOpenVaultPanel = useCallback(() => setLaunchKind('keys'), []);
  // 在凭据面板里打开某个文件（树里右键 →「在凭据面板中查看」）
  const onOpenVaultFile = useCallback((file: string) => {
    setBoxOpenFile(file);
    setLaunchKind('keys');
  }, []);
  // 锁定保险库：先把编辑器里没落盘的输入加密存掉；锁定 = 用户要收起凭据，编辑器里开着的凭据文档一并关掉（明文不再留在界面上）
  const onLockVault = useCallback(() => {
    void (async () => {
      try {
        await flushPendingSave();
      } catch {
        /* 存不进去（拿不到主口令）就丢弃这份输入：锁定之后明文不该再留在界面上 */
        discardPendingSave();
      }
      await api.lockboxLock();
      if (currentNote && vaultFileOf(currentNote) !== null) {
        openSeq.current++;
        setCurrentNote(null);
        setBody('');
        setDirty(false);
      }
      setBoxOpenFile(null);
      await refreshBox();
    })();
  }, [flushPendingSave, discardPendingSave, currentNote, refreshBox]);
  // 解锁会话到期自动上锁：编辑器里开着、又没有未保存输入的凭据文档自动关掉（有未保存输入的留着，保存时会要求重新解锁）
  useEffect(() => {
    if (boxStatus && !boxStatus.unlocked && currentNote && vaultFileOf(currentNote) !== null && !dirty) {
      openSeq.current++;
      setCurrentNote(null);
      setBody('');
    }
  }, [boxStatus, currentNote, dirty]);
  const onTogglePrivate = useCallback(
    (rel: string, on: boolean) => {
      void api.privateFoldersSet(rel, on).then((r) => {
        setPrivateList(r.list);
        showToast(on ? '已设为私密' : '已取消私密');
      });
    },
    [showToast],
  );
  // 凭据面板的入参同样保持稳定：面板打开期间，主界面因提示 / 同步状态重渲染时不带着整个面板重渲染
  const closeLaunch = useCallback(() => setLaunchKind(null), []);
  const onBoxChanged = useCallback(() => void refreshBox(), [refreshBox]);
  const clearBoxOpenFile = useCallback(() => setBoxOpenFile(null), []);

  // 根目录条目：最上面固定一个「保险库」节点（虚拟路径，不对应笔记库里的文件；若用户真有同名文件夹则不重复加）
  const rootEntries = useMemo(() => {
    const real = tree[''] ?? [];
    if (real.some((e) => e.relPath === VAULT_REL)) return real;
    return [{ name: VAULT_REL, relPath: VAULT_REL, kind: 'folder' as const }, ...real];
  }, [tree]);
  // 保险库节点 = 分组文件夹（一个分组一个子文件夹，与磁盘布局一致）+ 未分组的文件；每个分组文件夹展开 = 该分组的加密文件。
  // 未解锁时为空（由 isLocked 隐藏）。文件的 kind 用 'note'：树里点击后交给 openNote（它识别保险库路径 → 打开凭据面板并弹出文件详情）
  const treeForUi = useMemo(() => {
    const t: Record<string, DirEntry[]> = { ...tree };
    const groupRows: DirEntry[] = boxGroups.map((g) => ({ name: g, relPath: vaultGroupRel(g), kind: 'folder' as const }));
    const ungrouped: DirEntry[] = boxFiles
      .filter((f) => !f.group || f.group === '未分组')
      .map((f) => ({ name: f.name, relPath: vaultFileRel(f.file), kind: 'note' as const, size: f.size }));
    t[VAULT_REL] = [...groupRows, ...ungrouped];
    for (const g of boxGroups) {
      t[vaultGroupRel(g)] = boxFiles
        .filter((f) => f.group === g)
        .map((f) => ({ name: f.name, relPath: vaultFileRel(f.file), kind: 'note' as const, size: f.size }));
    }
    return t;
  }, [tree, boxFiles, boxGroups]);

  // 编辑器头日期（当前笔记 mtime，来自左侧树已加载的目录条目；找不到则不显示）
  const edDate = useMemo(() => {
    let mtime: number | undefined;
    for (const entries of Object.values(tree)) {
      const hit = entries.find((n) => n.relPath === currentNote);
      if (hit) { mtime = hit.mtime; break; }
    }
    if (!mtime) return '';
    const d = new Date(mtime);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }, [tree, currentNote]);

  // 编辑器里当前打开的是不是保险库里的凭据文档（是 → 读写都走主进程加解密，不收明文附件）
  const vaultDocFile = currentNote ? vaultFileOf(currentNote) : null;

  if (!status || !status.initialized) {
    return <FirstRun onDone={refreshAll} />;
  }

  return (
    <div className="app">
      <Toolbar
        page={launchKind}
        onTogglePage={toggleLaunch}
        onShowNotes={() => setLaunchKind(null)}
        onSearch={() => setSearchOpen(true)}
        onOpenSync={() => void api.syncNow()}
        onOpenSettings={() => setSettingsOpen(true)}
        syncState={syncState}
        theme={resolved}
        onTheme={setThemePref}
        showToast={showToast}
      />
      <div className={'body' + (launchKind ? ' has-page' : '')}>
        {launchKind === 'keys' ? (
          <KeysPanel
            embedded
            onClose={closeLaunch}
            showToast={showToast}
            onChanged={onBoxChanged}
            openFile={boxOpenFile}
            onOpenedFile={clearBoxOpenFile}
          />
        ) : launchKind === 'apps' || launchKind === 'nav' ? (
          <Launchpad kind={launchKind} embedded onClose={() => setLaunchKind(null)} showToast={showToast} prompt={promptText} />
        ) : null}
        <aside className="sidebar">
          <div className="side-section">VAULT 目录</div>
          <FolderTree
            entries={rootEntries}
            tree={treeForUi}
            expanded={expanded}
            currentDir={currentDir}
            onOpenDir={openDir}
            onToggleExpand={toggleExpand}
            onOpenNote={openNote}
            onOpenFile={setPreviewPath}
            onNewNote={createNote}
            onNewFolder={createFolder}
            onRenameEntry={renameEntry}
            onDeleteEntry={deleteEntry}
            onMoveEntry={moveEntry}
            onDropFiles={onDropFiles}
            onPasteFiles={pasteFilesTo}
            onReveal={revealEntry}
            toast={showToast}
            privateList={privateList}
            isLocked={isLocked}
            vaultRel={VAULT_REL}
            boxUnlocked={!!boxStatus?.unlocked}
            onOpenVaultPanel={onOpenVaultPanel}
            onOpenVaultFile={onOpenVaultFile}
            onNewVaultDoc={createVaultDoc}
            onLockVault={onLockVault}
            onTogglePrivate={onTogglePrivate}
          />
          <div className="vault-path">
            <span>📁</span>
            <span className="vp-name" title={status.root}>{status.root}</span>
            <span>· 明文 Vault</span>
          </div>
        </aside>
        <section className="editor">
          {previewPath ? (
            <Preview relPath={previewPath} theme={resolved} onClose={() => setPreviewPath(null)} />
          ) : currentNote ? (
            <>
              <div className="ed-head">
                <div className="ed-title">
                  {vaultDocFile !== null
                    ? currentNote.split('/').pop()!.replace(/\.md(\.enc)?$/i, '')
                    : currentNote.split('/').pop()}
                  {vaultDocFile !== null && (
                    <span className="ed-vault" title="这份文档存放在保险库里，按主口令加密保存（磁盘上只有密文）；修改后自动加密存回">
                      🔐 保险库文档{!boxStatus?.unlocked ? ' · 已锁定（保存时会要求重新输入主口令）' : ' · 加密保存'}
                    </span>
                  )}
                </div>
                <div className="ed-meta">
                  <span>{currentNote}</span>
                  {edDate && <span>{edDate}</span>}
                  <span className="right">
                    <button className={splitPreview ? 'active' : ''} title="源码|渲染分屏 (Ctrl+R)" onClick={() => setSplitPreview((v) => !v)}>
                      预览
                    </button>
                    {vaultDocFile === null && (
                      <>
                        <button title="插入图片（也可直接粘贴图片；文件放进这篇笔记自己的附件层级：<笔记名>.assets 文件夹）" onClick={() => void insertMedia('image')}>插图</button>
                        <button title="插入附件（PDF、Office 等任意文件，放进这篇笔记自己的附件层级：<笔记名>.assets 文件夹）" onClick={() => void insertMedia('file')}>附件</button>
                      </>
                    )}
                    <button title="插入网页链接 (Ctrl+K)" onClick={() => void insertLink()}>链接</button>
                    <button title={vaultDocFile !== null ? '重命名凭据文档（同一个分组内）' : '重命名笔记'} onClick={() => void renameNote()}>重命名</button>
                    <button title={vaultDocFile !== null ? '删除这份保险库文档（不可恢复）' : '删除笔记'} onClick={() => void deleteNote()}>删除</button>
                    {vaultDocFile === null && <button title="版本历史" onClick={() => setHistoryOpen(true)}>版本</button>}
                    <button title="保存 (Ctrl+S)" onClick={() => void manualSave()}>保存</button>
                  </span>
                </div>
              </div>
              <div className="ed-body-wrap">
                {splitPreview ? (
                  <div className="editor-split">
                    <Editor ref={editorRef} value={body} onChange={onEdit} path={currentNote} theme={resolved} onInsertFiles={insertDroppedFiles} />
                    <MdPreview
                      relPath={currentNote}
                      theme={resolved}
                      text={vaultDocFile !== null ? body : undefined}
                      onClose={() => setSplitPreview(false)}
                      onOpenNote={(p) => void openNote(p)}
                      onOpenFile={(p) => setPreviewPath(p)}
                    />
                  </div>
                ) : (
                  <Editor ref={editorRef} value={body} onChange={onEdit} path={currentNote} theme={resolved} onInsertFiles={insertDroppedFiles} />
                )}
              </div>
              <div className="ed-status">
                <span>{body.length} 字</span>
                <span className="right">
                  <span className={dirty ? 'dirty' : 'saved'}>{dirty ? '未保存' : '已保存'}</span>
                  <span>
                    {vaultDocFile !== null
                      ? '保险库文档：修改后自动按主口令加密保存 · Ctrl+S 保存 · Ctrl+R 预览'
                      : 'Ctrl+S 保存 · Ctrl+P 搜索 · Ctrl+R 预览 · 可直接粘贴图片'}
                  </span>
                </span>
              </div>
            </>
          ) : (
            <div className="editor-empty">选择左侧笔记开始编辑；Ctrl+P 全文搜索，Ctrl+S 保存</div>
          )}
        </section>
        {searchOpen && (
          <SearchPanel onClose={() => setSearchOpen(false)} onOpenNote={(p) => { void openNote(p); setSearchOpen(false); }} />
        )}
      </div>
      {settingsOpen && (
        <SettingsPanel
          onClose={() => setSettingsOpen(false)}
          themePref={themePref}
          onThemePref={setThemePref}
          accent={accent}
          onAccent={setAccent}
          showToast={showToast}
        />
      )}
      {historyOpen && currentNote && <NoteHistory relPath={currentNote} onClose={() => setHistoryOpen(false)} />}
      {dialog && (
        <InputDialog
          title={dialog.title}
          initial={dialog.value}
          password={dialog.password}
          onSubmit={(v) => {
            dialog.resolve(v);
            setDialog(null);
          }}
          onCancel={() => {
            dialog.resolve(null);
            setDialog(null);
          }}
        />
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
