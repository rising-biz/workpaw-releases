#!/usr/bin/env node
// 离线静态校验：workpaw-releases 发版流水线契约（本仓「测试体系」的静态半边）。
//
// 本仓库没有产品源码；按仓库测试约定（2026-11-25），门禁 = 静态校验 + 真实
// dispatch 冒烟。本脚本只做前者，绝不触发任何 workflow、绝不出网、绝不改动
// 任何文件——把 .github/workflows/*.yml 当输入，抽取出 step 的 bash 本体，
// 在临时目录里以 stub 掉的 gh 离线执行，用 fixtures 断言行为契约。
//
// 覆盖的契约（对应仓库 AGENTS.md / CLAUDE.md 的安全模型）：
//   1. 触发边界      dispatch 型工作流只允许 workflow_dispatch，禁止 push/PR/
//                    外部事件触发器；secret-scan / static-checks 这类无秘密
//                    工作流除外，但它们必须保持只读、无 Environment、无 secrets 引用。
//   2. 仓库/ref 守卫  挂 desktop-releases Environment 的每个作业必须本地携带
//                    github.repository == rising-biz/workpaw-releases &&
//                    github.ref == refs/heads/main（不能只靠 needs 链传递跳过）。
//   3. 权限最小化     顶层 permissions 必须显式声明且只含 contents。
//   4. 矩阵签名聚合   build 矩阵腿 → verify-release 聚合 → signing.json 与
//                    REQUIRE_CODE_SIGNING 硬门禁：以 fixtures 真跑工作流里的
//                    bash（stub gh），断言聚合布尔、JSON 内容、退出码、横幅。
//   5. 镜像 digest 汇总 build-server-images summary 归一化 sha256: 前缀并
//                    fail-closed 校验 64 位十六进制；fixtures 覆盖 带前缀/裸
//                    hex/缺失/畸形 四类输入。
//   6. web 镜像上下文排除 Dockerfile.release.dockerignore 必须排除 .git 与
//                    node_modules、绝不排除 dist/ 与 nginx.conf，且位于构建步
//                    之前。
//
// 用法：node scripts/check-release-workflows.mjs   （无参数、零依赖、离线）
// 退出码：0 = 全部契约成立；1 = 有契约被破坏（每条失败单独报告）。

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW_DIR = join(REPO_ROOT, ".github", "workflows");
const FIXTURE_DIR = join(REPO_ROOT, "scripts", "fixtures", "release-signing");
const OWN_REPO = "rising-biz/workpaw-releases";
const MAIN_REF = "refs/heads/main";
const GUARD_TEXT = `github.repository == '${OWN_REPO}' && github.ref == '${MAIN_REF}'`;
const GUARD_PATTERN =
  /if:.*github\.repository == 'rising-biz\/workpaw-releases' && github\.ref == 'refs\/heads\/main'/;

// 只允许手动 dispatch 的工作流（挂 desktop-releases Environment 或写 Release/COS）
const DISPATCH_ONLY = [
  "build-desktop-release.yml",
  "build-server-images.yml",
  "hub-maintenance.yml",
  "deploy-official-site.yml",
  "sync-download-site.yml",
];
// 无秘密、可被 push/PR 触发的工作流：必须保持只读、无 Environment、无 secrets 引用
const EVENT_ONLY = ["secret-scan.yml", "static-checks.yml"];

const DESKTOP = join(WORKFLOW_DIR, "build-desktop-release.yml");
const SERVER_IMAGES = join(WORKFLOW_DIR, "build-server-images.yml");

const SIGNING_STEP = "Write signing manifest and enforce code-signing gate";
const DIGEST_STEP = "Verify digests and write release summary";
const CONTEXT_STEP = "Slim the Dockerfile.release build context";

