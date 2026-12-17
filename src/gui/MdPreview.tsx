// md 笔记渲染预览（v4.4）：markdown-it 解析（html 关闭 → 原文 HTML 不会执行脚本），
// 相对图片经 media_read 读成 data URL（附件层级「<笔记名>.assets/…」、同目录旧附件、「../截图/」等），外部链接走系统浏览器，
// Vault 内相对链接：.md 在主窗口打开笔记，其余文件交给文件预览面板。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import MarkdownIt from 'markdown-it';
import { api } from '../ipc';
import { isExternalHref, resolveNoteLink } from '../mdLinks';

const md = new MarkdownIt({ html: false, linkify: true, breaks: true });

interface Props {
  relPath: string;
  theme: 'light' | 'dark';
  onClose: () => void;
  /** 点击 Vault 内相对笔记链接（.md）时回调（主窗口打开该笔记） */
  onOpenNote?: (relPath: string) => void;
  /** 点击 Vault 内相对附件链接（非 .md）时回调（文件预览面板） */
  onOpenFile?: (relPath: string) => void;
  /** 直接给出正文：保险库里的凭据文档正文不在磁盘上（磁盘只有密文），由编辑器这边已解密的文本提供 */
  text?: string;
}

export function MdPreview({ relPath, theme, onClose, onOpenNote, onOpenFile, text }: Props): React.ReactElement {
  const [body, setBody] = useState<string | null>(text ?? null);
  const [error, setError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const html = useMemo(() => (body === null ? '' : md.render(body)), [body]);

  useEffect(() => {
    if (text !== undefined) {
      setBody(text);
      setError(null);
      return;
    }
    let dead = false;
    setBody(null);
    setError(null);
    void api
      .noteRead(relPath)
      .then((b) => {
        if (!dead) setBody(b);
      })
      .catch((e: Error) => {
        if (!dead) setError(e.message);
      });
    return () => {
      dead = true;
    };
  }, [relPath, text]);

  // 渲染后处理：相对图片 → data URL；链接 → 系统浏览器 / 主窗口打开笔记
  useEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    let dead = false;
    root.querySelectorAll<HTMLImageElement>('img').forEach((img) => {
      const src = img.getAttribute('src') ?? '';
      const vaultRel = resolveNoteLink(relPath, src);
      if (!vaultRel) return; // http(s)/data: 等绝对地址保持原样
      img.classList.add('md-img-loading');
      void api
        .mediaRead(vaultRel)
        .then((r) => {
          if (dead) return;
          img.src = `data:${r.mime};base64,${r.base64}`;
          img.classList.remove('md-img-loading');
        })
        .catch(() => {
          if (dead) return;
          img.classList.remove('md-img-loading');
          img.classList.add('md-img-broken');
          img.alt = img.alt || '图片缺失';
        });
    });
    root.querySelectorAll<HTMLAnchorElement>('a').forEach((a) => {
      const href = a.getAttribute('href') ?? '';
      const bind = (open: () => void) => {
        a.removeAttribute('href'); // 阻止 Electron 内导航，统一走受控回调
        a.addEventListener('click', (e) => {
          e.preventDefault();
          open();
        });
      };
      if (isExternalHref(href)) {
        bind(() => void api.openExternal(href));
        return;
      }
      const target = resolveNoteLink(relPath, href);
      if (!target) return;
      // 无扩展名视为笔记链接（补 .md）；其余非 .md 目标交给文件预览面板
      const hasExt = /\.[^/]+$/.test(target);
      if (/\.md$/i.test(target) || !hasExt) {
        const noteRel = hasExt ? target : `${target}.md`;
        if (onOpenNote) bind(() => onOpenNote(noteRel));
      } else if (onOpenFile) {
        bind(() => onOpenFile(target));
      }
    });
    return () => {
      dead = true;
    };
  }, [html, relPath, onOpenNote, onOpenFile]);

  return (
    <div className="preview-pane" data-theme={theme}>
      <header className="preview-head">
        <span className="preview-name">{relPath}</span>
        <button className="no-drag" onClick={onClose} title="关闭预览">关闭</button>
      </header>
      <div className="md-preview-body" ref={bodyRef}>
        {error ? (
          <div className="preview-hint">读取失败：{error}</div>
        ) : body === null ? (
          <div className="preview-hint">加载中…</div>
        ) : (
          <div className="md-doc" dangerouslySetInnerHTML={{ __html: html }} />
        )}
      </div>
    </div>
  );
}
