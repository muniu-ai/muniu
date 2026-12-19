#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { pathToFileURL } from "node:url";
import type { ApiErrorV2 } from "@mn/contracts";
import { enterpriseCommand, EnterpriseCliFailure } from "./enterprise-client.js";
import { enterpriseDoctor } from "./enterprise-doctor.js";

const HELP = `木牛企业工作台

用法：mn enterprise <命令> [参数]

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
`;

export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
}

export interface CliDependencies {
  readonly io?: CliIo;
  readonly fetch?: typeof globalThis.fetch;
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

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

function parseArguments(arguments_: readonly string[]): ParsedArguments {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  const booleanFlags = new Set(["json", "help"]);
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

function flag(parsed: ParsedArguments, name: string, required = false): string | undefined {
  const value = parsed.flags.get(name);
  if (typeof value === "string" && value.trim()) return value;
  if (required) throw new CliUsageError(`缺少参数：--${name}`);
  return undefined;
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
  const command = parsedAll.positional[0] === "enterprise" ? "enterprise" : "unknown";
  const parsed: ParsedArguments = {
    positional: parsedAll.positional.slice(1),
    flags: parsedAll.flags,
  };
  try {
    let result: CliResult;
    switch (command) {
      case "enterprise": {
        if (parsed.positional[0] !== "doctor") {
          try { result = await enterpriseCommand(parsed, dependencies.fetch ?? globalThis.fetch); }
          catch (error) {
            if (!(error instanceof EnterpriseCliFailure)) throw new CliUsageError("请核对本机输入文件与企业请求格式。");
            throw error;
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
      default: throw new CliUsageError("请使用 mn enterprise 命令。");
    }
    if (parsedAll.flags.has("json")) {
      io.stdout(JSON.stringify({ ok: true, command: result.command, data: result.data }));
    } else {
      io.stdout(result.human);
    }
    return 0;
  } catch (error) {
    const input = error instanceof CliUsageError;
    const reported = error instanceof EnterpriseCliFailure;
    const detail: ApiErrorV2 = {
      code: reported ? error.code : input ? "CLI_USAGE_ERROR" : "CLI_UNEXPECTED_ERROR",
      message: reported || input ? error.message : "命令执行失败",
      action: input ? "运行 mn --help 查看可用参数" : "核对企业会话与请求状态",
      fieldIssues: [],
      traceId: "cli-local",
      retryable: false,
    };
    if (parsedAll.flags.has("json")) io.stdout(JSON.stringify({ ok: false, command, error: detail }));
    else io.stderr(detail.message);
    return reported || input ? 2 : 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  void runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
