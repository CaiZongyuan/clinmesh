# Agent Note: 本机开发启动配置与离线资料准备

Status: implemented

## Problem

演示环境需要持久密钥才能维持认证会话和读取加密凭据。局域网启动和单服务启动曾分别准备资料，缺失离线资料会阻断开发数据库迁移后的启动。

## Decision

开发入口共用服务端数据库准备。启动配置从工作区读取，源码开发只为私有监听地址上的沙箱补齐配置。持久文件用完整临时文件原子发布并保留已有文件，保证同时启动的进程复用同一组凭据。每类受控资料独立准备，仅将确认的连接不可达归为可跳过的状态。

- `dev:prepared` 执行完整的 `db:prepare`，取代原先仅迁移的准备步骤。快速 watch 入口仍按原决策执行。见[运行时启动与参考数据核验](../architecture/2026-12-04-runtime-startup-reference-verification-and-targeted-pack-lookup.md#decision)。
- 离线准备与 Server 独立运行。Server 复用启动校验得到的参考库发布数来选择[开发沙箱的临床目录](../../../guides/deployment.md#3-参考目录drg-与指南同步)。同一份 SQLite 也继续提供已登记的离线清单查询。
- 源码开发启动将缺失的凭据主密钥持久化至 `.data/development.env`，并按密文版本兼容工作区已有的 `.data/.dev-credential-master-key`（`sandbox` 下 `dev` 与生产直跑 `start` 的统一主密钥版本匹配及失配 fail-closed 规则由[大模型与百炼云语音安全环境代理与沙箱凭据主密钥匹配](../architecture/2026-12-28-outbound-env-proxy-and-sandbox-credential-key.md#decision)部分更新）。凭据加密、轮换与真实世界密钥规则由[部署策略与加密凭据](../architecture/2026-12-08-deployment-policy-and-encrypted-credentials.md#decision)定义。

## Alternatives considered

固定开发密钥会让独立工作区共享认证与加密凭据。仅使用进程内随机值会使历史会话和密文在重启后失效。启动前统一探测网络会漏掉本地可用资料，因此指南和 DRG 先验证本地副本，参考目录先尝试物化，再辨别连通性错误。

## Consequences

显式配置继续拥有最高优先级，生产构建保留显式配置校验。校验和、清单或审批错误仍由准备流程报告。运维位置、权限与命令见[部署指南](../../../guides/deployment.md#2-配置开发或部署环境)。
