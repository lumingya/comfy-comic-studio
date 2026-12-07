# 规格与直接验证索引

依据用户指定的 `mio_diary_agent_spec.md`。此表说明每项要求由什么证据验证；
门禁、长测、审查闭环与实际耗时以[验收记录](MIO_DIARY_ACCEPTANCE.md)为准。
测试中的图片服务、聊天发送及主 LLM 均使用离线替身，没有真实付费生成或群消息。

## Mio

| 规格要求 | 直接验证位置与断言 |
|---|---|
| `panel_id` 与 `asset_id` 恰选一个，Bible 不接受跨幕来源 | [test_panel_references.py](../../../server/tests/test_panel_references.py) 的 `test_asset_reference_has_exactly_one_source` |
| `refer_image(N/ID)`、引号、空格、重复引用及非法语法 | 同文件 `test_parser_sequence_ids_quotes_and_repetition`；[test_diary_reference_api.py](../../../server/tests/test_diary_reference_api.py) 用不连续 `order` 证明按排序后位置计算 |
| 描述、raw、append 及变量展开后图号一致 | `test_raw_append_and_description_compile_to_aligned_slots`、`test_directives_preserve_single_variable_expansion_and_escaped_braces`；不支持来源明确拒绝，不抛 `KeyError` |
| 自引用、环、缺失、未选且无图的来源在提交前拒绝 | `test_rejects_self_cycle_and_missing_unselected_source`、`test_cycle_still_rejected_when_every_source_is_already_adopted`；v2 测试断言 400 且未创建任何任务 |
| 已有 adopted 优先静态冻结，即使来源也在本批中 | `test_adopted_reference_is_static_without_edge_even_if_selected`；v2 测试覆盖未渲染来源和采用图后的差别 |
| 本地 graph/uploads 与云端 refs 延迟绑定，原 input/SHA 不变 | `test_local_placeholder_binds_both_graph_and_uploads_and_preserves_static_order`、`test_cloud_frozen_request_binds_without_rereading_draft_text` |
| 1→2→3 加独立 4、5，window=3，完成后立即补位 | [test_job_dag.py](../../../server/tests/test_job_dag.py) 以线程/Event、poll=60 验证；[test_diary_reference_combinations.py](../../../server/tests/test_diary_reference_combinations.py) 在本地/云端实际作品库与素材库中验证后端收到采用图字节，4、5 仍在运行 |
| 多个前置全部完成，分页不漏后部 ready 项 | `test_multiple_prerequisites_require_every_result_to_be_applied`、`test_ready_tail_is_not_starved_by_more_than_two_pages_of_waiting_dependencies` |
| failed/canceled/uncertain 不连坐独立分支，后代明确跳过 | DAG 的三种坏状态专项测试断言独立分支完成、后代未发送且不触发失败上限暂停 |
| retry/对账恢复后代，不绕过未修复来源或盲重发 | `test_retrying_failed_ancestor_revives_transitive_skips`、`test_retrying_only_skipped_leaf_does_not_bypass_failed_ancestor`、`test_reconciling_ancestor_revives_descendants_without_resubmitting_ancestor` |
| 多候选使用候选零最终图；混合等待精修而非 shape | 组合测试故意先完成候选一；云端/混合均断言候选零完成前不采纳、不派发下游，之后实际收到候选零最终字节 |
| 多个动态前幕与静态图片混排的编号对齐 | 组合测试在本地/云端以两张动态图和两张静态图交错，验证真实输入字节顺序及提示词图号 |
| 缺失或有限槽位警告，不压缩编号 | `test_local_missing_reference_slots_warn_without_losing_dependency` 及既有引用槽位测试 |
| 首次绑定持久化，重试、重启、改选不隐式改图 | `test_bound_reference_is_retained_across_explicit_retry`；DAG 首次绑定/重启专项；组合测试关闭并重开实际两库，改选上游、修改草稿后仍使用原绑定/SHA/parent，shape 不重复 |
| 旧 SQLite 迁移与幂等摘要包括依赖 | `test_existing_sqlite_without_dag_columns_is_migrated_without_changing_old_input`、`test_dependencies_are_frozen_and_part_of_idempotency` |
| 被引用幕中途删除有可恢复错误，未发送下游 | `test_deleted_source_is_recoverable_failure_before_any_downstream_send`；取消后代错误明确说明修复后可继续 |
| 编辑、复制、导入、助手应用不静默改指 | [test_panel_reference_structure.py](../../../server/tests/test_panel_reference_structure.py)、[test_panel_reference_transfers.py](../../../server/tests/test_panel_reference_transfers.py)、[test_assistant_panel_references.py](../../../server/tests/test_assistant_panel_references.py) 覆盖原身份、闭包、变量、锁及 CAS 原子拒绝 |
| 备份与 GC 保留依赖和绑定引用 | [test_diary_backup.py](../../../server/tests/test_diary_backup.py)、[test_reference_gc.py](../../../server/tests/test_reference_gc.py) 验证非法 DAG 拒绝、真实图片保留、占位不当成素材 |

组合重启证据模拟上传前未发送的进程中断并实际重开数据库；不声称做过真实 OS 杀进程，
也不将此替代“已发送请求结果不明”的对账测试。

## AstrBot

测试源码位于 [插件 tests](../../../clients/astrbot_plugin_mio_diary/tests/)。
`test_protocol.py` 验证协议及 Hook/Tool，`test_service.py` 验证持久状态机，
`test_transport.py` 验证 HTTP、媒体及交付；安装版 SDK 的关键调用契约还由独立审查者复验。

