#!/usr/bin/env node
import { readExportBytes, saveExportFile } from "./export-file.js";
import { randomUUID } from "node:crypto";
import { apiPath, operationInputFields, matchApiOperation, parseApiResponse, type ApiPath, type JsonApiOperationIdV2, type ApiOutputsV2 } from "@mn/contracts/client";
import { homedir } from "node:os";
import { open, readFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ApiErrorV2, Thread, WorkspacePluginSurfaceV1 } from "@mn/contracts";
import {
  LocalBackupError,
  LocalSqliteBackup,
  MacOsKeychainKeyProvider,
  runKeychainCommand,
  type LocalBackupCheckResult,
  type LocalBackupCreateResult,
  type LocalStateRestoreResult,
} from "@mn/storage";

import { enterpriseCommand, EnterpriseCliFailure } from "./enterprise-client.js";
import { enterpriseDoctor } from "./enterprise-doctor.js";

const DEFAULT_API_URL = "http://127.0.0.1:7318";

const HELP = `木牛 Agent OS 0.2

用法：mn <命令> [参数]

  mn enterprise doctor --origin <企业服务地址> [--state-root <企业状态目录>] [--json]
    只检查服务健康和指定目录的版本，不读取旧业务数据。
  mn enterprise login --origin <服务地址> --tenant <企业编号> --session <本机新文件>
    在本人已登录的企业工作台选择“命令行授权”，核对并填写配对码。
  以下命令均使用 mn enterprise <命令> --session <会话文件> [--json]
    whoami | logout | workspaces | members
    quota | workflows | inbox | goals --workspace <经营主体>
    balance --workspace <经营主体> --order <订单> --date <YYYY-MM-DD>
  写入须显式授予管理权限，--key 标识同一次请求。
    workspace-create --name <名称> --mode builtin|sales --key <标识>
    member-set --member <成员> --action activate|disable --version <版本> --key <标识>
    goal-control --goal <目标> --action pause|resume|cancel --version <版本> --key <标识>
    submit --workspace <经营主体> --input <本机私有请求文件> --key <标识>

命令：
  setup             完成视图、插件、模型和工作区设置
  ask               在当前工作区提交问题
  inbox             查看审批、问题、失败和人工核对
  resume            恢复暂停或中断的执行
  doctor            检查 Host；指定工作区可检查 Agent 调度条件
  model             列出模型厂商、连接并为新任务选择模型
  plugin            查看、安装、更新、启用、停用或运行插件命令
  opc               管理经营台账与机会验证
  code              管理 Coding 任务
  skill             管理团队技能版本、评测、启用和回滚
  memory            审阅记忆提案与来源
  followup          显式启用、暂停和停止业务跟进
  goal              管理目标、计划和成果验收
  mcp               授权只读资料连接、发现和导入
  notification      标记本地通知已读或未读
  asset             上传受保护资料、查看提取内容与来源位置
  business          读取客户、订单、交付和复盘的版本资料
  backup            创建、校验或恢复本地加密备份

全局参数：
  --json            输出稳定 JSON
  --help            显示帮助

经营台账：
  mn opc business show --workspace <工作区 ID> --json
  mn opc business command --workspace <工作区 ID> --version <台账版本> --file <命令 JSON 文件> --json
  mn opc business command --workspace <工作区 ID> --version <台账版本> --input '<命令 JSON>'

资料与业务上下文：
  mn asset upload --workspace <工作区 ID> --file <资料路径> [--key <上传请求标识>] --json
  mn asset extract <资料 ID> --json
  mn business context <customer|service|quote|order|delivery|review> <对象 ID> --workspace <工作区 ID> --json

责任与文件交付：
  mn goal assignment <目标 ID> --workspace <工作区 ID>
  mn goal assign <目标 ID> --workspace <工作区 ID> --version <责任版本> --responsible <成员 ID> [--key <幂等键>]
  mn goal unassign <目标 ID> --workspace <工作区 ID> --version <责任版本> [--key <幂等键>]
  mn goal exports <目标 ID> --workspace <工作区 ID>
  mn goal export <目标 ID> --workspace <工作区 ID> --plan <计划 ID> --delivery-set <成果集 ID> --output-key <成果项> --output-digest <摘要> --format pdf|docx|xlsx [--key <幂等键>]
  mn goal export-save <目标 ID> --workspace <工作区 ID> --export <导出 ID> --output <新文件路径>
  mn notification read|unread <通知 ID> --workspace <工作区 ID> --version <通知版本> [--key <幂等键>]

MCP 只读连接：
  mn mcp list --workspace <工作区 ID>
  mn mcp requests --workspace <工作区 ID>
  mn mcp create --workspace <工作区 ID> --file <授权 JSON> [--key <幂等键>]
  mn mcp enable|disable <连接 ID> --workspace <工作区 ID> --version <连接版本> [--key <幂等键>]
  mn mcp rotate <连接 ID> --workspace <工作区 ID> --version <连接版本> --credential-file <凭据文件> [--key <幂等键>]
  mn mcp request <连接 ID> --workspace <工作区 ID> --version <连接版本> --file <读取请求 JSON> [--key <幂等键>]
  mn mcp show <读取请求 ID> --workspace <工作区 ID>

目标与验收：
  mn goal list --workspace <工作区 ID>
  mn goal templates --workspace <工作区 ID>
  mn goal show <目标 ID> --workspace <工作区 ID>
  mn goal nodes <目标 ID> --workspace <工作区 ID>
  mn goal create --workspace <工作区 ID> --file <目标 JSON 文件>
  mn goal plan <目标 ID> --workspace <工作区 ID> --version <目标版本> [--runner auto|builtin|codex-cli|claude-cli] [--strategy quality|balanced|cost] [--model <连接 ID>]
  mn goal plan <目标 ID> --workspace <工作区 ID> --version <目标版本> --team research-summary|business-proposal|code-delivery --model <连接 ID> [--key <幂等键>]
  mn goal start <目标 ID> --workspace <工作区 ID> --version <目标版本> --plan <计划 ID> --plan-digest <计划摘要>
  mn goal refresh <目标 ID> --workspace <工作区 ID> --version <目标版本>
  mn goal cancel <目标 ID> --workspace <工作区 ID> --version <目标版本>
  mn goal pause|resume <目标 ID> --workspace <工作区 ID> --version <目标版本> [--key <幂等键>]
  mn goal decide <目标 ID> --workspace <工作区 ID> --version <目标版本> --node <节点 ID> --decision continue|stop [--key <幂等键>]
  mn goal delivery-decide <目标 ID> --workspace <工作区 ID> --version <版本> --file <逐项决定 JSON> [--key <幂等键>]
  mn goal rework-preview <目标 ID> --workspace <工作区 ID> --version <版本> --decision <决定 ID> [--key <幂等键>]
  mn goal rework <目标 ID> --workspace <工作区 ID> --version <版本> --preview <预览 ID> --preview-digest <摘要> [--key <幂等键>]
  mn business candidate list|show [候选 ID] --workspace <工作区 ID>
  mn business candidate create --workspace <工作区 ID> --goal <目标 ID> --plan <计划 ID> --delivery-set <成果集 ID> --output <成果 key> --output-digest <摘要> --proposal <候选 key> [--key <幂等键>]
  mn business candidate decide <候选 ID> --workspace <工作区 ID> --version <候选版本> --business-version <台账版本> --candidate-digest <摘要> --preview-digest <摘要> --decision apply|reject [--key <幂等键>]
技能、记忆与跟进：
  mn skill list --workspace <工作区 ID> [--goal <新目标 ID>]
  mn skill show <技能 ID> --workspace <工作区 ID> [--skill-version <技能版本>]
  mn skill create <技能 ID> --workspace <工作区 ID> --version <技能流版本，首次为 0> --file <技能 JSON> [--key <幂等键>]
  mn skill evaluate <技能 ID> --workspace <工作区 ID> --skill-version <技能版本> --digest <摘要> --file <评测配置 JSON> [--key <幂等键>]
  mn skill report <技能 ID> --workspace <工作区 ID> --evaluation <评测 ID> --version <评测版本> --file <报告与证据引用 JSON> [--key <幂等键>]
  mn skill enable|rollback <技能 ID> --workspace <工作区 ID> --version <启用记录版本> --skill-version <技能版本> --digest <摘要> --evaluation <评测 ID> [--recommend] [--key <幂等键>]
  mn skill disable <技能 ID> --workspace <工作区 ID> --version <启用记录版本> [--key <幂等键>]
  mn goal plan <新目标 ID> --workspace <工作区 ID> --version <目标版本> --team <模板> --model <模型连接> --skill <技能 ID> --skill-version <版本> --skill-digest <摘要> [--key <幂等键>]
  mn memory list --workspace <工作区 ID> [--namespace <命名空间>]
  mn memory propose --workspace <工作区 ID> --file <记忆提案 JSON> [--key <幂等键>]
  mn memory accept|reject|delete <记忆 ID> --version <记忆版本> [--reason <删除原因>] [--key <幂等键>]
  mn followup list|show [跟进 ID] --workspace <工作区 ID>
  mn followup create --workspace <工作区 ID> --file <显式 enabled:true 的跟进 JSON> [--key <幂等键>]
  mn followup pause|resume|stop <跟进 ID> --workspace <工作区 ID> --version <版本> [--key <幂等键>]

  mn goal usage <目标 ID> --workspace <工作区 ID> --version <目标版本> --file <用量 JSON 文件>
  mn goal accept <目标 ID> --workspace <工作区 ID> --version <目标版本> --file <验收 JSON 文件>

备份示例：
  mn backup create state.mnbackup --verify
  mn backup check state.mnbackup
  mn backup restore state.mnbackup --destination restored-v2
  mn backup restore state.mnbackup --destination protected-v2 --upgrade-core-protection

签名插件：
  mn plugin catalog
  mn plugin install <插件 ID> --release <精确版本> --trust-process
  mn plugin update <插件 ID> --release <精确版本> --version <当前版本号> --trust-process
  mn plugin commands <插件 ID> --workspace <工作区 ID>
  mn plugin run <插件 ID> <命令> --workspace <工作区 ID> --version <对象版本号>
  --trust-process 确认插件拥有宿主进程权限；插件不是沙箱

Coding 仓库与任务：
  mn code repositories --workspace <工作区 ID>
  mn code repository --workspace <工作区 ID> --input /仓库绝对路径
  mn code task --workspace <工作区 ID> --repository <仓库名称或绝对路径> --input <任务描述>

模型与 Agent 检测：
  mn doctor --workspace <工作区 ID> --json
  mn doctor --fix
  mn model presets
  mn model list
  mn model select <连接 ID> --model <发现列表中的模型> --version <连接版本>

外部 Coding Runner：
  生产 Worker 只接受官方原生安装的 macOS Mach-O CLI，不支持 npm/shebang wrapper
  mn code runners --workspace <工作区 ID>
  mn code runner inspect claude-cli --workspace <工作区 ID> --path /绝对路径/claude
  mn code runner confirm claude-cli --workspace <工作区 ID> --path /绝对路径/claude --binary-version <人工核实版本> --sha256 <摘要> --version <配置版本>
  mn ask <问题> --workspace <工作区 ID>
  mn ask <问题> --workspace <工作区 ID> --opportunity <机会标题关键词>
  mn ask <Coding 任务> --workspace <工作区 ID> --thread <会话 ID> --runner claude-cli
  mn code reconcile <执行 ID> terminate
`;

