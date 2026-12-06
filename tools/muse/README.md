# muse CLI — 直接给 Muse 会话下指令

一条命令把指令送进某个 Muse 会话并取回回复。所有 Muse 会话（总控 + 三节点）都能这样驱动。

## 谁在提供通道

| 会话 | 端口 | 谁在跑 |
|---|---|---|
| 总控（director） | 8790 | `work/director-bridge.mjs`，跑在 Chen 的 Windows 上，通过 CDP 9225 驱动总控窗口 |
| node-1 | 8788 | 节点桥，跑在 Chen 的 Windows 上，绑定 tailnet IP |
| node-2 | 8789 | 同上 |
| node-3 | 8787 | 同上 |

全部绑定 `100.118.194.61`（tailnet），因此 **VM 上的 agy 可以直接访问**，节点之间不能互访也不需要。

## 安装（VM 上，一次性）

```bash
mkdir -p ~/.local/bin
curl -fsSL -o ~/.local/bin/muse https://raw.githubusercontent.com/xy3293/muse-hub/main/tools/muse/muse.mjs
chmod +x ~/.local/bin/muse
export PATH="$HOME/.local/bin:$PATH"   # 建议写进 ~/.bashrc
muse doctor
```

`$HOME` 跨 VM 换机保留，装一次长期有效。

## 用法

```bash
muse doctor                          # 四个通道健康
muse director "把 T-081 派下去"       # 给总控下指令并等回复
muse node-1 "复核 T-084 的 diff"      # 给某个节点下指令
muse cards director                  # 看总控有没有待批卡
muse approve director "GitHub"       # 批准含 "GitHub" 的那张卡
```

环境变量：
- `MUSE_HOST` 默认 `100.118.194.61`
- `MUSE_TIMEOUT_MS` 默认 `180000`

退出码：`0` 正常；`3` 被审批卡阻塞（此时用 `muse cards` 看卡，再 `muse approve`）。

## 给 agy 的约定

在需要某个 Muse 会话干活时，直接调用本 CLI，不要自己猜机制：

| 场景 | 命令 |
|---|---|
| 让总控调度/验收/改 BOARD | `muse director "<一句话指令>"` |
| 让某节点做只读核查、复核、取数据 | `muse node-1 "<指令>"` |
| 指令被卡 | `muse cards <target>` → `muse approve <target> "<卡片里的关键词>"` |
| 先确认通道通不通 | `muse doctor` |

注意事项：
1. **一次一条指令**，等回复再发下一条；并发会串话。
2. 回复取自会话里最后一条助手消息，若返回 `(sent, no visible reply yet)` 表示已送达但对方还在处理，稍后再用 `muse director "刚才那件事进度如何"` 追问。
3. 不要把凭据、token 写进指令内容——这些会话是有历史记录的。
4. 节点会话只适合只读/短任务；长活儿交给总控派。

## director-bridge 说明

`director-bridge.mjs` 只跑在 Chen 的 Windows 上（依赖 playwright-core + 已登录的总控 Edge 9225）：

```powershell
node work/director-bridge.mjs 8790 100.118.194.61 9225
```

接口（与节点桥同形）：
- `GET /health` → `{ok, loggedIn, composerReady, working}`
- `POST /v1/chat/completions` → `{model, messages:[{role,content}]}`，返回 OpenAI 格式
- `GET /v1/muse/approvals` → 待批卡列表
- `POST /v1/muse/approvals/<text>` → 批准文本包含 `<text>` 的卡

开机恢复：`start-all.ps1` 已把它注册为计划任务 `MuseDirectorBridge`。

## watch：盯着一个新回复（长任务用）

```bash
muse watch director                    # 每 5 秒轮询，打印新出现的助手消息
MUSE_WATCH_MS=2000 muse watch director # 改轮询间隔
```

只支持 `director`（节点桥没有 `/feed` 端点）。适合"下完指令后不想反复调用"的场景：先 `muse director "..."`（可能超时返回），再挂 `watch` 看它什么时候回。

输出编码：Windows 下 `muse.cmd` 已内置 `chcp 65001`，中文不会乱码。