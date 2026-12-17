// Dock 配置回归（「Dock 前几个图标删了又回来」事故）：
// - appsPinned 语义：删空后不得回落自动推荐（旧 bug：删掉第二个应用时 appss 显式标记丢失 → 已删项全部复活）
// - normalizeConfig 清洗：去重 / 非法 id 过滤 / 旧版配置（无 appsPinned）升级
import { describe, expect, it } from 'vitest';
import { BUILTIN_BY_ID, BUILTIN_IDS, autoScore, normalizeConfig, type DockConfig } from '../src/gui/dockConfig';

const base = (): DockConfig => ({
  v: 3,
  autohide: true,
  replaceTaskbar: false,
  size: 46,
  apps: [],
  appsPinned: false,
  builtin: ['todo', 'nav', 'keys', 'ai'],
  position: 'bottom',
  style: 'classic',
});

describe('Dock 配置（normalizeConfig）', () => {
  it('删空应用后仍保持显式管理（appsPinned=true），不回到自动推荐', () => {
    const pinned = normalizeConfig({ ...base(), apps: ['a', 'b'], appsPinned: true });
    expect(pinned.appsPinned).toBe(true);
    const emptied = normalizeConfig({ ...pinned, apps: [] });
    expect(emptied.appsPinned).toBe(true); // 关键：删空 = 真的空
    expect(emptied.apps).toEqual([]);
  });

  it('旧版配置无 appsPinned 但 apps 非空 → 视为显式管理，删除后不再复活', () => {
    const legacy = { ...base(), apps: ['x', 'y'] } as DockConfig; // 模拟旧版本写入（无 appsPinned 字段语义）
    const n = normalizeConfig(legacy);
    expect(n.appsPinned).toBe(true);
    const afterRemove = normalizeConfig({ ...n, apps: ['y'] });
    expect(afterRemove.appsPinned).toBe(true);
    expect(afterRemove.apps).toEqual(['y']);
  });

  it('apps 去重：同一 id 重复写入只保留一个槽位', () => {
    const n = normalizeConfig({ ...base(), apps: ['a', 'a', 'b', 'a'] });
    expect(n.apps).toEqual(['a', 'b']);
  });

  it('非字符串 id 与非法 builtin id 被过滤', () => {
    const n = normalizeConfig({
      ...base(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      apps: ['ok', 42, null, 'fine'] as any,
      builtin: ['todo', 'hack', 'nav'] as any,
    });
    expect(n.apps).toEqual(['ok', 'fine']);
    expect(n.builtin).toEqual(['todo', 'nav']);
  });

  it('非法数值/位置回落默认值，版本恒为 v3', () => {
    const n = normalizeConfig({ ...base(), size: 999, position: 'diagonal' as never, v: 1 });
    expect(n.size).toBe(58);
    expect(n.position).toBe('bottom');
    expect(n.v).toBe(3);
  });

  it('底板样式：默认 classic，glass 可保留，非法值回落 classic', () => {
    expect(normalizeConfig(base()).style).toBe('classic');
    expect(normalizeConfig({ ...base(), style: 'glass' }).style).toBe('glass');
    expect(normalizeConfig({ ...base(), style: 'neon' as never }).style).toBe('classic');
  });

  it('builtin 白名单与内置定义一致（5 个功能 id 全部合法）', () => {
    expect(BUILTIN_IDS.size).toBe(5);
  });

  it('已下线的入口（最近笔记 note、独立时钟 clock）从旧配置里自动清洗，其余顺序保持不变', () => {
    const legacy = { ...base(), builtin: ['clock', 'note', 'todo', 'note', 'nav', 'clock', 'note', 'keys', 'ai'] } as DockConfig;
    expect(normalizeConfig(legacy).builtin).toEqual(['todo', 'nav', 'keys', 'ai']);
  });

  it('Dock 的待办入口指向合并后的「时间 · 日历 · 待办」卡', () => {
    const todo = BUILTIN_BY_ID.get('todo');
    expect(todo?.card).toBe('clock');
    expect(BUILTIN_BY_ID.has('clock' as never)).toBe(false);
  });

  it('autoScore：常用应用得分高于卸载项（自动推荐不再捞回垃圾项）', () => {
    const good = autoScore({ id: '1', name: 'Google Chrome', path: 'C:\\ProgramData\\...\\Chrome.lnk', group: '公共' });
    const bad = autoScore({ id: '2', name: 'Uninstall Chrome', path: 'C:\\...\\unins000.exe', group: '公共' });
    expect(good).toBeGreaterThan(bad);
  });
});
