# 网上洛阳联机服务器（Render 测试版）

零依赖 Node ≥18 WebSocket 服务器：位置 AOI 同步、全球聊天+头顶气泡、私聊、
排行榜、举报/屏蔽、亲密值（申请/接受/一起活动记分/称谓/双人动作同意状态机）。

## Render 部署
New > Blueprint 选本仓库（读 render.yaml），或 New > Web Service：
Runtime Node、Build `npm install`、Start `node server.mjs`、Plan Free。
PORT 由 Render 自动注入，不要手填。部署后域名形如 `https://luoyang-mp.onrender.com`，
健康检查 `GET /healthz`。

## 游戏连接
游戏地址加参数（不同设备用不同昵称）：
`https://luoyang-ol.com/?net=wss://luoyang-mp.onrender.com&name=昵称`
（域名以 Render 实际分配为准；免费档闲置会休眠，首连等约 30-60 秒唤醒）

亲密值聊天命令：`/qinmi 对方昵称` 发申请，对方 `/qinmi 你的昵称 accept` 接受，
`/qinmi 对方昵称 event` 一起活动记分，`/qinmi 对方昵称 list` 查列表。

## 测试期边界
开放进入无内测码、亲密值/排行榜内存态（重启清零）、敏感词占位表。
正式上线前：BETA_CODES、ADMIN_TOKEN、真实词表、落盘、ALLOWED_ORIGINS。