export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
}

export interface CliDependencies {
  readonly io?: CliIo;
  readonly fetch?: typeof globalThis.fetch;
  readonly apiUrl?: string;
  readonly idempotencyKey?: () => string;
  readonly backup?: CliBackup;
  readonly stateRoot?: string;
  readonly now?: () => Date;
}

export interface CliBackup {
  create(fileName: string): Promise<LocalBackupCreateResult>;
  check(fileName: string): Promise<LocalBackupCheckResult>;
  restore(fileName: string, destinationName: string, options?: { readonly upgradeCoreProtection?: boolean }): Promise<LocalStateRestoreResult>;
}

interface ParsedArguments {
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
}

interface CliResult {
  readonly command: string;
  readonly data: unknown;
  readonly human: string;
}

type CliThread = Pick<
  Thread,
  "id" | "subject" | "pluginId" | "streamVersion" | "createdAt" | "updatedAt" | "archivedAt" | "resourceRef"
>;

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

class CliReportedError extends Error {
  constructor(readonly detail: ApiErrorV2, readonly status: number) {
    super(detail.message);
    this.name = "CliReportedError";
  }
}

class ApiRequestError extends CliReportedError {}

class CliCommandError extends CliReportedError {}

class ApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchImplementation: typeof globalThis.fetch,
    private readonly nextIdempotencyKey: () => string,
  ) {}

  async get<K extends JsonApiOperationIdV2>(path: ApiPath<K>): Promise<ApiOutputsV2[K]> {
    return this.request(path, { method: "GET" });
  }

  async exportContent(assetId: string, byteLength: number): Promise<Buffer> {
    const response=await this.fetchImplementation(`${this.baseUrl}${apiPath("downloadAsset",{assetId})}`,{method:"GET"});
    if(!response.ok) throw new ApiRequestError({code:"EXPORT_DOWNLOAD_DENIED",message:`成果下载失败（${response.status}）`,action:"核对来源权限后重试",fieldIssues:[],traceId:response.headers.get("X-Trace-Id")??"unknown",retryable:response.status>=500},response.status);
    return readExportBytes(response,byteLength);
  }
  async readiness(): Promise<ApiOutputsV2["getReadiness"]> {
    return this.request(apiPath("getReadiness", { }), { method: "GET" }, new Set([503]));
  }

  async mutate<K extends JsonApiOperationIdV2>(path: ApiPath<K>, body: unknown, method: "POST" | "PUT" | "PATCH" | "DELETE" = "POST", requestKey?: string): Promise<ApiOutputsV2[K]> {
    return this.request(path, {
      method,
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": requestKey ?? this.nextIdempotencyKey(),
      },
      body: JSON.stringify(body),
    });
  }

  async request<K extends JsonApiOperationIdV2>(path: ApiPath<K>, init: RequestInit, acceptedDataStatuses: ReadonlySet<number> = new Set()): Promise<ApiOutputsV2[K]> {
    const response = await this.fetchImplementation(`${this.baseUrl}${path}`, init);
    let value: unknown;
    try {
      value = response.status === 204 ? undefined : await response.json();
    } catch {
      value = undefined;
    }
    if (!response.ok && !(acceptedDataStatuses.has(response.status) && hasData(value))) {
      const fallback: ApiErrorV2 = {
        code: "HTTP_ERROR", message: `请求失败（${response.status}）`, action: "运行 mn doctor",
        fieldIssues: [], traceId: response.headers.get("X-Trace-Id") ?? "unknown", retryable: response.status >= 500,
      };
      throw new ApiRequestError(isApiError(value) ? value : fallback, response.status);
    }
    const operationId = matchApiOperation(init.method ?? "GET", new URL(path, this.baseUrl).pathname);
    if (!operationId) throw new CliUsageError("未知 API 操作");
    try { return parseApiResponse(operationId as K, value); }
    catch {
      throw new ApiRequestError({
        code: "RESPONSE_CONTRACT_INVALID", message: "Host 响应不符合公共契约",
        action: "确认 CLI 与 Host 均为同一 0.2 版本后重试", fieldIssues: [],
        traceId: response.headers.get("X-Trace-Id") ?? "unknown", retryable: false,
      }, response.status);
    }
  }
}

function isApiError(value: unknown): value is ApiErrorV2 {
  return typeof value === "object" && value !== null
    && "code" in value && typeof value.code === "string"
    && "message" in value && typeof value.message === "string"
    && "action" in value && typeof value.action === "string"
    && "fieldIssues" in value && Array.isArray(value.fieldIssues)
    && value.fieldIssues.every((issue) => typeof issue === "object" && issue !== null
      && "field" in issue && typeof issue.field === "string"
      && "message" in issue && typeof issue.message === "string")
    && "traceId" in value && typeof value.traceId === "string"
    && "retryable" in value && typeof value.retryable === "boolean";
}

function hasData(value: unknown): value is { readonly data: unknown } {
  return typeof value === "object" && value !== null && "data" in value;
}

function parseArguments(arguments_: readonly string[]): ParsedArguments {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  const booleanFlags = new Set(["json", "help", "fix", "verify", "trust-process"]);
  for (let index = 0; index < arguments_.length; index += 1) {
    const value = arguments_[index]!;
    if (!value.startsWith("--")) {
      positional.push(value);
      continue;
    }
    const equals = value.indexOf("=");
    if (equals > 2) {
      flags.set(value.slice(2, equals), value.slice(equals + 1));
      continue;
    }
    const name = value.slice(2);
    if (booleanFlags.has(name)) {
      flags.set(name, true);
      continue;
    }
    const next = arguments_[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(name, next);
      index += 1;
    } else {
      flags.set(name, true);
    }
  }
  return { positional, flags };
}

function assertAllowedFlags(parsed: ParsedArguments, allowed: readonly string[]): void {
  const accepted = new Set([...allowed, "json", "help"]);
  for (const name of parsed.flags.keys()) {
    if (!accepted.has(name)) throw new CliUsageError(`不支持的参数：--${name}`);
  }
}

function flag(parsed: ParsedArguments, name: string, required = false): string | undefined {
  const value = parsed.flags.get(name);
  if (typeof value === "string" && value.trim()) return value;
  if (required) throw new CliUsageError(`缺少参数：--${name}`);
  return undefined;
}

