---
name: if-student-process-recorder
description: 学生过程记录独立鉴权与全生命周期同步工具（JSO-406 鉴权底座 + JSO-407 首传闭环 + JSO-408 同会话续传覆盖、.md 与附件双维度 SHA-256 判重分版、未变零重传与草稿恢复/放弃）。遵循 innerfire-dev-packages 规范使用 127.0.0.1:0 动态回环 PKCE（S256）登录 Casdoor，按 xai-student-process 物理隔离并以 0600 权限存储会话，严格 Bearer 鉴权且支持 401 自动重登重试。仅绑定具体里程碑，绝不绑定 submission 或改写本地 .md。
---

# 学生过程记录（`if-student-process-recorder`）

本 Skill 目录完全自包含、零外部运行时依赖（Node.js >= 20），可用于 `npx skills add innerfire/skills --skill if-student-process-recorder` 单目录分发。

当前版本已完成 **JSO-406 独立鉴权底座**、**JSO-407 首传闭环** 与 **JSO-408 续传/双维度判重/草稿管理**（`targets list`、`path-normalizer.mjs` 跨平台路径规范化与本地去重、直接覆盖未提交草稿、`.md` 与附件双维度 SHA-256 预检与零重传 JSON 模式、`unchanged: true` 短路、`draft show` / `draft discard` 与 `--yes` 幂等提交）。

> **安全与行为红线**：
> - 所有请求与登录一律经由本目录 `scripts/record.mjs` 执行，严禁手写 `curl`。
> - 严禁读取或打印 `~/.config/innerfire-auth-cli/projects/xai-student-process/session.json` 或任何裸 Token / `code_verifier`。
> - 严禁复用 `if-casdoor-account-admin`、`if-ifas-admin`、`if-student-outcome-submitter` 或 `if-teacher-process-reader` 会话与客户端凭据。
> - 严禁绑定 `submission` / `submissionId` / `course_report` / 父日程 / 整个实践清单；仅支持绑定开放且处于 `learning` 状态的具体里程碑。
> - 严禁接受仅含局部段落的 `.md` 增量文本 delta；每次 `upload` 必须校验本地完整 `.md`（非空、合法 UTF-8、`<= 10 MiB`）。
> - 严禁修改、改写学生磁盘上的本地 `.md` 文件，严禁向 `.md` 插入 `xai-process-file://` 或服务端 URL，严禁伪造附件 `sourcePath`。
> - 严禁将 `sessionId` 放入 URL Path Segment（一律通过 Query 或 Request Body 传递）。

详细接口契约、路径规范化规则与错误码见 [process-record-api.md](references/process-record-api.md)。

---

## 调用方式

定位本 `SKILL.md` 同级目录下的 `scripts/record.mjs`，统一使用绝对路径并附加 `--json`：

```bash
node "<skill-dir>/scripts/record.mjs" <command> --json
```

在沙盒或 Agent 环境中调用时，需放行 `~/.config/innerfire-auth-cli`（或 `$INNERFIRE_AUTH_CONFIG_DIR`）读写权限、本地 `127.0.0.1` 回环监听、待上传本地 `.md`/附件与 `~/.workbuddy/projects`（及可选只读查询 `~/.workbuddy/workbuddy.db`）的只读权限、系统临时目录（macOS/Linux `/tmp`，Windows `%TEMP%`）临时导出 `.md` 写入权限，以及目标 Casdoor / Payload CMS 网络访问。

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

## 获取 WorkBuddy 本地源会话数据

> **WorkBuddy 会话读取说明**：
> - WorkBuddy 数据根目录为 `~/.workbuddy`（Windows 为 `%USERPROFILE%\.workbuddy`）。
> - 当用户在 WorkBuddy 中要求上传“当前会话”或“本地会话”且未指定已有 `.md` 路径时，按本节方法从 `~/.workbuddy/projects/` 只读采集源会话数据并导出为 `.md`。

### 1. 源会话文件位置与只读约束

