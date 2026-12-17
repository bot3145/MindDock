// 工作台/Dock 高清图标提取（Windows）：单次 PowerShell 批量走 Shell 图标管线
// （IShellItemImageFactory::GetImage，与资源管理器显示的图标同源，支持 .lnk 的 IconLocation / UWP 别名），
// 请求 256px jumbo。失败项由调用方回落 Electron getFileIcon。
// PS 脚本内先取 .lnk 自身（= 资源管理器显示的原始图标），失败再用 WScript.Shell 解析目标重试，再退 48px。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

/* eslint-disable @typescript-eslint/no-var-requires */
const PS_EXTRACT = `$ErrorActionPreference='SilentlyContinue'
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Drawing;
using System.Drawing.Imaging;
public class MdkIcon {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  public static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("gdi32.dll")] public static extern int GetDIBits(IntPtr dc, IntPtr hbm, uint start, uint lines, IntPtr bits, ref BITMAPINFO bi, uint usage);
  [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IShellItemImageFactory {
    [PreserveSig] int GetImage(MdkSize size, int flags, out IntPtr phbm);
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct MdkSize { public int cx; public int cy; }
  [StructLayout(LayoutKind.Sequential)]
  public struct BITMAPINFOHEADER { public uint biSize; public int biWidth; public int biHeight; public ushort biPlanes; public ushort biBitCount; public uint biCompression; public uint biSizeImage; public int biXPelsPerMeter; public int biYPelsPerMeter; public uint biClrUsed; public uint biClrImportant; }
  [StructLayout(LayoutKind.Sequential)]
  public struct BITMAPINFO { public BITMAPINFOHEADER bmiHeader; public uint colors; }
  public static bool ExtractTo(string src, string outPng, int size) {
    try {
      Guid iid = new Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b");
      object o;
      SHCreateItemFromParsingName(src, IntPtr.Zero, ref iid, out o);
      var f = (IShellItemImageFactory)o;
      IntPtr hbm;
      var sz = new MdkSize { cx = size, cy = size };
      // SIIGBF_ICONONLY(1) | SIIGBF_BIGGERSIZEOK(4)：保证返回透明图标而非目标文件的不透明缩略渲染
      // （部分 .lnk 在 flags=4 时返回黑底缩略图 → 图标画布被不透明背景填满，网格里显示成「画布中心一小块」）
      int hr = f.GetImage(sz, 5, out hbm);
      if (hr != 0 || hbm == IntPtr.Zero) hr = f.GetImage(sz, 4, out hbm);
      if (hr != 0 || hbm == IntPtr.Zero) return false;
      var bi = new BITMAPINFO();
      bi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
      bi.bmiHeader.biWidth = size;
      bi.bmiHeader.biHeight = -size;
      bi.bmiHeader.biPlanes = 1;
      bi.bmiHeader.biBitCount = 32;
      bi.bmiHeader.biCompression = 0;
      IntPtr dc = GetDC(IntPtr.Zero);
      var bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
      try {
        var bd = bmp.LockBits(new Rectangle(0, 0, size, size), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        GetDIBits(dc, hbm, 0, (uint)size, bd.Scan0, ref bi, 0);
        bmp.UnlockBits(bd);
        bmp.Save(outPng, ImageFormat.Png);
        return File.Exists(outPng);
      } finally { bmp.Dispose(); DeleteObject(hbm); ReleaseDC(IntPtr.Zero, dc); }
    } catch { return false; }
  }
  /** 剥掉最外圈的单色边框层（白框/描边）：外圈 ≥98% 同色（32 级量化）则画布内缩 1px，直到外圈非单色或画布太小 */
  public static Bitmap StripBorder(Bitmap src) {
    try {
      while (src.Width > 16 && src.Height > 16) {
        int w = src.Width, h = src.Height;
        Rectangle rect = new Rectangle(0, 0, w, h);
        BitmapData bd = src.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        int stride = bd.Stride;
        byte[] buf = new byte[stride * h];
        Marshal.Copy(bd.Scan0, buf, 0, stride * h);
        src.UnlockBits(bd);
        int[] hist = new int[32768];
        int ring = 0;
        for (int x = 0; x < w; x++) {
          int oT = x * 4, oB = (h - 1) * stride + x * 4;
          int kT = ((buf[oT] >> 3) << 10) | ((buf[oT + 1] >> 3) << 5) | (buf[oT + 2] >> 3);
          int kB = ((buf[oB] >> 3) << 10) | ((buf[oB + 1] >> 3) << 5) | (buf[oB + 2] >> 3);
          hist[kT]++; hist[kB]++; ring += 2;
        }
        for (int y = 1; y < h - 1; y++) {
          int oL = y * stride, oR = y * stride + (w - 1) * 4;
          int kL = ((buf[oL] >> 3) << 10) | ((buf[oL + 1] >> 3) << 5) | (buf[oL + 2] >> 3);
          int kR = ((buf[oR] >> 3) << 10) | ((buf[oR + 1] >> 3) << 5) | (buf[oR + 2] >> 3);
          hist[kL]++; hist[kR]++; ring += 2;
        }
        int best = 0;
        for (int k = 1; k < 32768; k++) if (hist[k] > hist[best]) best = k;
        if (hist[best] * 100 < ring * 98) break; // 外圈不是单色 → 边框剥完
        Bitmap next = src.Clone(new Rectangle(1, 1, w - 2, h - 2), src.PixelFormat);
        src.Dispose();
        src = next;
      }
      return src;
    } catch { return src; }
  }

  public static bool CropTo(string srcPng, string outPng) {
    try {
      Bitmap cur = StripBorder(new Bitmap(srcPng));
      // 单轮 alpha/色差裁切（边框已在 StripBorder 剥净，环带众数 = 真实底色）
      {
        int w = cur.Width, h = cur.Height;
        Rectangle rect = new Rectangle(0, 0, w, h);
        BitmapData bd = cur.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        int stride = bd.Stride;
        byte[] buf = new byte[stride * h];
        Marshal.Copy(bd.Scan0, buf, 0, stride * h);
        cur.UnlockBits(bd);
        int minX = w, minY = h, maxX = -1, maxY = -1;
        long opaque = 0;
        long total = (long)w * h;
        for (int y = 0; y < h; y++) {
          int row = y * stride;
          for (int x = 0; x < w; x++) {
            int o = row + x * 4;
            if (buf[o + 3] > 8) {
              opaque++;
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        bool hasAlpha = opaque < total * 99 / 100;
        if (!hasAlpha) {
          // 无 alpha：边缘环带众数色（32 级量化）为背景，色差 > 60 的像素 = 图形
          int[] hist = new int[32768];
          long[] sumB = new long[32768], sumG = new long[32768], sumR = new long[32768];
          for (int y = 0; y < h; y++) {
            int row = y * stride;
            bool edge = y < 4 || y >= h - 4;
            int xEnd = edge ? w : Math.Min(4, w);
            for (int x = 0; x < xEnd; x++) {
              int o = row + x * 4;
              int key = ((buf[o] >> 3) << 10) | ((buf[o + 1] >> 3) << 5) | (buf[o + 2] >> 3);
              hist[key]++; sumB[key] += buf[o]; sumG[key] += buf[o + 1]; sumR[key] += buf[o + 2];
            }
            if (!edge) {
              int row2 = row + (w - 4) * 4;
              for (int k = 0; k < 4; k++) {
                int o = row2 + k * 4;
                int key = ((buf[o] >> 3) << 10) | ((buf[o + 1] >> 3) << 5) | (buf[o + 2] >> 3);
                hist[key]++; sumB[key] += buf[o]; sumG[key] += buf[o + 1]; sumR[key] += buf[o + 2];
              }
            }
          }
          int best = 0;
          for (int k = 1; k < 32768; k++) if (hist[k] > hist[best]) best = k;
          if (hist[best] == 0) { cur.Save(outPng, ImageFormat.Png); cur.Dispose(); return File.Exists(outPng); }
          byte bb = (byte)(sumB[best] / hist[best]);
          byte gg = (byte)(sumG[best] / hist[best]);
          byte rr = (byte)(sumR[best] / hist[best]);
          minX = w; minY = h; maxX = -1; maxY = -1;
          for (int y = 0; y < h; y++) {
            int row = y * stride;
            for (int x = 0; x < w; x++) {
              int o = row + x * 4;
              int d = Math.Abs(buf[o] - bb) + Math.Abs(buf[o + 1] - gg) + Math.Abs(buf[o + 2] - rr);
              if (d > 60) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
              }
            }
          }
        }
        if (maxX >= 0) {
          int bw = maxX - minX + 1, bh = maxY - minY + 1;
          if (!(bw >= w * 97 / 100 && bh >= h * 97 / 100)) {
            int side = Math.Max(bw, bh) + Math.Max(2, Math.Max(bw, bh) / 16) * 2;
            int cx = minX + bw / 2, cy = minY + bh / 2;
            int x0 = Math.Max(0, Math.Min(Math.Max(0, w - side), cx - side / 2));
            int y0 = Math.Max(0, Math.Min(Math.Max(0, h - side), cy - side / 2));
            if (side > w) { x0 = 0; side = w; }
            if (side > h) { y0 = 0; side = Math.Min(side, h); }
            Bitmap next = cur.Clone(new Rectangle(x0, y0, side, side), cur.PixelFormat);
            cur.Dispose();
            cur = next;
          }
        }
      }
      cur.Save(outPng, ImageFormat.Png);
      cur.Dispose();
      return File.Exists(outPng);
    } catch { return false; }
  }
}
'@
$items = Get-Content -LiteralPath $env:DOCK_IN -Raw -Encoding UTF8 | ConvertFrom-Json
$sh = New-Object -ComObject WScript.Shell
$out = New-Object System.Collections.ArrayList
foreach ($it in $items) {
  # 提取到中间文件 → alpha 裁切成正方形输出：shell 对只有小尺寸图标源的文件会返回
  # 「大画布 + 中心小图形」，不裁切会导致网格里图标显示异常偏小
  $tmp = $it.out + '.raw'
  $ok = [MdkIcon]::ExtractTo($it.path, $tmp, $it.size)
  if (-not $ok -and ($it.path -like '*.lnk')) {
    $t = $null
    try { $t = $sh.CreateShortcut($it.path).TargetPath } catch {}
    if ($t -and (Test-Path -LiteralPath $t)) { $ok = [MdkIcon]::ExtractTo($t, $tmp, $it.size) }
  }
  if (-not $ok) { $ok = [MdkIcon]::ExtractTo($it.path, $tmp, 48) }
  if ($ok) {
    $ok = [MdkIcon]::CropTo($tmp, $it.out)
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  }
  [void]$out.Add([pscustomobject]@{ path = $it.path; ok = [bool]$ok })
}
$out | ConvertTo-Json -Compress`;

