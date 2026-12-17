import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../ipc';
import { CardFrame } from './CardFrame';

interface ChatMsg {
  role: 'user' | 'assistant' | 'tool-event' | 'error';
  content: string;
}

interface AiConfigView {
  config: { baseUrl: string; model: string; temperature: number; maxRounds: number; allowWrite: boolean; systemExtra: string };
  hasKey: boolean;
  keyHint: string | null;
}

// AI 卡（M9）：设置区（baseUrl/model/key）+ 对话区（工具事件/停止/撤销）
export function AiCard(): React.ReactElement {
  const [cfg, setCfg] = useState<AiConfigView | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [keyInput, setKeyInput] = useState('');
  const [sessionId] = useState(() => 'card' + Date.now().toString(36));
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [undoIds, setUndoIds] = useState<string[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  /** 最新消息引用（ai:done 时取末条 assistant 落盘会话历史） */
  const messagesRef = useRef<ChatMsg[]>([]);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    void api.aiConfigGet().then((r) => {
      setCfg(r);
      setBaseUrl(r.config.baseUrl);
      setModel(r.config.model);
      setShowSettings(!r.hasKey);
    });
  }, []);

  // 会话历史加载（v4.2 落盘 AI/会话/）：今天 + 昨天，最多回放 80 条
  useEffect(() => {
    void (async () => {
      try {
        const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
        const today = new Date().toISOString().slice(0, 10);
        const a = await api.aiHistoryGet(yesterday);
        const b = await api.aiHistoryGet(today);
        const entries = [...a.entries, ...b.entries].slice(-80);
        if (entries.length > 0) {
          setMessages(entries.map((e) => ({ role: e.role === 'assistant' ? 'assistant' : 'user', content: e.text }) as ChatMsg));
          setTimeout(scrollBottom, 60);
        }
      } catch {
        /* 历史读取失败 → 空会话 */
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const scrollBottom = () => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  };

  // 事件监听：ai:delta / ai:done / ai:error / ai:tool
  useEffect(() => {
    const off = window.api.onEvent((ev) => {
      const p = (ev.payload ?? {}) as Record<string, unknown>;
      if (p.sessionId !== sessionId) return;
      if (ev.channel === 'ai:delta') {
        const text = String(p.text ?? '');
        setMessages((prev) => {
          const next = [...prev];
          if (next.length && next[next.length - 1].role === 'assistant') next[next.length - 1] = { role: 'assistant', content: text };
          else next.push({ role: 'assistant', content: text });
          return next;
        });
        scrollBottom();
      } else if (ev.channel === 'ai:tool') {
        const phase = String(p.phase ?? '');
        const name = String(p.name ?? '');
        if (phase === 'start') {
          setMessages((prev) => [...prev, { role: 'tool-event', content: `⚙ ${name} 执行中…` }]);
        } else {
          const ok = p.ok !== false;
          const result = String(p.result ?? '');
          setMessages((prev) => {
            const next = [...prev];
            const i = next.map((m) => m.role === 'tool-event').lastIndexOf(true);
            if (i >= 0) next[i] = { role: 'tool-event', content: `${ok ? '✓' : '✗'} ${name} ${result ? '· ' + result : ''}` };
            else next.push({ role: 'tool-event', content: `${ok ? '✓' : '✗'} ${name}` });
            return next;
          });
        }
        scrollBottom();
      } else if (ev.channel === 'ai:error') {
        setMessages((prev) => [...prev, { role: 'error', content: String(p.message ?? '未知错误') }]);
        setSending(false);
        scrollBottom();
      } else if (ev.channel === 'ai:done') {
        // 会话落盘：取末条 assistant 完整回答（工具事件不落盘，结果已体现在回答里）
        const last = messagesRef.current[messagesRef.current.length - 1];
        if (last && last.role === 'assistant' && last.content) {
          void api.aiHistoryAppend({ ts: Date.now(), role: 'assistant', text: last.content }).catch(() => {});
        }
        setSending(false);
        scrollBottom();
      }
    }, ['ai:delta', 'ai:tool', 'ai:error', 'ai:done']);
    return off;
  }, [sessionId]);

  const send = useCallback(async () => {
    const text = input.trim();
    if (!text || sending) return;
    setInput('');
    setMessages((prev) => [...prev, { role: 'user', content: text }]);
    void api.aiHistoryAppend({ ts: Date.now(), role: 'user', text }).catch(() => {});
    setSending(true);
    try {
      const r = await api.aiSend(sessionId, text);
      if (r.undoIds && r.undoIds.length) setUndoIds(r.undoIds);
      if (!r.ok && r.error) {
        setMessages((prev) => [...prev, { role: 'error', content: r.error ?? '发送失败' }]);
        setSending(false);
      }
    } catch (e) {
      setMessages((prev) => [...prev, { role: 'error', content: String((e as Error).message) }]);
      setSending(false);
    }
    scrollBottom();
  }, [input, sending, sessionId]);

  const saveSettings = async () => {
    try {
      await api.aiConfigSet({ baseUrl: baseUrl.trim(), model: model.trim() });
      if (keyInput.trim()) await api.aiKeySet(keyInput.trim());
      const r = await api.aiConfigGet();
      setCfg(r);
      setShowSettings(false);
      setKeyInput('');
    } catch (e) {
      setMessages((prev) => [...prev, { role: 'error', content: '保存设置失败：' + String((e as Error).message) }]);
    }
  };

  const undo = async () => {
    for (const id of undoIds) {
      const msg = await api.aiUndo(id);
      setMessages((prev) => [...prev, { role: 'tool-event', content: '↩ ' + msg }]);
    }
    setUndoIds([]);
    scrollBottom();
  };

  const stop = () => void api.aiStop();

  return (
    <CardFrame title="AI 助手" kind="ai" className="ai-card">
      <div className="ai-wrap no-drag">
        {showSettings ? (
          <div className="ai-settings">
            <input placeholder="Base URL（OpenAI 兼容）" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
            <input placeholder="模型名" value={model} onChange={(e) => setModel(e.target.value)} />
            <input
              type="password"
              placeholder={cfg?.hasKey ? 'API Key 已配置，输入可覆盖' : 'API Key（safeStorage 加密存储）'}
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
            />
            <div className="key-form-actions">
              <button onClick={() => void saveSettings()}>保存</button>
              {cfg?.hasKey && (
                <button
                  onClick={() => {
                    void api.aiKeyClear().then(() => api.aiConfigGet().then((r) => setCfg(r)));
                    setShowSettings(false);
                  }}
                >
                  清除 Key
                </button>
              )}
              {cfg?.hasKey && <button onClick={() => setShowSettings(false)}>关闭</button>}
            </div>
          </div>
        ) : (
          <div className="ai-toolbar">
            <button onClick={() => setShowSettings(true)} title="设置">
              ⚙ 设置{cfg?.hasKey ? '' : '（未配置 Key）'}
            </button>
            <span className="spacer" />
            {sending && (
              <button onClick={stop} className="ai-stop">
                ■ 停止
              </button>
            )}
            {!sending && undoIds.length > 0 && (
              <button onClick={() => void undo()} title="撤销本次 AI 写入">
                ↩ 撤销
              </button>
            )}
          </div>
        )}

        <div className="ai-messages" ref={listRef}>
          {messages.length === 0 && <div className="card-empty">向 AI 提问，可用工具读写笔记/待办</div>}
          {messages.map((m, i) => (
            <div key={i} className={`ai-msg ai-msg-${m.role}`}>
              {m.content}
            </div>
          ))}
          {sending && messages[messages.length - 1]?.role === 'user' && <div className="ai-msg ai-msg-tool-event">思考中…</div>}
        </div>

        <div className="ai-input">
          <textarea
            rows={2}
            placeholder="输入消息，Enter 发送"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
        </div>
      </div>
    </CardFrame>
  );
}
