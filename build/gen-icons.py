# -*- coding: utf-8 -*-
"""
MindDock 知坞 图标生成器
母版：app/design/icons/scheme-v2-1-m-dockgate.png（用户 2026-11-26 选定方案 A）

    python app/build/gen-icons.py        # 依赖 Pillow；一次生成全端

输出
  app/build/icon.png                electron-builder 入口（512）
  app/build/icons/icon-{16..1024}   桌面多尺寸；icon.ico 任务栏/资源管理器
  app/build/icons/tray-{white,dark}-{16,24,32,64}   托盘（tray-icon.ts 内联 32 白色）
  app/src/assets/brand-{128,512}.png 应用内品牌标（工具栏 / 首启页）
  mobile/android/.../mipmap-*/      ic_launcher + ic_launcher_round（5 档密度）
  mobile/android/.../mipmap-anydpi-v26/ + ic_launcher_foreground/background  Android 8+ 自适应图标
  mobile/ios/AppIcon.appiconset/AppIcon-1024.png、mobile/harmony/.../app_icon.png

踩过的坑（改这个脚本前先看）
  1. 母版卡片不是正方形（1109x1090），且外面有白色柔光。量边界要找「首个暗像素」(R<110)，
     不能找「首个非白像素」——后者量到的是柔光外沿。
  2. 卡片最外沿有 1~2px 白色高光描边，圆角外还有白底。蒙版圆角半径必须准确，
     否则描边/白底落进取样区。半径用几何法测：对角线首个底座像素距角点 d0，
     r = d0 / (1 - 1/√2) ≈ 208（逐边探测会因柔光干扰得到错误的 172）。
  3. 托盘/自适应图标的标志剪影**不要用阈值抠母版**：底座带强光影（亮度 57~99），
     M 字细缝在缩放后与暗面重叠，任何阈值都会残留底色或啃笔画。改为按实测比例矢量绘制。
  4. 小尺寸（16/24px）只保留撑满画布的极简 M：完整形态每笔不足 1px 必然糊掉。
     V 形线宽取腿宽 62%，等于腿宽时两个圆头在顶部搭接会把 M 糊成实心方块。
  5. 验证小图标不要看图片预览（放大插值会产生彩色杂边伪影），用 ASCII 打印 alpha 通道。

本脚本**只做缩放与蒙版**，不重绘母版造型；矢量剪影仅用于托盘与自适应图标前景。
"""
import os
import base64
from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MASTER = os.path.join(ROOT, "app", "design", "icons", "scheme-v2-1-m-dockgate.png")
BUILD = os.path.join(ROOT, "app", "build")
ICONS = os.path.join(BUILD, "icons")
ANDROID_RES = os.path.join(ROOT, "mobile", "android", "app", "src", "main", "res")
ASSETS = os.path.join(ROOT, "app", "electron", "assets")

# 实测卡片边界（见 measure 输出）
CARD_L, CARD_T, CARD_R, CARD_B = 212, 224, 1320, 1313
CARD_W, CARD_H = CARD_R - CARD_L + 1, CARD_B - CARD_T + 1
BASE_RGB = (53, 103, 130)      # 底座采样色
H_over_W = 1090 / 1109          # 母版卡片高宽比（实测 1109x1090）
INK = (34, 48, 60)             # 深墨（反白托盘 / 字标）
INK_SOFT = (90, 113, 132)

for d in (ICONS, ASSETS):
    os.makedirs(d, exist_ok=True)


