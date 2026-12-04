---
name: if-teacher-process-reader
description: 教师过程记录只读审计与独立鉴权工具（当前交付 JSO-406 鉴权底座）。遵循 innerfire-dev-packages 规范使用 127.0.0.1:0 动态回环 PKCE（S256）登录 Casdoor，按 xai-teacher-process 物理隔离并以 0600 权限存储会话，严格使用 Bearer 鉴权且支持 401 自动重登重试。不复用管理员、学生或 if-teacher-outcome-downloader 凭据。
---

# 教师过程记录读取（`if-teacher-process-reader`）

本 Skill 目录完全自包含、零外部运行时依赖（Node.js >= 20），可用于 `npx skills add innerfire/skills --skill if-teacher-process-reader` 单目录分发。

当前版本已完成 **JSO-406 独立鉴权底座**（配置、动态回环 PKCE 登录、分角色 `0600` 会话隔离、`whoami` 校验与 `401` 自动重登重试、`logout`）。

> **安全红线**：
> - 所有请求与登录一律经由本目录 `scripts/read.mjs` 执行，严禁手写 `curl`。
> - 严禁读取或打印 `~/.config/innerfire-auth-cli/projects/xai-teacher-process/session.json` 或任何裸 Token / `code_verifier`。
> - 严禁复用 `if-casdoor-account-admin`、`if-ifas-admin`、`if-teacher-outcome-downloader`、`if-student-outcome-submitter` 或 `if-student-process-recorder` 会话与客户端凭据。
> - 纯只读工具，禁止暴露任何写/删学生过程记录命令；遇 `403`（`forbidden`）立即停止且不创建任何本地输出目录。

详细鉴权契约与环境变量见 [teacher-reader-api.md](references/teacher-reader-api.md)。

---

## 调用方式

定位本 `SKILL.md` 同级目录下的 `scripts/read.mjs`，统一使用绝对路径并附加 `--json`：

```bash
node "<skill-dir>/scripts/read.mjs" <command> --json
```

在沙盒或 Agent 环境中调用时，需放行 `~/.config/innerfire-auth-cli`（或 `$INNERFIRE_AUTH_CONFIG_DIR`）读写权限、本地 `127.0.0.1` 回环监听与目标 Casdoor / Payload CMS 网络访问。

---

## 配置与登录流程

### 1. 配置端点（支持本地联调与生产环境，不写死域名）

首次使用可通过 `config set` 或环境变量配置端点与教师 Public SPA `clientId`：

```bash
node "<skill-dir>/scripts/read.mjs" config set \
  --url "<cmsOrigin>" \
  --casdoor "<casdoorOrigin>" \
  --client-id "<teacherClientId>" \
  --json
```

或通过环境变量注入（无需持久化时）：
- `XAI_TEACHER_PROCESS_CMS_URL` / `XAI_TEACHER_PAYLOAD_ORIGIN` / `XAI_PAYLOAD_ORIGIN`：教师过程记录 CMS Origin（不含尾斜杠，如本地 `http://localhost:3000`）
- `XAI_TEACHER_PROCESS_CASDOOR_ORIGIN` / `XAI_CASDOOR_ENDPOINT`：Casdoor 网关 Origin（如本地 `http://localhost:8000`）
- `XAI_TEACHER_PROCESS_CLIENT_ID` / `XAI_TEACHER_CLIENT_ID`：教师 Public SPA Client ID（严禁传入管理员或学生 Client ID）
- `INNERFIRE_AUTH_CONFIG_DIR`：可选，覆盖默认存储根目录 `~/.config/innerfire-auth-cli`

查看当前配置（已脱敏）：

```bash
node "<skill-dir>/scripts/read.mjs" config --json
```

### 2. 验证身份与按需回环登录

```bash
node "<skill-dir>/scripts/read.mjs" whoami --json
```

- 若本地无有效 `xai-teacher-process` 会话，`whoami` 会自动在 `127.0.0.1:<randomPort>/callback` 启动临时监听并携带 32 字节随机 `state` 与 PKCE `S256` 唤起浏览器登录，完成后以 `0600` 权限落盘并立即关闭监听；若需仅探活不自动拉起浏览器，可加 `--no-open` 或 `--no-login`。
- 也可以显式执行登录或登出：

```bash
node "<skill-dir>/scripts/read.mjs" login --json
node "<skill-dir>/scripts/read.mjs" logout --json
```

- `/v1/*` 请求仅携带 `Authorization: Bearer <accessToken>`（禁发 `Cookie`）；遇 `401` 自动清除本地 `xai-teacher-process` 会话、重登并最多重试 1 次；遇 `403`（`forbidden`）立即停止并不创建任何本地输出目录。

### 3. 条件 Relay 降级模式（仅当运维确认 Casdoor 禁用正则回调时启用）

默认主路径为零 Relay 动态回环直连（需 Casdoor 教师应用登记正则回调 `^http://127\.0\.0\.1:\d+/callback$`）。仅当运维确认无法登记正则回调时，才配置：
- `--relay-callback-url`（或 `XAI_PROCESS_RELAY_CALLBACK_URL`）：`xai` 暴露的 `/cli-auth/process-records/relay` 公网回调地址
- `--relay-start-url`（或 `XAI_PROCESS_RELAY_START_URL`，可选，默认 `<cmsOrigin>/cli-auth/process-records/start`）

Relay 模式下遵循 RFC 6749 §4.1.3，向 Casdoor 换取 Token 时自动传 `redirect_uri = relayPublicCallbackUrl`。清除 Relay 配置回到直连模式可使用 `config set --clear-relay --json`。