const failures = [];
function fail(check, message) {
  failures.push(`${check}: ${message}`);
}
function ok(check, message) {
  console.log(`  ✓ ${check} — ${message}`);
}
function checkFailedFor(check) {
  return failures.some((entry) => entry.startsWith(`${check}:`));
}

// ---------------------------------------------------------------- YAML 子集工具
// 只解析本仓库工作流用到的子集（块映射 / 字面量标量），足够做契约断言，也刻意
// 保守：结构对不上时显式失败，绝不静默通过。

function indentOf(line) {
  const match = /^ */.exec(line);
  return match ? match[0].length : 0;
}

function readLines(file) {
  return readFileSync(file, "utf8").split("\n");
}

// 顶层键块：从 `key:`（缩进 0）起，到下一个缩进 0 的非注释非空行止
function topLevelBlock(lines, key) {
  const start = lines.findIndex((line) => line === `${key}:`);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;
    if (indentOf(line) === 0 && !line.startsWith("#")) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end);
}

// 顶层 `on:` 块内、缩进恰好 2 的事件键
function triggerKeys(lines) {
  const block = topLevelBlock(lines, "on");
  if (block === null) {
    const inline = lines.find((line) => /^on:.*\S/.test(line));
    return { error: inline ? `\`on:\` 使用了行内写法（${inline.trim()}），本仓约定为块写法` : "缺少顶层 `on:` 块" };
  }
  const keys = [];
  for (const line of block) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const match = /^  ([A-Za-z_-]+):/.exec(line);
    if (match) keys.push(match[1]);
  }
  return { keys };
}

// 顶层 `permissions:` 块 → { contents: "read" } 之类
function topLevelPermissions(lines) {
  const block = topLevelBlock(lines, "permissions");
  if (block === null) return null;
  const perms = {};
  for (const line of block) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const match = /^  ([a-z-]+):\s*(\S*)\s*$/.exec(line);
    if (!match) return { error: `无法解析 permissions 行：${line.trim()}` };
    perms[match[1]] = match[2];
  }
  return perms;
}

// 按 `jobs:` 下的缩进 2 键切分作业块（保留原始缩进）
function jobBlocks(lines) {
  const start = lines.findIndex((line) => line === "jobs:");
  if (start === -1) return [];
  const jobs = [];
  let current = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    const match = /^  ([A-Za-z0-9_-]+):$/.exec(line);
    if (match && indentOf(line) === 2) {
      if (current) jobs.push(current);
      current = { name: match[1], lines: [] };
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) jobs.push(current);
  return jobs;
}

// 作业块内 `- name: X` 的步骤列表（带相对索引便于比较先后顺序）
function stepsOf(job) {
  const steps = [];
  job.lines.forEach((line, index) => {
    const match = /^ *- name: (.+)$/.exec(line);
    if (match) steps.push({ name: match[1].trim(), index });
  });
  return steps;
}

// 抽取某步骤的 `run: |` 本体（按 YAML 字面量块语义去缩进）
function stepRunBody(lines, stepName) {
  const start = lines.findIndex((line) =>
    new RegExp(`^ *- name: ${escapeRegExp(stepName)}$`).test(line),
  );
  if (start === -1) return { error: `找不到步骤「${stepName}」` };
  let runLine = -1;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;
    if (indentOf(line) <= 6) {
      end = i; // 下一个步骤 / 下一个作业键
      break;
    }
    if (/^ *run: \|/.test(line)) runLine = i;
  }
  if (runLine === -1) return { error: `步骤「${stepName}」没有 run: | 块` };
  const raw = [];
  for (let i = runLine + 1; i < end; i++) {
    const line = lines[i];
    if (line.trim() === "") {
      raw.push("");
      continue;
    }
    if (indentOf(line) <= indentOf(lines[runLine])) break;
    raw.push(line);
  }
  const strip = Math.min(
    ...raw.filter((line) => line.trim() !== "").map((line) => indentOf(line)),
  );
  if (!Number.isFinite(strip)) return { error: `步骤「${stepName}」的 run 块为空` };
  return { body: raw.map((line) => (line === "" ? "" : line.slice(strip))).join("\n") };
}

