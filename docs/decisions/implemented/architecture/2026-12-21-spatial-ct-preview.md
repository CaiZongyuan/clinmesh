# Agent Note: 在影像阅片插件内按需重建胸部 CT

Status: implemented

## Problem

医生和助手需要从当前检查切换切面与三维视角。现有胸部 CT 有规范化 HU 和层位置，缺少完整患者空间原点。检查的授权和已阅责任仍由医院工作台管理。

## Decision

延续[胸部影像阅片闭环](2026-10-01-chest-imaging-reading-loop.md)的分块授权与显示证明。浏览器按需加载本机安装的 Medical Spatial CT 模块，复用同一会话的检查读取函数。助手经现有 UI 控件切换显示，像素与截图保持隔离，医生承担已阅确认。具体显示条件见[前端架构](../../../architecture/frontend-architecture.md)。

## Alternatives considered

直接在通用工作台加载完整影像应用会让普通岗位承担额外资源开销。跨服务复制检查则需要另行维护授权、存储和回收。当前序列内预览可以直接使用已授权的像素块。

## Consequences

部署者按[影像检查指南](../../../guides/imaging.md)安装 SDK。首个三维视图需要读取整卷数据。体素阈值表面仅用于浏览，当前几何只支持同序列相对视图。临床助手可以控制视角，诊断仍以医生复核的报告为准。
