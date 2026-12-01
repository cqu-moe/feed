# 任务执行由持久 attempt 和 outbox 交接

已采纳。三个 Workflow 的类名、instance ID、step 名和顺序参与平台重放。`workflow-attempt` 同时服务发起端和执行端，校验身份并在一个 D1 batch 中领取 task 与 attempt。归档 OCR 的平台类在 `archive-ocr-workflow` 装配，内容处理和版本读取可以单独加载。按站点完成交接后只需要发送已持久化的 outbox。

考虑过向整个任务运行时注入来源、存档和浏览器回调，也考虑过用动态 import 延后加载。这两种方案都把模块安装顺序或循环留给调用方。实施方案把三条实际反向引用移到原职责下：来源 URL 位于 source-url，队列投递和失败退避位于 outbox-dispatch，兼容定时入口在 Worker 调度处分派。任务失败、业务准入、来源级预算和管理员恢复保持原有调用层级。

单条投递会把发送错误交回调用方，批量投递持久记下失败后可继续处理其他行。任务行与 outbox 在业务事务内创建，发送成功与消费确认分开。持久化 payload、来源身份、历史 Queue attempt 和旧的午夜调度事件均可按旧契约重放。

来源、任务和 outbox 使用同一个 ValidationError。抛出错误的业务分支给出 HTTP 状态，管理入口据此响应。来源编辑冲突为 409，采集请求中的通知不存在为 404，停用的任务运行时为 503。

运行诊断读取 task-runtime 的持久任务退避策略和 notification-mail 的邮件尝试上限。计算下次 attempt 的模块负责解释配置，诊断只映射公开字段。Workflow 内向源站重试的次数和等待由 runSiteTask 管理，一个 Workflow attempt 内可能多次访问源站。
