# MiMo Cookie Auto-Refresh for cc-switch

自动刷新小米 MiMo 平台的 Cookie，保持 cc-switch 中 Claude Code 和 Codex 的用量查询正常工作。

## 解决的问题

[cc-switch issue #2488](https://github.com/farion1231/cc-switch/issues/2488) — 小米 MiMo 平台的用量查询依赖 Cookie 认证，但 Cookie 每天都会过期，导致用量查询失败。

本工具通过 Playwright 复用持久化的 Chrome 登录会话，自动刷新 Cookie 并写入 cc-switch 的 SQLite 数据库。

## 前置条件

- **Node.js** 18+（已安装）
- **Google Chrome**（macOS 系统浏览器，已安装）
- **cc-switch** 已配置 MiMo Token Plan 用量查询（自定义接口方式）
- **sqlite3** CLI（macOS 自带）

## 快速开始

### 1. 安装依赖

```bash
cd ~/Documents/Mimo-usage-auto-update
npm install
```

### 2. 首次登录（重要！）

首次使用需要手动登录 MiMo 账号，建立持久化浏览器会话：

```bash
./mimo-cookie login
```

浏览器会打开 MiMo 平台页面。登录成功后，在终端按 **Enter** 即可保存 Cookie。

### 3. 安装定时任务

有两种方式可选：

#### 方式一：launchd（推荐，macOS 原生）

```bash
./mimo-cookie install
```

默认每天 **10:00** 自动刷新 Cookie。自定义时间：

```bash
MIMO_REFRESH_HOUR=9 MIMO_REFRESH_MINUTE=30 ./mimo-cookie install
```

#### 方式二：crontab（通用）

```bash
# 1. 复制模板文件
cp run-refresh.sh.example run-refresh.sh

# 2. 编辑 run-refresh.sh，修改 PROJECT_DIR 为你的实际路径
#    PROJECT_DIR="$HOME/你的实际路径/Mimo-usage-auto-update"

# 3. 添加执行权限
chmod +x run-refresh.sh

# 4. 安装 crontab 定时任务
./mimo-cookie install-cron
```

### 4. 验证

```bash
./mimo-cookie check    # 检查当前 Cookie 是否有效
./mimo-cookie status   # 查看定时任务状态
```

## 命令一览

| 命令 | 说明 |
|------|------|
| `mimo-cookie login` | 打开浏览器手动登录（首次设置 / Cookie 过期后重新登录） |
| `mimo-cookie refresh` | 立即刷新 Cookie（无头模式） |
| `mimo-cookie check` | 检查 cc-switch 中当前 Cookie 是否有效 |
| `mimo-cookie install` | 安装定时任务（launchd，推荐） |
| `mimo-cookie install-cron` | 安装定时任务（crontab） |
| `mimo-cookie uninstall` | 卸载 launchd 定时任务 |
| `mimo-cookie uninstall-cron` | 卸载 crontab 定时任务 |
| `mimo-cookie status` | 查看定时任务状态和最近日志 |
| `mimo-cookie log [N]` | 查看最近 N 条日志（默认 30） |
| `mimo-cookie help` | 显示帮助 |

## 工作原理

```
┌─────────────────────────────────────────────────────┐
│  每天 10:00 (launchd 定时触发)                        │
│                     ↓                                │
│  Node.js 脚本启动 Chrome (持久化 Profile)              │
│                     ↓                                │
│  访问 MiMo 控制台 → 浏览器自动刷新 Cookie               │
│                     ↓                                │
│  浏览器内直接调用 API 测试 Cookie 有效性                 │
│                     ↓                                │
│  提取所有 Cookie (包括 httpOnly)                       │
│                     ↓                                │
│  写入 cc-switch SQLite DB (所有 MiMo Provider)         │
│  (含自动备份)                                         │
└─────────────────────────────────────────────────────┘
```

1. **持久化会话**：Chrome 使用 `.browser-profile/` 目录保存登录状态，每次刷新无需重新登录
2. **Cookie 刷新**：在浏览器中直接调用 API 测试 Cookie 有效性，获取到实际可用的 Cookie
3. **数据库更新**：直接更新 `providers` 表中所有 MiMo provider 的 `meta.usage_script.code` 字段
4. **自动备份**：每次写入前通过 `sqlite3 .backup` 创建数据库快照
5. **定时任务**：使用 launchd（macOS 原生调度器）每天 10:00 自动运行

## 实际需要的 Cookie

脚本会获取以下 4 个 Cookie（不是之前以为的 6 个）：

| Cookie 名称 | 说明 | httpOnly |
| ------------ | ------ | ---------- |
| `api-platform_serviceToken` | API 认证 Token | ✅ |
| `userId` | 用户 ID | ❌ |
| `api-platform_slh` | 安全验证 | ❌ |
| `api-platform_ph` | 平台验证 | ❌ |

`serviceToken` 和 `xiaomichatbot_ph` 不是必需的。

## Cookie 过期怎么办

如果自动刷新失败（会话完全过期），脚本会在日志中提示。此时只需重新登录：

```bash
# 打开浏览器手动登录
./mimo-cookie login

# 在浏览器中登录 Mimo 账号
# 看到控制台页面后，在终端按 Enter 键

# 立即刷新一次验证
./mimo-cookie check
```

调试模式（显示详细信息）：

```bash
node src/refresh-cookie.js --login --verbose
```

## 文件结构

```
Mimo-usage-auto-update/
├── mimo-cookie              # CLI 入口脚本
├── run-refresh.sh.example   # crontab 定时任务模板（需要复制并修改）
├── src/
│   └── refresh-cookie.js    # 核心刷新逻辑
├── logs/                    # 运行日志（gitignore）
├── .browser-profile/        # Chrome 持久化会话（gitignore）
├── package.json
└── README.md
```

## 注意事项

- cc-switch 运行时也可以安全更新数据库（SQLite 支持并发读写）
- 浏览器 Profile 包含登录凭据，已在 `.gitignore` 中排除
- 日志文件位于 `logs/refresh.log`
- launchd 的 stdout/stderr 分别在 `logs/launchd-stdout.log` 和 `logs/launchd-stderr.log`
