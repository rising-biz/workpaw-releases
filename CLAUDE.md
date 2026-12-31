# workpaw-releases

WorkPaw Desktop 的公开制品分发与自动构建编排仓库。它只包含发布工作流、签名安装包、更新包和 Tauri `latest.json`，绝不提交或存放私有 Desktop 产品源码、源代码历史或构建源码副本。

## 发布工作流边界

- `.github/workflows/build-desktop-release.yml` 只能手动从 `main` 运行，并只构建 macOS arm64、macOS x64、Windows x64 与 Linux x64/arm64（信创鲲鹏/飞腾）；运行不需要人工审批。
- `.github/workflows/build-server-images.yml` 同样只能手动从 `main` 运行：从 `desktop-releases` Environment 读取 `WORKPAW_IMAGE_SOURCE_TOKEN` 与 `DOCKERHUB_USERNAME`/`DOCKERHUB_TOKEN`，把服务器镜像（workpaw-admin、workpaw-admin-console、workpaw-web、workpaw-operator，amd64+arm64）发布到 `docker.io/364950776`；绝不检出 `workpaw-desktop` 源码。
- `.github/workflows/hub-maintenance.yml` 同样只能手动从 `main` 运行：使用同一 `desktop-releases` Environment 的 `DOCKERHUB_USERNAME`/`DOCKERHUB_TOKEN` 维护 `docker.io/364950776`（镜像上游 qwenpaw 实例运行时、切仓库 Public、删废弃 tag/仓库，删除要求 confirm 与仓库名逐字一致）；不检出任何源码。
- 私有 `rising-biz/workpaw-desktop` 仅由 `desktop-releases` Environment 中最小权限的 `WORKPAW_DESKTOP_READ_TOKEN` 临时检出到 GitHub 托管运行器；服务器镜像工作流检出的 admin/web/operator 源码同样使用 Environment 中最小权限的 `WORKPAW_IMAGE_SOURCE_TOKEN`。
- Tauri updater 私钥、私钥密码和任何 Apple 凭据只能放在 `desktop-releases` Environment；Docker Hub 推送与仓库维护凭据同样只能放在 `desktop-releases` Environment。禁止添加仓库级发布秘密。
- 公开 Release 只能使用本仓库的 `GITHUB_TOKEN` 写入；禁止引入跨仓库的发布写入令牌。
- 发布前必须验证私有标签、不可变提交、版本、五个原生 manifest 条目、签名、公开 URL 和上传资产。`latest.json` 只能使用本 Release 的静态 `github.com/.../releases/download/...` URL，禁止 GitHub REST API 制品 URL，避免客户端匿名下载收到 `403`。失败只保留草稿 Release。
- 不能通过拉取请求、推送或外部事件触发携带秘密的构建。拥有仓库写权限的人能手动触发使用 Environment 秘密的构建，必须仅限受信任发布维护者，并审查 `.github/workflows/**` 的任何改动。

## 测试约定（2026-11-25 起，取代「不新增测试」旧约定）

本仓库无产品源码，测试门禁体现为：工作流改动的静态校验（actionlint/yamllint 等适用检查）+ 真实 dispatch 冒烟（构建产物、签名、`latest.json` 校验流程），改动必须验证通过后才能交付。日常改动默认不使用 TDD。保留制品签名校验、安全检查及其他适用的静态检查——它们是本仓库的「测试体系」本体。

离线静态门禁：`node scripts/check-release-workflows.mjs`（零依赖、不触发任何 workflow）校验触发边界 / repository-ref 守卫 / 权限最小化 / 矩阵签名聚合 fixtures / 镜像 digest 汇总 fixtures / OCI provenance+SBOM attestations / web 镜像构建上下文排除；`node scripts/test-release-plan.mjs` 校验 ReleasePlan/artifact provenance（resolved SHA、exact toolchain、SBOM/SLSA subject、Ed25519 签名与 digest）fixtures。由 push/PR 的 `static-checks.yml` 执行（另跑钉版 actionlint）。任何 `.github/workflows/**` 改动必须先在本地跑过它们。
