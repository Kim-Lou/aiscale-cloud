# AIScale Cloud Docker 部署

此配置面向运行 Docker Engine 和 Docker Compose v2 的 Linux 主机。Compose 启动 PostgreSQL 16，运行数据库迁移，再启动 Node.js 服务及 CPU 分类进程。现有 Nginx 继续负责 `scale.qlzjgz.cn` 的 HTTPS。应用端口只映射到宿主机回环地址，数据库端口仅在 Compose 网络可用。

管理台、设备 API、Python 分类进程和模型权重都在同一个应用镜像内。Node.js 接收称重记录并写入 PostgreSQL 任务队列，随后由同一容器内的分类进程读取照片、执行推理并写回称重结果。分类进程无需监听 HTTP 端口。

以下命令在 `aiscale-cloud/` 项目根目录执行。首次部署使用独立 PostgreSQL 数据卷。已有生产数据库需先安排数据迁移和恢复验证。

## 准备凭据和权重

首次部署时创建 `docker/.env`。为数据库所有者和运行角色分别生成一个随机十六进制密码，以便直接用于连接 URL。

```bash
(umask 077; cp docker/.env.example docker/.env; chmod 600 docker/.env)
openssl rand -hex 32
openssl rand -hex 32
```

将两次输出分别填入 `POSTGRES_PASSWORD` 和 `AISCALE_DB_PASSWORD`，使用受信任的 `best_trash_classifier.pth` 构建镜像。默认从工作区的 `sofeware/model/` 读取权重。若构建机上的权重存放在别处，在 `docker/.env` 中把 `MODEL_DIR` 设为权重所在目录的绝对路径。镜像内含 CPU 推理依赖和只读权重文件，运行时无需挂载模型。保留原始权重的 SHA-256，以便核对部署版本。

`AISCALE_ADMIN_ORIGIN` 填管理台的完整 HTTPS 来源，末尾不加斜杠。留空时仅提供设备 API 和健康检查。Compose 环境变量可由具有 Docker 管理权限的用户查看。保护 `docker/.env`，并限制 Docker 管理权限。

## 启动与验收

```bash
dc() { docker compose --env-file docker/.env -f docker/compose.yaml "$@"; }
dc config -q
dc up -d --build --wait
dc ps -a
dc logs migrate
curl -fsS http://127.0.0.1:18081/healthz
dc exec db psql -U aiscale_owner -d aiscale -c \
  "SELECT ready, seen_at FROM classifier_health;"
```

健康接口应返回 `{"status":"ok"}`。等分类进程读入权重后，`classifier_health` 应显示 `ready=true` 和近期更新时间。上传一笔带实拍图的 Edge 称重记录，确认返回 HTTP 201，随后在称重历史核对垃圾类型、桶容量和分类状态。模型就绪与实际推理分别验收。

在部署主机上建档设备，并将命令输出的令牌保存到对应 Edge 的受保护配置。

```bash
dc exec app node src/provision-device.js test-station test-user test-device 50000
```

## 首装包由本地构建

在阿里云主机运行 `uname -m`。若输出 `x86_64`，打包目标用 `linux/amd64`。若输出 `aarch64`，用 `linux/arm64`。本地 Docker 需要支持该目标架构和 `docker image save --platform`。

在本机的 `aiscale-cloud/` 根目录运行其中一条。权重放在其他目录时，可在架构参数后传入该目录。

```bash
./docker/package-first-install.sh linux/amd64
# ARM64 服务器改用 ./docker/package-first-install.sh linux/arm64
```

将生成的 `dist/aiscale-cloud-first-*.tar.gz` 上传到阿里云。包内有应用镜像、内置模型、PostgreSQL 镜像、Compose 和 Nginx 配置。它包含模型权重，按权重文件的访问权限管理。以下以 AMD64 包为例，在阿里云的部署目录执行。

```bash
tar -xzf aiscale-cloud-first-amd64.tar.gz
docker image load -i images.tar.gz
(umask 077; cp docker/.env.example docker/.env; chmod 600 docker/.env)
```

按前面的凭据说明填写 `docker/.env`，保持 `AISCALE_IMAGE` 未设置。此时无需在服务器准备项目源码或 `MODEL_DIR`。

