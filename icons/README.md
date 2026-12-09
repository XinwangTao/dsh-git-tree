# icons/ · 条目自定义图标

工具条每个条目都可以有自己的图标。把图片文件放进本目录，然后在 `apps.json` 的对应条目里写**文件名**（不写路径）：

```json
{
  "id": "myapp",
  "label": "MyApp",
  "kind": "exe",
  "target": "<程序绝对路径>",
  "icon": "myapp.svg"
}
```

浏览器请求的是 `GET /git-tree/icon/<条目 id>`，路径里只有 `id`，文件名由 Host 从 `apps.json` 的 `icon` 字段取。

## 支持格式

- 设计内只有 **`.svg`** 和 **`.png`** 两种。
- Host 按扩展名给 content-type：`.svg` → `image/svg+xml`，**其余一律 `image/png`**。所以 `.jpg` / `.webp` 的响应头是错的，别用。
- 建议 ASCII 小写文件名：Windows 不区分大小写，同一套文件名换到 Linux 会区分大小写。

## 尺寸

- 显示区域 **22 × 22 px**，圆角 6 px；`<img>` 用 `width/height:100%` + `object-fit:cover` 铺满。
- 没有 HiDPI 多倍图逻辑：位图建议至少 **44 × 44**（2x）；SVG 矢量缩放，任意尺寸即可。
- `object-fit:cover` 会居中裁切，非正方形图标边缘内容别贴边。

## 安全与缓存

- 文件只能放在本目录内。Host 用 `resolve(ICON_DIR, app.icon)` 解析后，要求结果以**带目录分隔符的根**（`resolve(ICON_DIR) + sep`）开头，否则与「文件不存在」一样回 404；`"../../secret"` 这类写法读不到东西。
- 校验比到目录分隔符，不比对裸目录名：同级的 `icons-xxx/`（如 `../icons-evil/leak.svg`）也读不到，别在插件目录里建以 `icons` 开头的兄弟目录当图标仓库。这条已由 `test/apps-host.mjs` 的用例 `图标 icon: ../icons-evil/leak.svg → 404（同级同前缀目录也不许读）` 覆盖。
- 响应带 `cache-control: public, max-age=300`（5 分钟）。换掉同名文件后浏览器可能仍显示旧图，硬刷新或等 5 分钟。

## 没配 icon 时

客户端退回文字兜底：显示条目自己的 `glyph`；`glyph` 为空则取 `label` 的前两个字符。底色用条目的 `color`（缺省 `#3B82F6`）。所以 `icon` 只是可选增强，不配也能用。

## 相关

- 字段全表、五种 `kind` 的启动规则、`projects[]` 菜单：`../docs/APPS.md`
- 路由实现：`../index.js` 里的 `GET /git-tree/icon/<id>`