// 抽取步骤里 heredoc 的内容（用于 dockerignore 契约断言）
function stepHeredoc(lines, stepName, tag) {
  const run = stepRunBody(lines, stepName);
  if (run.error) return run;
  const bodyLines = run.body.split("\n");
  const opener = new RegExp(`<<'?${escapeRegExp(tag)}'?`);
  const start = bodyLines.findIndex((line) => opener.test(line));
  if (start === -1) return { error: `步骤「${stepName}」里没有 heredoc ${tag}` };
  const end = bodyLines.findIndex((line, i) => i > start && line.trim() === tag);
  if (end === -1) return { error: `步骤「${stepName}」的 heredoc ${tag} 缺少结束符` };
  return { content: bodyLines.slice(start + 1, end).join("\n") };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((key) => deepEqual(a[key], b[key]));
  }
  return false;
}

// ---------------------------------------------------------------- 离线 bash 执行
// 抽出来的 step bash 在临时目录里真跑：stub 掉 gh（只记录 upload、不访问网络），
// 其余依赖（bash/jq）与 GitHub 托管运行器一致。cwd 模拟 workspace 根，
// release-assets/ 预先建好（对齐 verify-release 前序步骤的 mkdir）。

const GH_STUB = `#!/usr/bin/env bash
# offline stub：只实现被抽取 step 用到的 gh 子命令，绝不访问网络。
set -euo pipefail
if [[ "\${1:-}" == "release" && "\${2:-}" == "upload" ]]; then
  captured=0
  for arg in "\${@:3}"; do
    case "$arg" in
      --*) ;;                      # --repo/--clobber 等旗标
      *'#'*)                       # file#assetname 形式：拷贝到记录目录
        src="\${arg%%'#'*}"
        dst="\${arg##*'#'}"
        cp "$src" "$GH_STUB_RECORD_DIR/$dst"
        captured=1
        ;;
      *) ;;                        # 位置参数（tag 等），忽略
    esac
  done
  if [[ "$captured" != "1" ]]; then
    echo "gh stub: upload 未捕获任何 file#name 资产: $*" >&2
    exit 70
  fi
  exit 0
fi
echo "gh stub: 不支持的调用: $*" >&2
exit 70
`;

function runBashStep({ label, body, env }) {
  const workdir = mkdtempSync(join(tmpdir(), `wr-check-${label.replace(/\W+/g, "-")}-`));
  const binDir = join(workdir, "bin");
  const recordDir = join(workdir, "recorded");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(recordDir, { recursive: true });
  mkdirSync(join(workdir, "release-assets"), { recursive: true });
  writeFileSync(join(binDir, "gh"), GH_STUB, { mode: 0o755 });
  const script = join(workdir, "step.sh");
  writeFileSync(script, body, { mode: 0o755 });
  const summaryPath = join(workdir, "summary.md");
  const result = spawnSync("bash", [script], {
    cwd: workdir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      GH_STUB_RECORD_DIR: recordDir,
      GH_TOKEN: "offline-stub-token",
      RELEASE_REPOSITORY: OWN_REPO,
      GITHUB_STEP_SUMMARY: summaryPath,
      ...env,
    },
  });
  const readIfExists = (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  };
  const recorded = readdirSync(recordDir);
  let recordedJson = null;
  if (recorded.includes("signing.json")) {
    try {
      recordedJson = JSON.parse(readFileSync(join(recordDir, "signing.json"), "utf8"));
    } catch {
      recordedJson = { "<unparsable>": true };
    }
  }
  return {
    exitCode: result.status,
    stderr: result.stderr ?? "",
    stdout: result.stdout ?? "",
    summary: readIfExists(summaryPath),
    recordedJson,
    cleanup: () => rmSync(workdir, { recursive: true, force: true }),
  };
}

