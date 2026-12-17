import React, { useEffect } from 'react';
import { ClockCard } from './ClockCard';
import { NavCard } from './NavCard';
import { AiCard } from './AiCard';
import { Dock } from '../Dock';
import { SnipOverlay } from '../capture/SnipOverlay';
import { ScrollHud } from '../capture/ScrollHud';
import { ScrollPick } from '../capture/ScrollPick';
import { ScrollFrame } from '../capture/ScrollFrame';
import { PinView } from '../capture/PinView';

// 卡片窗口换肤（v4.1 修复：原先卡片窗永不应用主题，主窗切主题卡片无反应）。
// 主窗与卡片窗同源共享 localStorage；storage 事件 + theme:changed 广播双通道触发。
function applyCardTheme(): void {
  const theme = localStorage.getItem('md_theme') === 'dark' ? 'dark' : 'light';
  const accent = localStorage.getItem('md_accent') ?? 'blue';
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.accent = accent;
}

function useCardTheme(): void {
  useEffect(() => {
    applyCardTheme();
    const onStorage = (e: StorageEvent) => {
      if (!e.key || e.key === 'md_theme' || e.key === 'md_accent') applyCardTheme();
    };
    window.addEventListener('storage', onStorage);
    const off = window.api?.onEvent((ev) => {
      if (ev.channel === 'theme:changed') applyCardTheme();
    }, ['theme:changed']);
    return () => {
      window.removeEventListener('storage', onStorage);
      off?.();
    };
  }, []);
}

// 卡片路由宿主：主窗口 URL 带 ?card=<kind> 时，整个窗口渲染对应卡片
export function CardHost(p: { kind: string }): React.ReactElement {
  useCardTheme();
  const kind = p.kind;
  if (kind === 'pin') {
    const id = new URLSearchParams(location.search).get('id') ?? '';
    return <PinView pinId={id} />;
  }
  switch (kind) {
    case 'clock':
      return <ClockCard />;
    case 'nav':
      return <NavCard />;
    case 'keys':
      // 凭据不再是卡片：已改为与应用导航同风格的全屏面板（工具栏 / Dock 的「凭据」入口）
      return <div className="card-missing">凭据已改为全屏面板：请从工具栏或 Dock 的「凭据」打开</div>;
    case 'ai':
      return <AiCard />;
    case 'dock':
      return <Dock />;
    case 'snip':
      return <SnipOverlay />;
    case 'scrollhud':
      return <ScrollHud />;
    case 'scrollpick':
      return <ScrollPick />;
    case 'scrollframe':
      return <ScrollFrame />;
    default:
      return <div className="card-missing">未知卡片类型：{kind}</div>;
  }
}