```bash
dc() { docker compose --env-file docker/.env -f docker/compose.yaml "$@"; }
dc config -q
dc up -d --no-build --pull never --wait
```

启动后按本文步骤初始化管理员、接入 Nginx 并验收自动分类。

## GitHub 版本更新

以 `aiscale-cloud/` 为 GitHub 仓库根目录，提交源码、Docker 配置及 `.github/workflows/publish-image.yml`。使用私有仓库和私有 GHCR 软件包保存受信任的模型及镜像。权重文件作为同仓库的 GitHub Release 附件维护，文件名为 `best_trash_classifier.pth`。应用代码和模型可以分别发布。

在仓库的 Actions 变量中设置以下值。

| 变量 | 用途 |
|---|---|
| `AISCALE_PLATFORM` | 阿里云服务器架构，`linux/amd64` 或 `linux/arm64` |
| `AISCALE_MODEL_RELEASE_TAG` | 权重所在的 Release 标签，例如 `model-v1` |
| `AISCALE_MODEL_SHA256` | 对原权重计算的小写十六进制 SHA-256 |

发布应用时推送一个新标签，例如 `app-v1.0.0`。Actions 按配置下载并校验模型，复用 Docker 构建缓存，然后将应用镜像发布到 `ghcr.io/<仓库所有者>/<仓库名>:app-v1.0.0`。从 GitHub 更新模型时，发布一个新的模型 Release，更新模型标签和摘要变量，再推送新的应用版本标签。

确认 GitHub Actions 发布成功后，在阿里云完成以下步骤。

1. 备份 PostgreSQL，保留原来的 Compose 项目名、部署目录、数据库卷和 `docker/.env`。
2. 使用有 GHCR 读取权限的凭证登录 `ghcr.io`。如果该版本改了部署配置，从相同的 GitHub 应用标签同步 `docker/compose.yaml`、初始化脚本及对应 Nginx 配置。保持本机 `docker/.env`。
3. 在 `docker/.env` 将 `AISCALE_IMAGE` 设置为此次发布的版本镜像。然后显式拉取该镜像并启动现有 Compose 项目。

```bash
docker pull ghcr.io/owner/repository:app-v1.0.0
dc config -q
dc up -d --no-build --pull never --wait
```

更新后检查健康接口和模型就绪状态，再上传一笔带图记录核对自动分类。如果需要回滚，将 `AISCALE_IMAGE` 改回上一个已验证的镜像版本。若新版已执行不兼容的数据库迁移，按备份恢复流程处理后再启动旧版。

## 初始化管理员

启用管理台时，在部署主机直接初始化首个管理员。Nginx 配置封闭了公网 `/auth/setup`。下面的 Bash 命令交互读取管理员密码，长度为 12–128 字符。它使用 Compose 中的 HTTPS 来源匹配应用的管理入口，并且只输出 HTTP 状态。

```bash
read -r -s -p '初始管理员密码：' aiscale_admin_password
printf '\n'
printf '%s' "$aiscale_admin_password" | dc exec -T app node -e '
const password = require("node:fs").readFileSync(0, "utf8");
const origin = process.env.AISCALE_ADMIN_ORIGIN;
if (!origin) throw new Error("AISCALE_ADMIN_ORIGIN is required");
const body = JSON.stringify({id: "admin", password});
const request = require("node:http").request("http://127.0.0.1:8080/auth/setup", {
  method: "POST",
  headers: {
    Host: new URL(origin).host, Origin: origin,
    "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
  },
}, response => {
  console.log("HTTP", response.statusCode);
  if (response.statusCode !== 200) process.exitCode = 1;
  response.resume();
});
request.on("error", error => {
  console.error(error.message);
  process.exitCode = 1;
});
request.end(body);'
unset aiscale_admin_password
```

HTTP 200 表示创建成功，HTTP 409 表示数据库已存在管理员。

## 接入现有 Nginx

### Nginx 运行在 `sg-nginx` 容器内

两套 Compose 通过外部 Docker 网络 `aiscale-proxy` 连接。Cloud 的 `app` 加入该网络并使用别名 `aiscale-cloud-app`。Nginx 将 HTTPS 请求转发到 `aiscale-cloud-app:8080`。PostgreSQL 和迁移容器继续使用 Cloud 项目的内部网络。

