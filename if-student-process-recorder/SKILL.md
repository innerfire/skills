---
name: if-student-process-recorder
description: 学生过程记录独立鉴权与首传同步工具（JSO-406 鉴权底座 + JSO-407 权威里程碑选择、原样 .md 首传预览与 v1 提交）。遵循 innerfire-dev-packages 规范使用 127.0.0.1:0 动态回环 PKCE（S256）登录 Casdoor，按 xai-student-process 物理隔离并以 0600 权限存储会话，严格 Bearer 鉴权且支持 401 自动重登重试。仅绑定具体里程碑，绝不绑定 submission 或改写本地 .md。
---

# 学生过程记录（`if-student-process-recorder`）

本 Skill 目录完全自包含、零外部运行时依赖（Node.js >= 20），可用于 `npx skills add innerfire/skills --skill if-student-process-recorder` 单目录分发。

当前版本已完成 **JSO-406 独立鉴权底座** 与 **JSO-407 首传闭环**（`targets list`、`path-normalizer.mjs` 跨平台路径规范化与本地去重、`precheck` / `files` / `drafts` 预览确认与 `--yes` 幂等提交 `.md v1`）。

> **安全与行为红线**：
> - 所有请求与登录一律经由本目录 `scripts/record.mjs` 执行，严禁手写 `curl`。
> - 严禁读取或打印 `~/.config/innerfire-auth-cli/projects/xai-student-process/session.json` 或任何裸 Token / `code_verifier`。
> - 严禁复用 `if-casdoor-account-admin`、`if-ifas-admin`、`if-student-outcome-submitter` 或 `if-teacher-process-reader` 会话与客户端凭据。
> - 严禁绑定 `submission` / `submissionId` / `course_report` / 父日程 / 整个实践清单；仅支持绑定开放且处于 `learning` 状态的具体里程碑。
> - 严禁修改、改写学生磁盘上的本地 `.md` 文件，严禁向 `.md` 插入 `xai-process-file://` 或服务端 URL，严禁伪造附件 `sourcePath`。

详细接口契约、路径规范化规则与错误码见 [process-record-api.md](references/process-record-api.md)。

---

## 调用方式

定位本 `SKILL.md` 同级目录下的 `scripts/record.mjs`，统一使用绝对路径并附加 `--json`：

```bash
node "<skill-dir>/scripts/record.mjs" <command> --json
```

在沙盒或 Agent 环境中调用时，需放行 `~/.config/innerfire-auth-cli`（或 `$INNERFIRE_AUTH_CONFIG_DIR`）读写权限、本地 `127.0.0.1` 回环监听、待上传本地 `.md`/附件只读权限与目标 Casdoor / Payload CMS 网络访问。

---

## 配置与登录流程

### 1. 配置端点（支持本地联调与生产环境，不写死域名）

```bash
node "<skill-dir>/scripts/record.mjs" config set \
  --url "<cmsOrigin>" \
  --casdoor "<casdoorOrigin>" \
  --client-id "<studentClientId>" \
  --json
```

环境变量覆盖（无需持久化时）：
- `XAI_STUDENT_PROCESS_CMS_URL` / `XAI_STUDENT_PAYLOAD_ORIGIN` / `XAI_PAYLOAD_ORIGIN`：学生过程记录 CMS Origin
- `XAI_STUDENT_PROCESS_CASDOOR_ORIGIN` / `XAI_CASDOOR_ENDPOINT`：Casdoor 网关 Origin
- `XAI_STUDENT_PROCESS_CLIENT_ID` / `XAI_STUDENT_CLIENT_ID`：学生 Public SPA Client ID
- `INNERFIRE_AUTH_CONFIG_DIR`：可选，覆盖默认存储根目录 `~/.config/innerfire-auth-cli`

查看当前配置（已脱敏）：

```bash
node "<skill-dir>/scripts/record.mjs" config --json
```

### 2. 验证身份与按需回环登录

```bash
node "<skill-dir>/scripts/record.mjs" whoami --json
node "<skill-dir>/scripts/record.mjs" login --json
node "<skill-dir>/scripts/record.mjs" logout --json
```

