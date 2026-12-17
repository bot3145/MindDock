// 凭据编辑表单（凭据面板与主窗口详情页共用）：名称 / 类型 / 分组 / 若干「字段：值」（可标记为敏感）/ 备注
import React, { useState } from 'react';
import { api, type VaultEntryT, type VaultFieldT } from '../../ipc';
import { ENTRY_KINDS, inferKind, kindDef } from './vaultShared';
import { DEFAULT_GROUP } from './vaultShared';

interface FieldDraft {
  k: string;
  v: string;
  secret: boolean;
}

export function EntryEditor(p: {
  /** null = 新建 */
  initial: VaultEntryT | null;
  groups: string[];
  defaultGroup?: string;
  onSaved: (e: VaultEntryT) => void;
  onCancel: () => void;
  onError: (m: string) => void;
  saveLabel?: string;
}): React.ReactElement {
  const init = p.initial;
  const [title, setTitle] = useState(init?.title ?? '');
  // 类型：'' = 自动识别（按字段推断，不落盘）；用户选了就存下来
  const [kind, setKind] = useState<string>(init?.kind ?? '');
  const [group, setGroup] = useState(init?.group ?? p.defaultGroup ?? DEFAULT_GROUP);
  const [fields, setFields] = useState<FieldDraft[]>(init ? init.fields.map((f) => ({ ...f })) : [{ k: '账号', v: '', secret: false }, { k: '密码', v: '', secret: true }]);
  const [notes, setNotes] = useState(init?.notes ?? '');
  const [show, setShow] = useState<Record<number, boolean>>({});
  const [saving, setSaving] = useState(false);

  const setField = (i: number, patch: Partial<FieldDraft>) =>
    setFields((cur) => cur.map((f, idx) => (idx === i ? { ...f, ...patch } : f)));
  const removeField = (i: number) => setFields((cur) => cur.filter((_, idx) => idx !== i));
  const addField = (k: string, secret = false) => setFields((cur) => [...cur, { k, v: '', secret }]);
  // 密钥类字段（SSH 私钥等）是多行文本，用文本域编辑；其余保持单行
  const isMultiline = (k: string) => /ssh|密钥|private[-_ ]?key|\bkey\b/i.test(k);
  // 从用户挑选的文本文件读入内容（SSH 私钥等）；文件经系统对话框选择，内容只进表单不落明文日志
  const importFile = async (i: number) => {
    try {
      const r = await api.lockboxReadTextFile('选择密钥文件');
      if (r.canceled || !r.text) return;
      setField(i, { v: r.text });
      setFields((cur) => cur.map((f, idx) => (idx === i && !f.k.trim() ? { ...f, k: 'SSH密钥' } : f)));
    } catch (e) {
      p.onError(`读取文件失败：${(e as Error).message}`);
    }
  };

  // 「自动识别」后面括号里实时显示当前会被推断成什么类型
  const inferred = kindDef(inferKind({ title, fields, notes, kind: '' })).label;

  const save = async () => {
    if (!title.trim()) {
      p.onError('名称不能为空');
      return;
    }
    setSaving(true);
    try {
      const clean: VaultFieldT[] = fields.filter((f) => f.k.trim() || f.v).map((f) => ({ k: f.k.trim() || '字段', v: f.v, secret: f.secret }));
      const saved = await api.lockboxWrite({ id: init?.id, title: title.trim(), group: group.trim() || DEFAULT_GROUP, fields: clean, notes, kind });
      p.onSaved(saved);
    } catch (e) {
      p.onError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="kv-form" onKeyDown={(e) => { if (e.key === 'Enter' && (e.target as HTMLElement).tagName !== 'TEXTAREA' && (e.target as HTMLElement).tagName !== 'SELECT') void save(); }}>
      <div className="kv-row2">
        <label className="kv-label">名称</label>
        <input className="kv-input" autoFocus placeholder="如：GitLab(内网)" value={title} onChange={(e) => setTitle(e.target.value)} />
      </div>
      <div className="kv-row2">
        <label className="kv-label">类型</label>
        <select className="kv-input" value={kind} onChange={(e) => setKind(e.target.value)} title="凭据类型：默认按字段自动识别，也可以手动指定">
          <option value="">自动识别（{inferred}）</option>
          {ENTRY_KINDS.map((k) => (
            <option key={k.id} value={k.id}>
              {k.icon} {k.label}
            </option>
          ))}
        </select>
      </div>
      <div className="kv-row2">
        <label className="kv-label">分组</label>
        <input className="kv-input" list="kv-group-list" placeholder={DEFAULT_GROUP} value={group} onChange={(e) => setGroup(e.target.value)} />
        <datalist id="kv-group-list">
          {[...new Set([...p.groups, DEFAULT_GROUP])].map((g) => (
            <option key={g} value={g} />
          ))}
        </datalist>
      </div>
      <div className="kv-label kv-fields-title">
        字段
        <span className="kv-quick">
          <button type="button" onClick={() => addField('账号', false)}>＋ 账号</button>
          <button type="button" onClick={() => addField('密码', true)}>＋ 密码</button>
          <button type="button" onClick={() => addField('网址', false)}>＋ 网址</button>
          <button type="button" onClick={() => addField('SSH密钥', true)}>＋ SSH密钥</button>
          <button type="button" onClick={() => addField('', false)}>＋ 其他</button>
        </span>
      </div>
      {fields.map((f, i) => {
        const multiline = isMultiline(f.k);
        return (
          <div className="kv-frow" key={i}>
            <input className="kv-input kv-fk" placeholder="字段名" value={f.k} onChange={(e) => setField(i, { k: e.target.value })} />
            {multiline ? (
              <textarea
                className="kv-input kv-fv kv-fv-multi"
                placeholder="值（可粘贴多行，或用 📄 从文件导入）"
                rows={3}
                value={f.v}
                onChange={(e) => setField(i, { v: e.target.value })}
                spellCheck={false}
              />
            ) : (
              <input
                className="kv-input kv-fv"
                placeholder="值"
                type={f.secret && !show[i] ? 'password' : 'text'}
                value={f.v}
                onChange={(e) => setField(i, { v: e.target.value })}
                autoComplete="off"
              />
            )}
            {!multiline && (
              <button type="button" className="kv-mini" title={f.secret ? '显示' : '隐藏'} onClick={() => setShow((s) => ({ ...s, [i]: !s[i] }))}>
                {show[i] ? '🙈' : '👁'}
              </button>
            )}
            <button type="button" className="kv-mini" title="从文本文件导入内容（如 SSH 私钥）" onClick={() => void importFile(i)}>
              📄
            </button>
            <button
              type="button"
              className={'kv-mini' + (f.secret ? ' on' : '')}
              title={f.secret ? '敏感字段（默认打码、单击磁贴即复制）' : '标记为敏感字段（密码 / 口令 / 密钥）'}
              onClick={() => setField(i, { secret: !f.secret })}
            >
              🔑
            </button>
            <button type="button" className="kv-mini" title="删除此字段" onClick={() => removeField(i)}>
              ×
            </button>
          </div>
        );
      })}
      <textarea className="kv-input kv-notes" placeholder="备注（可选）" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
      <div className="kv-actions">
        <button type="button" className="lp-btn lp-btn-primary" disabled={saving} onClick={() => void save()}>
          {p.saveLabel ?? '保存'}
        </button>
        <button type="button" className="lp-btn" onClick={p.onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}