在服务器上将 [Cloud 网络覆盖配置](../docker/compose.sg-nginx.yaml) 放入 `/home/aiscale-cloud/docker/`。将 `sg-nginx/compose.aiscale.yaml` 和 `sg-nginx/nginx/scale-https-aiscale.conf.template` 上传到 `/home/sg-nginx` 下的对应路径。已导入首装包的服务器只需同步这些小文件。

```bash
sudo docker network inspect aiscale-proxy >/dev/null 2>&1 ||
  sudo docker network create aiscale-proxy

cd /home/aiscale-cloud
dc() {
  sudo docker compose --env-file docker/.env \
    -f docker/compose.yaml -f docker/compose.sg-nginx.yaml "$@"
}
dc config -q
dc up -d --no-build --pull never --wait
curl -fsS http://127.0.0.1:18081/healthz
```

管理台启用时，按前一节先初始化管理员，随后再启用 HTTPS 转发。用新模板替换原有占位站点配置，避免同一个域名出现两个 HTTPS server 块。现有证书和 ACME 验证目录继续使用。

```bash
cd /home/sg-nginx
sudo cp -n nginx/conf.d/scale-https.conf nginx/scale-https.placeholder.bak
sudo cp nginx/scale-https-aiscale.conf.template nginx/conf.d/scale-https.conf
proxy() { sudo docker compose -f compose.yaml -f compose.aiscale.yaml "$@"; }
proxy config -q
proxy run --rm --no-deps --pull never nginx nginx -t
proxy up -d --no-build --pull never nginx
curl -fsS https://scale.qlzjgz.cn/healthz
```

以后发布新版本时继续合并 Cloud 和 Nginx 各自的网络覆盖配置。如果需要恢复原 HTTPS 占位页，把备份复制回 `nginx/conf.d/scale-https.conf`，执行配置检查并重载 Nginx。

### Nginx 直接运行在宿主机

将 [限流配置](../docker/nginx/rate-limits.conf) 加入 Nginx 的 `http` 块，将 [代理配置](../docker/nginx/site-locations.conf) 加入该域名现有的 HTTPS `server` 块。保留证书和 HTTPS 监听设置，移除该虚拟主机用于验证域名的占位响应。若改了 `AISCALE_HTTP_PORT`，同步更新 `proxy_pass` 端口。通过 `nginx -t` 后再重载。

从客户端访问 `https://scale.qlzjgz.cn/healthz`，确认收到应用返回的 JSON。启用管理台时，用浏览器登录，检查称重历史和照片；公网 `/auth/setup` 应返回 404。

## 更新与恢复

升级前保留旧镜像、配置、模型权重及数据库备份。数据库卷保存称重记录、照片、账户与任务。备份可以用下面的命令导出，放入受保护的备份位置并定期演练恢复。

```bash
(umask 077; dc exec -T db pg_dump -U aiscale_owner -d aiscale -Fc > aiscale.dump)
```

更新时先构建镜像，再运行迁移和应用。迁移失败时先查看 `dc logs migrate`，修正问题后重试。保留 PostgreSQL 数据卷。修改已初始化实例的数据库密码需同时在 PostgreSQL 中轮换角色密码，更新 `.env` 后重建相应容器。