- `/v1/*` 请求仅携带 `Authorization: Bearer <accessToken>`（禁发 `Cookie`）；遇 `401` 自动清除本地 `xai-student-process` 会话、重登并最多重试 1 次；遇 `403`（`forbidden`）立即停止。
- 条件 Relay 降级（仅当运维确认 Casdoor 禁用正则回调时配置 `--relay-callback-url` / `--relay-start-url`）遵循 RFC 6749 §4.1.3，清除可使用 `config set --clear-relay --json`。

---

## 查询权威里程碑目录（`targets list`）

```bash
node "<skill-dir>/scripts/record.mjs" targets list --only-open --target-type all --json
```

支持参数：
- `--only-open`：仅返回当前开放（`isOpen === true`）的里程碑目标
- `--target-type all|schedule_milestone|practice_milestone`：按目标类型筛选（默认 `all`）
- `--no-login` / `--no-open`：控制未登录时的自动登录行为

输出包含分组的 `courseSchedules`（课程日程 → 具体里程碑）与 `practiceChecklists`（V1.3 实践清单 → 实践任务 → 具体里程碑），每项里程碑均携带权威 `target` JSON、`milestoneId`、`derivedStatus`、`isOpen` 与 `allowedActions`。

**多里程碑选择原则**：存在多个里程碑时，必须先向学生展示候选并确认，再通过 `--target '<json>'` 或 `--target-type` + `--milestone-id`（及必要的父级 ID）显式唯一指定，**严禁静默选择第一项**。

---

## 原样上传与预览确认提交（`upload`）

### 第一步：上传草稿并预览（不加 `--yes`，绝不提交正式版）

```bash
node "<skill-dir>/scripts/record.mjs" upload \
  --target '<targetJson>' \
  --session-id "<localAgentSessionId>" \
  --transcript "<path/to/session.md>" \
  --attachment "<real/path/to/file1.png>" \
  --attachment "<real/path/to/file2.txt>" \
  --json
```

也可以使用分解参数指定唯一里程碑（如 `--target-type schedule_milestone --schedule-id <uuid> --snapshot-id <uuid> --milestone-id <uuid>` 或 `--target-type practice_milestone --practice-checklist-id <uuid> --practice-task-id <uuid> --milestone-id <uuid>`）。

执行流程：
1. 本地校验无 `submissionId`、非 `course_report` / 非父级目标、`sessionId` 合法（保留如 `agent/2026:abc` 原样，仅做 `.trim().normalize('NFC')` 并放 Body 传递）、`.md` 非空/合法 UTF-8/`<= 10 MiB`；
2. 采集附件真实 `sourcePath` 与 SHA-256，运行本地去重：
   - 同一 `normalizedPath` 且 SHA-256 相同：去重仅保留 1 项；
   - 同一 `normalizedPath` 但 SHA-256 不同：本地拦截报错 `PROCESS_RECORD_CONFLICTING_PATH_IN_REQUEST`；
   - 不同 `normalizedPath` 共享同一 SHA-256：仅需上传 1 次物理字节，清单保留所有 `normalizedPath` 以复用同一 `fileObjectId`；
3. 调用 `GET /v1/student/process-records/targets` 核实唯一匹配且 `derivedStatus === 'learning'`、`isOpen === true`、`allowedActions` 含 `write`；
4. 调用 `POST /precheck` → 仅上传 `missingSha256s` 至 `POST /files` → 调用 `PUT /drafts`（`multipart/form-data`：`metadata` JSON + 原样 `.md` `file`）；
5. 输出包含 `draftId`、`draftRevision`、`preview` 资源映射清单的结构化预览，**不调用 `POST /commits`**。

### 第二步：经学生确认后正式提交（`--yes`，生成 `.md v1`）

```bash
node "<skill-dir>/scripts/record.mjs" upload \
  --target '<targetJson>' \
  --session-id "<localAgentSessionId>" \
  --transcript "<path/to/session.md>" \
  --attachment "<real/path/to/file1.png>" \
  --attachment "<real/path/to/file2.txt>" \
  --yes \
  --json
```

- CLI 自动生成（或使用显式传入的 `--idempotency-key <key>`）调用 `POST /v1/student/process-records/commits`，生成不可变 `.md v1` 与资源映射 `v1`。
- 若 `--yes` 提交期间发生网络超时或异常：本地文件全部保留，CLI **不会宣称已提交成功**，并在报错信息中明确打印本次使用的 `Idempotency-Key`；原参数追加 `--idempotency-key <key>` 重试即可复用同一幂等键与提交体安全完成或命中首提结果。
