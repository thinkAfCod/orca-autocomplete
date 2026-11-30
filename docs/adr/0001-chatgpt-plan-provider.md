# 通过 Sign in with ChatGPT 接入套餐额度

Orca Autocomplete 通过 Sign in with ChatGPT 获取用户对套餐用量的授权，由插件 worker 直接调用 OpenAI Responses API。插件因此可以保留现有的文本补全请求链路，并避免引入 Codex CLI 安装和 agent turn 的依赖。 [开源应用套餐用量接入](https://developers.openai.com/siwc/token-sharing-open-source) · [模型列表与推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)

## 首版验收范围

- 用户能从 Autocomplete 面板完成登录授权、选择模型和测试连接。
- 代码和文案使用现有灰字补全入口。补全保留 1.8 秒请求时限，并用真实订阅账号验证建议能在时限内显示。
- AI 下一处编辑沿用现有 provider 支持范围。 [代码与功能地图](../code-feature-map.md)
- 登录后选择账号和模型。点「保存并测试」时，测试成功才激活，失败则继续使用当前 provider。
- 套餐额度达到上限后暂停该账号的自动请求。用户可以管理用量、重新测试或主动切换 provider。重新测试成功后恢复。
