# GoodJob CRM Docker 镜像发布与服务器更新（已迁移）

> **本文件已废弃，不要再按它操作。** 保留此页只为指向正确位置。

## 为什么废弃

本页原先描述的流程基于 `GoodJob_github` 这份**过期快照**（1.4.8 / 1.7.4 基线），存在三个硬伤：

1. **源码基线错误**：`GoodJob_github` 比主线少 142 个文件（`app-settings.ts`、
   `ai-web-search-policy.ts`、`advanced-document-templates.ts`、
   `backend/resources/document-templates/*`、`agent-skills/development-email/` 等）。
   用它构建出来的镜像缺 1.9.1 功能，推到生产等于降级。
2. **镜像平台错误**：本机是 `arm64`，服务器是 `x86_64`。原流程用 `docker build`（不带
   `--platform`），会构建出服务器跑不起来的 arm64 镜像。
3. 文中写的 `git push origin main` 也不成立：gitee 的 `sendoh-huang/GoodJob` **只有 `master`
   一个分支，没有 `main`**。

## 正确的流程在哪

**权威手册（私人仓库自带，请以它为准）：**

```text
~/Desktop/GoodJob/GoodJob_private/docs/GoodJob-CRM-开发发布镜像与服务器部署更新手册.md
```

它覆盖首次安装、宝塔反向代理与 HTTPS、40 个公测账号预置、备份回滚、13 类常见故障排查。
正文以 `1.5.13` 为示例，读时把版本号替换为当前版本。

## 三步速查（细节以权威手册为准）

```bash
# 1) 开发电脑：编译 + 构建 + 推送三个 linux/amd64 镜像
cd ~/Desktop/GoodJob/GoodJob_private
./deploy/docker-compose/publish-images.sh <版本号>      # 例 1.9.1

# 2) 开发电脑：生成服务器部署包（只含 compose 与脚本）
./deploy/docker-compose/build-registry-package.sh <版本号>

# 3) 服务器：拉镜像、备份、迁移、启动、健康检查
cd /root/GoodJob-CRM-Registry-<版本号>
./update-registry.sh <版本号>
```

**版本号 = `frontend/public/product-config.json` 的 `version`，不带日期后缀。**

固定信息：

```text
私人源码目录：/Users/sendohakria/Desktop/GoodJob/GoodJob_private
私人 SVN：    svn://gitee.com/sendoh-huang/good-job-private
ACR：         crpi-f1g4pi9vyexdaer5.cn-hongkong.personal.cr.aliyuncs.com/kevin_goodjobcrm
镜像：        backend / communication / gateway（统一同一版本号）
架构：        linux/amd64
生产域名：    www.youwilldoagoodjob.top
服务器入口：  http://127.0.0.1:4188（只监听本机，由宝塔 Nginx 反代）
持久目录：    /opt/goodjobcrm/shared
```
