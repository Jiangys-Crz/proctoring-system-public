# 独立判题节点

在每台判题机上部署一套工作服务和 Linux 执行沙箱。监考后台保存题库、排队和成绩，通过 HTTPS 向节点发送提交并接收结果。支持题目版本缓存的节点首次测评某版本时接收测试数据，此后同一版本的提交可复用缓存。每节点缓存上限为 64 MiB 和 24 个题目版本，重启后会随提交重新填充。每次测评仍使用独立临时目录。节点无需连接监考数据库。

## 启动节点

使用带 Linux cgroup、命名空间和 seccomp 支持的 Linux 主机，以及 Docker Engine 和 Docker Compose。从本仓库根目录执行以下命令。每台机器单独生成密钥，已有密钥的机器沿用同一文件。

```sh
umask 077
judge_env="$HOME/.proctor-judge.env"
if [ ! -e "$judge_env" ]; then
    (set -C; { printf 'NATIVE_JUDGE_TOKEN='; openssl rand -hex 32; } > "$judge_env")
fi
docker compose --env-file "$judge_env" -f deployment/native-judge/docker-compose.yml up -d --build --wait
```

独立节点要求设置 `NATIVE_JUDGE_TOKEN`。工作服务默认绑定宿主机 `127.0.0.1:4037`，由同机 HTTPS 反代访问。可通过环境文件中的 `NATIVE_JUDGE_HOST_PORT` 更换端口。反代在另一台电脑时，将 `NATIVE_JUDGE_BIND_ADDRESS` 改为节点的专用内网地址，并在宿主机防火墙仅放行反代服务器。执行沙箱的 `5050` 端口仅在节点的独立 Docker 网络内使用。Docker Engine 28 之前的版本存在同一二层网络可访问回环发布端口的限制，使用旧版时另外在宿主机防火墙限制这个端口。 [Docker 端口发布说明](https://docs.docker.com/engine/network/port-publishing/)

每台节点都可以在自己的环境文件中设置 `NATIVE_JUDGE_MAX_CONCURRENCY`，默认 4，范围 1–32。同一数值用于工作服务和 go-judge 执行沙箱，调整后更新整套节点。根据该机器的内存及目标用例调整 `NATIVE_JUDGE_WORKER_MEMORY_LIMIT`、`NATIVE_JUDGE_SANDBOX_MEMORY_LIMIT` 和 `NATIVE_JUDGE_SANDBOX_SHM_SIZE`，默认分别为 `640m`、`1100m`、`128mb`。后台设置的并发受本机上限约束。每份提交仍使用各自的临时目录和运行环境，单份提交的测试用例依次评测。 [go-judge 并发配置](https://docs.goj.ac/configuration)

## 接入监考后台

在判题机宿主机上的 Caddy 配置 HTTPS 域名。以下示例转发状态和判题接口，转发地址需与工作服务的回环端口一致。

```caddyfile
judge-1.example.org {
    @judge path /health /judge
    handle @judge {
        reverse_proxy 127.0.0.1:4037 {
            transport http {
                response_header_timeout 11m
            }
        }
    }
    handle {
        respond 404
    }
}
```

监考服务器使用远程节点时，启动 Web 服务和它们的 Compose 依赖。使用 Caddy 的部署由宿主机上的 [Caddy 入口](../CADDY_GATEWAY.md) 转发流量。

```sh
docker compose up -d web client-web
# 使用宿主机 Caddy 的部署
docker compose --env-file .env.caddy -f docker-compose.caddy.yml up -d web client-web
```

在监考后台进入「系统设置 → 判题机管理」，添加每台节点的 HTTPS 地址、对应的 `NATIVE_JUDGE_TOKEN` 和所需并发，保存后检查连接。专用远程节点的配置可移除默认同机节点。不同机器使用自己的域名和密钥。内网证书的信任链需配置到监考服务器。反代须转发 `Authorization` 和 `x-proctor-judge-concurrency`，Caddy 默认保留这些请求头。包含题目版本和答案附件的判题上传可达 84 MiB，设有请求体上限的反代须至少允许 `88080384` 字节。 [Caddy 反向代理说明](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

`GET /health` 和 `POST /judge` 使用 `Authorization: Bearer <密钥>`。沙箱就绪时健康接口返回 HTTP 200，沙箱不可用时返回 503。新版 `/health` 返回节点硬上限 `maxConcurrency` 和在途任务数 `activeSubmissions`。判题请求可用 `x-proctor-judge-concurrency` 指定 1–32 的整数，缺省按 1 处理。节点槽位或并发接收请求体的预算用尽时，返回 429 和 `Retry-After: 1`，监考后台保留任务并稍后派发。密钥未配置的连接方式适用于同一份监考 Compose 内部的判题网络。

部署新版后台前，先更新判题工作服务和沙箱，确认 `/health` 返回 `testlibComparatorsOnly: true`、`answerFileUpload: true` 和 `submissionLanguages`。语言列表包含 `cc.cc23`、`c.c23`、`py.pypy3`、`java.java21`，分别使用 GCC 14 的 C++23、Clang 19 的 C23、PyPy3 和 OpenJDK 21。手工管理数据库结构的部署需先应用 `deployment/migrations/20261130-submission-answer-files.sql`。传统题和提交答案题由 testlib 比较器判分，内置标准比较器沿用 Hydro 传统比较的换行和行尾空白规则。单文件提交可使用文本或附件，多文件提交使用 ZIP，答案附件上限为 8 MiB。

监考后台每个 Web 进程默认同时派发最多 32 项测评。可通过监考服务器的 `NATIVE_JUDGE_MAX_IN_FLIGHT` 调整至 1–32，已有显式配置继续生效。实际同时运行数量受在线节点和各节点并发约束。提交和重判主动唤醒队列，空闲时备用检查间隔逐步放宽至最多约 5 秒。
