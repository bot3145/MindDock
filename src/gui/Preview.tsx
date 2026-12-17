// fishView 万能预览（M5，功能清单 8-5）：@file-viewer/react + preset-all 全格式浏览器内预览
// 入口：左侧树中点击非 MD 文件 → 右侧编辑器同位面板（与笔记一致的浏览位置），非全屏浮层；
// 头部提供「本地打开」跳系统默认应用。文件字节经 file_read IPC 读 Vault。
import React, { lazy, Suspense, useEffect, useState } from 'react';
import { api } from '../ipc';

// preset-all 由 @file-viewer/vite-plugin 自动发现注入，options 无需传 preset
const FileViewer = lazy(() => import('@file-viewer/react'));

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff',
  mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4',
  pdf: 'application/pdf', json: 'application/json', txt: 'text/plain', csv: 'text/csv',
};

interface Props {
  relPath: string;
  theme: 'light' | 'dark';
  onClose: () => void;
}

export function Preview({ relPath, theme, onClose }: Props): React.ReactElement {
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    setFile(null);
    setError(null);
    void (async () => {
      try {
        const r = await api.fileRead(relPath);
        if (dead) return;
        const ext = relPath.slice(relPath.lastIndexOf('.') + 1).toLowerCase();
        const bytes = Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0));
        setFile(new File([bytes], r.name, { type: MIME_BY_EXT[ext] ?? '' }));
      } catch (e) {
        if (!dead) setError((e as Error).message);
      }
    })();
    return () => {
      dead = true;
    };
  }, [relPath]);

  const openLocal = async () => {
    const r = await api.fileOpenLocal(relPath);
    if (!r.ok) setError(`本地打开失败：${r.error ?? '未知错误'}`);
  };

  return (
    <div className="preview-pane">
      <header className="preview-head">
        <span className="preview-name">{relPath}</span>
        <button className="no-drag" onClick={() => void openLocal()} title="调用系统默认应用打开">本地打开</button>
        <button className="no-drag" onClick={onClose} title="关闭预览">关闭</button>
      </header>
      <div className="preview-body">
        {error ? (
          <div className="preview-hint">读取失败：{error}</div>
        ) : !file ? (
          <div className="preview-hint">加载中…</div>
        ) : (
          <Suspense fallback={<div className="preview-hint">预览组件加载中…</div>}>
            <FileViewer
              file={file}
              options={{ theme, toolbar: { position: 'bottom-right' } }}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
}
