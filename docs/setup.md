# 新设备与新仓库接入

## 一台设备安装一次

安装 Git、Node.js 22.13 或更新版本、Rex、Workmux 和 Codex CLI。在 Rex 内的终端检查以下命令。

```sh
node --version
git --version
rex session ls --json
workmux --version
codex queue --help
```

按 [Workmux 状态跟踪说明](https://workmux.dev/guide/status-tracking/) 检查 Codex 的 hooks。仅当缺失时运行 `workmux setup --hooks`，交互选择 Codex 并检查变更。按本机 Codex 的提示审阅 hooks。已运行的子对话可能需要重新启动或提交下一轮才能注册。

```sh
mkdir -p ~/Repo
git clone https://github.com/soimy/workmux-callback.git ~/Repo/workmux-callback
cd ~/Repo/workmux-callback
node scripts/install.mjs --skill
export PATH="$HOME/.local/bin:$PATH"
```

安装器不会修改 shell 配置。需要永久生效时将 PATH 设置加入自己的 shell 启动文件。安装后新开一个 Codex 对话加载 Skill。

| 位置 | 用途 |
| --- | --- |
| `~/.local/bin/workmux-callback` | 指向克隆目录中 CLI 入口的符号链接 |
| `$CODEX_HOME/skills/workmux-callback` | 传入 `--skill` 时链接 Skill，默认位于 `~/.codex/skills/` |
| 业务仓库中的 `.local/workmux-callback/` | 监听时创建，保存 PID 和短期票据，目录内的 `.gitignore` 屏蔽本地文件 |

安装器可以重复运行，遇到其他文件或不同目标的链接会退出。也可以完全跳过安装，从业务仓库直接运行 `node ~/Repo/workmux-callback/bin/workmux-callback.mjs --help`。

## 每个目标仓库首次接入

1. 在仓库的主 checkout 打开 Rex 和主 Codex 对话。确认主对话可接收本机 `codex queue` 消息，且有权读写该项目的 `.local/workmux-callback/`。不要把子 Codex 的 UUID 当成主对话。
2. 用现有 Workmux 配置启动 Codex 子任务。新项目若需初始化，可将下方示例合入自己的 `.workmux.yaml`。保留已有的布局、命令和 hooks。如选用仓内 worktree，将 `.worktrees/` 加入业务仓库的忽略规则。
3. 用 `workmux status --json` 和 `rex session ls --json` 找到目标 Rex 会话。会话名可用，建议使用完整稳定 ID。一个会话可以包含多个仓库，工具还会核对 Git worktree、项目路径和窗格 ID。

```yaml
agent: codex
worktree_dir: .worktrees
panes:
  - command: <agent>
    focus: true
  - split: vertical
    percentage: 25
```

## 每次绑定

在主仓库目录中设置目标会话，先做只读检查。

```sh
SID='替换为 session: 开头的完整 ID'
workmux-callback doctor --session "$SID"
workmux-callback watch --session "$SID" --dry-run
```

`doctor` 列出符合条件的工作树及其状态，同时检查 CLI 能力和进程锁。`--dry-run` 只观察状态变化，跳过题面读取、入队、发键和通知。按 `Ctrl+C` 退出预览。跨目录运行时可给任意子命令加入 `--repo /path/to/primary-checkout`。

有两种常用的启动方法。

- **主 Codex 内**，让 Skill 执行 `workmux-callback start --session "$SID"`。命令读取此对话工具环境中的 `CODEX_THREAD_ID`，不依靠 Rex 当前焦点。
- **普通终端内**，从主 Codex 的会话信息取得 UUID 并显式指定。下面的命令不会更改当前焦点。

```sh
MAIN='替换为主 Codex 对话 UUID'
workmux-callback start --session "$SID" --thread "$MAIN"
```

看到 `ready` 后核对监听数量。也可把 `start` 换成 `watch` 在前台运行。每个主 checkout 同时允许一个监听器。已有的完成状态不会重放。正在运行的监听器会发现后续新增的已注册工作树。要换绑对话、切换策略或更新工具，在对应的 `Workmux-Callbacks` 标签中按 `Ctrl+C` 再启动。关闭主对话不会自动把消息转到其他对话。

## 代选条件

默认模式下主对话只能发送建议。需要代选时，在启动命令末尾显式追加 `--auto-choose`。每次启动独立授权。以下条件必须同时成立。

- Codex 正在显示可完整识别的原生单题单选菜单，没有附加笔记。题目明确询问本仓库的工具。普通对话末尾的问号只可能触发提醒。
- 主 checkout 与目标工作树的 `package.json` 中有一致的明确声明，菜单中有且只有一个对应工具。支持 `packageManager` 的 npm、pnpm、yarn、bun，`scripts.test` 开头的 vitest、jest、mocha 和 `scripts.format` 开头的 oxfmt、prettier。不会运行 package 脚本来推测答案。其他项目仍可用提醒模式。
- 主对话独立核实题意和仓库依据，允许的选项编号与回复一致。收到事件后 60 秒内，监听器再次核对 worktree、前台 PID、Rex 状态时间戳、题面和选项。只发送一个数字键。

审批、登录、权限、自由输入、方案取舍和多题一律交给人决定。若你也在操作窗格，建议保持默认提醒模式。终端状态检查和发键之间存在极短的竞争窗口。

## 验收和排障

| 测试 | 预期 |
| --- | --- |
| 让子 Codex 仅回复“是否需要补充集成测试？” | 主对话收到候选追问并建议，由你决定 |
| 计划模式中调用 `request_user_input`，询问“先修复还是先重构？” | 收到建议，菜单不变 |
| 声明了 pnpm 的项目中询问“本仓库默认包管理器是什么？”，选项 npm 和 pnpm | 默认只提醒，开启代选且主对话确认后可发送 pnpm 对应编号 |
| 一轮正常结束 | 主对话收到完成状态，测试通过与否需另行核验 |

- **0 scoped agents**　检查是否在主 checkout，Workmux 使用的后端是否为 Rex，目标窗格是否属于指定会话，子 Codex 是否至少开始过一轮。先确认 `git worktree list` 中有对应目录。
- **有入队记录但主对话没有响应**　确认 UUID、Codex 所用的本地服务和主对话加载状态。`queued` 只代表 CLI 接受投递。需要处理的票据等待约 45 秒后会发通用提醒，5 分钟后过期。投递失败时直接提醒查看 Rex。
- **无横幅**　检查 macOS 通知权限、专注模式、锁屏预览。日志中的 `submitted` 只说明系统接受了命令。
- **没有题面**　终端尺寸、语言、版本或敏感信息过滤均可能影响提取。直接去原窗格查看。无需把原始屏幕内容复制进日志。
- **进程异常退出**　重启会检查旧 PID。先核实进程和目录归属，再处理遗留票据，切勿按 PID 文件盲目终止程序。

## 更新或卸载

先停止监听，再回到工具克隆目录。升级可执行 `git pull --ff-only` 和 `node --test`，重新启动监听。卸载命令只移除指向当前克隆的链接，保留项目和本机的 Workmux hooks。

```sh
cd ~/Repo/workmux-callback
node scripts/install.mjs --uninstall --skill
```