def load_card():
    """母版 → 正方形 RGBA 卡片（外部透明）。

    实测卡片 1111x1092（非正方形，差 1.7%）。直接按宽裁正方形会让卡片左右贴边、上下留白，
    蒙版与实际形状错位 → 白边残留在 alpha 里。这里先精确裁出卡片再非等比缩放为正方形
    （1.7% 的形变肉眼不可辨），保证卡片恰好铺满画布、圆角蒙版与之严格对齐。
    """
    src = Image.open(MASTER).convert("RGB")
    card = src.crop((CARD_L, CARD_T, CARD_R + 1, CARD_B + 1))
    side = 1024
    card = card.resize((side, side), Image.LANCZOS)
    # 圆角半径按几何法实测：对角线首个底座像素距角点 61px（母版尺度），
    # r = d0 / (1 - 1/√2) ≈ 208（卡片宽 1109）。旧脚本的 238 偏大、逐边探测的 172 偏小。
    rad = round(side * 208 / 1109)
    mask = Image.new("L", (side, side), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, side - 1, side - 1], radius=rad, fill=255)
    out = card.convert("RGBA")
    out.putalpha(mask)
    # 取样区蒙版：从卡片边缘向内收缩约 2%（1024 尺度约 20px）。
    # 母版卡片最外沿有 1~2px 的白色高光描边，连成一整圈、会被亮度阈值判成标志 → 必须排除。
    # 标志本身离边缘很远，内缩不影响。
    core = mask.filter(ImageFilter.MinFilter(41))
    return out, rad, core


def resize(img, n):
    return img.resize((n, n), Image.LANCZOS)


CARD, CARD_RAD, CARD_CORE = load_card()
S0 = CARD.size[0]

# ---------------- 桌面 ----------------
for n in (16, 24, 32, 48, 64, 128, 256, 512, 1024):
    resize(CARD, n).save(os.path.join(ICONS, f"icon-{n}.png"))
resize(CARD, 512).save(os.path.join(BUILD, "icon.png"))

# Windows .ico（任务栏/资源管理器用；electron-builder 也能从 png 生成，这里显式提供更稳）
resize(CARD, 256).save(
    os.path.join(ICONS, "icon.ico"),
    sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
)

# ---------------- 托盘：标志剪影（高分辨率计算后降采样，消除锯齿） ----------------
def build_glyph(size=1024, simple=False):
    """标志剪影 —— 纯矢量绘制，不读母版像素（母版底座光影强，阈值抠图必出残留）。

    两档形态：
      simple=False（自适应图标前景 / 大尺寸）：M + 底座横梁，忠实母版比例
      simple=True （托盘 16/24/32）：**只保留 M 并撑满画布**。
        母版里 M 仅占卡片高度 55%、横梁另占 5%，缩到 16px 时每笔不足 1px 必然糊掉；
        小尺寸只留最核心的识别元素是图标设计的常规做法。

    母版实测比例（卡片 1109x1090 逐行扫描亮像素）：
      M 左竖 x 0.214~0.338  右竖 x 0.660~0.785  顶 y 0.21  底座 y 0.74~0.79  谷底 y 0.585
    """
    K = 4                          # 4x 超采样抗锯齿
    N = size * K
    g = Image.new("L", (N, N), 0)
    d = ImageDraw.Draw(g)
    X = lambda fx: fx * N
    Y = lambda fy: fy * N

    if simple:
        # 极简 M：两条粗腿 + 较细的 V。V 线宽取腿宽 62%——线宽等于腿宽时两个圆头
        # 在顶部会横向搭接、把谷口糊死（实测缩成实心方块）。
        xl0, xl1 = 0.03, 0.30
        xr0, xr1 = 0.70, 0.97
        y_top, y_base = 0.08, 0.92
        y_valley = 0.64
        leg_w = xl1 - xl0
        lw = leg_w * 0.62 * N
        d.rectangle([X(xl0), Y(y_top), X(xl1), Y(y_base)], fill=255)
        d.rectangle([X(xr0), Y(y_top), X(xr1), Y(y_base)], fill=255)
        # V 从两腿内侧、腿顶下方起步：顶端圆头完全落在腿的范围内
        v_l = (X(xl1 - leg_w * 0.10), Y(y_top + leg_w * 0.55))
        v_r = (X(xr0 + leg_w * 0.10), Y(y_top + leg_w * 0.55))
        v_b = (X((xl1 + xr0) / 2), Y(y_valley))
        d.line([v_l, v_b], fill=255, width=round(lw))
        d.line([v_r, v_b], fill=255, width=round(lw))
        for pt in (v_l, v_r, v_b):
            rr = lw / 2
            d.ellipse([pt[0] - rr, pt[1] - rr, pt[0] + rr, pt[1] + rr], fill=255)
        d.rectangle([0, 0, N, Y(y_top)], fill=0)
        return g.resize((size, size), Image.LANCZOS)

    xl0, xl1 = 0.214, 0.338
    xr0, xr1 = 0.660, 0.785
    y_top, y_base = 0.21, 0.76
    y_valley = 0.585
    leg_w = xl1 - xl0
    lw = leg_w * 0.72 * N          # V 比腿细，谷口才不会被圆头糊死

    d.rectangle([X(xl0), Y(y_top), X(xl1), Y(y_base)], fill=255)
    d.rectangle([X(xr0), Y(y_top), X(xr1), Y(y_base)], fill=255)
    v_l = (X(xl1 - leg_w * 0.08), Y(y_top + leg_w * 0.50))
    v_r = (X(xr0 + leg_w * 0.08), Y(y_top + leg_w * 0.50))
    v_b = (X((xl1 + xr0) / 2), Y(y_valley))
    d.line([v_l, v_b], fill=255, width=round(lw))
    d.line([v_r, v_b], fill=255, width=round(lw))
    for pt in (v_l, v_r, v_b):
        d.ellipse([pt[0] - lw / 2, pt[1] - lw / 2, pt[0] + lw / 2, pt[1] + lw / 2], fill=255)
    d.rectangle([0, 0, N, Y(y_top)], fill=0)
    # 底座横梁（比 M 略宽，两端出头）
    d.rounded_rectangle([X(0.167), Y(y_base), X(0.790), Y(0.795)], radius=round(0.012 * N), fill=255)
    return g.resize((size, size), Image.LANCZOS)


