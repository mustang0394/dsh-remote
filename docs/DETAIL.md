# dsh-lan-bridge

把只监听回环地址的 DSH Web GUI 发布到局域网，并且**局域网设备不需要携带 token**。

## 为什么不是"端口转发"

DSH 的 Web 服务有三道闸门，裸转发会在每一道前面失败：

1. **桌面版浏览器闸门**：`dsh-desktop-next` 给 `ctx.webServer` 的每条路由都套了一层策略——请求带 Electron 渲染进程的私有头才放行；否则必须 `browserAccess = true`，不满足时任何路径都返回 `403 Browser access is disabled`（连本机 chromium 也一样）。该开关默认关闭，桌面版设置里写作「浏览器访问」。
2. **绑定策略**：`webserver` 行拒绝通配地址绑定（`0.0.0.0` / `::`），只接受某个具体网卡的 IP 字面量。
3. **浏览器鉴权**：`/` 需要 `?token=<进程令牌>` 换取**按 authority（`host:port`）绑定**的 Cookie；`/api` 还要求 `Host` 是回环、监听绑定地址或 `trustedHosts` 之一，且 `Origin` 与 `Host` 同源。

桌面版自带的「网络暴露 = 局域网」会再起一个**自签 HTTPS** 边缘，但它公布的局域网地址仍然带 `?token=`——正是本插件要去掉的那部分。

## 做法：带身份注入的 HTTP 反向代理

插件自建监听器（默认 `0.0.0.0:33208`），对每个请求：

| 处理 | 原因 |
|---|---|
| 准入校验：`Host` 必须是本插件发布的某个局域网 authority（本机网卡 IP / `127.0.0.1` / `localhost` / 本机主机名 + 监听端口）；`Origin` 若存在，必须是同一个 authority | 改写 Host/Origin 会让上游的跨站与防重绑定围栏全部失效，所以围栏必须由代理自己补上。否则任意网页都能用 `new WebSocket('ws://<局域网IP>:33208/api/remote.mux')` 绕过 CORS 拿到 owner 通道 |
| 打开桌面版浏览器闸门 | 代理本身是以普通浏览器身份访问上游的，否则上游对一切请求都 403 |
| `Host` 改写为上游回环 authority（如 `127.0.0.1:33207`） | 让 `/api` 的 Host 围栏按回环放行 |
| `Origin` 改写为同一 authority | 通过同源校验（浏览器此时发的是局域网地址，已被上一步准入） |
| 注入 `Cookie` | 服务端用 `connection.authenticatedUrl(origin)` 取进程令牌，再内部请求一次 `/` 换回 `dsh-auth-*` Cookie 并缓存（并发单飞、按前缀挑选、校验状态码） |
| 去掉响应里的 `dsh-auth-*` `Set-Cookie` | 该 Cookie 绑定回环 authority，对局域网浏览器没有意义；HTTP 与 upgrade 两条路径都过滤 |
| `upgrade` 事件同法改写后裸 socket 双向 pipe | `/api/remote.mux` 是 WebSocket，不转发则界面实时通道会断；握手先读上游响应头，非 101 原样回传并断开，401 时清缓存以便下次重取 |

上游返回 401 时，对无请求体的 `GET`/`HEAD` 会清缓存、重新换取 Cookie 并重试一次（403 不重试，它意味着拒绝而非凭证失效）。令牌全程留在 Host 进程内，不出现在任何 URL、页面、配置或日志里。

浏览器闸门由插件在启用期间"持有"：启用时打开，停用或插件被卸载时**仅当本次确实由插件打开过**才恢复为关闭，避免误关用户自己在桌面设置里打开的开关。

## 设置页

设置 → 局域网访问，字段：

- **启用**：默认关闭，避免装完就暴露（同时就是上面那道闸门的开关）
- **监听地址**：默认 `0.0.0.0`，也可填某一具体网卡 IP
- **监听端口**：默认 `33208`
- **上游端口**：`0` 表示自动取 `webServer.getOrigin()` 的端口

状态区显示监听中/未启动/异常、上游地址，以及可直接复制的局域网访问地址。

页面通过插件自己的控制接口读写：

- `GET /lan-bridge/state`
- `POST /lan-bridge/config`

两个接口都先调用 `connection.requestRejection({ headers })`，复用 DSH 自己的 Host/Origin 围栏与登录校验；`POST` 还要求 `content-type: application/json`，避免被简单请求跨站触发。配置落盘走 `configEditor.edit(entry, …)` 写进 profile 补丁，不手改 `cordis.patch.yml`。

## 安全边界（重要）

启用后，**局域网内任何设备都拥有 owner 级完整控制权**：可以执行命令、读写文件、读取会话。令牌不会外泄，入口也只接受指向本机局域网地址的请求（挡住跨站网页与 DNS 重绑定），但**没有任何身份校验**——这是"不要 token"的必然代价。请只在可信网络里启用；不需要时把开关关掉，监听器会立即释放端口，闸门也会恢复关闭。

上游若使用 HTTPS，本插件会在状态里明确报"暂不支持"，不会静默失败。
