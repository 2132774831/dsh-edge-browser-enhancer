# Edge 浏览器增强

让 DeepSeek Harness 直接操作你真实的 Microsoft Edge 浏览器。它补上模型在浏览器里的四类高频能力：

- **点击**：优先真实鼠标输入（`isTrusted=true`），可回退到 DOM `click()` 或事件序列
- **网页代码**：在页面主环境执行 JavaScript，修改 DOM、样式和控件状态
- **输入**：兼容 React/Vue 受控输入的原生 setter + `input/change` 事件
- **登录态 Cookie**：保存、查看元信息、恢复、清理站点 Cookie；`HttpOnly` 也能读，保险库用 Windows DPAPI 加密

## 组成

1. 本 DSH 插件：启动仅监听 `127.0.0.1:47831` 的桥接服务，注册 `edge_*` 工具，并保存加密的 Cookie 保险库。
2. 随附的 Edge 扩展：位于本目录的 `extension` 子目录，负责页面读取、点击、输入、脚本和 Cookie 操作。

## 从 GitHub 安装

```powershell
git clone https://github.com/2132774831/dsh-edge-browser-enhancer.git
```

1. 在 DSH 的插件页选择添加本地插件，选中克隆下来的 `dsh-edge-browser-enhancer` 目录（其中 `package.json` 已声明 `dsh.bundle.patch`）。
2. 在 Edge 加载其中的 `extension` 子目录，步骤见下一节。
3. 打开扩展弹窗确认显示“已连接 DSH”，之后直接让 DSH 里的模型使用 `edge_*` 工具即可。

要求：DSH `^0.3.0-rc.4`；Cookie 保险库的 DPAPI 加密需要 Windows。

## 首次启用

1. 在 DSH 的插件页确认“Edge 浏览器增强”已启用。
2. 打开 Edge，地址栏进入 `edge://extensions`。
3. 打开右上角“开发人员模式”，点击“加载解压缩的扩展”，选择本目录下的 `extension` 文件夹。
4. 点击 Edge 工具栏里的 **DSH Edge Browser Enhancer** 图标，看到“已连接 DSH”即可。如果图标没有固定在工具栏，先点 Edge 工具栏的“扩展”按钮，在列表里找到它并选择“固定到工具栏”。

扩展只连接到本机 `ws://127.0.0.1:47831/ws`，并校验固定的扩展 ID。若不是通过本机并安装了本扩展，不会接受指令。若 47831 端口被占用，可修改本插件配置的 `port`，并在扩展弹窗把桥接地址改成同一端口。

## 模型工具

| 工具 | 用途 |
|---|---|
| `edge_tabs` | 列出/打开/切换/关闭 Edge 标签页，访问网址、刷新、前进后退 |
| `edge_snapshot` | 页面结构快照：标题、URL、可交互元素及 ref、正文摘录；`includeHidden=true` 时额外读取折叠/隐藏文字和开放 Shadow DOM 文字 |
| `edge_screenshot` | 截图保存成 PNG/JPEG：可见视口、整页长图或指定主框架元素，返回本地文件路径 |
| `edge_click` | 按 ref / selector / text 点击；支持真实、DOM、事件三种方式 |
| `edge_type` | 向输入框、textarea、下拉框、contenteditable 填值，可选提交表单 |
| `edge_key` | 发送 Enter、Escape、Tab、方向键、Ctrl 快捷键等 |
| `edge_eval` | 在当前页面主框架执行 JavaScript |
| `edge_wait` | 等待选择器、文字、URL 或页面加载完成 |
| `edge_cookie` | Cookie 保险库：保存/列表/恢复/删除，以及清理当前站点的浏览器 Cookie |

推荐工作流：先用 `edge_tabs` 确认目标标签页 → `edge_snapshot` 读取页面和 ref → `edge_click`/`edge_type` 操作 → `edge_wait` 或再次 `edge_snapshot` 确认结果。

## 截图与折叠文字

- `edge_screenshot` 默认截当前可见视口；`fullPage: true` 截整页长图；`selector: "#main"` 截指定主框架元素。图片保存在 `%USERPROFILE%\.dsh\dsh-edge-browser-enhancer\screenshots\`，返回绝对路径，可交给 `read_image` 查看。
- `edge_snapshot` 默认只返回渲染后的可见正文（每 frame 默认 3000 字，上限 12000）。传 `includeHidden: true` 会追加“隐藏/折叠/补充文字”：`display:none`、`hidden` 属性、未展开的 `<details>`、隐藏节点上的 `aria-label`/`title`/`alt`/`placeholder`，以及开放 Shadow DOM 里的文字。`hiddenTextLimit` 默认 4000，上限 20000。
- 仍读不到的内容：Canvas 画出来的文字、封闭 Shadow DOM、未加载/未生成的虚拟列表项，以及跨域隔离到无法注入的 frame。整页截图超大时会自动缩小以通过本机桥接。

## Cookie 保险库

- 位置：`%USERPROFILE%\.dsh\dsh-edge-browser-enhancer\cookie-vault.dpapi`
- 加密：Windows DPAPI，`CurrentUser` 范围；文件内容不是明文 Cookie
- 列表只显示名称、域名、路径、标志和过期时间，**不显示 Cookie 值**
- `restore` 只允许把 `site` 对应的快照写回该站点或它的子域；不匹配会拒绝
- `clear` 会在 Edge 中清除当前站点 Cookie，必须显式传 `confirm: true`；不会删除保险库快照

## 已知边界

- 仅支持普通 HTTP(S) 页面；`edge://`、扩展页、本地文件页不能被脚本注入
- `edge_eval` 只在主框架运行；子框架内容可通过 `edge_snapshot` 查看并点击
- 真实鼠标输入、`edge_eval` 和 `edge_screenshot` 依赖 Edge 调试接口；若目标标签页正打开开发者工具，需要先关闭
- Edge 重启或扩展重新加载后，扩展会自动重连；若未连接，先确认 DSH 插件已启用，再点扩展弹窗里的“重新连接”
- 文件上传、下载接管、验证码代答不在当前能力内

## 许可

MIT License，见 `LICENSE`。
