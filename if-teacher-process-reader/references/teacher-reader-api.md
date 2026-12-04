# 教师过程记录鉴权与接口规范（JSO-406）

## 1. 存储隔离规范（对齐 `@innerfire/auth-cli`）

- 根目录：`$INNERFIRE_AUTH_CONFIG_DIR`（未设置时为 `~/.config/innerfire-auth-cli`）
- 项目目录：`<root>/projects/xai-teacher-process/`（权限 `0700`）
  - `project.json`：非敏感端点与客户端配置
  - `session.json`：教师过程记录独立会话（强制 POSIX `0600`）
- 严禁读取或修改 `ifas-cms`、`xai`、`xai-student-submit`、`xai-teacher-download`、`xai-student-process` 等其它项目凭据。

## 2. 鉴权流程（OAuth 2.0 + PKCE S256）

### 主路径：零 Relay 动态回环直连

1. 本地仅在 `127.0.0.1:0` 启动一次性 HTTP 监听（校验端口在 `1024..65535`，路径仅限 `/callback`，Host 仅限 `127.0.0.1`）。
2. 生成 32 字节高熵随机 `state`（64 位十六进制）及 PKCE `code_verifier` / `code_challenge`（`S256`）。
3. 浏览器打开 `<casdoorOrigin>/login/oauth/authorize`，`redirect_uri = http://127.0.0.1:<port>/callback`。
4. 收到回调后使用常量时间比对验证 `state`，处理成功 `code` 或 `error`，并在 120 秒超时或完成时立即关闭监听释放端口。
5. 调用 `<casdoorOrigin>/api/login/oauth/access_token` 换取 Bearer `access_token` 并以 `0600` 存盘。

### 条件 Relay 降级（RFC 6749 §4.1.3）

仅当配置了 `relayPublicCallbackUrl` 时启用：
1. 浏览器打开 `<relayStartUrl>`（默认 `<cmsOrigin>/cli-auth/process-records/start`），携带 `callback=http://127.0.0.1:<port>/callback`、`state`、`role=teacher`、`code_challenge`、`code_challenge_method=S256`。
2. `xai` 中继完成 Casdoor 授权后通过 `302 Found` 跳转回 `http://127.0.0.1:<port>/callback`（透传 `code`/`error` 与 `state`）。
3. CLI 向 `<casdoorOrigin>/api/login/oauth/access_token` 换取 Token 时，`redirect_uri` 严格传入 `relayPublicCallbackUrl`。

## 3. `/v1/*` 身份校验接口（只读）

| 命令 | 方法 | 路径 | 鉴权头 |
|---|---|---|---|
| `whoami` | `GET` | `/v1/teacher/auth/context` | `Authorization: Bearer <accessToken>`（禁发 `Cookie`） |

- 收到 `401`：清除 `xai-teacher-process/session.json` → 重新唤起回环登录 → 最多重试 1 次。
- 收到 `403`：直接返回 `forbidden` 并终止，不重试登录，不创建任何本地下载目录。
