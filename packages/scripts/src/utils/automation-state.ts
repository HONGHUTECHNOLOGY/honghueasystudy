/**
 * 兼容层：`setExtensionAutomation` 已迁移到独立的实时同步通道 {@link ./ext-sync}。
 *
 * 原来这条报文走 `/hh-automation-state`，语义被写死成「页面流光开关」，
 * 业务信息（课程刷完之类）没地方放。现在统一走 `/hh-ext-sync`，
 * 按 `event` 区分「运行状态」和「业务事件」，详见 ext-sync.ts 的文件头说明。
 *
 * 这里只做转发，保留原有 import 路径，避免几十处调用点全部改名。
 */
export { setExtensionAutomation } from './ext-sync';
