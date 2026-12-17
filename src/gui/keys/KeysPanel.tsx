// 凭据面板（全屏，与应用导航同风格）：保险库的设置 / 锁定 / 找回 / 解锁后的文件保险库。
// - 未设置：设置主口令 + 找回邮箱 + 发信邮箱（SMTP），创建后把找回码发到邮箱
// - 已锁定：输入主口令；「忘记密钥 → 通过邮箱找回」= 把找回码发到邮箱 → 输入找回码解锁 → 设置新口令
// - 已解锁：文件保险库 —— 📥 导入文件即按主口令加密保存；分组 tab 直接管文件卡片；
//   点卡片看解密全文（链接可点击、文本可选中复制、每行可一键复制）
// 数据只经主进程读写（未解锁时主进程直接拒绝），本组件只在内存里持有解密后的明文，不写 localStorage。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type VaultFileT, type VaultMailT, type VaultStatusT } from '../../ipc';
import { DEFAULT_GROUP, copyToClipboard, linkify } from './vaultShared';

type Phase = 'loading' | 'setup' | 'locked' | 'ready';

type CtxMenu =
  | { t: 'group'; x: number; y: number; title: string }
  | { t: 'bg'; x: number; y: number }
  | null;

type FileItem = VaultFileT;

interface MailDraft {
  host: string;
  port: string;
  security: VaultMailT['security'];
  user: string;
  password: string;
  email: string;
}


const EMPTY_MAIL: MailDraft = { host: '', port: '465', security: 'ssl', user: '', password: '', email: '' };

function mailFromDraft(d: MailDraft): VaultMailT | null {
  const host = d.host.trim();
  const user = d.user.trim();
  const port = Number(d.port);
  if (!host || !user || !Number.isFinite(port) || port <= 0) return null;
  return { host, port: Math.round(port), security: d.security, user };
}

/** 常见邮箱的 SMTP 提示（只是占位提示，具体以邮箱设置页为准） */
const SMTP_HINTS: Record<string, { host: string; port: string; tip: string }> = {
  qq: { host: 'smtp.qq.com', port: '465', tip: 'QQ 邮箱：设置 → 账号 → 开启 SMTP，生成授权码作为密码' },
  '163': { host: 'smtp.163.com', port: '465', tip: '163 邮箱：设置 → POP3/SMTP 开启，新增授权密码' },
  gmail: { host: 'smtp.gmail.com', port: '465', tip: 'Gmail：开启两步验证后生成「应用专用密码」' },
  outlook: { host: 'smtp-mail.outlook.com', port: '587', tip: 'Outlook 个人账号已停用基础认证，建议改用 QQ / 163 邮箱' },
  '126': { host: 'smtp.126.com', port: '465', tip: '126 邮箱：开启 SMTP 并使用授权密码' },
  aliyun: { host: 'smtp.aliyun.com', port: '465', tip: '阿里邮箱：开启 SMTP 并使用授权码' },
};

function hintFor(user: string): string | null {
  const domain = user.split('@')[1]?.toLowerCase() ?? '';
  if (!domain) return null;
  const key = Object.keys(SMTP_HINTS).find((k) => domain.includes(k));
  return key ? SMTP_HINTS[key]!.tip : null;
}

function autofillMail(d: MailDraft): MailDraft {
  const domain = d.user.split('@')[1]?.toLowerCase() ?? '';
  if (d.host) return d;
  const key = Object.keys(SMTP_HINTS).find((k) => domain.includes(k));
  if (!key) return d;
  const h = SMTP_HINTS[key]!;
  return { ...d, host: h.host, port: h.port, security: key === 'outlook' ? 'starttls' : 'ssl' };
}

/** 文件卡片：memo 组件 —— 搜索输入、勾选别的卡片、开关详情时，内容没变的卡片不重新渲染（文件多时差别明显） */
const FileCard = React.memo(function FileCard(p: {
  it: FileItem;
  /** 开头一段明文（主进程给的摘要） */
  head?: string;
  /** 解不开时的原因 */
  error?: string;
  selected: boolean;
  detailOpen: boolean;
  /** 「全部」tab 下非未分组的文件要标出所属分组 */
  showGroup: string | null;
  /** 不加密模式：明文是常态，卡片标「📄 明文」而不是警告 */
  plainMode?: boolean;
  onToggle: (it: FileItem, range: boolean) => void;
  onOpen: (it: FileItem) => void;
  onMenu: (it: FileItem, ev: React.MouseEvent) => void;
}): React.ReactElement {
  const { it, head = '', error, selected, detailOpen, showGroup, plainMode = false, onToggle, onOpen, onMenu } = p;
  const preview = useMemo(() => head.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 4).join('\n'), [head]);
  return (
    <div
      className={'kp-fcard' + (it.encrypted ? ' enc' : ' plain') + (detailOpen ? ' on' : '') + (selected ? ' sel' : '')}
      title={it.encrypted ? '已加密（openssl 兼容）' : plainMode ? '明文文件（不加密模式）' : '明文文件（未加密）'}
      onClick={(ev) => {
        if (ev.shiftKey || ev.ctrlKey || ev.metaKey) {
          onToggle(it, ev.shiftKey);
          return;
        }
        void onOpen(it);
      }}
      onContextMenu={(ev) => onMenu(it, ev)}
    >
      <div className="kp-fcard-head">
        <input
          className="kp-fcheck"
          type="checkbox"
          readOnly
          checked={selected}
          title={selected ? '取消选中' : '选中（可多选后批量移动 / 删除；Shift 勾选 = 范围）'}
          onClick={(ev) => {
            ev.stopPropagation();
            onToggle(it, ev.shiftKey);
          }}
        />
        <span className="kp-fbadge">{it.encrypted ? '🔒 已加密' : plainMode ? '📄 明文' : '⚠ 明文'}</span>
        <span className="kp-fsize">
          {showGroup ? `${showGroup} · ` : ''}
          {(it.size / 1024).toFixed(1)} KB
        </span>
      </div>
      <div className="kp-fcard-title" title={it.name}>
        {it.name}
      </div>
      <pre className="kp-fcard-preview">{error ? '（无法解密：' + error + '）' : preview}</pre>
    </div>
  );
});

/** 详情里的一行：memo 组件 —— 几千行的长文件打开后，复制 / 滚动不会让每一行都重新排版 */
const DetailLine = React.memo(function DetailLine(p: { line: string; onCopy: (text: string, tip: string) => void }): React.ReactElement {
  const { line, onCopy } = p;
  const blank = line.trim() === '';
  return (
    <div className="kp-detail-row kp-file-line">
      <span className="v kp-file-text">
        {linkify(line).map((part, j) =>
          typeof part === 'string' ? (
            part
          ) : (
            <a key={j} href={part.url} title={`${part.url}（在浏览器中打开）`} onClick={(ev) => { ev.preventDefault(); void api.openExternal(part.url); }}>
              {part.url} ↗
            </a>
          ),
        )}
        {blank ? '\u00a0' : null}
      </span>
      {!blank && <button title="复制这一行" onClick={() => onCopy(line, '已复制这一行')}>⧉</button>}
    </div>
  );
});

/** 详情一次最多排这么多行；更长的文件先排前一段，点「显示全部」再排完（几千行的小按钮 + 链接识别一次排完会卡一下） */
const DETAIL_MAX_LINES = 1500;