function existsQuiet(file) {
  try {
    readFileSync(file);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 1. 触发边界
function checkTriggerBoundaries() {
  for (const name of DISPATCH_ONLY) {
    const check = `触发边界/${name}`;
    const lines = readLines(join(WORKFLOW_DIR, name));
    const { keys, error } = triggerKeys(lines);
    if (error) {
      fail(check, error);
      continue;
    }
    const others = keys.filter((key) => key !== "workflow_dispatch");
    if (!keys.includes("workflow_dispatch")) {
      fail(check, "缺少 workflow_dispatch 触发器");
    } else if (others.length > 0) {
      fail(check, `出现禁止的事件触发器：${others.join(", ")}`);
    } else {
      ok(check, "仅 workflow_dispatch");
    }
  }

  for (const name of EVENT_ONLY) {
    const check = `触发边界/${name}`;
    const file = join(WORKFLOW_DIR, name);
    if (!existsQuiet(file)) {
      fail(check, "文件缺失（EVENT_ONLY 清单与仓库不一致，请同步更新本脚本）");
      continue;
    }
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n");
    const { keys, error } = triggerKeys(lines);
    if (error) {
      fail(check, error);
    } else {
      const bad = keys.filter((key) => !["push", "pull_request", "workflow_dispatch"].includes(key));
      if (bad.length > 0) fail(check, `出现超出 push/PR/dispatch 的事件触发器：${bad.join(", ")}`);
      else ok(check, `触发器限定为 ${keys.join(", ")}`);
    }
    if (/\$\{\{ *secrets\./.test(text)) {
      fail(check, "无秘密工作流引用了 secrets. 上下文");
    }
    if (/^ *environment:/m.test(text)) {
      fail(check, "无秘密工作流挂了 Environment");
    }
    const perms = topLevelPermissions(lines);
    if (perms === null) {
      fail(check, "缺少顶层 permissions 声明");
    } else if (perms.error) {
      fail(check, perms.error);
    } else if (!deepEqual(perms, { contents: "read" })) {
      fail(check, `permissions 必须恰为 contents: read，当前：${JSON.stringify(perms)}`);
    } else {
      ok(check, "无 secrets、无 Environment、permissions 恰为 contents: read");
    }
  }
}

// --------------------------------------------- 2. repository/ref 守卫 + 3. 权限
function checkGuardsAndPermissions() {
  for (const name of DISPATCH_ONLY) {
    const lines = readLines(join(WORKFLOW_DIR, name));
    const perms = topLevelPermissions(lines);
    if (perms === null || perms.error || Object.keys(perms).some((key) => key !== "contents")) {
      fail(`权限/${name}`, `顶层 permissions 必须只声明 contents，当前：${JSON.stringify(perms)}`);
    } else {
      ok(`权限/${name}`, `顶层 permissions = ${JSON.stringify(perms)}`);
    }
    let environmentJobs = 0;
    for (const job of jobBlocks(lines)) {
      const text = job.lines.join("\n");
      if (!/^ {4}environment:/m.test(text)) continue;
      environmentJobs++;
      if (!GUARD_PATTERN.test(text)) {
        fail(`守卫/${name}#${job.name}`, "挂 desktop-releases Environment 的作业缺少 repository/ref 守卫");
      } else {
        ok(`守卫/${name}#${job.name}`, "repository/ref 守卫在位");
      }
    }
    if (environmentJobs === 0) {
      fail(`守卫/${name}`, "未发现任何挂 desktop-releases Environment 的作业（清单或文件结构变化？）");
    }
  }
}

// --------------------------------------------- 4. 矩阵签名聚合（结构 + fixtures）
// build 作业 outputs（缩进 6）→ verify-release 聚合步骤 env（缩进 10）的精确契约
const EXPECTED_SIGNED_OUTPUTS = {
  "signed_aarch64-apple-darwin": "${{ steps.verified-apple.outputs.signed_aarch64-apple-darwin }}",
  "signed_x86_64-apple-darwin": "${{ steps.verified-apple.outputs.signed_x86_64-apple-darwin }}",
  "signed_x86_64-pc-windows-msvc": "${{ steps.verified-windows.outputs.signed_x86_64-pc-windows-msvc }}",
};
const EXPECTED_GATE_ENV = {
  APPLE_AARCH64_SIGNED: "${{ needs.build.outputs.signed_aarch64-apple-darwin }}",
  APPLE_X86_64_SIGNED: "${{ needs.build.outputs.signed_x86_64-apple-darwin }}",
  WINDOWS_SIGNED: "${{ needs.build.outputs.signed_x86_64-pc-windows-msvc }}",
};
const APPLE_BOTH_EXPRESSION =
  '[[ "$APPLE_AARCH64_SIGNED" == "true" && "$APPLE_X86_64_SIGNED" == "true" ]] && apple_signed=true';
const WINDOWS_EXPRESSION = '[[ "$WINDOWS_SIGNED" == "true" ]] && windows_signed=true';

function checkSigningAggregationStructure() {
  const lines = readLines(DESKTOP);
  const build = jobBlocks(lines).find((job) => job.name === "build");
  if (!build) {
    fail("签名聚合/结构", "build 作业缺失");
    return false;
  }
  const outputs = {};
  for (const line of build.lines) {
    const match = /^ {6}(signed_[A-Za-z0-9_-]+): (\$\{\{ .+ \}\})$/.exec(line);
    if (match) outputs[match[1]] = match[2];
  }
  if (!deepEqual(outputs, EXPECTED_SIGNED_OUTPUTS)) {
    fail("签名聚合/结构", `build outputs 与契约不一致：${JSON.stringify(outputs)}`);
  } else {
    ok("签名聚合/结构", "build 矩阵腿 signed_* outputs 精确映射 verified-apple / verified-windows");
  }

  const gate = stepRunBody(lines, SIGNING_STEP);
  if (gate.error) {
    fail("签名聚合/结构", gate.error);
    return false;
  }
  const stepStart = lines.findIndex((line) =>
    new RegExp(`^ *- name: ${escapeRegExp(SIGNING_STEP)}$`).test(line),
  );
  const stepText = lines.slice(stepStart, stepStart + 12).join("\n");
  for (const [key, value] of Object.entries(EXPECTED_GATE_ENV)) {
    // 聚合步骤的 env 键在缩进 10（步骤 6 → env 8 → 键 10）
    if (!stepText.includes(`          ${key}: ${value}`)) {
      fail("签名聚合/结构", `聚合步骤 env 映射被改动：${key} 应为 ${value}`);
    }
  }
  if (!gate.body.includes(APPLE_BOTH_EXPRESSION)) {
    fail("签名聚合/结构", "apple_codesign 必须同时要求两条 darwin 矩阵腿（&& 不可放宽）");
  }
  if (!gate.body.includes(WINDOWS_EXPRESSION)) {
    fail("签名聚合/结构", "windows_authenticode 聚合表达式被改动");
  }
  if (!gate.body.includes('"linux_native_signing": "not-applicable"')) {
    fail("签名聚合/结构", "signing.json 缺少 linux_native_signing 声明");
  }
  if (!checkFailedFor("签名聚合/结构")) {
    ok("签名聚合/结构", "聚合表达式契约成立（两条 darwin 腿 + windows 腿）");
    return true;
  }
  return false;
}

function checkSigningAggregationFixtures() {
  const lines = readLines(DESKTOP);
  const gate = stepRunBody(lines, SIGNING_STEP);
  if (gate.error) {
    fail("签名聚合/fixtures", gate.error);
    return;
  }
  let files;
  try {
    files = readdirSync(FIXTURE_DIR).filter((file) => file.endsWith(".json")).sort();
  } catch {
    fail("签名聚合/fixtures", `找不到 fixtures 目录 ${FIXTURE_DIR}`);
    return;
  }
  if (files.length === 0) {
    fail("签名聚合/fixtures", "fixtures 目录为空");
    return;
  }
  for (const file of files) {
    const label = `签名聚合/fixtures/${file}`;
    let fixture;
    try {
      fixture = JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8"));
    } catch (error) {
      fail(label, `fixture 不是合法 JSON：${error.message}`);
      continue;
    }
    const run = runBashStep({
      label: file.replace(/\.json$/, ""),
      body: gate.body,
      env: {
        ...fixture.env,
        RELEASE_TAG: fixture.releaseTag,
        SOURCE_SHA: fixture.sourceSha,
        IS_PRERELEASE: fixture.isPrerelease,
      },
    });
    try {
      if (run.exitCode !== fixture.expectExitCode) {
        fail(label, `期望退出码 ${fixture.expectExitCode}，实际 ${run.exitCode}；stderr：${run.stderr.trim().slice(0, 300)}`);
        continue;
      }
      if (run.recordedJson === null) {
        fail(label, "未通过 gh 上传 signing.json（stub 未记录到该资产）");
        continue;
      }
      if (!deepEqual(run.recordedJson, fixture.expectSigningJson)) {
        fail(label, `signing.json 与期望不一致：\n    实际 ${JSON.stringify(run.recordedJson)}\n    期望 ${JSON.stringify(fixture.expectSigningJson)}`);
        continue;
      }
      const banner = run.summary.includes("未签名产物");
      if (banner !== Boolean(fixture.expectUnsignedBanner)) {
        fail(label, `未签名横幅期望${fixture.expectUnsignedBanner ? "出现" : "不出现"}，实际${banner ? "出现" : "未出现"}`);
        continue;
      }
      if (fixture.expectGateMessage && !run.stdout.includes(fixture.expectGateMessage)) {
        fail(label, `stdout 未包含期望文案「${fixture.expectGateMessage}」`);
        continue;
      }
      if (fixture.expectStderrIncludes && !run.stderr.includes(fixture.expectStderrIncludes)) {
        fail(label, `stderr 未包含期望文案「${fixture.expectStderrIncludes}」`);
        continue;
      }
      ok(label, fixture.name);
    } finally {
      run.cleanup();
    }
  }
}

// --------------------------------------------- 5. 镜像 digest 汇总（fixtures）
const DIGEST_CASES = [
  {
    name: "build-push-action v6 原样输出（自带 sha256: 前缀）→ 归一渲染一次",
    digests: {
      ADMIN: `sha256:${"a".repeat(64)}`,
      CONSOLE: `sha256:${"b".repeat(64)}`,
      WEB: `sha256:${"c".repeat(64)}`,
      OPERATOR: `sha256:${"d".repeat(64)}`,
    },
    expectExit: 0,
  },
  {
    name: "裸 hex（无前缀）同样归一渲染",
    digests: {
      ADMIN: "e".repeat(64),
      CONSOLE: `sha256:${"b".repeat(64)}`,
      WEB: "c".repeat(64),
      OPERATOR: `sha256:${"d".repeat(64)}`,
    },
    expectExit: 0,
  },
  {
    name: "缺失 digest（腿失败/跳过）→ fail-closed 退出非零",
    digests: {
      ADMIN: `sha256:${"a".repeat(64)}`,
      CONSOLE: "",
      WEB: `sha256:${"c".repeat(64)}`,
      OPERATOR: `sha256:${"d".repeat(64)}`,
    },
    expectExit: 1,
    expectMissingRow: ["workpaw-admin-console"],
  },
  {
    name: "畸形 digest（双前缀 / 短 hex）→ fail-closed 退出非零",
    digests: {
      ADMIN: `sha256:sha256:${"a".repeat(64)}`,
      CONSOLE: "deadbeef",
      WEB: `sha256:${"c".repeat(64)}`,
      OPERATOR: `sha256:${"d".repeat(64)}`,
    },
    expectExit: 1,
    expectMissingRow: ["workpaw-admin", "workpaw-admin-console"],
  },
];

function checkDigestSummary() {
  const lines = readLines(SERVER_IMAGES);
  const step = stepRunBody(lines, DIGEST_STEP);
  if (step.error) {
    fail("digest 汇总/fixtures", step.error);
    return;
  }
  for (const item of DIGEST_CASES) {
    const label = `digest 汇总/fixtures — ${item.name}`;
    const run = runBashStep({
      label: "digest",
      body: step.body,
      env: {
        VERSION: "v0.4.0",
        IMAGE_NAMESPACE: "364950776",
        REGISTRY: "docker.io",
        ADMIN_DIGEST: item.digests.ADMIN,
        CONSOLE_DIGEST: item.digests.CONSOLE,
        WEB_DIGEST: item.digests.WEB,
        OPERATOR_DIGEST: item.digests.OPERATOR,
      },
    });
    try {
      const summary = run.summary;
      if (run.exitCode !== item.expectExit) {
        fail(label, `期望退出码 ${item.expectExit}，实际 ${run.exitCode}；stderr：${run.stderr.trim().slice(0, 300)}`);
        continue;
      }
      if (summary.includes("sha256:sha256:")) {
        fail(label, "summary 渲染出双重 sha256: 前缀");
        continue;
      }
      const adminHex = item.digests.ADMIN.replace(/^sha256:/, "");
      const adminValid = /^[0-9a-f]{64}$/.test(adminHex);
      // summary 表格行使用 $IMAGE_NAMESPACE/$image（不带 REGISTRY 前缀）
      if (adminValid && !summary.includes(`| \`364950776/workpaw-admin\` | \`sha256:${adminHex}\` |`)) {
        fail(label, "admin 行未按归一化后的裸 hex 渲染");
        continue;
      }
      for (const missing of item.expectMissingRow ?? []) {
        if (!summary.includes(`| \`364950776/${missing}\` | ⚠️ missing/invalid digest |`)) {
          fail(label, `summary 缺少 ${missing} 的 missing/invalid 行`);
        }
      }
      const published = [...summary.matchAll(/Published (\S+)@sha256:([0-9a-f]{64})/g)];
      if (item.expectExit === 0 && published.length !== 4) {
        fail(label, `Published 引用应为 4 条，实际 ${published.length}`);
        continue;
      }
      ok(label, `退出码 ${item.expectExit}，渲染符合契约`);
    } finally {
      run.cleanup();
    }
  }
}

// --------------------------------------- 6. server image attestation contract
function checkServerAttestations() {
  const lines = readLines(SERVER_IMAGES);
  const expectedJobs = ["admin-image", "console-image", "web-image", "operator-image"];
  for (const jobName of expectedJobs) {
    const job = jobBlocks(lines).find((item) => item.name === jobName);
    const label = `镜像 attestations/${jobName}`;
    if (!job) {
      fail(label, "镜像作业缺失");
      continue;
    }
    const buildStep = stepsOf(job).find((step) => step.name.startsWith("Build and push multi-arch"));
    if (!buildStep) {
      fail(label, "缺少 Build and push multi-arch 步骤");
      continue;
    }
    const steps = stepsOf(job);
    const buildEnd = steps.findIndex((step) => step.index > buildStep.index);
    const buildBlock = job.lines
      .slice(buildStep.index, buildEnd === -1 ? job.lines.length : steps[buildEnd].index)
      .join("\\n");
    for (const contract of ["provenance: mode=max", "sbom: true", "org.opencontainers.image.version=", "org.opencontainers.image.revision=", "org.opencontainers.image.source="]) {
      if (!buildBlock.includes(contract)) fail(label, `构建步骤缺少 ${contract} 元数据契约`);
    }
    if (!checkFailedFor(label)) ok(label, "OCI provenance=mode=max、SBOM 与 version/revision/source labels 均在位");
  }
}

// --------------------------------------- 7. web 镜像构建上下文排除契约
function checkWebContextExclusion() {
  const lines = readLines(SERVER_IMAGES);
  const web = jobBlocks(lines).find((job) => job.name === "web-image");
  if (!web) {
    fail("web 上下文排除", "web-image 作业缺失");
    return;
  }
  const steps = stepsOf(web);
  const buildStep = steps.find((step) => step.name.startsWith("Build and push multi-arch"));
  const ignoreStep = steps.find((step) => step.name === CONTEXT_STEP);
  if (!buildStep || !ignoreStep) {
    fail("web 上下文排除", `缺少构建步骤或「${CONTEXT_STEP}」步骤`);
    return;
  }
  if (ignoreStep.index > buildStep.index) {
    fail("web 上下文排除", "ignore 步骤必须位于构建步骤之前");
    return;
  }
  // 构建步骤自身的 with: 块（从该步骤起到下一步骤为止）
  const buildEnd = steps.findIndex((step) => step.index > buildStep.index);
  const buildBlock = web.lines
    .slice(buildStep.index, buildEnd === -1 ? web.lines.length : steps[buildEnd].index)
    .join("\n");
  if (!/context: workpaw-web\b/.test(buildBlock) || !/file: workpaw-web\/Dockerfile\.release\b/.test(buildBlock)) {
    fail(
      "web 上下文排除",
      "构建步骤的 context/file 与 ignore 文件位置不再对应（Dockerfile.release.dockerignore 须与 Dockerfile 同目录且在 context 根）",
    );
    return;
  }
  const heredoc = stepHeredoc(lines, CONTEXT_STEP, "IGNORE");
  if (heredoc.error) {
    fail("web 上下文排除", heredoc.error);
    return;
  }
  const rules = heredoc.content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  for (const pattern of [".git", "node_modules", "**/node_modules"]) {
    if (!rules.includes(pattern)) {
      fail("web 上下文排除", `ignore 规则缺少 ${pattern}（构建上下文会重新膨胀）`);
    }
  }
  const forbidden = rules.filter((rule) =>
    /^!?\/?(dist|nginx\.conf|package\.json|pnpm-lock\.yaml)(\/|$)/.test(rule),
  );
  if (forbidden.length > 0) {
    fail("web 上下文排除", `ignore 规则不得排除发布产物依赖：${forbidden.join(", ")}`);
  }
  if (rules.some((rule) => rule.startsWith("!"))) {
    fail("web 上下文排除", "ignore 规则使用了 ! 例外（契约要求纯排除清单；如需例外请同步更新本断言）");
  }
  if (!checkFailedFor("web 上下文排除")) {
    ok("web 上下文排除", `Dockerfile.release.dockerignore 于构建步骤之前生成，排除：${rules.join(" ")}`);
  }
}

// ---------------------------------------------------------------- main
console.log("workpaw-releases 发版流水线契约（离线静态校验）");
console.log("");

checkTriggerBoundaries();
checkGuardsAndPermissions();
if (checkSigningAggregationStructure()) {
  checkSigningAggregationFixtures();
}
checkDigestSummary();
checkServerAttestations();
checkWebContextExclusion();

console.log("");
if (failures.length > 0) {
  console.error(`✗ ${failures.length} 项契约被破坏：`);
  for (const entry of failures) console.error(`  - ${entry}`);
  process.exit(1);
}
console.log("✓ 全部契约成立（触发边界 / 守卫 / 权限 / 签名聚合 fixtures / digest 汇总 fixtures / OCI provenance+SBOM attestations / web 上下文排除）。");
