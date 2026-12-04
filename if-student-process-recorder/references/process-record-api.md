# 学生过程记录鉴权与接口规范（JSO-406 / JSO-407）

## 1. 存储隔离规范（对齐 `@innerfire/auth-cli`）

- 根目录：`$INNERFIRE_AUTH_CONFIG_DIR`（未设置时为 `~/.config/innerfire-auth-cli`）
- 项目目录：`<root>/projects/xai-student-process/`（权限 `0700`）
  - `project.json`：非敏感端点与客户端配置
  - `session.json`：学生过程记录独立会话（强制 POSIX `0600`）
  - `pending-commits/<sha256>.json`：待重试提交幂等状态缓存（`0600`，提交成功后自动清理）
- 严禁读取或修改 `ifas-cms`、`xai`、`xai-student-submit`、`xai-teacher-download`、`xai-teacher-process` 等其它项目凭据。

## 2. 鉴权流程（OAuth 2.0 + PKCE S256）

### 主路径：零 Relay 动态回环直连

1. 本地仅在 `127.0.0.1:0` 启动一次性 HTTP 监听（端口 `1024..65535`，路径 `/callback`，Host `127.0.0.1`）。
2. 生成 32 字节高熵随机 `state`（64 位十六进制）及 PKCE `code_verifier` / `code_challenge`（`S256`）。
3. 浏览器打开 `<casdoorOrigin>/login/oauth/authorize`，`redirect_uri = http://127.0.0.1:<port>/callback`。
4. 收到回调后常量时间比对验证 `state`，处理 `code` 或 `error`，并在 120 秒超时或完成时立即关闭监听释放端口。
5. 调用 `<casdoorOrigin>/api/login/oauth/access_token` 换取 Bearer `access_token` 并以 `0600` 存盘。

### 条件 Relay 降级（RFC 6749 §4.1.3）

仅当配置了 `relayPublicCallbackUrl` 时启用；CLI 向 `<casdoorOrigin>/api/login/oauth/access_token` 换取 Token 时，`redirect_uri` 严格传入 `relayPublicCallbackUrl`。

## 3. `/v1/*` 业务接口契约（严格对齐 `xai`）

所有请求仅携带 `Authorization: Bearer <accessToken>`（`credentials: 'omit'`，严禁发送 `Cookie`）；遇 `401` 清除 `xai-student-process/session.json` 后重登最多重试 1 次；遇 `403` 直接返回 `forbidden` 终止。

| 命令 / 步骤 | 方法 | 路径 | 请求与关键约束 |
|---|---|---|---|
| `whoami` | `GET` | `/v1/student/auth/context` | 返回 `{ subjectId, avatar }` |
| `targets list` | `GET` | `/v1/student/process-records/targets?onlyOpen=...&targetType=...` | `onlyOpen`: `true`/`false`；`targetType`: `all`/`schedule_milestone`/`practice_milestone`；返回 `courseSchedules` 与 `practiceChecklists` |
| `upload` 预检 | `POST` | `/v1/student/process-records/precheck` | JSON `{ target, sessionId, transcriptSha256, attachmentSha256s }`；`sessionId` 放 Body（禁进 URL Path） |
| `upload` 物理附件 | `POST` | `/v1/student/process-records/files` | `multipart/form-data`：`target` (JSON)、`sessionId` (string)、`file` (Blob + filename)；仅对 `missingSha256s` 按唯一 SHA-256 上传 1 次 |
| `upload` 草稿覆盖 | `PUT` | `/v1/student/process-records/drafts` | `multipart/form-data`：`metadata` (JSON `{ target, sessionId, resources: [{ sourcePath, fileObjectId, contentSha256 }] }`)、`file` (原样 `.md` Blob + filename)；返回 `draftId`、`draftRevision`、`preview` |
| `upload --yes` 提交 | `POST` | `/v1/student/process-records/commits` | Header `Idempotency-Key: <1..128 [A-Za-z0-9._~-]>`, Body `{ target, sessionId, draftId, expectedDraftRevision, expectedTranscriptSha256 }`；返回 `.md v1` 与资源映射 `v1` |