function integerFlag(parsed: ParsedArguments, name: string, fallback: number): number {
  const raw = flag(parsed, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new CliUsageError(`--${name} 必须是非负整数`);
  return value;
}

function reconciliationVersions(
  value: unknown,
  executionId: string,
): { readonly expectedStreamVersion: number; readonly expectedCodingStreamVersion: number } {
  const detail = typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : undefined;
  const coreVersion = detail?.expectedStreamVersion;
  const codingVersion = detail?.expectedCodingStreamVersion;
  if (!detail || detail.executionId !== executionId
    || detail.status !== "needs_reconciliation"
    || typeof coreVersion !== "number" || !Number.isSafeInteger(coreVersion) || coreVersion < 1
    || typeof codingVersion !== "number" || !Number.isSafeInteger(codingVersion) || codingVersion < 1) {
    throw new CliUsageError("Host 未返回有效的人工核对版本，请刷新收件箱");
  }
  return {
    expectedStreamVersion: coreVersion,
    expectedCodingStreamVersion: codingVersion,
  };
}

const MATERIAL_TYPES: Readonly<Record<string, string>> = {
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json", ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
async function assetCommand(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  const action = parsed.positional[0];
  if (action === "extract") {
    assertAllowedFlags(parsed, []);
    const assetId = parsed.positional[1];
    if (!assetId || parsed.positional.length !== 2) throw new CliUsageError("用法：mn asset extract <资料 ID>");
    const data = await api.get(apiPath("getAssetExtraction", { assetId }));
    return { command: "asset extract", data, human: JSON.stringify(data, null, 2) };
  }
  if (action !== "upload" || parsed.positional.length !== 1) throw new CliUsageError("asset 支持 upload 或 extract");
  assertAllowedFlags(parsed, ["workspace", "file", "key"]);
  const workspaceId = flag(parsed, "workspace", true)!;
  const file = flag(parsed, "file", true)!;
  const requestKey = flag(parsed, "key", parsed.flags.has("key"));
  if (requestKey && /[\r\n]/u.test(requestKey)) throw new CliUsageError("--key 不能包含换行");
  const mediaType = MATERIAL_TYPES[extname(file).toLowerCase()];
  if (!mediaType) throw new CliUsageError("资料支持 TXT、Markdown、CSV、JSON、PDF、DOCX 和 XLSX");
  const handle = await open(resolve(file), "r").catch(() => { throw new CliUsageError("无法读取资料文件，请检查路径和读取权限"); });
  let content: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new CliUsageError("资料路径必须指向文件");
    if (info.size > 20 * 1024 * 1024) throw new CliUsageError("资料超过 20 MB，请拆分或摘录相关内容");
    content = await handle.readFile();
    if (content.byteLength > 20 * 1024 * 1024) throw new CliUsageError("资料超过 20 MB，请拆分或摘录相关内容");
  } finally { await handle.close(); }
  const [asset] = await api.mutate(apiPath("createAssets", {}), { workspaceId, expectedStreamVersion: 0,
    attachments: [{ fileName: basename(file), mediaType, contentBase64: content.toString("base64"), protected: true }] }, "POST", requestKey);
  if (!asset) throw new CliUsageError("Host 未返回已保存资料，请使用相同 --key 核对上传结果");
  const data = { asset, sourceRef: { namespace: "asset", resourceId: asset.id, streamVersion: asset.streamVersion, digest: asset.digest } };
  return { command: "asset upload", data, human: JSON.stringify(data, null, 2) };
}
async function businessContext(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  if (parsed.positional[0] === "candidate") return businessCandidate(parsed, api);
  assertAllowedFlags(parsed, ["workspace", "version", "digest"]);
  const [action, kind, resourceId] = parsed.positional;
  if (action !== "context" || !kind || !["customer", "service", "quote", "order", "delivery", "review"].includes(kind) || !resourceId || parsed.positional.length !== 3) {
    throw new CliUsageError("用法：mn business context <customer|service|quote|order|delivery|review> <对象 ID> --workspace <工作区 ID>");
  }
  const version=flag(parsed,"version"),digest=flag(parsed,"digest");
  if(Boolean(version)!==Boolean(digest))throw new CliUsageError("历史业务资料必须同时指定 --version 和 --digest");
  const data = await api.get(apiPath("getBusinessContext", { workspaceId: flag(parsed, "workspace", true)!, kind, resourceId }, version ? {version:integerFlag(parsed,"version",0),digest:digest!} : {}));
  return { command: "business context", data, human: JSON.stringify(data, null, 2) };
}

async function businessCandidate(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
 const action=parsed.positional[1]??"list",candidateId=parsed.positional[2],workspaceId=flag(parsed,"workspace",true)!;
 let data:unknown;
 if(action==="list"||action==="show") { assertAllowedFlags(parsed,["workspace"]);if(action==="show"&&!candidateId)throw new CliUsageError("缺少候选 ID");data=action==="list"?await api.get(apiPath("listOpcBusinessCandidates",{},{workspaceId})):await api.get(apiPath("getOpcBusinessCandidate",{candidateId:candidateId!},{workspaceId})); }
 else if(action==="create") {assertAllowedFlags(parsed,["workspace","goal","plan","delivery-set","output","output-digest","proposal","key"]);data=await api.mutate(apiPath("createOpcBusinessCandidate",{}),{workspaceId,expectedStreamVersion:0,origin:{goalId:flag(parsed,"goal",true)!,planRevisionId:flag(parsed,"plan",true)!,deliverySetId:flag(parsed,"delivery-set",true)!,outputKey:flag(parsed,"output",true)!,outputDigest:flag(parsed,"output-digest",true)!},proposalKey:flag(parsed,"proposal",true)!},"POST",flag(parsed,"key"));}
 else if(action==="decide") {assertAllowedFlags(parsed,["workspace","version","business-version","candidate-digest","preview-digest","decision","key"]);if(!candidateId)throw new CliUsageError("缺少候选 ID");const decision=flag(parsed,"decision",true)!;if(!["apply","reject"].includes(decision))throw new CliUsageError("--decision 只能是 apply 或 reject");flag(parsed,"version",true);flag(parsed,"business-version",true);const version=integerFlag(parsed,"version",0);if(version<1)throw new CliUsageError("--version 必须为正整数");data=await api.mutate(apiPath("decideOpcBusinessCandidate",{candidateId}),{workspaceId,expectedStreamVersion:version,expectedBusinessStreamVersion:integerFlag(parsed,"business-version",0),candidateDigest:flag(parsed,"candidate-digest",true)!,previewDigest:flag(parsed,"preview-digest",true)!,decision},"POST",flag(parsed,"key"));}
 else throw new CliUsageError("business candidate 支持 list、show、create、decide");
 return {command:`business candidate ${action}`,data,human:JSON.stringify(data,null,2)};
}

async function goalDeliveryCommand(parsed:ParsedArguments,api:ApiClient):Promise<CliResult>{
 const action=parsed.positional[0]!,goalId=parsed.positional[1],workspaceId=flag(parsed,"workspace",true)!;
 if(!goalId)throw new CliUsageError("缺少目标 ID");let data:unknown;
 if(action==="assignment"||action==="exports"){assertAllowedFlags(parsed,["workspace"]);data=action==="assignment"?await api.get(apiPath("getGoalAssignment",{goalId},{workspaceId})):await api.get(apiPath("listGoalExports",{goalId},{workspaceId}));}
 else if(action==="assign"||action==="unassign"){assertAllowedFlags(parsed,["workspace","version","responsible","key"]);flag(parsed,"version",true);const version=integerFlag(parsed,"version",0);if(version<0)throw new CliUsageError("责任版本不能为负数");if(action==="unassign"&&parsed.flags.has("responsible"))throw new CliUsageError("取消分配不能指定负责人");data=await api.mutate(apiPath("setGoalAssignment",{goalId}),{workspaceId,expectedStreamVersion:version,responsiblePrincipalId:action==="assign"?flag(parsed,"responsible",true)!:null},"PUT",flag(parsed,"key"));}
 else if(action==="export"){assertAllowedFlags(parsed,["workspace","plan","delivery-set","output-key","output-digest","format","key"]);const format=flag(parsed,"format",true)!;if(!["pdf","docx","xlsx"].includes(format))throw new CliUsageError("导出格式只能是 pdf、docx 或 xlsx");data=await api.mutate(apiPath("createGoalExport",{goalId}),{workspaceId,expectedStreamVersion:0,planRevisionId:flag(parsed,"plan",true)!,deliverySetId:flag(parsed,"delivery-set",true)!,outputKey:flag(parsed,"output-key",true)!,outputDigest:flag(parsed,"output-digest",true)!,format},"POST",flag(parsed,"key"));}
 else{assertAllowedFlags(parsed,["workspace","export","output"]);const output=flag(parsed,"output",true)!,record=await api.get(apiPath("getGoalExport",{goalId,exportId:flag(parsed,"export",true)!},{workspaceId}));const bytes=await api.exportContent(record.assetRef.resourceId,record.byteLength);await saveExportFile(record,bytes,output);data={exportId:record.id,saved:true,fileName:basename(output),byteLength:record.byteLength,contentSha256:record.contentSha256};}
 return{command:`goal ${action}`,data,human:JSON.stringify(data,null,2)};
}
async function notificationCommand(parsed:ParsedArguments,api:ApiClient):Promise<CliResult>{
 assertAllowedFlags(parsed,["workspace","version","key"]);const action=parsed.positional[0],notificationId=parsed.positional[1];if(!notificationId||!action||!["read","unread"].includes(action))throw new CliUsageError("notification 支持 read、unread，必须指定通知 ID");flag(parsed,"version",true);const version=integerFlag(parsed,"version",0);if(version<0)throw new CliUsageError("通知版本不能为负数");const data=await api.mutate(apiPath("commandNotification",{notificationId}),{workspaceId:flag(parsed,"workspace",true)!,expectedStreamVersion:version,command:action==="read"?"mark_read":"mark_unread"},"POST",flag(parsed,"key"));return{command:`notification ${action}`,data,human:JSON.stringify(data,null,2)};
}
async function mcpCommand(parsed:ParsedArguments,api:ApiClient):Promise<CliResult>{
 const action=parsed.positional[0]??"list",workspaceId=flag(parsed,"workspace",true)!,id=parsed.positional[1];let data:unknown;
 if(action==="list"||action==="requests"){assertAllowedFlags(parsed,["workspace"]);data=await api.get(apiPath(action==="list"?"listMcpConnections":"listMcpRequests",{workspaceId}));}
 else if(action==="show"){assertAllowedFlags(parsed,["workspace"]);if(!id)throw new CliUsageError("缺少读取请求 ID");data=await api.get(apiPath("getMcpRequest",{workspaceId,requestId:id}));}
 else if(action==="create"){assertAllowedFlags(parsed,["workspace","file","key"]);data=await api.mutate(apiPath("createMcpConnection",{workspaceId}),{...await goalFile(parsed),expectedStreamVersion:0},"POST",flag(parsed,"key"));}
 else {if(!id)throw new CliUsageError("缺少 MCP 连接 ID");flag(parsed,"version",true);const expectedStreamVersion=integerFlag(parsed,"version",0);if(expectedStreamVersion<1)throw new CliUsageError("连接版本必须为正整数");
  if(action==="request"){assertAllowedFlags(parsed,["workspace","version","file","key"]);data=await api.mutate(apiPath("createMcpRequest",{workspaceId,connectionId:id}),{...await goalFile(parsed),expectedStreamVersion},"POST",flag(parsed,"key"));}
  else if(["enable","disable","rotate"].includes(action)){assertAllowedFlags(parsed,["workspace","version","credential-file","key"]);if(action!=="rotate"&&parsed.flags.has("credential-file"))throw new CliUsageError("只有更新凭据使用 --credential-file");const bearerToken=action==="rotate"?(await readFile(flag(parsed,"credential-file",true)!,"utf8")).trim():undefined;if(action==="rotate"&&(!bearerToken||bearerToken.length>16384))throw new CliUsageError("凭据文件为空或过大");data=await api.mutate(apiPath("commandMcpConnection",{workspaceId,connectionId:id}),{expectedStreamVersion,command:action==="rotate"?"rotate_credential":action,...(bearerToken?{bearerToken}:{})},"POST",flag(parsed,"key"));}
  else throw new CliUsageError("mcp 支持 list、requests、create、enable、disable、rotate、request、show");
 }
 return{command:`mcp ${action}`,data,human:JSON.stringify(data,null,2)};
}

async function goal(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  const action = parsed.positional[0] ?? "list";
  const command = `goal ${action}`;
  if (["assignment","assign","unassign","exports","export","export-save"].includes(action)) return goalDeliveryCommand(parsed,api);
  if (action === "templates") {
    assertAllowedFlags(parsed, ["workspace"]);
    const data = await api.get(apiPath("listTeamTemplates", { workspaceId: flag(parsed, "workspace", true)! }));
    return { command, data, human: JSON.stringify(data, null, 2) };
  }
  if (action === "list") {
    assertAllowedFlags(parsed, ["workspace"]);
    const data = await api.get(apiPath("listGoals", { workspaceId: flag(parsed, "workspace", true)! }));
    return { command, data, human: data.length ? data.map(item => `${item.id} · ${item.objective} · ${item.status}`).join("\n") : "当前工作区没有目标" };
  }
  if (action === "create") {
    assertAllowedFlags(parsed, ["workspace", "file"]);
    const data = await api.mutate(apiPath("createGoal", { workspaceId: flag(parsed, "workspace", true)! }), await goalFile(parsed));
    return { command, data, human: `已创建目标：${data.goal.id}` };
  }
  if (!["show", "nodes", "plan", "start", "refresh", "cancel", "pause", "resume", "decide", "accept", "usage", "delivery-decide", "rework-preview", "rework"].includes(action)) throw new CliUsageError("goal 支持 list、templates、show、nodes、create、plan、start、refresh、pause、resume、cancel、decide、accept、usage、delivery-decide、rework-preview、rework");
  const goalId = parsed.positional[1];
  if (!goalId) throw new CliUsageError("缺少目标 ID");
  if (action === "show" || action === "nodes") {
    assertAllowedFlags(parsed, ["workspace"]);
    const data = await api.get(apiPath(action === "show" ? "getGoal" : "getGoalNodes", { goalId }, { workspaceId: flag(parsed, "workspace", true)! }));
    return { command, data, human: JSON.stringify(data, null, 2) };
  }
  flag(parsed, "version", true);
  const expectedStreamVersion = integerFlag(parsed, "version", 0);
  if (expectedStreamVersion < 1) throw new CliUsageError("--version 必须为正整数");
  const workspaceId = flag(parsed, "workspace", true)!;
  const base = { workspaceId, expectedStreamVersion };
  if (action === "plan") {
    assertAllowedFlags(parsed, ["workspace", "version", "model", "runner", "strategy", "value", "time-cost", "team", "key", "skill", "skill-version", "skill-digest"]);
    const templateId = flag(parsed, "team");
    const skillId = flag(parsed, "skill");
    if (["skill", "skill-version", "skill-digest"].some(name => parsed.flags.has(name)) && (!templateId || !skillId || !flag(parsed, "skill-version") || !flag(parsed, "skill-digest"))) throw new CliUsageError("技能试用必须同时指定团队模板、技能 ID、版本和摘要，并用于新目标");
    if (templateId) {
      if (!["research-summary", "business-proposal", "code-delivery"].includes(templateId)) throw new CliUsageError("--team 只能是 research-summary、business-proposal 或 code-delivery");
      if (["runner", "strategy", "value", "time-cost"].some(name => flag(parsed, name) !== undefined)) throw new CliUsageError("团队使用固定流程和内置模型，不能同时指定单 Agent 调度参数");
      const data = await api.mutate(apiPath("proposeGoalPlan", { goalId }), { ...base, kind: "team-v1", templateId,
        templateVersion: "1", modelBindingId: flag(parsed, "model", true)!, ...(skillId ? { skillRef: { id: skillId, version: flag(parsed, "skill-version", true)!, digest: flag(parsed, "skill-digest", true)! } } : {}) }, "POST", flag(parsed, "key"));
      return { command, data, human: JSON.stringify(data, null, 2) };
    }
    const runnerId = flag(parsed, "runner") ?? (flag(parsed, "model") ? "builtin" : "auto");
    const strategy = flag(parsed, "strategy") ?? "quality";
    if (!["auto", "builtin", "codex-cli", "claude-cli"].includes(runnerId) || !["quality", "balanced", "cost"].includes(strategy)) throw new CliUsageError("runner 或 strategy 无效");
    const model = flag(parsed, "model"), value = flag(parsed, "value"), timeCost = flag(parsed, "time-cost");
    const data = await api.mutate(apiPath("proposeGoalPlan", { goalId }), { ...base, scheduling: { runnerId, strategy,
      ...(model ? { modelBindingId: model } : {}), ...(value ? { expectedValueMinorUnits: value } : {}), ...(timeCost ? { timeCostMinorUnitsPerHour: timeCost } : {}) } }, "POST", flag(parsed, "key"));
    return { command, data, human: JSON.stringify(data, null, 2) };
  }
  if (action === "delivery-decide") {
    assertAllowedFlags(parsed,["workspace","version","file","key"]);
    const data=await api.mutate(apiPath("decideGoalDelivery",{goalId}),{...await goalFile(parsed),...base},"POST",flag(parsed,"key"));
    return {command,data,human:JSON.stringify(data,null,2)};
  }
  if (action === "rework-preview") {
    assertAllowedFlags(parsed,["workspace","version","decision","key"]);
    const data=await api.mutate(apiPath("previewGoalRework",{goalId}),{...base,decisionId:flag(parsed,"decision",true)!},"POST",flag(parsed,"key"));
    return {command,data,human:JSON.stringify(data,null,2)};
  }
  if (action === "rework") {
    assertAllowedFlags(parsed,["workspace","version","preview","preview-digest","key"]);
    const data=await api.mutate(apiPath("reworkGoal",{goalId}),{...base,previewId:flag(parsed,"preview",true)!,previewDigest:flag(parsed,"preview-digest",true)!},"POST",flag(parsed,"key"));
    return {command,data,human:JSON.stringify(data,null,2)};
  }
  if (action === "usage") {
    assertAllowedFlags(parsed, ["workspace", "version", "file"]);
    const data = await api.mutate(apiPath("commandGoal", { goalId }), { ...await goalFile(parsed), ...base, command: "record_external_usage" });
    return { command, data, human: `目标状态：${data.goal.status}` };
  }
  if (action === "accept") {
    assertAllowedFlags(parsed, ["workspace", "version", "file"]);
    const data = await api.mutate(apiPath("acceptGoalDelivery", { goalId }), { ...await goalFile(parsed), ...base });
    return { command, data, human: `目标状态：${data.goal.status}` };
  }
  assertAllowedFlags(parsed, action === "start" ? ["workspace", "version", "plan", "plan-digest", "key"] : action === "decide" ? ["workspace", "version", "node", "decision", "key"] : ["workspace", "version", "key"]);
  const decision = action === "decide" ? flag(parsed, "decision", true)! : undefined;
  if (decision && !["continue", "stop"].includes(decision)) throw new CliUsageError("--decision 只能是 continue 或 stop");
  const data = await api.mutate(apiPath("commandGoal", { goalId }), { ...base, command: action,
    ...(action === "start" ? { planRevisionId: flag(parsed, "plan", true)!, planDigest: flag(parsed, "plan-digest", true)! } : {}),
    ...(action === "decide" ? { nodeId: flag(parsed, "node", true)!, decision } : {}),
  }, "POST", flag(parsed, "key"));
  return { command, data, human: `目标状态：${data.goal.status}` };
}

async function reuseCommand(group: "skill" | "memory" | "followup", parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  const action = parsed.positional[0] ?? "list", command = `${group} ${action}`;
  const finish = (data: unknown): CliResult => ({ command, data, human: JSON.stringify(data, null, 2) });
  const id = parsed.positional[1], key = flag(parsed, "key");
  if (group === "memory") {
    if (action === "list") { assertAllowedFlags(parsed, ["workspace", "namespace"]); return finish(await api.get(apiPath("listMemories", {}, { workspaceId: flag(parsed, "workspace", true)!, ...(flag(parsed, "namespace") ? { namespace: flag(parsed, "namespace")! } : {}) }))); }
    if (action === "propose") { assertAllowedFlags(parsed, ["workspace", "file", "key"]); return finish(await api.mutate(apiPath("proposeMemory", {}), { ...await goalFile(parsed), workspaceId: flag(parsed, "workspace", true)! }, "POST", key)); }
    if (!id || !["accept", "reject", "delete"].includes(action)) throw new CliUsageError("memory 支持 list、propose、accept、reject、delete；修改来源需创建新提案");
    assertAllowedFlags(parsed, action === "delete" ? ["version", "reason", "key"] : ["version", "key"]); flag(parsed, "version", true);
    const expectedStreamVersion = integerFlag(parsed, "version", 1);
    return finish(action === "delete" ? await api.mutate(apiPath("deleteMemory", { memoryId: id }), { expectedStreamVersion, reason: flag(parsed, "reason", true)! }, "DELETE", key)
      : await api.mutate(apiPath("decideMemory", { memoryId: id }), { expectedStreamVersion, decision: action }, "POST", key));
  }
  const workspaceId = flag(parsed, "workspace", true)!;
  if (group === "followup") {
    if (action === "list") { assertAllowedFlags(parsed, ["workspace"]); return finish(await api.get(apiPath("listFollowups", { workspaceId }))); }
    if (action === "create") { assertAllowedFlags(parsed, ["workspace", "file", "key"]); const input = await goalFile(parsed); if (input.enabled !== true) throw new CliUsageError("跟进必须在文件中明确 enabled:true，并给出独立周期额度和有效期"); return finish(await api.mutate(apiPath("createFollowup", { workspaceId }), { ...input, expectedStreamVersion: 0 }, "POST", key)); }
    if (!id) throw new CliUsageError("缺少跟进 ID");
    if (action === "show") { assertAllowedFlags(parsed, ["workspace"]); return finish(await api.get(apiPath("getFollowup", { workspaceId, policyId: id }))); }
    if (!["pause", "resume", "stop"].includes(action)) throw new CliUsageError("followup 支持 list、show、create、pause、resume、stop");
    assertAllowedFlags(parsed, ["workspace", "version", "key"]); flag(parsed, "version", true);
    return finish(await api.mutate(apiPath("commandFollowup", { workspaceId, policyId: id }), { expectedStreamVersion: integerFlag(parsed, "version", 1), command: action }, "POST", key));
  }
  if (action === "list") { assertAllowedFlags(parsed, ["workspace", "goal"]); return finish(await api.get(apiPath("listTeamSkills", { workspaceId }, flag(parsed, "goal") ? { goalId: flag(parsed, "goal")! } : {}))); }
  if (!id) throw new CliUsageError("缺少技能 ID");
  if (action === "show") { assertAllowedFlags(parsed, ["workspace", "skill-version"]); return finish(await api.get(apiPath("getTeamSkill", { workspaceId, skillId: id }, flag(parsed, "skill-version") ? { version: flag(parsed, "skill-version")! } : {}))); }
  if (action === "create") { assertAllowedFlags(parsed, ["workspace", "version", "file", "key"]); flag(parsed, "version", true); return finish(await api.mutate(apiPath("createTeamSkillVersion", { workspaceId }), { ...await goalFile(parsed), skillId: id, expectedStreamVersion: integerFlag(parsed, "version", 0) }, "POST", key)); }
  if (action === "report") { assertAllowedFlags(parsed, ["workspace", "version", "file", "evaluation", "key"]); flag(parsed, "version", true); return finish(await api.mutate(apiPath("submitTeamSkillEvaluation", { workspaceId, skillId: id, evaluationId: flag(parsed, "evaluation", true)! }), { ...await goalFile(parsed), expectedStreamVersion: integerFlag(parsed, "version", 1) }, "POST", key)); }
  if (action === "evaluate") { assertAllowedFlags(parsed, ["workspace", "skill-version", "digest", "file", "key"]); return finish(await api.mutate(apiPath("registerTeamSkillEvaluation", { workspaceId, skillId: id }), { ...await goalFile(parsed), expectedStreamVersion: 0, skillRef: { id, version: flag(parsed, "skill-version", true)!, digest: flag(parsed, "digest", true)! } }, "POST", key)); }
  if (!["enable", "rollback", "disable"].includes(action)) throw new CliUsageError("skill 支持 list、show、create、evaluate、report、enable、rollback、disable");
  assertAllowedFlags(parsed, action === "disable" ? ["workspace", "version", "key"] : ["workspace", "version", "skill-version", "digest", "evaluation", "recommend", "key"]); flag(parsed, "version", true);
  if (parsed.flags.has("recommend") && parsed.flags.get("recommend") !== true) throw new CliUsageError("--recommend 是明确启用自动推荐的开关，不接受参数；不启用时省略该开关");
  return finish(await api.mutate(apiPath("commandTeamSkill", { workspaceId, skillId: id }), { expectedStreamVersion: integerFlag(parsed, "version", 0), command: action,
    ...(action === "disable" ? {} : { skillRef: { id, version: flag(parsed, "skill-version", true)!, digest: flag(parsed, "digest", true)! }, evaluationId: flag(parsed, "evaluation", true)!, recommendationEnabled: parsed.flags.has("recommend") }) }, "POST", key));
}

async function goalFile(parsed: ParsedArguments): Promise<Record<string, unknown>> {
  const path = flag(parsed, "file", true)!;
  let input: unknown;
  try {
    const content = await readFile(path, "utf8");
    if (Buffer.byteLength(content) > 128 * 1024) throw new Error("oversized input");
    input = JSON.parse(content);
  } catch { throw new CliUsageError("无法读取目标 JSON 文件；文件必须为有效 JSON，且不超过 128 KiB"); }
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new CliUsageError("目标 JSON 文件必须包含一个对象");
  return input as Record<string, unknown>;
}

async function setup(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  assertAllowedFlags(parsed, ["view", "plugins", "provider", "key", "workspace", "first"]);
  const view = flag(parsed, "view") ?? "business";
  if (view !== "business" && view !== "professional") throw new CliUsageError("--view 只能是 business 或 professional");
  const pluginIds = [...new Set(
    (flag(parsed, "plugins") ?? "opc,coding").split(",").map((item) => item.trim()).filter(Boolean),
  )];
  if (pluginIds.length === 0) throw new CliUsageError("--plugins 至少包含 opc 或 coding");
  if (pluginIds.some((plugin) => plugin !== "opc" && plugin !== "coding")) {
    throw new CliUsageError("--plugins 只能包含 opc 和 coding");
  }
  const workspaceName = (flag(parsed, "workspace") ?? "我的工作区").trim();
  const provider = flag(parsed, "provider")?.trim();
  const apiKey = flag(parsed, "key")?.trim();
  if ((provider && !apiKey) || (!provider && apiKey)) {
    throw new CliUsageError("连接模型时必须同时提供 --provider 和 --key");
  }
  const first = flag(parsed, "first")?.trim();
  const setupResult = await api.mutate(apiPath("setup", { }), {});
  let modelConnection: unknown;
  if (provider && apiKey) {
    const connection = await api.mutate(apiPath("createModelConnection", { }), {
      presetId: provider, apiKey, displayName: provider,
    }) as { id?: string; streamVersion?: number };
    if (!connection.id) throw new CliUsageError("Host 未返回模型连接 ID");
    modelConnection = await api.mutate(apiPath("probeModelConnection", { connectionId: connection.id }), {
      expectedStreamVersion: connection.streamVersion ?? 1,
    });
  }
  const workspace = await api.mutate(apiPath("createWorkspace", { }), { name: workspaceName, viewMode: view, pluginIds }) as { id?: string };
  let firstObject: unknown;
  let sample: unknown;
  if (first) {
    if (!workspace.id) throw new CliUsageError("Host 未返回工作区 ID");
    const primaryPlugin = pluginIds[0]!;
    firstObject = await api.mutate(apiPath(primaryPlugin === "opc" ? "createOpcOpportunity" : "createCodingRepository", {}), {
      workspaceId: workspace.id,
      expectedStreamVersion: 0,
      input: first,
    });
    sample = await api.mutate(apiPath(primaryPlugin === "opc" ? "runOpcReadOnlySample" : "runCodingReadOnlySample", {}), {
      workspaceId: workspace.id,
      expectedStreamVersion: 0,
    });
  }
  return {
    command: "setup",
    data: {
      setup: setupResult,
      workspace,
      ...(modelConnection ? { modelConnection } : {}),
      ...(firstObject ? { firstObject } : {}),
      ...(sample ? { sample } : {}),
    },
    human: `设置完成：${workspaceName}`,
  };
}

async function ask(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  assertAllowedFlags(parsed, ["workspace", "thread", "opportunity", "version", "runner"]);
  const message = parsed.positional.join(" ").trim();
  if (!message) throw new CliUsageError("请提供要提交的内容");
  const workspaceId = flag(parsed, "workspace", true)!;
  const explicitThreadId = flag(parsed, "thread");
  const opportunity = flag(parsed, "opportunity")?.trim();
  if (explicitThreadId && opportunity) {
    throw new CliUsageError("--thread 和 --opportunity 不能同时使用");
  }
  const runnerId = flag(parsed, "runner");
  if (runnerId !== undefined
    && runnerId !== "builtin" && runnerId !== "claude-cli" && runnerId !== "codex-cli") {
    throw new CliUsageError("--runner 只能是 builtin、claude-cli 或 codex-cli");
  }
  if (opportunity && runnerId) {
    throw new CliUsageError("机会会话不接受 --runner");
  }
  const selected = explicitThreadId
    ? { id: explicitThreadId, streamVersion: integerFlag(parsed, "version", 1) }
    : await resolveAskThread(api, workspaceId, opportunity, runnerId ? "coding" : undefined);
  const data = await api.mutate(
    apiPath("createTurn", { workspaceId: workspaceId, threadId: selected.id }),
    {
      expectedStreamVersion: flag(parsed, "version") === undefined
        ? selected.streamVersion
        : integerFlag(parsed, "version", selected.streamVersion),
      message,
      ...(runnerId ? { runnerId } : {}),
    },
  );
  return {
    command: "ask",
    data,
    human: "subject" in selected
      ? `已提交到 ${selected.subject}，结果会进入当前会话和成果页`
      : "已提交，结果会进入当前会话和成果页",
  };
}

async function resolveAskThread(
  api: ApiClient,
  workspaceId: string,
  opportunity: string | undefined,
  pluginId: "coding" | undefined,
): Promise<CliThread> {
  const threads = parseThreads(await api.get(
    apiPath("listThreads", { workspaceId: workspaceId }),
  )).filter((thread) => thread.archivedAt === undefined);
  let candidates: readonly CliThread[];
  if (opportunity) {
    const keyword = opportunity.toLocaleLowerCase("zh-CN");
    const opcThreads = threads.filter((thread) =>
      thread.pluginId === "opc"
      && thread.resourceRef?.namespace === "opc.opportunity");
    const exact = opcThreads.filter((thread) => thread.subject.toLocaleLowerCase("zh-CN") === keyword);
    candidates = exact.length > 0
      ? exact
      : opcThreads.filter((thread) => thread.subject.toLocaleLowerCase("zh-CN").includes(keyword));
    if (candidates.length > 1) {
      throw new CliUsageError(`匹配到多个机会：${candidates.map((thread) => thread.subject).join("、")}。请提供更完整的标题`);
    }
    if (candidates.length === 0) {
      throw new CliUsageError(`未找到标题包含 ${opportunity} 的机会`);
    }
  } else {
    const eligibleThreads = pluginId
      ? threads.filter((thread) => thread.pluginId === pluginId)
      : threads;
    const resourceThreads = eligibleThreads.filter((thread) =>
      thread.resourceRef?.namespace === "opc.opportunity"
      || thread.resourceRef?.namespace === "coding.task");
    candidates = resourceThreads.length > 0 ? resourceThreads : eligibleThreads;
    if (candidates.length === 0) {
      throw new CliUsageError(pluginId === "coding"
        ? "工作区还没有 Coding 会话。请先创建 Coding 任务"
        : "工作区还没有可用会话。请先捕获机会或创建 Coding 任务");
    }
  }
  return [...candidates].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt)
    || right.createdAt.localeCompare(left.createdAt)
    || left.subject.localeCompare(right.subject, "zh-CN")
    || left.id.localeCompare(right.id))[0]!;
}