export const KeysPanel = React.memo(function KeysPanel(p: {
  onClose: () => void;
  showToast: (m: string) => void;
  onChanged: () => void;
  /** 目录树点了保险库里的某个文件：面板打开后直接弹出该文件的详情（App 传文件名，展示完回调清掉） */
  openFile?: string | null;
  onOpenedFile?: () => void;
  /** 内嵌在主窗口工作区（工具栏以下）展示：不盖住工具栏、不触发窗口最大化 / 还原 */
  embedded?: boolean;
}): React.ReactElement {
  const [status, setStatus] = useState<VaultStatusT | null>(null);
  // 分组登记名单（含空分组；文件分组与旧版凭据条目共用一张名单）
  const [groups, setGroups] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [ctx, setCtx] = useState<CtxMenu>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const pRef = useRef(p);
  pRef.current = p;

  // 应用内确认框：不用原生 window.confirm —— 它同步阻塞渲染进程，在全屏面板下弹窗还可能被压在后面看不见，表现成整个界面“卡死”
  const [confirmBox, setConfirmBox] = useState<{ title: string; okText: string; resolve: (ok: boolean) => void } | null>(null);
  // okText：确认按钮文案（删除类默认「确认删除」，加密等非破坏操作应传「确认加密」等，避免误导读）
  const confirmAsk = (title: string, okText = '确认删除') => new Promise<boolean>((resolve) => setConfirmBox({ title, okText, resolve }));
  // —— 文件保险库：保险库\凭据\<分组>\*.md.enc，每文件一张固定尺寸卡片，按主口令加密（openssl 兼容），分组 = 子文件夹 ——
  const [files, setFiles] = useState<VaultFileT[]>([]);
  // 卡片摘要：每个文件只取开头一段，由主进程批量给出（同一解锁会话里每个文件只解密一次）。
  // 全文只在打开详情时单独取，内容搜索也在主进程里做 —— 渲染进程不再持有全部文件的明文：
  // 文件多 / 文件大时，输入、勾选、滚动不会被大字符串的拆分与比对拖慢。
  const [fileHeads, setFileHeads] = useState<Record<string, string>>({});
  const [fileErrors, setFileErrors] = useState<Record<string, string>>({});
  const [contentHits, setContentHits] = useState<{ q: string; files: Set<string> } | null>(null);
  const reloadSeq = useRef(0);
  const [fileDetail, setFileDetail] = useState<{ item: FileItem; text: string } | null>(null);
  const [fileBusy, setFileBusy] = useState<string | null>(null);
  const [fileMenu, setFileMenu] = useState<{ item: FileItem; x: number; y: number } | null>(null);
  const openFileMenu = useCallback((item: FileItem, ev: React.MouseEvent) => {
    ev.preventDefault(); // 不弹出浏览器默认菜单，也不让空白处的右键菜单再弹一层
    ev.stopPropagation();
    setFileMenu({ item, x: ev.clientX, y: ev.clientY });
  }, []);
  // 批量选中（文件卡片）：勾选框切换（Shift 勾选 = 范围），Ctrl+A / 「全选」按钮作用于当前 tab + 搜索过滤后的文件
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [moving, setMoving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const reloadFiles = useCallback(async () => {
    // 连续两次刷新（如解锁 + 外部改动同时触发）时只认最后一次的结果，避免旧结果后到把新列表盖掉
    const seq = ++reloadSeq.current;
    try {
      let list = await api.lockboxFiles();
      // 保险库里的文件一律按主口令加密：解锁期间新放进来的明文在这里顺手加密（主进程逐个解密校验后才删明文）。
      // 找回码会话没有主口令，加密会失败 —— 明文照常显示，不打断。不加密模式（v4.5）本来就是明文，不走这里。
      const plainMode = (await api.lockboxStatus().catch(() => null))?.plain === true;
      if (!plainMode && list.some((x) => !x.encrypted)) {
        try {
          const r = await api.lockboxFileEncryptAll();
          if (r.count > 0) list = await api.lockboxFiles();
        } catch {
          /* 没有主口令：保持明文展示 */
        }
      }
      if (seq !== reloadSeq.current) return;
      setFiles(list);
      const pv = await api.lockboxFilePreviews();
      if (seq !== reloadSeq.current) return;
      setFileHeads(pv.heads);
      setFileErrors(pv.errors);
    } catch {
      if (seq === reloadSeq.current) setFiles([]);
    }
  }, []);
  // 解锁 → 读取（并加密）文件；锁定 → 清空（摘要、搜索结果、详情里的明文一并丢掉）；解锁后重新读取
  useEffect(() => {
    if (status?.configured && status.unlocked) void reloadFiles();
    else {
      setFiles([]);
      setFileHeads({});
      setFileErrors({});
      setContentHits(null);
      setFileDetail(null);
    }
  }, [reloadFiles, status?.configured, status?.unlocked]);
  /** 打开一个文件的详情：全文向主进程单独取（主进程里已解过密的直接返回） */
  const openDetail = useCallback(async (it: FileItem) => {
    try {
      setFileDetail({ item: it, text: (await api.lockboxFileRead(it.file)).text });
    } catch (e) {
      pRef.current.showToast('读取失败：' + (e as Error).message);
    }
  }, []);
  // 详情全文只在换文件时拆一次行；超长文件先排前一段（见 DETAIL_MAX_LINES），复制某一行不触发其它行重排
  const detailLines = useMemo(() => (fileDetail ? fileDetail.text.split('\n') : []), [fileDetail]);
  const [detailAll, setDetailAll] = useState(false);
  useEffect(() => setDetailAll(false), [fileDetail?.item.file]);
  const shownLines = detailAll ? detailLines : detailLines.slice(0, DETAIL_MAX_LINES);
  const copyLine = useCallback((text: string, tip: string) => void copyToClipboard(text).then(() => pRef.current.showToast(tip)), []);
  const encryptOneFile = async (it: FileItem, keepPlain = true) => {
    setFileBusy(it.file);
    try {
      await api.lockboxFileEncrypt(it.file, keepPlain);
      await reloadFiles();
      p.showToast(keepPlain ? '已加密「' + it.name + '」（明文保留作备份）' : '已加密「' + it.name + '」并删除明文');
    } catch (e) {
      p.showToast('加密失败：' + (e as Error).message);
    } finally {
      setFileBusy(null);
    }
  };
  const encryptAllFiles = async () => {
    const n = files.filter((x) => !x.encrypted).length;
    if (n === 0) {
      p.showToast('没有明文文件需要加密');
      return;
    }
    if (!(await confirmAsk('把 ' + n + ' 个明文 md 文件按主口令加密？每个文件解密校验通过后删除明文（外部可用 openssl + 同一口令解密查看）。', '确认加密'))) return;
    setFileBusy('*');
    try {
      const r = await api.lockboxFileEncryptAll();
      await reloadFiles();
      const bad = r.failed?.length ?? 0;
      p.showToast(bad > 0 ? `已加密 ${r.count} 个，${bad} 个失败（明文未动）` : `已加密 ${r.count} 个文件并删除明文（外部可用 openssl + 同一口令解密）`);
    } catch (e) {
      p.showToast('加密失败：' + (e as Error).message);
    } finally {
      setFileBusy(null);
    }
  };
  /** 导入文件到保险库：选中的 .md / .txt 按主口令加密入库，已加密的 .md.enc 原样放入；原文件不动，重名自动改名。
   *  进当前 tab 的分组（「全部」= 未分组）；导入后打开第一个文件的详情，让用户马上看到「已加密 + 能看」。 */
  const importFiles = async (group?: string | null) => {
    setCtx(null);
    setFileBusy('import');
    try {
      const g = group === undefined ? (tab === '' || tab === DEFAULT_GROUP ? null : tab) : group;
      const r = await api.lockboxFileImport(g);
      if (r.canceled) return;
      if (g && tab !== g) setTab(g); // 切到导入进去的分组，让用户直接看到
      await reloadFiles();
      if (r.imported.length > 0) {
        const first = (await api.lockboxFiles()).find((x) => x.file === r.imported[0]!.file);
        if (first) {
          try {
            setFileDetail({ item: first, text: (await api.lockboxFileRead(first.file)).text });
          } catch {
            /* 读不出来就不弹详情，列表里照样能看到 */
          }
        }
      }
      const n = r.imported.length;
      const bad = r.failed.length;
      p.showToast(
        (n > 0 ? `已导入并加密 ${n} 个文件` : '') + (bad > 0 ? `${n > 0 ? '，' : ''}${bad} 个未导入（${r.failed[0]!.error}）` : ''),
      );
    } catch (e) {
      p.showToast('导入失败：' + (e as Error).message);
    } finally {
      setFileBusy(null);
    }
  };
  const deleteFile = async (it: FileItem) => {
    if (!(await confirmAsk('删除文件「' + it.file + '」？不可恢复。'))) return;
    try {
      await api.lockboxFileDelete(it.file);
      setFileDetail(null);
      await reloadFiles();
      p.showToast('已删除');
    } catch (e) {
      p.showToast('删除失败：' + (e as Error).message);
    }
  };

  // 应用内的 prompt 不可用（Electron 渲染进程）：用底部的小输入条
  const [ask, setAsk] = useState<{ title: string; value: string; resolve: (v: string | null) => void } | null>(null);

  // —— 锁定态 ——
  const [passcode, setPasscode] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [recoverOpen, setRecoverOpen] = useState(false);
  const [code, setCode] = useState('');
  const [recoverMsg, setRecoverMsg] = useState<string | null>(null);
  const [mailPwd, setMailPwd] = useState('');
  const [needMailPwd, setNeedMailPwd] = useState(false);

  // —— 设置态 ——
  const [pass1, setPass1] = useState('');
  const [pass2, setPass2] = useState('');
  const [mail, setMail] = useState<MailDraft>(EMPTY_MAIL);
  const [mailBusy, setMailBusy] = useState(false);
  const [created, setCreated] = useState<{ recoveryCode: string; mailed: boolean; mailError?: string } | null>(null);
  /** 首次设置时选的存储方式：false = 加密（主口令保护，默认）；true = 不加密（文件明文 .md，不需要口令） */
  const [plainMode, setPlainMode] = useState(false);

  const reload = useCallback(async (): Promise<VaultStatusT | null> => {
    try {
      const st = await api.lockboxStatus();
      setStatus(st);
      if (st.configured && st.unlocked) {
        try {
          setGroups(await api.lockboxGroups());
        } catch {
          setGroups([]);
        }
      } else {
        setGroups([]);
      }
      return st;
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // 目录树点了保险库里的某个文件：文件列表就绪后直接弹出它的详情（App 通过 openFile 传文件名，展示完回调清掉）
  useEffect(() => {
    if (!p.openFile) return;
    const it = files.find((x) => x.file === p.openFile);
    if (!it) return;
    void api
      .lockboxFileRead(it.file)
      .then((r) => setFileDetail({ item: it, text: r.text }))
      .catch(() => {});
    p.onOpenedFile?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.openFile, files]);

  // 关闭：内嵌在工作区时只收起页面（窗口尺寸从未改变）；全屏形态才还原打开前的窗口尺寸。
  // 回调从 pRef 取：close 保持稳定，父组件重渲染时不带着整个面板重渲染
  const close = useCallback(() => {
    pRef.current.onClose();
    if (!pRef.current.embedded) void api.mainWindowRestore().catch(() => {});
  }, []);

  // 返回重新加载的 Promise：需要「列表 / 分组已是最新」再继续的调用方（新建分组后切 tab 等）可以 await
  const changed = useCallback(() => {
    const done = reload();
    pRef.current.onChanged();
    return done;
  }, [reload]);

  // 右键菜单外点击关闭
  useEffect(() => {
    if (!ctx) return;
    const onDown = (e: PointerEvent) => {
      if ((e.target as HTMLElement).closest('.lp-pop')) return;
      setCtx(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [ctx]);

  const phase: Phase = !status ? 'loading' : !status.configured ? 'setup' : !status.unlocked ? 'locked' : 'ready';
  /** 不加密模式（v4.5）：文件明文落盘，没有主口令 / 找回码 / 锁定 */
  const isPlain = status?.plain === true;

  /* ================= 锁定态 ================= */
  const unlock = async () => {
    setError(null);
    setBusy(true);
    try {
      const r = await api.lockboxUnlock(passcode);
      if (!r.ok) {
        setError(r.error ?? '口令错误');
        return;
      }
      setPasscode('');
      await reload();
      p.onChanged();
      // 主进程在解锁的同时把凭据文件夹里的明文按主口令加密了：告诉用户加密了几个 / 几个没成（明文保持原样）
      const enc = r.encryptedFiles ?? 0;
      const encBad = r.encryptFailed ?? 0;
      p.showToast(
        (status?.mustSetPasscode ? '已解锁' : '保险库已解锁') +
          (enc > 0 ? `，已按主口令加密 ${enc} 个文件` : '') +
          (encBad > 0 ? `（${encBad} 个文件加密失败，明文未动）` : ''),
      );
    } finally {
      setBusy(false);
    }
  };

  /** Windows Hello（指纹 / 人脸 / PIN）快捷解锁：主进程唤起系统验证，通过后解封本机封存的主口令 */
  const helloUnlock = async () => {
    setError(null);
    setBusy(true);
    try {
      const r = await api.lockboxHelloUnlock();
      if (!r.ok) {
        setError(r.error ?? '指纹验证未通过');
        return;
      }
      await reload();
      p.onChanged();
      const enc = r.encryptedFiles ?? 0;
      p.showToast(enc > 0 ? `已通过指纹解锁，已按主口令加密 ${enc} 个文件` : '已通过指纹解锁');
    } finally {
      setBusy(false);
    }
  };

  const sendRecovery = async () => {
    setError(null);
    setRecoverMsg(null);
    setBusy(true);
    try {
      const r = await api.lockboxResendRecovery(needMailPwd && mailPwd ? mailPwd : undefined);
      if (r.ok) {
        setRecoverMsg(`找回码已发送到 ${status?.email ?? '你的邮箱'}，请查收（也看看垃圾邮件）`);
        setNeedMailPwd(false);
        setMailPwd('');
      } else {
        setRecoverMsg(r.error ?? '发送失败');
        if ((r.error ?? '').includes('邮箱密码')) setNeedMailPwd(true);
      }
    } finally {
      setBusy(false);
    }
  };

  const recover = async () => {
    setError(null);
    setBusy(true);
    try {
      const r = await api.lockboxRecover(code);
      if (!r.ok) {
        setError(r.error ?? '找回码不正确');
        return;
      }
      setCode('');
      setRecoverOpen(false);
      await reload();
      p.onChanged();
      p.showToast('已通过找回码解锁，请立即设置新的主口令');
      setSettingsOpen(true);
    } finally {
      setBusy(false);
    }
  };

  /* ================= 设置态 ================= */
  const testMail = async () => {
    const m = mailFromDraft(mail);
    if (!m) {
      setError('SMTP 服务器 / 端口 / 账号未填写完整');
      return;
    }
    setError(null);
    setMailBusy(true);
    try {
      const r = await api.mailTest(m, mail.password, mail.email.trim() || undefined);
      p.showToast(r.ok ? '测试邮件已发送，请查收' : `发送失败：${r.error}`);
    } finally {
      setMailBusy(false);
    }
  };

  const create = async () => {
    setError(null);
    if (plainMode) {
      // 不加密模式：不要口令 / 找回邮箱，直接建库
      setBusy(true);
      try {
        const r = await api.lockboxSetup({ passcode: '', email: '', mail: null, mailPassword: null, plain: true });
        if (!r.ok) {
          setError(r.error);
          return;
        }
        await reload();
        p.onChanged();
      } finally {
        setBusy(false);
      }
      return;
    }
    if (pass1.length < 4) {
      setError('主口令至少 4 位');
      return;
    }
    if (pass1 !== pass2) {
      setError('两次输入的主口令不一致');
      return;
    }
    const m = mailFromDraft(mail);
    if (!m) {
      setError('发信邮箱（SMTP）未填写完整：服务器、端口、账号都需要');
      return;
    }
    if (!mail.password) {
      setError('请填写邮箱的 SMTP 密码（授权码 / 应用专用密码）');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail.email.trim())) {
      setError('找回邮箱格式不正确');
      return;
    }
    setBusy(true);
    try {
      const r = await api.lockboxSetup({ passcode: pass1, email: mail.email.trim(), mail: m, mailPassword: mail.password });
      if (!r.ok) {
        setError(r.error);
        return;
      }
      setPass1('');
      setPass2('');
      setMail((cur) => ({ ...cur, password: '' }));
      setCreated({ recoveryCode: r.recoveryCode, mailed: r.mailed, mailError: r.mailError });
      await reload();
      p.onChanged();
    } finally {
      setBusy(false);
    }
  };

  /* ================= 解锁态 ================= */
  /** 全部分组：登记名单 ∪ 文件实际用到的分组；命名分组按拼音在前，「未分组」永远最后 */
  const groupNames = useMemo(() => {
    const set = new Set<string>(groups);
    for (const f of files) set.add(f.group ?? DEFAULT_GROUP);
    return [...set].sort((a, b) => (a === DEFAULT_GROUP ? 1 : 0) - (b === DEFAULT_GROUP ? 1 : 0) || a.localeCompare(b, 'zh-Hans-CN'));
  }, [groups, files]);

  // 顶部 tab：'' = 全部；其余为分组名。分组 tab 直接管文件卡片；搜索按文件名 / 分组 / 解密后的内容过滤
  const [tab, setTab] = useState('');
  const q = query.trim().toLowerCase();
  // 内容搜索：停顿 120ms 再问主进程（每敲一个字都查一遍全文没有意义）；结果带上当时的关键词，旧关键词的结果不参与当前过滤
  useEffect(() => {
    if (!q) {
      setContentHits(null);
      return;
    }
    let alive = true;
    const t = window.setTimeout(() => {
      api
        .lockboxFileSearch(q)
        .then((r) => {
          if (alive) setContentHits({ q, files: new Set(r.files) });
        })
        .catch(() => {
          if (alive) setContentHits({ q, files: new Set() });
        });
    }, 120);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [q, files]);
  const filtered = useMemo(() => {
    const hits = contentHits && contentHits.q === q ? contentHits.files : null;
    return files.filter(
      (f) =>
        !q ||
        f.name.toLowerCase().includes(q) ||
        (f.group ?? DEFAULT_GROUP).toLowerCase().includes(q) ||
        (hits !== null && hits.has(f.file)),
    );
  }, [files, q, contentHits]);
  const tabs = groupNames;
  useEffect(() => {
    if (tab && !tabs.includes(tab)) setTab('');
  }, [tab, tabs]);
  /** 当前 tab 下要显示的文件卡片 */
  const visibleFiles = useMemo(() => {
    if (tab !== '') return filtered.filter((f) => (f.group ?? DEFAULT_GROUP) === tab);
    return [...filtered].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  }, [tab, filtered]);
  // 选中集随文件列表收敛（文件被删 / 改名后自动移出选中）
  useEffect(() => {
    setSelected((s) => {
      const n = new Set([...s].filter((file) => files.some((f) => f.file === file)));
      return n.size === s.size ? s : n;
    });
  }, [files]);
  const lastChecked = useRef<string | null>(null);
  // 回调保持稳定（依赖只在列表变化时变）：卡片是 memo 组件，输入搜索 / 勾选别的卡片时，没变的卡片不重新渲染
  const toggleSelect = useCallback((f: FileItem, range: boolean) => {
    // setState 的更新函数在下次渲染时才执行，「上一个勾选的文件」要先取出来，不能在更新函数里读 ref
    const from = range ? lastChecked.current : null;
    setSelected((s) => {
      const next = new Set(s);
      const ids = visibleFiles.map((x) => x.file);
      const a = from ? ids.indexOf(from) : -1;
      const b = ids.indexOf(f.file);
      if (a >= 0 && b >= 0) {
        const on = !s.has(f.file);
        for (const id of ids.slice(Math.min(a, b), Math.max(a, b) + 1)) on ? next.add(id) : next.delete(id);
      } else if (next.has(f.file)) next.delete(f.file);
      else next.add(f.file);
      return next;
    });
    lastChecked.current = f.file;
  }, [visibleFiles]);
  const selectedFiles = useMemo(() => files.filter((f) => selected.has(f.file)), [files, selected]);
  // 当前标签下（含搜索过滤）的文件是否已全部选中 → 「全选」按钮显示为「取消全选」
  const allVisibleSelected = visibleFiles.length > 0 && visibleFiles.every((x) => selected.has(x.file));
  // 批量移动可选的目标分组（不含所选文件已在的分组）
  const moveTargets = useMemo(
    () => tabs.filter((g) => g !== DEFAULT_GROUP && selectedFiles.some((f) => (f.group ?? DEFAULT_GROUP) !== g)),
    [tabs, selectedFiles],
  );
  // Esc：依次关 右键菜单 / 文件详情 / 确认框 / 输入条 / 设置 → 清选中 → 关面板；Ctrl/Cmd+A：面板里（非输入框）全选当前 tab 下的文件
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (confirmBox) { confirmBox.resolve(false); setConfirmBox(null); }
        else if (ask) { ask.resolve(null); setAsk(null); }
        else if (fileMenu) setFileMenu(null);
        else if (fileDetail) setFileDetail(null);
        else if (ctx) setCtx(null);
        else if (settingsOpen) setSettingsOpen(false);
        else if (selected.size > 0) setSelected(new Set());
        else close();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
        const t = e.target as HTMLElement;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return; // 输入框里的全选仍是选文字
        e.preventDefault();
        setSelected(new Set(visibleFiles.map((x) => x.file)));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close, ctx, settingsOpen, confirmBox, ask, fileMenu, fileDetail, selected.size, visibleFiles]);

  // 兜底：任何没接住的 Promise 异常都弹 toast，避免“点了没反应”（例如保险库自动上锁后移动失败却毫无提示）
  useEffect(() => {
    const onRej = (ev: PromiseRejectionEvent) => pRef.current.showToast(`操作失败：${String(ev.reason?.message ?? ev.reason)}`);
    window.addEventListener('unhandledrejection', onRej);
    return () => window.removeEventListener('unhandledrejection', onRej);
  }, []);

  /** 把若干文件移动到分组（文件右键移动用）；移到「未分组」= 清除映射 */
  const moveFiles = async (names: string[], to: string) => {
    const list = files.filter((f) => names.includes(f.file) && (f.group ?? DEFAULT_GROUP) !== to);
    if (list.length === 0) return;
    setFileBusy('move');
    try {
      for (const f of list) await api.lockboxFileSetGroup(f.file, to === DEFAULT_GROUP ? null : to);
      await reloadFiles();
      p.showToast(`已把 ${list.length} 个文件移动到「${to}」`);
    } catch (err) {
      p.showToast(`移动失败：${(err as Error).message}`);
    } finally {
      setFileBusy(null);
    }
  };

  /** 批量：新建分组并把勾选的文件移进去 */
  const moveSelectedToNew = async () => {
    const name = await promptName();
    if (!name) return;
    const g = name.trim();
    await api.lockboxGroupCreate(g); // 先把分组登记下来（即使后面写入失败，分组也已在）
    await moveFiles([...selected], g);
    setTab(g);
  };

  /** 批量删除所选文件：应用内确认框确认后逐个删除（不可恢复） */
  const deleteSelectedFiles = async () => {
    const list = selectedFiles;
    if (list.length === 0) return;
    if (!(await confirmAsk(`删除所选 ${list.length} 个文件？不可恢复。`, '确认删除'))) return;
    setDeleting(true);
    try {
      for (const f of list) await api.lockboxFileDelete(f.file);
      if (fileDetail && list.some((x) => x.file === fileDetail.item.file)) setFileDetail(null);
      setSelected(new Set());
      await reloadFiles();
      p.showToast(`已删除 ${list.length} 个文件`);
    } catch (err) {
      p.showToast(`删除失败：${(err as Error).message}`);
    } finally {
      setDeleting(false);
    }
  };

  /** 新建分组：只登记分组名并落盘（文件分组与旧版凭据条目共用一张名单） */
  const addGroup = async () => {
    setCtx(null);
    const name = await promptName();
    if (!name) return;
    const g = name.trim();
    const r = await api.lockboxGroupCreate(g);
    await changed();
    setTab(g);
    p.showToast(r.created ? `已创建分组「${g}」` : `分组「${g}」已存在`);
  };
  const promptName = () => new Promise<string | null>((resolve) => setAsk({ title: '新分组名称', value: '', resolve }));

  const renameGroup = async (from: string) => {
    const name = await new Promise<string | null>((resolve) => setAsk({ title: `把分组「${from}」改名为`, value: from, resolve }));
    if (!name || !name.trim() || name.trim() === from) return;
    const to = name.trim();
    await api.lockboxGroupRename(from, to); // 登记名单 + 磁盘上的分组文件夹一起改名（里面的文件跟着走）
    setCtx(null);
    await reloadFiles();
    await changed();
    if (tab === from) setTab(to);
    p.showToast(`已改名为「${to}」`);
  };

  const deleteGroup = async (g: string) => {
    const n = files.filter((f) => (f.group ?? DEFAULT_GROUP) === g).length;
    if (!(await confirmAsk(n > 0 ? `删除分组「${g}」？组内 ${n} 个文件将回到「未分组」。` : `删除空分组「${g}」？`))) return;
    await api.lockboxFileGroupDelete(g);
    setCtx(null);
    await reloadFiles();
    await changed();
    if (tab === g) setTab('');
    p.showToast('已删除分组');
  };

  /** 新建一个分组并把该文件移进去 */
  const moveFileToNew = async (it: FileItem) => {
    const name = await promptName();
    if (!name) return;
    const g = name.trim();
    await api.lockboxGroupCreate(g); // 先登记分组（即使后面写入失败，分组也已在）
    await api.lockboxFileSetGroup(it.file, g === DEFAULT_GROUP ? null : g);
    await reloadFiles();
    await changed();
    setTab(g);
    p.showToast(`已把「${it.name}」移动到「${g}」`);
  };

  /** 清除解不开的旧凭据记录（保险库重新初始化之前写入的）：只删确认解不开的条目文件，可读凭据与文件卡片不动 */
  const purgeOrphans = async () => {
    const n = status?.orphanEntries ?? 0;
    if (n === 0) return;
    if (!(await confirmAsk(`清除 ${n} 条无法解开的旧凭据记录？它们是保险库重新初始化之前写入的，内容已经无法恢复；可读的凭据和文件卡片不受影响。`, '确认删除'))) return;
    try {
      const r = await api.lockboxPurgeOrphans();
      await changed();
      p.showToast(`已清除 ${r.removed} 条失效记录`);
    } catch (e) {
      p.showToast('清除失败：' + (e as Error).message);
    }
  };

  const lock = async () => {
    await api.lockboxLock();
    setCtx(null);
    setSettingsOpen(false);
    changed();
    p.showToast('保险库已锁定');
  };

  /* ================= 渲染 ================= */
  if (phase === 'loading') {
    return (
      <div className="lp-root lp-keys" ref={panelRef}>
        <div className="lp-head">
          <div className="lp-title">凭据</div>
          {!p.embedded && <button className="lp-btn lp-close" title="关闭 (Esc)" onClick={close}>✕</button>}
        </div>
        <div className="kp-center"><div className="kp-hint">加载中…</div></div>
      </div>
    );
  }

  if (phase === 'setup') {
    const tip = hintFor(mail.user);
    return (
      <div className="lp-root lp-keys" ref={panelRef}>
        <div className="lp-head">
          <div className="lp-title">凭据 · 设置保险库</div>
          {!p.embedded && <button className="lp-btn lp-close" title="关闭 (Esc)" onClick={close}>✕</button>}
        </div>
        <div className="kp-center">
          <div className="kp-card kp-card-wide">
            <div className="kp-title">🔐 首次使用：设置保险库</div>
            {/* 存储方式（v4.5）：加密（默认）/ 不加密。不加密 = 文件就是普通 .md，谁拿到数据目录都能直接看 */}
            <div className="kp-sec">存储方式</div>
            <div className="kp-row2 kp-modes">
              <button className={'kp-mode' + (!plainMode ? ' on' : '')} onClick={() => setPlainMode(false)} title="凭据与文档按主口令加密保存在本机，忘记口令用找回邮箱找回">
                🔒 加密保存<small>主口令保护 · 默认</small>
              </button>
              <button className={'kp-mode' + (plainMode ? ' on' : '')} onClick={() => setPlainMode(true)} title="文件不加密，直接是普通 .md / .json；不需要主口令，打开就能看">
                📄 不加密保存<small>明文文件 · 无需口令</small>
              </button>
            </div>
            {plainMode ? (
              <div className="kp-hint">
                不加密模式：凭据和文档以<b>明文文件</b>保存在 数据目录/保险库 下，没有主口令与找回码，打开即可查看和用其它编辑器直接编辑。
                能读到这个文件夹的人或程序也都能看到内容。
              </div>
            ) : (
              <div className="kp-hint">
                保险库用来存放凭据等私密内容，用<b>主口令</b>加密保存在你自己的电脑上。为了在忘记口令时能找回来，需要一个<b>找回邮箱</b>，
                以及一个用来发信的邮箱账号（可以是同一个）。
              </div>
            )}
            {!plainMode && (
              <>
                <div className="kp-row2 kp-passrow">
                  <input className="kp-input kp-pass-sm" type="password" placeholder="主口令（至少 4 位）" value={pass1} onChange={(e) => setPass1(e.target.value)} autoComplete="new-password" />
                  <input className="kp-input kp-pass-sm" type="password" placeholder="再输入一次主口令" value={pass2} onChange={(e) => setPass2(e.target.value)} autoComplete="new-password" />
                </div>
                <div className="kp-sec">发信邮箱（SMTP）</div>
                <div className="kp-row2">
                  <input className="kp-input" placeholder="邮箱账号，如 12345@qq.com" value={mail.user} onChange={(e) => setMail((cur) => autofillMail({ ...cur, user: e.target.value.trim() }))} />
                  <input className="kp-input" type="password" placeholder="SMTP 密码（授权码 / 应用专用密码）" value={mail.password} onChange={(e) => setMail((cur) => ({ ...cur, password: e.target.value }))} autoComplete="new-password" />
                </div>
                <div className="kp-row3">
                  <input className="kp-input" placeholder="SMTP 服务器，如 smtp.qq.com" value={mail.host} onChange={(e) => setMail((cur) => ({ ...cur, host: e.target.value.trim() }))} />
                  <input className="kp-input" placeholder="端口" value={mail.port} onChange={(e) => setMail((cur) => ({ ...cur, port: e.target.value.trim() }))} />
                  <select className="kp-input" value={mail.security} onChange={(e) => setMail((cur) => ({ ...cur, security: e.target.value as MailDraft['security'] }))}>
                    <option value="ssl">SSL（465）</option>
                    <option value="starttls">STARTTLS（587）</option>
                    <option value="plain">不加密（仅本机测试）</option>
                  </select>
                </div>
                <div className="kp-row2">
                  <input className="kp-input" placeholder="找回邮箱（忘记口令时接收找回码）" value={mail.email} onChange={(e) => setMail((cur) => ({ ...cur, email: e.target.value.trim() }))} />
                </div>
                {tip && <div className="kp-hint">{tip}</div>}
              </>
            )}
            {error && <div className="kp-error">{error}</div>}
            <div className="kp-actions">
              {!plainMode && <button className="lp-btn" disabled={mailBusy || busy} onClick={() => void testMail()}>发送测试邮件</button>}
              <button className="lp-btn lp-btn-primary" disabled={busy} onClick={() => void create()}>{plainMode ? '创建保险库（不加密）' : '创建保险库'}</button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // 设置刚完成：先把找回码郑重地展示一次
  if (created) {
    return (
      <div className="lp-root lp-keys" ref={panelRef}>
        <div className="lp-head">
          <div className="lp-title">凭据 · 保险库已创建</div>
        </div>
        <div className="kp-center">
          <div className="kp-card kp-card-wide">
            <div className="kp-title">🔑 请保存好你的找回码</div>
            <div className="kp-hint">
              {created.mailed
                ? `找回码已经发送到你的邮箱（${status?.email ?? ''}）。`
                : `邮件没能发出去（${created.mailError ?? '原因未知'}），所以请现在手动保存下面的找回码：`}
              忘记主口令时，在锁定界面选择「通过邮箱找回」并输入它即可重新进入。
            </div>
            <div className="kp-code">{created.recoveryCode}</div>
            <div className="kp-actions">
              <button
                className="lp-btn"
                onClick={() => void copyToClipboard(created.recoveryCode).then(() => p.showToast('找回码已复制'))}
              >
                复制找回码
              </button>
              <button
                className="lp-btn lp-btn-primary"
                onClick={async () => {
                  if (!created.mailed) {
                    const m = mailFromDraft(mail);
                    // 邮箱密码已清空：仅在用户重新填写时才补发
                    if (m && mail.password) await api.lockboxMailSet({ mail: m, mailPassword: mail.password, email: mail.email.trim() });
                  }
                  setCreated(null);
                }}
              >
                我已保存，进入凭据
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (phase === 'locked') {
    return (
      <div className="lp-root lp-keys" ref={panelRef}>
        <div className="lp-head">
          <div className="lp-title">凭据</div>
          {!p.embedded && <button className="lp-btn lp-close" title="关闭 (Esc)" onClick={close}>✕</button>}
        </div>
        <div className="kp-center">
          <div className="kp-card kp-lock">
            <div className="kp-lock-icon" aria-hidden>🔒</div>
            <div className="kp-title">保险库已锁定</div>
            <div className="kp-hint">输入主口令解锁（之后 10 分钟内免输）。</div>
            <div className="kp-passwrap">
              <input
                className="kp-input kp-pass"
                autoFocus
                type={showPass ? 'text' : 'password'}
                placeholder="主口令"
                autoComplete="off"
                spellCheck={false}
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void unlock();
                }}
              />
              <button type="button" className="kp-pass-eye" title={showPass ? '隐藏口令' : '显示口令'} onClick={() => setShowPass((v) => !v)}>
                {showPass ? '🙈' : '👁'}
              </button>
            </div>
            {error && <div className="kp-error">{error}</div>}
            <div className="kp-actions kp-lock-actions">
              <button className="lp-btn lp-btn-primary kp-unlock" disabled={busy || !passcode} onClick={() => void unlock()}>解锁</button>
            </div>
            {status?.helloEnabled && (
              <div className="kp-actions kp-lock-actions">
                <button className="lp-btn kp-hello" disabled={busy} onClick={() => void helloUnlock()}>
                  🔓 指纹解锁（Windows Hello）
                </button>
              </div>
            )}
            <div className="kp-links">
              <button onClick={() => { setRecoverOpen(!recoverOpen); setError(null); setRecoverMsg(null); }}>忘记密钥？通过邮箱找回</button>
            </div>
            {recoverOpen && (
              <div className="kp-recover">
                <div className="kp-hint">
                  第一步：把找回码发到你的邮箱 <b>{status?.email ?? '（未设置）'}</b>
                </div>
                <div className="kp-actions">
                  <button className="lp-btn" disabled={busy || !status?.email} onClick={() => void sendRecovery()}>发送找回码到邮箱</button>
                </div>
                {needMailPwd && (
                  <input className="kp-input" type="password" placeholder="发信邮箱的 SMTP 密码（保存的那份已失效，需重新输入）" value={mailPwd} onChange={(e) => setMailPwd(e.target.value)} />
                )}
                {recoverMsg && <div className="kp-hint">{recoverMsg}</div>}
                <div className="kp-hint">第二步：输入邮件里的找回码</div>
                <input
                  className="kp-input kp-code-input"
                  placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void recover();
                  }}
                />
                <div className="kp-actions">
                  <button className="lp-btn" disabled={busy || !code.trim()} onClick={() => void recover()}>用找回码解锁</button>
                </div>
                <div className="kp-hint">找回码在首次设置保险库时发到过你的邮箱，主题是「MindDock 知坞：保险库主口令找回码」。</div>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  const mustSet = status?.mustSetPasscode;
  return (
    <div
      className="lp-root lp-keys"
      ref={panelRef}
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).closest('.kp-cred,.kp-tab,.lp-pop')) return;
        e.preventDefault();
        setCtx({ t: 'bg', x: e.clientX, y: e.clientY });
      }}
    >
      <div className="lp-head">
        <div className="lp-title">凭据</div>
        <input className="lp-search" ref={searchRef} placeholder="搜索名称、分组或账号…" autoFocus value={query} onChange={(e) => setQuery(e.target.value)} />
        <button className="lp-btn lp-btn-primary" disabled={fileBusy !== null} title={isPlain ? '选择文件导入保险库：.md / .txt 明文保存，原文件不动，重名自动改名' : '选择文件导入保险库：.md / .txt 按主口令加密保存，已加密的 .md.enc 原样放入；原文件不动，重名自动改名'} onClick={() => void importFiles()}>📥 导入文件</button>
        <button className="lp-btn" title="新建分组" onClick={() => void addGroup()}>＋ 新建分组</button>
        <button className="lp-btn" title={isPlain ? '存储方式与加密设置' : '邮箱、找回码与主口令设置'} onClick={() => setSettingsOpen(true)}>⚙ {isPlain ? '存储方式' : '邮箱与找回'}</button>
        {isPlain
          ? <span className="lp-btn kp-mode-badge" title="不加密模式：文件明文保存，没有主口令与锁定；要改回加密点「存储方式」">📄 不加密</span>
          : <button className="lp-btn" title="立即锁定保险库" onClick={() => void lock()}>🔒 锁定</button>}
        {!p.embedded && <button className="lp-btn lp-close" title="关闭 (Esc)" onClick={close}>✕</button>}
      </div>
      {(status?.orphanEntries ?? 0) > 0 && (
        <div className="lp-status kp-warn">
          有 {status!.orphanEntries} 条旧凭据记录无法解开（保险库重新初始化之前写入的，内容已无法恢复；对应的文件卡片不受影响）。
          <button title="只删除确认解不开的旧记录文件，可读的凭据和文件卡片不受影响" onClick={() => void purgeOrphans()}>清除这些失效记录</button>
        </div>
      )}
      {mustSet && (
        <div className="lp-status kp-warn">
          你是通过找回码进来的，请立即设置新的主口令：<button onClick={() => setSettingsOpen(true)}>去设置</button>
        </div>
      )}
      <div className="lp-hint">{isPlain ? '📄 不加密模式：导入的文件明文保存 · 分组 tab 直管文件卡片（右键 tab 改名 / 删除分组）· 文件卡片右键：移动分组 / 删除 · 点卡片看全文（链接可点、文本可复制）' : '📥 导入文件即按主口令加密保存 · 分组 tab 直管文件卡片（右键 tab 改名 / 删除分组）· 文件卡片右键：加密 / 移动分组 / 删除 · 点卡片看全文（链接可点、文本可复制）· 空白处右键更多操作'}</div>

      {/* 文件保险库：导入文件 → 按主口令加密保存；分组 tab 直管文件卡片，解锁后内容解密显示（明文自动加密并删除） */}
      <div className="lp-grid-wrap groups-mode kp-files-wrap">
          <div className="kp-filebar">
            <span className="kp-selcount">
              {files.length === 0
                ? isPlain ? '文件保险库 · 还没有文件，点「📥 导入文件」放进来（明文保存）' : '文件保险库 · 还没有文件，点「📥 导入文件」放进来（按主口令加密保存）'
                : '文件保险库 · ' + files.length + ' 个文件' + (isPlain ? '（不加密模式 · 明文保存）' : files.some((x) => !x.encrypted) ? '（' + files.filter((x) => !x.encrypted).length + ' 个明文）' : '（全部已加密）')}
            </span>
            {!isPlain && files.some((x) => !x.encrypted) && (
              <button
                className="lp-btn"
                disabled={fileBusy !== null}
                title="把剩下的明文 md 按主口令加密并删除明文（解密校验通过才删）；外部用 openssl enc -d -aes-256-cbc -pbkdf2 -md sha256 + 同一口令即可解密查看"
                onClick={() => void encryptAllFiles()}
              >
                🔒 加密全部明文
              </button>
            )}
            {files.length > 0 && (
              <button className="lp-btn" disabled={fileBusy !== null} onClick={() => void reloadFiles()}>
                🔄 刷新
              </button>
            )}
          </div>
          {/* 分组 tab：直管文件卡片（右键 tab 改名 / 删除分组），搜索时数字为该分组下的匹配数 */}
          <div className="kp-tabs" role="tablist">
            <button className={'kp-tab' + (tab === '' ? ' on' : '')} role="tab" aria-selected={tab === ''} onClick={() => setTab('')}>
              全部<i>{filtered.length}</i>
            </button>
            {tabs.map((g) => {
              const n = files.filter((f) => (f.group ?? DEFAULT_GROUP) === g).length;
              const m = filtered.filter((f) => (f.group ?? DEFAULT_GROUP) === g).length;
              return (
                <button
                  key={g}
                  className={'kp-tab' + (tab === g ? ' on' : '') + (query.trim() && m === 0 ? ' dim' : '')}
                  role="tab"
                  aria-selected={tab === g}
                  title={`右键编辑分组「${g}」`}
                  onClick={() => setTab(g)}
                  onContextMenu={(ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    setCtx({ t: 'group', x: ev.clientX, y: ev.clientY, title: g });
                  }}
                >
                  {g}
                  <i>{n}</i>
                </button>
              );
            })}
            <button className="kp-tab kp-tab-add" title="新建分组" onClick={() => void addGroup()}>＋</button>
            {/* 全选 / 取消全选当前标签下（含搜索过滤后）的文件；Ctrl+A 同效 */}
            <button
              className={'kp-tab kp-sel-all' + (allVisibleSelected ? ' on' : '')}
              title="全选 / 取消全选当前标签下的文件（Ctrl+A 同效）"
              onClick={() => setSelected(allVisibleSelected ? new Set() : new Set(visibleFiles.map((x) => x.file)))}
            >
              {allVisibleSelected ? '取消全选' : '全选'}
            </button>
          </div>
          {/* 批量操作条：有勾选时出现 */}
          {selected.size > 0 && (
            <div className="kp-selbar" onClick={(ev) => ev.stopPropagation()}>
              <span className="kp-selcount">
                已选 <b>{selected.size}</b> 个文件
              </span>
              {moveTargets.length > 0 ? (
                <select
                  className="kp-sel-move"
                  value=""
                  disabled={moving}
                  title="把选中的文件移动到某个已有分组"
                  onChange={(ev) => {
                    const to = ev.target.value;
                    if (to) void moveFiles([...selected], to);
                  }}
                >
                  <option value="" disabled>
                    {moving ? '移动中…' : '移动到分组…'}
                  </option>
                  {moveTargets.map((g) => (
                    <option key={g} value={g}>
                      移到「{g}」
                    </option>
                  ))}
                </select>
              ) : (
                <span className="kp-selcount">还没有其他分组，可「＋ 新建分组并移入」</span>
              )}
              <button className="lp-btn" disabled={moving} onClick={() => void moveSelectedToNew()}>＋ 新建分组并移入…</button>
              <button className="lp-btn kp-danger" disabled={deleting} title="删除所选文件（不可恢复）" onClick={() => void deleteSelectedFiles()}>
                🗑 删除所选{selected.size > 0 ? `（${selected.size}）` : ''}
              </button>
              <button className="lp-btn" disabled={moving} onClick={() => setSelected(new Set())}>取消选择</button>
            </div>
          )}
          {visibleFiles.length === 0 ? (
            <div className="lp-empty">
              <span>
                {query.trim()
                  ? `没有匹配「${query.trim()}」的结果`
                  : tab === ''
                    ? '还没有文件，点上方「📥 导入文件」放进来（按主口令加密保存）'
                    : `分组「${tab}」里还没有文件 —— 在文件卡片上右键 →「移动到分组」`}
              </span>
            </div>
          ) : (
          <div className="kp-fgrid">
            {visibleFiles.map((it) => (
              <FileCard
                key={it.file}
                it={it}
                head={fileHeads[it.file]}
                error={fileErrors[it.file]}
                selected={selected.has(it.file)}
                detailOpen={fileDetail?.item.file === it.file}
                showGroup={tab === '' && (it.group ?? DEFAULT_GROUP) !== DEFAULT_GROUP ? it.group ?? DEFAULT_GROUP : null}
                plainMode={isPlain}
                onToggle={toggleSelect}
                onOpen={openDetail}
                onMenu={openFileMenu}
              />
            ))}
          </div>
          )}
      </div>
      {/* 文件详情弹层：解密后的全文 —— 屏幕居中，链接点击直接打开，文本可选中复制（每行可一键复制） */}
      {fileDetail && (
        <div className="lp-pop kp-modal kp-detail" onClick={(e) => e.stopPropagation()}>
          <div className="kp-detail-head">
            <div className="kp-detail-title">
              {fileDetail.item.encrypted ? '🔒' : isPlain ? '📄' : '⚠'} {fileDetail.item.name}
            </div>
            {!fileDetail.item.encrypted && !isPlain && (
              <button className="lp-btn lp-btn-primary" disabled={fileBusy !== null} onClick={() => void encryptOneFile(fileDetail.item)}>
                🔒 加密
              </button>
            )}
            <button className="lp-btn" onClick={() => void copyToClipboard(fileDetail.text).then(() => p.showToast('已复制全文'))}>
              ⧉ 复制全文
            </button>
            <button className="lp-btn" onClick={() => setFileDetail(null)}>
              关闭
            </button>
          </div>
          <div className="kp-detail-meta">
            {fileDetail.item.encrypted
              ? 'openssl 兼容加密（aes-256-cbc · pbkdf2 · sha256）— 外部：openssl enc -d -aes-256-cbc -pbkdf2 -md sha256 -in ' + fileDetail.item.file + ' -pass pass:<主口令>'
              : isPlain ? '明文文件（不加密模式）：就是普通的 .md，可直接用其它编辑器打开' : '明文文件（尚未加密）'}
          </div>
          <div className="kp-detail-fields kp-file-lines">
            {shownLines.map((line, i) => (
              <DetailLine key={i} line={line} onCopy={copyLine} />
            ))}
          </div>
          {detailLines.length > DETAIL_MAX_LINES && !detailAll && (
            <button className="lp-btn kp-detail-more" onClick={() => setDetailAll(true)}>
              显示全部 {detailLines.length} 行（先显示了前 {DETAIL_MAX_LINES} 行）
            </button>
          )}
        </div>
      )}
      {/* 文件右键菜单 */}
      {fileMenu && (
        <div className="lp-pop" style={{ left: Math.min(fileMenu.x, window.innerWidth - 240), top: Math.min(fileMenu.y, window.innerHeight - 200) }} onClick={(e) => e.stopPropagation()}>
          <div className="lp-pop-title">{fileMenu.item.name}</div>
          <div className="lp-pop-sub">移动到分组：</div>
          <div className="lp-pop-groups">
            {groupNames
              .filter((g) => (fileMenu.item.group ?? DEFAULT_GROUP) !== g)
              .map((g) => (
                <button key={g} onClick={() => { const it = fileMenu.item; setFileMenu(null); void moveFiles([it.file], g); }}>
                  {g}
                </button>
              ))}
          </div>
          <button onClick={() => { const it = fileMenu.item; setFileMenu(null); void moveFileToNew(it); }}>➕ 新建分组并移入…</button>
          {!fileMenu.item.encrypted && !isPlain && (
            <button onClick={() => { setFileMenu(null); void encryptOneFile(fileMenu.item); }}>🔒 加密（保留明文）</button>
          )}
          {!fileMenu.item.encrypted && !isPlain && (
            <button onClick={() => { setFileMenu(null); void encryptOneFile(fileMenu.item, false); }}>🔒 加密并删除明文</button>
          )}
          <button className="lp-pop-danger" onClick={() => { setFileMenu(null); void deleteFile(fileMenu.item); }}>
            🗑 删除文件
          </button>
        </div>
      )}
      {/* 右键菜单：分组标题 */}
      {ctx?.t === 'group' && (
        <div className="lp-pop" style={{ left: Math.min(ctx.x, window.innerWidth - 260), top: Math.min(ctx.y, window.innerHeight - 200) }} onClick={(e) => e.stopPropagation()}>
          <div className="lp-pop-title">{ctx.title}</div>
          <button onClick={() => void renameGroup(ctx.title)}>✎ 重命名分组</button>
          {ctx.title !== DEFAULT_GROUP && <button className="lp-pop-danger" onClick={() => void deleteGroup(ctx.title)}>🗑 删除分组</button>}
        </div>
      )}

      {/* 右键菜单：空白处 */}
      {ctx?.t === 'bg' && (
        <div className="lp-pop" style={{ left: Math.min(ctx.x, window.innerWidth - 260), top: Math.min(ctx.y, window.innerHeight - 240) }} onClick={(e) => e.stopPropagation()}>
          <div className="lp-pop-title">凭据 · 保险库</div>
          <button onClick={() => { setCtx(null); void addGroup(); }}>➕ 新建分组</button>
          <button onClick={() => { setCtx(null); void importFiles(); }}>📥 导入文件（加密保存）</button>
          <button onClick={() => { setSettingsOpen(true); setCtx(null); }}>⚙ 邮箱、找回码与主口令</button>
          <button className="lp-pop-danger" onClick={() => void lock()}>🔒 锁定保险库</button>
        </div>
      )}

      {/* 设置：邮箱 / 找回码 / 主口令 */}
      {settingsOpen && <VaultSettings plain={isPlain} helloEnabled={status?.helloEnabled === true} onClose={() => setSettingsOpen(false)} showToast={p.showToast} onChanged={changed} />}

      {/* 小输入条（分组名等） */}
      {ask && (
        <div className="lp-pop kp-modal" style={{ left: '50%', top: '30%', transform: 'translateX(-50%)' }} onClick={(e) => e.stopPropagation()}>
          <div className="lp-pop-title">{ask.title}</div>
          <input
            className="lp-pop-input"
            autoFocus
            value={ask.value}
            onChange={(e) => setAsk({ ...ask, value: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                const v = ask.value.trim();
                ask.resolve(v || null);
                setAsk(null);
              }
            }}
          />
          <button onClick={() => { const v = ask.value.trim(); ask.resolve(v || null); setAsk(null); }}>确定</button>
          <button onClick={() => { ask.resolve(null); setAsk(null); }}>取消</button>
        </div>
      )}
      {/* 应用内确认框（代替原生 confirm：原生弹窗同步阻塞渲染进程，在全屏面板下还可能被压在后面看不见） */}
      {confirmBox && (
        <div className="lp-pop kp-modal" style={{ left: '50%', top: '30%', transform: 'translateX(-50%)' }} onClick={(e) => e.stopPropagation()}>
          <div className="lp-pop-title">{confirmBox.title}</div>
          <div className="kv-row2">
            <button className={confirmBox.okText === '确认删除' ? 'lp-pop-danger' : 'lp-btn lp-btn-primary'} onClick={() => { const r = confirmBox.resolve; setConfirmBox(null); r(true); }}>{confirmBox.okText}</button>
            <button onClick={() => { const r = confirmBox.resolve; setConfirmBox(null); r(false); }}>取消</button>
          </div>
        </div>
      )}
    </div>
  );
});

/* ================= 设置弹层：存储方式（加密 / 不加密）/ 找回邮箱 / SMTP / 找回码 / 主口令 ================= */
function VaultSettings(p: { plain: boolean; helloEnabled: boolean; onClose: () => void; showToast: (m: string) => void; onChanged: () => void }): React.ReactElement {
  const [info, setInfo] = useState<{ mail: VaultMailT | null; email: string; passwordSaved: boolean } | null>(null);
  const [email, setEmail] = useState('');
  const [mail, setMail] = useState<MailDraft>(EMPTY_MAIL);
  const [np1, setNp1] = useState('');
  const [np2, setNp2] = useState('');
  const [code, setCode] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** 不加密模式下：是否展开「改回加密」的表单（要重新给主口令 / 找回邮箱 / 发信邮箱） */
  const [toEnc, setToEnc] = useState(false);
  /** 不加密模式下：「用原来的主口令恢复加密」输入框 */
  const [oldPass, setOldPass] = useState('');
  /** 邮箱 / SMTP 配置：已配置时默认折叠，点「修改配置」才展开显示（配好后不再把这些配置摆在界面上） */
  const [mailOpen, setMailOpen] = useState(false);
  /** Windows Hello 指纹快捷解锁 */
  const [helloOn, setHelloOn] = useState(p.helloEnabled);
  const [helloBusy, setHelloBusy] = useState(false);
  const [helloReady, setHelloReady] = useState<boolean | null>(null);

  useEffect(() => {
    void api.lockboxHelloAvailable().then((r) => setHelloReady(r.available));
  }, []);

  useEffect(() => {
    void api.lockboxMailGet().then((r) => {
      setInfo(r);
      if (r) {
        setEmail(r.email);
        setMail({
          host: r.mail?.host ?? '',
          port: r.mail ? String(r.mail.port) : '465',
          security: r.mail?.security ?? 'ssl',
          user: r.mail?.user ?? '',
          password: '',
          email: r.email,
        });
      }
    });
  }, []);

  // —— 存储方式切换（v4.5）——
  /** 加密 → 不加密：全部加密文件解成明文（没有口令解不开的保持原样），之后不再有主口令 / 找回码 / 锁定 */
  const toPlain = async () => {
    setErr(null);
    if (!window.confirm('改成不加密？保险库里的全部凭据和文档会被解密成明文文件保存在 数据目录/保险库 下，主口令与找回码随之取消，之后打开就能看。')) return;
    setBusy(true);
    try {
      const r = await api.lockboxSetPlain({ on: true });
      if (!r.ok || r.error) {
        setErr(r.error ?? '操作失败');
        return;
      }
      setHelloOn(false);
      const bad = r.filesFailed ?? 0;
      setMsg(`已改为不加密：${r.filesConverted ?? 0} 个文件已解密成明文${bad > 0 ? `，${bad} 个文件解不开（保持密文原样）` : ''}。没有主口令了，也就不再锁定。`);
      p.showToast('已改为不加密模式');
      p.onChanged();
    } finally {
      setBusy(false);
    }
  };
  // —— Windows Hello 指纹 / 人脸 / PIN 快捷解锁 ——
  const helloEnable = async () => {
    setErr(null);
    setMsg(null);
    setHelloBusy(true);
    try {
      const r = await api.lockboxHelloEnable();
      if (!r.ok) {
        setErr(r.error ?? '开启失败');
        return;
      }
      setHelloOn(true);
      setMsg('已开启指纹解锁：锁定后点「指纹解锁」即可直接打开，主口令照常可用。');
      p.showToast('已开启指纹解锁');
      p.onChanged();
    } finally {
      setHelloBusy(false);
    }
  };
  const helloDisable = async () => {
    setErr(null);
    setMsg(null);
    setHelloBusy(true);
    try {
      const r = await api.lockboxHelloDisable();
      if (!r.ok) {
        setErr('关闭失败');
        return;
      }
      setHelloOn(false);
      setMsg('已关闭指纹解锁，本机保存的解锁信息已删除。');
      p.showToast('已关闭指纹解锁');
      p.onChanged();
    } finally {
      setHelloBusy(false);
    }
  };

  /** 不加密 → 加密（保留原设置）：输入原主口令解回原数据密钥，明文条目 / 分组重新加密，原找回邮箱与找回码不变 */
  const restoreOld = async () => {
    setErr(null);
    setMsg(null);
    if (!oldPass) {
      setErr('请输入原来的主口令');
      return;
    }
    setBusy(true);
    try {
      const r = await api.lockboxRestoreEncrypted(oldPass);
      if (!r.ok || r.error) {
        setErr(r.error ?? '操作失败');
        return;
      }
      setOldPass('');
      setHelloOn(false);
      setMsg(`已用原主口令恢复加密保存：${r.entriesConverted ?? 0} 条凭据与分组已重新加密，原找回邮箱、找回码与主口令保持不变。旧的文件保险库密文用原主口令即可打开。`);
      p.showToast('已恢复加密保存');
      setToEnc(false);
      p.onChanged();
    } finally {
      setBusy(false);
    }
  };
  /** 不加密 → 加密：等同首次设置（新的主口令、找回邮箱、发信邮箱），明文文件全部按新口令加密并删除明文 */
  const toEncrypt = async () => {
    setErr(null);
    if (np1.length < 4) {
      setErr('主口令至少 4 位');
      return;
    }
    if (np1 !== np2) {
      setErr('两次输入的主口令不一致');
      return;
    }
    const m = mailFromDraft(mail);
    if (!m) {
      setMailOpen(true);
      setErr('发信邮箱（SMTP）未填写完整：服务器、端口、账号都需要');
      return;
    }
    if (!mail.password && !info?.passwordSaved) {
      setMailOpen(true);
      setErr('请填写邮箱的 SMTP 密码（授权码 / 应用专用密码）');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setMailOpen(true);
      setErr('找回邮箱格式不正确');
      return;
    }
    setBusy(true);
    try {
      const r = await api.lockboxSetPlain({ on: false, passcode: np1, email: email.trim(), mail: m, mailPassword: mail.password || null });
      if (!r.ok || r.error) {
        setErr(r.error ?? '操作失败');
        return;
      }
      setNp1('');
      setNp2('');
      setHelloOn(false);
      setMail((cur) => ({ ...cur, password: '' }));
      const bad = r.filesFailed ?? 0;
      const mailed = r.mailed ? `找回码已发到 ${email.trim()}` : `邮件没发出去（${r.mailError ?? '原因未知'}），请手动保存找回码：${r.recoveryCode ?? ''}`;
      setMsg(`已改为加密保存：${r.filesConverted ?? 0} 个文件已按新口令加密${bad > 0 ? `，${bad} 个文件加密失败（明文未动）` : ''}。${mailed}`);
      p.showToast('已改为加密保存');
      setToEnc(false);
      p.onChanged();
    } finally {
      setBusy(false);
    }
  };

  const saveMail = async () => {
    setErr(null);
    const m = mailFromDraft(mail);
    if (!m) {
      setErr('SMTP 服务器 / 端口 / 账号未填写完整');
      return;
    }
    setBusy(true);
    try {
      const r = await api.lockboxMailSet({ email, mail: m, mailPassword: mail.password ? mail.password : undefined });
      if (!r.ok) setErr(r.error ?? '操作失败');
      else {
        setMsg(mail.password ? '已保存，并已把找回码重新发到新邮箱' : '已保存');
        setMailOpen(false);
        setMail((cur) => ({ ...cur, password: '' }));
        p.showToast('邮箱设置已保存');
        p.onChanged();
      }
    } finally {
      setBusy(false);
    }
  };

  const changePasscode = async () => {
    setErr(null);
    if (np1.length < 4) {
      setErr('新主口令至少 4 位');
      return;
    }
    if (np1 !== np2) {
      setErr('两次输入不一致');
      return;
    }
    setBusy(true);
    try {
      const r = await api.lockboxSetPasscode(np1);
      if (!r.ok) setErr(r.error ?? '操作失败');
      else {
        setNp1('');
        setNp2('');
        // 文件保险库是按主口令加密的：主进程已把加密文件换成新口令，这里把结果说清楚
        const n = r.reencrypted ?? 0;
        const bad = r.reencryptFailed ?? 0;
        const files = n > 0 ? `（${n} 个加密文件已换成新口令）` : bad > 0 ? `（${bad} 个加密文件换口令失败，仍需旧口令打开）` : '';
        setMsg('主口令已更新' + files);
        p.showToast('主口令已更新' + files);
        p.onChanged();
      }
    } finally {
      setBusy(false);
    }
  };

  const resend = async () => {
    setErr(null);
    setBusy(true);
    try {
      const r = await api.lockboxResendRecovery(mail.password || undefined);
      if (!r.ok) setErr(r.error ?? '操作失败');
      else setMsg(`找回码已发送到 ${email}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lp-pop kp-modal" onClick={(e) => e.stopPropagation()}>
      <div className="lp-pop-title">{p.plain ? '存储方式' : '邮箱、找回码与主口令'}</div>
      {/* 存储方式（v4.5）：加密 ⇄ 不加密，随时可切换，已有文件整体转换 */}
      <div className="kp-sec">存储方式</div>
      <div className="kp-hint">
        {p.plain
          ? '📄 当前：不加密 —— 凭据和文档是明文文件（数据目录/保险库 下），没有主口令、找回码与锁定，能读到这个文件夹的程序都能直接看。'
          : '🔒 当前：加密保存 —— 凭据和文档按主口令加密，10 分钟无操作自动锁定。'}
      </div>
      <div className="kp-actions">
        {p.plain
          ? <button className="lp-btn" disabled={busy} onClick={() => { setToEnc(!toEnc); setErr(null); setMsg(null); }}>{toEnc ? '取消改回加密' : '改为加密保存…'}</button>
          : <button className="lp-btn" disabled={busy} onClick={() => void toPlain()}>改为不加密（明文文件）</button>}
      </div>
      {p.plain && !toEnc && err && <div className="kp-error">{err}</div>}
      {p.plain && !toEnc && msg && <div className="kp-hint">{msg}</div>}
      {p.plain && !toEnc && (
        <div className="kp-actions">
          <button className="lp-btn" onClick={p.onClose}>关闭</button>
        </div>
      )}
      {/* 不加密 → 加密：可用原主口令恢复原设置；也可重新设置主口令 / 找回邮箱 / 发信邮箱 */}
      {p.plain && toEnc && (
        <>
          <div className="kp-sec">选项一：用原来的主口令恢复加密（推荐）</div>
          <div className="kp-hint">
            用原来的主口令恢复原来的加密保存：找回码、找回邮箱、主口令都保持不变，凭据与分组按原数据密钥重新加密。
          </div>
          <div className="kp-row2">
            <input className="kp-input kp-pass-sm" type="password" placeholder="原来的主口令" value={oldPass} onChange={(e) => setOldPass(e.target.value)} autoComplete="current-password" />
            <button className="lp-btn lp-btn-primary" disabled={busy || !oldPass} onClick={() => void restoreOld()}>用原主口令恢复加密</button>
          </div>
          <div className="kp-hint">—— 或重新设置（相当于重新初始化加密）： ——</div>
          <div className="kp-sec">新的主口令</div>
          <div className="kp-row2 kp-passrow">
            <input className="kp-input kp-pass-sm" type="password" placeholder="主口令（至少 4 位）" value={np1} onChange={(e) => setNp1(e.target.value)} autoComplete="new-password" />
            <input className="kp-input kp-pass-sm" type="password" placeholder="再输入一次" value={np2} onChange={(e) => setNp2(e.target.value)} autoComplete="new-password" />
          </div>
          {/* 已配置好的邮箱 / SMTP 不再显示在界面上：默认折叠，点「修改配置」才展开 */}
          <div className="kp-sec">邮箱配置</div>
          {!mailOpen && info?.mail && info?.email ? (
            <div className="kp-actions">
              <span className="kp-hint">已保存</span>
              <button className="lp-btn" onClick={() => setMailOpen(true)}>修改配置</button>
            </div>
          ) : (
            <>
              <div className="kp-sec">找回邮箱（忘记口令时接收找回码）</div>
              <input className="kp-input" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
              <div className="kp-sec">发信邮箱（SMTP）</div>
              <div className="kp-row3">
                <input className="kp-input" placeholder="邮箱账号" value={mail.user} onChange={(e) => setMail((cur) => ({ ...cur, user: e.target.value.trim() }))} />
                <input className="kp-input" placeholder="SMTP 服务器" value={mail.host} onChange={(e) => setMail((cur) => ({ ...cur, host: e.target.value.trim() }))} />
                <input className="kp-input" placeholder="端口" value={mail.port} onChange={(e) => setMail((cur) => ({ ...cur, port: e.target.value.trim() }))} />
              </div>
              <div className="kp-row2">
                <select className="kp-input" value={mail.security} onChange={(e) => setMail((cur) => ({ ...cur, security: e.target.value as MailDraft['security'] }))}>
                  <option value="ssl">SSL（465）</option>
                  <option value="starttls">STARTTLS（587）</option>
                </select>
                <input className="kp-input" type="password" placeholder={info?.passwordSaved ? 'SMTP 密码（留空 = 沿用已保存的）' : 'SMTP 密码（授权码 / 应用专用密码）'} value={mail.password} onChange={(e) => setMail((cur) => ({ ...cur, password: e.target.value }))} autoComplete="new-password" />
              </div>
              {info?.mail && info?.email && (
                <div className="kp-actions">
                  <button className="lp-btn" onClick={() => setMailOpen(false)}>收起</button>
                </div>
              )}
            </>
          )}
          {err && <div className="kp-error">{err}</div>}
          {msg && <div className="kp-hint">{msg}</div>}
          <div className="kp-actions">
            <button className="lp-btn lp-btn-primary" disabled={busy} onClick={() => void toEncrypt()}>全部文件改回加密保存</button>
            <button className="lp-btn" onClick={p.onClose}>关闭</button>
          </div>
          <div className="kp-hint">明文文件会按新口令全部加密并删除明文（每个文件解密校验通过才删）。</div>
        </>
      )}
      {!p.plain && (
      <>
      <div className="kp-sec">指纹解锁（Windows Hello）</div>
      {helloOn ? (
        <div className="kp-hint">
          已开启：锁定界面点「指纹解锁」即可直接打开（没有读到指纹时会走 Windows Hello 的 PIN / 人脸）。主口令与找回码照常可用。
        </div>
      ) : (
        <div className="kp-hint">
          开启后，锁定界面可用 Windows Hello（指纹 / 人脸 / PIN）直接解锁，不用输入主口令；主口令与找回码照常可用。
        </div>
      )}
      <div className="kp-actions">
        {helloOn ? (
          <button className="lp-btn" disabled={helloBusy} onClick={() => void helloDisable()}>{helloBusy ? '处理中…' : '关闭指纹解锁'}</button>
        ) : (
          <button className="lp-btn" disabled={helloBusy || helloReady === false} onClick={() => void helloEnable()}>{helloBusy ? '等待 Windows Hello…' : '开启指纹解锁'}</button>
        )}
      </div>
      {helloReady === false && <div className="kp-hint">这台电脑没有可用的 Windows Hello（未录入指纹 / 人脸 / PIN，或系统未启用）。</div>}
      <div className="kp-sec">邮箱配置</div>
      {!mailOpen && info?.mail && info?.email ? (
        <div className="kp-actions">
          <span className="kp-hint">已保存</span>
          <button className="lp-btn" onClick={() => setMailOpen(true)}>修改配置</button>
        </div>
      ) : (
      <>
      <div className="kp-sec">找回邮箱（忘记主口令时接收找回码）</div>
      <input className="kp-input" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
      <div className="kp-sec">发信邮箱（SMTP）{info?.passwordSaved ? '· 密码已保存' : '· 密码未保存，发信前需填写'}</div>
      <div className="kp-row3">
        <input className="kp-input" placeholder="邮箱账号" value={mail.user} onChange={(e) => setMail((cur) => ({ ...cur, user: e.target.value.trim() }))} />
        <input className="kp-input" placeholder="SMTP 服务器" value={mail.host} onChange={(e) => setMail((cur) => ({ ...cur, host: e.target.value.trim() }))} />
        <input className="kp-input" placeholder="端口" value={mail.port} onChange={(e) => setMail((cur) => ({ ...cur, port: e.target.value.trim() }))} />
      </div>
      <div className="kp-row2">
        <select className="kp-input" value={mail.security} onChange={(e) => setMail((cur) => ({ ...cur, security: e.target.value as MailDraft['security'] }))}>
          <option value="ssl">SSL（465）</option>
          <option value="starttls">STARTTLS（587）</option>
        </select>
        <input className="kp-input" type="password" placeholder={info?.passwordSaved ? 'SMTP 密码（留空 = 不修改）' : 'SMTP 密码（授权码 / 应用专用密码）'} value={mail.password} onChange={(e) => setMail((cur) => ({ ...cur, password: e.target.value }))} autoComplete="new-password" />
      </div>
      <div className="kp-actions">
        <button className="lp-btn" disabled={busy || !mail.password} onClick={() => void api.mailTest(mailFromDraft(mail)!, mail.password).then((r) => p.showToast(r.ok ? '测试邮件已发送' : `发送失败：${r.error}`))}>发送测试邮件</button>
        <button className="lp-btn" disabled={busy} onClick={() => void resend()}>重新发送找回码</button>
        <button className="lp-btn lp-btn-primary" disabled={busy} onClick={() => void saveMail()}>保存邮箱设置</button>
      </div>
      {info?.mail && info?.email && (
        <div className="kp-actions">
          <button className="lp-btn" onClick={() => setMailOpen(false)}>收起</button>
        </div>
      )}
      </>
      )}
      <div className="kp-actions">
        <button
          className="lp-btn"
          onClick={() => void api.lockboxRecoveryCode().then((r) => setCode(r.code))}
        >
          显示找回码
        </button>
        {code && (
          <>
            <span className="kp-code">{code}</span>
            <button className="lp-btn" onClick={() => void copyToClipboard(code).then(() => p.showToast('找回码已复制'))}>复制</button>
          </>
        )}
      </div>
      <div className="kp-sec">修改主口令</div>
      <div className="kp-row2 kp-passrow">
        <input className="kp-input kp-pass-sm" type="password" placeholder="新主口令（至少 4 位）" value={np1} onChange={(e) => setNp1(e.target.value)} autoComplete="new-password" />
        <input className="kp-input kp-pass-sm" type="password" placeholder="再输入一次" value={np2} onChange={(e) => setNp2(e.target.value)} autoComplete="new-password" />
      </div>
      <div className="kp-actions">
        <button className="lp-btn" disabled={busy || !np1} onClick={() => void changePasscode()}>更新主口令</button>
        <button className="lp-btn" onClick={p.onClose}>关闭</button>
      </div>
      {err && <div className="kp-error">{err}</div>}
      {msg && <div className="kp-hint">{msg}</div>}
      <div className="kp-hint">找回码等同于保险库的访问权：拿到找回码的人加上这台电脑上的数据文件就能打开保险库，请只保存在你自己的邮箱里。</div>
      </>
      )}
    </div>
  );
}