## 4. 跨平台路径规范化与单次去重（`scripts/path-normalizer.mjs`）

与 `xai/packages/api-contract/src/process-records.ts` 保持 100% 算法对齐：

1. `trim()` + Unicode `NFC`；拒绝控制字符（`<= 0x1F` / `0x7F`）、长度 `> 2048`、裸盘符（`C:`）或纯目录路径（结尾 `/`、`.`、`..`）。
2. `\` → `/`，折叠连续 `/`（保留 UNC 前缀 `//server/share/...`），消解内层 `.` 与安全内层 `..`（保留相对路径前导 `../`，禁止 UNC 越过 share root）。
3. 仅将 Windows 盘符 `^([A-Za-z]):/` 统一小写（`c:/...`），**保留非盘符路径段原大小写**（防止 POSIX 下 `README.md` 与 `readme.md` 碰撞）。
4. 单次请求本地去重：
   - 同 `normalizedPath` 且同 SHA-256：去重仅保留 1 项；
   - 同 `normalizedPath` 但不同 SHA-256：本地拦截报错 `PROCESS_RECORD_CONFLICTING_PATH_IN_REQUEST`；
   - 不同 `normalizedPath` 指向同 SHA-256：物理上传去重仅传 1 次，清单保留所有 `normalizedPath` 以共用同一 `fileObjectId`。

## 5. 校验与错误码

- `PROCESS_RECORD_SUBMISSION_BINDING_FORBIDDEN`：检测到 `--submission-id` / `submissionId` 等任何作业提交绑定参数或字段。
- `PROCESS_RECORD_TARGET_INVALID`：指定了 `course_report`、父日程、整个实践清单、缺少 `--milestone-id`/`--target`，或 `--target` 字段非法。
- `PROCESS_RECORD_TARGET_NOT_FOUND`：未在权威目标目录中匹配到对应里程碑。
- `PROCESS_RECORD_TARGET_AMBIGUOUS`：匹配到多个里程碑，拒绝静默选第一项。
- `PROCESS_RECORD_TARGET_CLOSED`：里程碑所属日程/实践活动非 `learning` 状态、`isOpen !== true` 或缺少 `write` 权限。
- `PROCESS_RECORD_FILE_TOO_LARGE`：`.md` 超过 `10 MiB` 或单附件超过 `50 MiB`。
- `PROCESS_RECORD_FILE_TYPE_FORBIDDEN`：`.md` 扩展名非法、非 UTF-8 或含二进制/空字节载荷。
- `PROCESS_RECORD_CONFLICTING_PATH_IN_REQUEST`：同次上传内规范化路径相同但内容 SHA-256 冲突。
- `COMMON_IDEMPOTENCY_CONFLICT` / `idempotency_conflict`：复用已绑定其他参数的 `--idempotency-key`。
- `idempotency_in_progress`：服务端正在处理同 `Idempotency-Key` 提交（`COMMON_IDEMPOTENCY_IN_PROGRESS`），可保留本地文件并持同 key 重试。
- `version_mismatch` / `PROCESS_RECORD_DRAFT_NOT_FOUND`：草稿版本不匹配或草稿缺失（终态 4xx 拒绝，清理失效待提交缓存）。
- `timeout` / `unreachable`：`--yes` 提交超时或网络失败时保留全部本地文件并输出 `Idempotency-Key` 供幂等重试（可用 `--timeout-ms <ms>` 或 `XAI_STUDENT_PROCESS_TIMEOUT_MS` 控制单次 HTTP 请求超时）。

### `upload` 附件传参

- `--attachment <path>`（可重复）：读取本地真实文件并以其路径作为真实 `sourcePath`。
- `--resource '{"localPath":"...","sourcePath":"..."}'`（可重复）：显式指定已存在的本地文件 `localPath` 与记录中的真实 `sourcePath`；`localPath` 必须指向真实文件，禁止伪造路径。
