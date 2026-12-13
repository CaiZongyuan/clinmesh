# Agent Note: 患者结果页独立部署与页面绑定

Status: implemented

## Problem

候诊平板上多个标签共用 Cookie。后一次兑换会改变浏览器当前患者，旧页若仅凭 Cookie 自动刷新，可能展示另一事项。报告更正也会使已经打开的说明过期。

## Decision

独立 H5 使用 Preact、Signals 和 Zod Mini。职工入口签发链接用片段传递一次性令牌，页面以会话标识约束每次结果读取。页面隐藏时清空，恢复时重查。详细合同见[患者通道认证](../../../architecture/security-and-reliability.md#患者通道认证)。

## Alternatives considered

查询参数会把入口令牌发送到静态资源服务与代理。复用职工路由会引入职工运行时。仅在进入页面时读一次会保留撤回内容，常驻事件连接还需单独处理重连和漏报。

## Consequences

前台短轮询增加只读查询，网络中断会收起说明。独立产物需要单独部署并核算冷启动资源。生产门禁从真实签发链接进入，用核验后实际读取的脚本和构建依赖计算 gzip 总量。