function parseThreads(value: unknown): readonly CliThread[] {
  if (!Array.isArray(value)) throw new CliUsageError("Host 未返回有效的工作区会话");
  return value.map((candidate) => {
    if (typeof candidate !== "object" || candidate === null) {
      throw new CliUsageError("Host 返回了无效的工作区会话");
    }
    const thread = candidate as Record<string, unknown>;
    if (typeof thread.id !== "string" || !thread.id
      || typeof thread.subject !== "string" || !thread.subject
      || typeof thread.pluginId !== "string" || !thread.pluginId
      || typeof thread.streamVersion !== "number" || !Number.isSafeInteger(thread.streamVersion)
      || thread.streamVersion < 1
      || typeof thread.createdAt !== "string" || typeof thread.updatedAt !== "string") {
      throw new CliUsageError("Host 返回了无效的工作区会话");
    }
    const resourceRef = typeof thread.resourceRef === "object" && thread.resourceRef !== null
      && "namespace" in thread.resourceRef && typeof thread.resourceRef.namespace === "string"
      && "resourceId" in thread.resourceRef && typeof thread.resourceRef.resourceId === "string"
      ? { namespace: thread.resourceRef.namespace, resourceId: thread.resourceRef.resourceId }
      : undefined;
    return {
      id: thread.id,
      subject: thread.subject,
      pluginId: thread.pluginId,
      streamVersion: thread.streamVersion,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      ...(typeof thread.archivedAt === "string" ? { archivedAt: thread.archivedAt } : {}),
      ...(resourceRef ? { resourceRef } : {}),
    };
  });
}

