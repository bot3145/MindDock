// MCP 服务编排（主进程）：按设置启停 HTTP 服务、保管访问令牌、对外给状态。
// 令牌：首次启用时生成 32 字节随机数（hex），经 safeStorage（系统密钥环）加密后存 配置/mcp-token.enc —— 明文只在主进程内存里；
// 系统密钥环不可用时不落盘（重启换新令牌，界面会提示）。日志不打印令牌与笔记内容。
import crypto from 'node:crypto';
import { loadAppSettings } from './appSettings';
import { McpHttpServer } from './mcpServer';
import { MCP_TOOLS, callMcpTool, type McpToolContext } from './mcpTools';
import type { VaultService } from '../vault/vault';

export interface McpTokenStore {
  /** 取出已保存的令牌（没有 / 解不开 → null） */
  load(): string | null;
  save(token: string): void;
  /** 令牌是否落盘保存（false = 仅本次运行有效） */
  readonly persistent: boolean;
}

export interface McpStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  url: string | null;
  token: string;
  readOnly: boolean;
  tokenPersistent: boolean;
  /** 设置里的端口与实际监听的不一致（改过端口，重启 MindDock 后生效） */
  pendingPort: boolean;
  /** 端口被占用等导致没能监听时的原因 */
  error: string | null;
}

export const MCP_INSTRUCTIONS = [
  'MindDock 知坞的笔记库：明文 Markdown 笔记按「笔记本（文件夹）/笔记.md」组织。',
  '先用 list_notes 浏览目录、search_notes 全文搜索，再 read_note 读正文；写入类工具会直接改笔记文件并进入同步与版本历史。',
  '路径一律是笔记库内的相对路径（/ 分隔）。保险库凭据与私密笔记本属于加密内容，不通过 MCP 开放。',
].join('\n');

export class McpService {
  private server: McpHttpServer | null = null;
  private token = '';
  private runningReadOnly = false;
  /** 正在监听的服务当初请求的首选端口（设置里的端口；实际端口可能因被占用而后移，见 status().port） */
  private runningPreferred = 0;
  private lastError: string | null = null;
  private starting: Promise<number> | null = null;

  constructor(
    private deps: {
      configDir: () => string;
      vault: () => VaultService | null;
      tokenStore: McpTokenStore;
      version: () => string;
      log: (msg: string) => void;
    },
  ) {}

  /** 按设置对齐服务状态：关 → 停；开 → 没起就起；只读开关变了 → 重启（换 backend 口径）。
   *  端口只认启动时的设置：运行中改端口不主动重启（改端口提示重启生效，见 status().pendingPort） */
  async apply(): Promise<void> {
    const s = loadAppSettings(this.deps.configDir());
    if (!s.mcpEnabled) {
      await this.stop();
      return;
    }
    if (this.server && this.runningReadOnly === s.mcpReadOnly) return;
    await this.restart(s.mcpPort, s.mcpReadOnly);
  }

  /** 端口被占用时依次往后试 10 个 */
  async start(preferredPort: number, readOnly: boolean): Promise<number> {
    if (this.starting) {
      await this.starting;
    }
    this.runningPreferred = preferredPort;
    this.starting = (async () => {
      await this.stop();
      this.runningReadOnly = readOnly;
      this.lastError = null;
      const ctx: McpToolContext = { vault: null, readOnly };
      const backend = {
        serverInfo: { name: 'minddock', version: this.deps.version() },
        instructions: MCP_INSTRUCTIONS,
        listTools: () => MCP_TOOLS,
        callTool: async (name: string, args: Record<string, unknown>) => {
          ctx.vault = this.deps.vault();
          ctx.readOnly = this.runningReadOnly;
          return callMcpTool(ctx, name, args);
        },
      };
      for (let i = 0; i < 10; i++) {
        const port = preferredPort + i;
        const server = new McpHttpServer({ port, token: () => this.token, backend, log: this.deps.log });
        try {
          const bound = await server.start();
          this.server = server;
          this.deps.log(`[mcp] listening on http://127.0.0.1:${bound}/mcp (readOnly=${readOnly})`);
          return bound;
        } catch (e) {
          this.lastError = `端口 ${port} 监听失败：${(e as Error).message}`;
        }
      }
      this.deps.log(`[mcp] failed to listen: ${this.lastError}`);
      return 0;
    })();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (s) {
      await s.stop();
      this.deps.log('[mcp] stopped');
    }
  }

  status(): McpStatus {
    const s = loadAppSettings(this.deps.configDir());
    const running = !!this.server;
    return {
      enabled: s.mcpEnabled,
      running,
      port: this.server?.listeningPort ?? s.mcpPort,
      url: running ? `http://127.0.0.1:${this.server!.listeningPort}/mcp` : null,
      token: this.ensureToken(),
      readOnly: this.server ? this.runningReadOnly : s.mcpReadOnly,
      tokenPersistent: this.deps.tokenStore.persistent,
      // 端口改过但还没重启：设置里是新端口，实际监听还是旧端口（提示「重启生效」）
      pendingPort: !!(this.server && this.server.listeningPort !== s.mcpPort),
      error: this.lastError,
    };
  }

  /** 重新生成访问令牌：旧令牌立即失效（已接入的 Agent 要更新配置） */
  regenerateToken(): string {
    this.token = crypto.randomBytes(32).toString('hex');
    try {
      this.deps.tokenStore.save(this.token);
    } catch (e) {
      this.deps.log('[mcp] token save failed: ' + (e as Error).message);
    }
    return this.token;
  }

  private async restart(port: number, readOnly: boolean): Promise<void> {
    this.ensureToken();
    await this.start(port, readOnly);
  }

  private ensureToken(): string {
    if (this.token) return this.token;
    try {
      const saved = this.deps.tokenStore.load();
      if (saved && saved.length >= 32) {
        this.token = saved;
        return this.token;
      }
    } catch {
      /* 解不开 → 当没有 */
    }
    return this.regenerateToken();
  }
}
