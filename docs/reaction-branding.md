# 组织管理

在「系统设置 → 组织管理」中可以搜索学校、学院，查看 LOGO 和上次成功同步的时间。超级管理员可以立即同步，也可以从已同步的组织中选择默认 LOGO。组织名称、学院归属和图片由协会官网维护。[打开组织管理](/dashboard/system#organizations)

## 同步来源

监考服务器从环境变量 `CWNUPAA_EXTERNAL_API_BASE` 指向的协会网站读取学校和学院目录，按文件编号下载组织 LOGO，将图片验证并转为 PNG。学校列表使用 API 下的 `common/universities`。内网浏览器通过监考系统自己的地址查看已同步的 LOGO，只有服务器同步目录或下载新图时需要访问协会网站。

Recorder 启动时检查目录，之后每 5 分钟检查一次。上次成功同步超过 24 小时后重新拉取。管理员也可以在官网更新后立即同步。一次同步成功后，Web 与 Recorder 共同使用新目录。官网暂时不可用或图片下载失败时继续使用上一次成功的目录。

## 组织匹配

- 在「编辑考试 → 考试设置 → 组织 LOGO 匹配方式」中选择学校或学院，默认使用学校。组织名按 NFKC 归一化，去掉首尾空白并合并连续空白后精确匹配。学院同名时需要所属学校来区分。
- Reaction 预览和生成优先使用本场考生资料，找不到对应考生时使用录像快照。匹配失败时使用管理员选择的官网默认 LOGO，未设置默认项时显示中性占位图。
- XCPC Live、XCPC 大屏和参赛信息图共用组织目录。已生成的视频保留原画面，重新生成时应用当前目录。生成元数据保留组织、匹配方式、素材 ID 和图片摘要。

## 接口与存储

超级管理员可通过以下接口管理同步，图片读取沿用系统与考试原有的访问权限。

| 请求 | 用途 |
| --- | --- |
| `GET /api/settings/reaction-branding` | 读取组织目录、预览地址、默认 LOGO 和上次成功同步时间 |
| `POST /api/settings/reaction-branding` | 立即从官网同步 |
| `PATCH /api/settings/reaction-branding` | 选择已同步的默认 LOGO 或恢复中性占位图 |
| `GET /api/settings/reaction-branding/logos/{id}` | 读取组织 PNG 原图，`builtin` 返回中性占位图。列表使用 `?size=thumbnail` 获取最长边 128 像素的 WebP 预览 |

目录使用现有的 SystemSetting 和 ReactionLogo，无需数据库迁移。首次成功同步前，系统显示空目录，使用中性占位图。旧版考试素材列表也读取官网目录，历史手工配置和按 ID 引用的素材保留用于回溯。

组织 LOGO 保存在本地上传目录的 `reactions/logo-library/assets/` 下。Web 与 Recorder 需挂载同一份持久化目录，即使其他文件使用 S3 也如此。历史 LOGO 仅存于 S3 时，系统在检查目录或首次读取图片时将其复制到本地，保留原素材 ID 和访问地址。