async function inbox(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  assertAllowedFlags(parsed, ["workspace"]);
  const workspaceId = flag(parsed, "workspace");
  const data = await api.get(apiPath("listInbox", {}, { workspaceId }));
  const count = Array.isArray(data) ? data.length : 0;
  return { command: "inbox", data, human: count ? `收件箱有 ${count} 项待处理` : "收件箱暂无待处理事项" };
}

async function resume(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  assertAllowedFlags(parsed, ["version"]);
  const executionId = parsed.positional[0];
  if (!executionId) throw new CliUsageError("请提供执行 ID");
  const data = await api.mutate(apiPath("commandExecution", { executionId: executionId }), {
    expectedStreamVersion: integerFlag(parsed, "version", 1), command: "resume",
  });
  return { command: "resume", data, human: "执行已恢复" };
}

async function doctor(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  assertAllowedFlags(parsed, ["fix", "workspace"]);
  const [health, readiness] = await Promise.all([api.get(apiPath("getHealth", { })), api.readiness()]);
  const requested = parsed.flags.has("fix");
  const ready = typeof readiness === "object" && readiness !== null
    && "ready" in readiness && readiness.ready === true;
  const issues = readinessIssues(readiness);
  const actions: { readonly connectionId: string; readonly action: "probe"; readonly status: "repaired" | "manual_action_required" }[] = [];
  const remainingIssues = [...issues];
  if (requested) {
    const connections = await api.get(apiPath("listModelConnections", { }));
    if (!Array.isArray(connections)) throw new CliUsageError("模型连接列表格式无效，无法安全修复");
    for (const connection of connections) {
      if (connection.status === "ready") continue;
      if (typeof connection.id !== "string" || !Number.isSafeInteger(connection.streamVersion)) throw new CliUsageError("模型连接版本无效，无法安全修复");
      try {
        await api.mutate(apiPath("probeModelConnection", { connectionId: connection.id }), { expectedStreamVersion: connection.streamVersion });
        actions.push({ connectionId: connection.id, action: "probe", status: "repaired" });
      } catch (error) {
        actions.push({ connectionId: connection.id, action: "probe", status: "manual_action_required" });
        remainingIssues.push(error instanceof CliReportedError ? error.detail : { code: "MODEL_PROBE_FAILED", message: "模型连接探测未完成", action: "检查凭据后重试" });
      }
    }
  }
  const fix = !requested
    ? { requested: false as const, status: "not_requested" as const, actions: [] as const }
    : ready && remainingIssues.length === 0
      ? { requested: true as const, status: actions.length ? "repaired" as const : "not_needed" as const, actions }
      : {
          requested: true as const,
          status: "manual_action_required" as const,
          actions,
          remainingIssues,
        };
  const human = requested
    ? fix.status === "repaired" ? `检查完成：已恢复 ${actions.length} 个模型连接`
    : fix.status === "not_needed"
      ? "检查完成：未发现需要修复的项目"
      : `检查完成：${remainingIssues.length || "未识别"} 项问题需要人工处理`
    : ready && issues.length === 0
      ? "Host 已就绪"
      : `Host 尚未就绪：${issues.length || "未识别"} 项问题`;
  const workspaceId = flag(parsed, "workspace");
  const agents = workspaceId ? await api.get(apiPath("getWorkspaceAgentReadiness", { workspaceId })) : undefined;
  const agentSummary = agents ? agents.agents.map(agent => `${agent.displayName}：${agent.status === "blocked" ? "暂不可调度" : "待任务验证"}\n${agent.checks.filter(check => check.status !== "passed").map(check => `  ${check.message}${check.action ? `；${check.action}` : ""}`).join("\n")}`).join("\n") : "Agent 调度条件尚未检查；使用 mn doctor --workspace <工作区 ID>";
  return { command: "doctor", data: { health, readiness, fix, ...(agents ? { agents } : {}) }, human: `${human}\n${agentSummary}` };
}

