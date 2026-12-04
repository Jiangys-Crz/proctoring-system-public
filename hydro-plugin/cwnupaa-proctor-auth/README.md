# HydroOJ 浏览器考试监考插件

插件为「HydroOJ（监考与浏览器）」考试绑定选手自动登录后的会话，并在监考期间限制选手账号通过普通浏览器访问 HydroOJ。比赛、报名和选手账号由 HydroOJ 管理。监考平台内置考试在监考后台管理题库和提交，并通过「系统设置 → 判题机管理」连接独立判题机。发布内置考试只需配置监考平台和判题机。

## 安装与配置

1. 将本目录注册为 HydroOJ 插件并重启 HydroOJ。升级时替换整个目录。
2. 在 HydroOJ 的「控制面板 → 系统设置 → 考试监考平台」保存 API-Key。升级时沿用已有的系统 API-Key。
3. 在监考平台发布「HydroOJ（监考与浏览器）」考试，填写 HydroOJ 站点、比赛 ID 和该站点的 API-Key。域内比赛的站点填写到 `/d/域ID`。
4. 提前将选手加入 HydroOJ 比赛，监考名单使用同一批选手账号。

监考平台登记原生比赛后，比赛进行期间已登记选手需使用有效的 Hydro 会话和监考客户端凭据。比赛管理人员保留原生管理权限，比赛结束后原生访问规则恢复。

## 接口

监考后台使用 `POST /api/proctor/browser-contest/:tid` 登记比赛、限制选手账号并绑定已登录的 HydroOJ 会话。后台请求在 `x-proctor-api-key` 请求头中发送 API-Key。桌面客户端也通过此接口凭已绑定的会话和客户端凭据续期访问权限。域内接口在路径前加 `/d/域ID`。

带选手源码的外榜导出由独立插件 `cwnupaa-proctor-contest-data` 提供，复用本插件配置的 API-Key。后台服务请求只需携带 API-Key。

CCS EventFeed 由独立的 `hydro-ccs-api` 插件提供。 [独立 CCS 接入](../../docs/hydro-ccs.md)
