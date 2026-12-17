import React, { useEffect, useRef, useState } from 'react';
import { api } from '../../ipc';

// 贴图小窗（M10 F3）：滚轮缩放（CSS transform）、Ctrl+滚轮透明度、双击/Esc 关闭。
// 拖动说明：draggable region 会吞掉鼠标事件，故 img 本体 no-drag（接收滚轮/双击），
// 四周 10px 边框为 drag 区（拖动窗口）。
export function PinView({ pinId }: { pinId: string }): React.ReactElement {
  const [src, setSrc] = useState<string | null>(null);
  const [scale, setScale] = useState(1);
  const [opacity, setOpacity] = useState(1);
  const imgRef = useRef<HTMLImageElement>(null);
  const opacityRef = useRef(1);

  useEffect(() => {
    void api.pinImage(pinId).then((r) => {
      if (r) setSrc(`data:image/png;base64,${r.pngBase64}`);
    });
  }, [pinId]);

  // 图片加载后按原始尺寸（+边框）调整窗口
  useEffect(() => {
    const img = imgRef.current;
    if (!src || !img || !img.naturalWidth) return;
    void api.pinResize(pinId, img.naturalWidth + 20, img.naturalHeight + 20);
  }, [src, pinId]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void api.pinClose(pinId);
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [pinId]);

  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      const next = Math.min(1, Math.max(0.1, opacityRef.current - Math.sign(e.deltaY) * 0.06));
      opacityRef.current = next;
      setOpacity(next);
      void api.pinSetOpacity(pinId, next);
    } else {
      setScale((v) => Math.min(6, Math.max(0.15, v * (e.deltaY < 0 ? 1.1 : 0.9))));
    }
  };

  return (
    <div className="pin-root">
      {src ? (
        <img
          ref={imgRef}
          className="pin-img"
          src={src}
          alt="pin"
          draggable={false}
          style={{ transform: `scale(${scale})`, opacity }}
          onWheel={onWheel}
          onDoubleClick={() => void api.pinClose(pinId)}
        />
      ) : (
        <div className="card-empty">贴图已失效（Esc 关闭）</div>
      )}
    </div>
  );
}