function readinessIssues(value: unknown): readonly unknown[] {
  if (typeof value !== "object" || value === null || !("issues" in value) || !Array.isArray(value.issues)) return [];
  return value.issues;
}

async function model(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  const operation = parsed.positional[0];
  if (operation === "presets" || operation === "list") {
    assertAllowedFlags(parsed, []);
    if (parsed.positional.length !== 1) throw new CliUsageError("model list/presets 不接受额外参数");
    if (operation === "presets") {
      const data = await api.get(apiPath("listModelPresets", {}));
      return { command: "model presets", data, human: data.map(preset => `${preset.displayName}（${preset.id}）`).join("\n") };
    }
    const data = await api.get(apiPath("listModelConnections", {}));
    return { command: "model list", data, human: data.length ? data.map(connection => `${connection.displayName}（${connection.id}，版本 ${connection.streamVersion}）\n${connection.modelOptions.map(option => `  ${option.modelName}：${option.selectable ? "可选择" : option.reason}`).join("\n")}`).join("\n") : "尚无模型连接，请在桌面设置中连接模型" };
  }
  if (operation === "select") {
    assertAllowedFlags(parsed, ["model", "version"]);
    if (parsed.positional.length !== 2) throw new CliUsageError("model select 需要连接 ID");
    if (!parsed.flags.has("version")) throw new CliUsageError("缺少 --version");
    const data = await api.mutate(apiPath("selectModelConnectionModel", { connectionId: parsed.positional[1]! }), {
      expectedStreamVersion: integerFlag(parsed, "version", 0), modelName: flag(parsed, "model", true)!,
    });
    return { command: "model select", data, human: `新任务将使用 ${data.defaultModel}；既有执行保持原模型绑定` };
  }
  throw new CliUsageError("model 仅支持 presets、list 或 select");
}

async function plugin(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  const operation = parsed.positional[0] ?? "list";
  if (operation === "run" || operation === "commands") {
    const pluginId = parsed.positional[1];
    const workspaceId = flag(parsed, "workspace", true)!;
    const surfaces = await api.get(apiPath("getPluginSurfaces", { workspaceId: workspaceId })) as readonly WorkspacePluginSurfaceV1[];
    const commands = surfaces.find((entry) => entry.pluginId === pluginId)?.cli?.commands ?? [];
    if (operation === "commands") {
      assertAllowedFlags(parsed, ["workspace"]);
      return { command: "plugin", data: commands, human: commands.map((entry) => `${entry.name}  ${entry.description}\n${entry.fields.map((field) => `  --${field.name} <${field.type}>${field.required ? " 必需" : ""}`).join("\n")}`).join("\n") || "插件没有 CLI 命令" };
    }
    const command = commands.find((entry) => entry.name === parsed.positional[2]);
    if (!command) throw new CliUsageError("插件未启用或没有该命令，使用 mn plugin commands 查看");
    assertAllowedFlags(parsed, ["workspace", "version", ...command.fields.map((field) => field.name)]);
    const input: Record<string, unknown> = { workspaceId, expectedStreamVersion: integerFlag(parsed, "version", 0) };
    for (const field of command.fields) {
      const raw = flag(parsed, field.name, field.required);
      if (raw === undefined) continue;
      if (field.type === "number" && !Number.isFinite(Number(raw))) throw new CliUsageError(`--${field.name} 必须是数字`);
      if (field.type === "boolean" && !["true", "false"].includes(raw)) throw new CliUsageError(`--${field.name} 必须是 true 或 false`);
      input[field.name] = field.type === "number" ? Number(raw) : field.type === "boolean" ? raw === "true" : raw;
    }
    const data = await api.mutate(apiPath("runPluginCommand", { pluginId: pluginId!, commandId: command.commandId }), input);
    return { command: "plugin", data, human: JSON.stringify(data, null, 2) };
  }
  assertAllowedFlags(parsed, ["workspace", "version", "release", "trust-process"]);
  if (operation === "catalog") return { command: "plugin", data: await api.get(apiPath("listPluginCatalog", { })), human: "已列出受信仓库中的插件版本" };
  if (operation === "install" || operation === "update") {
    const pluginId = parsed.positional[1];
    if (!pluginId) throw new CliUsageError("请提供插件 ID");
    if (!parsed.flags.has("trust-process")) throw new CliUsageError("插件拥有宿主进程权限，不是沙箱；确认信任后使用 --trust-process");
    const version = flag(parsed, "release", true)!;
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) throw new CliUsageError("--release 必须是精确版本");
    const data = operation === "install"
      ? await api.mutate(apiPath("installPlugin", { }), { pluginId, version })
      : await api.mutate(apiPath("updatePlugin", { pluginId: pluginId }), { version, expectedStreamVersion: integerFlag(parsed, "version", 1) }, "PATCH");
    return { command: "plugin", data, human: `${pluginId} ${version} 已${operation === "install" ? "安装" : "更新"}` };
  }
  if (operation === "list") {
    return { command: "plugin", data: await api.get(apiPath("listPluginInstallations", { })), human: "已列出可用插件" };
  }
  if (!["enable", "deactivate", "disable", "purge"].includes(operation)) {
    throw new CliUsageError("plugin 仅支持 list、enable、deactivate、disable 或 purge");
  }
  const pluginId = parsed.positional[1];
  if (!pluginId) throw new CliUsageError("请提供插件 ID");
  const expectedStreamVersion = integerFlag(parsed, "version", 1);
  if (operation === "enable") {
    const workspaceId = flag(parsed, "workspace", true)!;
    const data = await api.mutate(apiPath("activatePlugin", { workspaceId: workspaceId }), {
      expectedStreamVersion, pluginId,
    });
    return { command: "plugin", data, human: `已启用 ${pluginId}` };
  }
  if (operation === "deactivate") {
    const workspaceId = flag(parsed, "workspace", true)!;
    const data = await api.mutate(
      apiPath("deactivatePlugin", { workspaceId: workspaceId, pluginId: pluginId }),
      { expectedStreamVersion },
      "DELETE",
    );
    return { command: "plugin", data, human: `已从工作区停用 ${pluginId}` };
  }
  if (parsed.flags.has("workspace")) {
    throw new CliUsageError(`plugin ${operation} 不接受 --workspace`);
  }
  if (operation === "disable") {
    const data = await api.mutate(
      apiPath("disablePlugin", { pluginId: pluginId }),
      { expectedStreamVersion },
    );
    return { command: "plugin", data, human: `已全局停用 ${pluginId}` };
  }
  const data = await api.mutate(
    apiPath("purgePlugin", { pluginId: pluginId }),
    { expectedStreamVersion },
    "DELETE",
  );
  return { command: "plugin", data, human: `已清除 ${pluginId}` };
}

async function productCommand(
  product: "opc" | "coding",
  command: "opc" | "code",
  parsed: ParsedArguments,
  api: ApiClient,
): Promise<CliResult> {
  const operation = parsed.positional[0] ?? (product === "opc" ? "capture" : "task");
  assertAllowedFlags(parsed, ["workspace", "version", "input", ...(product === "coding" && operation === "task" ? ["repository"] : [])]);
  const workspaceId = flag(parsed, "workspace", true)!;
  const input = (flag(parsed, "input") ?? parsed.positional.slice(1).join(" ")).trim();
  let resource: "opportunities" | "repositories" | "tasks" | "samples/read-only";
  let human: string;
  if (product === "opc") {
    if (operation !== "capture" && operation !== "sample") {
      throw new CliUsageError("opc 仅支持 capture 或 sample");
    }
    resource = operation === "capture" ? "opportunities" : "samples/read-only";
    human = operation === "capture" ? "机会已生成，等待审阅" : "OPC 只读样例已完成";
  } else {
    if (operation !== "repository" && operation !== "task" && operation !== "sample") {
      throw new CliUsageError("code 仅支持 repository、task 或 sample");
    }
    resource = operation === "repository" ? "repositories"
      : operation === "task" ? "tasks" : "samples/read-only";
    human = operation === "repository" ? "仓库已登记，等待审阅"
      : operation === "task" ? "Coding 任务已生成，等待审阅" : "Coding 只读样例已完成";
  }
  if (resource !== "samples/read-only" && !input) throw new CliUsageError("请通过 --input 提供要捕获的内容");
  if (resource === "samples/read-only" && input) throw new CliUsageError("sample 不接受 --input 或额外文本");
  const operationId = product === "opc" ? resource === "samples/read-only" ? "runOpcReadOnlySample" : "createOpcOpportunity"
    : resource === "samples/read-only" ? "runCodingReadOnlySample" : resource === "repositories" ? "createCodingRepository" : "createCodingTask";
  const selection = flag(parsed, "repository");
  let repositoryId: string | undefined;
  if (selection) {
    const repositories = await api.get(apiPath("listCodingRepositories", {}, { workspaceId }));
    const matches = repositories.filter(item => [item.id, item.name, item.rootRealPath].includes(selection));
    if (matches.length !== 1) throw new CliUsageError(matches.length === 0
      ? "未找到该仓库；运行 mn code repositories 查看当前工作区的仓库"
      : "仓库名称重复；请通过 --repository 指定完整路径或仓库 ID");
    repositoryId = matches[0]!.id;
  }
  const data = await api.mutate(apiPath(operationId, {}), {
    workspaceId,
    expectedStreamVersion: integerFlag(parsed, "version", 0),
    ...(input ? { input } : {}),
    ...(repositoryId ? { repositoryId } : {}),
  });
  return { command, data, human };
}

