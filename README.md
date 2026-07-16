# ClassLink Connector for SPlayer

将 `ClassLink.js` 导入 SPlayer-Next 的插件管理，随后填写 ClassIsland 的 ClassLink 插件设置页中生成的连接令牌。

- 默认地址：`http://127.0.0.1:38973`
- 需要 SPlayer-Next 插件 API level 4
- 只发送 SPlayer 已解析的结构化歌词，不会自行搜索或重新解析歌词
- 播放时每秒最多发送一次轻量时间锚点，逐字动画由 ClassIsland 本地渲染
- 与 CloudMusic CLI 等其他 ClassLink 发送端共用同一套 v1 协议

---

Powered By LaoShui @ 2026
