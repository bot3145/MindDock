// CodeMirror 6 Markdown 编辑器（M3 1-2）
import React, { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { EditorView, keymap, type KeyBinding } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';

// —— 暗色主题（v4.1 修复：原先编辑器永远浅色，深色模式形同虚设）——
function darkViewTheme() {
  return EditorView.theme(
    {
      '&': { color: 'var(--text)', backgroundColor: 'var(--card)' },
      '.cm-content': { caretColor: 'var(--accent)' },
      '&.cm-focused': { outline: 'none' },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
        backgroundColor: 'rgba(64, 156, 255, 0.30)',
      },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)' },
      '.cm-activeLine': { backgroundColor: 'rgba(255, 255, 255, 0.05)' },
      '.cm-selectionMatch': { backgroundColor: 'rgba(53, 189, 124, 0.28)' },
    },
    { dark: true },
  );
}

const mdDarkHighlight = HighlightStyle.define([
  { tag: t.heading, color: '#79b8ff', fontWeight: 'bold' },
  { tag: t.strong, color: '#f0f2f6', fontWeight: 'bold' },
  { tag: t.emphasis, fontStyle: 'italic', color: '#f0f2f6' },
  { tag: t.link, color: '#5fb0ff', textDecoration: 'underline' },
  { tag: t.url, color: '#98a0ab' },
  { tag: t.monospace, color: '#ce9178' },
  { tag: t.quote, color: '#98a0ab', fontStyle: 'italic' },
  { tag: t.list, color: '#d7ba7d' },
  { tag: t.processingInstruction, color: '#d7ba7d' },
]);