迁移 021 为[导出称重历史](README.md#导出称重历史)新增操作记录表和分页索引，保留已有称重记录及照片。索引创建期间可能短暂阻塞写入，大表请预留维护时间。沿用现有 Node.js 24 镜像，无新增依赖。升级后确认 `GET /healthz` 返回 200，登录管理台试导出一条记录并查看导出历史。回退到支持迁移 020 的应用时可保留新表及索引，旧版不会显示导出入口。

迁移 020 为[称重历史单条删除](README.md#删除一条称重记录)增加删除时间及操作人。全部实例切换到新版、`GET /healthz` 返回 200 后再使用删除功能。旧版管理台会重新显示已删除的记录和照片。已使用删除功能的环境应回退到仍支持删除标记的版本。如果只能回退到更早版本，先关闭管理台访问，恢复兼容版本并核对已删除记录的详情及照片均返回 404 后再开放。

分类服务长期未就绪时查看 `dc logs app`，检查镜像内的权重和模型兼容性。更新权重时重新构建并部署镜像，再验证一笔实际推理。


### 复用现有镜像更新源码

适用于应用依赖、基础镜像和模型均沿用在役版本的发布。在阿里云将指定 GitHub 提交检出到独立目录，保证容器可读。使用该提交中的 `docker/compose.source.yaml` 作为生产 Compose 的最后一个覆盖文件，并通过 `AISCALE_SOURCE_DIR` 传入检出的绝对路径。继续使用现有环境文件、Compose 项目和网络配置。

发布顺序为校验 Compose 配置、备份并检查 PostgreSQL 备份、运行迁移，再仅重建应用容器。镜像沿用现有版本，应用容器以只读方式挂载新提交的源码目录。
### 阿里云一键更新与回滚

适用于已运行的 sg-nginx 部署，要求 Linux、Python 3.8+、Git 和支持 up --wait 的 Docker Compose v2+。仅发布与在役镜像依赖兼容、数据库迁移向后兼容的 main 提交。镜像、模型、依赖、网络或破坏性迁移变更须另行安排。先核对 main 的变更，确保部署目录仅受信任的管理员可写。

首次安装或升级脚本时执行以下命令。保留服务器原有的 docker/.env、compose.yaml 和 compose.sg-nginx.yaml。

```bash
(
  set -eu
  cd /home/aiscale-cloud
  repo=$(mktemp -d)
  git clone --depth 1 --branch main https://github.com/Kim-Lou/aiscale-cloud.git "$repo"
  sudo install -m 644 "$repo/docker/compose.source.yaml" docker/compose.source.yaml
  for name in update rollback version; do
    sudo install -m 755 "$repo/docker/release.py" "$name.sh"
  done
  sudo ./version.sh
)
```

日常操作每次选择一条执行。

```bash
cd /home/aiscale-cloud
sudo ./update.sh     # 更新至执行时的 main
sudo ./version.sh    # 实际容器、健康状态和可回退的版本链，最新在前
sudo ./rollback.sh   # 回退一级，连续调用继续向前回退
```

首次更新记录当前镜像和已有的源码挂载目录。镜像内置版本显示 baseline。请保留原挂载目录、运行镜像及 .aiscale-releases 下所有源码、历史和备份，定期检查磁盘空间。不要同时使用其他部署方式。更新锁防止脚本并发操作。

更新前通过 pg_dump -Fc 备份 aiscale 库，用 pg_restore --list 检查归档目录，备份位于 .aiscale-releases/各次发布目录/before.dump。目录检查不能替代完整恢复演练。下载、备份或迁移失败时不切换应用。切换期间会短暂中断，脚本等待容器健康检查最多 120 秒并核对镜像和挂载。失败时尝试恢复切换前的应用，更新命令仍返回失败。若中断或恢复失败，排查磁盘、镜像和应用日志后用 rollback.sh 重试未完成的恢复。

回滚不撤销迁移，也不覆盖新增称重记录。遇到不兼容迁移时需单独评估数据库恢复及新增数据保留。更新后仍需检查分类服务就绪并验证实际称重上传。

本地验证可在已准备好 aiscale-cloud:local 和 postgres:16-bookworm 镜像的开发机运行 bash test/release.sh。测试使用独立 Compose 项目和临时数据库，模拟新版健康检查失败。

#### 命令输出与日志

三个命令默认显示中文状态和 7 位提交号。version.sh 先核对实际运行的镜像和源码目录，再显示版本记录时间及可回滚版本。记录时间取自发布历史，回滚后显示该版本原有的记录时间。首次登记前显示未登记。更新和回滚按步骤显示进度，最后显示切换结果。若自动恢复成功，原更新命令仍返回失败。

已有部署只需重新安装三个脚本即可切换输出格式，不用重启应用。update.sh 更新应用源码，不会替换服务器根目录中的管理脚本。查看详细日志请在部署目录执行 `sudo tail -n 40 .aiscale-releases/release.log`。日志包含命令、路径和错误信息，请限制访问并按需轮转。输出格式可用 `python3 test/release-output.py` 验证。
