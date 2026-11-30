# Orca Autocomplete 代码与功能地图

Orca Autocomplete 是 Orca 的 Monaco 文件编辑器插件。用户可选择 AI provider 获得代码和文案的行内补全，也可开启 AI 下一处编辑。编辑器还提供代码片段、后缀模板、本地重复改名和语言服务器功能。本文以 `da5a680` 为基线。

## 运行边界

| 入口 | 职责 |
| --- | --- |
| [orca-plugin.json](../orca-plugin.json) | 声明 Orca 最低版本 1.4.257、设置、命令、状态栏、面板和 16 个自定义编辑器。插件可访问自己的设置、加密密钥和本地存储，并读取 Orca 工作区信息。 |
| [src/main.ts](../src/main.ts) | 在独立的 Node.js worker 中运行。读取配置和密钥，处理面板与编辑器请求，发送推理请求，更新状态与本地统计，并管理语言服务器。 |
| [src/panel.tsx](../src/panel.tsx) | Autocomplete 设置面板。管理 provider、模型、地址、API key 草稿、模型测试和统计。 |
| [editor/src/main.ts](../editor/src/main.ts) | 在 Orca 文档 frame 中初始化 Monaco。按需加载语法和内置语言服务，与 Orca 双向同步文本，并跟随主题和编辑器排版。外部更新以最小编辑应用，减少对光标、滚动位置和撤销历史的影响。 |
| [src/protocol.ts](../src/protocol.ts) | 声明面板、编辑器与 worker 之间的请求和事件，包括 `completion.ask`、`edits.predict`、`metrics.event` 和 `lsp.*`。 |

## AI 功能链路

```mermaid
flowchart LR
    P[Autocomplete 设置面板] -->|配置、模型列表、连接测试| W[Orca 插件 worker]
    E[Monaco 编辑器] -->|补全、下一处编辑、本地统计事件| W
    W -->|截取上下文、检查疑似密钥、按格式发请求| A[所选 AI provider]
    W -->|语言服务器请求| L[本地语言服务器]
    W -->|候选文本或单行编辑| E
```

1. **配置 provider。** `choosePreset` 预填地址和模型。`saveAndTest` 保存格式、地址、模型，再通过 `key.set` 保存新密钥并调用 `provider.test`。插件用 Orca secrets 保存一份 API key，并将它与保存时的地址绑定。模型列表和测速可优先使用面板里的草稿密钥，使用已保存密钥时会同时匹配格式与地址。 [面板](../src/panel.tsx) · [worker 配置](../src/main.ts) · [预设表](../src/presets.ts)
2. **显示行内补全。** Monaco 在输入停顿后读取光标两侧文本。`Pacer` 根据接受和删除行为调整等待时间，仍可使用的候选按已输入前缀复用。worker 的 `suggest` 检查开关和配置，查询缓存，取消被新请求取代的网络请求，并按 Provider Settings 中的行内补全请求超时限制等待时间（默认 1800 毫秒）。Monaco 校验取消状态和文档版本后才显示灰字。代码和 Markdown、纯文本共用这条链路，聊天格式会按内容类型选择提示词。 [编辑器补全](../editor/src/ai.ts) · [输入节奏](../editor/src/pacing.ts) · [候选复用](../editor/src/reuse.ts) · [补全请求](../src/complete.ts)
3. **预测下一处编辑。** 编辑器优先在当前文件查找同名标识符，提供本地重复改名。启用 AI 设置后，代码里的符合条件的行变更可通过 `edits.predict` 发送附近文本及改动前后的行。worker 校验输入并独立限频，给模型四秒作答。模型只可提出一处单行替换，编辑器校验原行和版本，用 Tab 应用。现有 AI 路径覆盖 OpenAI 和 Anthropic 聊天格式。 [编辑器预测](../editor/src/nextedit.ts) · [重复改名](../editor/src/repeat.ts) · [改动提取](../editor/src/changed-lines.ts) · [worker 预测](../src/nextedit.ts)
4. **保护上下文并记录效果。** 补全上传窗口最多包含光标前 6,000 字符和光标后 2,000 字符，AI 请求使用按语言构造的示意文件名。补全和下一处编辑在发送前都会检查疑似密钥，后者还检查刚被删除的内容。建议展示、接受、部分接受、保留、撤回、过时和延迟等统计存于本机。`src/explain.ts` 将 provider 错误转换成用户提示。 [密钥检查](../src/neversend.ts) · [统计](../src/metrics.ts) · [接受跟踪](../editor/src/acceptance.ts) · [错误提示](../src/explain.ts)