function externalCodingRunnerId(value: string | undefined): "claude-cli" | "codex-cli" {
  if (value === "claude-cli" || value === "codex-cli") return value;
  throw new CliUsageError("Runner 只能是 claude-cli 或 codex-cli");
}

function absoluteRunnerPath(parsed: ParsedArguments): string {
  const binaryPath = flag(parsed, "path", true)!;
  if (!isAbsolute(binaryPath) || binaryPath.includes("\0")) {
    throw new CliUsageError("--path 必须是不含空字节的绝对路径");
  }
  return binaryPath;
}

async function code(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  if (parsed.positional[0] === "repositories") {
    assertAllowedFlags(parsed, ["workspace"]);
    if (parsed.positional.length !== 1) throw new CliUsageError("code repositories 不接受额外参数");
    const data = await api.get(apiPath("listCodingRepositories", {}, { workspaceId: flag(parsed, "workspace", true)! }));
    return { command: "code", data, human: data.length ? data.map(item => `${item.name} · ${item.rootRealPath || "尚未指定路径"}`).join("\n") : "当前工作区还没有仓库；运行 mn code repository 登记仓库" };
  }
  const operation = parsed.positional[0] ?? "task";
  if (operation === "reconcile") {
    assertAllowedFlags(parsed, []);
    if (parsed.positional.length !== 3) {
      throw new CliUsageError("code reconcile 需要执行 ID 和决定");
    }
    const executionId = parsed.positional[1]!;
    const decision = parsed.positional[2];
    if (decision !== "terminate"
      && decision !== "mark_completed"
      && decision !== "create_new_call") {
      throw new CliUsageError(
        "核对决定只能是 terminate、mark_completed 或 create_new_call",
      );
    }
    const reconciliationPath =
      apiPath("getCodingReconciliation", { executionId: executionId });
    const versions = reconciliationVersions(await api.get(reconciliationPath), executionId);
    const data = await api.mutate(
      apiPath("decideCodingReconciliation", { executionId }),
      {
        ...versions,
        decision,
      },
    );
    const human = decision === "terminate"
      ? "未知外部调用已终止，清理任务已入队"
      : decision === "mark_completed"
        ? "权威验证已入队；通过后才会标记完成，且不会重放外部 Runner"
        : "旧调用已终止，新调用与清理任务已入队";
    return { command: "code", data, human };
  }
  if (operation !== "runner" && operation !== "runners") {
    return productCommand("coding", "code", parsed, api);
  }
  if (operation === "runners") {
    assertAllowedFlags(parsed, ["workspace"]);
    if (parsed.positional.length !== 1) throw new CliUsageError("code runners 不接受额外参数");
    const workspaceId = flag(parsed, "workspace", true)!;
    const data = await api.get(
      apiPath("listCodingRunners", {}, { workspaceId }),
    );
    return { command: "code", data, human: "已列出 Coding Runner" };
  }

  const action = parsed.positional[1];
  const runnerId = externalCodingRunnerId(parsed.positional[2]);
  const workspaceId = flag(parsed, "workspace", true)!;
  if (action === "inspect") {
    assertAllowedFlags(parsed, operationInputFields("inspectCodingRunner").filter((field) => field.location === "body").map((field) => ({ workspaceId: "workspace", binaryPath: "path" })[field.name] ?? field.name));
    if (parsed.positional.length !== 3) throw new CliUsageError("code runner inspect 不接受额外参数");
    const binaryPath = absoluteRunnerPath(parsed);
    const data = await api.mutate(
      apiPath("inspectCodingRunner", { runnerId: runnerId }),
      { workspaceId, binaryPath },
    );
    return {
      command: "code",
      data,
      human: `已被动检查 ${runnerId}；未执行该路径，请人工核实版本后确认 SHA-256`,
    };
  }
  if (action === "confirm") {
    assertAllowedFlags(parsed, operationInputFields("confirmCodingRunner").filter((field) => field.location === "body").map((field) => ({ workspaceId: "workspace", binaryPath: "path", expectedStreamVersion: "version", version: "binary-version" })[field.name] ?? field.name));
    if (parsed.positional.length !== 3) throw new CliUsageError("code runner confirm 不接受额外参数");
    const binaryPath = absoluteRunnerPath(parsed);
    const version = flag(parsed, "binary-version", true)!;
    const sha256 = flag(parsed, "sha256", true)!;
    if (!/^[0-9a-f]{64}$/u.test(sha256)) throw new CliUsageError("--sha256 必须是 64 位小写十六进制摘要");
    const data = await api.mutate(
      apiPath("confirmCodingRunner", { runnerId: runnerId }),
      {
        workspaceId,
        expectedStreamVersion: integerFlag(parsed, "version", 0),
        binaryPath,
        version,
        sha256,
      },
    );
    return {
      command: "code",
      data,
      human: `已确认 ${runnerId}；二进制变化后需要重新确认`,
    };
  }
  throw new CliUsageError("code runner 仅支持 inspect 或 confirm");
}

const OPC_DOMAIN_COMMANDS = new Set([
  "frame",
  "start_research",
  "record_signal",
  "start_interviewing",
  "record_interview",
  "annotate_interview",
  "start_evaluation",
  "record_experiment",
  "propose_commitment",
  "confirm_commitment",
  "prepare_offer",
  "decide",
  "pause",
  "resume",
  "abandon",
]);

async function opc(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  if (parsed.positional[0] === "business") return opcBusiness({ ...parsed, positional: parsed.positional.slice(1) }, api);
  assertAllowedFlags(parsed, ["workspace", "version", "input"]);
  const operation = parsed.positional[0] ?? "list";
  const workspaceId = flag(parsed, "workspace", true)!;
  if (operation === "list") {
    const data = await api.get(apiPath("listOpcOpportunities", {}, { workspaceId }));
    return { command: "opc", data, human: "已列出机会与下一步" };
  }
  if (operation === "capture" || operation === "sample") {
    return productCommand("opc", "opc", parsed, api);
  }
  if (!["show", "deliverables", "export"].includes(operation) && !OPC_DOMAIN_COMMANDS.has(operation)) {
    throw new CliUsageError("opc 支持 list、capture、show、deliverables、export、sample 或领域推进命令");
  }
  const opportunityId = parsed.positional[1];
  if (!opportunityId) throw new CliUsageError(`opc ${operation} 需要机会 ID`);
  if (operation === "show") {
    const data = await api.get(apiPath("getOpcOpportunity", { opportunityId }, { workspaceId }));
    return { command: "opc", data, human: "已读取机会档案" };
  }
  if (operation === "deliverables") {
    const data = await api.get(apiPath("previewOpcDeliverables", { opportunityId }, { workspaceId }));
    return { command: "opc", data, human: "已生成成果预览，结论会标明证据等级" };
  }
  if (operation === "export") {
    const data = await api.mutate(apiPath("exportOpcDeliverables", { opportunityId }), {
      workspaceId,
      expectedStreamVersion: integerFlag(parsed, "version", 1),
    });
    return { command: "opc", data, human: "六类 OPC 成果已写入成果页" };
  }
  const rawInput = flag(parsed, "input");
  let input: Record<string, unknown> = {};
  if (rawInput) {
    try {
      const parsedInput = JSON.parse(rawInput) as unknown;
      if (!parsedInput || typeof parsedInput !== "object" || Array.isArray(parsedInput)) throw new Error();
      input = parsedInput as Record<string, unknown>;
    } catch {
      throw new CliUsageError("OPC 领域命令的 --input 必须是 JSON 对象");
    }
  }
  const data = await api.mutate(apiPath("commandOpcOpportunity", { opportunityId }), {
    workspaceId,
    expectedStreamVersion: integerFlag(parsed, "version", 1),
    command: operation,
    input,
  });
  return { command: "opc", data, human: "机会已推进，证据、反证和下一步已更新" };
}

async function opcBusiness(parsed: ParsedArguments, api: ApiClient): Promise<CliResult> {
  const operation = parsed.positional[0] ?? "show";
  if (parsed.positional.length > 1) throw new CliUsageError("opc business 不接受额外位置参数");
  const workspaceId = flag(parsed, "workspace", true)!;
  if (operation === "show") {
    assertAllowedFlags(parsed, ["workspace", "period-start", "period-end"]);
    const periodStart = flag(parsed, "period-start"), periodEnd = flag(parsed, "period-end");
    if (Boolean(periodStart) !== Boolean(periodEnd)) throw new CliUsageError("--period-start 与 --period-end 必须一起提供");
    const data = await api.get(apiPath("getOpcBusiness", {}, { workspaceId, periodStart, periodEnd }));
    return { command: "opc business show", data, human: JSON.stringify(data, null, 2) };
  }
  if (operation !== "command") throw new CliUsageError("opc business 支持 show 或 command");
  assertAllowedFlags(parsed, ["workspace", "version", "input", "file"]);
  flag(parsed, "version", true);
  const expectedStreamVersion = integerFlag(parsed, "version", 0);
  const file = flag(parsed, "file"), inline = flag(parsed, "input");
  if (Boolean(file) === Boolean(inline)) throw new CliUsageError("--file 与 --input 必须且只能提供一项");
  let command: unknown;
  try {
    const content = file ? await readFile(file, "utf8") : inline!;
    if (Buffer.byteLength(content) > 128 * 1024) throw new Error("oversized command");
    command = JSON.parse(content);
  } catch { throw new CliUsageError("经营命令必须是有效 JSON，且不超过 128 KiB"); }
  if (!command || typeof command !== "object" || Array.isArray(command)) throw new CliUsageError("经营命令必须为 JSON 对象");
  const data = await api.mutate(apiPath("commandOpcBusiness", {}), { workspaceId, expectedStreamVersion, command });
  return { command: "opc business command", data, human: `经营台账已更新，版本 ${data.state.streamVersion}` };
}