- **完整对话明细（主数据源，明文 JSONL）**：`~/.workbuddy/projects/<encoded-cwd>/<sessionId>.jsonl`
  - 文件名去掉 `.jsonl` 即 `<sessionId>`（亦存于行内 `sessionId` 字段）。
  - `<encoded-cwd>` 通常由工作区路径去掉开头 `/` 并将 `/`（或 `\`）替换为 `-` 得到；为兼容空格与跨平台路径，应直接扫描 `~/.workbuddy/projects/*/*.jsonl` 并比对行内 `cwd` 字段。
- **元数据索引（可选只读辅助）**：`~/.workbuddy/workbuddy.db` 中的 `sessions` 表（字段：`id`、`title`、`custom_title`、`cwd`、`created_at`、`updated_at`、`deleted_at`）。
- **严格只读**：WorkBuddy 沙盒默认对 `~/.workbuddy/projects/*/*.jsonl` 与 `~/.workbuddy/workbuddy.db*` 开放 `read: allow, write: ask`。**严禁修改、覆盖或删除 `~/.workbuddy/` 下任何文件**；若查询 `workbuddy.db`，必须使用只读模式（`?mode=ro` 或 `sqlite3 -readonly`）。

### 2. 定位当前会话规则

1. 若用户已指定 `sessionId`，直接在 `~/.workbuddy/projects/*/<sessionId>.jsonl` 中定位；
2. 否则优先在 `~/.workbuddy/projects/*/*.jsonl` 中筛选行内 `cwd` 与当前工作目录（`process.cwd()` 及其 `realpath`）一致的非空 `.jsonl`，按修改时间（`mtimeMs`）降序取最新一条作为当前会话；
3. 若当前工作区无精确匹配，按修改时间列出最近会话（`sessionId`、`title`、`cwd`、`updatedAt`），向用户确认后再继续；
4. 若存在多个候选会话且用户指定上传某历史会话，先展示候选列表确认 `sessionId`。

### 3. 将 `.jsonl` 只读导出为完整 `.md`（供 `--transcript` 使用）

- `scripts/record.mjs` 仅接受 `.md` / `.markdown`（UTF-8、`<= 10 MiB`、完整会话非局部 delta），且严禁改写学生自己维护的本地 `.md`。
- 将 WorkBuddy 源 `.jsonl` 导出至独立临时文件（macOS/Linux 写入 `/tmp/workbuddy-session-<sessionId>.md`，Windows 写入 `%TEMP%\workbuddy-session-<sessionId>.md`，沙盒默认可写且不污染工作区）：
  - `type === "message"` 且 `role === "user"`：从 `content` 提取文本块（`input_text` / `text`）；若含 WorkBuddy 注入的 `<system-reminder ...>...</system-reminder>` 与 `<user_query>...</user_query>`，优先提取 `<user_query>` 内真实用户输入（或剥离 `<system-reminder>` 块），保留完整学生提问；
  - `type === "message"` 且 `role === "assistant"`：从 `content` 提取文本块（`output_text` / `text`）；
  - `type === "function_call"` / `type === "function_call_result"`：记录工具名、入参与输出摘要（单条工具输出超过 2000 字符时截断，防止整体超出 `10 MiB`）；
  - `type === "reasoning"`：如有非空思考文本可简要记录；
  - 脱敏红线：绝不写入任何 `session.json`、Bearer Token、`code_verifier` 等凭据。

可直接执行以下零依赖 Node.js（>= 20）只读导出命令（支持可选环境变量 `WB_SESSION_ID=<sessionId>` 指定会话）：

```bash
node -e '
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const projectsDir = path.join(os.homedir(), ".workbuddy", "projects");
if (!fs.existsSync(projectsDir)) { console.log(JSON.stringify({ ok: false, error: "workbuddy_projects_not_found" })); process.exit(1); }
const targetId = (process.env.WB_SESSION_ID || "").trim();
const cwdNorm = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const curCwds = new Set([path.resolve(process.cwd()), cwdNorm(process.cwd())]);
const entries = [];
for (const dir of fs.readdirSync(projectsDir, { withFileTypes: true })) {
  if (!dir.isDirectory()) continue;
  const sub = path.join(projectsDir, dir.name);
  for (const f of fs.readdirSync(sub, { withFileTypes: true })) {
    if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
    const fp = path.join(sub, f.name);
    const st = fs.statSync(fp);
    if (st.size === 0) continue;
    const sid = f.name.slice(0, -6);
    let sessCwd = "", title = "";
    const lines = fs.readFileSync(fp, "utf8").split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (!sessCwd && obj.cwd) sessCwd = obj.cwd;
        if (obj.type === "ai-title" && obj.aiTitle) title = obj.aiTitle;
      } catch {}
    }
    entries.push({ sid, fp, mtimeMs: st.mtimeMs, updatedAt: st.mtime.toISOString(), cwd: sessCwd, title, lines });
  }
}
entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
let picked = targetId ? entries.find((e) => e.sid === targetId) : entries.find((e) => e.cwd && (curCwds.has(path.resolve(e.cwd)) || curCwds.has(cwdNorm(e.cwd))));
if (!picked) {
  console.log(JSON.stringify({ ok: false, error: targetId ? "session_not_found" : "no_exact_cwd_match", candidates: entries.slice(0, 10).map(({ sid, title, cwd, updatedAt }) => ({ sessionId: sid, title, cwd, updatedAt })) }, null, 2));
  process.exit(1);
}
const extractUserText = (raw) => {
  const m = raw.match(/<user_query>([\s\S]*?)<\/user_query>/);
  if (m) return m[1].trim();
  return raw.replace(/<system-reminder[\s\S]*?<\/system-reminder>/g, "").trim();
};
const clip = (s, n = 2000) => (s.length > n ? s.slice(0, n) + "\n...(truncated)" : s);
const md = [`# WorkBuddy Session: ${picked.title || picked.sid}`, "", `- Session ID: \`${picked.sid}\``, `- Workspace: \`${picked.cwd || "unknown"}\``, `- Updated At: ${picked.updatedAt}`, ""];
let msgCount = 0;
for (const line of picked.lines) {
  let obj; try { obj = JSON.parse(line); } catch { continue; }
  const ts = obj.timestamp ? ` (${obj.timestamp})` : "";
  if (obj.type === "message" && (obj.role === "user" || obj.role === "assistant")) {
    const texts = [];
    for (const b of (Array.isArray(obj.content) ? obj.content : [])) {
      if (b && typeof b.text === "string" && b.text.trim()) texts.push(obj.role === "user" ? extractUserText(b.text) : b.text.trim());
    }
    const body = texts.filter(Boolean).join("\n\n");
    if (body) { msgCount++; md.push(`## ${obj.role === "user" ? "User" : "Assistant"}${ts}`, "", body, ""); }
  } else if (obj.type === "reasoning") {
    const r = Array.isArray(obj.content) ? obj.content.map((b) => (b && b.text) || "").join("\n").trim() : (typeof obj.content === "string" ? obj.content.trim() : "");
    if (r) md.push(`### Reasoning${ts}`, "", clip(r, 1500), "");
  } else if (obj.type === "function_call") {
    md.push(`### Tool Call: \`${obj.name || "unknown"}\`${ts}`, "", "```json", clip(typeof obj.arguments === "string" ? obj.arguments : JSON.stringify(obj.arguments ?? {}), 1500), "```", "");
  } else if (obj.type === "function_call_result") {
    const out = typeof obj.output === "string" ? obj.output : JSON.stringify(obj.output ?? "");
    md.push(`### Tool Result: \`${obj.name || "unknown"}\` (${obj.status || "ok"})${ts}`, "", "```text", clip(out, 2000), "```", "");
  }
}
const outDir = process.platform === "win32" ? os.tmpdir() : "/tmp";
const outPath = path.join(outDir, `workbuddy-session-${picked.sid}.md`);
const text = md.join("\n").trimEnd() + "\n";
fs.writeFileSync(outPath, text, "utf8");
console.log(JSON.stringify({ ok: true, sessionId: picked.sid, title: picked.title, cwd: picked.cwd, sourceJsonl: picked.fp, transcriptPath: outPath, messageCount: msgCount, bytes: Buffer.byteLength(text, "utf8") }));
'
```

- **附件说明**：仅将工作区真实存在且需随过程留档的文件通过 `--attachment "<real/path>"` 传入；不要把 `~/.workbuddy/projects/*/*.jsonl` 当作工作区附件，也不得伪造 `sourcePath`。

---

## 原样上传、续传覆盖与预览确认提交（`upload`）

### 同一 `sessionId` 多里程碑兼容与留档隔离

- 服务端按 **`(userId, milestoneId, sessionId)`** 三元组唯一隔离会话留档：
  - **同一里程碑 + 同一 `sessionId`**：再次 `upload` 即为**同会话续传**（未提交草稿存在时直接覆盖更新草稿；正式提交时按 `.md` 与附件双维度 SHA-256 判重分版）。
  - **切换其他里程碑 + 同一 `sessionId`**：CLI 在目标里程碑下按新的 `(userId, milestoneId, sessionId)` 独立留档，**与原里程碑的 `.md`、草稿及资源映射互不干扰**。

### 第一步：上传/覆盖草稿并查看 Diff 预览（不加 `--yes`，绝不提交正式版）

> 在 WorkBuddy 环境中，`<localAgentSessionId>` 与 `<path/to/session.md>` 直接取自上文「获取 WorkBuddy 本地源会话数据」输出的 `sessionId` 与 `transcriptPath`（如 `/tmp/workbuddy-session-<sessionId>.md`）。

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
1. 本地校验无 `submissionId`、非 `course_report` / 非父级目标、`sessionId` 合法（保留如 `agent/2026:abc` 原样，仅做 `.trim().normalize('NFC')` 并放 Body/Query 传递）、完整本地 `.md` 非空/合法 UTF-8/`<= 10 MiB`（绝不接受 delta，绝不改写原文件）；
2. 采集附件真实 `sourcePath` 与 SHA-256，运行本地去重：
   - 同一 `normalizedPath` 且 SHA-256 相同：去重仅保留 1 项；
   - 同一 `normalizedPath` 但 SHA-256 不同：本地拦截报错 `PROCESS_RECORD_CONFLICTING_PATH_IN_REQUEST`；
   - 不同 `normalizedPath` 共享同一 SHA-256：仅需上传 1 次物理字节，清单保留所有 `normalizedPath` 以复用同一 `fileObjectId`；
3. 调用 `GET /v1/student/process-records/targets` 核实唯一匹配且 `derivedStatus === 'learning'`、`isOpen === true`、`allowedActions` 含 `write`；
4. 调用 `POST /precheck` 提交 `transcriptSha256` 与去重后唯一 `attachmentSha256s`：
   - 仅上传 `missingSha256s` 至 `POST /files`（未变化的已上传附件直接复用 `matchedFiles`）；
   - **`.md` 内容未变（`precheck.transcriptMatched === true`）**：**跳过上传 `.md` 字节**，改以 `Content-Type: application/json` 调用 `PUT /drafts` 传入 `{ target, sessionId, reuseLatestTranscriptSha256, resources }`；若因服务端最新正式版并发变化返回 `409 PROCESS_RECORD_TRANSCRIPT_HASH_MISMATCH`，自动一次性优雅回退至 `multipart/form-data` 上传完整原样 `.md`；
   - **`.md` 内容变化（`precheck.transcriptMatched === false`）**：通过 `multipart/form-data` 原封不动上传完整 `.md`；
   - 已有未提交草稿时，**直接覆盖更新草稿**（不因 `DRAFT_ALREADY_EXISTS` 阻塞，且未 `--yes` 提交前绝不影响已发布正式 `.md` 与正式映射）；
5. 调用 `GET /drafts` 获取相对最新正式版的 `diffSummary`，清晰预览：
   - `.md` 将**新建不可变版本 `v(N+1)`**（首次为 `v1`）还是**复用当前版本 `vN`（不重传、不升 `.md` 版本号）**；
   - 资源映射 Diff：新增（`v1` 或重引入 `v(old+1)`）、更新（`v1 → v2`）、复用不变（`vN`）、移出（标 `isActive=false`，历史行与物理文件不删除）。

### 第二步：经学生确认后正式提交（`--yes`）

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

- CLI 自动生成（或使用显式传入的 `--idempotency-key <key>`）调用 `POST /v1/student/process-records/commits`：
  - **`.md` 与文件清单均无变化（`unchanged: true`）**：服务端短路返回 200 并清理草稿，CLI 清晰提示“`.md` 与文件清单均无变化，未生成新版本”（`.md` 与资源版本号均不递增）；
  - **仅附件变化**：`.md` 保持当前版本 `vN` 不升版，仅更新资源映射表（新增 `v1` / 变更 `v1→v2` / 移出标 `deactivated`）并推进 `commitRevision`；
  - **`.md` 变化**：写入不可变 `.md v(N+1)`（旧版本永久保留），同步更新资源映射表并推进 `commitRevision`。
- **关闸容错与幂等重试**：
  - 若提交期间里程碑被教师关闭（`409 PROCESS_RECORD_TARGET_CLOSED`）：清晰告知失败原因、**绝不宣称成功**（`ok: false, committed: false`），且全部本地 `.md` 与附件保留不变；
  - 若 `--yes` 提交发生网络超时或 `5xx` / `COMMON_IDEMPOTENCY_IN_PROGRESS`：本地文件全部保留，CLI 报错输出本次使用的 `Idempotency-Key`；原参数追加 `--idempotency-key <key>` 重试即可安全复用同一幂等键与提交体，不重复升 `.md` 或资源版本。

---

## 草稿中断恢复与主动放弃（`draft show` / `draft discard`）

### 查看未提交草稿与相对正式版 Diff（`draft show`）

```bash
node "<skill-dir>/scripts/record.mjs" draft show \
  --target '<targetJson>' \
  --session-id "<localAgentSessionId>" \
  --json
```

- 通过 `GET /v1/student/process-records/drafts`（`target` 与 `sessionId` 放 Query，绝不放 URL Path）返回 `draftId`、`draftRevision`、`draftTranscriptMode`、`preview` 与相对最新正式版的 `diffSummary`；
- 若当前会话无活跃草稿，返回 `PROCESS_RECORD_DRAFT_NOT_FOUND`（`404`）并提示正式已发布内容不受影响。

### 放弃未提交草稿（`draft discard`）

```bash
node "<skill-dir>/scripts/record.mjs" draft discard \
  --target '<targetJson>' \
  --session-id "<localAgentSessionId>" \
  --json
```

- 调用 `DELETE /v1/student/process-records/drafts`（JSON Body `{ target, sessionId }`）删除当前未提交草稿；
- **已发布的正式 `.md` 历史版本与资源映射保持完整无损**；无活跃草稿时返回 `PROCESS_RECORD_DRAFT_NOT_FOUND`（`404`）。