## 本地编辑功能

| 功能 | 代码位置 |
| --- | --- |
| 代码片段和后缀模板 | [snippets.ts](../editor/src/snippets.ts) 注册带 Tab 占位符的片段，[postfix.ts](../editor/src/postfix.ts) 将点号前的表达式展开成模板。关闭 AI 时这两类功能仍可用。 |
| 本地重复改名 | [repeat.ts](../editor/src/repeat.ts) 用文本差异识别改名，再查找同文件的整词出现位置。它使用文本匹配，因此可能匹配注释和字符串。 |
| 内置语言服务 | [services.ts](../editor/src/services.ts) 为 JS、TS、HTML、CSS 等启动 Monaco 本地 worker。外部 JS 或 TS 语言服务器接管后，内置 TS 服务退出对应功能。 |
| 外部语言服务器 | [编辑器 LSP](../editor/src/lsp.ts) 经 `lsp.attach` 挂接并同步编辑器内容。[manager.ts](../src/lsp/manager.ts) 按本地工作区和语言共享服务进程，[servers.ts](../src/lsp/servers.ts) 在 PATH 查找已安装的服务器，[locate.ts](../src/lsp/locate.ts) 用文本匹配定位文件并处理未保存编辑，[jsonrpc.ts](../src/lsp/jsonrpc.ts) 通过 stdio 通信。Monaco 根据服务器能力启用诊断、补全、跳转、格式化、重命名等，编辑操作受当前文件边界约束。 |

## 订阅 provider 涉及的代码

| 关注点 | 现有入口和约束 |
| --- | --- |
| Provider 选择和准备状态 | [src/presets.ts](../src/presets.ts) 定义七个预设，[src/complete.ts](../src/complete.ts) 定义四种请求格式，[src/main.ts](../src/main.ts) 从格式、地址、模型和 API key 判定配置是否就绪。面板、manifest 和 IPC 也含 provider 字段。 |
| 推理协议 | [src/complete.ts](../src/complete.ts) 发送 HTTP 请求并解析普通 JSON，覆盖 OpenAI Chat Completions、Anthropic Messages、Ollama Generate 和 Mistral FIM。[src/nextedit.ts](../src/nextedit.ts) 复用聊天请求构造和解析。两处分别处理取消、超时和结果校验。 |
| 发现模型和测试 | [src/models.ts](../src/models.ts) 生成模型列表请求并排名。[src/main.ts](../src/main.ts) 的 `provider.test`、`models.list` 和 `models.bench` 各自处理测试、列表与测速。连接测试的时限是 15 秒，行内补全使用单独的可配置时限。 |
| 切换 provider 或账号 | [src/main.ts](../src/main.ts) 目前用地址和模型区分补全缓存，用主机和模型区分统计。若两种 provider 共用主机和模型，或一个 provider 支持切换账号，需明确哪些结果和统计按 provider 或账号区分。 |

## 构建与验证

- [editor/languages.mjs](../editor/languages.mjs) 是语言、扩展名和页面的配置来源。[editor/build.mjs](../editor/build.mjs) 生成编辑器页面、语法加载器和 manifest 的编辑器条目，并打包需要提交的 `editor/dist`。
- [package.json](../package.json) 列出 `npm test`、类型检查、Orca 面板检查和浏览器测试。浏览器测试用真实 Chromium 覆盖 Monaco 和发布包。面板渲染场景在 [src/panel.check.ts](../src/panel.check.ts)。类型检查使用 Orca CLI 生成的 `.orca/types`。
- [bench/run.mjs](../bench/run.mjs) 从源码确定性取样，测真实模型的补全相似度与延迟。远程 provider 运行需传 `--yes`。[bench/compare.mjs](../bench/compare.mjs) 支持配对比较，比较时需使用相同源码和取样参数。
- 本次基线执行了 `npm test`，280 个测试通过。`orca plugin validate .` 通过，CLI 提示对 host 调用的静态扫描有范围上限。浏览器、面板和真实订阅请求尚待验证。