# 托盘：16/24 用极简 M（撑满），32 用带底座的全形态
TRAY_FORMS = {16: True, 24: True, 32: False, 64: False}
for name, color in (("tray-white", (255, 255, 255)), ("tray-dark", INK)):
    for n, simple in TRAY_FORMS.items():
        gl = build_glyph(256, simple=simple)
        t = Image.new("RGBA", gl.size, color + (0,))
        t.putalpha(gl)
        resize(t, n).save(os.path.join(ICONS, f"{name}-{n}.png"))

# 自适应图标前景用无补偿的原比例（Android 安全区内有 48~192dp，足够大）
GLYPH = build_glyph(1024, simple=False)

# 托盘内联数据 URL（主进程随 bundle 内联）
with open(os.path.join(ICONS, "tray-white-32.png"), "rb") as f:
    tray_b64 = base64.b64encode(f.read()).decode()
with open(os.path.join(ASSETS, "tray-icon.ts"), "w", encoding="utf-8") as f:
    f.write(
        "// 自动生成自 app/build/gen-icons.py，勿手改；母版见 app/design/icons/（v2-1-m-dockgate）\n"
        f'export const TRAY_ICON_DATA_URL = "data:image/png;base64,{tray_b64}";\n'
    )

# ---------------- Android：legacy launcher ----------------
for qual, n in (("mdpi", 48), ("hdpi", 72), ("xhdpi", 96), ("xxhdpi", 144), ("xxxhdpi", 192)):
    d = os.path.join(ANDROID_RES, f"mipmap-{qual}")
    os.makedirs(d, exist_ok=True)
    resize(CARD, n).save(os.path.join(d, "ic_launcher.png"))
    # 圆形：同图再套圆形蒙版（系统不再裁）
    circle = resize(CARD, n).copy()
    m = Image.new("L", (n * 4, n * 4), 0)
    ImageDraw.Draw(m).ellipse([0, 0, n * 4 - 1, n * 4 - 1], fill=255)
    circle.putalpha(m.resize((n, n), Image.LANCZOS))
    circle.save(os.path.join(d, "ic_launcher_round.png"))

