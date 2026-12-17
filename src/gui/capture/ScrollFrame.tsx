// 长截图选区边框窗（v4.5）：紧贴选区外侧的一圈红框 + 「长截图区域 W × H」标签。
// 整个窗口点击穿透、不可聚焦（主进程设置），用户照常操作选区下方的窗口；边框画在选区外面，
// 不会进入抓取范围。几何信息（选区在本窗口内的位置、标签位置）由主进程经 URL 参数给出。
import React from 'react';

export function ScrollFrame(): React.ReactElement {
  const q = new URLSearchParams(location.search);
  const num = (k: string): number => Math.max(0, Math.round(Number(q.get(k) ?? '0') || 0));
  const rx = num('rx');
  const ry = num('ry');
  const w = num('w');
  const h = num('h');
  const ly = num('ly');
  const lh = num('lh') || 22;
  return (
    <div className="scrollframe-root">
      <div className="scrollframe-box" style={{ left: rx, top: ry, width: w, height: h }} />
      <div className="scrollframe-label" style={{ left: rx, top: ly, height: lh, maxWidth: w}}>
        <span className="scrollframe-dot" />
        长截图区域 {w} × {h}
      </div>
    </div>
  );
}
