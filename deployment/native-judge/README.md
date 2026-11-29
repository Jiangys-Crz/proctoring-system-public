# 独立判题节点

在每台判题机上部署一套工作服务和 Linux 执行沙箱。监考后台保存题库、排队和成绩，通过 HTTPS 把一次测评需要的代码和测试数据发给节点，再接收结果。节点无需连接监考数据库。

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

独立节点要求设置 `NATIVE_JUDGE_TOKEN`。工作服务每次处理一个任务，在宿主机监听 `127.0.0.1:4037`。可通过 `NATIVE_JUDGE_HOST_PORT` 更换宿主机端口。执行沙箱的 `5050` 端口仅在节点的独立 Docker 网络内使用。Docker Engine 28 之前的版本存在同一二层网络可访问回环发布端口的限制，使用旧版时另外在宿主机防火墙限制这个端口。 [Docker 端口发布说明](https://docs.docker.com/engine/network/port-publishing/)

## 接入监考后台

在判题机宿主机上的 Caddy 配置 HTTPS 域名。以下示例转发状态和判题接口，转发地址需与工作服务的回环端口一致。

```caddyfile
judge-1.example.org {
    @judge path /health /judge
    handle @judge {
        reverse_proxy 127.0.0.1:4037
    }
    handle {
        respond 404
    }
}
```

在监考后台进入「系统设置 → 判题机节点」，添加节点的 HTTPS 地址，填入与节点 `NATIVE_JUDGE_TOKEN` 一致的密钥，保存后检查节点连接。不同机器使用自己的域名和密钥。为内网域名签发证书时，将信任链配置到监考后台。 [Caddy 反向代理说明](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

`GET /health` 和 `POST /judge` 使用 `Authorization: Bearer <密钥>`。沙箱就绪时健康接口返回 HTTP 200，沙箱不可用时返回 503。判题占用中的节点返回 503，监考后台可以选择其他节点或稍后重新派发。密钥未配置的连接方式适用于同一份监考 Compose 内部的判题网络。

监考后台每个 Web 进程默认同时派发最多四项测评。可通过监考服务器的 `NATIVE_JUDGE_MAX_IN_FLIGHT` 调整至 1–32。