export interface JumboItem {
  path: string;
  /** PNG 输出文件（调用方生成临时路径） */
  out: string;
  size: number;
}

/** 批量提取；返回成功产出 PNG 的路径集合（小写）。非 Windows / PS 失败抛错由调用方兜底 */
export async function extractIconsJumbo(items: JumboItem[]): Promise<Set<string>> {
  const produced = new Set<string>();
  if (items.length === 0) return produced;
  if (process.platform !== 'win32') throw new Error('jumbo 提取仅支持 Windows');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const inFile = path.join(os.tmpdir(), `mdk-icon-in-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  await fs.promises.writeFile(inFile, JSON.stringify(items), 'utf8');
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_EXTRACT],
      { env: { ...process.env, DOCK_IN: inFile }, timeout: 120000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
    );
    try {
      const rows = JSON.parse(stdout.trim()) as { path: string; ok: boolean }[];
      for (const r of Array.isArray(rows) ? rows : [rows]) {
        if (r?.path && r.ok) produced.add(r.path.toLowerCase());
      }
    } catch {
      /* stdout 不是 JSON（单行对象等）→ 以文件是否存在为准 */
    }
  } finally {
    await fs.promises.unlink(inFile).catch(() => { /* 清理失败不致命 */ });
  }
  // 双保险：以 PNG 文件真实存在为准
  for (const it of items) {
    try {
      if (fs.existsSync(it.out)) produced.add(it.path.toLowerCase());
    } catch {
      /* ignore */
    }
  }
  return produced;
}
