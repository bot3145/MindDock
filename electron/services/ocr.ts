// OCR 服务（M10，功能清单 3-1/3-2/3-3）：tesseract.js + 中英文
// 语言包本地化：app/tessdata/{lang}.traineddata.gz（npm @tesseract.js-data 包内置），
// 不依赖在线下载（tessdata.projectnaptha.com 大文件下载易失败）。
// 注意：启动日志中的 `Error opening data file ./...traineddata` 为 tesseract 内部
// 默认语言探测噪音，非致命（识别正常完成）。
import path from 'node:path';
import os from 'node:os';
import { app } from 'electron';

export interface OcrResult {
  text: string;
  lang: string;
}

type TesseractModule = {
  recognize: (
    image: Buffer | string,
    lang: string,
    options?: unknown,
    workerOptions?: { langPath?: string; cachePath?: string; gzip?: boolean },
  ) => Promise<{ data: { text: string } }>;
};

let tesseract: TesseractModule | null = null;

async function getTesseract(): Promise<TesseractModule> {
  if (!tesseract) {
    // tesseract.js 按需加载（避免主进程启动开销）
    const mod = (await import('tesseract.js')) as unknown as { default?: TesseractModule } & TesseractModule;
    tesseract = mod.default ?? mod;
  }
  return tesseract;
}

function tessdataPath(): string {
  try {
    // 打包态：tessdata 在 asar.unpack（worker_threads 不支持 asar fs 补丁，必须物理路径）
    const base = app.getAppPath().replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    return path.join(base, 'tessdata');
  } catch {
    return path.join(process.cwd(), 'tessdata');
  }
}

export async function ocrImage(png: Buffer, lang = 'chi_sim+eng', cacheDir?: string): Promise<OcrResult> {
  const t = await getTesseract();
  const r = await t.recognize(png, lang, undefined, {
    langPath: tessdataPath(),
    cachePath: cacheDir ? path.join(cacheDir, 'tessdata-cache') : path.join(os.tmpdir(), 'minddock-tessdata-cache'),
    gzip: true,
  });
  return { text: (r.data.text ?? '').trim(), lang };
}

/** 批量 OCR（3-3）：多图合并为一个笔记正文 */
export async function ocrBatch(pngs: { name: string; data: Buffer }[], lang = 'chi_sim+eng'): Promise<string> {
  const parts: string[] = [];
  for (const p of pngs) {
    const r = await ocrImage(p.data, lang);
    parts.push(`## ${p.name}\n\n${r.text}\n`);
  }
  return parts.join('\n');
}
