# HydroOJ 浏览器考试监考插件

插件为监考平台提供 HydroOJ 原生比赛的浏览器保护、Reaction 提交事件和外榜读取。比赛、报名和选手账号仍在 HydroOJ 管理。监考平台内置考试的题库、提交和判题由监考平台管理。

## 安装与配置

1. 将本目录注册为 HydroOJ 插件并重启 HydroOJ。升级时替换整个目录。
2. 在 HydroOJ 的「控制面板 → 系统设置 → 考试监考平台」保存 API-Key。升级时沿用已有的系统 API-Key。
3. 在监考平台发布「HydroOJ（监考与浏览器）」考试，填写 HydroOJ 站点、比赛 ID 和该站点的 API-Key。域内比赛的站点填写到 `/d/域ID`。
4. 提前将选手加入 HydroOJ 比赛，监考名单使用同一批选手账号。

监考平台登记原生比赛后，比赛进行期间已登记选手需使用有效的 Hydro 会话和监考客户端凭据。比赛管理人员保留原生管理权限，比赛结束后原生访问规则恢复。

## 接口

- `POST /api/proctor/config-check` 验证 API-Key 并返回插件版本。
- `POST /api/proctor/browser-contest/:tid` 管理浏览器比赛保护和客户端绑定。
- `POST /api/proctor/reaction-contest/:tid` 按游标读取原生提交的轻量事件。
- `POST /api/proctor/board-contest/:tid` 为监考平台尚在使用的外榜推送读取比赛题目和指定选手的记录。

服务调用在 `x-proctor-api-key` 请求头中发送 API-Key。域内接口在路径前加 `/d/域ID`。CCS EventFeed 由独立的 `hydro-ccs-api` 插件提供。 [独立 CCS 接入](../../docs/hydro-ccs.md)
