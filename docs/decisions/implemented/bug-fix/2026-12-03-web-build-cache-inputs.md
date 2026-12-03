# Agent Note: Web 构建缓存跟踪共享配置和 Vite 环境

Status: implemented

## Problem

开发后端启动前通过 Turbo 复用 Web 静态产物。Turbo 的默认任务输入以包为范围，Web 继承的根 `tsconfig.base.json` 在包目录之外。Vite 还会根据 `NODE_ENV` 和包内的 dotenv 文件调整构建，遗漏这些输入会让启动脚本复用其他环境或旧配置生成的产物。

## Decision

在 `apps/web/turbo.json` 继承根构建任务并扩展 Web 的缓存输入。文件哈希包含根 `tsconfig.base.json` 及 Web 的 `.env` 和 `.env.*`。显式声明 `NODE_ENV` 使 Turbo 在 strict env 下传给 Vite 并纳入缓存键。Turbo 的 Vite 框架推断处理进程环境中的 `VITE_*`，新增其他影响构建产物的进程环境变量时在 Web 构建任务的 `env` 声明。

## Alternatives considered

- 全局声明这些输入会扩大缓存失效范围。Web 包配置让不同入口复用同一构建任务，也将 Vite 环境变化限制在 Web 构建和依赖其结果的任务。

## Consequences

回归测试用 Turbo 的构建计划核对根目录与后端启动入口的 Web 哈希、`NODE_ENV` 变化触发的失效以及根 TypeScript 配置的输入归属。