async function backup(
  parsed: ParsedArguments,
  getClient: () => CliBackup,
  now: () => Date,
): Promise<CliResult> {
  assertAllowedFlags(parsed, ["output", "file", "destination", "verify", "upgrade-core-protection"]);
  const operation = parsed.positional[0] ?? "create";
  if (parsed.flags.has("upgrade-core-protection")
    && (operation !== "restore" || parsed.flags.get("upgrade-core-protection") !== true)) {
    throw new CliUsageError("--upgrade-core-protection 仅用于恢复到新状态目录，不接受参数值");
  }
  try {
    if (operation === "create") {
      const fileName = flag(parsed, "output") ?? parsed.positional[1]
        ?? `muniu-${now().toISOString().replace(/[:.]/gu, "-")}.mnbackup`;
      if (parsed.positional.length > 2) throw new CliUsageError("backup create 只接受一个备份文件名");
      const client = getClient();
      const created = await client.create(fileName);
      const checked = parsed.flags.has("verify") ? await client.check(fileName) : undefined;
      return {
        command: "backup",
        data: { operation, created, ...(checked ? { checked } : {}) },
        human: checked
          ? `加密备份已创建并校验：${created.file}`
          : `加密备份已创建：${created.file}`,
      };
    }
    if (operation === "check") {
      const fileName = flag(parsed, "file") ?? parsed.positional[1];
      if (!fileName || parsed.positional.length > 2) {
        throw new CliUsageError("用法：mn backup check <备份文件名>");
      }
      const checked = await getClient().check(fileName);
      return { command: "backup", data: { operation, checked }, human: `备份校验通过：${checked.file}` };
    }
    if (operation === "restore") {
      const fileName = flag(parsed, "file") ?? parsed.positional[1];
      if (!fileName || parsed.positional.length > 2) {
        throw new CliUsageError("用法：mn backup restore <备份文件名> --destination <新状态目录名>");
      }
      const destination = flag(parsed, "destination", true)!;
      const upgradeCoreProtection = parsed.flags.has("upgrade-core-protection");
      const restored = await getClient().restore(fileName, destination,
        ...(upgradeCoreProtection ? [{ upgradeCoreProtection: true }] : []));
      return {
        command: "backup",
        data: { operation, restored },
        human: `备份已恢复到独立状态目录：${restored.stateRoot}；${upgradeCoreProtection ? "当前核心记录已升级加密，历史事件保留原内容。" : ""}退出当前木牛进程后，将 MN_V2_STATE_ROOT 指向此目录启动。原状态未修改，仍需原 v2 Keychain 密钥。`,
      };
    }
    throw new CliUsageError("backup 仅支持 create、check 或 restore");
  } catch (error) {
    if (!(error instanceof LocalBackupError)) throw error;
    throw new CliCommandError({
      code: error.code,
      message: error.message,
      action: backupErrorAction(error.code),
      fieldIssues: [],
      traceId: "cli-local",
      retryable: error.code === "BACKUP_IO_FAILED",
    }, error.code === "BACKUP_DESTINATION_EXISTS" ? 409 : 422);
  }
}

function backupErrorAction(code: string): string {
  if (code === "IDEMPOTENCY_PROTECTION_EVIDENCE_REQUIRED") return "保留原库、备份和幂等记录；先核对原操作，仅凭已认证事实恢复";
  if (code === "BACKUP_DESTINATION_EXISTS") return "使用新的文件名；木牛不会覆盖已有备份或数据库";
  if (code === "BACKUP_DECRYPTION_FAILED") return "确认当前 Keychain 仍包含创建备份时使用的 v2 包装密钥";
  if (code === "BACKUP_SOURCE_NOT_FOUND") return "检查备份文件名或先创建备份";
  if (code === "BACKUP_INTEGRITY_FAILED" || code === "BACKUP_SQLITE_INVALID") return "不要恢复该文件，改用另一份已校验备份";
  return "检查本地 v2 状态目录与文件权限后重试";
}

export function resolveCliStateRoot(explicit?: string, environment: Readonly<Record<string, string | undefined>> = process.env,
  homeDirectory = homedir()): string {
  return resolve(explicit ?? environment.MN_V2_STATE_ROOT ?? join(homeDirectory, ".muniu", "v2"));
}

function createDefaultBackup(dependencies: CliDependencies): CliBackup {
  const stateRoot = resolveCliStateRoot(dependencies.stateRoot);
  const backup = new LocalSqliteBackup({
    databaseFile: join(stateRoot, "state.sqlite3"),
    casDirectory: join(stateRoot, "cas"),
    backupDirectory: join(stateRoot, "backups"),
    restoreDirectory: join(stateRoot, "restore"),
    keyProvider: new MacOsKeychainKeyProvider({ account: "backup-wrapping-key" }),
  });
  return { create: backup.create.bind(backup), check: backup.check.bind(backup), async restore(fileName, destinationName, options) {
    const encoded = await runKeychainCommand(["find-generic-password", "-s", "com.muniu.agent-os.v2", "-a", "event-hmac", "-w"]);
    const hmacKey = Buffer.from(encoded, "base64");
    try {
      return await backup.restoreState(fileName, destinationName, { hmacKey, ...options,
        keyProvider: new MacOsKeychainKeyProvider({ account: "protected-payload-wrapping-key", individuallyRevocable: true }) });
    } finally { hmacKey.fill(0); }
  } };
}

export async function runCli(arguments_: readonly string[], dependencies: CliDependencies = {}): Promise<number> {
  const io = dependencies.io ?? {
    stdout: (line: string) => process.stdout.write(`${line}\n`),
    stderr: (line: string) => process.stderr.write(`${line}\n`),
  };
  const parsedAll = parseArguments(arguments_);
  if (parsedAll.flags.has("help") || parsedAll.positional[0] === "help" || arguments_.length === 0) {
    io.stdout(HELP.trimEnd());
    return 0;
  }
  const command = parsedAll.positional[0]!;
  const parsed: ParsedArguments = {
    positional: parsedAll.positional.slice(1),
    flags: parsedAll.flags,
  };
  const api = new ApiClient(
    dependencies.apiUrl ?? process.env.MN_API_URL ?? DEFAULT_API_URL,
    dependencies.fetch ?? globalThis.fetch,
    dependencies.idempotencyKey ?? randomUUID,
  );
  try {
    let result: CliResult;
    switch (command) {
      case "enterprise": {
        if (parsed.positional[0] !== "doctor") {
          try { result = await enterpriseCommand(parsed, dependencies.fetch ?? globalThis.fetch); }
          catch (error) {
            if (!(error instanceof EnterpriseCliFailure)) throw new CliUsageError("请核对本机输入文件与企业请求格式。");
            throw new ApiRequestError({ code: error.code, message: error.message, action: "核对企业会话与请求状态",
              fieldIssues: [], traceId: "cli-local", retryable: false }, error.status);
          }
          break;
        }
        if (parsed.positional.length !== 1) throw new CliUsageError("请使用 mn enterprise doctor --origin <企业服务地址>");
        if ([...parsed.flags.keys()].some(key => !["origin", "state-root", "json"].includes(key)))
          throw new CliUsageError("企业诊断仅支持 --origin、--state-root 和 --json");
        const origin = flag(parsed, "origin", true)!;
        const root = flag(parsed, "state-root", parsed.flags.has("state-root"));
        try {
          const data = await enterpriseDoctor(origin, root, dependencies.fetch ?? globalThis.fetch);
          const profile = data.profile === "hosted" ? "托管环境" : "开发验证环境";
          const state = data.state === "compatible" ? "本地企业状态版本兼容" : "未检查本地状态";
          result = { command: "enterprise doctor", data, human: `企业服务正常（${profile}）。${state}。` };
        } catch {
          throw new CliUsageError("无法确认企业服务或状态版本，请核对服务地址和企业状态目录。");
        }
        break;
      }
      case "setup": result = await setup(parsed, api); break;
      case "ask": result = await ask(parsed, api); break;
      case "inbox": result = await inbox(parsed, api); break;
      case "resume": result = await resume(parsed, api); break;
      case "doctor": result = await doctor(parsed, api); break;
      case "model": result = await model(parsed, api); break;
      case "plugin": result = await plugin(parsed, api); break;
      case "opc": result = await opc(parsed, api); break;
      case "code": result = await code(parsed, api); break;
      case "skill": case "memory": case "followup": result = await reuseCommand(command as "skill" | "memory" | "followup", parsed, api); break;
      case "mcp": result = await mcpCommand(parsed, api); break;
      case "notification": result = await notificationCommand(parsed, api); break;
      case "goal": result = await goal(parsed, api); break;
      case "asset": result = await assetCommand(parsed, api); break;
      case "business": result = await businessContext(parsed, api); break;
      case "backup": result = await backup(
        parsed,
        () => dependencies.backup ?? createDefaultBackup(dependencies),
        dependencies.now ?? (() => new Date()),
      ); break;
      default: throw new CliUsageError(`未知命令：${command}`);
    }
    if (parsedAll.flags.has("json")) {
      io.stdout(JSON.stringify({ ok: true, command: result.command, data: result.data }));
    } else {
      io.stdout(result.human);
    }
    return 0;
  } catch (error) {
    if (error instanceof CliUsageError) {
      if (parsedAll.flags.has("json")) {
        io.stdout(JSON.stringify({
          ok: false,
          command,
          error: {
            code: "CLI_USAGE_ERROR",
            message: error.message,
            action: "运行 mn --help 查看可用参数",
            fieldIssues: [],
            traceId: "cli-local",
            retryable: false,
          },
        }));
      } else {
        io.stderr(error.message);
      }
      return 2;
    }
    if (error instanceof CliReportedError) {
      if (parsedAll.flags.has("json")) {
        io.stdout(JSON.stringify({ ok: false, command, error: error.detail }));
      } else {
        io.stderr(`${error.detail.message}。${error.detail.action}`);
      }
      return error.detail.retryable ? 1 : 2;
    }
    const detail: ApiErrorV2 = {
      code: "CLI_UNEXPECTED_ERROR",
      message: "命令执行失败",
      action: "运行 mn doctor 后重试",
      fieldIssues: [],
      traceId: "cli-local",
      retryable: true,
    };
    if (parsedAll.flags.has("json")) {
      io.stdout(JSON.stringify({ ok: false, command, error: detail }));
    } else {
      io.stderr(`${detail.message}。${detail.action}`);
    }
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  void runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
