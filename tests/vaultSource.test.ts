// 凭据源文件夹解析（确定性，不用 AI；一篇文档 = 一条卡片，不过度拆分）。
import { describe, it, expect } from 'vitest';
import { parseSourceCredFile } from '../electron/services/vaultStore';

describe('parseSourceCredFile（凭据源 md 确定性解析）', () => {
  it('有 ## 小节也不拆分：整篇一条，标题 = 文档标题，小节标题保留在备注里', () => {
    const md = ['# NAS-192.0.2.161 凭据', '', '## 管理界面', '- 地址：http://192.0.2.9', '- 账号：admin', '', '## SSH', '- 端口：22', '- 密钥：KEYDATA'].join('\n');
    const out = parseSourceCredFile('NAS-凭据.md', md);
    expect(out.length).toBe(1);
    expect(out[0].title).toBe('NAS-192.0.2.161 凭据');
    expect(out[0].fields).toEqual([
      { k: '地址', v: 'http://192.0.2.9', secret: true },
      { k: '账号', v: 'admin', secret: true },
      { k: '端口', v: '22', secret: true },
      { k: '密钥', v: 'KEYDATA', secret: true },
    ]);
    expect(out[0].notes).toContain('## 管理界面');
    expect(out[0].notes).toContain('## SSH');
  });

  it('无标题：整篇一条，标题 = 文件名，代码围栏与散行进备注（围栏内不当字段）', () => {
    const md = ['设备：ABC', '', '```', 'token:line', '```', '', '备注文字'].join('\n');
    const out = parseSourceCredFile('抖音火山.md', md);
    expect(out.length).toBe(1);
    expect(out[0].title).toBe('抖音火山');
    expect(out[0].fields).toEqual([{ k: '设备', v: 'ABC', secret: true }]);
    expect(out[0].notes).toContain('token:line');
    expect(out[0].notes).toContain('备注文字');
  });

  it('空文件 → 空', () => {
    expect(parseSourceCredFile('empty.md', '')).toEqual([]);
  });
});
