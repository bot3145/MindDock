// Vault watcher（chokidar v4）：外部改动 → 防抖批量触发对账
// unlink/add 对（重命名）不特殊处理——scanner 全量扫描 + 哈希配对天然识别 rename。
import { watch, type FSWatcher } from 'chokidar';

export class VaultWatcher {
  private watcher: FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private onChange: () => void;
  private debounceMs: number;
  private ignoreFn: (relPath: string, isDir: boolean) => boolean;

  constructor(onChange: () => void, debounceMs = 300, ignoreFn?: (relPath: string, isDir: boolean) => boolean) {
    this.onChange = onChange;
    this.debounceMs = debounceMs;
    this.ignoreFn = ignoreFn ?? (() => false);
  }

  start(root: string): void {
    this.stop();
    this.watcher = watch(root, {
      ignoreInitial: true,
      ignored: (p, stats) => {
        const s = String(p).replace(/\\/g, '/');
        let rel = s;
        const normRoot = root.replace(/\\/g, '/').replace(/\/$/, '');
        if (s.startsWith(normRoot)) rel = s.slice(normRoot.length + 1);
        const isDir = stats ? !stats.isFile() : true;
        return this.ignoreFn(rel, isDir);
      },
      awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 },
    });
    const mark = () => {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        this.onChange();
      }, this.debounceMs);
    };
    this.watcher.on('add', mark);
    this.watcher.on('change', mark);
    this.watcher.on('unlink', mark);
    this.watcher.on('addDir', mark);
    this.watcher.on('unlinkDir', mark);
    this.watcher.on('error', () => { /* 单次监听失败不影响后续 */ });
  }

  /**
   * 停止监听某个目录（含其子目录）：删除目录之前调用。
   * Windows 下被监听中的目录会停在「待删除」状态——删除接口返回成功、目录却仍然可见，直到监听器放手。
   */
  unwatch(absPath: string): void {
    if (!this.watcher) return;
    try {
      this.watcher.unwatch(absPath);
    } catch {
      // 本来就没在监听
    }
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.watcher?.close().catch(() => undefined);
    this.watcher = null;
  }
}
