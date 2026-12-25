# WorkBuddy 上下文探针

WorkBuddy 网页版（workbuddy.cn）的用户脚本：把页面上看不到的上下文窗口设置直接推给服务端，可把窗口从默认 300K 改到更大档位（实测 1M 可用），并关闭发送前压缩与经济模式，避免长对话被自动压缩导致失忆与积分浪费。

## 它做三件事

1. 抓：hook fetch，记录所有 /acp 请求，拿到 sessionId、完整请求头、真实端点
2. 读：对 SSE 流做 clone 旁路解析，实时显示 usage.size / usage.used（就是那个 300.0K）
3. 推：克隆一条真实请求的外壳，把 method 换成 session/set_config_option 发出去

右下角（可拖动、可折叠）的面板显示每一次尝试的 HTTP 状态与服务端原文；发一句话后看「窗口」有没有从 300.0K 变成 1M，这是唯一可信的判据。

## 安装

1. 浏览器装 Tampermonkey（篡改猴）
2. 新建脚本，粘贴 `workbuddy-ctx-probe.user.js` 全文，或直接拖入安装
3. 打开 workbuddy.cn，页面右上角出现探针面板

## 注意

- 窗口变大后，单次请求的上下文占用随之变大，积分消耗会跟着涨，自行取舍
- 服务端拒绝某项配置时面板会显示拒绝原文，属正常表现
- 仅在 workbuddy.cn 域名生效，接口若改版以面板报错为准

## 许可证

MITNC-1.0（MIT + NO CLAUDE），全文见 [LICENSE](LICENSE)。
