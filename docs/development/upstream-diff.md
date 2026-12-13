# 上游差异与移植方法

CE 从 [zai-org/ZCode](https://github.com/zai-org/ZCode) 分出，公共祖先 `872ad960`。后续按能力移植，不整树合并。版本、取舍和交付状态见[同步台账](upstream-sync.md)。

## 比较增量

```sh
git fetch --no-tags upstream
git ls-remote --tags upstream
git show upstream/main:package.json
git diff --stat <上次核对的上游提交> upstream/main
git diff <上次核对的上游提交> upstream/main -- <目标路径>
```

`main` 可领先标签，也可能一次包含多版。先比较两次上游基线，再对照 CE 当前调用方。缺少同名文件不等于缺功能；同名文件也不保证状态所有者相同。不要把上游标签推送至社区仓库。

## 判断是否采用

- 开源实现：核对许可证、协议、存储、调用方、构建依赖和验证场景。先改对应契约，再引入最小完整路径。保留未识别数据库迁移的拒写保护，不重置已有用户配置。
- 官方发行包：用于核对公告、接口与分发内容。不得将闭源二进制、限制再分发的插件或官方服务凭据打入 CE。
- 社区实现：保留 `workspaceIdentity`、窗口级 Host、[自托管远控](web-remote-control.md)、[遥测边界](telemetry.md)、GitHub 更新源和自包含 Office 载荷。服务端能力没有对应实现时，不增加不可用的入口。

## 落地与复核

1. 在[组件清单](../../third-party/copied-components.json)登记来源提交、许可与实际修改文件。Apache-2.0 文件标明 `Modified by ZCode:`，MIT 文件记录在 `locallyModifiedFiles`。执行 `pnpm licenses:notices`。
2. 先跑改动与调用方的用例。协议要覆盖实时与恢复，持久化要覆盖已有数据和失败路径，分发要在安装目录验证动态依赖及插件资源。
3. 按[开发环境](local-setup.md)执行 `pnpm verify:pre-push`。CI 与目标平台验证见[持续集成](../operations/ci.md)。未实测的部分写明边界。
4. 在同步台账记录已采用、待处理和有意偏离三类结果。仅把仍需行动或决策的项放入[待办](backlog.md)。
