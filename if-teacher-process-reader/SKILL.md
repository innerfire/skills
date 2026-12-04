---
name: if-teacher-process-reader
description: 教师过程记录只读审计与独立鉴权工具（JSO-406 鉴权底座 + JSO-409 按具体里程碑只读检索、默认最新与历史版本拉取及三态路径定位）。遵循 innerfire-dev-packages 规范使用 127.0.0.1:0 动态回环 PKCE（S256）登录 Casdoor，按 xai-teacher-process 物理隔离并以 0600 权限存储会话，严格 Bearer 鉴权且支持 401 自动重登重试。纯只读，严禁暴露写/删入口，未鉴权成功绝不建输出目录，落盘强制校验 SHA-256 与防路径穿越。
---

# 教师过程记录读取（`if-teacher-process-reader`）

本 Skill 目录完全自包含、零外部运行时依赖（Node.js >= 20），可用于 `npx skills add innerfire/skills --skill if-teacher-process-reader` 单目录分发。

当前版本已完成 **JSO-406 独立鉴权底座** 与 **JSO-409 教师只读工作流**：
- `targets list`：按课程日程与 V1.3 实践清单 → 实践任务 → 具体里程碑分组列出教师本人拥有的只读目标目录；
- `sessions list`：按单一具体里程碑检索已发布学生会话轻量摘要（无草稿、不加载正文与附件字节）；
- `pull`：默认拉取 1:1 原样最新正式 `.md`、结构化资源映射 `manifest.json` 与最新活跃附件；支持 `--transcript-version <n>`、`--resource-version <n>`、`--include-history` 审计历史版本；鉴权/拉取失败前绝不创建 `--out-dir`，落盘前强制校验 `X-Content-SHA256` 与实际字节 SHA-256 并拦截路径穿越/符号链接逃逸；
- `resolve-file`：调用服务端五层三态路径定位（`resolved` / `ambiguous` / `unresolved`），多候选时完整展示且绝不代选默认项，未命中时绝不跨会话/跨里程碑或回退非活跃文件兜底。

> **安全红线**：
> - 所有请求与登录一律经由本目录 `scripts/read.mjs` 执行，严禁手写 `curl`。
> - 严禁读取或打印 `~/.config/innerfire-auth-cli/projects/xai-teacher-process/session.json` 或任何裸 Token / `code_verifier`。
> - 严禁复用 `if-casdoor-account-admin`、`if-ifas-admin`、`if-teacher-outcome-downloader`、`if-student-outcome-submitter` 或 `if-student-process-recorder` 会话与客户端凭据。
> - **纯只读工具**：严禁暴露或执行任何写/上传/删除学生过程记录命令；不在本地 Skill 内置 AI 分析报告生成。
> - **严格单里程碑闭合**：`sessions list`、`pull`、`resolve-file` 必须显式指定单一具体里程碑目标，严禁聚合父日程或整个实践清单；`studentExternalId` 与 `sessionId` 仅通过 Query / Body 传递，绝不放入 URL Path 段，绝不仅凭 `fileObjectId` 全局下载。
> - 遇 `403`（`forbidden`）、`404` 或未登录失败时立即停止，**绝不创建任何本地空目录**。

详细接口契约、参数规范与错误码见 [teacher-reader-api.md](references/teacher-reader-api.md)。

---

## 调用方式

定位本 `SKILL.md` 同级目录下的 `scripts/read.mjs`，统一使用绝对路径并附加 `--json`：

```bash
node "<skill-dir>/scripts/read.mjs" <command> --json
```

在沙盒或 Agent 环境中调用时，需放行 `~/.config/innerfire-auth-cli`（或 `$INNERFIRE_AUTH_CONFIG_DIR`）读写权限、本地 `127.0.0.1` 回环监听、`--out-dir` 落盘目录权限（仅在 `pull` 鉴权与拉取通过后写入）与目标 Casdoor / Payload CMS 网络访问。

---

## 配置与登录流程

