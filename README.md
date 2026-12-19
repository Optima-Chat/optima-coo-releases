# Optima COO 发布

Optima COO 桌面客户端的安装包和自动更新源。

- 安装包：在 [Releases](https://github.com/Optima-Chat/optima-coo-releases/releases) 下载最新版本的 `.dmg`（Apple 芯片 Mac）。
- 已安装的 App 会从这里的 `latest-mac.yml` 检查并下载更新。

这个仓库只放由发版流程上传的产物和下面的同步 workflow，不放 App 源代码，也不接受 issue 和 PR。

## 同步

每个版本的安装包先上传到下载站 `https://desktop.yzsgo.com/optima-coo/`。发版流程随后向本仓库发送 `repository_dispatch`（事件类型 `coo-release`），由 [`sync-release`](.github/workflows/sync-release.yml) workflow 运行 [`scripts/sync-release.mjs`](scripts/sync-release.mjs)：

1. 按 tag 拼出固定的 10 个文件名。payload 里两份 digests 必须正好列出这 10 个文件。
2. 从下载站公网地址下载 6 个安装包文件（`.dmg`、`.zip`、`.exe` 和各自的 `.blockmap`），另外 4 个小文件（`latest-mac.yml`、`latest.yml`、`SHA256SUMS.txt`、`SHA256SUMS-Windows.txt`）取自 payload。每个文件的 SHA-256 都必须和 digests 一致，不一致的文件不上传。
3. 草稿不存在时新建；已经公开的 Release 不会被写入。草稿上已有且 digest 一致的文件会跳过，不一致或没传完的只删掉这一个再重传。
4. 核对草稿上 10 个文件的 GitHub digest。每日版本随后公开；只有没有更高版本的已公开 Release 时，才把它设为 Latest。手动发的版本停在核对过的草稿，确认后再执行 `gh release edit v<版本> --repo Optima-Chat/optima-coo-releases --draft=false --latest` 公开。

workflow 只有本仓库的 `contents: write` 权限，不保存任何云服务凭据。同步失败时，在这次运行上点「Re-run failed jobs」，已经传好的文件会跳过。

本地测试：`node --test scripts/`
