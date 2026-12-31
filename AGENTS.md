# Agent instructions

## 发布安全边界

- `workpaw-releases` 是公开制品与自动构建编排仓库，不是 Desktop 源码仓库。绝不在此提交、缓存、上传或公开 `workpaw-desktop` 源代码或历史。
- 只允许 `.github/workflows/build-desktop-release.yml` 从 `main` 的手动 dispatch 读取 `desktop-releases` Environment 秘密并构建 macOS arm64/x64、Windows x64 与 Linux x64/arm64（信创鲲鹏/飞腾）；禁止加入 push、PR 或外部事件触发器。
- `.github/workflows/build-server-images.yml` 同样只允许从 `main` 的手动 dispatch，从 `desktop-releases` Environment 读取 `WORKPAW_IMAGE_SOURCE_TOKEN`（私有源码检出）与 `DOCKERHUB_USERNAME`/`DOCKERHUB_TOKEN`（镜像推送），将 admin/admin-console/web/operator 服务器镜像发布到 `docker.io/364950776`；同样禁止 push、PR 或外部事件触发器，且绝不检出 `workpaw-desktop` 源码。
- `.github/workflows/hub-maintenance.yml` 同样只允许从 `main` 的手动 dispatch，使用同一 `desktop-releases` Environment 的 `DOCKERHUB_USERNAME`/`DOCKERHUB_TOKEN` 维护 `docker.io/364950776`：镜像上游 qwenpaw 实例运行时、切换仓库 Public 可见性、删除废弃 tag、删除废弃仓库（删除要求 confirm 输入与仓库名逐字一致）；同样禁止 push、PR 或外部事件触发器，不检出任何源码，凭据仅限该 Environment。
- 私有源码令牌、Tauri updater 私钥和任何 Apple 凭据只允许作为 `desktop-releases` Environment 秘密；服务器镜像推送与 Docker Hub 仓库维护凭据同样只允许放在 `desktop-releases` Environment。禁止添加仓库级发布秘密，禁止复制跨仓库发布写入令牌。
- Release 只在草稿制品、`latest.json`、五个原生平台条目、签名和公开 URL 校验成功后发布；`latest.json` 只能引用本 Release 的静态下载 URL，禁止 GitHub REST API 制品 URL，避免客户端匿名下载返回 `403`；不要绕过该校验或覆盖已发布版本。
- 工作流没有人工审批门禁。只有受信任发布维护者可拥有本仓库写权限或手动触发工作流；任何 `.github/workflows/**` 改动必须仔细审查。

## 测试约定（2026-11-25 起，取代「不新增测试」旧约定）

本仓库无产品源码，测试门禁体现为：工作流改动的静态校验（actionlint/yamllint 等适用检查）+ 真实 dispatch 冒烟（构建产物、签名、`latest.json` 校验流程），改动必须验证通过后才能交付。日常改动默认不使用 TDD。保留制品签名校验、安全与静态检查——它们是本仓库的「测试体系」本体。

- 离线静态门禁：`node scripts/check-release-workflows.mjs`（零依赖、不触发任何 workflow）校验触发边界 / repository-ref 守卫 / 权限最小化 / 矩阵签名聚合 fixtures / 镜像 digest 汇总 fixtures / OCI provenance+SBOM attestations / web 镜像构建上下文排除；`node scripts/test-release-plan.mjs` 校验 ReleasePlan/artifact provenance（resolved SHA、exact toolchain、SBOM/SLSA subject、Ed25519 签名与 digest）fixtures。由 push/PR 的 `static-checks.yml` 执行（另跑钉版 actionlint）。任何 `.github/workflows/**` 改动必须先在本地跑过它们。