// md 格式快捷键（Joplin/Typora 常用集）：
// Ctrl+1~6 标题 N / Ctrl+0 正文 / Ctrl+B 加粗 / Ctrl+I 斜体 / Ctrl+E 行内代码 / Ctrl+K 链接
// 包裹型：选中包裹、重复取消；标题型：逐行切换（相同级别则退回正文）
function makeMdKeymap(): KeyBinding[] {
  const toggle = (view: EditorView, mark: string): boolean => {
    const { from, to } = view.state.selection.main;
    const doc = view.state.doc.toString();
    const sel = doc.slice(from, to);
    const before = doc.slice(Math.max(0, from - mark.length), from);
    const after = doc.slice(to, to + mark.length);
    if (sel.startsWith(mark) && sel.endsWith(mark) && sel.length >= mark.length * 2) {
      view.dispatch({ changes: { from, to, insert: sel.slice(mark.length, sel.length - mark.length) } });
      return true;
    }
    if (before === mark && after === mark && from === to) {
      view.dispatch({ changes: [{ from: from - mark.length, to: from }, { from: to, to: to + mark.length }], selection: { anchor: from - mark.length } });
      return true;
    }
    view.dispatch({ changes: { from, to, insert: mark + sel + mark }, selection: { anchor: from + mark.length, head: to + mark.length } });
    return true;
  };

  const setHeading = (view: EditorView, level: number): boolean => {
    const { from, to } = view.state.selection.main;
    const start = view.state.doc.lineAt(from).number;
    const end = view.state.doc.lineAt(to).number;
    const changes: { from: number; to: number; insert: string }[] = [];
    for (let ln = start; ln <= end; ln++) {
      const line = view.state.doc.line(ln);
      const m = /^(#{1,6})\s/.exec(line.text);
      const cur = m ? m[1].length : 0;
      const target = level === 0 || cur === level ? 0 : level;
      const body = m ? line.text.slice(m[0].length) : line.text;
      const next = (target > 0 ? '#'.repeat(target) + ' ' : '') + body;
      if (next !== line.text) changes.push({ from: line.from, to: line.to, insert: next });
    }
    if (changes.length) view.dispatch({ changes });
    return true;
  };

  return [
    { key: 'Mod-b', run: (v) => toggle(v, '**') },
    { key: 'Mod-i', run: (v) => toggle(v, '*') },
    { key: 'Mod-e', run: (v) => toggle(v, '`') },
    { key: 'Mod-k', run: (v) => {
        const { from, to } = v.state.selection.main;
        const sel = v.state.sliceDoc(from, to) || '链接文字';
        v.dispatch({ changes: { from, to, insert: `[${sel}](url)` }, selection: { anchor: from + sel.length + 3, head: from + sel.length + 6 } });
        return true;
      } },
    { key: 'Mod-1', run: (v) => setHeading(v, 1) },
    { key: 'Mod-2', run: (v) => setHeading(v, 2) },
    { key: 'Mod-3', run: (v) => setHeading(v, 3) },
    { key: 'Mod-4', run: (v) => setHeading(v, 4) },
    { key: 'Mod-5', run: (v) => setHeading(v, 5) },
    { key: 'Mod-6', run: (v) => setHeading(v, 6) },
    { key: 'Mod-0', run: (v) => setHeading(v, 0) },
  ];
}

interface Props {
  value: string;
  onChange: (v: string) => void;
  path: string;
  /** 已解析主题（light/dark）：dark 时注入暗色视图 + 语法配色；切换即重建视图 */
  theme?: 'light' | 'dark';
  /** 粘贴板/拖入里带文件时回调（App 把文件放进这篇笔记的附件层级，并在光标处插入 <笔记名>.assets/<文件名> 的 md 链接） */
  onInsertFiles?: (files: File[]) => void;
}

/** 供上层工具栏调用：在光标处插入片段（插图 / 网页链接） */
export interface EditorHandle {
  insert: (text: string) => void;
}

export const Editor = forwardRef<EditorHandle, Props>(function Editor(
  { value, onChange, path, theme = 'light', onInsertFiles },
  ref,
): React.ReactElement {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const docRef = useRef(value);
  docRef.current = value;

  useImperativeHandle(
    ref,
    () => ({
      insert: (text: string) => {
        const view = viewRef.current;
        if (!view) return;
        const { from, to } = view.state.selection.main;
        view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } });
        view.focus();
      },
    }),
    [],
  );

  // 粘贴文件：clipboardData.files 非空 → 交给上层落盘并插入链接（阻止默认的二进制粘贴）
  const onPaste = (e: React.ClipboardEvent<HTMLDivElement>): void => {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length === 0 || !onInsertFiles) return;
    e.preventDefault();
    onInsertFiles(files);
  };

  // 拖入文件（捕获阶段，先于 CodeMirror 自带的「插入文件名」处理）：
  // 含非 .md 文件 → 挂进当前笔记；全是 .md → 不拦截，沿用窗口级「导入到当前文件夹」。
  const onDropCapture = (e: React.DragEvent<HTMLDivElement>): void => {
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0 || !onInsertFiles) return;
    const attach = files.filter((f) => !/\.md$/i.test(f.name));
    if (attach.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    onInsertFiles(attach);
  };

  useEffect(() => {
    if (!hostRef.current) return;
    const dark = theme === 'dark';
    const state = EditorState.create({
      doc: docRef.current,
      extensions: [
        history(),
        markdown({ base: markdownLanguage }),
        keymap.of([...makeMdKeymap(), ...defaultKeymap, ...historyKeymap, indentWithTab]),
        EditorView.lineWrapping,
        ...(dark ? [darkViewTheme(), syntaxHighlighting(mdDarkHighlight)] : []),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) onChangeRef.current(u.state.doc.toString());
        }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    return () => view.destroy();
    // 主题切换重建视图（保文档：docRef 取最新内容）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme]);

  // 外部内容变化（切换笔记 / 外部编辑回读）→ 重置文档
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (view.state.doc.toString() !== value) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
    }
  }, [value, path]);

  return <div className="cm-host" ref={hostRef} onPaste={onPaste} onDropCapture={onDropCapture} />;
});
