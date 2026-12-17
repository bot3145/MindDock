import React, { useState } from 'react';
import { api } from '../ipc';
import brandIcon from '../assets/brand-512.png';

// 首启向导（PRD §6-1：指定 Vault 目录启动）
export function FirstRun({ onDone }: { onDone: () => void }): React.ReactElement {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choose = async (useDefault: boolean) => {
    setBusy(true);
    setError(null);
    try {
      let root: string | null = null;
      if (useDefault) {
        root = 'D:\\MindDockData';
      } else {
        root = await api.vaultChooseDir();
      }
      if (!root) return;
      await api.vaultInit(root);
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="firstrun">
      <div className="card">
        <img className="firstrun-logo" src={brandIcon} alt="MindDock 知坞" draggable={false} />
        <h1>MindDock 知坞</h1>
        <p className="sub">明文笔记工作台（兼容 Joplin 同步协议）</p>
        <p>
          选择一个目录作为你的 <b>数据目录</b>（全局唯一，支持一键迁移）：<br />
          笔记以 Markdown 明文存放（笔记本 = 文件夹，可被 Obsidian / VS Code 直接打开），<br />
          截图、保险库、待办、密钥、导航留在顶层；缓存、日志、索引、数据库、配置、AI 会话统一收在「系统/」子文件夹。
        </p>
        <div className="actions">
          <button className="primary" disabled={busy} onClick={() => void choose(false)}>选择目录…</button>
          <button disabled={busy} onClick={() => void choose(true)}>使用默认 D:\MindDockData</button>
        </div>
        {error && <div className="error">{error}</div>}
        {busy && <div className="hint">初始化中…</div>}
      </div>
    </div>
  );
}
