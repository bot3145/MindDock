// 应用内输入对话框：替代 window.prompt（Electron 渲染进程不支持 prompt()）
// Enter 提交 / Esc 取消 / 打开即聚焦全选
// password 模式（如保险库主口令）：卡片与输入框放大、口令可切换显示 —— 原来的 380px 小框里输长口令既看不清也难点中
import React, { useEffect, useRef, useState } from 'react';

interface Props {
  title: string;
  initial?: string;
  password?: boolean;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}

export function InputDialog({ title, initial = '', password = false, onSubmit, onCancel }: Props): React.ReactElement {
  const [value, setValue] = useState(initial);
  const [show, setShow] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    if (!password) inputRef.current?.select();
  }, []);

  const input = (
    <input
      ref={inputRef}
      className="dlg-input"
      type={password && !show ? 'password' : 'text'}
      placeholder={password ? '输入主口令，回车确认' : undefined}
      autoComplete={password ? 'off' : undefined}
      spellCheck={password ? false : undefined}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && value) onSubmit(value);
        if (e.key === 'Escape') onCancel();
      }}
    />
  );

  return (
    <div className="dlg-overlay" onMouseDown={onCancel}>
      <div className={'dlg-card' + (password ? ' dlg-pass' : '')} onMouseDown={(e) => e.stopPropagation()}>
        <div className="dlg-title">{title}</div>
        {password ? (
          <div className="dlg-passwrap">
            {input}
            <button type="button" className="dlg-eye" title={show ? '隐藏口令' : '显示口令'} onClick={() => setShow((v) => !v)}>
              {show ? '🙈' : '👁'}
            </button>
          </div>
        ) : (
          input
        )}
        <div className="dlg-actions">
          <button onClick={onCancel}>取消</button>
          <button className="dlg-primary" disabled={!value} onClick={() => value && onSubmit(value)}>
            确定
          </button>
        </div>
      </div>
    </div>
  );
}