### 1. 配置端点（支持本地联调与生产环境，不写死域名）

```bash
node "<skill-dir>/scripts/read.mjs" config set \
  --url "<cmsOrigin>" \
  --casdoor "<casdoorOrigin>" \
  --client-id "<teacherClientId>" \
  --json
```

环境变量覆盖（无需持久化时）：
- `XAI_TEACHER_PROCESS_CMS_URL` / `XAI_TEACHER_PAYLOAD_ORIGIN` / `XAI_PAYLOAD_ORIGIN`：教师过程记录 CMS Origin
- `XAI_TEACHER_PROCESS_CASDOOR_ORIGIN` / `XAI_CASDOOR_ENDPOINT`：Casdoor 网关 Origin
- `XAI_TEACHER_PROCESS_CLIENT_ID` / `XAI_TEACHER_CLIENT_ID`：教师 Public SPA Client ID（严禁传入管理员或学生 Client ID）
- `XAI_TEACHER_PROCESS_TIMEOUT_MS`：可选，单次 HTTP 请求超时毫秒数
- `INNERFIRE_AUTH_CONFIG_DIR`：可选，覆盖默认存储根目录 `~/.config/innerfire-auth-cli`

查看当前配置（已脱敏）：

```bash
node "<skill-dir>/scripts/read.mjs" config --json
```

### 2. 验证身份与按需回环登录

```bash
node "<skill-dir>/scripts/read.mjs" whoami --json
node "<skill-dir>/scripts/read.mjs" login --json
node "<skill-dir>/scripts/read.mjs" logout --json
```

- `/v1/*` 请求仅携带 `Authorization: Bearer <accessToken>`（禁发 `Cookie`）；遇 `401` 自动清除本地 `xai-teacher-process` 会话、重登并最多重试 1 次；遇 `403`（`forbidden`）立即停止并不创建任何本地输出目录。
- 条件 Relay 降级（仅当运维确认 Casdoor 禁用正则回调时配置 `--relay-callback-url` / `--relay-start-url`）遵循 RFC 6749 §4.1.3，清除可使用 `config set --clear-relay --json`。

---

## 第一步：列出教师里程碑目标目录（`targets list`）

```bash
node "<skill-dir>/scripts/read.mjs" targets list --only-open --target-type all --json
```

支持参数：
- `--only-open`：仅返回当前开放（`isOpen === true`）的里程碑目标（默认返回教师名下全部日程/实践任务，含已结束/已完成归档目标供审计）
- `--target-type all|schedule_milestone|practice_milestone`：按目标类型筛选（默认 `all`）
- `--no-login` / `--no-open` / `--timeout-ms <ms>`

输出按 `courseSchedules`（课程日程 → 具体里程碑）与 `practiceChecklists`（V1.3 实践清单 → 实践任务 → 具体里程碑）分组，每项里程碑均携带权威 `target` JSON，可直接传给后续 `--target '<json>'`。

---

## 第二步：按具体里程碑检索已发布会话（`sessions list`）

```bash
node "<skill-dir>/scripts/read.mjs" sessions list \
  --target '<targetJson>' \
  --student "<studentExternalId>" \
  --source-type skill_upload \
  --updated-after "2026-12-01T00:00:00.000Z" \
  --limit 20 \
  --json
```

也可使用分解参数显式指定单一里程碑：
- 课程日程里程碑：`--target-type schedule_milestone --schedule-id <uuid> --snapshot-id <uuid> --milestone-id <uuid>`
- 实践任务里程碑：`--target-type practice_milestone --practice-checklist-id <uuid> --practice-task-id <uuid> [--snapshot-id <uuid>] --milestone-id <uuid>`
- 若仅传入 `--milestone-id <uuid>`，CLI 会查询 `targets` 确认唯一匹配后展开完整目标（0 个或 >1 个候选均立即报错拒绝，绝不静默选第一项）。