# ---------------- Android 8+ 自适应图标 ----------------
# 规范：前景/背景各 108dp 画布，中心 72dp 为安全区（会被各种形状裁切），四周 18dp 为 bleed。
# 背景 = 底座纯色；前景 = 标志剪影（白色），缩放到安全区内。
FG_SIZE = 432  # xxxhdpi 的 108dp
SAFE = FG_SIZE * 72 // 108
PAD = (FG_SIZE - SAFE) // 2
# 标志在卡片中的实际占比：用 glyph 的 bbox 等比放入安全区
bbox = GLYPH.getbbox()
gw, gh = bbox[2] - bbox[0], bbox[3] - bbox[1]
glyph_crop = GLYPH.crop(bbox)
scale = min(SAFE / gw, SAFE / gh) * 0.92
new = (round(gw * scale), round(gh * scale))
fg_glyph = glyph_crop.resize(new, Image.LANCZOS)
fg = Image.new("RGBA", (FG_SIZE, FG_SIZE), (0, 0, 0, 0))
white = Image.new("RGBA", new, (255, 255, 255, 255))
white.putalpha(fg_glyph)
fg.paste(white, (PAD + (SAFE - new[0]) // 2, PAD + (SAFE - new[1]) // 2), white)

for qual, n in (("mdpi", 48), ("hdpi", 72), ("xhdpi", 96), ("xxhdpi", 144), ("xxxhdpi", 192)):
    d = os.path.join(ANDROID_RES, f"mipmap-{qual}")
    os.makedirs(d, exist_ok=True)
    fg.resize((n, n), Image.LANCZOS).save(os.path.join(d, "ic_launcher_foreground.png"))

bg = Image.new("RGBA", (FG_SIZE, FG_SIZE), BASE_RGB + (255,))
bg.save(os.path.join(ANDROID_RES, "mipmap-xxxhdpi", "ic_launcher_background.png"))

anydpi = os.path.join(ANDROID_RES, "mipmap-anydpi-v26")
os.makedirs(anydpi, exist_ok=True)
with open(os.path.join(anydpi, "ic_launcher.xml"), "w", encoding="utf-8") as f:
    f.write('<?xml version="1.0" encoding="utf-8"?>\n'
            '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
            '    <background android:drawable="@mipmap/ic_launcher_background"/>\n'
            '    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>\n'
            '</adaptive-icon>\n')
with open(os.path.join(anydpi, "ic_launcher_round.xml"), "w", encoding="utf-8") as f:
    f.write('<?xml version="1.0" encoding="utf-8"?>\n'
            '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n'
            '    <background android:drawable="@mipmap/ic_launcher_background"/>\n'
            '    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>\n'
            '</adaptive-icon>\n')

# ---------------- iOS / 鸿蒙：不透明 1024 ----------------
def opaque(n):
    c = resize(CARD, n)
    out = Image.new("RGBA", (n, n), BASE_RGB + (255,))
    out.paste(c, (0, 0), c)
    return out.convert("RGB")


ios_dir = os.path.join(ROOT, "mobile", "ios", "AppIcon.appiconset")
os.makedirs(ios_dir, exist_ok=True)
opaque(1024).save(os.path.join(ios_dir, "AppIcon-1024.png"))
hm_dir = os.path.join(ROOT, "mobile", "harmony", "entry", "src", "main", "resource", "media")
os.makedirs(hm_dir, exist_ok=True)
opaque(1024).save(os.path.join(hm_dir, "app_icon.png"))

# ---------------- 应用内品牌标 ----------------
brand_dir = os.path.join(ROOT, "app", "src", "assets")
os.makedirs(brand_dir, exist_ok=True)
resize(CARD, 128).save(os.path.join(brand_dir, "brand-128.png"))
resize(CARD, 512).save(os.path.join(brand_dir, "brand-512.png"))

print("card", CARD.size, "rad", CARD_RAD, "| glyph bbox", bbox)
print("done ->", ICONS)
