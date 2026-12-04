# 教师过程记录鉴权与只读接口规范（JSO-406 / JSO-409）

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

## 3. `/v1/*` 只读业务接口契约（严格对齐 `xai` `master`）

所有请求仅携带 `Authorization: Bearer <accessToken>`（`credentials: 'omit'`，严禁发送 `Cookie`）：
- 收到 `401`：清除 `xai-teacher-process/session.json` → 重新唤起回环登录 → 最多重试 1 次。
- 收到 `403` / `404`：直接终止返回错误，不重试登录，**不创建任何本地输出目录**。
- 所有里程碑读接口均携带完整目标闭合参数（`targetType`、`parentScheduleId` + `scheduleSnapshotId` 或 `parentPracticeChecklistId` + `practiceTaskId` [+ `scheduleSnapshotId`]、`milestoneId`）；`studentExternalId` 与 `sessionId` 仅通过 Query（GET）或 JSON Body（POST）传递，绝不进入 URL Path 段，绝不仅凭 `fileObjectId` 全局下载。

| 命令 | 方法 | 路径 | 请求与校验要点 |
|---|---|---|---|
| `whoami` | `GET` | `/v1/teacher/auth/context` | 返回 `{ subjectId, avatar }` |
| `targets list` | `GET` | `/v1/teacher/process-records/targets?onlyOpen=...&targetType=...` | 返回教师本人拥有的 `courseSchedules` 与 `practiceChecklists`（→ `tasks` → `milestones`） |
| `sessions list` | `GET` | `/v1/teacher/process-records/milestones/{milestoneId}/sessions` | Query 必带完整里程碑闭合参数，可选 `studentExternalId`、`sourceType`、`updatedAfter`、`cursor`、`limit`（1..100）；仅返回 `lifecycleState: 'published'` 轻量摘要 |
| `pull`（详情） | `GET` | `/v1/teacher/process-records/milestones/{milestoneId}/session-detail` | Query 必带完整里程碑闭合参数、`studentExternalId`、`sessionId`，可选 `transcriptVersion`、`resourceVersion`、`includeHistory`（默认 `false`） |
| `pull`（正文） | `GET` | `/v1/teacher/process-records/milestones/{milestoneId}/transcript` | Query 必带完整里程碑闭合参数、`studentExternalId`、`sessionId`，可选 `transcriptVersion`；流式返回原样 `.md`，校验响应头 `X-Content-SHA256` 与实际字节 SHA-256 |
| `pull`（附件） | `GET` | `/v1/teacher/process-records/milestones/{milestoneId}/files/{fileObjectId}/content` | Query 必带完整里程碑闭合参数、`studentExternalId`、`sessionId`，可选 `resourceVersion`、`includeHistory`；流式返回附件字节，强制校验 `X-Content-SHA256`、manifest `contentSha256` 与实际字节 SHA-256 |
| `resolve-file` | `POST` | `/v1/teacher/process-records/milestones/{milestoneId}/resolve-path` | JSON Body `{ target, studentExternalId, sessionId, reference }`；原样返回 `resolved` / `ambiguous`（完整候选无默认）/ `unresolved`（绝不跨范围兜底） |

## 4. 落盘安全与校验规则

1. **延迟建目录**：`pull` 在 `session-detail` 与 `.md` 正文拉取并完成 SHA-256 校验前绝不创建 `--out-dir`。
2. **防路径穿越与符号链接逃逸**：
   - 严格拦截 `fileName` 与 `Content-Disposition` 中的 `..`、`/`、`\`、Windows 盘符前缀、控制字符及 `.` / `..`。
   - 拦截非绝对形式相对 `normalizedPath` 中的 `..` 段与控制字符。
   - 写入前逐级 `lstat` / `realpath` 校验目标目录与文件均位于 `--out-dir` 真实根路径内且不存在符号链接逃逸。
3. **SHA-256 强校验与故障清理**：
   - `.md` 与每个附件必须同时满足「实际字节 SHA-256 === `X-Content-SHA256` 响应头 === `session-detail` 元数据 `contentSha256`」。
   - 任一文件校验失败、长度不符或路径校验失败时，立即中止并清理本次已创建的全部文件与新建目录。
4. **纯只读与零分析红线**：
   - 严禁暴露 `upload`、`commit`、`draft`、`delete`、`rm` 等任何写/删入口；
   - 严禁携带 `submissionId` / `submissionVersionId` / `reportSubmissionId` 或 `course_report` / 父日程聚合参数；
   - 不在本地 Skill 内置 AI 分析报告生成。