筛选与分页参数（均可选）：
- `--student <externalId>`：按学生过滤
- `--source-type <type>`：按来源类型过滤（如 `skill_upload`）
- `--updated-after <iso>`：按最后提交时间（ISO 8601）增量过滤
- `--cursor <c>` / `--limit <1..100>`：Keyset 游标分页

列表仅返回已发布会话的轻量摘要（`lifecycleState === 'published'`），不含任何未提交草稿，也不加载 `.md` 正文与附件字节。已退课学生的历史已发布记录仍可正常审计。

---

## 第三步：安全拉取正式 `.md`、资源映射与附件（`pull`）

### 默认拉取最新正式版本

```bash
node "<skill-dir>/scripts/read.mjs" pull \
  --target '<targetJson>' \
  --student "<studentExternalId>" \
  --session-id "<sessionId>" \
  --out-dir "./audit-out/stu-01" \
  --json
```

### 审计历史版本（预留版本参数）

```bash
node "<skill-dir>/scripts/read.mjs" pull \
  --target '<targetJson>' \
  --student "<studentExternalId>" \
  --session-id "<sessionId>" \
  --transcript-version 1 \
  --resource-version 1 \
  --include-history \
  --out-dir "./audit-out/stu-01-history" \
  --json
```

- `--transcript-version <n>`：拉取指定的历史不可变 `.md v<n>`（默认拉取最新正式 `.md`）。
- `--resource-version <n>`：拉取指定资源映射版本 `v<n>` 及对应物理附件。
- `--include-history`：包含历史及非活跃（`isActive: false`）资源映射行并拉取对应物理附件（未传 `--resource-version` 且未传 `--include-history` 时默认仅拉取最新活跃资源 `isLatest=true && isActive=true`）。
- **落盘文件结构**（仅在鉴权与 `session-detail` + 原文校验通过后才创建 `--out-dir`）：
  - `transcript-v<n>.md`：1:1 原样正式 `.md`（校验响应头 `X-Content-SHA256` 与实际字节 SHA-256 一致）
  - `files/v<versionNo>/<fileName>`：按版本隔离落盘的物理附件（校验响应头 `X-Content-SHA256`、manifest `contentSha256` 与实际字节 SHA-256 三方一致）
  - `manifest.json`：包含目标元数据、会话摘要、正式 `.md` 版本列表与结构化资源映射（含 `sourcePath`、`normalizedPath`、`localPath`、`contentSha256`、`isLatest`、`isActive`）
- **安全与故障原子性**：
  - 未登录、无权 `403`、`404` 或元数据校验失败时，本地绝不创建 `--out-dir`；
  - 下载期间一旦发生 SHA-256 校验失败、路径穿越（`..`、绝对路径、控制字符）或符号链接逃逸，立即中断并清理残余文件与新建目录。

---

## 第四步：路径三态确定性定位（`resolve-file`）

当教师阅读 `.md` 正文遇到学生引用的本地路径或文件名（如 `docs/diagram.png` 或 `diagram.png`），使用 `resolve-file` 调用服务端三态定位 API：

```bash
node "<skill-dir>/scripts/read.mjs" resolve-file \
  --target '<targetJson>' \
  --student "<studentExternalId>" \
  --session-id "<sessionId>" \
  --reference "docs/diagram.png" \
  --json
```

三态输出语义（严格遵循当前会话活跃资源映射，按「精确 `sourcePath` → `normalizedPath` → 大小写折叠 → `fileName` → 大小写折叠」分级匹配）：
- `resolved`：唯一命中，输出 `fileObjectId`、`resourceVersionNo`、`normalizedPath`、`contentSha256` 与受控 `downloadPath`；
- `ambiguous`：同优先级命中多个候选，**原样完整返回所有 `candidates`，绝不代选默认项**（教师需结合上下文确认或用完整 `normalizedPath` 重新定位）；
- `unresolved`：当前会话活跃映射中明确未命中，**绝不跨会话、跨里程碑或回退已移出非活跃文件（`isActive: false`）兜底**。