| 规格要求 | 直接验证位置与断言 |
|---|---|
| 独立插件、只访问配置的 v2，令牌及错误脱敏 | `test_only_configured_v2_origin_and_paths`、`test_environment_token_and_no_redirects`、`test_uncertain_mutations_are_not_retried_or_leaked`、`test_http_error_does_not_echo_response` |
| 所有人设注入，保留小鹿/gal 正文及其他插件标签 | `test_preserves_persona_markup`、`test_request_preserves_persona_and_injects_feedback` |
| 请求历史、普通回复、装饰回复和思考缓存无内部块 | 协议边界、multipart 历史、跨组件回复及 `test_reasoning_and_presaved_reasoning_clean_even_when_capture_disabled`；SDK 思考插入路径独立复验 |
| 流式/实时语音安全暂停，不消费反馈 | `test_streaming_never_consumes_feedback_or_requests_blocks`；不会更改服务端流式配置 |
| 长自然语言、画面/台词分离、轻微漂移和畸形 JSON 容错 | `test_prompt_length_unlimited_and_references_deduplicated`、围栏/漂移/截断/嵌套/坏引号及 `test_false_worthy_and_dialogue_separation` |
| 冷却秒/轮数、上限、敏感词、错误引用进入下一轮回执 | `test_turn_cooldown_and_limit_and_blocked_feedback`、`test_reference_validation_does_not_create_fake_number`、请求 Hook 回执测试 |
| 最近历史、成员映射和人设视觉档案 | service 动态上下文与历史/媒体测试；头像使用事件自身 Bot ID，不使用群友代替 Bot |
| QQ ASCII 号码、头像直连、当前/回复 Image/File、GIF 首帧 | `test_avatars_use_originating_bot_and_ascii_qq`、`test_current_reply_file_and_duplicate_order`、`test_gif_first_frame_becomes_static_png` |
| 可信媒体、防任意模型 URL、DNS/IP/本地路径边界 | `test_ai_urls_are_never_consumed`、private URL/resolver rebinding/no redirects/local path 各专项测试 |
| 内容去重、历史素材复用、有序上传及图号映射 | `test_current_reply_file_and_duplicate_order`、`test_history_dedup_reuses_asset_and_checks_scope`、service DAG 图号映射及真实 v2 集成 |
| batch 零算力记录、阈值/AI/指令触发、可选润色和模板 | `test_batch_capture_uses_no_compute`、`test_batch_dag_mapping_and_both_deliveries`、`test_polish_validates_all_before_mutating`、模板说话者测试 |
| realtime 等待前幕、失败反馈、进度/修稿/历史/生成工具 | `test_realtime_waits_for_previous_and_failure_feedback`、`test_progress_refresh_recovers_transient_poll_failure_without_resubmission`、HookAndToolTests；状态查询不另起 render |
| 可信 UMO、多 Bot 隔离、权限与日配额 | `test_bot_self_id_isolates_same_umo`、`test_whitelist_and_default_permissions_apply_to_auto_and_realtime`、可信 OneBot role、Tool 上下文及每日配额专项 |
| 消息去重、同会话并发锁、重载与归档后仍幂等 | message receipt、parallel capture、restart/reset 与 state+receipt 事务测试；每 Bot 会话每类保留最近 4096 个哈希回执 |
| 不阻塞事件循环，取消/关闭不破坏写入顺序 | AsyncStoreTests：写锁 heartbeat、取消保存与会话锁、并发回执/配额重开、关闭排空拒新；另有独立 SQLite 触发器失败/重复取消复验 |
| render/export 意图持久化、恢复不盲重发 uncertain | lost submission、uncertain、paused edit、lost export ack 的闭环测试；导出配置变更后仍重放首次模板与原键 |
| 首次并发配置与装配原子保存，恢复不丢配置或覆盖手动调整 | 装配并发 v2 回归与插件四项恢复测试：拒绝重试、回执丢失后变更配置、接收后取消重载、实时追加保留人工修改 |
| HTML 默认模板导出、排版图片与 Nodes，非 QQ 平滑降级 | transport HTML/template/download、Nodes/captions、missing platform/components/plain fallback 专项；实际 SDK 拒收与网络不明分开复验 |
| 分批/风控/确认丢失时可恢复且不自动重复发送 | later batch/ack timeout/confirmed rejection/explicit mode recovery 测试；已确认数量不误用作前缀 |
| 说话者姓名在阅读图片、HTML 及模板中保留 | `test_generated_series_speaker_map_preserves_existing_bible`、模板测试，以及 [test_diary_plugin_integration.py](../../../server/tests/test_diary_plugin_integration.py) 两条真实认证 v2 全流程 |

真实 v2 集成运行 FastAPI、临时作品/任务/素材库及实际 HTML/排版代码，仅替换图片后端和平台发送。
真实 QQ 网络可达性、风控与 GPU 画面质量仍需用户在配置并明确启用后另行体验。

## 工程交付

| 要求 | 验收证据 |
|---|---|
| API v2 客户端/OpenAPI 与前端类型一致 | 生成器 `--check`、`gen:api` 后哈希不变与 CI 干净检出 diff |
| Mio AGENTS 全部门禁及插件测试 | 验收记录中的实际命令、计数、退出状态和最终 CI |
| 文档、最低 Python 版本和发行包不回归 | CI 两平台 Python 3.11 launchers、扩展构建与发行包冒烟；本地文档链接检查 |
| 独立三路审查、修复、复验和至少五小时 | 验收记录逐项结论与实际时间，未到门槛前保持目标执行中 |
| 保留私人数据，不启用/不付费，提交并推送 | 具体文件暂存、数据保护与隔离发行数据校验、部署源字节比对；提交 SHA 与远端/CI 对应 |
