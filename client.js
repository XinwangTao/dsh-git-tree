/* dsh-git-tree · 浏览器半边（client.js）
 *
 * 在 DSH 右侧栏把一次会话画成「多泳道事件图」：主会话是蓝色泳道，开子代理时父泳道
 * 分叉出一条彩色光线到新泳道，每个事件按类型用不同的圆圈/方块表示（审查、提交、推送、
 * 测试、错误、产物、等待、交叉引用、派发、分叉、合流）。
 *
 * 为什么是这种写法：这个文件被 DSH 原样拼接进浏览器当**经典脚本**执行（不是 ES module、
 * 没有构建步骤），所以整文件只能用一个 IIFE 包住，禁止 import / export / JSX，require
 * 也只能取 'react'。纯函数放模块顶层并挂到 window.__DSH_GITTREE_DEBUG__ 供自测脚本用。
 */
(function () {
  'use strict';

  /* ===== 几何与配色（照 Lancer 原值，别改） ===== */
  const ROW_H = 26; // 常规行高
  const DENSE_ROW_H = 9; // 总览模式行高（压扁成点阵）
  const LANE_W = 112; // 泳道列间距：顶部要放得下会话/子代理卡片
  const LANE_X0 = 14; // lane 0 的 x
  const MAX_ROWS = 1200; // 行数上限（超出只留尾部，且不会把一次派发切开）
  const MAX_BEAMS = 128; // 流动光线上限，超出只画静态底轨
  /* 「只显示最近 N 个子代理」视图的上限：主会话泳道不算在内（默认关闭，见 DEFAULT_PREFS.recentOnly）。 */
  const RECENT_LANE_LIMIT = 6;
  /* ===== 重会话降档（自适应预算）=====
   * 动机：本机真实会话有 3990 条 tool/result、23.4MB 历史。面板每收到一次 store 更新就整树
   * 重建、每个子代理还在每 8s 回看，自己就成了压力源。这里按「节点数」这个最便宜的信号降档：
   * 行数上限砍半、不画流动光线、不再回看历史子代理。判定只比较 length，绝不遍历。 */
  const HEAVY_NODES = 2500; // 节点数超过它就算重会话
  const HEAVY_MAX_ROWS = 600; // 重会话的行数上限（MAX_ROWS 的一半）
  const HEAVY_RECHECK_MS = 30000; // 重会话里「收工后回看」的间隔（常规是 RECHECK_MS=8s）
  const GLYPH_MASK_R = 6.5; // 泳道线在节点处挖洞的半径（略大于最大图形半径）
  const LANE_COLORS = ['#3B82F6', '#8B5CF6', '#10B981', '#DB2777']; // 蓝 紫 绿 粉
  const EMPTY = [];

  const PKG = '@local/dsh-git-tree';
  const TAB_KIND = 'gittree';

  /* ===== 国际化（中英双语） =====
   * 为什么集中成一张表：factory 里只能 require('react')、没有构建步骤，文案散落在
   * h(...) 里就没法做「zh/en 键集相等」的自测；集中一份还能让语言切换只改一个 state。
   * 约定：zh / en 的键集必须完全相等（test/logic.mjs 递归断言），值里的 {name} 是插值占位。 */
  const STRINGS = {
    zh: {
      appName: 'GitTree',
      countEvents: '{events} 个事件 · {lanes} 条泳道',
      countSearch: '命中 {hits} / 共 {total} 个事件',
      btnFocus: '聚焦',
      btnAll: '全部',
      btnDense: '总览',
      btnDemo: '演示',
      btnFollow: '跟随',
      btnRecent: '最近 6 个',
      // 导出（Markdown 摘要 / 独立 SVG 蓝图）：按钮、菜单、文件内容全部走这张表
      btnExport: '导出',
      exportCopy: '复制 Markdown',
      exportMd: '下载 Markdown',
      exportSvg: '下载 SVG',
      exportJson: '下载 JSON',
      exportCopied: '已复制',
      exportFailed: '复制不可用，已改为下载 Markdown',
      exportDownloadFailed: '下载失败（当前环境不支持）',
      mdTitle: 'GitTree 会话事件树',
      mdEvents: '事件：{value}',
      mdLanes: '泳道：{value}',
      mdSpan: '时间跨度：{value}',
      mdErrors: '错误：{value}',
      mdEmpty: '（没有事件）',
      mdLaneHead: '{label}（{count} 个事件）',
      mdLaneHeadOne: '{label}（1 个事件）',
      // 最近 N 个子代理视图：底部提示条 + Markdown 导出头部
      recentNote: '只显示最近 {limit} 个子代理（还有 {hidden} 个未显示）',
      mdRecentOnly: '（只显示最近 {limit} 个子代理，另有 {hidden} 个未显示）',
      svgOmitted: '… 已省略 {count} 行',
      // 错误导航（底部图例上方那一条）：按钮无障碍名 + 计数器
      navErrorLabel: '错误导航',
      navErrorPrev: '上一个错误',
      navErrorNext: '下一个错误',
      navErrorCount: '错误 {k}/{n}',
      navErrorNone: '无错误',
      btnOlder: '加载更早的子代理',
      capsuleLatest: '↓ 最新事件',
      langSwitchToEn: 'EN',
      langSwitchToZh: '中',
      langTitle: '切换语言',
      searchPlaceholder: '搜索事件…',
      searchLabel: '搜索事件',
      searchClear: '清除搜索',
      searchEmpty: '没有匹配「{query}」的事件',
      treeLabel: '会话事件树',
      laneCardRunning: '{label}（运行中）',
      laneCardDone: '{label}（已结束）',
      laneRunning: '运行中',
      laneDone: '已结束',
      appConfig: '配置',
      appConfigTitle: '在插件目录的 apps.json 里增删条目（改完刷新页面即生效）',
      appConfigMsg: '配置位置：插件目录 / apps.json（改完刷新页面）',
      appProjects: '{count} 个项目',
      appMenuHead: '{app} · 选择要打开的项目',
      appMenuPlain: '只打开应用（不带项目）',
      appNoEnv: '这个环境不能启动本机程序',
      appStarted: '已启动',
      appLaunchFailed: '启动请求失败',
      appLaunchFailedShort: '启动失败',
      // 工具条配置来源提示（示例配置 / 解析失败）
      appsNoticeExample: '当前用的是插件自带的示例配置（没有 apps.json）；复制 apps.example.json 为 apps.json 后改成你自己的',
      appsNoticeError: '工具条配置解析失败：{error}',
      appsNoticeDismiss: '知道了',
      // 插件已更新：Host 代码变了（stale）才需要重启 DSH；只有浏览器代码变了（clientStale）
      // 刷新页面就够。两个动作成本差很远，文案必须分开 —— 叫人重启却什么都没变，等于 UI 骗人。
      staleRestart: '插件已更新到 {repo}，需要重启 DSH 才能用上（当前 {loaded}）',
      staleRefresh: '插件已更新到 {repo}，刷新页面即可用上（当前 {loaded}）',
      truncOlder: '⋯ 已折叠更早的 {count} 个事件',
      // 压缩可见性 / 大会话降档（historyHint 用）：只陈述事实，让人明白「历史没了」而不是「面板坏了」
      historyCompact: '这个会话已被压缩 {n} 次；压缩前的历史不在会话存储里（DSH 会修剪旧记录），这里只能从当前窗口开始画。',
      historyHeavy: '会话很大（{nodes} 个节点）：已降档，行数上限 {rows} 行，历史子代理不再回看。',
      // seq 缺口（历史真被修剪过）：DSH 的 compaction 节点不进 chat store，所以「数压缩行」在真实
      // 会话里永远是 0 —— 唯一能观测到的证据是窗口里节点的 seq 从大数开始 / 中间有空洞。
      historyTrimmed: '本会话已被压缩过，从第 {firstSeq} 条开始画{gap}。{lost}{page}',
      historyGap: '（窗口内还缺了 {n} 条）',
      historyLost: '缺的 {n} 条是压缩时修剪掉的，翻页补不回来。',
      historyPaged: '更早的记录还能往回翻（点右侧按钮），插件不会自动翻，避免给会话加压。',
      historyNoMore: '没有更早的可加载页了；缺的记录是被压缩修剪掉的，补不回来。',
      btnLoadEarlier: '加载更早的事件',
      btnNoMore: '没有更早的可加载页',
      btnLoading: '加载中…',
      // 从磁盘加载完整历史（GET /git-tree/history）：被压缩修剪的记录在磁盘上还在，能一页页补回来
      btnLoadDisk: '从磁盘加载完整历史',
      diskLoaded: '已加载 {n} 条',
      diskAll: '磁盘历史已全部加载',
      diskDegraded: '本机 Node 版本解不动 zstd，读不了磁盘历史。',
      diskFailed: '从磁盘读历史失败（Host 没有这个路由），按钮已隐藏。',
      historyRestored: '已从磁盘补回 {n} 条。',
      emptyTitle: '还没有事件',
      emptyHint: '开始一次对话后，这里会出现分叉的事件树',
      legendLine1: '◯ 提交 · ● 推送 · ◉ 审查 · ✓ 测试 · ✕ 失败 · ◇ 派发 · ◎ 合流',
      legendLine2: '▢ 产物 · ◌ 等待 · ⤳ 引用 · ↻ 重试 · ! 错误 · ○ 起点',
      legendOlderHint: '· 更早的子代理不在这页历史里',
      legendForkHint: '· 开子代理后会从这里分叉出彩色光线',
      statsLine: '{events} 个事件 · {lanes} 条泳道 · {span} · {errors} 个错误 · 常用：{tools}',
      statsLineNoTools: '{events} 个事件 · {lanes} 条泳道 · {span} · {errors} 个错误',
      tipErrorPrefix: '错误：',
      tipErrorFallback: '执行失败',
      // 树行标题 / 详情（buildRelayTree 生成；纯函数按 lang 取）
      rowMainLane: '主会话',
      rowSubagentIndex: '子代理 #{index}',
      rowSubagentPrefix: '子代理',
      rowSubagent: '子代理 {label}',
      rowSpawn: '开子代理',
      rowTask: '任务 {text}',
      rowResult: '结果 {text}',
      rowMerge: '合并 {label}',
      rowSubagentDone: '子代理结束',
      rowLaunch: '调用 {label}',
      rowParallel: '并行派发 {count} 个子代理',
      rowReview: '审查 {count} 处',
      rowStartTurn: '开始一轮',
      rowSteering: '插话',
      rowContext: '上下文',
      rowDeliver: '交付 {text}',
      rowReply: '回复 {text}',
      rowRetry: '重试',
      rowError: '错误',
      rowCompact: '压缩上下文',
      rowCommand: '命令 {text}',
      rowMaxTokens: '达到最大 token',
      rowUnknown: '未知事件',
      rowSay: '说 {text}',
      rowOutput: '产出 {text}',
      rowTurn: '第 {turn} 轮 ',
      rowModelRetry: '模型调用重试',
      rowTurnFailed: '本轮失败',
      rowCompactDetail: '压缩历史消息',
      // 压缩的真实代价 / turn-end 异常收尾（Host 新字段；老版本不带任何新键，渲染必须退回旧文案）
      rowCompactTokens: '压缩上下文 · 切掉 {tokens} tokens',
      rowCompactRange: '第 {start}–{end} 条',
      rowTurnInterrupted: '本轮中断',
      rowTurnAborted: '本轮中止',
      rowTurnErrored: '本轮出错',
      /* 回合耗时（Host 的 turn-end.durationMs）：一轮收尾才说得清「这轮花了多久」。
       * 老 Host 不带 durationMs —— 那时的文案必须逐字退回（completed 不落行、异常行不加后缀）。 */
      turnDurationRow: '第 {turn} 轮 · 耗时 {duration}',
      turnDurationSuffix: ' · 耗时 {duration}',
      // 底部「最慢一轮」：点它滚到那一行并高亮
      slowestTurn: '最慢一轮：第 {turn} 轮，{duration}',
      slowestTurnBare: '最慢一轮：{duration}',
      slowestTurnAria: '跳到最慢的一轮',
      legendCompacted: '压缩共切掉 {tokens} tokens',
      // 压缩节奏：单次代价之外，「在加速还是稳定」才是上下文失控的早期信号
      compactRhythmAccelerating: '压缩在加速（间隔 {first} → {second} 条）',
      compactRhythmSteady: '压缩节奏稳定（平均每 {avg} 条）',
      compactRhythmSlowing: '压缩在变慢（间隔 {first} → {second} 条）',
      // 压缩有效性：节奏只说「多频繁」，成功率 + 收益比才说「有没有用」
      compactEffectFailing: '压缩有失败（成功率 {rate}%）',
      compactEffectChurning: '压缩在空转（每次切掉的只剩 {yield}%）',
      compactEffectHealthy: '压缩有效（收益上升 {ratio} 倍）',
      compactEffectSteady: '压缩收益持平',
      rowAppTool: '工具',
      rowLaunchFailed: '启动失败',
      rowLaunched: '已启动',
      glyph_review: '审查',
      glyph_review_hint: '带勾圆圈',
      glyph_commit: '提交',
      glyph_commit_hint: '空心圆',
      glyph_push: '推送',
      glyph_push_hint: '实心圆',
      glyph_test: '测试',
      glyph_test_hint: '绿 ✓ / 红 ✕',
      glyph_error: '错误',
      glyph_error_hint: '红实心圆 !',
      glyph_retry: '重试',
      glyph_retry_hint: '红描边 ↻',
      glyph_artifact: '产物',
      glyph_artifact_hint: '折角方块',
      glyph_wait: '等待',
      glyph_wait_hint: '琥珀圆环',
      glyph_xref: '交叉引用',
      glyph_xref_hint: '虚线圆环',
      glyph_handoff: '派发',
      glyph_handoff_hint: '菱形',
      glyph_start: '开始',
      glyph_start_hint: '小空心圆环',
      glyph_fork: '分叉',
      glyph_fork_hint: '空心圆环',
      glyph_merge: '合流',
      glyph_merge_hint: '双环',
      glyph_tool: '工具',
      glyph_tool_hint: '小圆点',
      glyph_app: '调用',
      glyph_app_hint: '工具条图标',
      // 会话总览（GET /git-tree/sessions）：回答「哪个会话被压缩得最凶」
      btnSessions: '会话',
      sessionsTitle: '会话总览',
      sessionsSortLabel: '排序',
      /* 下拉框里顺带说明「这个键和哪个键排出同一份列表」（v1.77.0）。
       * 依据是 scripts/audit-sort-keys.mjs 的「前 20 名重叠」实测（200 个会话，
       * 每个键降序取前 20 个 id 与其余 14 个键逐一比交集）：
       *   burn         17/20 与 records            -> 同一份列表
       *   records      17/20 与 burn               -> 同一份列表
       *   toolCalls    16/20 与 burn               -> 同一份列表
       *   callsPerTurn 12/20 与 burn               -> 只有一半多，写「部分同序」
       *   toolEvenness  8/20 与 userMessageShare   -> 没有同序对象；覆盖率 37.5%
       *   bytes         4/20 与 burn               -> **排行完全不同**（ρ 0.92 是值共线，
       *                 不是列表相同 —— 「值相关」与「排行一样」是两件事，别混说）
       * pressure 的「（≈压缩次数）」是同一条口径的先例（v1.25.0）。
       * 只改文案：下拉选项数、SESSION_SORT_KEYS、顺序一律不动 —— 排序偏好存在
       * localStorage（dsh-git-tree:sort.v1）里，删选项会让存了它的用户失配。 */
      sessionsSortBurn: '燃烧分（≈记录数）',
      sessionsSortMtime: '最近修改',
      sessionsSortRecords: '记录数（≈燃烧分）',
      sessionsSortCompactions: '压缩次数',
      sessionsSortToolCalls: '工具调用（≈记录数）',
      sessionsSortBytes: '体积（排行独立）',
      /* 实测本机 200 个会话：pressure 就是 compactions/records*1000，两者 Spearman ρ = 1.000
       * （191/200 同值，全是没压缩过的会话）。写「≈ 压缩次数」是让用户知道两个排序出来的
       * 顺序一样，不必白试一遍；不顺带吹这两个选项各有区分度——它们没有。 */
      sessionsSortPressure: '压力（≈压缩次数）',
      /* 只描述分布、不判好坏（v1.36.0 口径）：0–1 是「工具调用摊得平不平」，
       * 摊得平不代表这个会话更好（只用一种工具也可能是对的），所以不带任何方向词。
       * 「（六成空）」（v1.77.0）说的是**可得性**，不是质量：覆盖率实测 37.5%，
       * 另外 62.5% 的会话工具种类不足 2 种、均匀度无定义（null 排末尾）。
       * 写「六成空」是为了让人先知道「按它排会有一大半行没有值」——
       * **不许写成「没用」**：它只是很多会话量不到，不是这个维度没意义。 */
      sessionsSortToolEvenness: '工具均匀度（六成空）',
      /* 工具密度趋势是**方向量**（会话内部在加速还是减速），与上面几个「水平量」不是一类。
       * 名字里点明「方向」，与「工具均匀度（分布）」用同一套括号写法区分维度。
       * 10 个字；下拉框按内容取自然宽（v1.55.1 起是 max-width:100%，不是 144px），
       * 实测最长选项 25 个英文字符，这条仍在同一条尺子内（见 test/logic.mjs 395）。 */
      sessionsSortCallDensityTrend: '工具密度趋势（方向）',
      /* 比值型，单位就在名字里（事件 ÷ 调用），所以不加括号后缀。
       * 只描述「每次调用背后有多少件事」，**不判好坏**：比值高可能是一次调用前后夹了一堆
       * 重试，也可能是大量思考/派发 —— 方向完全相反，所以不带「密度 / 丰富度 / 活跃度」。 */
      sessionsSortEventsPerCall: '事件/调用',
      /* 每次工具调用平均拿回多少字：6 个字，只描述正文大小，不判好坏 ——
       * 返回字多可能是在读长文档，也可能是同一次调用把整页拉回来了，方向相反。
       * 与 eventsPerCall 共用同一个分母（工具调用条数），所以文案紧挨着它。 */
      sessionsSortResultCharsPerCall: '每次返回字数',
      /* 读文件体量（本版新增）：该会话所有 read 结果报的**文件总行数**取中位数。
       * 只描述「典型一次读的文件有多长」，不判好坏 —— 读长文件不一定更费、
       * 读短文件也不一定更省，所以绝不用「重 / 轻 / 深 / 浅」这类评价词。
       * 7 个字；没有顶破 395 的 en <= 25 / zh <= 11 那把尺子。 */
      sessionsSortReadLinesMed: '读文件行数中位',
      /* 也只描述、不评价：token 多不代表坏（可能正是在读长文档），所以不带「上下文密度」
       * 「成本」「开销」这类判断词。单位就在名字里（输入 token ÷ 事件）。 */
      sessionsSortTokenInputPerEvent: '每事件输入 token',
      /* 同样只描述、不评价：输出 ÷ 输入只说明「读得多还是写得多」。
       * 比值低不代表坏（读完长文档写一句结论，可能正是对的），所以绝不用
       * 「话多」「啰嗦」「高效」「产出比」这类带方向的词。 */
      sessionsSortOutputInputRatio: '输出/输入 token',
      /* 只描述「人推还是自动跑」：占比低不代表坏，所以不带任何方向词。
       * 6 个字；同 395 那条尺子（按实测最长 en 25 / zh 11 钉住，不再按像素折算）。 */
      sessionsSortUserMessageShare: '用户消息占比',
      /* 一轮里平均调几次工具（/sessions 清单的 callsPerTurn，分母是回合数）。
       * 只描述次数，不判好坏：调用多可能是反复试错，绝不用「效率 / 积极度 / 勤奋」。
       * 「（部分同序）」（v1.77.0）是实测结论：前 20 名与 burn 重叠 12/20 ——
       * 过半数但不是同一份列表（对比 burn / records / toolCalls 的 16~17/20），
       * 所以写「部分」，既不夸成「同序」也不说成「完全不同」。 */
      sessionsSortCallsPerTurn: '每轮调用（部分同序）',
      /* 这个会话被 LLM 重试过几次（llm/retry 事件条数）：只描述次数，不判好坏 ——
       * 重试多可能是网络抖动，也可能是超长任务被迫重来，绝不写「稳定性 / 失败率」。
       * 4 个字；同 395 那条尺子（按实测最长 en 25 / zh 11 钉住，不再按像素折算）。 */
      sessionsSortLlmRetries: '重试次数',
      /* 工具调用里 isError 的条数 ÷ tool/result 总条数（0–1，4 位小数）：只描述比例，
       * 不判好坏 —— 失败多可能正是在试错、在探路，绝不写「质量 / 健康 / 可靠」这类词。
       * 5 个字；同 395 那条尺子（按实测最长 en 25 / zh 11 钉住，不再按像素折算）。 */
      sessionsSortToolFailRatio: '工具失败率',
      /* 调用间隔变异系数（3 位小数）：也只描述、不评价 —— 波动大不代表坏
       * （先想很久再连着做，是正常的阵发式工作方式），所以绝不用「规律性」「节奏感」
       * 「稳定性」这类词。与「工具密度趋势（方向）」区分：那个问方向，这个问波动大小。 */
      /* 后台任务总耗时（该会话全部 job/settled 的墙钟时间之和，毫秒）：只描述时长，
       * 不判好坏 —— 跑得久可能正是在跑长任务，绝不用「慢 / 拖沓 / 低效 / 性能」。
       * 7 个字；同 395 那条尺子（按实测最长 en 25 / zh 11 钉住，不再按像素折算）。 */
      sessionsSortJobDurationMs: '后台任务总耗时',
      /* 一个推理步骤的耗时中位数（毫秒）：7 个字，只描述时长、不评价 ——
       * 慢可能正是在读长文档或跑大工具，绝不用「卡 / 拖沓 / 低效 / 性能」这类词。
       * 与「后台任务总耗时」同属墙钟耗时：一个量后台任务，一个量推理步骤。 */
      sessionsSortStepMedianMs: '步骤耗时中位数',
      /* 工具调用延迟中位数（毫秒）：7 个字，只描述时长、不评价 ——
       * 慢可能正是在读大文件或跑长命令，绝不用「卡 / 拖沓 / 低效 / 性能」这类词。
       * 与「步骤耗时中位数」「后台任务总耗时」同属墙钟耗时，只是粒度不同（工具这一跳）。 */
      sessionsSortToolLatencyMedianMs: '工具延迟中位数',
      /* 流式增量的 90 分位（毫秒）：只描述「十个间隔里九个不超过多少毫秒」，不评价 ——
       * 间隔长可能正是在等一次大计算，绝不用「卡 / 流畅 / 性能」这类词。
       * 8 个字（含空格）与英文 14 字符，都没顶破 395 那把 en <= 25 / zh <= 11 的尺子。 */
      sessionsSortStreamP90Ms: '流式间隔 P90',
      /* 每次工具调用平均带多少字参数（整数）：只描述「一次调用带进去多大的正文」，
       * 不判好坏 —— 参数长可能是在写一个大文件，也可能是一次塞了一整页，方向完全不同。
       * 6 个字，没有顶破 395 的 en <= 25 / zh <= 11 那把尺子。 */
      sessionsSortArgsCharsPerCall: '每次参数字数',
      /* 每条助手消息平均几个流式元素（2 位小数）：只描述「一条消息被切成了几块」，
       * 不评价 —— 切得碎可能是长回答，也可能是大量短块，方向不确定。
       * 6 个字；分母是助手消息条数，与 callsPerTurn（分母是回合）不是一回事。 */
      sessionsSortStreamElsPerMsg: '每条流式元素',
      /* reasoning 占比（4 位小数）：带非空 reasoning 文本的助手消息 ÷ 助手消息条数。
       * 只描述「多少条消息真的带推理正文」，不评价 —— 占比低不代表差（短问答本来就不需要长推理）。
       * 6 个字；分母是助手消息条数，与 callsPerTurn（分母是回合）不是一回事。 */
      sessionsSortReasoningShare: '推理正文占比',
      sessionsSortCallGapCv: '调用间隔波动',
      sessionsLoading: '加载中…',
      sessionsRefresh: '刷新',
      sessionsEmpty: '没有会话',
      /* 搜索没命中 ≠ 一个会话都没有：这时说「没有会话」与同一行的「共 N 个会话」直接打架
       * （N > 0）。单独一个键，只在搜索态用。 */
      sessionsEmptySearch: '没有匹配的会话',
      sessionsEnv: '这个环境不能请求本机会话列表（没有 fetch）',
      sessionsFailed: '读不到会话列表（{error}）',
      sessionsPartial: '部分会话统计未完成',
      /* missing 是 Host「列目录时读不到」的项数（读不到根 = 1），不是解码失败：
       * 解码失败/超预算的会话是 partial + 统计字段 null，两者别混成一句话。 */
      sessionsMissing: '{n} 个会话目录读不到（不是 0 个会话）',
      /* 全新用户（会话目录还不存在）是**正常起点**，不是错误：v1.32.0 之前这里显示的是
       * 「{n} 个会话目录读不到」——让刚装插件的人去找一个不存在的权限问题。
       * 单独一个键、**不复用 sessionsEmpty**：后者是「扫到目录但一个会话都没有」。 */
      sessionsNoRoot: '还没有会话记录。在这里跑一次对话就会出现。',
      /* 搜索态（v1.57.0）：shown 是页面上列出来的行数，total 是 Host 扫到的会话目录总数
       * （协议见 index.js:2186 与 docs/APPS.md：total 不随 q 变小，这是有意为之）。
       * 两个数字必须各带一个名词，否则「显示 1 / 共 1077 个」会被读成「1 / 1077 个匹配」——
       * 同一句话指着两个不同的集合（真实浏览器实测：搜「持续迭代」命中 1 条，原句仍是这句）。
       * 不搜索时继续用 sessionsShown：那时 200 < 1077 的含义是「只发了前 200 个」，原句是准的。 */
      sessionsShownSearch: '显示 {shown} 个匹配 / 共 {total} 个会话',
      sessionsShown: '显示 {shown} / 共 {total} 个',
      sessionsMeta: '记录 {records} · 压缩 {compactions} · 工具 {toolCalls}',
      // 上下文压力（每千条记录的压缩次数）：null / 0 都不上屏，所以格式串只在有压力时被用到
      sessionsPressure: '{value} /千条',
      /* 工具分布均匀度（h / log2(不同工具名数)，0–1）：**只描述分布，不判好坏**。
       * 偏科不等于坏（3 个工具深挖 vs 20 个工具乱试），所以文案里不出现「好 / 差 / 优 / 劣」。
       * 标签用「均匀」而不是「得分」：数值越大越均摊，0.44 / 0.83 谁更偏一眼能看出来。
       * null（工具 0 次 / 不同工具名 < 2 / 算不出来）时整段不渲染 —— 74% 的会话有值，
       * 给剩下 26% 画「—」会让四分之一的行看着像坏了。 */
      /* 体积格的说明（悬停 title）。只描述大小，不出现「大/小/好/差」这类评价 ——
       * 32.2MB 的超大会话往往是记录最多的那个，说它「坏」等于给数据贴道德标签。 */
      sessionsBytesNote: '会话文件总体积（磁盘上的实际大小；只描述大小，不作评价）',
      sessionsToolEvenness: '工具均匀 {value}',
      sessionsToolEvennessNote: '工具调用分布的均匀度（0–1，越大越均摊；只描述分布，不作评价）',
      /* 工具密度趋势（Host：callDensityTrend，2 位小数）= 后半程每事件的工具调用数 ÷ 前半程。
       * **这是本仓库第一个「方向量」**：其他指标都在说「总共多少」，它说「越跑越密还是越跑越疏」。
       *
       * 为什么不用「加速 1.00」这种「方向词 + 原值」的写法：实测 p50 就是 1.000 —— 一半会话
       * 前后完全一样。给它们贴上「加速」，等于把「没变化」标成一个方向；而所有行的数字都是
       * 1.00 附近，又会让人以为「有个叫加速的指标，值恒为 1」。
       * 所以：正好 1（Host 已经舍到 2 位）→ 只写「前后均匀」，不给数字；离开 1 才写方向。
       *
       * 为什么偏离量用百分比而不是倍数：方向词已经说明了往那边走，数字只需要说明「差多少」。
       * 「加速 ×2」还得心算「是前半的两倍还是两倍于平均」；「加速 +100%」不用心算。
       * 而且倍数在减速侧会读成 0.33 倍（比 1 小），百分比侧则是 -67%，方向与量级一致。
       *
       * 为什么不给「快/慢」分档：没有数据支撑一条阈值。p10/p90 是 0.857/1.200，
       * 硬切「>=1.2 算快」等于把 20% 的会话说成「快」——那是编数据。
       * 文案只描述变化，不出现「好/差/优/劣」（同 toolEvenness 的口径）。 */
      sessionsTrendUp: '加速 +{pct}%',
      sessionsTrendDown: '减速 -{pct}%',
      sessionsTrendEven: '前后均匀',
      sessionsTrendNote: '后半程每事件的工具调用数 ÷ 前半程（>1 越跑越密，<1 越跑越疏；1 = 前后一样。只描述会话内部变化，不作评价）',
      /* 值格（v1.52.0）：用户按这三个指标排序时，行上显示的就是这个指标的值。
       * 只描述比值，不判好坏 —— 三个数没有方向（空隙大可能就是大量思考）。 */
      sessionsValueEventsPerCall: '事件/调用 {value}',
      sessionsValueTokenInputPerEvent: '输入/事件 {value}',
      sessionsValueOutputInputRatio: '输出/输入 {value}',
      sessionsValueEventsPerCallNote: '事件总数 ÷ 工具调用数（越大 = 调用之间的空隙越大；只描述比值，不作评价）',
      sessionsValueTokenInputPerEventNote: '输入 token 总数 ÷ 事件数（每件事吃掉多少上下文；token 多不代表坏）',
      sessionsValueOutputInputRatioNote: '输出 token ÷ 输入 token（这个会话在读还是在写；比值低可能正是对的）',
      /* 值格（排序键 = callsPerTurn 时占趋势格的位置）：Host 已舍到 1 位小数，这里补零到 1 位，
       * 让一列数字小数点对齐（同 callGapCv 补 3 位）。⚠️ 0 是有效观测，必须显示成 0.0。 */
      sessionsValueCallsPerTurn: '每轮 {value} 次调用',
      /* 4 位小数、**补零**：0 在这里是真实的观测（一条用户消息都没有 = 全自动运行），
       * 必须显示成 0.0000 而不是空串/「—」（与其它三个值格相反，见 userMessageShareText）。 */
      sessionsValueUserMessageShare: '用户消息占比 {value}',
      sessionsValueUserMessageShareNote: '用户消息条数 ÷ 事件总数（只描述人在推还是 agent 在自己跑；占比低可能是长时间自主执行，不作评价）',
      /* 3 位小数、**补零**：0 在这里是真实的观测（每个间隔都相等 = 机械式调用节奏），
       * 必须显示成 0.000 而不是空串/「—」（同 userMessageShare 的口径）。
       * 文案只描述波动大小，不评价 —— 波动大可能是先想很久再连着做，那是正常的。 */
      sessionsValueCallGapCv: '调用间隔波动 {value}',
      sessionsValueCallGapCvNote: '相邻工具调用间隔的标准差 ÷ 平均值（只描述波动大小，不作评价）',
      sessionsValueCallsPerTurnNote: '工具调用条数 ÷ 可配对回合数（一轮里平均调几次工具；调用多不代表好，可能是反复试错）',
      /* 工具失败率的值格（4 位小数、**补零**）：0 在这里是真实观测（有 result、一条都没失败），
       * 必须显示成 0.0000 —— 与 eventsPerCallText 那组 v <= 0 判空相反，见 toolFailRatioText。
       * 实测最大值只有 0.0735、前 10 名全在 0.05 上下，分辨力全在第 3~4 位：
       * 1 位会把 0.0735 / 0.0682 / 0.0632 全压成「0.1」，所以这里绝不压缩位数。 */
      sessionsValueToolFailRatio: '工具失败率 {value}',
      sessionsValueToolFailRatioNote: '工具调用里 isError 的条数 ÷ tool/result 总条数（只描述比例；失败多可能正是在试错，不作评价）',
      sessionsCurrent: '当前',
      sessionsSearch: '搜索会话（标题或 id）…',
      /* 这里曾经写「Enter 打开」，但 DSH 没有切换会话的接口（详见 openSessionRow 的注释）。
       * v1.43.0 起 Enter = 只读预览这一行的会话（startPreview），不承诺切换；当前会话按 Enter
       * 不会预览自己（那是设计），必须给这句解释 —— 静默无反应会让用户以为键盘坏了。 */
      sessionsSelfHint: '当前会话本来就在看实时树，不用预览自己 —— 选别的会话再按 Enter 就能看那棵只读树',
      /* 为什么明说「少于 3 次不显示」：实测本机 80 个会话里有 71 个（89%）根本没派发过，
       * 选中后整条派发摘要不渲染。不给解释的话，用户分不清是「这个会话没派发」
       * 还是「功能坏了」。空白本身没错（样本不足就不猜），但**空白需要被解释**。 */
      sessionsFoot: '点一行看派发结构 · 派发少于 3 次的会话不显示（样本太少，不猜）',
      sessionsNoTitle: '（无标题）',
      // burn=null = Host 三项统计都没算出来（不是 0 分），必须显式说「未统计」
      sessionsUncounted: '未统计',
      sessionsUncountedNote: '其中 {n} 个未统计',
      /* 排序维度的「排不出来」是另一件事：行都在、burn 也有值，只是**当前这个排序键**
       * 对这个会话没有值（如 toolEvenness 要求至少两种工具），于是它沉到末尾。
       * 说成「未统计」会把用户引去查 Host 预算，查错方向。{n} 是本次实际沉底的行数。 */
      sessionsUncountedSort: '{n} 个排不出来（这个指标对它们不适用）',
      /* 翻页（Host 契约：请求参数 offset + 响应字段 hasMore）。老 Host 没有这两个键 →
       * 按钮不出现，行为与改动前完全一致（判据见 sessionsHasMore）。 */
      sessionsLoadMore: '加载更早的会话',
      /* 搜索态的翻页按钮文案：Host 的 hasMore 带 q 时算的是过滤后的列表
       * （index.js：offset + page.length < picked.length），它承诺的是「还有更多匹配行」，
       * 不是「更早的会话」。受控实测：命中 2 条 + hasMore=true 时按钮写着「加载更早的会话」，
       * 点下去不会有新的匹配行（白点）。按钮本身不藏（>200 个匹配时真能翻出下一批），只把话说准。 */
      sessionsLoadMoreSearch: '加载更多匹配的会话',
      sessionsLoadMoreFailed: '翻页失败（{error}）',
      /* Host 说还有、下一页却没带来任何新行：按钮要收起来并把话说清楚，
       * 绝不变成一个「点了也不涨行」的死按钮。 */
      sessionsLoadMoreStuck: '这一页没有新会话（Host 说还有，但没给新的）',
      /* 为什么这些会话是「未统计」：Host 只给最近 200 个会话算统计（解压预算有限），
       * 更早的行字段是 null。不解释的话，用户会把 null 误读成 0，或者以为功能坏了。 */
      sessionsBudgetNote: '统计只覆盖最近 {n} 个会话（解压预算有限）；更早的会话统计是 null，不是 0',
      /* 响应级的「本次 n 行未统计」（Host 字段 statsMissing）：只描述、不判好坏。
       * 与上面那条预算说明分工：这条是 Host 亲口给的数（本次窗口里几行没算到），
       * 那条讲为什么会这样（只覆盖最近 n 个）。两条不会同时出现（见渲染处 sessBudgetText）。 */
      sessionsStatsMissing: '本次 {n} 行未统计（超出解压预算）：这些行的记录/压缩/工具显示为 —，不是 0',
      /* 行级：statsReady=false 的那一行，值格要能被认出来是「没算到」而不是「真的 0」。 */
      sessionsStatsMissingRow: '这一行的记录/压缩/工具未统计（超出解压预算），显示为 —，不是 0',
      /* ── 选中态提示（本版）：sort 落到分半信度偏低的那五项时，说明条里补一句「这条尺子对它
       * 量的是什么」—— 不撤键、不改键名、不改顺序（排序偏好存在 localStorage）。
       *
       * **按诊断分流写，四类不共用一句话**（同一句概括五种情况等于没说）：
       *   · callDensityTrend  → 判据不适用：它的值本身就是两半之比，再切是「半场的半场」
       *   · userMessageShare  → 结构性：负的分半信度 = 两半测的不是同一件事（随会话进程变化）
       *   · toolFailRatio     → 小分母：56.6% 恒为 0，1 次失败 / 4 次调用就能排到榜首
       *   · resultCharsPerCall / outputInputRatio → 相位效应：整份值近似前半（实测数字各写各的）
       *
       * 措辞纪律（与排序键文案同一把尺子）：只描述「这个量在什么情况下会误导」，不判好坏。
       * 整句放在 .gt-sessions-note 里（不占下拉框宽度，不受 test/logic.mjs 395 的 25 / 11 字尺子约束），
       * 英文各写一条，不做字面直译的缩写。 */
      sessionsSortCaveatCallDensityTrend: '工具密度趋势的分半信度对半切分不适用：它的值本身就是两半之比，把半场再切一半量到的是「半场的半场」，负相关是嵌套切法的结果，不是这个量在抖。',
      sessionsSortCaveatUserMessageShare: '用户消息占比的分半信度是负的（-0.40 / -0.22）：两半测的不是同一件事 —— 占比随会话进程变化，且与记录数强相关（ρ = -0.60，约等于倒排的会话长度）。',
      sessionsSortCaveatToolFailRatio: '工具失败率的分母很小：过半会话（86 / 152）恒为 0，1 次失败 / 4 次调用就能排到榜首 —— 少量调用时这个比例会被放大。',
      sessionsSortCaveatResultCharsPerCall: '每次返回字数偏向会话早期：实测前半 3693 字 / 后半 1408 字，整份值近似等于前半那个数。',
      sessionsSortCaveatOutputInputRatio: '输出/输入 token 比也偏向会话早期：实测 0.257（前半）→ 0.576（后半），整份值更接近前半。',
      // 派发结构（/git-tree/stats 的 dispatch）：只在样本够（comparable）时上屏，不猜
      sessionsDispatch: '派发 {count} 次 · {batches} 批 · 并行 {parallelism}% · 最大并发 {maxConcurrency}',
      /* 每轮调用数（/stats 顶层 callsPerTurn）：null = 没测出来 → 整条不渲染。
       * 不并进派发那一条：实测 80 个会话里 71 个（89%）从没派发过，并进去等于把这个指标藏掉。 */
      sessionsCallsPerTurn: '每轮 {callsPerTurn} 次调用',
      /* 重试（/stats 顶层 retries）：total 是次数、kinds 是**失败原因的种类数**。
       * 3 种以上补一句「多种原因并存」——单种=单一网络问题，3-4 种=网络/服务端/限流同时出事。 */
      sessionsRetriesCount: '重试 {total} 次',
      sessionsRetries: '重试 {total} 次 · {kinds} 种原因',
      sessionsRetriesMixed: '重试 {total} 次 · {kinds} 种原因（多种原因并存）',
      /* 只读预览另一个会话的事件树（v1.30.0）：顶部横幅 + 会话详情区的「看树」入口 + 各种读不到的原因。
       * 规矩（v1.19.0）：UI 不承诺做不到的动作 —— 所以横幅里必须出现「只读」和「不是当前会话」，
       * 绝不让用户以为真的切过去了（面板这一半没有已验证的切会话入口）。 */
      previewBanner: '正在预览 {id} 的事件树 · 只读（不是当前会话）',
      previewBack: '返回当前会话',
      previewOpen: '看树',
      previewOpenAria: '只读预览会话 {id} 的事件树',
      previewOpenTitle: '只读地预览这个会话的事件树（不切换当前会话、不写入任何东西）',
      previewOpenNote: '只读预览选中会话的事件树（不切换当前会话）',
      previewLoading: '正在读取这个会话的历史…',
      previewFailed: '读取失败：{error}',
      previewNotFound: 'Host 里找不到这个会话（可能已被删除，或在别的工作区）',
      previewDegraded: '本机 Node 解不动 zstd，读不了磁盘历史',
      previewNoFetch: '这个环境不能请求本机历史（没有 fetch）',
      previewEmpty: '这个会话的历史已被压缩修剪掉，读不到事件',
      previewEmptyTitle: '读不到这个会话的事件',
      previewLimited: '只加载了最近的 {n} 条记录（更早的没取）',
      /* 往回翻过之后不能再说「只加载了最近那 500 条」：已加载数是真的，但还没到底。
       * 到底（Host 说 hasMore=false 且拿到最后一页）时明说「更早的没有了」，绝不留一个空承诺。 */
      previewLimitedMore: '已加载 {n} 条记录（从早到晚）· 还有更早的没取',
      previewLimitedAll: '已加载全部 {n} 条记录 · 更早的没有了',
      /* 翻页请求本身失败：按钮收起，把原因说在这（degraded 走 previewDegraded） */
      previewPageFailed: '加载更早的记录失败：{error}',
      previewPageStuck: '这一页没有更早的记录了（已经到底）',
      /* Host 的 /history 新增 incomplete：true = 这次只读到会话的一部分（解压/映射预算用完）。
       * 与 truncated 的分工——truncated 可能只是正常分页，incomplete 才是「数据本身不全」。
       * 老 Host 没有这个键：这些文案一句都不出现（不制造假警报）。只描述，不判好坏。 */
      previewIncomplete: '本次只读到这个会话的部分记录（读取预算用完），不是全部。',
      previewIncompleteEmpty: '这次没能读出记录（读取预算用完），记录可能还有更多。',
      previewIncompleteTitle: '这次没读出这个会话的事件',
      previewIncompletePage: '这一页没能读出来（读取预算用完），记录可能还有更多。',
      historyIncomplete: '本次只读到部分记录（读取预算用完），不是全部。',
      timeJustNow: '刚刚',
      timeMinutes: '{n} 分钟前',
      timeHours: '{n} 小时前',
      timeDays: '{n} 天前',
    },
    en: {
      appName: 'GitTree',
      countEvents: '{events} events · {lanes} lanes',
      countSearch: 'matched {hits} / {total} events',
      btnFocus: 'Focus',
      btnAll: 'All',
      btnDense: 'Overview',
      btnDemo: 'Demo',
      btnFollow: 'Follow',
      btnRecent: 'Recent 6',
      // export (Markdown summary / standalone SVG blueprint)
      btnExport: 'Export',
      exportCopy: 'Copy Markdown',
      exportMd: 'Download Markdown',
      exportSvg: 'Download SVG',
      exportJson: 'Download JSON',
      exportCopied: 'Copied',
      exportFailed: 'Copy unavailable — downloaded Markdown instead',
      exportDownloadFailed: 'Download failed (not supported here)',
      mdTitle: 'GitTree session event tree',
      mdEvents: 'Events: {value}',
      mdLanes: 'Lanes: {value}',
      mdSpan: 'Span: {value}',
      mdErrors: 'Errors: {value}',
      mdEmpty: '(no events)',
      mdLaneHead: '{label} ({count} events)',
      mdLaneHeadOne: '{label} (1 event)',
      recentNote: 'Showing the {limit} most recent subagents ({hidden} hidden)',
      mdRecentOnly: '({limit} most recent subagents shown, {hidden} hidden)',
      svgOmitted: '… {count} rows omitted',
      // error navigation (the strip above the legend)
      navErrorLabel: 'Error navigation',
      navErrorPrev: 'Previous error',
      navErrorNext: 'Next error',
      navErrorCount: 'Error {k}/{n}',
      navErrorNone: 'No errors',
      btnOlder: 'Load earlier subagents',
      capsuleLatest: '↓ Latest',
      langSwitchToEn: 'EN',
      langSwitchToZh: '中',
      langTitle: 'Switch language',
      searchPlaceholder: 'Search events…',
      searchLabel: 'Search events',
      searchClear: 'Clear search',
      searchEmpty: 'No events match "{query}"',
      treeLabel: 'Session event tree',
      laneCardRunning: '{label} (running)',
      laneCardDone: '{label} (ended)',
      laneRunning: 'Running',
      laneDone: 'Ended',
      appConfig: 'Config',
      appConfigTitle: 'Add or remove entries in the plugin apps.json (refresh to apply)',
      appConfigMsg: 'Config: plugin dir / apps.json (refresh after editing)',
      appProjects: '{count} projects',
      appMenuHead: '{app} · choose a project',
      appMenuPlain: 'Open app only (no project)',
      appNoEnv: 'This environment cannot launch local programs',
      appStarted: 'Started',
      appLaunchFailed: 'launch request failed',
      appLaunchFailedShort: 'Launch failed',
      // toolbar config source notice (example config / parse failure)
      appsNoticeExample: 'Using the bundled example config (no apps.json); copy apps.example.json to apps.json and edit your own',
      appsNoticeError: 'Failed to parse toolbar config: {error}',
      appsNoticeDismiss: 'Dismiss',
      // plugin updated: host code changed (stale) → restart DSH; browser code only (clientStale)
      // → a page refresh is enough. Two different costs, so two different sentences.
      staleRestart: 'Plugin updated to {repo}; restart DSH to apply (running {loaded})',
      staleRefresh: 'Plugin updated to {repo}; refresh the page to apply (running {loaded})',
      truncOlder: '⋯ {count} earlier events folded',
      // compaction visibility / heavy-session downgrade (used by historyHint)
      historyCompact: 'This session was compacted {n} times; history before compaction is not in the session store (DSH prunes old records), so the tree can only start from the current window.',
      historyHeavy: 'Large session ({nodes} nodes): downgraded, row cap {rows}, history subagents are no longer re-checked.',
      // seq gap (history really was pruned): compaction nodes never reach the chat store, so
      // counting compaction rows is always 0 in real sessions — the only observable evidence
      // is that the window's seq starts at a big number and/or has holes in it.
      historyTrimmed: 'This session was compacted; the tree starts at event #{firstSeq}{gap}. {lost}{page}',
      historyGap: ' ({n} more missing inside this window)',
      historyLost: 'The {n} missing records were pruned during compaction — paging cannot bring them back.',
      historyPaged: 'You can still page further back with the button on the right; the plugin never pages automatically, to avoid adding load to the session.',
      historyNoMore: 'No earlier page left to load; the missing records were pruned by compaction and cannot be recovered.',
      btnLoadEarlier: 'Load earlier events',
      btnNoMore: 'No earlier page left',
      btnLoading: 'Loading…',
      // load full history from disk (GET /git-tree/history): pruned records still sit on disk
      btnLoadDisk: 'Load full history from disk',
      diskLoaded: '{n} loaded',
      diskAll: 'Disk history fully loaded',
      diskDegraded: 'This Node build cannot decompress zstd, so the on-disk history cannot be read.',
      diskFailed: 'Reading history from disk failed (the host has no such route); the button was hidden.',
      historyRestored: 'Restored {n} records from disk.',
      emptyTitle: 'No events yet',
      emptyHint: 'Start a conversation and the branching event tree appears here',
      legendLine1: '◯ commit · ● push · ◉ review · ✓ test · ✕ fail · ◇ handoff · ◎ merge',
      legendLine2: '▢ artifact · ◌ wait · ⤳ xref · ↻ retry · ! error · ○ start',
      legendOlderHint: '· earlier subagents are not in this page history',
      legendForkHint: '· colored beams branch out here once a subagent starts',
      statsLine: '{events} events · {lanes} lanes · {span} · {errors} errors · Top: {tools}',
      statsLineNoTools: '{events} events · {lanes} lanes · {span} · {errors} errors',
      tipErrorPrefix: 'Error: ',
      tipErrorFallback: 'Failed',
      // tree row titles / details (buildRelayTree; resolved by lang)
      rowMainLane: 'Main session',
      rowSubagentIndex: 'Subagent #{index}',
      rowSubagentPrefix: 'Subagent',
      rowSubagent: 'Subagent {label}',
      rowSpawn: 'spawn subagent',
      rowTask: 'Task {text}',
      rowResult: 'Result {text}',
      rowMerge: 'Merge {label}',
      rowSubagentDone: 'subagent finished',
      rowLaunch: 'Launch {label}',
      rowParallel: '{count} subagents in parallel',
      rowReview: 'reviewed {count} items',
      rowStartTurn: 'Turn started',
      rowSteering: 'Steering',
      rowContext: 'Context',
      rowDeliver: 'Deliver {text}',
      rowReply: 'Reply {text}',
      rowRetry: 'Retry',
      rowError: 'Error',
      rowCompact: 'Compacting context',
      rowCommand: 'Command {text}',
      rowMaxTokens: 'max tokens reached',
      rowUnknown: 'Unknown event',
      rowSay: 'Says {text}',
      rowOutput: 'Output {text}',
      rowTurn: 'turn {turn} ',
      rowModelRetry: 'model call retry',
      rowTurnFailed: 'turn failed',
      rowCompactDetail: 'compact history',
      // real cost of compaction / abnormal turn end (new Host fields; old Host omits them all)
      rowCompactTokens: 'Context compacted · {tokens} tokens',
      rowCompactRange: 'records {start}–{end}',
      rowTurnInterrupted: 'Turn interrupted',
      rowTurnAborted: 'Turn aborted',
      rowTurnErrored: 'Turn errored',
      // turn duration (Host turn-end.durationMs); old Host omits it and must render the old text verbatim
      turnDurationRow: 'turn {turn} · {duration}',
      turnDurationSuffix: ' · {duration}',
      slowestTurn: 'slowest: turn {turn}, {duration}',
      slowestTurnBare: 'slowest: {duration}',
      slowestTurnAria: 'jump to slowest turn',
      legendCompacted: '{tokens} tokens compacted',
      // compaction rhythm: a single cost snapshot cannot show whether it is speeding up
      compactRhythmAccelerating: 'compaction accelerating ({first} → {second})',
      compactRhythmSteady: 'compaction steady (~{avg} events)',
      compactRhythmSlowing: 'compaction slowing ({first} → {second})',
      // compaction effectiveness: rhythm says how often, success + yield say whether it works
      compactEffectFailing: 'compaction failing ({rate}% ok)',
      compactEffectChurning: 'compaction churning ({yield}% yield)',
      compactEffectHealthy: 'compaction effective ({ratio}× yield)',
      compactEffectSteady: 'compaction yield steady',
      rowAppTool: 'tool',
      rowLaunchFailed: 'launch failed',
      rowLaunched: 'launched',
      glyph_review: 'review',
      glyph_review_hint: 'circle with check',
      glyph_commit: 'commit',
      glyph_commit_hint: 'hollow circle',
      glyph_push: 'push',
      glyph_push_hint: 'filled circle',
      glyph_test: 'test',
      glyph_test_hint: 'green ✓ / red ✕',
      glyph_error: 'error',
      glyph_error_hint: 'red filled circle !',
      glyph_retry: 'retry',
      glyph_retry_hint: 'red ring ↻',
      glyph_artifact: 'artifact',
      glyph_artifact_hint: 'folded square',
      glyph_wait: 'wait',
      glyph_wait_hint: 'amber ring',
      glyph_xref: 'xref',
      glyph_xref_hint: 'dashed ring',
      glyph_handoff: 'handoff',
      glyph_handoff_hint: 'diamond',
      glyph_start: 'start',
      glyph_start_hint: 'small hollow ring',
      glyph_fork: 'fork',
      glyph_fork_hint: 'hollow ring',
      glyph_merge: 'merge',
      glyph_merge_hint: 'double ring',
      glyph_tool: 'tool',
      glyph_tool_hint: 'small dot',
      glyph_app: 'app',
      glyph_app_hint: 'toolbar icon',
      // session overview (GET /git-tree/sessions): which session burned the hardest
      btnSessions: 'Sessions',
      sessionsTitle: 'Session overview',
      sessionsSortLabel: 'Sort',
      /* Same caliber as the zh table (v1.77.0): name the key that yields the same list,
       * from the top-20 id overlap measured over 200 sessions (scripts/audit-sort-keys.mjs):
       * burn 17/20 vs records, records 17/20 vs burn, toolCalls 16/20 vs burn,
       * callsPerTurn 12/20 vs burn (over half, not the same list), toolEvenness 8/20 vs
       * userMessageShare (no same-order partner; 62.5% null), bytes 4/20 vs burn —
       * bytes ranks differently even though rho is 0.92: correlated values are not
       * the same order, never say "same order" here. Labels only: the option list,
       * SESSION_SORT_KEYS and the order stay untouched (sort prefs live in localStorage). */
      sessionsSortBurn: 'Burn score ≈ Records',
      sessionsSortMtime: 'Modified',
      sessionsSortRecords: 'Records ≈ Burn score',
      sessionsSortCompactions: 'Compactions',
      sessionsSortToolCalls: 'Tool calls ≈ Records',
      sessionsSortBytes: 'Size (own order)',
      // Same redundancy as the zh table: pressure = compactions per 1k records, identical order.
      sessionsSortPressure: 'Pressure ≈ Compactions',
      /* Spread only, no verdict (same caliber as the zh table): how evenly, not how well.
       * "(60% null)" is about availability, not quality: coverage is 37.5%, the other 62.5%
       * have fewer than 2 distinct tools so evenness is undefined (nulls sort last).
       * Never read this as "useless" — many sessions just cannot be measured. */
      sessionsSortToolEvenness: 'Tool evenness (60% null)',
      // Same parenthetical convention as the zh table: this one is a direction, not a level.
      sessionsSortCallDensityTrend: 'Density trend (direction)',
      // Same caliber as the zh table: the unit is in the name (events per call), no verdict.
      sessionsSortEventsPerCall: 'Events per call',
      // Same caliber as zh: characters returned per call only, no verdict (payload size, not quality).
      sessionsSortResultCharsPerCall: 'result chars per call',
      // Same caliber as zh: median file total lines of the read results, no verdict (size only).
      sessionsSortReadLinesMed: 'median file lines',
      // Same caliber as zh: descriptive only, the unit is in the name (input tokens ÷ events).
      sessionsSortTokenInputPerEvent: 'input tokens per event',
      // Same caliber as zh: descriptive only (output ÷ input), no verdict.
      sessionsSortOutputInputRatio: 'output / input tokens',
      // Same caliber as zh: descriptive only (user messages ÷ events), no verdict.
      sessionsSortUserMessageShare: 'user message share',
      /* average tool calls in one turn (callsPerTurn in the /sessions list; the denominator is turns).
       * Count only, no verdict: many calls can mean repeated trial and error, never "efficiency".
       * "(partly same)" is measured: top-20 overlap with burn is 12/20 — over half, but not
       * the same list (burn / records / toolCalls are at 16-17/20). Say "partly", not "same". */
      sessionsSortCallsPerTurn: 'Calls/turn (partly same)',
      // Count of llm/retry events only: no verdict (retries can be jitter, not a bad session).
      sessionsSortLlmRetries: 'LLM retries',
      // Ratio only, no verdict: many failures can just mean trial and error, never "quality"/"health".
      sessionsSortToolFailRatio: 'Tool fail rate',
      // Same caliber as zh: spread only, no verdict (bursty calls can be exactly right).
      // Total wall time of background jobs (every job/settled), ms. Duration only, no verdict.
      sessionsSortJobDurationMs: 'Total job duration',
      // Same caliber as zh: median wall time of one reasoning step, never "slow"/"inefficient".
      sessionsSortStepMedianMs: 'median step time',
      // Same caliber as zh: median wall time of one tool call (result.time - call.time), never "slow".
      sessionsSortToolLatencyMedianMs: 'median tool latency',
      // Same caliber as zh: p90 of the gaps between adjacent stream chunks (ms), never "laggy".
      sessionsSortStreamP90Ms: 'stream gap p90',
      // Same caliber as zh: chars per tool call only, no verdict.
      sessionsSortArgsCharsPerCall: 'Arg chars per call',
      // Same caliber as zh: stream elements per assistant message, count only.
      sessionsSortStreamElsPerMsg: 'Stream elements/msg',
      // Same caliber as zh: messages with non-empty reasoning text / assistant messages. No verdict.
      sessionsSortReasoningShare: 'Reasoning text share',
      sessionsSortCallGapCv: 'call gap variability',
      sessionsLoading: 'Loading…',
      sessionsRefresh: 'Refresh',
      sessionsEmpty: 'No sessions',
      // No match is not "no sessions at all": the count line right above still says there are N.
      sessionsEmptySearch: 'No sessions match',
      sessionsEnv: 'This environment cannot query the local session list (no fetch)',
      sessionsFailed: 'Could not read the session list ({error})',
      sessionsPartial: 'Some sessions are not fully counted yet',
      sessionsMissing: '{n} session folders could not be read (not zero)',
      // Fresh install (the session folder does not exist yet) is a normal starting point, not an error.
      sessionsNoRoot: 'No sessions yet. Run one conversation here and it will show up.',
      // Search state (v1.57.0): shown = rows on screen, total = session folders scanned (the Host's
      // protocol never shrinks total for q, on purpose). Each number needs its own noun, or
      // "showing 1 of 1077" reads as "1 of 1077 matches" — one sentence pointing at two sets.
      // Unsearched keeps sessionsShown: there 200 < 1077 means "only the first 200 were sent".
      sessionsShownSearch: 'showing {shown} matches of {total} sessions',
      sessionsShown: 'showing {shown} of {total}',
      sessionsMeta: '{records} records · {compactions} compactions · {toolCalls} tool calls',
      sessionsPressure: '{value} /1k',
      // Tool-call evenness: spread only, no verdict (a narrow toolset is not a defect).
      // Same caliber as the zh table: size only, never a verdict.
      sessionsBytesNote: 'total size of the session files on disk (describes size only, not quality)',
      sessionsToolEvenness: 'tool evenness {value}',
      sessionsToolEvennessNote: 'how evenly tool calls are spread (0–1; higher is more even; describes spread, not quality)',
      /* Same reasoning as the zh table: exactly 1 is "unchanged", and half of real sessions are
       * exactly 1 — printing "faster 1.00" would label no-change as a direction. The number is the
       * signed percent deviation, so the direction word plus a magnitude needs no mental arithmetic. */
      sessionsTrendUp: 'faster +{pct}%',
      sessionsTrendDown: 'slower -{pct}%',
      sessionsTrendEven: 'even throughout',
      sessionsTrendNote: 'tool-call density of the second half ÷ the first half (>1 = denser later, <1 = sparser later, 1 = unchanged; describes change inside the session, not quality)',
      // Value cell (v1.52.0): while sorting by one of the three new metrics, the row shows that metric's value.
      sessionsValueEventsPerCall: 'events/call {value}',
      sessionsValueTokenInputPerEvent: 'in tok/event {value}',
      sessionsValueOutputInputRatio: 'out/in {value}',
      sessionsValueEventsPerCallNote: 'total events ÷ tool calls (larger = wider gaps between calls; describes the ratio only, no verdict)',
      sessionsValueTokenInputPerEventNote: 'input tokens ÷ events (how much context each event consumed; more tokens is not worse)',
      sessionsValueOutputInputRatioNote: 'output tokens ÷ input tokens (whether the session read or wrote; a low ratio can be exactly right)',
      /* value cell when the sort key is callsPerTurn: padded to 1 decimal (Host already rounds to 1).
       * 0 is a real observation here, so it must render as 0.0 rather than an empty cell. */
      sessionsValueCallsPerTurn: '{value} calls/turn',
      // 4 decimals, trailing zeros kept: 0 here is a real observation (no user messages at all), not "not measured".
      sessionsValueUserMessageShare: 'user msg share {value}',
      sessionsValueUserMessageShareNote: 'user messages ÷ total events (whether a human drove the session or an agent ran on its own; a low share can just mean long autonomous runs, no verdict)',
      // 3 decimals, zero-padded: 0 is a real reading (every gap equal = mechanical cadence).
      sessionsValueCallGapCv: 'call gap variability {value}',
      sessionsValueCallGapCvNote: 'standard deviation ÷ mean of the gaps between adjacent tool calls (spread only, no verdict)',
      sessionsValueCallsPerTurnNote: 'tool calls ÷ paired turns (average tool calls per turn; more calls is not better — it can be repeated trial and error)',
      // Value cell, 4 decimals zero-padded: 0 is a real reading (results exist, none failed) and the top values are only ~0.07.
      sessionsValueToolFailRatio: 'tool fail rate {value}',
      sessionsValueToolFailRatioNote: 'tool/result rows with isError ÷ total tool/result rows (ratio only; failures can be trial and error, no verdict)',
      sessionsCurrent: 'current',
      sessionsSearch: 'Search sessions (title or id)…',
      sessionsSelfHint: 'The current session already shows its live tree, so there is nothing to preview here — select another row and press Enter to see that read-only tree',
      sessionsFoot: 'Click a row for its dispatch stats · sessions with fewer than 3 dispatches show none',
      sessionsNoTitle: '(untitled)',
      sessionsUncounted: 'not measured',
      sessionsUncountedNote: '{n} not measured',
      sessionsUncountedSort: '{n} not ranked (the metric does not apply to them)',
      sessionsLoadMore: 'Load earlier sessions',
      // Under a query, hasMore counts filtered rows: it promises more matches, not older sessions.
      sessionsLoadMoreSearch: 'Load more matching sessions',
      sessionsLoadMoreFailed: 'Could not load earlier sessions ({error})',
      sessionsLoadMoreStuck: 'That page added no new sessions (the host said there were more)',
      sessionsBudgetNote: 'Stats cover only the {n} most recent sessions (decoding budget is limited); older sessions are null, not zero',
      sessionsStatsMissing: '{n} rows not measured (decoding budget reached): their records / compactions / tool calls show —, not 0',
      sessionsStatsMissingRow: 'Records / compactions / tool calls of this row were not measured (decoding budget reached) and show —, not 0',
      /* Same five selected-key caveats as the zh table (same four diagnoses, one sentence each —
       * never one word reused). Whole sentences live in the .gt-sessions-note row, so the
       * 25-char label ruler (test/logic.mjs 395) does not apply here. */
      sessionsSortCaveatCallDensityTrend: 'The density trend is not a fit for split-half: its value is already a ratio of the two halves, so splitting a half again measures a quarter, and the negative correlation comes from that nesting rather than from the quantity moving.',
      sessionsSortCaveatUserMessageShare: 'The user message share has a negative split-half reliability (-0.40 / -0.22): the two halves do not measure the same thing — the share shifts as the session progresses and tracks the record count (rho = -0.60, roughly an inverted session length).',
      sessionsSortCaveatToolFailRatio: 'The tool fail rate has a tiny denominator: over half of the sessions (86 / 152) stay at exactly 0, and 1 failed call out of 4 lands on top — with only a few calls the ratio gets amplified.',
      sessionsSortCaveatResultCharsPerCall: 'result chars per call leans toward the start of a session: 3693 chars in the front half vs 1408 in the back, so the whole-session value mostly mirrors the front half.',
      sessionsSortCaveatOutputInputRatio: 'The output/input token ratio also leans toward the start: 0.257 (front half) to 0.576 (back half), so the whole-session value sits closer to the front half.',
      sessionsDispatch: '{count} dispatches · {batches} batches · {parallelism}% parallel · max {maxConcurrency}',
      sessionsCallsPerTurn: '{callsPerTurn} calls/turn',
      sessionsRetriesCount: '{total} retries',
      sessionsRetries: '{total} retries · {kinds} reasons',
      sessionsRetriesMixed: '{total} retries · {kinds} reasons (mixed causes)',
      previewBanner: 'Previewing the event tree of {id} · read-only (not the current session)',
      previewBack: 'Back to current session',
      previewOpen: 'View tree',
      previewOpenAria: 'Preview the event tree of session {id} (read-only)',
      previewOpenTitle: 'Preview this session tree read-only (does not switch the current session or write anything)',
      previewOpenNote: 'Preview the selected session tree read-only (does not switch sessions)',
      previewLoading: 'Reading this session history…',
      previewFailed: 'Could not read the history ({error})',
      previewNotFound: 'The host cannot find this session (deleted, or in another workspace)',
      previewDegraded: 'This Node build cannot decompress zstd, so the on-disk history is unreadable',
      previewNoFetch: 'This environment cannot fetch local history (no fetch)',
      previewEmpty: 'This session history was pruned by compaction — nothing to show',
      previewEmptyTitle: 'Cannot read this session events',
      previewLimited: 'Only the latest {n} records were loaded (earlier ones not fetched)',
      previewLimitedMore: 'Loaded {n} records (oldest first) · earlier ones not fetched yet',
      previewLimitedAll: 'All {n} records loaded · nothing earlier',
      previewPageFailed: 'Could not load earlier records ({error})',
      previewPageStuck: 'That page had no earlier records (reached the beginning)',
      previewIncomplete: 'Only part of this session records were read this time (read budget used up) — not all of them.',
      previewIncompleteEmpty: 'No events could be read this time (read budget used up); there may be more records.',
      previewIncompleteTitle: 'Could not read this session events this time',
      previewIncompletePage: 'This page could not be read (read budget used up); there may be more records.',
      historyIncomplete: 'Only part of the records were read this time (read budget used up) — not all of them.',
      timeJustNow: 'just now',
      timeMinutes: '{n} min ago',
      timeHours: '{n} h ago',
      timeDays: '{n} d ago',
    },
  };

  const LANG_STORAGE_KEY = 'dsh-git-tree:lang';
  const PREFS_STORAGE_KEY = 'dsh-git-tree:prefs';
  const LOCALES = { zh: 'zh-CN', en: 'en-US' };
  const DEFAULT_PREFS = { lang: null, dense: false, follow: true, focusLane: null, recentOnly: false };

  function isLang(v) {
    return v === 'zh' || v === 'en';
  }

  /** 取文案：替换 {name} 占位；vars 里没有的占位原样保留，绝不抛错。 */
  function t(lang, key, vars) {
    const table = STRINGS[isLang(lang) ? lang : 'zh'] || STRINGS.zh;
    const raw = table && typeof table[key] === 'string' ? table[key] : key;
    if (!vars) return raw;
    return raw.replace(/\{(\w+)\}/g, function (m, name) {
      if (!Object.prototype.hasOwnProperty.call(vars, name)) return m;
      const v = vars[name];
      return v == null ? m : String(v);
    });
  }

  /** 语言判定：显式 zh/en 优先；'auto' 或缺失时看 navigator.language 前缀。 */
  function resolveLang(navigatorLanguage, stored) {
    if (isLang(stored)) return stored;
    const v = typeof navigatorLanguage === 'string' ? navigatorLanguage.toLowerCase() : '';
    return v.indexOf('zh') === 0 ? 'zh' : 'en';
  }

  function localeOf(lang) {
    return LOCALES[isLang(lang) ? lang : 'zh'] || 'zh-CN';
  }

  function prefsStorage() {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  }

  /** 显式语言键：'dsh-git-tree:lang'（'zh' / 'en' / 'auto'）。 */
  function readLangKey(storage) {
    try {
      if (!storage || typeof storage.getItem !== 'function') return null;
      const raw = storage.getItem(LANG_STORAGE_KEY);
      return raw === 'zh' || raw === 'en' || raw === 'auto' ? raw : null;
    } catch (err) {
      return null;
    }
  }

  function writeLangKey(storage, lang) {
    try {
      if (!storage || typeof storage.setItem !== 'function') return;
      if (lang !== 'auto' && !isLang(lang)) return;
      storage.setItem(LANG_STORAGE_KEY, lang);
    } catch (err) { /* 隐私模式写不进去就算了 */ }
  }

  /** 偏好归一化：类型不对的字段一律退回默认值（readPrefs/writePrefs 共用）。 */
  function normalizePrefs(prefs) {
    const p = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
    const lang = p.lang === 'auto' || isLang(p.lang) ? p.lang : null;
    const focus = typeof p.focusLane === 'number' && isFinite(p.focusLane) && p.focusLane >= 0
      ? Math.floor(p.focusLane) : null;
    return {
      lang: lang, dense: p.dense === true, follow: p.follow !== false, focusLane: focus,
      // 默认关闭：老用户存下的偏好里没有这个键，读出来必须是 false（不改现有行为）
      recentOnly: p.recentOnly === true,
    };
  }

  /** 读偏好：storage 缺失 / getItem 抛错 / JSON 半截 / 值类型不对，一律返回默认值。 */
  function readPrefs(storage) {
    try {
      if (!storage || typeof storage.getItem !== 'function') return Object.assign({}, DEFAULT_PREFS);
      const raw = storage.getItem(PREFS_STORAGE_KEY);
      if (typeof raw !== 'string' || !raw) return Object.assign({}, DEFAULT_PREFS);
      return normalizePrefs(JSON.parse(raw));
    } catch (err) {
      return Object.assign({}, DEFAULT_PREFS);
    }
  }

  function writePrefs(storage, prefs) {
    try {
      if (!storage || typeof storage.setItem !== 'function') return;
      storage.setItem(PREFS_STORAGE_KEY, JSON.stringify(normalizePrefs(prefs)));
    } catch (err) { /* 隐私模式写不进去就算了 */ }
  }

  /* ===== 视图 / 会话列表的本地记忆 =====
   * 视图（事件树 / 会话总览）用**独立**的键：readPrefs 的返回形状（四个字段）被自测逐字
   * 断言过，往里塞新字段会直接破坏它，所以两者分开存。
   * 会话列表也缓存一份：打开视图先画上次的列表、再去刷新，既不白屏，也不多发请求。 */
  const VIEW_STORAGE_KEY = 'dsh-git-tree:view.v1';
  const SESSIONS_STORAGE_KEY = 'dsh-git-tree:sessions.v1';

  function readViewKey(storage) {
    try {
      if (!storage || typeof storage.getItem !== 'function') return null;
      const raw = storage.getItem(VIEW_STORAGE_KEY);
      return raw === 'tree' || raw === 'sessions' ? raw : null;
    } catch (err) {
      return null;
    }
  }

  function writeViewKey(storage, view) {
    try {
      if (!storage || typeof storage.setItem !== 'function') return;
      if (view !== 'tree' && view !== 'sessions') return;
      storage.setItem(VIEW_STORAGE_KEY, view);
    } catch (err) { /* 隐私模式写不进去就算了 */ }
  }

  /* ===== 排序选择的本地记忆（v1.58.0）=====
   * 缺陷：排序的初始值硬编码 'burn'，14 个排序键里选第 10 个，一刷新就回到 burn ——
   * 而语言 / 视图 / 密集 / 关注泳道 / 跟随 全都记得住，排序是唯一「选了就丢」的偏好。
   * 为什么**不塞进 prefs**：readPrefs 的返回形状（五个字段）被自测逐字断言（deepEqual 到
   * 字段级），往 normalizePrefs 里加 sort 会直接让「readPrefs 行为不变」这条回归变红，
   * 也会让每个老调用点读到一份形状变了的偏好对象。所以照 view.v1 的做法另开一个键。
   * 值用 JSON 信封 { key, at }（不是裸字符串）：裸字符串分不清「没存过」与「存了个坏值」，
   * 而这里要求读到未知键（hacked / 老版本残留键名）必须回落 burn 且不报错。
   * 只落盘 SESSION_SORT_KEYS 里的键：坏值不许被写进去固化下来。 */
  const SORT_STORAGE_KEY = 'dsh-git-tree:sort.v1';
  const DEFAULT_SESS_SORT = 'burn';

  /** 读排序选择：没存过 / 坏 JSON / 值不是合法键 / storage 抛错 → 一律 burn，绝不抛。 */
  function readSortKey(storage) {
    try {
      if (!storage || typeof storage.getItem !== 'function') return DEFAULT_SESS_SORT;
      const raw = storage.getItem(SORT_STORAGE_KEY);
      if (typeof raw !== 'string' || !raw) return DEFAULT_SESS_SORT;
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || Array.isArray(data)) return DEFAULT_SESS_SORT;
      return typeof data.key === 'string' && isSessionSortKey(data.key) ? data.key : DEFAULT_SESS_SORT;
    } catch (err) {
      return DEFAULT_SESS_SORT;
    }
  }

  function writeSortKey(storage, key) {
    try {
      if (!storage || typeof storage.setItem !== 'function') return;
      if (!isSessionSortKey(key)) return;
      storage.setItem(SORT_STORAGE_KEY, JSON.stringify({ key: key, at: Date.now() }));
    } catch (err) { /* 隐私模式写不进去就算了 */ }
  }

  /** 读会话列表缓存：坏 JSON / 形状不对 / storage 抛错，一律当没有（返回 null）。 */
  function readSessionsCache(storage) {
    try {
      if (!storage || typeof storage.getItem !== 'function') return null;
      const raw = storage.getItem(SESSIONS_STORAGE_KEY);
      if (typeof raw !== 'string' || !raw) return null;
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || !Array.isArray(data.sessions)) return null;
      return data.sessions.filter(function (s) { return !!s && typeof s === 'object'; });
    } catch (err) {
      return null;
    }
  }

  function writeSessionsCache(storage, sessions) {
    try {
      if (!storage || typeof storage.setItem !== 'function') return;
      if (!Array.isArray(sessions) || !sessions.length) return;
      // 只存 Host 已经返回的公开投影（id / project / title / 统计字段），最多 200 条
      storage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify({ at: Date.now(), sessions: sessions.slice(0, 200) }));
    } catch (err) { /* 配额满 / 隐私模式写不进去就算了 */ }
  }

  /** 搜索：任一字段大小写不敏感子串命中即 true；空 query 对任何行都 true。 */
  function matchEvent(row, query) {
    const q = String(query == null ? '' : query).trim().toLowerCase();
    if (!q) return true;
    if (!row || typeof row !== 'object') return false;
    const fields = [row.title, row.detail, row.name, row.callId];
    for (let i = 0; i < fields.length; i += 1) {
      const f = fields[i];
      if (typeof f === 'string' && f.toLowerCase().indexOf(q) >= 0) return true;
    }
    return false;
  }

  /* ===== 会话总览（消费 GET /git-tree/sessions 的纯函数）=====
   * 为什么放在模块顶层：面板要回答的是「哪个会话最烧」，而排序 / 过滤 / 相对时间都是
   * 可以写死断言的规则，塞进渲染里就没法自测。Host 已经把列表按 sort 排好，这里再实现
   * 一遍是为了两件事：① 视图切换 / 本地缓存时能就地重排，不必再发一次请求；
   * ② 排序规则能被 node 直接测到。
   * 两条硬规则：null（Host 没算出来）无论 asc/desc 一律排末尾；绝不修改入参数组。 */
  /* 工具均匀度（toolEvenness）必须在这份表里：Host 从 v1.36.0 起就把该键列进
   * SESSION_SORT_KEYS（index.js），sortValue 里也有显式分支（null 排末尾），但客户端漏了它 ——
   * 行上显示了数字，下拉框却不给入口 = UI 让用户少一个动作（v1.19.0 的反面：不是承诺做不到，
   * 而是做到了没给入口）。两份表必须逐字一致，否则 Host 能排、界面排不了。 */
  /* eventsPerCall 也必须在这份表里：Host 的 SESSION_SORT_KEYS（index.js）把它列进去、
   * sortValue 里有显式分支（null 排末尾），客户端少一条 = 行上有数字、下拉框不给入口。
   * 两份表必须逐字一致（test/logic.mjs 278 号断言逐项 deepEqual）。 */
  /* userMessageShare 也必须在这份表里（Host 的 SESSION_SORT_KEYS 已经列进去、sortValue 有显式分支）：
   * 少一条 = 行上有数字、下拉框不给入口（v1.19.0 的反面缺陷，本仓库已记过两次）。
   * 两份表必须逐字一致（test/logic.mjs 278 号断言逐项 deepEqual）。 */
  /* callGapCv 同理也必须在这份表里（Host 已列进去、sortValue 有显式分支，reason 见上） */
  /* callsPerTurn 也必须在这份表里（v1.59.0）：Host 把它列进 SESSION_SORT_KEYS、sortValue 有
   * 显式分支（null 排末尾），/sessions 清单也带这个值 —— 客户端少一条 = 行上有数字、下拉框
   * 不给入口（v1.19.0 的反面缺陷，本仓库已记过多次）。位置与 Host 逐字一致：插在 callGapCv
   * 之前，不挪走 373 号用例的现场锚点（列表最后一个键仍是 callGapCv）。 */
  /* llmRetries 也必须在这份表里（v1.79.0）：Host 已经把它列进 SESSION_SORT_KEYS
   * （index.js），sortValue 有显式分支（null 排末尾）—— 客户端少一条 = Host 能按它排、
   * 界面却不给入口（v1.19.0 的反面缺陷，本仓库已记过多次）。
   * 位置与 Host 逐字一致：插在 callsPerTurn 之后、callGapCv 之前（列表最后一个键仍是
   * callGapCv，373 号用例的现场锚点不动）。 */
  /* toolFailRatio 也必须在这份表里（v1.82.0）：Host 已经把它列进 SESSION_SORT_KEYS
   * （index.js），sortValue 有显式分支（null 排末尾）—— 客户端少一条 = Host 能按它排、
   * 界面却不给入口（v1.19.0 的反面缺陷，本仓库已记过多次）。
   * 位置与 Host 逐字一致：插在 llmRetries 之后、jobDurationMs 之前（列表最后一个键仍是
   * callGapCv，373 号用例的现场锚点不动）。 */
  /* resultCharsPerCall / stepMedianMs（v1.103.0，18 → 20 键）同样必须在这份表里，理由同上：
   * Host 的 SESSION_SORT_KEYS 已经列进去、sortValue 的通用数字分支能排（0 是有效观测、
   * null 排末尾）—— 客户端少一条就成了「Host 能排、下拉框不给入口」。
   * 位置与 Host 逐字一致：resultCharsPerCall 在 eventsPerCall 之后（同属「一次调用」口径），
   * stepMedianMs 在 jobDurationMs 之后（同属墙钟耗时），callGapCv 仍是最后一个键。 */
  /* argsCharsPerCall / streamElsPerMsg（本版，20 → 22 键）：4 个候选先过双口径复核，
   * 只有这两个通过（args 0.7384 / stream 0.4686；asstCharsPerMsg 与 outputTokensPerMsg
   * 两个口径 |rho| 都 0.92 上下、互为共线，被驳回、不进表）。
   * 位置与 Host 逐字一致：argsCharsPerCall 在 callDensityTrend 之后、eventsPerCall 之前
   *（与 eventsPerCall / resultCharsPerCall 共用「工具调用条数」这个分母），streamElsPerMsg
   * 在 userMessageShare 之后、callsPerTurn 之前（按单位计的条数），callGapCv 仍是最后一个键。 */
  /* streamP90Ms（本版，24 → 25 键）：流式延迟族（同一份 dt 原料的三个切面）只取这一个。
   * 双口径实测 max|rho|（27 键候选表，同一趟跑）：streamP90Ms 0.2434 / 0.4535 → 通过
   *（window 口径随 8s 预算抖动，重跑是 0.2632；全量口径稳定 0.4534，1340 对）；streamMaxMs 0.4345 / 0.6762、
   * dt[0] 中位数 0.3046 / 0.3791 虽然也没到 0.8，但它们是**同一条轴**（三者之间 rho -0.43 / 0.31 / -0.38），
   * 而且后两个一个距 0.8 只剩 12.38pp、一个众数 0 占 80% —— 都不进排序键（后者连字段都删了）。
   * 位置与 Host 逐字一致：插在 toolLatencyMedianMs 之后、callGapCv 之前（同属墙钟耗时一族），
   * callGapCv 仍是最后一个键（373 号用例的锚点不动）。 */
  /* toolLatencyMedianMs / reasoningShare（上一版，22 → 24 键）：最后两个候选走同一套双口径判定，
   * 两个都通过（toolLatency 0.7305 / 0.5984、reasoning 0.3527 / 0.3834）。
   * 位置与 Host 逐字一致：toolLatencyMedianMs 在 stepMedianMs 之后、callGapCv 之前
   *（同属墙钟耗时），reasoningShare 在 streamElsPerMsg 之后、callsPerTurn 之前
   *（与 streamElsPerMsg 共用 assistant/message 条数这个分母）。callGapCv 仍是最后一个键。
   * ⚠️ toolLatencyMedianMs 距 0.8 只有 6.95pp（窗口口径那 0.7305 更是只有 44 对样本），
   * 随语料增长可能越线 —— 那时按「共线」撤掉它，不是调高阈值。 */
  const SESSION_SORT_KEYS = ['burn', 'mtime', 'records', 'compactions', 'toolCalls', 'bytes', 'pressure', 'toolEvenness', 'callDensityTrend', 'argsCharsPerCall', 'eventsPerCall', 'resultCharsPerCall', 'readLinesMed', 'tokenInputPerEvent', 'outputInputRatio', 'userMessageShare', 'streamElsPerMsg', 'reasoningShare', 'callsPerTurn', 'llmRetries', 'toolFailRatio', 'jobDurationMs', 'stepMedianMs', 'toolLatencyMedianMs', 'streamP90Ms', 'callGapCv'];
  const SESSION_SORT_LABELS = {
    burn: 'sessionsSortBurn',
    mtime: 'sessionsSortMtime',
    records: 'sessionsSortRecords',
    compactions: 'sessionsSortCompactions',
    toolCalls: 'sessionsSortToolCalls',
    bytes: 'sessionsSortBytes',
    pressure: 'sessionsSortPressure',
    /* 措辞只描述分布、不判好坏：toolEvenness 的 0–1 是「工具调用摊得平不平」，
     * 摊得平不等于这个会话好（单一工具也可能是对的）。所以文案不许出现「越高越好」。 */
    toolEvenness: 'sessionsSortToolEvenness',
    /* 密度趋势也是排序键：它和 toolEvenness 都能排，但方向不同 —— 均匀度问「平不平」，
     * 趋势问「越跑越密还是越疏」。两者的判据都只看会话自己的数据，null 一律排末尾。 */
    callDensityTrend: 'sessionsSortCallDensityTrend',
    /* 每次工具调用平均带多少字参数（本版新增）：只描述「一次调用带进去多大的正文」，
     * 不判好坏 —— 参数长可能是在写一个大文件，也可能一次塞了一整页，方向完全不同。
     * 与 eventsPerCall / resultCharsPerCall 共用同一个分母（工具调用条数），所以紧挨着排。 */
    argsCharsPerCall: 'sessionsSortArgsCharsPerCall',
    /* 每次调用的事件数：只描述「平均每次工具调用之间有多少件事」，不判好坏 ——
     * 比值高可能是一次调用前后夹了一堆重试，也可能是大量思考/派发，方向完全相反。 */
    eventsPerCall: 'sessionsSortEventsPerCall',
    /* 每次工具调用平均拿回多少字：只描述「一次调用带回来多大的正文」，不判好坏 ——
     * 返回字多可能是在读长文档，也可能是同一次调用把整页都拉回来了，方向完全不同。
     * 与 eventsPerCall 共用同一个分母（工具调用条数），所以紧挨着它排。 */
    resultCharsPerCall: 'sessionsSortResultCharsPerCall',
    /* 读文件体量（本版新增）：这个会话读过的文件有多大 —— 所有 read 结果报的**文件总行数**
     * （meta.totalLines）的会话中位数。只描述「典型的文件有多长」，**不评价** ——
     * 读长文件不一定更费、读短文件也不一定更省，方向本来就不确定。
     * 与 argsCharsPerCall / resultCharsPerCall 同属「内容体量」一族，所以紧挨着它们排
     * （一个问带进去多少字、一个问拿回多少字、一个问读的文件多长）。 */
    readLinesMed: 'sessionsSortReadLinesMed',
    /* 每个事件的输入 token：同样只描述、不判好坏 —— token 多可能是在读长文档，不代表烧。
     * 与 Host 的 SESSION_SORT_KEYS 逐字一致（test/logic.mjs 278 号断言 deepEqual）。 */
    tokenInputPerEvent: 'sessionsSortTokenInputPerEvent',
    /* 输出/输入 token（3 位小数）：同样只描述、不评价 —— 比值低可能正是因为读完长文档
     * 只写了一句结论，不代表会话「啰嗦」或「低效」。
     * 与 Host 的 SESSION_SORT_KEYS 逐字一致（test/logic.mjs 278 号断言 deepEqual）。 */
    outputInputRatio: 'sessionsSortOutputInputRatio',
    /* 用户消息条数 ÷ 事件总数（4 位小数）：只描述「这个会话是人在推还是 agent 在自己跑」，
     * **不评价** —— 占比低不代表坏（长时间自主执行可能正是效率高的表现），
     * 所以绝不用「自主性 / 依赖度 / 人机协作度」这类词。
     * 与 Host 的 SESSION_SORT_KEYS 逐字一致（test/logic.mjs 278 号断言 deepEqual）。 */
    userMessageShare: 'sessionsSortUserMessageShare',
    /* 每条助手消息平均几个流式元素（本版新增）：只描述「一条消息被切成了几块」，
     * 不评价 —— 切得碎可能是长回答，也可能是一堆短块，方向不确定。
     * 分母是**助手消息条数**（与 callsPerTurn 的回合数不是一回事），所以紧挨着 callsPerTurn 之前。 */
    streamElsPerMsg: 'sessionsSortStreamElsPerMsg',
    /* reasoning 占比（本版新增）：带非空 reasoning 文本的助手消息 ÷ 助手消息条数。
     * 只描述「多少条消息真的带推理正文」，**不评价** —— 占比低可能是这个任务本来就不需要
     * 长推理，绝不写「思考深度 / 认真程度」这类词。
     * 分母是助手消息条数（与 streamElsPerMsg 同一个），所以紧挨着它排。 */
    reasoningShare: 'sessionsSortReasoningShare',
    /* 每轮工具调用数：一轮里平均调几次工具。分母是**回合数**，与 eventsPerCall（每次调用之间
     * 有多少件事）是两个方向完全不同的量，别混。只描述次数 —— **调用多不代表好**
     * （可能是反复试错），所以绝不用「效率 / 积极度 / 勤奋」这类评价词。 */
    callsPerTurn: 'sessionsSortCallsPerTurn',
    /* 会话被 LLM 重试过几次（llm/retry 事件条数）：只描述次数、不判好坏 ——
     * 重试多可能是网络抖动，也可能是超长任务被迫重来，不代表这个会话「差」，
     * 所以绝不用「稳定性 / 可靠性 / 失败率」这类词。 */
    llmRetries: 'sessionsSortLlmRetries',
    /* 工具失败率（isError 的 tool/result 条数 ÷ tool/result 总条数，0–1，4 位小数）：
     * 只描述比例、不判好坏 —— 失败多可能正是在试错，不代表这个会话「差」，
     * 所以绝不用「质量 / 健康 / 可靠」这类词。
     * 与 Host 的 SESSION_SORT_KEYS 逐字一致（test/logic.mjs 278 号断言 deepEqual）。 */
    toolFailRatio: 'sessionsSortToolFailRatio',
    /* 该会话里后台任务（bash / pwsh）settled 事件的 startedAt→finishedAt 总耗时，毫秒。
     * 只描述「一共跑了多久」，**不评价** —— 跑得久可能正是在跑一个长任务，
     * 所以绝不用「慢 / 拖沓 / 低效 / 性能」这类词。
     * 与 Host 的 SESSION_SORT_KEYS 逐字一致（test/logic.mjs 278 号断言 deepEqual）。 */
    jobDurationMs: 'sessionsSortJobDurationMs',
    /* 一个推理步骤的耗时中位数（毫秒）：只描述「典型一步要多久」，**不评价** ——
     * 慢可能正是在读长文档或跑大工具，所以绝不用「卡 / 拖沓 / 低效」这类词。
     * 与 jobDurationMs 同属墙钟耗时，紧挨着它排（一个管后台任务，一个管推理步骤）。 */
    stepMedianMs: 'sessionsSortStepMedianMs',
    /* 工具调用延迟中位数（毫秒，本版新增）：tool/result 时间 − tool/call 时间，按 callId 配对。
     * 只描述「一次工具调用典型要等多久」，**不评价** —— 慢可能正是在读大文件 / 跑长命令，
     * 绝不写「卡 / 拖沓 / 低效 / 性能」这类词。
     * 与 stepMedianMs / jobDurationMs 同属墙钟耗时（一个管工具这一跳、一个管推理步骤、
     * 一个管后台任务），所以紧挨着 stepMedianMs 排。 */
    toolLatencyMedianMs: 'sessionsSortToolLatencyMedianMs',
    /* 流式增量的 90 分位（毫秒，本版新增）：一个会话里流式块内相邻两段的间隔，十个里有九个
     * 不超过这个毫秒数。只描述「尾部有多长」，**不评价** —— 间隔长可能正是在等一次大计算，
     * 绝不写「卡 / 流畅 / 性能」这类词。
     * 与 jobDurationMs / stepMedianMs / toolLatencyMedianMs 同属墙钟耗时，所以紧挨着它们排
     * （一个管后台任务、一个管推理步骤、一个管工具这一跳、一个管流式增量的尾部）。 */
    streamP90Ms: 'sessionsSortStreamP90Ms',
    /* 调用间隔变异系数：也只描述、不评价 —— 波动大可能正是「先想很久再连着做」，
     * 那是正常的工作方式，所以绝不用「规律性 / 节奏感 / 稳定性」这类词。
     * 与 Host 的 SESSION_SORT_KEYS 逐字一致（test/logic.mjs 278 号断言 deepEqual）。 */
    callGapCv: 'sessionsSortCallGapCv',
  };
  /* 燃烧分色条：复用现有泳道色板（绿 = 正常 / 蓝 = 偏高 / 粉 = 烧得最凶），不新造颜色 */
  const BURN_COLORS = { low: LANE_COLORS[2], mid: LANE_COLORS[0], high: LANE_COLORS[3] };

  function isSessionSortKey(key) {
    for (let i = 0; i < SESSION_SORT_KEYS.length; i += 1) {
      if (SESSION_SORT_KEYS[i] === key) return true;
    }
    return false;
  }

  /** 取排序值：null / 缺失 / NaN / 字符串一律当 null（Host 算不出来给的就是 null，不伪造 0）。 */
  function sessionSortValue(session, key) {
    if (!session || typeof session !== 'object') return null;
    const v = session[key];
    return typeof v === 'number' && isFinite(v) ? v : null;
  }

  /** 会话排序（前端兜底）：未知 key 回落 burn；null 值永远排末尾；返回新数组。 */
  function sortSessions(list, key, order) {
    const arr = Array.isArray(list) ? list.slice() : [];
    const k = isSessionSortKey(key) ? key : 'burn';
    const dir = order === 'asc' ? 1 : -1;
    arr.sort(function (a, b) {
      const va = sessionSortValue(a, k);
      const vb = sessionSortValue(b, k);
      if (va === null && vb === null) return 0;
      if (va === null) return 1; // 升序也一样：null 不许跑到最前面
      if (vb === null) return -1;
      if (va === vb) return 0;
      return va < vb ? -dir : dir;
    });
    return arr;
  }

  /* ===== 「排不出来」的计数（v1.56.0）=====
   * 缺陷（真浏览器受控实验，4 场景）：「显示 N / 共 M 个」后面那句「其中 n 个未统计」
   * 原来只数 s.burn 为 null 的行，**与当前排序键无关**。于是：
   *   · 按 toolEvenness 排序、6 行该键为 null（实测本机 63% 的会话都是 null）→ 文本一字不提，
   *     6 行默默沉到末尾，用户看不出为什么；
   *   · 同一份数据换成 burn 排序 → 文本里的数字一个都不变（决定性证据）。
   * 计数必须跟着**当前排序键**走：文本说的「n」就是本次真的排不出来的行数。
   * 两个口径都从 sessionSortValue 出发 —— 与 sortSessions 的沉底判据同一个来源，
   * 不许出现「计数说没有、行却排在最后」这种自相矛盾。 */

  /** 某个会话在**这个排序键**下有没有值。false = 有值（含 0：0 是有效观测，不是缺）。
   * mtime / bytes 来自扫盘，正常数据永远有值；这里**不特判**它们：
   * 真丢了就如实算「排不出来」（排序时它也真的沉底），不替它编一个 0。 */
  function sessSortValueMissing(session, key) {
    return sessionSortValue(session, key) === null;
  }

  /** 当前排序键下排不出来的行数（计数文案的唯一判据）。只管**排序这一维**，
   * 与「Host 有没有算统计」是两件事：burn 全有值、只有 toolEvenness 缺的行也算在里。 */
  function sessSortMissingCount(list, key) {
    const arr = Array.isArray(list) ? list : EMPTY;
    let n = 0;
    for (let i = 0; i < arr.length; i += 1) {
      if (sessSortValueMissing(arr[i], key)) n += 1;
    }
    return n;
  }

  /** 计数后缀（空串 = 整句不出现，n<=0 时不渲染）。两种缺失必须说成两件事：
   *  · burn 缺值 = Host 没算出统计 → 保留原有「其中 n 个未统计」逐字不变；
   *  · 其它指标缺值 = 这个指标对该会话不适用（行还在、burn 也有值）→ 说「排不出来」。
   * 排序键未知时按 burn 兜（与 sortSessions / sessionsListUrl 的兜底一致），
   * 不让一个非法 key 悄悄走「排不出来」的说法。 */
  function sessUncountedSuffix(nullCount, sortKey, lang) {
    const n = typeof nullCount === 'number' && isFinite(nullCount) && nullCount > 0
      ? Math.floor(nullCount) : 0;
    if (n <= 0) return '';
    const lg = isLang(lang) ? lang : 'zh';
    const key = isSessionSortKey(sortKey) ? sortKey : 'burn';
    const note = key === 'burn'
      ? t(lg, 'sessionsUncountedNote', { n: n })
      : t(lg, 'sessionsUncountedSort', { n: n });
    return ' · ' + note;
  }

  /* ===== 「这一行到底算没算出来」（v1.83.0）=====
   * /sessions 只有 8 秒解压预算，前 200 名会话合计 538MB —— 超预算的行统计字段一律 null
   * （Host 从不伪造 0）。但界面此前只留下空白 / 「—」，用户分不清两件事：
   *   「这个会话真的 0 次工具调用」和「没扫到，不知道」。
   * Host 现在给每行 statsReady（布尔：这一行的统计是否真的算出来了）与响应级 statsMissing
   * （本次窗口里没算出来的行数）。判据只从这两个字段出发：
   *  · statsReady === false → 占位「—」，**哪怕字段里混进了数字也不当真**（Host 已声明这一行
   *    没算，把数字当观测值显示出来就等于伪造）；
   *  · statsReady === true → 按值渲染：0 就是 0（真观测值，与「没算」必须长得不一样）；
   *  · 老 Host 没有这个键（undefined / 坏形状）→ 退回逐字段判据（数字照显示、null 给「—」），
   *    行的 DOM 与升级前逐字一致。 */
  const SESS_STAT_PLACEHOLDER = '—';

  /** 一行一个统计字段（records / compactions / toolCalls）的显示文本。
   * 返回 { text, missing }：missing=true 表示这一格是「没算到」的占位，不是观测值。 */
  function sessStatCell(session, value) {
    const s = session && typeof session === 'object' ? session : null;
    if (s && s.statsReady === false) return { text: SESS_STAT_PLACEHOLDER, missing: true };
    if (typeof value === 'number' && isFinite(value)) return { text: String(value), missing: false };
    return { text: SESS_STAT_PLACEHOLDER, missing: true };
  }

  /** 这一行是不是 Host 明确说「没算」的（行上的 data-stats / 值格 title 用）：
   * 只认布尔 false —— 老 Host 没有这个键的 null 行仍走逐字段判据，不额外长出一条解释。 */
  function sessStatsNotMeasured(session) {
    return !!(session && typeof session === 'object' && session.statsReady === false);
  }

  /** 响应级说明「本次 n 行未统计」：只认 Host 的 statsMissing（整数且 > 0）。
   * 缺失 / 0 / 负数 / 坏形状（"50" / null / NaN）→ 空串 → 整条不渲染：
   * 不知道几行没算就不解释，更不替 Host 编一个数字。
   * 与 sessionBudgetNote 分工：这条是 Host 给出的数（本次窗口几行没算到），
   * 那条讲为什么会这样（统计只覆盖最近 n 个会话）。两者都在时只说前者，免得同一件事说两遍。 */
  function sessionsStatsMissingNote(info, lang) {
    if (!info || typeof info !== 'object') return '';
    const n = info.statsMissing;
    if (typeof n !== 'number' || !isFinite(n) || n <= 0) return '';
    return t(isLang(lang) ? lang : 'zh', 'sessionsStatsMissing', { n: Math.floor(n) });
  }

  /** 说明条的唯一构建入口（与 sessionsMoreRow 同一种做法：渲染处与自测打同一个函数）。
   * 返回 null = 整条不出现。复用现有 .gt-sessions-note 的灰字说明风格，不新增视觉语言。 */
  function sessionsStatsMissingRow(h, text) {
    const body = typeof text === 'string' ? text.trim() : '';
    if (!body) return null;
    return h('div', {
      className: 'gt-sessions-note',
      'data-gt': 'sessions-stats-missing',
      role: 'status',
    }, body);
  }

  /* 分半信度偏低的那五项（G6 闸门判出来的）：选中时说明条要说清「这条尺子对它量的是什么」。
   * 键 → 文案键的映射只此一份：判据、渲染、自测都打下面两个函数，不再各写一套。
   * 不在表里的键（其余二十一项）返回空串 → 整条不出现（不是占位、不是灰字）。 */
  const SESSIONS_SORT_CAVEAT_LABELS = {
    callDensityTrend: 'sessionsSortCaveatCallDensityTrend',
    userMessageShare: 'sessionsSortCaveatUserMessageShare',
    toolFailRatio: 'sessionsSortCaveatToolFailRatio',
    resultCharsPerCall: 'sessionsSortCaveatResultCharsPerCall',
    outputInputRatio: 'sessionsSortCaveatOutputInputRatio',
  };

  /** 当前排序键的「这条尺子怎么量」整句说明：返回空串 = 不出现。
   * 未知键 / 坏形状 / 老 Host 没有这个键一律空串 —— 不解释没被问到的东西。 */
  function sessionsSortCaveat(key, lang) {
    const labelKey = SESSIONS_SORT_CAVEAT_LABELS[key];
    if (!labelKey) return '';
    return t(isLang(lang) ? lang : 'zh', labelKey);
  }

  /** 说明条的构建入口（与 sessionsStatsMissingRow 同一种做法：渲染处与自测打同一个函数）。
   * 与 partial / missing / budget 三行是**各自独立的兄弟节点**：这里不读 sessInfo，也没有
   * 「替换上一句」的语义 —— 四个条件同时成立就长四行，谁也不覆盖谁（共存由结构保证，不靠排序）。 */
  function sessionsSortCaveatRow(h, key, lang) {
    const text = sessionsSortCaveat(key, lang);
    if (!text) return null;
    return h('div', {
      className: 'gt-sessions-note',
      'data-gt': 'sessions-sort-caveat',
      role: 'status',
    }, text);
  }

  /** 会话过滤（前端兜底）：title / id 大小写不敏感子串；空 query 返回全部。 */
  function filterSessions(list, q) {
    const arr = Array.isArray(list) ? list.slice() : [];
    const needle = typeof q === 'string' ? q.trim().toLowerCase() : '';
    if (!needle) return arr;
    return arr.filter(function (s) {
      if (!s || typeof s !== 'object') return false;
      const title = typeof s.title === 'string' ? s.title.toLowerCase() : '';
      const id = typeof s.id === 'string' ? s.id.toLowerCase() : '';
      return title.indexOf(needle) >= 0 || id.indexOf(needle) >= 0;
    });
  }

  /* ===== 会话列表翻页（Host 契约：请求参数 offset / 响应字段 hasMore）=====
   * 为什么要它：活实例 total=941，一次请求只拿得到 200 条（limit 上限），另外 741 个
   * （79%）在改动前根本翻不到 —— 而界面写着「共 941 个」。本仓库 v1.19.0 立过规矩：
   * UI 不承诺做不到的动作。所以这里一律**Host 说了才算**：
   *  · 只有 hasMore 严格等于 true 才给按钮；老 Host 没这个键 → 按钮根本不存在；
   *  · 坏形状（字符串 "true"、1、"yes"）不当真 —— 那等于替 Host 承诺一个没验证的动作；
   *  · offset 为 0 时不写进 URL：老 Host 不认识它，也不该看见它。 */
  const SESSIONS_PAGE_LIMIT = 200;

  /** 还能不能继续翻：只有 Host 明确回 hasMore === true 才算（缺失 / false / 坏形状一律 false）。 */
  function sessionsHasMore(payload) {
    return !!(payload && typeof payload === 'object' && payload.hasMore === true);
  }

  /** 追加一页会话：按 id 去重（分页边界可能把同一行返回两次，重复 key 会让高亮错位），
   * 跳过坏行，返回**新数组**（不改入参）。没有 id 的行照收 —— 宁可多一行可看的，
   * 也不静默吞掉 Host 真的返回了的东西；去重只对「能判等的 id」生效。 */
  function mergeSessionPages(existing, more) {
    const base = Array.isArray(existing) ? existing.slice() : [];
    const incoming = Array.isArray(more) ? more : EMPTY;
    const seen = Object.create(null);
    const idOf = function (row) {
      return row && typeof row === 'object' && typeof row.id === 'string' && row.id ? row.id : '';
    };
    for (let i = 0; i < base.length; i += 1) {
      const id = idOf(base[i]);
      if (id) seen[id] = true;
    }
    for (let j = 0; j < incoming.length; j += 1) {
      const row = incoming[j];
      if (!row || typeof row !== 'object') continue;
      const id = idOf(row);
      if (id) {
        if (seen[id] === true) continue;
        seen[id] = true;
      }
      base.push(row);
    }
    return base;
  }

  /** /git-tree/sessions 的 URL（唯一构建入口）：sort 兜底 burn、order 只认 asc、
   *  limit 非正数兜底 200；offset 只在 > 0 时出现（首页与改动前的 URL 逐字相同）。 */
  function sessionsListUrl(sort, order, limit, offset, q) {
    const sortKey = isSessionSortKey(sort) ? sort : 'burn';
    const dir = order === 'asc' ? 'asc' : 'desc';
    const lim = typeof limit === 'number' && isFinite(limit) && limit > 0 ? Math.floor(limit) : SESSIONS_PAGE_LIMIT;
    const off = typeof offset === 'number' && isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
    let url = '/git-tree/sessions?sort=' + encodeURIComponent(sortKey)
      + '&order=' + dir
      + '&limit=' + lim;
    if (off > 0) url += '&offset=' + off;
    const query = typeof q === 'string' ? q.trim() : '';
    if (query) url += '&q=' + encodeURIComponent(query);
    return url;
  }

  /** 「统计只覆盖最近 n 个会话」这句的判据 + 文案：scanned = Host 真算出数字的会话数。
   * 没有未统计行（nullCount 0）或预算数不可用（缺失 / 0 / 坏形状）时返回空串 → 整条不渲染：
   * 不知道预算就不解释，绝不编一个「最近 200 个」出来。 */
  function sessionBudgetNote(info, nullCount, lang) {
    if (!info || typeof info !== 'object') return '';
    const n = info.scanned;
    if (typeof n !== 'number' || !isFinite(n) || n <= 0) return '';
    if (typeof nullCount !== 'number' || !isFinite(nullCount) || nullCount <= 0) return '';
    return t(isLang(lang) ? lang : 'zh', 'sessionsBudgetNote', { n: Math.floor(n) });
  }

  /** 会话列表为空时该说哪句话（唯一判据）。三种状态说三种话：
   *  · rootAbsent === true（Host：会话目录还不存在 = 全新用户 / 没在此项目跑过）→ 正常起点，报「还没有会话记录」；
   *  · missing > 0（目录真的读不到：ENOTDIR / EACCES）→ 如实报「n 个会话目录读不到」；
   *  · 其余（扫到目录但一个会话都没有）→ 原来的「没有会话」。
   * 老 Host 没有 rootAbsent 键 → 不是布尔 true → 走后面两条，行为与升级前逐字一致。
   * 坏形状（字符串 "true"、数字 1）不当真：只认布尔 true，绝不替 Host 猜。
   * rootAbsent 与 missing 同时为真时以 rootAbsent 为准 —— 目录都不存在，missing 是同一个事实的旧说法，
   * 再显示「读不到」就等于让人去找一个不存在的权限问题（本次要修的假报错）。
   * 第三个参数 searching（v1.57.0）：搜索没命中是第四种状态 —— 库里有 N 个会话、只是没有一个匹配，
   * 说「没有会话」既不对又与上一行的「共 N 个会话」打架。只认布尔 true，缺省不改变任何旧行为。 */
  function sessionsEmptyNotice(info, lang, searching) {
    const lg = isLang(lang) ? lang : 'zh';
    const o = info && typeof info === 'object' ? info : null;
    if (o && o.rootAbsent === true) {
      return { kind: 'noRoot', text: t(lg, 'sessionsNoRoot') };
    }
    const missing = o ? num(o.missing, 0) : 0;
    if (missing > 0) {
      return { kind: 'missing', text: t(lg, 'sessionsMissing', { n: missing }) };
    }
    if (searching === true) {
      return { kind: 'emptyMatch', text: t(lg, 'sessionsEmptySearch') };
    }
    return { kind: 'empty', text: t(lg, 'sessionsEmpty') };
  }

  /* ===== 会话计数的唯一文案入口（v1.57.0）=====================================
   * 为什么需要它：Host 协议里 total 是「扫到的会话目录总数」（index.js:2186 / docs/APPS.md），
   * 搜索参数 q 只裁 sessions、不裁 total —— 这是有意为之，脚本和文档都依赖它。
   * 错的是客户端把 total 与**过滤后**的 shown 拼进同一句没有名词的话：真实浏览器实测搜
   * 「持续迭代」命中 1 条，屏幕写「显示 1 / 共 1077 个」，读起来像「一共 1077 个匹配」。
   * 同一句话，两个数字指着两个不同的集合。
   *
   * 修法（只改客户端，不动 API）：搜索时给两个数字各配一个名词 ——
   *   搜索态： 显示 {shown} 个匹配 / 共 {total} 个会话
   *   不搜索： 显示 {shown} / 共 {total} 个（保持原样：200 < 1077 =「只发了前 200 个」）
   * 为什么不干脆把 total 从搜索态里藏掉：库有多大是有用信息（用户真问过），藏掉只会让信息更少。
   * 为什么不改 Host 的 total：那是协议，改它才是真的破坏别的消费者。
   *
   * 受控 A1（Host 忽略 q、原样回 10 行）下仍然写「10 个匹配」：客户端按契约信任 Host 对 q 的处理
   * （这层信任是有意的 —— sessVisible 只在 loading 期间兜一层本地过滤），不在这里重复实现一套
   * 过滤：两套口径打架比一个坏 Host 更难查。 */
  function sessionsCountText(shown, total, searching, lang) {
    const lg = isLang(lang) ? lang : 'zh';
    const s = num(shown, 0);
    const n = num(total, s);
    return t(lg, searching === true ? 'sessionsShownSearch' : 'sessionsShown', { shown: s, total: n });
  }

  /** 「加载更早的会话」的文案（搜索态说「更多匹配的会话」，理由见 sessionsLoadMoreSearch 的注释）。
   * 只决定文案：按钮出不出现仍由 Host 的 hasMore 一处决定（sessionsMoreRow）。 */
  function sessionsMoreLabel(searching, lang) {
    const lg = isLang(lang) ? lang : 'zh';
    return t(lg, searching === true ? 'sessionsLoadMoreSearch' : 'sessionsLoadMore');
  }

  /** 「加载更早的会话」这一行的唯一构建入口（纯函数：只吃 h + 已经算好的文案）。
   * hasMore !== true / 没给 h → null（老 Host、坏形状都走这条路）。
   * loading 时按钮禁用并显示加载文案：一次点击只翻一页，防连点。 */
  function sessionsMoreRow(h, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    if (typeof h !== 'function' || o.hasMore !== true) return null;
    const loading = o.loading === true;
    const label = String(o.label == null ? '' : o.label);
    const loadingLabel = String(o.loadingLabel == null ? label : o.loadingLabel);
    return h('div', { className: 'gt-sessions-more', 'data-gt': 'sessions-more' },
      h('button', {
        className: 'gt-btn',
        type: 'button',
        'data-gt': 'sessions-more-btn',
        title: label,
        'aria-label': label,
        disabled: loading || o.disabled === true,
        onClick: typeof o.onLoad === 'function' ? o.onLoad : null,
      }, loading ? loadingLabel : label));
  }

  /* ===== 只读预览另一个会话的事件树（v1.30.0）=====
   * 为什么不是「切换会话」：面板这一半没有**已验证**的切会话入口（见 openSessionRow 的注释）。
   * 但「只读地画另一个会话的树」做得到 —— Host 的 GET /git-tree/history 对任意真实会话都有效，
   * 把返回的 nodes 喂给同一个 buildRelayTree 就行。所以这里一律叫「预览」：
   *  · 不切会话、不写盘、不改当前会话的任何状态；
   *  · 文案里必须写明「只读 / 不是当前会话」，绝不让人以为真的切过去了（v1.19.0 的规矩）；
   *  · 另一会话拿不到 subagentCatalog，泳道标签退回 callId —— 这是可接受的降级，不伪造目录。 */
  const PREVIEW_PAGE_LIMIT = 500;   // 一页 500 条（与「从磁盘加载完整历史」同一页大小）

  /** 预览状态里的会话 id：null / 数组 / 非字符串 / 空串一律 ''（= 没在预览）。 */
  function previewIdOf(preview) {
    if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return '';
    const id = preview.id;
    return typeof id === 'string' ? id.trim() : '';
  }

  /** 横幅上显示的 8 位短 id：DSH 的会话 id 全部以 "session-" 开头，
   * 直接取前 8 位只会得到 "session-"（真浏览器实测就是这个结果：对用户零信息量）。
   * 所以有公共前缀时取**它后面的 8 位**；没有这个前缀的 id 照旧取前 8 位。
   * 完整 id 不丢：横幅元素上有 title / data-session，悬停和自测都能拿到。 */
  function previewIdLabel(id) {
    const raw = typeof id === 'string' ? id.trim() : '';
    if (!raw) return '';
    const stripped = raw.indexOf('session-') === 0 ? raw.slice(8) : raw;
    const body = stripped || raw;
    return body.slice(0, 8);
  }

  /** 预览横幅主文案：没在预览 → 空串（不占位）；有 id → 「正在预览 <id 短码> 的事件树 · 只读（不是当前会话）」。
   * 坏形状（空串 / 非字符串 / 对象）一律空串，绝不抛。 */
  function previewBannerText(preview, lang) {
    const id = previewIdOf(preview);
    if (!id) return '';
    return t(lang, 'previewBanner', { id: previewIdLabel(id) });
  }

  /* 预览翻页状态的形状：{ sid, nodes, next, more, loading, dead, reason }。
   * **隔离方式**：状态里存着它属于哪个会话（sid）。所有读取点（合并进树、横幅计数、翻页按钮）
   * 都先过 previewPageOf 校验；sid 对不上就当没有 —— 换预览 / 退出预览后即使某次渲染漏清，
   * 上一个会话的翻页节点也进不了下一个会话的树。 */
  function previewPageOf(page, sid) {
    const id = typeof sid === 'string' ? sid.trim() : '';
    if (!id) return null;
    if (!page || typeof page !== 'object' || Array.isArray(page)) return null;
    if (page.sid !== id) return null;
    return page;
  }

  /** 该并进树的翻页节点：只在「预览中」且「这份翻页数据属于正在预览的那个会话」时返回，
   * 否则空数组（preview 为 null / 换成了别的会话 / 坏形状都落到空数组，绝不串会话）。 */
  function previewPageNodes(preview, page) {
    const id = previewIdOf(preview);
    if (!id) return EMPTY;
    const owned = previewPageOf(page, id);
    if (!owned || !Array.isArray(owned.nodes) || !owned.nodes.length) return EMPTY;
    return owned.nodes;
  }

  /* 翻页请求的 before：优先用 Host 给的 nextBefore（它算得比客户端准）；
   * 老 Host 不返回 nextBefore 时退回「当前已加载节点里最小的 seq」——这就是「接在最早那条之前」。
   * 两条都拿不到（没有 seq）→ null，调用方据此把按钮置为不可用，绝不去猜一个数字。 */
  function previewNextBefore(preview, page) {
    const id = previewIdOf(preview);
    if (!id) return null;
    const owned = previewPageOf(page, id);
    if (owned && typeof owned.next === 'number' && isFinite(owned.next)) return owned.next;
    const list = [];
    if (owned && Array.isArray(owned.nodes)) {
      for (const n of owned.nodes) list.push(n);
    }
    const base = preview && Array.isArray(preview.nodes) ? preview.nodes : EMPTY;
    for (const n of base) list.push(n);
    let min = null;
    for (const node of list) {
      const seq = historySeqOf(node);
      if (seq === null) continue;
      if (min === null || seq < min) min = seq;
    }
    return min;
  }

  /* 合并一页更早的预览数据（纯函数，返回新状态，绝不改入参）。
   * **不同 sid 不相容**：prev.sid 与本次 sid 不一致时，旧的 nodes 一律丢弃（不 append、不保留）——
   * 这是「A 的翻页数据绝不能出现在 B 里」的纯函数层保证。
   * more 与磁盘那条同一规矩：hasMore 严格 true **且** 拿到 nextBefore 才算还有下一页。 */
  function mergePreviewPage(prev, sid, incoming, nextBefore, hasMore) {
    const id = typeof sid === 'string' ? sid.trim() : '';
    if (!id) return null;
    const base = previewPageOf(prev, id);
    const oldNodes = base && Array.isArray(base.nodes) ? base.nodes : EMPTY;
    const nodes = mergeHistoryNodes(oldNodes, Array.isArray(incoming) ? incoming : EMPTY);
    const nb = typeof nextBefore === 'number' && isFinite(nextBefore) ? nextBefore : null;
    return {
      sid: id,
      nodes: nodes,
      next: nb,
      more: hasMore === true && nb !== null,
      loading: false,
      dead: false,
      reason: '',
    };
  }

  /** 翻页失败 / 降级：保留已加载的页（读到的部分不丢），只把终态与原因记下来，让按钮收起。 */
  function previewPageFail(prev, sid, reason) {
    const id = typeof sid === 'string' ? sid.trim() : '';
    if (!id) return null;
    const base = previewPageOf(prev, id);
    return {
      sid: id,
      nodes: base && Array.isArray(base.nodes) ? base.nodes : EMPTY,
      next: base ? base.next : null,
      more: false,
      loading: false,
      dead: true,
      reason: typeof reason === 'string' ? reason : 'failed',
    };
  }

  /** 预览翻页失败的说明：只在真的失败/降级时返回非空串；
   * 成功 / 进行中 / 没翻过一律空串（不占位）。degraded 与「没 fetch」复用已有的如实说法。 */
  function previewPageNoteText(paged, lang) {
    const p = paged && typeof paged === 'object' && !Array.isArray(paged) ? paged : null;
    if (!p || p.dead !== true) return '';
    const L = isLang(lang) ? lang : 'zh';
    const reason = typeof p.reason === 'string' ? p.reason : 'failed';
    if (reason === 'degraded') return t(L, 'previewDegraded');
    if (reason === 'unsupported') return t(L, 'previewNoFetch');
    if (reason === 'no-seq' || reason === 'no-growth') return t(L, 'previewPageStuck');
    /* incomplete：这一页 0 条不是「已经到底」，是这次没读出来。说法必须分开 ——
     * 「没有更早的了」和「有更早的但没读出来」正好相反。 */
    if (reason === 'incomplete') return t(L, 'previewIncompletePage');
    return t(L, 'previewPageFailed', { error: reason });
  }

  /** 预览空树时那句标题：incomplete=true 说「这次没读出」，否则逐字回到原键。
   *  老 Host 没有 incomplete 键 / 坏形状 → 原键（行为与升级前完全一致）。
   *  为什么单独一个纯函数：标题和说明必须同源判断，否则会出现「标题说没读出、说明说被修剪掉」。 */
  function previewEmptyTitleKey(preview) {
    const s = preview && typeof preview === 'object' && !Array.isArray(preview) ? preview : null;
    return s && s.incomplete === true ? 'previewIncompleteTitle' : 'previewEmptyTitle';
  }

  /** 预览的「为什么没有树 / 只给了多少」那一句（横幅里和树区空白处共用同一份判据）。
   * loading / empty / failed（not-found / degraded / unsupported / 其它错误码）都如实说；
   * ok 且真的被截断时才说「只加载了最近 N 条」，否则空串（不占位）。
   * 第三个参数是**被预览会话的翻页状态**（previewPageOf 同一形状）：翻过页就说实际已加载数，
   * 到底了说「更早的没有了」—— 没翻页时逐字仍是原来那句「只加载了最近的 N 条」。 */
  function previewNoteText(preview, lang, page) {
    const id = previewIdOf(preview);
    if (!id) return '';
    const L = isLang(lang) ? lang : 'zh';
    const state = preview && typeof preview === 'object' ? preview : {};
    const status = typeof state.status === 'string' ? state.status : '';
    /* incomplete：Host 说这次只读到会话的一部分（解压/映射预算用完）。
     * 只认布尔 true —— 老 Host 没有这个键、坏形状（"true" / 1）一律按「不知道」，
     * 一条新文案都不出现，行为与升级前逐字一致（缺失不能当成 false 去报警，也不能当成完整）。 */
    const incomplete = state.incomplete === true;
    if (status === 'loading') return t(L, 'previewLoading');
    /* 空树 + incomplete：不是「记录被修剪光了」，是这次没读出来。两句必须分开，
     * 否则「有 2.8 万条但一条都没读出来」会被说成「这个会话没有记录」。 */
    if (status === 'empty') return incomplete ? t(L, 'previewIncompleteEmpty') : t(L, 'previewEmpty');
    if (status === 'failed') {
      const reason = typeof state.reason === 'string' ? state.reason : '';
      if (reason === 'not-found') return t(L, 'previewNotFound');
      if (reason === 'degraded') return t(L, 'previewDegraded');
      if (reason === 'unsupported') return t(L, 'previewNoFetch');
      return t(L, 'previewFailed', { error: reason || 'failed' });
    }
    if (status === 'ok') {
      const n = Array.isArray(state.nodes) ? state.nodes.length : 0;
      let base = '';
      if (n > 0 && (state.truncated === true || state.hasMore === true)) {
        const owned = previewPageOf(page, id);
        if (owned && Array.isArray(owned.nodes) && owned.nodes.length > 0) {
          const loaded = mergeHistoryNodes(owned.nodes, state.nodes).length;
          base = owned.more === true
            ? t(L, 'previewLimitedMore', { n: loaded })
            : t(L, 'previewLimitedAll', { n: loaded });
        } else {
          base = t(L, 'previewLimited', { n: n });
        }
      }
      /* 「只加载了 N 条」说的是分页（截断），没说清「读的时候预算就用完了」。
       * 两句都在时并成一句：分页在前（用户看得见的范围），不完全在后（数据本身的缺口）。 */
      if (incomplete) return base ? base + ' ' + t(L, 'previewIncomplete') : t(L, 'previewIncomplete');
      return base;
    }
    return '';
  }

  /** 会话详情区里的「看树」入口（纯函数：只吃 h + 已经算好的文案，同 sessionsMoreRow 的写法）。
   * 当前会话本来就在看实时树 → 不给自己一个假的「预览自己」，返回 null。
   * 没有 id / 没有文案 / 没有 h 也返回 null（不画一个没名字或点了没反应的按钮）。 */
  function previewOpenRow(h, opts) {
    const o = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
    if (typeof h !== 'function') return null;
    const id = typeof o.id === 'string' ? o.id.trim() : '';
    if (!id) return null;
    const currentId = typeof o.currentId === 'string' ? o.currentId : '';
    if (id === currentId) return null;
    const label = String(o.label == null ? '' : o.label).trim();
    if (!label) return null;
    return h('button', {
      className: 'gt-btn gt-preview-open',
      type: 'button',
      'data-gt': 'preview-open',
      'data-session': id,
      'aria-label': o.ariaLabel == null ? label : String(o.ariaLabel),
      title: o.title == null ? label : String(o.title),
      /* 点击时**由按钮自己**回传 id：直接挂 o.onOpen 的话，React 调它是不带参数的，
       * 组件里那个 startPreview(id) 会拿到 undefined —— 按钮看着能点、其实什么也不做。 */
      onClick: function () {
        if (typeof o.onOpen === 'function') o.onOpen(id);
      },
    }, label);
  }

  /** 会话列表 Enter 的判定（纯函数）：把「选中哪一行 + 是不是当前会话」压成三种决定。
   * 键盘处理器只做副作用，判断全在这里（自测能直接断言，不用伪造 DOM 事件）：
   *  · 'preview' —— 非当前会话：进只读预览树（startPreview）
   *  · 'current' —— 当前会话：**不预览自己**（startPreview 内部就会 return，这是既有设计，不改），
   *                 但必须给一句解释，否则按键看着像坏了（v1.33.0：错误的解释比不解释更糟，
   *                 而这里原本属于「不解释」——同样不行）
   *  · 'none'    —— 没有可用 id：什么都不做，也不抛 */
  function sessionsEnterPlan(session, currentId) {
    const id = session && typeof session.id === 'string' ? session.id : '';
    if (!id) return { kind: 'none', id: null };
    const cur = typeof currentId === 'string' ? currentId : '';
    if (cur && id === cur) return { kind: 'current', id: id };
    return { kind: 'preview', id: id };
  }

  /** 会话列表的键盘判定（纯函数，副作用留给调用方）。键位与 v1.42.0 逐字一致：
   * ArrowDown/j 下一行、ArrowUp/k 上一行、Enter 打开；没选中（cur < 0）时上下都落到第一行。
   * 返回 kind：'move'（换选中行，id 可能为 null = 行没有字符串 id）/ 'preview' / 'current' /
   * 'none'（不处理：未映射的键、空列表、没有选中行时的 Enter）。
   * 为什么要这一层：旧代码把三件事（找行、改选中、按 Enter 打开）全塞在事件处理器里，
   * 只能靠静态断言「源码里有没有这行」来测；抽出来之后行为本身可断言。 */
  function sessionsKeyPlan(rows, selId, key, currentId) {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return { kind: 'none', id: null };
    let cur = -1;
    for (let i = 0; i < list.length; i += 1) {
      if (list[i] && list[i].id === selId) { cur = i; break; }
    }
    const k = typeof key === 'string' ? key : '';
    const rowId = function (row) {
      return row && typeof row.id === 'string' ? row.id : null;
    };
    if (k === 'ArrowDown' || k === 'j' || k === 'J') {
      return { kind: 'move', id: rowId(list[cur < 0 ? 0 : Math.min(list.length - 1, cur + 1)]) };
    }
    if (k === 'ArrowUp' || k === 'k' || k === 'K') {
      return { kind: 'move', id: rowId(list[cur < 0 ? 0 : Math.max(0, cur - 1)]) };
    }
    if (k === 'Enter' && cur >= 0) return sessionsEnterPlan(list[cur], currentId);
    return { kind: 'none', id: null };
  }

  /* ===== 焦点 ↔ 选中 的 ARIA 通道（v1.45.0）=====
   * 病：两个列表都是「焦点不动而选中动」。aria-selected 挂在行上，可读屏器的焦点根本不在
   * 行上 —— 选中换了人，辅助技术一个字节都收不到。
   * ARIA APG 的两套标准解，二选一（混用会有两个焦点源，互相打架）：
   *   A 会话列表 → aria-activedescendant：焦点留在 listbox 容器上，容器用 id 指向被选中行。
   *   B 树视图   → roving tabindex：焦点真的移到选中行（整棵树只留一个 tab 停点）。
   * 为什么两处不用同一套：
   *  · 会话行本来没有 tabindex（200 行），roving 会把 200 个行都变成 tab 候选，Tab 要穿
   *    200 次才出得去；listbox 的语义就是「一个组件 + 内部光标」，activedescendant 是它的首选。
   *  · 树早就有 tabIndex: isSel ? 0 : -1 的 roving 逻辑（v1.4.x 起），再叠 activedescendant
   *    就是两套模型混用 —— 类名一样、行为两样，正是这次要消掉的病。
   * 两边都靠「稳定 id」把选中项和容器接起来，所以 id 生成器必须共用一份（下面五个函数）。
   */

  /** 把任意字符串压成合法的 HTML id 片段：只保留 [A-Za-z0-9-]，
   * 其余字符（含 `.` `:` 空格，以及转义标记本身 `_`）一律转成 `_<hex>_`。
   * 为什么连 `_` 也转：留着它 'a b' 与 'a_20_b' 会压成同一个 id —— 转义必须可逆。
   * 为什么不用 encodeURIComponent：它保留 `.` `!` `*` 这些字符，而 `.` 在
   * getElementById / CSS 选择器里都是雷（前者没问题，后者会被当类选择器）。
   * 同一输入必然得到同一 id（两次渲染指向同一条），不同输入必然不同。 */
  function domIdPart(value) {
    const s = value == null ? '' : String(value);
    if (!s) return 'none';
    return s.replace(/[^A-Za-z0-9-]/g, function (ch) {
      return '_' + ch.charCodeAt(0).toString(16) + '_';
    });
  }

  /* 两个列表的前缀必须不同：两套视图虽然不同时渲染，但「id 唯一」是 HTML 的硬约束，
   * 任何时候都不该靠「碰巧只渲染一个」来兜底。 */
  const SESSION_OPTION_ID_PREFIX = 'gt-sess-opt-';
  const TREE_ITEM_ID_PREFIX = 'gt-tree-item-';

  /** 会话行（role=option）的稳定 id。 */
  function sessionOptionId(sessionId) {
    return SESSION_OPTION_ID_PREFIX + domIdPart(sessionId);
  }

  /** 树行（role=treeitem）的稳定 id。 */
  function treeItemId(rowId) {
    return TREE_ITEM_ID_PREFIX + domIdPart(rowId);
  }

  /** 容器上的 aria-activedescendant 取值：**只有**选中行确实在渲染出来的列表里才给 id。
   * 无选中 / 选中行被搜索过滤掉（不在 rows 里）→ 返回 undefined，调用方据此**不渲染**该属性。
   * 为什么不返回空串：`aria-activedescendant=""` 是合法 id 引用，会把读屏器引到一个
   * 不存在（或别处同名）的元素上 —— 比「没有通道」更坏。 */
  function activeDescendantId(selectedId, rows) {
    const list = Array.isArray(rows) ? rows : [];
    if (typeof selectedId !== 'string' || !selectedId) return undefined;
    for (let i = 0; i < list.length; i += 1) {
      if (list[i] && list[i].id === selectedId) return sessionOptionId(selectedId);
    }
    return undefined;
  }

  /** 树的 roving tabindex：整棵树只留**一个** tab 停点。
   * 有选中（selectedIndex >= 0）→ 选中行是停点，其余 -1；
   * 无选中 → 第一行兜底。为什么必须有兜底：初始状态 237 个 treeitem 全是 -1 时，
   * 实测按 220 次 Tab 也进不了树（v1.44.0 的已知缺陷），键盘用户根本够不到事件树。 */
  function rovingTabIndex(index, selectedIndex) {
    if (selectedIndex >= 0) return index === selectedIndex ? 0 : -1;
    return index === 0 ? 0 : -1;
  }

  /** 当前会话按 Enter 的那条解释（纯函数：只吃 h + 已经翻好的文案）。返回 null 时不渲染 ——
   * 不画一条空提示占位。不用 alert/confirm（阻塞式），也不常驻：调用方在下一次已知操作时清掉。 */
  function sessionsSelfHint(h, text) {
    if (typeof h !== 'function') return null;
    const body = String(text == null ? '' : text).trim();
    if (!body) return null;
    return h('div', {
      className: 'gt-sessions-selfhint',
      'data-gt': 'sessions-self-hint',
      role: 'status',
    }, body);
  }

  /** 燃烧分档：<34 低 / <67 中 / 其余高（决定色条颜色）。
   * null / undefined / NaN / 字符串 = Host 三项统计都没算出来 → 'none'（未统计）。
   * 绝不当成 0 分：0 分是「算出来真的很轻」，null 是「没算出来」，两者不能混成同一档。 */
  function burnLevel(burn) {
    if (typeof burn !== 'number' || !isFinite(burn)) return 'none';
    if (burn < 34) return 'low';
    if (burn < 67) return 'mid';
    return 'high';
  }

  /* 上下文压力 → 一行短文本（会话行里那一格）。
   *
   * 为什么不是原始压缩次数：次数随会话长度单调增长，18552 条里压 37 次看起来比 6679 条里压 562 次
   * 「安全」，其实前者每千条只压 2.0 次、后者压 84.1 次。归一化成「每千条记录的压缩次数」之后，
   * 长会话不再天然占便宜。阈值只有 heavy 一档（Host 侧 pressureHeavy = pressure >= 20），
   * 因为实测分布有断层，硬造「中等」档等于编数据。
   *
   * 显示规则与 formatTokens / formatDuration 一致：null（没算出来）/ 0（一次没压过）/ 非数字
   * 一律返回空串 —— 调用方据此整格不渲染，绝不画成「0 /千条」或「—」占位。
   * heavy 不改变文本（只决定颜色），参数位保留是为了和 Host 的 (pressure, pressureHeavy) 成对传参。 */
  function formatPressure(pressure, heavy, lang) {
    if (typeof pressure !== 'number' || !isFinite(pressure) || pressure <= 0) return '';
    const langKey = lang === 'en' ? 'en' : 'zh';
    let short = pressure.toFixed(1);
    if (short.slice(-2) === '.0') short = short.slice(0, -2);
    return t(langKey, 'sessionsPressure', { value: short });
  }

  /* 会话体积 → 会话行里那一格（Host /sessions 的 bytes = 该会话目录下所有文件大小之和）。
   *
   * 为什么单列一格：bytes 是 /sessions 的字段、也是 9 个排序键之一，但界面上从来没有出现过。
   * 按体积排序时最该被看见的恰恰是超出解压预算的超大会话 —— 那些行的 records / compactions /
   * toolCalls 全是 null（Host 诚实地说「没算出来」），而 bytes 扫盘时就有、永不 null
   * （index.js 的 sortValue 注释），**是那些行唯一能显示的东西**。
   *
   * 显示规则（同 formatPressure / toolEvennessText）：null / undefined / 非数字 / NaN /
   * ±Infinity / 负数一律返回空串 —— 调用方据此整格不渲染。**绝不画成 0B**：
   * 0B 是「这个会话文件真的是空的」，null 是「没拿到」，两者不能混成同一个数。
   *
   * 单位与精度：1024 进制，最多 1 位小数且不补零（566KB、32.2MB、1KB 而不是 566.0KB）。
   * 进位只进不退：四舍五入后到 1024 就再进一级，绝不出现「1024KB」这种读数。
   * 只描述大小：大不代表差，所以这里不带任何方向词（文案里也没有「大/小」）。 */
  function formatBytesText(bytes) {
    if (typeof bytes !== 'number' || !isFinite(bytes) || bytes < 0) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = bytes;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    let r = Math.round(v * 10) / 10;
    while (r >= 1024 && i < units.length - 1) { v /= 1024; i += 1; r = Math.round(v * 10) / 10; }
    let short = r.toFixed(1);
    if (short.slice(-2) === '.0') short = short.slice(0, -2);
    return short + units[i];
  }

  /* 工具分布均匀度 → 会话行里那一格（0–1 的纯数：h / log2(不同工具名数)）。
   *
   * 为什么单列一格：「用了多少种工具」（toolCalls / uniqueToolNames）和「用得平不平」
   * 是两件事 —— 实测 976 个会话里两者 |ρ| 只有 0.0175。0.44 = 少数工具吃掉绝大多数调用，
   * 0.83 = 接近均摊，1 = 完全均摊。
   *
   * 显示规则（同 formatPressure / callsPerTurnText）：null / undefined / 非数字 / 越界
   * 一律返回空串 —— 调用方据此整段不渲染。**绝不显示成 0**：0 是「算出来完全偏科」，
   * null 是「没算出来」（工具 0 次 / 不同工具名 < 2），两者不能混成同一个数。
   *
   * 精度：最多保留 4 位小数（Host 给 0.8158 就显示 0.8158），**不补零** —— 补成
   * 「0.7930」等于凭空多报一层精度。整数 1 显示成「1」。
   * 为什么是 4 位（与 index.js toolEvennessOf 同一个刻度）：2 位时前 10 名的原始值差只有
   * 0.00028~0.0045，会被压成同一个 0.79 / 0.82；4 位（分辨率 0.0001）留得住这段差。
   * 实测本机 200 个会话：取值数 39 → 72，前 10 / 20 / 50 名从 8 / 13 / 25 个不同值
   * 变成 10 / 20 / 50（也就是「都不同」）。
   * 只有分布没有好坏：偏科不一定差（3 个工具深挖 vs 20 个工具乱试），文案里不出现价值判断。 */
  function toolEvennessText(evenness, lang) {
    if (typeof evenness !== 'number' || !isFinite(evenness) || evenness < 0 || evenness > 1) return '';
    const short = String(Math.round(evenness * 10000) / 10000);
    return t(isLang(lang) ? lang : 'zh', 'sessionsToolEvenness', { value: short });
  }

  /* 工具密度趋势 → 会话行里那一格（**方向量**：会话内部在加速还是减速）。
   *
   * 量纲（Host callDensityTrendOf 的同一条定义）：把事件序列对半切，
   *   trend = (后半工具调用数 / 后半事件数) / (前半工具调用数 / 前半事件数)
   * > 1 = 后半更密（加速）；= 1 = 前后一样；< 1 = 后半更疏（减速）。
   *
   * 显示规则（同 toolEvennessText / formatPressure）：
   *   · null / undefined / 非数字 / NaN / ±Infinity / 负数 → 空串，调用方整格不渲染；
   *   · **0 是合法值**（后半一次工具调用都没有，Host 明说这是「可算的 0」）→ 减速 -100%。
   *
   * 文字口径（见 STRINGS.zh.sessionsTrendUp 上方的长注释）：
   *   · 正好 1 → 「前后均匀」，**不给数字**（p50 就是 1，一半会话没变化，
   *     「加速 1.00」既给没变化的东西贴了方向，又让所有行看起来都是同一个数）；
   *   · 离开 1 → 方向词 + 有符号百分比偏离（|trend-1| 四舍五入到整数百分点）。
   *     取整后为 0 的（只可能来自比 2 位更细的输入）也归到「前后均匀」：绝不输出「+0%」。
   *   · 不分「快/慢」档，不写价值判断 —— 手头没有能支撑阈值的数据。 */
  function callDensityTrendText(trend, lang) {
    if (typeof trend !== 'number' || !isFinite(trend) || trend < 0) return '';
    const l = isLang(lang) ? lang : 'zh';
    if (trend === 1) return t(l, 'sessionsTrendEven');
    const pct = Math.round(Math.abs(trend - 1) * 100);
    if (!(pct > 0)) return t(l, 'sessionsTrendEven');
    return trend > 1 ? t(l, 'sessionsTrendUp', { pct: pct }) : t(l, 'sessionsTrendDown', { pct: pct });
  }

  /* ===== v1.52.0：三个「能排序但看不见值」的新指标上屏（方案 C） =====
   *
   * 缺陷：v1.49–v1.51 把 eventsPerCall / tokenInputPerEvent / outputInputRatio 塞进了
   * SESSION_SORT_KEYS（Host 侧有 sortValue 分支、下拉框有入口），但会话行上**一个像素都没有**
   * 这三个量 —— 用户按「事件/调用」排序，屏幕上 7 个格子没有一个是这个指标。
   * 这与 v1.41.0 的 bytes 是同一类缺陷（能排、看不见），本仓库已经记过两次，不许来第三次。
   *
   * 为什么不是「直接加三格」（实测，不是估）：
   *   headless Chromium / 1680 视口 / 本文件真实行 CSS / 最坏文案（meta「记录 999999 · 压缩 9999
   *   · 工具 99999」= 182px、压力「99.9 /千条」、趋势「加速 +500%」）在 756 档：
   *     固定格之和 479.1 + 8 个间隙 64 + 左右内边距 20 = 563.1 → 标题格只剩 192.8px
   *   一个等价宽度的值格实测 90.9px（「事件/调用 999.99」），加一格 = 标题 −98.9px；
   *   三格 = 标题 −296px → 756 档直接变成一列省略号，400/300 档更不可能（那里标题只剩 237/137）。
   *   同一次测量里 620 档标题 158.4、560 档 157.0、700 档 136.8 —— 加一格还能站住，三格站不住。
   *
   * 所以走「按什么排，就看什么」：一次最多只出一个值格，且**换掉趋势格**而不是叠加：
   *   · 值格插在趋势格原来的位置（evenness 之后、pressure 之前），同时由
   *     【.gt-session[data-sortval] .gt-session-trend { display:none; }】把趋势格撤掉
   *     → 右侧 time/bar/score 的 x 一像素不动；
   *   · 净增宽 = 90.9 − 56.6 = 34.3px（756 最坏档：标题 192.8 → 158.5，仍 >= 100px）；
   *   · 为什么挑趋势格让：它是本仓库自己判定「最先可让」的那一格（620 档就已经被 @container
   *     撤掉），而且它问的是「会话内部越跑越密还是越疏」，与用户此刻问的「每调用多少事件 /
   *     每事件多少 token / 读写比」不同轴；用户既然换了排序键，就让那一位显示他问的那个数。
   *
   * 三档布局纪律（都写死在 CSS 里，test/logic.mjs 有断言）：
   *   · 值格只在「排序键属于这三个指标」且「值不是 null」时存在 —— 其它 9 个排序键下
   *     行的 DOM 与 v1.51.0 逐字节一致（没有空占位、没有「—」）；
   *   · 值格自己一条 @container (max-width: 420px) 降级：400/300 档整格不出现，
   *     所以那两档的几何与加这一格之前完全相同（实测标题 237.6 / 137.6，一格不动）；
   *   · 现有 470/500/560/620/680 五档一律不动（620/560/500 是 v1.38.0 的回归断言）。 */

  /** 保留至多 digits 位小数、**不补零**（同 toolEvennessText 的口径：不凭空多报精度）。 */
  function shortDecimals(value, digits) {
    let s = value.toFixed(digits);
    if (s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s;
  }

  /* 每次工具调用的事件数（Host：eventsPerCall = records ÷ toolCalls，已舍到 2 位小数）。
   *
   * 判空一律 typeof + isFinite + **> 0**：Host 侧 toolCalls<=0 / events<=0 时给的就是 null
   * （eventsPerCallOf 的三个出口），所以「算出来的 0」在数据层不存在 —— 显示 0 只能是把
   * 「没算出来」画成「零空隙」，与本项目「不伪造 0」的第一原则冲突（同 formatPressure）。
   * 精度 2 位、不补零：3.456 → 3.46、3.4 → 3.4、3 → 3（3.00 是凭空多报一层精度）。
   * 文案只描述比值：调用之间的空隙大不大，不判好坏（空隙大可能是大量思考，也可能是重试）。 */
  function eventsPerCallText(v, lang) {
    if (typeof v !== 'number' || !isFinite(v) || v <= 0) return '';
    return t(isLang(lang) ? lang : 'zh', 'sessionsValueEventsPerCall', { value: shortDecimals(v, 2) });
  }

  /* 每个事件的输入 token（Host：tokenInputPerEvent = 输入 token ÷ 事件数，2 位小数）。
   *
   * 判空同 eventsPerCallText（Host 侧 events<=0 或 totalInputTokens<=0 一律 null）：
   * 「每个事件零 token」是没量到，不是不花上下文，所以 0 不上屏。
   * 实测这个量跨三个数量级（300 ~ 30000），所以只做 2 位小数、不做「万/k」压缩 ——
   * 压缩会把 12345.67 与 12345.9 变成同一个「1.2 万」，而这个指标的全部信息就在后几位。
   * 12345.67 → 「输入/事件 12345.67」（实测这一格最宽 90.9px，见上面 756 档的预算）。 */
  function tokenInputPerEventText(v, lang) {
    if (typeof v !== 'number' || !isFinite(v) || v <= 0) return '';
    return t(isLang(lang) ? lang : 'zh', 'sessionsValueTokenInputPerEvent', { value: shortDecimals(v, 2) });
  }

  /* 输出/输入 token 比（Host：outputInputRatio = 输出 token ÷ 输入 token，**3 位**小数）。
   *
   * 为什么是 3 位而不是 2 位：实测最小值 0.0056（in=52022 / out=373），2 位会压成 0.01，
   * 近 200 倍的跨度被削掉一截（Host 侧 outputInputRatioOf 的注释里是同一句理由）。
   * 判空同上：totalInputTokens<=0 或 totalOutputTokens<=0 → null（「没写」不等于「写了 0」）。
   * 文案只描述「在读还是在写」：比值低可能正是读完长文档只写一句结论，不判好坏。 */
  function outputInputRatioText(v, lang) {
    if (typeof v !== 'number' || !isFinite(v) || v <= 0) return '';
    return t(isLang(lang) ? lang : 'zh', 'sessionsValueOutputInputRatio', { value: shortDecimals(v, 3) });
  }

  /* 用户消息占比（Host：userMessageShare = 用户消息数 ÷ 事件总数，**4 位**小数）。
   *
   * ⚠️ 判空与上面三个值格**相反**：这里 0 是有效观测（这个会话一条用户消息都没有 = 全自动运行），
   * 必须显示成 0.0000；只有 null / 非数字 / 负数 / 非有限数才是「没量到」→ 空串（整格不渲染）。
   * 若照抄 v <= 0 → '' 的写法，全自动会话会显示成「没有这个数」，把「测到了：人一次都没说话」
   * 和「没测到」混成同一格 —— Host 侧 userMessageShareOf 特意返回 0 就是为了守住这条区分。
   * **补零到 4 位**（0.2 → 0.2000，不是 shortDecimals）：实测 p50 约 0.0231、p10 约 0.0141，
   * 这个量的分辨力全在小数位上，2 位会把 0.0141 / 0.0231 / 0.0345 全压成 0.01/0.02/0.03。 */
  function userMessageShareText(v, lang) {
    if (typeof v !== 'number' || !isFinite(v) || v < 0) return '';
    return t(isLang(lang) ? lang : 'zh', 'sessionsValueUserMessageShare', { value: v.toFixed(4) });
  }

  /* 调用间隔变异系数（Host：callGapCv = 相邻调用间隔的标准差 ÷ 平均值，**3 位**小数）。
   *
   * ⚠️ 判空同 userMessageShareText / callsPerTurnCellText（三个是一组，都靠 v < 0 判空）：
   * 这里 0 是有效观测（每个间隔都相等 = 机械式调用节奏），
   * 必须显示成 0.000；只有 null / 非数字 / 负数 / 非有限数才是「没量到」→ 空串（整格不渲染）。
   * 若照抄 v <= 0 → '' 的写法，「间隔完全均匀」的会话会显示成「没有这个数」，
   * 把「测到了：节奏很机械」和「没测到」混成同一格 —— Host 侧 callGapCvOf 特意返回 0 就是为了守住它。
   * **补零到 3 位**（0.4 → 0.400）：Host 侧已经 Math.round(*1000)/1000，所以这不虚报精度，
   * 只是让一列数字小数点对齐（同 userMessageShare 补到 4 位的理由）。 */
  function callGapCvText(v, lang) {
    if (typeof v !== 'number' || !isFinite(v) || v < 0) return '';
    return t(isLang(lang) ? lang : 'zh', 'sessionsValueCallGapCv', { value: v.toFixed(3) });
  }

  /* 每轮工具调用数（Host：callsPerTurn = 工具调用条数 ÷ 可配对回合数，**1 位**小数）。
   *
   * ⚠️ 判空与 eventsPerCallText **相反**：这里是 v < 0 才判空，不要照抄 v <= 0 ——
   * 「有回合、但这几轮里一次工具都没调」是量出来的真实 0，必须显示成 0.0；
   * 只有 null / 非数字 / 负数 / 非有限数才是「没量到」→ 空串（整格不渲染）。
   * 分母是**回合数**，与 eventsPerCall 不是一回事（那个的分母是工具调用数）。
   * 补零到 1 位：Host 侧已经 Math.round(*10)/10，所以这不虚报精度，只是让一列数字对齐。
   * 文案只描述次数：调用多可能是反复试错，**不代表好**，所以不写「效率 / 积极度」。 */
  function callsPerTurnCellText(v, lang) {
    if (typeof v !== 'number' || !isFinite(v) || v < 0) return '';
    return t(isLang(lang) ? lang : 'zh', 'sessionsValueCallsPerTurn', { value: v.toFixed(1) });
  }

  /* 工具调用失败率（Host：toolFailRatio = isError 的 tool/result 条数 ÷ tool/result 总条数，
   * 0–1，**4 位**小数）。
   *
   * ⚠️ 判空与 eventsPerCallText 那组**相反**、与 userMessageShareText / callGapCvText 一组：
   * 这里 0 是量出来的观测（有 result、一条都没失败），必须显示成 0.0000；只有
   * null / 非数字 / 负数 / 大于 1 的坏值才是「没量到」→ 空串（整格不渲染）。
   * Host 侧 toolFailRatioOf 特意把「分母为 0（一条结果都没有）」与「一条都没失败」分成
   * null 与 0，就是为了守住这条区分 —— 客户端不许把它们重新混成同一格。
   * **补零到 4 位**（0.05 → 0.0500，不用 shortDecimals 去尾零）：实测 200 个会话里最大值
   * 只有 0.0735、前 10 名全在 0.05 上下，这个量的分辨力全在第 3–4 位 ——
   * 1 位会把 0.0735 / 0.0682 / 0.0632 全压成「0.1」，2 位压成 0.07/0.06，48 种取值被压成个位数。
   * 文案只描述比例：失败多可能正是在试错、在探路，**不代表会话差**，所以不写「质量 / 健康」。
   * test/logic.mjs 399 同时钉住「4 位」「0 上屏」与「真渲染出的那一格就是 0.0735」。 */
  function toolFailRatioText(v, lang) {
    if (typeof v !== 'number' || !isFinite(v) || v < 0 || v > 1) return '';
    return t(isLang(lang) ? lang : 'zh', 'sessionsValueToolFailRatio', { value: v.toFixed(4) });
  }

  /* 排序键 → 行上那一格的值：**这是方案 C 的核心机制**（纯函数，可直接断言）。
   *
   * 只有七个「没有自己格子」的排序键会返回非空串（v1.53.0 起含 userMessageShare，
   * v1.54.0 起含 callGapCv，v1.59.0 起含 callsPerTurn，v1.82.0 起含 toolFailRatio）。
   * 其余 19 个键（burn / mtime / records / compactions / toolCalls / bytes / pressure /
   * toolEvenness / callDensityTrend / argsCharsPerCall / resultCharsPerCall / readLinesMed /
   * streamElsPerMsg / reasoningShare / llmRetries / jobDurationMs / stepMedianMs /
   * toolLatencyMedianMs / streamP90Ms）
   * 在行上都不额外渲染（前九个各有固定格，argsCharsPerCall / resultCharsPerCall / readLinesMed /
   * streamElsPerMsg / reasoningShare / llmRetries / jobDurationMs / stepMedianMs /
   * toolLatencyMedianMs / streamP90Ms 没有常驻格）：返回空串，行 DOM 与 v1.51.0 完全一致。
   * 值不是有限数（null / 缺失 / 坏形状）同样返回空串 —— 调用方据此整格不渲染，不画「—」
   * 也不画 0（同 toolEvennessText / formatPressure 的口径）。
   * ⚠️ 但上面「也不画 0」有**四个例外**——它们都是「量出来的 0」（有效观测），必须上屏，
   * 而且判空方向是一组：v < 0 才判空（其余三个值格是 v <= 0）：
   *   · userMessageShareText —— 0 → 0.0000（4 位小数，全自动会话一个人都没说话）；
   *   · toolFailRatioText —— 0 → 0.0000（4 位小数，有 result、一条都没失败）；
   *   · callGapCvText —— 0 → 0.000（3 位小数，每个间隔都相等 = 机械式节奏）；
   *   · callsPerTurnCellText —— 0 → 0.0（1 位小数，有回合但一次工具都没调）。
   * test/logic.mjs 384–388 同时盯住这两件事：七个分支（改第八个键必须同步改注释与断言）
   * 与四个例外的位数 —— 断言存在的价值就是逼人同步，别只改一边。 */
  function sessionSortKeyValueText(session, key, lang) {
    if (!session || typeof session !== 'object') return '';
    if (key === 'eventsPerCall') return eventsPerCallText(session.eventsPerCall, lang);
    if (key === 'tokenInputPerEvent') return tokenInputPerEventText(session.tokenInputPerEvent, lang);
    if (key === 'outputInputRatio') return outputInputRatioText(session.outputInputRatio, lang);
    if (key === 'userMessageShare') return userMessageShareText(session.userMessageShare, lang);
    if (key === 'callGapCv') return callGapCvText(session.callGapCv, lang);
    if (key === 'callsPerTurn') return callsPerTurnCellText(session.callsPerTurn, lang);
    if (key === 'toolFailRatio') return toolFailRatioText(session.toolFailRatio, lang);
    return '';
  }

  /* 值格的悬停说明：**七个**值格各一句「这个数是怎么算的 + 不判好坏」
   * （与 sessionSortKeyValueText 的七个分支一一对应，由 386 号断言强制同步）。
   * 与 SESSION_SORT_LABELS 一样按排序键索引，渲染处只查一次。 */
  const SESSION_SORT_VALUE_NOTES = {
    eventsPerCall: 'sessionsValueEventsPerCallNote',
    tokenInputPerEvent: 'sessionsValueTokenInputPerEventNote',
    outputInputRatio: 'sessionsValueOutputInputRatioNote',
    // 说明里同样写清「0 = 一条用户消息都没有」与「不评价」这两件事
    userMessageShare: 'sessionsValueUserMessageShareNote',
    // 同理：0 = 每个间隔都相等（机械式节奏），且波动大小不作评价
    callGapCv: 'sessionsValueCallGapCvNote',
    // 每轮调用次数：写清分母是回合数，且调用多不代表好
    callsPerTurn: 'sessionsValueCallsPerTurnNote',
    // 工具失败率：写清分母是 tool/result 条数（不是 tool/call），且失败率高不作评价
    toolFailRatio: 'sessionsValueToolFailRatioNote',
  };

  /** 相对时间：nowMs 必须可传（否则自测没法写死）；未来时间返回「刚刚」。 */
  function relativeTime(ms, nowMs, lang) {
    if (typeof ms !== 'number' || !isFinite(ms)) return '';
    const now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
    const l = isLang(lang) ? lang : 'zh';
    const diff = now - ms;
    if (!(diff > 0)) return t(l, 'timeJustNow');
    const minutes = Math.floor(diff / 60000);
    if (minutes < 1) return t(l, 'timeJustNow');
    if (minutes < 60) return t(l, 'timeMinutes', { n: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return t(l, 'timeHours', { n: hours });
    return t(l, 'timeDays', { n: Math.floor(hours / 24) });
  }

  /* ===== 错误 / 派发 / 产物导航（纯函数，UI 与自测共用） =====
   * 为什么需要：一次 107 次压缩的会话有 276 行、其中 7 个错误散落各处，用户没法快速找到
   * 「下一个错误」——只能从头滚。这里把「命中的行下标」算成数组，导航只做数组上的 +1/-1。
   * 判据一律用 buildRelayTree 真的产出的字段（isError / glyph），不新造状态。 */
  const NAV_KINDS = { error: 1, handoff: 1, artifact: 1 };

  function navRows(rows, kind) {
    const list = Array.isArray(rows) ? rows : EMPTY;
    const k = typeof kind === 'string' ? kind : '';
    if (!NAV_KINDS[k]) return [];
    const out = [];
    for (let i = 0; i < list.length; i += 1) {
      const row = list[i];
      if (!row || typeof row !== 'object') continue;
      if (k === 'error') {
        // turn-error 两种标记都打（isError + glyph）；普通工具失败只打 isError。取并集。
        if (row.isError === true || row.glyph === 'error') out.push(i);
      } else if (row.glyph === k) {
        out.push(i);
      }
    }
    return out;
  }

  /** 在升序索引数组里取下一个/上一个，两端循环。空数组返回 -1。
   * currentIndex 不在 list 里时按「就近方向」取：dir=1 取第一个更大的（没有就回到 list[0]），
   * dir=-1 取最后一个更小的（没有就绕到 list 末尾）。 */
  function nextNavIndex(list, currentIndex, dir) {
    const arr = Array.isArray(list) ? list : EMPTY;
    if (!arr.length) return -1;
    const back = dir === -1 || dir < 0;
    const cur = typeof currentIndex === 'number' && isFinite(currentIndex) ? currentIndex : null;
    if (cur !== null) {
      const at = arr.indexOf(cur);
      if (at >= 0) return arr[back ? (at - 1 + arr.length) % arr.length : (at + 1) % arr.length];
      if (back) {
        for (let i = arr.length - 1; i >= 0; i -= 1) {
          if (arr[i] < cur) return arr[i];
        }
        return arr[arr.length - 1];
      }
      for (let i = 0; i < arr.length; i += 1) {
        if (arr[i] > cur) return arr[i];
      }
      return arr[0];
    }
    return back ? arr[arr.length - 1] : arr[0];
  }

  /* ===== 搜索命中的高亮切分 =====
   * 只在前 HIT_LIMIT 个字符里找第一处：详情可能有几千字，全文替换会生成成百上千个 <mark>，
   * 每次输入都重排一遍。超出窗口就不高亮（搜索判定仍然用 matchEvent 的全文匹配）。 */
  const HIT_LIMIT = 200;

  /** → [未命中前缀, 命中段, 剩余]；没命中返回 null。大小写不敏感但**保留原文大小写**。 */
  function hitParts(text, query) {
    const s = String(text == null ? '' : text);
    const q = String(query == null ? '' : query).trim();
    if (!q || !s) return null;
    const head = s.slice(0, HIT_LIMIT);
    const at = head.toLowerCase().indexOf(q.toLowerCase());
    if (at < 0) return null;
    return [s.slice(0, at), s.slice(at, at + q.length), s.slice(at + q.length)];
  }

  /** 把命中的第一处包成 <mark class="gt-hit">；没命中就原样返回字符串（不动 DOM）。 */
  function renderHit(h, text, query, key) {
    const s = String(text == null ? '' : text);
    const parts = hitParts(s, query);
    if (!parts) return s;
    return h('span', { className: 'gt-hit-wrap', key: key },
      parts[0],
      h('mark', { className: 'gt-hit', key: key + '-m' }, parts[1]),
      parts[2]);
  }


  /** 底部统计：事件数 / 泳道数 / 时间跨度 / 错误数 / 常用工具 top5。 */
  function computeStats(rows, lanes) {
    const list = Array.isArray(rows) ? rows : EMPTY;
    const laneList = Array.isArray(lanes) ? lanes : EMPTY;
    let spanMs = 0;
    if (list.length >= 2) {
      const first = num(list[0] && list[0].sortTime, 0);
      const last = num(list[list.length - 1] && list[list.length - 1].sortTime, 0);
      spanMs = last - first;
      if (!isFinite(spanMs) || spanMs < 0) spanMs = 0;
    }
    let errors = 0;
    const counts = new Map();
    list.forEach(function (row) {
      if (!row || typeof row !== 'object') return;
      if (row.glyph === 'error') errors += 1;
      const name = typeof row.name === 'string' ? row.name : '';
      if (!name) return;
      counts.set(name, (counts.get(name) || 0) + 1);
    });
    const topTools = [];
    counts.forEach(function (count, name) { topTools.push({ name: name, count: count }); });
    // 同数按 name 升序：Map 的遍历顺序不可依赖，自测需要确定性
    topTools.sort(function (a, b) {
      if (b.count !== a.count) return b.count - a.count;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    return {
      events: list.length,
      lanes: laneList.length,
      spanMs: spanMs,
      errors: errors,
      topTools: topTools.slice(0, 5),
    };
  }

  /** 毫秒 → 12s / 3m 05s / 1h 02m；不足 1 秒按 0s。 */
  function formatSpan(ms, lang) {
    let total = 0;
    if (typeof ms === 'number' && isFinite(ms) && ms >= 1000) total = Math.round(ms / 1000);
    if (total < 60) return total + 's';
    const m = Math.floor(total / 60);
    const s = total % 60;
    if (m < 60) return m + 'm ' + (s < 10 ? '0' + s : String(s)) + 's';
    const h = Math.floor(m / 60);
    const mm = m % 60;
    return h + 'h ' + (mm < 10 ? '0' + mm : String(mm)) + 'm';
  }

  /* token 数 → 人类可读短串（压缩代价上屏用）。
   * zh: 61359 → 「6.1 万」；en: 61359 → 「61.4k」；小于 1 万不缩写、保留千分位（8747 → 8,747）。
   * 非数字 / 负数 / NaN / 缺省 / 0 一律返回空串 —— 调用方据此「没有数据就不显示」，
   * 绝不把「没算出来」画成「0 tokens」。lang 必须可传，否则自测没法写死格式。 */
  function formatTokens(n, lang) {
    if (typeof n !== 'number' || !isFinite(n) || n <= 0) return '';
    const langKey = lang === 'en' ? 'en' : 'zh';
    const total = Math.round(n);
    if (total < 1000) return String(total);
    if (total < 10000) return String(total).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    // 英文再往上一档用 M（一次会话累计几百万 token 时「3883.4k」太难读）；中文「万」够用
    let unit = 10000;
    let suffix = ' 万';
    if (langKey === 'en') {
      unit = total >= 1000000 ? 1000000 : 1000;
      suffix = unit === 1000000 ? 'M' : 'k';
    }
    let short = (total / unit).toFixed(1);
    if (short.slice(-2) === '.0') short = short.slice(0, -2);
    return short + suffix;
  }

  /** compaction 的「第 X–Y 条」：两端都齐才写，缺一端就整句不出现（别画半个区间）。 */
  function compactRangeText(node, lang) {
    if (!node || typeof node !== 'object') return '';
    const start = num(node.rangeStart, NaN);
    const end = num(node.rangeEnd, NaN);
    if (!isFinite(start) || !isFinite(end)) return '';
    return t(lang === 'en' ? 'en' : 'zh', 'rowCompactRange', { start: start, end: end });
  }

  /* ===== 压缩节奏：压缩在加速还是稳定 =====
   * 为什么需要它：v1.6.0 只报「这次切掉多少 tokens」，那是单次快照。真正有价值的信号是**节奏**：
   * 间隔一次比一次短 = 上下文正在失控（本机实测 319→151、117→19 在加速；215→299 在变慢、健康）。
   * 算法冻结在本函数里（Host 侧 /stats 用同一套口径），两边不许各自发挥：
   *   count < 6 → unknown（样本不足绝不下判断，不显示「未知」占位）
   *   gaps[i] = seq[i+1] - seq[i]；half = floor(gaps.length / 2)，前一半 gaps[0..half-1]、后一半 gaps[half..]
   *   ratio = round(第一半均值 / 第二半均值 * 10) / 10（第二半均值为 0 时 null）
   *   ratio >= 1.5 → accelerating；ratio <= 0.67 → slowing；否则 steady
   * 语义：ratio > 1 = 后半程压缩得更频繁 = 在加速。 */
  function compactionRhythm(seqList) {
    const seqs = [];
    if (Array.isArray(seqList)) {
      for (let i = 0; i < seqList.length; i += 1) {
        const s = seqList[i];
        if (typeof s === 'number' && isFinite(s)) seqs.push(s);
      }
    }
    /* 乱序 / 重复都可能传进来（磁盘历史与实时节点合并后尤其）：先排序去重，
     * 否则间隔会是负数或 0，「第一次压缩」也会被重复计一次。 */
    seqs.sort(function (a, b) { return a - b; });
    const uniq = [];
    for (let i = 0; i < seqs.length; i += 1) {
      if (i === 0 || seqs[i] !== seqs[i - 1]) uniq.push(seqs[i]);
    }
    const count = uniq.length;
    if (count < 6) {
      return { count: count, trend: 'unknown', ratio: null, firstAvg: null, secondAvg: null };
    }
    const gaps = [];
    for (let i = 1; i < count; i += 1) gaps.push(uniq[i] - uniq[i - 1]);
    const half = Math.floor(gaps.length / 2);
    /* count >= 6 → gaps >= 5 → half >= 2，两半都非空（不必再判空） */
    const mean = function (arr) {
      let sum = 0;
      for (let i = 0; i < arr.length; i += 1) sum += arr[i];
      return sum / arr.length;
    };
    const firstAvg = Math.round(mean(gaps.slice(0, half)));
    const secondAvg = Math.round(mean(gaps.slice(half)));
    const ratio = secondAvg > 0 ? Math.round((firstAvg / secondAvg) * 10) / 10 : null;
    let trend = 'unknown';
    if (ratio !== null) {
      if (ratio >= 1.5) trend = 'accelerating';
      else if (ratio <= 0.67) trend = 'slowing';
      else trend = 'steady';
    }
    return {
      count: count, trend: trend, ratio: ratio, firstAvg: firstAvg, secondAvg: secondAvg,
    };
  }

  /** 压缩节奏的一句文案；样本不足 / 未知趋势返回空串（调用方据此整条不渲染，不显示「未知」占位）。 */
  function compactionRhythmText(rhythm, lang) {
    if (!rhythm || !(num(rhythm.count, 0) >= 6)) return '';
    const langKey = lang === 'en' ? 'en' : 'zh';
    const first = num(rhythm.firstAvg, 0);
    const second = num(rhythm.secondAvg, 0);
    if (rhythm.trend === 'accelerating') {
      return t(langKey, 'compactRhythmAccelerating', { first: first, second: second });
    }
    if (rhythm.trend === 'slowing') {
      return t(langKey, 'compactRhythmSlowing', { first: first, second: second });
    }
    if (rhythm.trend === 'steady') {
      /* 稳定档两半均值本就接近，两半中点即总体平均（两半长度最多差 1），不为此多存一个字段。 */
      return t(langKey, 'compactRhythmSteady', { avg: Math.round((first + second) / 2) });
    }
    return '';
  }

  /* ===== 压缩有效性：压缩是在真的省，还是在空转 =====
   * 为什么光有节奏不够：节奏只回答「多频繁」。本机实测有个会话压缩 100% 成功、节奏 accelerating(2.8)，
   * 看着像「涨得快但压缩跟上了」，可它的 token 收益比只有 0.2 —— 每次切掉的不到早期的一半。
   * 机器在转，没有产出，这就是 churning。只看成功率或只看节奏都发现不了，必须组合。
   * 算法冻结（Host 侧 /stats 用同一套口径，两边不许各自发挥）：
   *   startCount = starts 去重升序后的长度；summaryCount = tokens 长度
   *   successRate = round(summaryCount / startCount * 100) / 100（没有压缩事件时是 1：「没发生」不是「失败」）
   *   tokenRatio = 后半均值 / 前半均值（tokens < 6 → null；前半均值为 0 → null），
   *                方向是「第二次/第一次」—— 与 rhythm.ratio 相反，故意如此（各自越大越好）
   *   verdict 优先级，命中即止：样本 < 6 → unknown；成功率 < 0.7 → failing；ratio 缺 → unknown；
   *                              加速 && ratio < 0.7 → churning（空转）；ratio >= 1 → healthy；否则 steady
   *   comparable = 样本 >= 6 且 ratio 可算 —— 只有这时才允许上屏（样本不足不占位） */
  function compactionEffectiveness(starts, tokens, rhythm) {
    const seqs = [];
    if (Array.isArray(starts)) {
      for (let i = 0; i < starts.length; i += 1) {
        const s = starts[i];
        if (typeof s === 'number' && isFinite(s)) seqs.push(s);
      }
    }
    /* 乱序 / 重复都可能传进来（磁盘历史与实时节点合并后尤其）：先排序去重，
     * 否则「第一次压缩」会被同一条记录数两次，成功率就成了假数。 */
    seqs.sort(function (a, b) { return a - b; });
    let startCount = 0;
    for (let i = 0; i < seqs.length; i += 1) {
      if (i === 0 || seqs[i] !== seqs[i - 1]) startCount += 1;
    }
    /* 老 Host 的 compaction 节点不带 tokens：那是「这一次没数据」，不是「切掉 0 个」。
     * 成功率分子仍按「留下了几条摘要」算；收益比会因前半均值为 0 变 null → 不上屏，不崩。 */
    const tokenList = [];
    if (Array.isArray(tokens)) {
      for (let i = 0; i < tokens.length; i += 1) {
        const v = num(tokens[i], 0);
        tokenList.push(v > 0 ? v : 0);
      }
    }
    const successRate = startCount > 0
      ? Math.round((tokenList.length / startCount) * 100) / 100
      : 1;
    let firstTokens = null;
    let secondTokens = null;
    let tokenRatio = null;
    if (tokenList.length >= 6) {
      /* len >= 6 → half >= 3，两半都非空，不必再判空 */
      const half = Math.floor(tokenList.length / 2);
      const mean = function (arr) {
        let sum = 0;
        for (let i = 0; i < arr.length; i += 1) sum += arr[i];
        return sum / arr.length;
      };
      firstTokens = Math.round(mean(tokenList.slice(0, half)));
      secondTokens = Math.round(mean(tokenList.slice(half)));
      tokenRatio = firstTokens > 0 ? Math.round((secondTokens / firstTokens) * 10) / 10 : null;
    }
    let verdict = 'unknown';
    if (startCount < 6) verdict = 'unknown';
    else if (successRate < 0.7) verdict = 'failing';
    else if (tokenRatio === null) verdict = 'unknown';
    else if (rhythm && rhythm.trend === 'accelerating' && tokenRatio < 0.7) verdict = 'churning';
    else if (tokenRatio >= 1) verdict = 'healthy';
    else verdict = 'steady';
    return {
      successRate: successRate,
      tokenRatio: tokenRatio,
      firstTokens: firstTokens,
      secondTokens: secondTokens,
      verdict: verdict,
      comparable: startCount >= 6 && tokenRatio !== null,
    };
  }

  /** 压缩有效性的一句话文案；样本不足 / 不可比时返回空串（调用方据此整条不渲染，不显示占位）。 */
  function compactionEffectText(effect, lang) {
    if (!effect || effect.comparable !== true) return '';
    const langKey = lang === 'en' ? 'en' : 'zh';
    if (effect.verdict === 'failing') {
      return t(langKey, 'compactEffectFailing', { rate: Math.round(num(effect.successRate, 0) * 100) });
    }
    if (effect.verdict === 'churning') {
      return t(langKey, 'compactEffectChurning', { yield: Math.round(num(effect.tokenRatio, 0) * 100) });
    }
    if (effect.verdict === 'healthy') {
      return t(langKey, 'compactEffectHealthy', { ratio: num(effect.tokenRatio, 0) });
    }
    if (effect.verdict === 'steady') return t(langKey, 'compactEffectSteady');
    return '';
  }

  /* ===== 子 Agent 派发结构：并行度 =====
   * 为什么做「结构」不做「质量」：用本机 10 个真实会话普查过 —— 派发失败率 0–7%（7 个是 0%，
   * 区分度太差）、wait_agent 空转不可测（阻塞工具不留 tool/result 记录）、catalog.mode 恒为
   * continuable（恒定值）。唯一有区分度、又完全客观的是结构：**同一助手步（turn:step）里派了
   * 几个**。实测并行度从 0% 到 100% 十个档位，能直接读出「89 次派发只有 10% 并行」这种事实。
   * 这不是好坏评分：并行还是串行取决于任务，本函数只把结构算清楚。
   * 算法冻结（Host 侧 /stats 的 dispatch 用同一套口径，两边不许各自发挥）：
   *   批次 key = turn + ':' + step；turn/step 缺失用 '?' 参与分组（**这条派发仍然算进 count**）
   *   batches = 不同 key 的数量；parallelBatches = 批大小 > 1 的批次数
   *   parallelism = round(parallelBatches / batches * 100)，batches === 0 → null
   *     **口径：批次口径，不是派发口径。** 分母是批总数、分子是并行批次数；绝不是「并行发出的
   *     派发数 / 派发总数」。两者确实不同：批大小 3+2+1（3 批、2 批并行）批次口径 67%，
   *     而派发口径是 (3+2)/6 = 83%。改成派发口径不是无改动重构，test/logic.mjs 有断言盯着。
   *   maxConcurrency = 最大单批派发数，count === 0 → null
   *   waitPerDispatch = round(waitCalls / count * 10) / 10，count === 0 → null
   *   comparable = count >= 3（样本够不够由调用方决定显不显示，函数不替它隐去数字）
   * waitCalls 由 Host 的计数器另带进来（派发与等待是两类记录），不塞进 dispatches。 */
  function subagentDispatchStats(dispatches, waitCalls) {
    const list = Array.isArray(dispatches) ? dispatches : EMPTY;
    /* 用 '$' 前缀的普通对象分组：批 key 是外部数据，加前缀才不会撞上 constructor / __proto__ */
    const groups = {};
    let count = 0;
    for (let i = 0; i < list.length; i += 1) {
      const d = list[i];
      /* 与 Host 同一条口径：非对象项不是派发记录，跳过（不虚增 count）。
       * 缺 turn/step 的**对象**才是「字段缺失」，那种用 '?' 参与分组且照样计数。 */
      if (!d || typeof d !== 'object') continue;
      const turn = d.turn != null && d.turn !== '' ? String(d.turn) : '?';
      const step = d.step != null && d.step !== '' ? String(d.step) : '?';
      const key = '$' + turn + ':' + step;
      groups[key] = (Object.prototype.hasOwnProperty.call(groups, key) ? groups[key] : 0) + 1;
      count += 1;
    }
    let batches = 0;
    let parallelBatches = 0;
    let maxConcurrency = 0;
    for (const key in groups) {
      if (!Object.prototype.hasOwnProperty.call(groups, key)) continue;
      const size = groups[key];
      batches += 1;
      if (size > 1) parallelBatches += 1;
      if (size > maxConcurrency) maxConcurrency = size;
    }
    const waits = typeof waitCalls === 'number' && isFinite(waitCalls) && waitCalls > 0
      ? Math.floor(waitCalls)
      : 0;
    return {
      count: count,
      batches: batches,
      parallelBatches: parallelBatches,
      // batches 为 0 时无分母：给 null（不伪造 0%），调用方据 comparable / null 决定显不显示
      parallelism: batches > 0 ? Math.round((parallelBatches / batches) * 100) : null,
      maxConcurrency: count > 0 ? maxConcurrency : null,
      waitCalls: waits,
      waitPerDispatch: count > 0 ? Math.round((waits / count) * 10) / 10 : null,
      comparable: count >= 3,
    };
  }

  /** 派发结构的一句话文案；dispatch 缺失 / comparable 不为 true / 四个数不齐一律返回空串
   *  （调用方据此整条不渲染：样本不足不猜，老 Host 没有这个字段也不占位）。 */
  function dispatchSummaryText(dispatch, lang) {
    if (!dispatch || typeof dispatch !== 'object' || dispatch.comparable !== true) return '';
    const count = num(dispatch.count, NaN);
    const batches = num(dispatch.batches, NaN);
    const parallelism = num(dispatch.parallelism, NaN);
    const maxConcurrency = num(dispatch.maxConcurrency, NaN);
    if (!isFinite(count) || !isFinite(batches) || !isFinite(parallelism) || !isFinite(maxConcurrency)) return '';
    return t(isLang(lang) ? lang : 'zh', 'sessionsDispatch', {
      count: count, batches: batches, parallelism: parallelism, maxConcurrency: maxConcurrency,
    });
  }

  /** 每轮调用数（/stats 顶层 callsPerTurn）的一句话文案。
   *
   * 契约：callsPerTurn = round(calls / turns.count * 10) / 10，turns.count 为 0 或 calls
   * 解不出来时 Host 给 null。所以「不是有限数字」= 没测出来（老 Host 没这个字段 / 解不出来），
   * 一律返回空串 → 调用方整条不渲染。
   *
   * 这里刻意不写 num(callsPerTurn, 0)：那会把「没测出来」画成「每轮 0 次调用」，
   * 与本项目「不伪造 0」的第一原则冲突（同 dispatchSummaryText / formatPressure / burnLevel）。
   * 但**实测的 0 是事实**（有轮次、一次工具都没调）不是伪造，照样上屏 —— 两者在数据层
   * 就是 null 与 0，界面不该把 Host 说清楚的数字再抹掉。 */
  function callsPerTurnText(callsPerTurn, lang) {
    if (typeof callsPerTurn !== 'number' || !isFinite(callsPerTurn) || callsPerTurn < 0) return '';
    let short = callsPerTurn.toFixed(1);
    if (short.slice(-2) === '.0') short = short.slice(0, -2);
    return t(isLang(lang) ? lang : 'zh', 'sessionsCallsPerTurn', { callsPerTurn: short });
  }

  /** 重试「次数 + 失败原因种类数」（/stats 顶层 retries）的一句话文案。
   *
   * 契约：{ total, kinds, byCode }；0 重试是 { total: 0, kinds: 0, byCode: {} }（**有效数据，不是 null**），
   * 解不出来 / 老 Host 没有这个键 → null / undefined。
   *
   * 判空一律 typeof + isFinite，**不写 num(retries.total, 0)**：那会把「没测出来」画成
   * 「重试 0 次」——伪造 0（同 callsPerTurnText / dispatchSummaryText）。
   *
   * 实测的 0 照样上屏：43 个真实会话里 8 个（19%）全程 0 重试，这是「这个会话没被重试拖过」
   * 的事实；整条抹掉的话，用户分不清「真的一次没重试」和「老 Host 压根没这数据」。
   * total > 0 且 kinds >= 1 才拼「· N 种原因」，kinds >= 3 再补「（多种原因并存）」：
   * 实测分布 1种:14 / 2种:11 / 3种:8 / 4种:2，且控制住重试次数后仍分散
   * （retries>=10，n=23：6/7/8/2）——3-4 种 = 网络/服务端/限流同时出问题，和单一原因
   * 是不同性质的事故，这才是这个维度要说的那句话。
   * kinds 缺失 / 坏形状但 total 有效 → 只说次数，绝不补一个「0 种原因」。 */
  function retrySummaryText(retries, lang) {
    if (!retries || typeof retries !== 'object' || Array.isArray(retries)) return '';
    const total = retries.total;
    if (typeof total !== 'number' || !isFinite(total) || total < 0) return '';
    const kinds = retries.kinds;
    const L = isLang(lang) ? lang : 'zh';
    const totalTxt = String(total);
    if (total > 0 && typeof kinds === 'number' && isFinite(kinds) && kinds >= 1) {
      return t(L, kinds >= 3 ? 'sessionsRetriesMixed' : 'sessionsRetries', {
        total: totalTxt, kinds: String(kinds),
      });
    }
    return t(L, 'sessionsRetriesCount', { total: totalTxt });
  }

  /* 火花线几何：每根竖条 x ∝ 这次压缩在窗口里的 seq（铺满 120px），高度 ∝ 这次切掉的 tokens
   * （按窗口内最大值归一化，最小 2px 保证看得见）。老 Host 一个 tokens 都不带 → 全部 2px 细线：
   * 「这里发生过压缩」本身就是有效信息，绝不编造高度。返回 [{x, y, h}]，不碰 DOM。 */
  function rhythmBars(marks, firstSeq, lastSeq) {
    const out = [];
    if (!Array.isArray(marks) || !marks.length) return out;
    const W = 120;
    const H = 16;
    const MIN_H = 2;
    let maxTokens = 0;
    const list = [];
    for (let i = 0; i < marks.length; i += 1) {
      const m = marks[i];
      if (!m || typeof m !== 'object') continue;
      const seq = num(m.seq, NaN);
      if (!isFinite(seq)) continue;
      const tk = num(m.tokens, 0);
      if (tk > maxTokens) maxTokens = tk;
      list.push({ seq: seq, tokens: tk > 0 ? tk : 0 });
    }
    list.sort(function (a, b) { return a.seq - b.seq; });
    if (!list.length) return out;
    let lo = num(firstSeq, NaN);
    let hi = num(lastSeq, NaN);
    /* 窗口首尾拿不到 / 退化成一个点（只有 1 次压缩）时按序号把条铺开，别让它们叠在 x=0 */
    const byIndex = !(isFinite(lo) && isFinite(hi) && hi > lo);
    const span = byIndex ? 0 : hi - lo;
    for (let i = 0; i < list.length; i += 1) {
      const t = byIndex
        ? (list.length > 1 ? i / (list.length - 1) : 0)
        : (list[i].seq - lo) / span;
      const x = Math.max(0, Math.min(W - 2, Math.round(t * (W - 2))));
      const h = maxTokens > 0 ? Math.max(MIN_H, Math.round((H * list[i].tokens) / maxTokens)) : MIN_H;
      out.push({ x: x, y: H - h, h: h });
    }
    return out;
  }

  /* ===== 导出（Markdown 摘要 / 独立 SVG 蓝图） =====
   * 为什么直接由数据生成而不是克隆面板 DOM：面板里的泳道色是 CSS 变量 --lc，样式表也在
   * 面板 <style> 里；克隆出来的文件脱离面板后颜色全丢（变黑）。这里自己画，颜色全部内联。 */
  const MAX_SVG_ROWS = 400; // 独立 SVG 最多导出多少行

  /** 两位补零（时间戳、文件名共用）。 */
  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  /** 本地时间 HH:MM:SS（24h、补零）。不用 toLocaleTimeString：locale 会改格式，测试不稳。 */
  function clockHms(ms) {
    const d = new Date(typeof ms === 'number' && isFinite(ms) ? ms : 0);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  /** 压成单行 + 反引号换成撇号：保证 Markdown 的行内代码/粗体不会被内容撕开。 */
  function mdOneLine(v) {
    return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().replace(/`/g, '\u2019');
  }

  /** XML 文本转义：& < > " ' 全转；中文原样输出（文件本身是 UTF-8）。 */
  function xmlEscape(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** 行时间：sortTime 优先，退回 time；都没有按 0（1970 本地 0 点）。 */
  function rowClock(row) {
    if (!row || typeof row !== 'object') return 0;
    if (typeof row.sortTime === 'number' && isFinite(row.sortTime)) return row.sortTime;
    if (typeof row.time === 'number' && isFinite(row.time)) return row.time;
    return 0;
  }

  /** 下载用的时间戳：yyyyMMdd-HHmm（本地时间）。 */
  function stampNow() {
    const d = new Date();
    return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate())
      + '-' + pad2(d.getHours()) + pad2(d.getMinutes());
  }

  /** 把字符串存成文件：Blob + createObjectURL + 隐藏 <a download>，用完立刻 revoke。
   * 为什么不用 document.body.appendChild：SPEC 硬规则禁止（body 是宿主的，动它会干扰布局）。
   * 但少数 WebKit 版本要求 <a> 在文档里才会触发下载，所以退一步挂到 documentElement
   * （html 根节点，不在宿主内容区里），click 之后立即 remove。 */
  function triggerDownload(text, filename, mime) {
    if (typeof document === 'undefined' || typeof Blob !== 'function') return false;
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
    let url = '';
    try {
      url = URL.createObjectURL(new Blob([String(text == null ? '' : text)], { type: mime || 'text/plain;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      a.style.display = 'none';
      const host = document.documentElement || null;
      if (host && typeof host.appendChild === 'function') host.appendChild(a);
      if (typeof a.click === 'function') a.click();
      else return false;
      if (a.parentNode && typeof a.parentNode.removeChild === 'function') a.parentNode.removeChild(a);
      try { URL.revokeObjectURL(url); } catch (err) { /* 已释放也无所谓 */ }
      return true;
    } catch (err) {
      try { if (url && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
      return false;
    }
  }

  /** 导出 Markdown 摘要：标题 + 四条统计 + 每条「有行」的泳道一节（空泳道跳过）。
   * opts（可选）：{ hiddenLanes, limit } —— 「只显示最近 N 个子代理」视图打开时由调用方传入，
   * 导出的头部必须注明「看到的不是全部」，否则读文件的人会以为整棵树就长这样。 */
  function buildMarkdownExport(rows, lanes, lang, opts) {
    const langKey = isLang(lang) ? lang : 'zh';
    const tr = function (key, vars) { return t(langKey, key, vars); };
    const list = Array.isArray(rows) ? rows : EMPTY;
    const laneList = Array.isArray(lanes) ? lanes : EMPTY;
    const o = opts && typeof opts === 'object' ? opts : null;
    const hiddenLanes = o ? num(o.hiddenLanes, 0) : 0;
    const recentLine = hiddenLanes > 0
      ? '- ' + tr('mdRecentOnly', { limit: num(o.limit, RECENT_LANE_LIMIT), hidden: hiddenLanes })
      : '';
    const title = '# ' + tr('mdTitle');
    if (!list.length || !laneList.length) {
      return title + (recentLine ? '\n\n' + recentLine : '') + '\n\n' + tr('mdEmpty') + '\n';
    }
    const stats = computeStats(list, laneList);
    const head = [
      title,
      '',
      '- ' + tr('mdEvents', { value: stats.events }),
      '- ' + tr('mdLanes', { value: stats.lanes }),
      '- ' + tr('mdSpan', { value: formatSpan(stats.spanMs, langKey) }),
      '- ' + tr('mdErrors', { value: stats.errors }),
    ];
    // 最近 N 个子代理的说明放在统计之后、各泳道小节之前（一行，不打断阅读）
    if (recentLine) head.splice(2, 0, recentLine);
    let text = head.join('\n') + '\n';
    laneList.forEach(function (lane, lanePos) {
      if (!lane || typeof lane !== 'object') return;
      const laneIndex = typeof lane.index === 'number' ? lane.index : lanePos;
      const own = [];
      list.forEach(function (row) { if (row && row.lane === laneIndex) own.push(row); });
      if (!own.length) return; // 没有行的泳道不输出空小节
      own.sort(function (a, b) { return num(a.index, 0) - num(b.index, 0); });
      const label = mdOneLine(lane.label || tr('rowMainLane'));
      text += '\n## ' + tr(own.length === 1 ? 'mdLaneHeadOne' : 'mdLaneHead', { label: label, count: own.length }) + '\n\n';
      text += own.map(function (row) {
        const detail = mdOneLine(row.detail);
        return '- `' + clockHms(rowClock(row)) + '` **' + mdOneLine(row.title) + '**'
          + (detail ? ' — ' + detail : '');
      }).join('\n') + '\n';
    });
    return text;
  }

  /* ===== JSON 导出（结构化契约，给别人写脚本消费） =====
   * 与 Markdown / SVG 的区别：那两份是给人看的，字段随版式走；这一份是**冻结契约**
   * （format/version 固定，每个键都必须在，没有的填 null），下游脚本靠它取数。
   * 事件字段名一律取 buildRelayTree 实际产出的名字（sortTime→time，name→tool）。 */
  const JSON_EXPORT_FORMAT = 'dsh-git-tree/export';
  const JSON_EXPORT_VERSION = 1;

  function buildJsonExport(state) {
    const s = state && typeof state === 'object' ? state : {};
    const rows = Array.isArray(s.rows) ? s.rows : EMPTY;
    const lanes = lanesSafe(s.lanes);
    const langKey = isLang(s.lang) ? s.lang : 'zh';
    // 统计：调用方算过就直接用（它拿的是未过滤的全量），形状不对就自己算一遍，绝不抛错
    const given = s.stats && typeof s.stats === 'object' && Array.isArray(s.stats.topTools)
      && isFinite(num(s.stats.events, NaN)) && isFinite(num(s.stats.lanes, NaN))
      && isFinite(num(s.stats.spanMs, NaN)) && isFinite(num(s.stats.errors, NaN))
      ? s.stats : null;
    const st = given || computeStats(rows, lanes);
    const topTools = (Array.isArray(st.topTools) ? st.topTools : EMPTY)
      .map(function (x) {
        return { name: String(x && x.name != null ? x.name : ''), count: num(x && x.count, 0) };
      });
    const hist = s.history && typeof s.history === 'object' && !Array.isArray(s.history) ? s.history : null;
    const eventsByLane = new Map();
    rows.forEach(function (row) {
      const idx = num(row && row.lane, 0);
      eventsByLane.set(idx, (eventsByLane.get(idx) || 0) + 1);
    });
    return {
      format: JSON_EXPORT_FORMAT,
      version: JSON_EXPORT_VERSION,
      generatedAt: typeof s.generatedAt === 'string' && s.generatedAt ? s.generatedAt : new Date().toISOString(),
      lang: langKey,
      session: {
        id: typeof s.sessionId === 'string' && s.sessionId ? s.sessionId : null,
        title: typeof s.sessionTitle === 'string' && s.sessionTitle ? s.sessionTitle : null,
        demo: s.demo === true,
      },
      stats: {
        events: num(st.events, rows.length),
        lanes: num(st.lanes, lanes.length),
        spanMs: num(st.spanMs, 0),
        errors: num(st.errors, 0),
        topTools: topTools,
      },
      // 没有 history 时全 0 / noMore false：下游可以无条件读 history.firstSeq，不用先判空
      history: {
        firstSeq: num(hist && hist.firstSeq, 0),
        lastSeq: num(hist && hist.lastSeq, 0),
        missing: num(hist && hist.missing, 0),
        truncated: num(hist && hist.truncated, num(s.truncated, 0)),
        noMore: (hist && hist.noMore === true) || s.noMore === true,
      },
      lanes: lanes.map(function (lane, pos) {
        const item = lane && typeof lane === 'object' ? lane : {};
        const laneIndex = num(item.index, pos);
        let startMs = num(item.startMs, NaN);
        let endMs = num(item.endMs, NaN);
        if (!isFinite(startMs) || !isFinite(endMs)) {
          // 调用方没给（或给的是旧版 lanes）就按本泳道事件的真实时间自己算
          let lo = Infinity;
          let hi = -Infinity;
          rows.forEach(function (row) {
            if (!row || num(row.lane, 0) !== laneIndex) return;
            const t = num(row.sortTime, NaN);
            if (!isFinite(t)) return;
            if (t < lo) lo = t;
            if (t > hi) hi = t;
          });
          startMs = lo === Infinity ? null : lo;
          endMs = hi === -Infinity ? null : hi;
        }
        return {
          index: laneIndex,
          label: typeof item.label === 'string' && item.label ? item.label : null,
          color: typeof item.color === 'string' && item.color ? item.color : null,
          running: item.active === true || item.running === true,
          events: eventsByLane.get(laneIndex) || 0,
          startMs: isFinite(startMs) ? startMs : null,
          endMs: isFinite(endMs) ? endMs : null,
        };
      }),
      events: rows.map(function (row, i) {
        const r = row && typeof row === 'object' ? row : {};
        return {
          index: num(r.index, i),
          lane: num(r.lane, 0),
          seq: isFinite(num(r.seq, NaN)) ? r.seq : null,
          // time 用毫秒时间戳原样透传（面板内部排序用的就是 sortTime）
          time: isFinite(num(r.sortTime, NaN)) ? r.sortTime : null,
          glyph: typeof r.glyph === 'string' && r.glyph ? r.glyph : null,
          // 行对象里没有 kind（那是 chat 节点的字段），按契约填 null 而不是省略键
          kind: typeof r.kind === 'string' && r.kind ? r.kind : null,
          title: typeof r.title === 'string' ? r.title : null,
          detail: typeof r.detail === 'string' ? r.detail : null,
          tool: typeof r.name === 'string' && r.name ? r.name : null,
          callId: typeof r.callId === 'string' && r.callId ? r.callId : null,
          isError: r.isError === true,
        };
      }),
    };
  }

  /** lanes 归一化成数组（buildJsonExport 内部用；坏输入给空数组，绝不抛）。 */
  function lanesSafe(v) {
    return Array.isArray(v) ? v : EMPTY;
  }

  /** 独立 SVG 里每行圆点的半径分档（只要看得出轻重，不必和面板 1:1）。 */
  function glyphDotRadius(glyph) {
    if (glyph === 'error' || glyph === 'test') return 4.6;
    if (glyph === 'push' || glyph === 'review' || glyph === 'commit') return 3.8;
    if (glyph === 'tool') return 2.2;
    return 3.2;
  }

  /** 独立 SVG 蓝图：深色底 + 泳道竖线 + fork/merge 曲线 + 每行圆点与标题。
   * 颜色全部写成内联属性（不引用 CSS 变量），文件单独打开/贴进文档都能显示。 */
  function buildSvgExport(snapshot, lang) {
    const langKey = isLang(lang) ? lang : 'zh';
    const tr = function (key, vars) { return t(langKey, key, vars); };
    const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
    const rows = Array.isArray(snap.rows) ? snap.rows : EMPTY;
    const lanes = Array.isArray(snap.lanes) ? snap.lanes : EMPTY;
    const shown = rows.slice(0, MAX_SVG_ROWS);
    const omitted = rows.length - shown.length;
    const drawn = shown.length + (omitted > 0 ? 1 : 0);
    const laneCount = Math.max(1, lanes.length);
    const lastLaneX = laneX(laneCount - 1);
    const W = Math.max(num(snap.canvasW, 0), lastLaneX + 360);
    const H = Math.max(num(snap.canvasH, 0), drawn ? rowY(drawn - 1) + 34 : 120);
    const out = [];
    out.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">');
    out.push('<style>svg{background:#14161a}text{fill:#e8eaed;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}</style>');
    out.push('<rect x="0" y="0" width="' + W + '" height="' + H + '" fill="#14161a"/>');
    if (!shown.length) {
      // 空树也要是合法 SVG：只画一条居中说明
      out.push('<text x="' + Math.round(W / 2) + '" y="' + Math.round(H / 2) + '" text-anchor="middle" font-size="12" fill="#8b919c">'
        + xmlEscape(tr('emptyTitle')) + '</text>');
      out.push('</svg>');
      return out.join('\n');
    }

    const byId = new Map();
    shown.forEach(function (row) { if (row && row.id != null) byId.set(row.id, row); });
    const laneIndexAt = function (lane, pos) {
      return lane && typeof lane.index === 'number' ? lane.index : pos;
    };
    const laneMap = new Map();
    lanes.forEach(function (lane, pos) { if (lane && typeof lane === 'object') laneMap.set(laneIndexAt(lane, pos), lane); });
    const colorOf = function (laneIndex) {
      const lane = laneMap.get(laneIndex);
      const c = lane && lane.color;
      return typeof c === 'string' && c ? c : LANE_COLORS[Math.abs(laneIndex) % LANE_COLORS.length];
    };
    const xOf = function (laneIndex) { return laneX(laneIndex); };
    const yOf = function (rowIndex) { return rowY(num(rowIndex, 0)); };
    const hollow = { commit: 1, start: 1, fork: 1, review: 1, xref: 1, merge: 1, wait: 1 };

    // ① 每条泳道的竖线：从该泳道首行画到末行（合流行在主泳道上，不能多画尾巴）
    lanes.forEach(function (lane, pos) {
      if (!lane || typeof lane !== 'object') return;
      const idx = laneIndexAt(lane, pos);
      const own = shown.filter(function (row) { return row && row.lane === idx; });
      if (!own.length) return;
      const y0 = yOf(own[0].index);
      const y1 = yOf(own[own.length - 1].index);
      out.push('<line x1="' + xOf(idx) + '" y1="' + y0 + '" x2="' + xOf(idx) + '" y2="' + y1
        + '" stroke="' + xmlEscape(colorOf(idx)) + '" stroke-width="1.5" opacity="0.55"/>');
    });

    // ② 子泳道的 fork / merge 曲线（颜色取子泳道色）
    lanes.forEach(function (lane, pos) {
      if (!lane || typeof lane !== 'object') return;
      const idx = laneIndexAt(lane, pos);
      if (idx === 0) return;
      const color = xmlEscape(colorOf(idx));
      const fork = lane.forkRowId != null ? byId.get(lane.forkRowId) : null;
      const start = lane.startRowId != null ? byId.get(lane.startRowId) : null;
      if (fork && start) {
        const x0 = xOf(0); const y0 = yOf(fork.index);
        const x1 = xOf(idx); const y1 = yOf(start.index);
        out.push('<path d="M ' + x0 + ' ' + y0 + ' C ' + x0 + ' ' + (y0 + 8) + ', ' + x1 + ' ' + (y1 - 8)
          + ', ' + x1 + ' ' + y1 + '" fill="none" stroke="' + color + '" stroke-width="1.4" opacity="0.85"/>');
      }
      const last = lane.lastRowId != null ? byId.get(lane.lastRowId) : null;
      const merge = lane.endRowId != null ? byId.get(lane.endRowId) : null;
      if (last && merge) {
        const x1 = xOf(idx); const y1 = yOf(last.index);
        const x0 = xOf(0); const y0 = yOf(merge.index);
        out.push('<path d="M ' + x1 + ' ' + y1 + ' C ' + x1 + ' ' + (y1 + 8) + ', ' + x0 + ' ' + (y0 - 8)
          + ', ' + x0 + ' ' + y0 + '" fill="none" stroke="' + color + '" stroke-width="1.4" opacity="0.85"/>');
      }
    });

    // ③ 每行：圆点 + 标题文字（标题放在所有泳道线右侧，跟面板的列布局一致）
    const textX = lastLaneX + 18;
    shown.forEach(function (row) {
      if (!row || typeof row !== 'object') return;
      const laneIndex = num(row.lane, 0);
      const cx = xOf(laneIndex);
      const cy = yOf(row.index);
      const color = row.isError && row.glyph !== 'error' ? '#ef4444' : colorOf(laneIndex);
      const strokeOnly = hollow[row.glyph] === 1;
      out.push('<circle cx="' + cx + '" cy="' + cy + '" r="' + glyphDotRadius(row.glyph) + '" fill="'
        + (strokeOnly ? 'none' : xmlEscape(color))
        + (strokeOnly ? '" stroke="' + xmlEscape(color) + '" stroke-width="1.4' : '') + '"/>');
      out.push('<text x="' + textX + '" y="' + (cy + 4) + '" font-size="11" fill="#e8eaed">'
        + xmlEscape(oneLine(row.title, 60)) + '</text>');
    });

    // 超出上限：明确写一行「省略了多少」，不要静默截断
    if (omitted > 0) {
      const y = yOf(drawn - 1) + 4;
      out.push('<text x="' + xOf(0) + '" y="' + y + '" font-size="11" fill="#f59e0b">'
        + xmlEscape(tr('svgOmitted', { count: omitted })) + '</text>');
    }

    // 泳道名放最底下：顶部留给第一行，标签不与事件重叠
    lanes.forEach(function (lane, pos) {
      if (!lane || typeof lane !== 'object') return;
      const idx = laneIndexAt(lane, pos);
      out.push('<text x="' + (xOf(idx) + 2) + '" y="' + (H - 9) + '" font-size="10" fill="'
        + xmlEscape(colorOf(idx)) + '">' + xmlEscape(oneLine(lane.label, 18)) + '</text>');
    });

    out.push('</svg>');
    return out.join('\n');
  }

  /* ===== glyph 表（名称 ↔ 文案键；tooltip 与图例用） ===== */
  const GLYPHS = {
    review: { labelKey: 'glyph_review', hintKey: 'glyph_review_hint' },
    commit: { labelKey: 'glyph_commit', hintKey: 'glyph_commit_hint' },
    push: { labelKey: 'glyph_push', hintKey: 'glyph_push_hint' },
    test: { labelKey: 'glyph_test', hintKey: 'glyph_test_hint' },
    error: { labelKey: 'glyph_error', hintKey: 'glyph_error_hint' },
    retry: { labelKey: 'glyph_retry', hintKey: 'glyph_retry_hint' },
    artifact: { labelKey: 'glyph_artifact', hintKey: 'glyph_artifact_hint' },
    wait: { labelKey: 'glyph_wait', hintKey: 'glyph_wait_hint' },
    xref: { labelKey: 'glyph_xref', hintKey: 'glyph_xref_hint' },
    handoff: { labelKey: 'glyph_handoff', hintKey: 'glyph_handoff_hint' },
    start: { labelKey: 'glyph_start', hintKey: 'glyph_start_hint' },
    fork: { labelKey: 'glyph_fork', hintKey: 'glyph_fork_hint' },
    merge: { labelKey: 'glyph_merge', hintKey: 'glyph_merge_hint' },
    tool: { labelKey: 'glyph_tool', hintKey: 'glyph_tool_hint' },
    app: { labelKey: 'glyph_app', hintKey: 'glyph_app_hint' },
  };

  /* ===== 上方工具条：Host 不可用时的兜底清单（只有展示信息） ===== */
  const FALLBACK_APPS = [
    { id: 'github', label: 'GitHub', color: '#24292f', glyph: 'GH' },
    { id: 'solidworks', label: 'SOLIDWORKS', color: '#C8102E', glyph: 'SW' },
    { id: 'lceda', label: '立创EDA Pro', color: '#1F6FEB', glyph: 'EDA' },
    { id: 'forma', label: 'forma', color: '#7C3AED', glyph: 'F' },
  ];

  /**
   * 工具条配置来源提示：给界面一条「为什么现在是你看到的样子」。
   * - payload.error 非空 → warn（解析失败；此时即使 source 是 example 也只回这一条）
   * - payload.source === 'example' → info（在用插件自带示例配置）
   * - user / none 且无错误 → null（正常，不提示）
   * payload 是外部 JSON，坏形状一律当「无需提示」，绝不抛错。
   */
  function appsNotice(payload, lang) {
    const langKey = isLang(lang) ? lang : 'zh';
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const err = typeof payload.error === 'string' ? payload.error.trim() : '';
    if (err) return { level: 'warn', text: t(langKey, 'appsNoticeError', { error: oneLine(err, 160) }) };
    if (payload.source === 'example') return { level: 'info', text: t(langKey, 'appsNoticeExample') };
    return null;
  }

  /* ===== 「插件已更新，但当前跑的还是旧代码」=====
   * Host 的 GET /git-tree/health 报 version（模块加载时读的那一版）与 repoVersion（磁盘上
   * package.json 现读的一版）。从 v1.32.0 起 stale 的语义精确到 **Host 代码**（比的是代码 hash，
   * 不是版本号），clientStale（新增）表示 **浏览器 bundle** 变了。版本号相不相等不再说明任何事。
   *
   * 为什么必须分开说：client.js 由浏览器加载，刷新页面就重新取；index.js 由进程加载，只有重启
   * DSH 才会重新 import。v1.30.0 / v1.31.0 两版只改了 client.js，旧文案却喊「重启」——用户重启完
   * 什么都没变，而新功能其实刷新一下早就有（沿用 v1.19.0 的规矩：UI 不承诺做不到的动作）。
   *
   * 判定（纯函数，自测直接打）：
   *   stale === true                        → restart（Host 代码变了，只有重启有用）
   *   stale === false + clientStale === true → refresh（浏览器代码变了，刷新即可）
   *   两者都 false                          → 空串（什么都不用做，绝不打扰）
   *   老 Host（没有 clientStale 键）         → 只看 stale，文案/行为与升级前一致（向后兼容）
   * 坏形状（stale: 'true' 字符串、clientStale: 1）一律不当真；版本号不成形就闭嘴
   * （不知道版本就别喊，拼出「更新到 null」的提示比不提示更伤）。 */
  const STALE_DISMISS_PREFIX = 'dsh-git-tree:staleDismissed:';
  const STALE_KINDS = ['restart', 'refresh'];

  /** 重会话里一次发现最多排多少个子会话读取（v1.110.2）。超过要打诊断，不静默。 */
  const HEAVY_CHILD_CAP = 32;
  /** 已收工子会话「一次性读取」允许重试几次：首读常常只拿到 turnOutline（薄），
   *  给 K 次机会拿到 Chat，之后无论厚薄都收手（否则又变成持续轮询）。 */
  const ONCE_READ_K = 3;

  /** 排这一轮要读哪些子会话（v1.110.2）：活跃的继续轮询，**已收工的也至少读一次**。
   * 旧实现重会话直接 filter(laneIsActive) 把已收工的剔掉、又不写已取标记，
   * 于是它们每轮都被剔一次、永远读不到 —— 「子代理只跑了一步」的又一成因。
   * 返回 { poll, once }：poll 走原来的 700ms 持续轮询，once 只读一次然后收手。 */
  function planChildReads(candidates, isActive, isFetched, cap) {
    const list = Array.isArray(candidates) ? candidates : [];
    const poll = [];
    const once = [];
    for (let i = 0; i < list.length; i += 1) {
      const t = list[i];
      if (!t || !t.id) continue;
      if (isFetched(t.id)) continue;
      if (isActive(t.id)) poll.push(t);
      else once.push(t);
    }
    // 活跃的优先占名额：它们才在长，读一次最值。
    const limit = typeof cap === 'number' && isFinite(cap) && cap > 0 ? Math.floor(cap) : HEAVY_CHILD_CAP;
    return { poll: poll.slice(0, limit), once: once.slice(0, limit) };
  }
  /** 子会话 retain 的选项（v1.110.1）：DSH 0.3.0 起 Chat 组装**只在某个 reference 持有
   * `conversation` facet 时运行**（dsh-client-ui-conversation assembly.ts：「while the facet is
   * not retained, the target's view stays empty」）。不声明它就永远读到空数组，泳道只剩
   * turnOutline 的每轮任务/结果 —— 这就是「子代理只跑了一步」的又一成因，而且完全静默。
   * 只补 facets 一个键：source / signal / connection 的语义都不动（connection 缺省仍为 true）。 */
  function childRetainOptions(signal) {
    return { source: 'git-tree', facets: { conversation: true }, signal: signal };
  }

  /** 读到的子会话 Chat 属于哪种情况（v1.110.1）：
   *   'rows'    —— 有节点，正常；
   *   'empty'   —— facet 已持有、暂时还没折叠出东西（可能真的还没落盘）；
   *   'no-facet'—— facet 计数为 0：这个空数组是**配置错**，不是「还没加载」，重试一万次也还是空；
   *   'absent'  —— 拿不到 retainInfo（老 Host）：不做判断，按老行为静默。 */
  function childChatState(nodes, retainedConversationCount) {
    if (Array.isArray(nodes) && nodes.length > 0) return 'rows';
    if (typeof retainedConversationCount !== 'number') return 'absent';
    return retainedConversationCount > 0 ? 'empty' : 'no-facet';
  }

  /** 这个子会话要不要打「空 Chat」诊断：只有**结构性**的两种情况值得报，
   * 且每个子会话只报一次（alreadyLogged 由调用方写回）—— 正常加载中的 empty 不报。 */
  function shouldLogChildChatFacet(state, alreadyLogged) {
    if (alreadyLogged) return false;
    return state === 'no-facet' || state === 'absent';
  }
  /** 投影取值（v1.110.0）：DSH 0.3.0 起 session.projections 只剩 faceOf(key)，get(key) 已移除。
   * 两种形状都认，读不到一律 null（不猜值、不返回空对象）：
   *   新：faceOf(key) -> ObservableSnapshot，再 getSnapshot()
   *   旧：get(key) 直接给值
   * 两边都没有 = 这个 profile 没启用该投影 -> null。 */
  function readOneProjection(store, key) {
    if (!store) return null;
    if (typeof store.faceOf === 'function') {
      const snap = store.faceOf(key);
      if (snap && typeof snap.getSnapshot === 'function') return snap.getSnapshot();
      return null;
    }
    if (typeof store.get === 'function') return store.get(key);
    return null;
  }

  function staleStr(v) {
    return typeof v === 'string' ? v.trim() : '';
  }

  /** 只说「该做什么」：'restart' | 'refresh' | ''（空串 = 不用提示）。与语言无关。 */
  function staleNoticeKind(health) {
    if (!health || typeof health !== 'object' || Array.isArray(health)) return '';
    if (typeof health.clientStale !== 'boolean') {
      // 老 Host 没这个键：退回升级前的语义，只看 stale。
      // 注意「缺键」不等于 clientStale: false —— 把它当 false 会让老 Host 的提示静默掉。
      return health.stale === true ? 'restart' : '';
    }
    // 新 Host：stale 已是「Host 代码 hash 不同」的精确结论，优先于 clientStale。
    if (health.stale === true) return 'restart';
    return health.clientStale === true ? 'refresh' : '';
  }

  /** 返回 { kind, text }；text 为空串表示「什么都不显示」。 */
  function staleNotice(health, lang) {
    const langKey = isLang(lang) ? lang : 'zh';
    const kind = staleNoticeKind(health);
    if (!kind) return { kind: '', text: '' };
    const repo = staleStr(health.repoVersion);
    const loaded = staleStr(health.version);
    if (!repo || !loaded) return { kind: '', text: '' };
    return {
      kind: kind,
      text: t(langKey, kind === 'restart' ? 'staleRestart' : 'staleRefresh',
        { repo: repo, loaded: loaded }),
    };
  }

  /** 兼容旧出口（老调用方 / 老自测只想要文案）。语义与 staleNotice().text 完全一致。 */
  function staleVersionText(health, lang) {
    return staleNotice(health, lang).text;
  }

  /** 单一提示的键：前缀 + 版本号（升级前就有的格式，读的时候仍然认）。 */
  function staleDismissKey(repoVersion) {
    return staleDismissKindKey('', repoVersion);
  }

  /* 关闭记忆键：前缀 + [动作类型 + ':'] + 版本号。
   * 为什么把动作类型也放进键：同一版本号下两种提示说的是**两个成本不同的行动**（刷新 / 重启）。
   * 只按版本号记，用户在「刷新页面即可」上点一次「知道了」，之后 Host 代码变了（同一版本号的
   * 本地开发场景）→「需要重启」会被那把旧键一起吞掉，正好是本次要修的「该说的不说」。
   * 版本号仍在键里：真升级到新版必须重新提示，绝不做永久静音键。
   * 读的时候仍然认「前缀 + 版本号」旧键：升级前点掉过的用户不该被同一条提示重新烦一遍。 */
  function staleDismissKindKey(kind, repoVersion) {
    const v = staleStr(repoVersion);
    if (!v) return '';
    const k = STALE_KINDS.indexOf(kind) >= 0 ? kind + ':' : '';
    return STALE_DISMISS_PREFIX + k + v;
  }

  function readStaleDismissed(repoVersion, kind) {
    const keys = [];
    const keyed = staleDismissKindKey(kind, repoVersion);
    if (keyed) keys.push(keyed);
    const legacy = staleDismissKey(repoVersion);
    if (legacy && legacy !== keyed) keys.push(legacy);
    if (!keys.length) return false;
    try {
      const storage = prefsStorage();
      if (!storage || typeof storage.getItem !== 'function') return false;
      return keys.some(function (k) { return storage.getItem(k) === '1'; });
    } catch (err) {
      return false;
    }
  }

  function writeStaleDismissed(repoVersion, kind) {
    // 有动作类型就只写新键：旧键会跨动作静音（见 staleDismissKindKey 的注释）。
    const key = staleDismissKindKey(kind, repoVersion);
    if (!key) return;
    try {
      const storage = prefsStorage();
      if (storage && typeof storage.setItem === 'function') storage.setItem(key, '1');
    } catch (err) {
      /* 隐私模式写不进去也无所谓 */
    }
  }

  /* ===== 光线层（照 Lancer light-ui 的做法：曲线画入 + 头部亮点 + 落点脉冲，rAF 驱动） =====
   * 为什么用 rAF 手写而不是 React state：每帧 60 次 setState 会拖垮面板，
   * 这里只改 SVG 属性；组件只负责在点击时调用 emit()。 */
  function createBeamLayer(svg) {
    if (!svg) return null;
    const NS = 'http://www.w3.org/2000/svg';
    const host = svg.querySelector('g') || svg;
    const beams = new Set();
    let alive = true;
    let raf = 0;

    const reduced = function () {
      try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (err) { return false; }
    };
    const ease = function (t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; };

    function route(from, to) {
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      // 一点侧向弓形，避免多条光线完全重叠；随机但幅度受控
      const bow = (Math.random() * 2 - 1) * Math.min(56, dist * 0.16);
      const mx = (from.x + to.x) / 2 + (dy / dist) * bow;
      const my = (from.y + to.y) / 2 - (dx / dist) * bow;
      return { d: 'M ' + from.x + ' ' + from.y + ' Q ' + mx + ' ' + my + ' ' + to.x + ' ' + to.y, dist: dist };
    }

    function frame(now) {
      raf = 0;
      if (!alive) return;
      beams.forEach(function (b) {
        const age = now - b.t0;
        const t = Math.min(1, age / b.draw);
        const e = ease(t);
        b.path.setAttribute('stroke-dashoffset', String(1 - e));
        try {
          const pt = b.path.getPointAtLength(e * b.dist);
          b.head.setAttribute('cx', String(pt.x));
          b.head.setAttribute('cy', String(pt.y));
        } catch (err) { /* 路径不可测（隐藏时）就只跑虚线 */ }
        b.head.setAttribute('opacity', t < 0.06 ? String(t / 0.06) : '1');
        if (t >= 1) {
          const hitT = Math.min(1, (age - b.draw) / b.fade);
          b.hit.setAttribute('opacity', String(0.85 * (1 - hitT)));
          b.hit.setAttribute('r', String(3 + hitT * 10));
          b.path.setAttribute('opacity', String(Math.max(0, 1 - hitT * (b.fade / 260))));
          b.head.setAttribute('opacity', String(Math.max(0, 1 - hitT * 2)));
          if (hitT >= 1) {
            try { b.path.remove(); b.head.remove(); b.hit.remove(); } catch (err) { /* ignore */ }
            beams.delete(b);
          }
        }
      });
      if (beams.size) raf = requestAnimationFrame(frame);
    }

    function emit(fromVp, toVp, color) {
      if (!alive || !fromVp || !toVp) return;
      if (beams.size >= 8) return; // 并发上限，超了就不发（不影响功能）
      // 调用方给的是视口坐标，这里换算成图层自己的局部坐标
      let lr = { left: 0, top: 0 };
      try { lr = svg.getBoundingClientRect(); } catch (err) { /* ignore */ }
      const from = { x: fromVp.x - lr.left, y: fromVp.y - lr.top };
      const to = { x: toVp.x - lr.left, y: toVp.y - lr.top };
      const c = color || '#3B82F6';
      const r = route(from, to);
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', r.d);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', c);
      path.setAttribute('stroke-width', '2');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('filter', 'url(#gt-beam-glow)');
      path.setAttribute('pathLength', '1');
      path.setAttribute('stroke-dasharray', '1');
      path.setAttribute('stroke-dashoffset', reduced() ? '0' : '1');
      const head = document.createElementNS(NS, 'circle');
      head.setAttribute('r', '3.2');
      head.setAttribute('fill', '#fff');
      head.setAttribute('filter', 'url(#gt-beam-glow)');
      head.setAttribute('opacity', reduced() ? '0' : '1');
      const hit = document.createElementNS(NS, 'circle');
      hit.setAttribute('cx', String(to.x));
      hit.setAttribute('cy', String(to.y));
      hit.setAttribute('r', '3');
      hit.setAttribute('fill', c);
      hit.setAttribute('opacity', '0');
      try {
        host.appendChild(path);
        host.appendChild(head);
        host.appendChild(hit);
      } catch (err) { return; }
      const beam = {
        path: path, head: head, hit: hit, dist: r.dist,
        t0: (typeof performance !== 'undefined' ? performance.now() : Date.now()),
        draw: reduced() ? 0 : 760,
        fade: reduced() ? 320 : 240,
      };
      beams.add(beam);
      if (!reduced() && !raf) raf = requestAnimationFrame(frame);
    }

    return {
      emit: emit,
      destroy: function () {
        alive = false;
        if (raf) { try { cancelAnimationFrame(raf); } catch (err) { /* ignore */ } raf = 0; }
        beams.forEach(function (b) {
          try { b.path.remove(); b.head.remove(); b.hit.remove(); } catch (err) { /* ignore */ }
        });
        beams.clear();
      },
    };
  }

  /** 每个会话在本机记过的「调用」事件（本地事件，不写会话日志）。 */
  function readCalls(sessionId) {
    if (!sessionId) return EMPTY;
    try {
      const raw = window.localStorage.getItem('dsh.gittree.calls.v1.' + sessionId);
      const list = raw ? JSON.parse(raw) : null;
      return Array.isArray(list) ? list.filter(Boolean).slice(-120) : EMPTY;
    } catch (err) {
      return EMPTY;
    }
  }

  function saveCalls(sessionId, list) {
    if (!sessionId) return;
    try {
      window.localStorage.setItem('dsh.gittree.calls.v1.' + sessionId, JSON.stringify(list.slice(-120)));
    } catch (err) { /* 隐私模式写不进去就算了 */ }
  }

  /* ===== 名称分类表 ===== */
  const REVIEW_NAMES = new Set([
    'team_status_check', 'team_board', 'team_task_get', 'team_task_list',
    'cordis_inspect_query', 'cordis_inspect_list',
  ]);
  const REVIEW_HINTS = ['review', 'inspect', 'check'];
  const COMMIT_NAMES = new Set(['write', 'edit', 'apply_patch', 'str_replace', 'multi_edit']);
  const PUSH_NAMES = new Set(['plugin_manager', 'matrix_publish', 'video_ship', 'present']);
  const ARTIFACT_NAMES = new Set(['mcp__forma__export', 'pcb_build', 'video_from_run', 'video_idea_to_film']);
  const WAIT_NAMES = new Set(['wait_agent', 'ask_user_question']);
  const XREF_NAMES = new Set(['send_message', 'list_agents']);
  const HANDOFF_NAMES = new Set(['team_dispatch', 'team_task_create', 'team_task_update', 'skill']);
  const LAUNCH_NAMES = new Set(['subagent', 'subagent_fork', 'workflow', 'team_dispatch']);
  const READ_NAMES = new Set(['read', 'grep', 'glob']);
  const SHELL_NAMES = new Set(['bash', 'pwsh', 'shell', 'sh', 'powershell', 'cmd', 'zsh']);

  const TEST_RE = /\b(pytest|vitest|jest|npm (run )?test|pnpm (run )?test|cargo test|tsc|eslint)\b/i;
  const COMMIT_RE = /\bgit\s+commit\b/i;
  const GIT_PUSH_RE = /\bgit\s+push\b/i;
  const PUSH_RE = /\bgit\s+push\b|\bnpm\s+publish\b|\bpnpm\s+publish\b|\bgh\s+release\b/i;

  /* ===== 基础工具函数 ===== */
  function num(v, d) {
    return typeof v === 'number' && isFinite(v) ? v : d;
  }

  function oneLine(s, max) {
    const text = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return text.length > max ? text.slice(0, max) + '…' : text;
  }

  /* ===== 便宜签名：判断「内容真的变了吗」 =====
   * 为什么需要：DSH 的 store 很可能每次更新都换数组引用，useMemo([nodes, ...]) 于是每次都重建
   * 整棵树（重会话上这是最大的一笔开销）。用内容签名代替引用比较，sig 不变就复用上次结果。
   * 反向要求更重要：sig 一变必须重建 —— 宁可多建，不能显示旧数据。 */

  /** 单条节点的尾部指纹：kind / seq / time + 文本总长（流式回复变长时长度会跟着变）。 */
  function nodeTailSig(n) {
    if (!n || typeof n !== 'object') return '';
    let textLen = 0;
    if (Array.isArray(n.blocks)) {
      for (let i = 0; i < n.blocks.length; i += 1) {
        const b = n.blocks[i];
        if (b && typeof b.text === 'string') textLen += b.text.length;
      }
    }
    if (typeof n.content === 'string') textLen += n.content.length;
    return String(n.kind || '') + ':' + (n.seq == null ? '' : n.seq) + ':'
      + (n.time == null ? '' : n.time) + ':' + String(n.name || '') + ':' + textLen;
  }

  /** outlines 指纹：只数键数会漏（子代理轨迹是「同一个键、内容变长」），所以带上每个键的条数。 */
  function outlineSignature(map) {
    if (!map || typeof map !== 'object') return '';
    const keys = Object.keys(map).sort();
    let sig = '';
    for (let i = 0; i < keys.length; i += 1) {
      const v = map[keys[i]];
      const nodes = v && Array.isArray(v.nodes) ? v.nodes.length : 0;
      const entries = v && Array.isArray(v.entries) ? v.entries.length : 0;
      sig += keys[i] + ':' + nodes + ':' + entries + '|';
    }
    return sig;
  }

  /** 工具条调用指纹：patch 会原地改 ok / detail（条数不变），所以必须带上这两个字段。 */
  function callsSignature(list) {
    if (!Array.isArray(list) || !list.length) return '';
    let sig = '';
    for (let i = 0; i < list.length; i += 1) {
      const c = list[i] || {};
      const detail = c.detail == null ? '' : String(c.detail);
      sig += (c.id || '') + ':' + (c.ok === false ? 0 : 1) + ':' + detail.length + '|';
    }
    return sig;
  }

  function baseName(p) {
    const s = String(p == null ? '' : p);
    const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return i >= 0 ? s.slice(i + 1) : s;
  }

  // 任何外部 JSON.parse 都必须兜住：argsRaw 可能半截、可能不是 JSON
  function safeParse(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    try {
      const v = JSON.parse(raw);
      return v && typeof v === 'object' ? v : null;
    } catch (err) {
      return null;
    }
  }

  function toolNameOf(ev) {
    if (!ev || typeof ev !== 'object') return '';
    if (typeof ev.name === 'string' && ev.name) return ev.name;
    if (ev.call && typeof ev.call.name === 'string' && ev.call.name) return ev.call.name;
    return '';
  }

  function rawArgsText(ev) {
    if (!ev || typeof ev !== 'object') return '';
    if (typeof ev.argsRaw === 'string') return ev.argsRaw;
    if (ev.call && typeof ev.call.argsRaw === 'string') return ev.call.argsRaw;
    if (ev.args && typeof ev.args === 'object') {
      try {
        return JSON.stringify(ev.args);
      } catch (err) {
        return '';
      }
    }
    return '';
  }

  /** 派发参数里的任务原文（brief / prompt / description / task 都认）。 */
  function briefOfSource(ev) {
    const args = parsedArgs(ev) || {};
    const raw = (typeof args.brief === 'string' && args.brief)
      || (typeof args.prompt === 'string' && args.prompt)
      || (typeof args.description === 'string' && args.description)
      || (typeof args.task === 'string' && args.task)
      || '';
    return oneLine(raw, 200);
  }

  /**
   * 取工具参数。
   * 注意：真实 Chat 节点里的 `node.args` 是惰性 PartialArguments 视图（只有 field()/text()），
   * 直接读 `.command`/`.prompt` 全是 undefined —— 所以必须优先解析 argsRaw 那段 JSON，
   * 否则 git push / git commit / 派发 brief 在真实会话里全都识别不到。
   */
  function parsedArgs(ev) {
    if (!ev) return null;
    const parsed = safeParse(rawArgsText(ev));
    if (parsed) return parsed;
    if (ev.args && typeof ev.args === 'object') {
      try {
        if (Object.keys(ev.args).length) return ev.args;
      } catch (err) { /* 视图对象读不到键就算了 */ }
    }
    return null;
  }

  function commandOf(ev) {
    const args = parsedArgs(ev);
    if (args && typeof args.command === 'string') return args.command;
    return '';
  }

  function hasText(node) {
    if (!node || !Array.isArray(node.blocks)) return false;
    for (let i = 0; i < node.blocks.length; i += 1) {
      const b = node.blocks[i];
      if (b && b.kind === 'text' && typeof b.text === 'string' && b.text.trim()) return true;
    }
    return false;
  }

  function assistantText(node) {
    if (!node || !Array.isArray(node.blocks)) return '';
    const parts = [];
    for (let i = 0; i < node.blocks.length; i += 1) {
      const b = node.blocks[i];
      if (b && b.kind === 'text' && typeof b.text === 'string') parts.push(b.text);
    }
    return parts.join(' ');
  }

  function contentText(node) {
    if (!node) return '';
    if (typeof node.content === 'string') return node.content;
    if (Array.isArray(node.content)) {
      return node.content
        .map(function (c) {
          if (typeof c === 'string') return c;
          if (c && typeof c.text === 'string') return c.text;
          if (c && typeof c.content === 'string') return c.content;
          return '';
        })
        .join(' ');
    }
    if (Array.isArray(node.blocks)) return assistantText(node);
    return '';
  }

  function isLaunchName(name) {
    if (!name) return false;
    if (LAUNCH_NAMES.has(name)) return true;
    return name.indexOf('subagent') === 0;
  }

  /* ===== 分类：glyph 表（用户口述优先） ===== */
  function classify(node, ctx) {
    ctx = ctx || {};
    if (!node || typeof node !== 'object') return 'tool';
    const kind = node.kind;
    const name = toolNameOf(node);
    const command = commandOf(node);

    // 非工具节点先按 kind 判
    if (kind === 'turn-error') return 'error';
    if (kind === 'model-retry') return 'retry';
    if (kind === 'compaction') return 'wait';
    if (kind === 'command') return 'xref';
    if (kind === 'user') return 'start';
    if (kind === 'assistant') {
      // 只有 reasoning / tool-call 的 assistant 步不算独立事件（结果行承载）
      if (!hasText(node)) return 'tool';
      return ctx.lastOfTurn === true ? 'push' : 'tool';
    }

    const isError = node.isError === true;
    const isTest = TEST_RE.test(command) || TEST_RE.test(name);
    // 测试失败必须仍归 test（渲染成红 ✕），否则「失败」信号会被 error 盖掉
    if (isTest) return 'test';
    if (isError) return 'error';
    if (REVIEW_NAMES.has(name)) return 'review';
    for (let i = 0; i < REVIEW_HINTS.length; i += 1) {
      if (name.indexOf(REVIEW_HINTS[i]) >= 0) return 'review';
    }
    // office_ 在「提交」与「产物」两行都出现，按规格表格顺序取「提交」
    if (COMMIT_NAMES.has(name) || name.indexOf('office_') === 0 || COMMIT_RE.test(command)) return 'commit';
    if (PUSH_NAMES.has(name) || PUSH_RE.test(command)) return 'push';
    if (ARTIFACT_NAMES.has(name)) return 'artifact';
    if (WAIT_NAMES.has(name)) return 'wait';
    if (XREF_NAMES.has(name)) return 'xref';
    if (HANDOFF_NAMES.has(name)) return 'handoff';
    return 'tool';
  }

  /* ===== 标题 / 摘要 ===== */
  function summarize(name, ev) {
    const args = parsedArgs(ev) || {};
    const command = commandOf(ev);
    let what = '';
    if (command) what = command;
    else if (typeof args.path === 'string') what = args.path;
    else if (typeof args.file_path === 'string') what = args.file_path;
    else if (typeof args.pattern === 'string') what = args.pattern;
    else if (typeof args.query === 'string') what = args.query;
    else if (typeof args.url === 'string') what = args.url;
    else if (typeof args.title === 'string') what = args.title;
    else if (typeof args.subject === 'string') what = args.subject;
    else if (typeof args.text === 'string') what = args.text;
    else if (typeof args.description === 'string') what = args.description;
    else if (typeof args.agent === 'string') what = args.agent;
    else if (typeof args.name === 'string') what = args.name;

    let title;
    if (command) {
      if (GIT_PUSH_RE.test(command)) title = 'git push';
      else if (COMMIT_RE.test(command)) title = 'git commit';
      else {
        const m = TEST_RE.exec(command);
        if (m) title = name + ' ' + String(m[0]).toLowerCase().replace(/\s+/g, ' ');
        else title = name + ' ' + oneLine(command, 56);
      }
    } else {
      title = what ? name + ' ' + oneLine(baseName(what), 56) : name;
    }
    const detailSource = command || rawArgsText(ev) || what;
    return { title: oneLine(title, 90), detail: oneLine(detailSource, 160) };
  }

  /* ===== 泳道几何 ===== */
  /** 毫秒 → 「2m14s」；用于合并行上的耗时。 */
  function fmtDuration(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '—';
    const total = Math.round(ms / 1000);
    if (total < 60) return total + 's';
    const m = Math.floor(total / 60);
    const s = total % 60;
    if (m < 60) return m + 'm' + (s ? s + 's' : '');
    return Math.floor(m / 60) + 'h' + (m % 60) + 'm';
  }

  /** 毫秒 → 人话耗时（回合耗时用）：zh「14 秒 / 19 分钟 / 2.8 小时」，en「14s / 19m / 2.8h」。
   * 非数字 / 负数 / null / NaN / 0 一律空串 —— 0 毫秒不是「瞬时完成」，是「没测到」，
   * 调用方据此整条不显示（与 formatTokens 对 0 的口径一致）。
   * 注意与上面的 fmtDuration 区分：那个给「合并行」用，格式是 2m14s，被既有断言钉死了。 */
  function formatDuration(ms, lang) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return '';
    const en = lang === 'en';
    const sec = ms / 1000;
    let value;
    let unit;
    if (sec < 60) {
      value = String(Math.max(1, Math.round(sec))); // 400ms 也说「1 秒」，绝不显示 0 秒
      unit = en ? 's' : ' 秒';
    } else if (sec < 3600) {
      value = String(Math.max(1, Math.round(sec / 60)));
      unit = en ? 'm' : ' 分钟';
    } else {
      // 一位小数；整数小时不带 .0（「2 小时」不是「2.0 小时」）
      value = String(Math.round((sec / 3600) * 10) / 10).replace(/\.0$/, '');
      unit = en ? 'h' : ' 小时';
    }
    return value + unit;
  }

  function laneX(i) {
    return LANE_X0 + i * LANE_W;
  }

  function rowY(i) {
    return i * ROW_H + ROW_H / 2;
  }

  /* ===== 折叠算法 ===== */
  function childLabel(launch, entry, k, langKey) {
    // 工具参数里的 name 就是模型给这个子代理起的名字，比按顺序对 catalog 更可靠
    if (launch && typeof launch.argsName === 'string' && launch.argsName) return launch.argsName;
    if (entry) {
      const named = entry.name || entry.label;
      if (typeof named === 'string' && named) return named;
    }
    const args = parsedArgs(launch && launch.source);
    if (args && typeof args.name === 'string' && args.name) return args.name;
    if (args && typeof args.label === 'string' && args.label) return args.label;
    return t(langKey === 'en' ? 'en' : 'zh', 'rowSubagentIndex', { index: k + 1 });
  }

  /* 第 7 个参数是可选的「预算覆盖」：重会话传 { maxRows: HEAVY_MAX_ROWS } 降档。
   * 不传就是 MAX_ROWS —— 老调用点与「PASS 7/7」里的截断用例语义完全不变。 */
  function buildRelayTree(nodes, runningCalls, catalog, outlines, localCalls, lang, options) {
    // 行标题/详情也跟语言走：只认 'en'，其余一律按中文（保持既有默认行为）
    const langKey = lang === 'en' ? 'en' : 'zh';
    const tr = function (key, vars) { return t(langKey, key, vars); };
    const rowCap = options && typeof options === 'object'
      && typeof options.maxRows === 'number' && isFinite(options.maxRows) && options.maxRows > 0
      ? Math.floor(options.maxRows) : MAX_ROWS;
    const nodeList = Array.isArray(nodes) ? nodes : EMPTY;
    const runList = Array.isArray(runningCalls) ? runningCalls : EMPTY;
    const outlineMap = outlines && typeof outlines === 'object' ? outlines : null;
    const callList = Array.isArray(localCalls) ? localCalls : EMPTY;
    const catalogList = (Array.isArray(catalog) ? catalog : EMPTY).filter(function (e) {
      return e && typeof e === 'object' && e.mode !== 'external';
    });

    // 已经有结果行的 callId：runningCalls 里若还残留同一次调用，不能重复画一条泳道/一行
    const finishedCallIds = new Set();
    nodeList.forEach(function (n) {
      if (n && n.kind === 'tool-result' && n.callId) finishedCallIds.add(n.callId);
    });

    /* callId → 发出它的那个助手步（turn:step）。
     * 同一助手步里的多个 tool-call 是并行派发，视觉上应该从同一个节点呈扇形分叉。 */
    const stepOfCall = Object.create(null);
    nodeList.forEach(function (n) {
      if (!n || n.kind !== 'assistant' || !Array.isArray(n.blocks)) return;
      const anchor = String(num(n.turn, 0)) + ':' + String(num(n.step, 0));
      n.blocks.forEach(function (b) {
        if (b && b.kind === 'tool-call' && b.callId) stepOfCall[b.callId] = anchor;
      });
    });

    // 一轮里最后一条含文本的 assistant = 交付点（push）
    const lastAssistantSeq = new Map();
    nodeList.forEach(function (n, i) {
      if (!n || n.kind !== 'assistant' || !hasText(n)) return;
      const key = n.turn == null ? 's' + i : 't' + n.turn;
      const seq = num(n.seq, i);
      const prev = lastAssistantSeq.get(key);
      if (prev == null || seq >= prev) lastAssistantSeq.set(key, seq);
    });
    const isLastAssistant = function (n, i) {
      if (!n || n.kind !== 'assistant' || !hasText(n)) return false;
      const key = n.turn == null ? 's' + i : 't' + n.turn;
      return lastAssistantSeq.get(key) === num(n.seq, i);
    };

    /* ---- 1) 收集「开子代理」事件，按发生时间分配泳道 ---- */
    const launches = [];
    nodeList.forEach(function (n, i) {
      if (!n || n.kind !== 'tool-result' || !isLaunchName(toolNameOf(n))) return;
      const time = num(n.time, 0);
      const hasCallTime = typeof n.callTime === 'number' && isFinite(n.callTime);
      launches.push({
        source: n,
        name: toolNameOf(n),
        callId: n.callId || 'call-' + i,
        sortTime: hasCallTime ? n.callTime : time,
        endTime: time,
        seq: num(n.seq, i),
        hasResult: true,
        lane: null,
        label: '',
        forkDraft: null,
        startDraft: null,
        mergeDraft: null,
      });
    });
    runList.forEach(function (c, i) {
      if (!c || !isLaunchName(toolNameOf(c))) return;
      if (c.callId && finishedCallIds.has(c.callId)) return;
      launches.push({
        source: c,
        name: toolNameOf(c),
        callId: c.callId || 'running-' + i,
        sortTime: num(c.time, 0),
        endTime: Infinity,
        seq: nodeList.length + i,
        hasResult: false,
        lane: null,
        label: '',
        forkDraft: null,
        startDraft: null,
        mergeDraft: null,
      });
    });
    launches.sort(function (a, b) {
      return a.sortTime - b.sortTime || a.seq - b.seq;
    });

    // 先判定成败与参数名，再决定哪些派发真的开了分支
    launches.forEach(function (L) {
      L.isError = Boolean(L.source && L.source.isError === true);
      const a = parsedArgs(L.source);
      L.argsName = a && typeof a.name === 'string' && a.name ? a.name
        : (a && typeof a.label === 'string' && a.label ? a.label : '');
      // 「同一个节点派发多个子代理」的锚点 = 发出这批 tool-call 的那个助手步
      L.anchor = (L.callId && stepOfCall[L.callId]) || '';
    });

    /* 失败的派发不会产生子会话：不能给它开泳道，否则后面所有泳道标签整体错位一位。
     * 它仍然作为主泳道上的普通（错误）行出现。 */
    const branches = launches.filter(function (L) { return !L.isError; });

    const lanes = [{
      index: 0,
      id: 'main',
      label: tr('rowMainLane'),
      color: LANE_COLORS[0],
      parentLane: -1,
      startRowId: null,
      endRowId: null,
      active: false,
      forkRowId: null,
      lastRowId: null,
      startTime: -Infinity,
      endTime: Infinity,
    }];
    const launchBySource = new Map();
    const launchByCallId = new Map();
    const forkByAnchor = Object.create(null); // 锚点 → 共用的扇出节点

    /* catalog 与 branches 的配对（v1.110.2）：**先按 id 认人，再退回位置**。
     * 旧写法一律 catalogList[k] —— 失败派发不占泳道，但它可能占掉 catalog 的一个位置；
     * 少一条/多一条也会整体错位，于是泳道 id 指向**另一个子代理**，
     * 它自己的轨迹就被静默丢弃（长会话、多轮派发几乎必发）。
     * 位置配对只作为兜底：能按 id 认出来的时候绝不猜。 */
    const catalogByName = Object.create(null);
    catalogList.forEach(function (e) {
      if (!e || typeof e !== 'object') return;
      const key = e.name || e.label;
      if (typeof key === 'string' && key && !catalogByName[key]) catalogByName[key] = e;
    });
    branches.forEach(function (L, k) {
      /* 认人优先用**名字**：派发参数里的 name 就是模型给这个子代理起的名字
       * （catalog 条目也带同名），它不会因为 catalog 多一条/少一条而漂移。
       * 名字对不上（老数据没起名、或名字重复）才退回位置 —— 位置是最后手段，不是首选。 */
      const byName = (typeof L.argsName === 'string' && L.argsName
        && catalogByName[L.argsName]) || null;
      const entry = byName || catalogList[k] || null;
      const laneIndex = lanes.length;
      L.laneIndex = laneIndex;
      L.label = childLabel(L, entry, k, langKey);
      const lane = {
        index: laneIndex,
        // id 优先 catalog 的 childSessionId，否则用 callId
        id: (entry && (entry.childSessionId || entry.id)) || L.callId,
        label: L.label,
        // 新泳道从第 2 个颜色开始，主会话固定蓝
        color: LANE_COLORS[laneIndex % LANE_COLORS.length],
        parentLane: 0,
        startRowId: null,
        endRowId: null,
        active: !L.hasResult,
        forkRowId: null,
        lastRowId: null,
        startTime: L.sortTime,
        endTime: L.hasResult ? L.endTime : Infinity,
      };
      lanes.push(lane);
      L.lane = lane;
      launchBySource.set(L.source, L);
      launchByCallId.set(L.callId, L);
    });

    /* ---- 2) 生成行草稿 ---- */
    const drafts = [];
    function add(draft) {
      draft.__i = drafts.length;
      drafts.push(draft);
    }

    function baseOf(seq, sortTime) {
      return {
        seq: seq,
        sortTime: sortTime,
        order: 0,
        lane: 0,
        glyph: 'tool',
        title: '',
        detail: '',
        name: '',
        isError: false,
        running: false,
        callId: '',
        __argsRaw: '',
        __i: 0,
      };
    }

    nodeList.forEach(function (node, i) {
      if (!node || typeof node !== 'object') return;
      const seq = num(node.seq, i);
      const time = num(node.time, 0);
      const kind = node.kind;
      const base = baseOf(seq, time);
      base.callId = node.callId || '';
      base.__argsRaw = rawArgsText(node);

      if (kind === 'tool-result') {
        const L = launchBySource.get(node);
        if (L) {
          /* 开子代理：父节点行(fork) + 子泳道起点行(start) + 合流行(merge)
           * 同一助手步里并发派发多个子代理时（parallel tool calls），共用一个扇出节点：
           * 一个节点挂 N 条曲线，而不是 N 个几乎重合的节点。 */
          const anchorKey = L.anchor || '';
          const shared = anchorKey ? forkByAnchor[anchorKey] : null;
          let fork = shared || null;
          if (!fork) {
            fork = baseOf(seq, L.sortTime);
            fork.order = 0;
            fork.lane = 0;
            fork.glyph = L.name === 'team_dispatch' ? 'handoff' : 'fork';
            const subPrefix = tr('rowSubagentPrefix');
            fork.title = L.label.indexOf(subPrefix) === 0 ? L.label : tr('rowSubagent', { label: L.label });
            fork.detail = oneLine(base.__argsRaw, 160) || tr('rowSpawn');
            fork.name = L.name;
            fork.callId = L.callId;
            fork.__children = [{ label: L.label, brief: briefOfSource(L.source), callId: L.callId }];
            add(fork);
            if (anchorKey) forkByAnchor[anchorKey] = fork;
          } else {
            fork.__children.push({ label: L.label, brief: briefOfSource(L.source), callId: L.callId });
            fork.__fanout = true;
          }
          L.forkDraft = fork;

          const start = baseOf(seq, L.sortTime);
          start.order = 1;
          start.lane = L.laneIndex;
          start.glyph = 'start';
          start.title = L.label;
          start.detail = tr('rowSpawn');
          start.name = L.name;
          start.callId = L.callId;
          add(start);

          /* 子代理「被派了什么 / 回来交付了什么」：这两条直接来自父会话自己的日志
           * （派发参数里的 prompt + 工具结果文本），所以永远拿得到，不依赖子会话是否还活着。 */
          const brief = briefOfSource(L.source);
          if (brief) {
            const task = baseOf(seq + 0.1, L.sortTime + 1);
            task.order = 1.2;
            task.lane = L.laneIndex;
            task.glyph = 'handoff';
            task.title = tr('rowTask', { text: oneLine(brief, 46) });
            task.detail = brief;
            task.name = 'subagent-task';
            task.callId = L.callId;
            task.__fromParent = true; // 子会话细节可用时这一条会被更细的「任务 第 N 轮」替换
            add(task);
          }
          const returned = oneLine(contentText(node), 200);
          if (returned) {
            const ret = baseOf(seq + 0.2, Math.max(L.sortTime + 2, time - 1));
            ret.order = 1.8;
            ret.lane = L.laneIndex;
            ret.glyph = 'commit';
            ret.title = tr('rowResult', { text: oneLine(returned, 46) });
            ret.detail = returned;
            ret.name = 'subagent-output';
            ret.callId = L.callId;
            ret.isError = node.isError === true;
            add(ret);
          }

          const merge = baseOf(seq, time);
          merge.order = 2;
          merge.lane = 0;
          merge.glyph = 'merge';
          // 耗时只在拿到真实 callTime 时才有意义（窗口裁掉调用头时两者相等，别显示 0s）
          const elapsed = L.endTime - L.sortTime;
          merge.title = tr('rowMerge', { label: L.label }) + (elapsed >= 1000 ? ' · ' + fmtDuration(elapsed) : '');
          merge.detail = oneLine(base.__argsRaw, 160) || tr('rowSubagentDone');
          merge.name = L.name;
          merge.callId = L.callId;
          add(merge);

          L.forkDraft = fork;
          L.startDraft = start;
          L.mergeDraft = merge;
          return;
        }
        const name = toolNameOf(node);
        const info = summarize(name, node);
        const row = base;
        row.lane = 0;
        row.glyph = classify(node, { lastOfTurn: false });
        row.title = info.title;
        row.detail = info.detail;
        row.name = name;
        row.isError = node.isError === true;
        add(row);
        return;
      }

      if (kind === 'user') {
        const row = base;
        row.glyph = 'start';
        row.title = tr('rowStartTurn');
        row.detail = oneLine(contentText(node), 160);
        add(row);
        return;
      }

      if (kind === 'steering' || kind === 'context') {
        const row = base;
        row.glyph = 'xref';
        row.title = kind === 'steering' ? tr('rowSteering') : tr('rowContext');
        row.detail = oneLine(contentText(node), 160);
        add(row);
        return;
      }

      if (kind === 'assistant') {
        // 纯 tool-call 步不单独立行：对应工具的结果行已承载这次调用
        if (!hasText(node)) return;
        const text = assistantText(node);
        const last = isLastAssistant(node, i);
        const row = base;
        row.glyph = last ? 'push' : 'tool';
        row.title = last
          ? tr('rowDeliver', { text: oneLine(text, 42) })
          : tr('rowReply', { text: oneLine(text, 42) });
        row.detail = oneLine(text, 160);
        add(row);
        return;
      }

      if (kind === 'model-retry') {
        const row = base;
        row.glyph = 'retry';
        row.title = tr('rowRetry') + (node.attempt ? ' #' + node.attempt : '');
        row.detail = oneLine(node.reason || node.code || node.message || tr('rowModelRetry'), 160);
        add(row);
        return;
      }

      if (kind === 'turn-error') {
        const row = base;
        row.glyph = 'error';
        row.isError = true;
        row.title = tr('rowError') + (node.code ? ' ' + node.code : '');
        row.detail = oneLine(node.message || node.code || tr('rowTurnFailed'), 160);
        add(row);
        return;
      }

      if (kind === 'compaction') {
        const row = base;
        /* 分类**不改**（仍是 wait 灰圈）：改了会牵动光束与图例。
         * 改的只是这一行的文本 —— 新 Host 会带 tokens / rangeStart / rangeEnd / turn，
         * 老 Host（v1.5.1）一个都不带：那种数据下这套分支必须产出和以前**一模一样**的
         * title/detail（否则「向后兼容」就成空话了）。 */
        row.glyph = 'wait';
        const tokens = num(node.tokens, 0);
        const tokenText = tokens > 0 ? formatTokens(tokens, langKey) : '';
        row.title = tokenText ? tr('rowCompactTokens', { tokens: tokenText }) : tr('rowCompact');
        const rangeText = compactRangeText(node, langKey);
        const reasonText = oneLine(node.reason || node.message || '', 160);
        row.detail = rangeText
          ? (reasonText ? rangeText + ' · ' + reasonText : rangeText)
          : (reasonText || tr('rowCompactDetail'));
        // 打标记：截断之后要数「当前窗口里还剩几次压缩」（tree.compactions，给 historyHint 用）
        row.__compaction = true;
        // 只记**能显示出来**的代价：0 / 缺省 / 非数字都按 0 算，不污染底部合计
        row.__compactTokens = tokenText ? tokens : 0;
        add(row);
        return;
      }

      if (kind === 'turn-end') {
        /* 每个 turn 收尾都会有一条 completed —— 每条都落成行就是噪声（一屏全是它），只留异常收尾。
         * interrupted / aborted 复用错误行：glyph + isError 双打，错误导航（navRows 取并集）
         * 于是能直接跳到「这一轮是在哪被打断的」。 */
        const endReason = typeof node.reason === 'string' ? node.reason : '';
        /* 除了 interrupted / aborted，真实数据里还有 reason:'error'（本机实测 3 条），
         * 早期只判前两者会把它**静默丢掉** —— 错误被吞掉正是这插件一直要防的事。
         * 回合耗时（Host 配对 turn/start 后给的新键）：配对不到时**这个键根本不存在**，
         * 不是 0 也不是 null。所以只看「有没有正数」，绝不把缺省当 0 秒。 */
        const durMs = num(node.durationMs, 0);
        const durText = durMs > 0 ? formatDuration(durMs, langKey) : '';
        const isAbnormal = endReason === 'interrupted' || endReason === 'aborted' || endReason === 'error';
        if (!isAbnormal) {
          /* completed 收尾：老 Host 没有 durationMs → 照旧不落行（一屏全是噪声，行为一个字不变）。
           * 新 Host 带耗时才有信息量：落一条「第 N 轮 · 耗时 X」当作回合分隔行 ——
           * 底部「最慢一轮」点过来要落在这一行上，所以它必须是真实存在的一行。 */
          if (!durText) return;
          const sep = base;
          sep.glyph = 'start';
          sep.name = 'turn-end';
          sep.title = node.turn == null
            ? durText
            : tr('turnDurationRow', { turn: node.turn, duration: durText });
          sep.detail = '';
          add(sep);
          return;
        }
        const row = base;
        row.glyph = 'error';
        row.isError = true;
        row.name = 'turn-end';
        row.title = (endReason === 'aborted' ? tr('rowTurnAborted')
          : (endReason === 'error' ? tr('rowTurnErrored') : tr('rowTurnInterrupted')))
          + (durText ? tr('turnDurationSuffix', { duration: durText }) : '');
        row.detail = oneLine(node.message || '', 160);
        add(row);
        return;
      }

      if (kind === 'command') {
        const row = base;
        row.glyph = 'xref';
        row.title = tr('rowCommand', { text: oneLine(node.command || node.name || '', 40) });
        row.detail = oneLine(node.command || node.message || '', 160);
        add(row);
        return;
      }

      // turn-max-tokens / unknown 是真 kind，给一行小圆点；其它来历不明的对象直接丢掉
      if (kind !== 'turn-max-tokens' && kind !== 'unknown') return;
      const row = base;
      row.glyph = 'tool';
      row.title = kind === 'turn-max-tokens' ? tr('rowMaxTokens') : tr('rowUnknown');
      row.detail = oneLine(node.message || '', 160);
      add(row);
    });

    /* ---- 3) 在飞工具调用 ---- */
    runList.forEach(function (call, i) {
      if (!call || typeof call !== 'object') return;
      if (call.callId && finishedCallIds.has(call.callId)) return; // 结果行已在，别重复
      const L = launchBySource.get(call);
      const time = num(call.time, 0);
      if (L) {
        /* 在飞的派发也要并入同一个扇出节点：一批里 2 个已完工 + 1 个在跑时，
         * 不能显示「并行派发 2 个」再加一个孤立的「子代理」节点。
         * seq 用 nodeList.length + i（排在同刻真实事件之后），不用 runList 下标，
         * 否则它会排到扇出节点上方、等完工后再跳变。 */
        const forkSeq = nodeList.length + i;
        const anchorKey = L.anchor || '';
        const shared = anchorKey ? forkByAnchor[anchorKey] : null;
        let fork = shared || null;
        if (!fork) {
          fork = baseOf(forkSeq, L.sortTime);
          fork.order = 0;
          fork.lane = 0;
          fork.glyph = L.name === 'team_dispatch' ? 'handoff' : 'fork';
          const subPrefix = tr('rowSubagentPrefix');
          fork.title = L.label.indexOf(subPrefix) === 0 ? L.label : tr('rowSubagent', { label: L.label });
          fork.detail = oneLine(rawArgsText(call), 160) || tr('rowSpawn');
          fork.name = L.name;
          fork.running = true;
          fork.callId = L.callId;
          fork.__children = [{ label: L.label, brief: briefOfSource(call), callId: L.callId }];
          add(fork);
          if (anchorKey) forkByAnchor[anchorKey] = fork;
        } else {
          fork.__children.push({ label: L.label, brief: briefOfSource(call), callId: L.callId });
          fork.running = true;
        }
        L.forkDraft = fork;

        const start = baseOf(forkSeq, L.sortTime);
        start.order = 1;
        start.lane = L.laneIndex;
        start.glyph = 'start';
        start.title = L.label;
        start.detail = tr('rowSpawn');
        start.name = L.name;
        start.running = true;
        start.callId = L.callId;
        add(start);

        const brief = briefOfSource(call);
        if (brief) {
          const task = baseOf(forkSeq, L.sortTime + 1);
          task.order = 1.2;
          task.lane = L.laneIndex;
          task.glyph = 'handoff';
          task.title = tr('rowTask', { text: oneLine(brief, 46) });
          task.detail = brief;
          task.name = 'subagent-task';
          task.callId = L.callId;
          task.running = true;
          task.__fromParent = true;
          add(task);
        }
        L.startDraft = start;
        return;
      }
      const name = toolNameOf(call);
      const info = summarize(name, call);
      const row = baseOf(i, time);
      row.lane = 0;
      row.glyph = classify(call, {});
      row.title = info.title;
      row.detail = info.detail;
      row.name = name;
      row.running = true;
      row.callId = call.callId || '';
      add(row);
    });

    /* ---- 3.5) 本机「调用工具条」事件（来自上方图标的一次点击） ---- */
    callList.forEach(function (c, i) {
      if (!c || typeof c !== 'object') return;
      const row = baseOf(-100 - i, num(c.time, Date.now()));
      row.lane = 0;
      row.glyph = 'app';
      const appLabel = (c.label || c.appId || tr('rowAppTool')) + (c.projectLabel ? ' · ' + c.projectLabel : '');
      row.title = tr('rowLaunch', { label: appLabel });
      row.detail = c.detail || (c.ok === false ? tr('rowLaunchFailed') : tr('rowLaunched'));
      row.name = 'launch:' + (c.appId || '') + (c.projectId ? ':' + c.projectId : '');
      row.callId = c.id || '';
      row.isError = c.ok === false;
      row.appColor = c.color || '';
      row.appGlyph = c.glyph || '';
      add(row);
    });

    /* ---- 4) 排序：sortTime → seq → 内部次序 → 原始顺序（稳定） ---- */
    // 扇出节点收口：同一个助手步并发派发的 N 个子代理写成一个节点
    Object.keys(forkByAnchor).forEach(function (key) {
      const f = forkByAnchor[key];
      if (!f || !f.__children || f.__children.length < 2) return;
      const names = f.__children.map(function (c) { return c.label; }).join(' + ');
      f.title = tr('rowParallel', { count: f.__children.length });
      f.detail = names + (f.__children[0].brief ? ' ｜ ' + f.__children[0].brief : '');
      // 扇出节点属于每个子代理那一组：截断时按组保留，它必须跟任一子代理一起被保住
      f.__groupCallIds = f.__children.map(function (c) { return c.callId; });
      f.__fanout = true;
    });
    const sortDrafts = function () {
      drafts.sort(function (a, b) {
        return a.sortTime - b.sortTime || a.seq - b.seq || a.order - b.order || a.__i - b.__i;
      });
    };
    sortDrafts();

    /* ---- 4.5) 子代理自己做了什么 ----
     * 两条来源：① 子会话的 Chat 节点（真实工具调用 + 回复，带真实时间戳，最优）
     *          ② 子会话的 turnOutline（每轮任务/产出，时间未知，按 fork→merge 均分）
     * 都只往它自己的泳道上放行，绝不改主泳道。 ---- */
    if (outlineMap) {
      let outlineSeq = -1; // 占位 seq（只参与同 sortTime 的排序）
      lanes.forEach(function (lane) {
        if (lane.index === 0) return;
        const info = outlineMap[lane.id];
        if (!info) return;

        // ① 子会话的真实事件
        const childNodes = Array.isArray(info.nodes) ? info.nodes : null;
        if (childNodes) {
          let count = 0;
          /* v1.110.2：从**尾部**取 60 条，而不是从头部。
           * Chat 节点按时间升序，旧写法 count>=60 从 0 数 ⇒ 保留最老的 60 条，
           * 子代理跑到 100 步时，用户看到的是前 60 步，**最后 40 步和最终交付全被切掉**。
           * 与全树截断（只保留最后 N 行）同口径：最新的一定在。
           * slice 而不是倒序 forEach：保持原有 add 顺序（时间升序），只在起点处截。 */
          const CHILD_ROW_CAP = 60;
          const childStart = Math.max(0, childNodes.length - CHILD_ROW_CAP);
          for (let ni = childStart; ni < childNodes.length; ni += 1) {
            const n = childNodes[ni];
            if (!n || typeof n !== 'object') continue;
            const t = num(n.time, NaN);
            if (!isFinite(t)) continue;
            if (n.kind === 'tool-result') {
              const name = toolNameOf(n);
              /* v1.110.2：孙代理**不再整条丢弃**。旧写法 `return` 连这一行一起丢，
               * 于是「子代理又派了子代理」在图上完全看不见。这里只表示「不展开成嵌套泳道」，
               * 行本身照常显示（名字就是它调用的工具名）。 */
              const info2 = summarize(name, n);
              const row = baseOf(outlineSeq -= 1, t);
              row.order = 1;
              row.lane = lane.index;
              row.glyph = classify(n, { lastOfTurn: false });
              row.title = info2.title;
              row.detail = info2.detail;
              row.name = name;
              row.isError = n.isError === true;
              row.callId = n.callId || '';
              add(row);
              count += 1;
              continue;
            }
            if (n.kind === 'assistant' && hasText(n)) {
              const text = oneLine(assistantText(n), 42);
              if (!text) continue;
              const row = baseOf(outlineSeq -= 1, t);
              row.order = 1;
              row.lane = lane.index;
              row.glyph = 'handoff';
              row.title = tr('rowSay', { text: text });
              row.detail = oneLine(assistantText(n), 160);
              row.name = 'subagent-say';
              add(row);
              count += 1;
            }
            if (count >= CHILD_ROW_CAP) break;
          }
          return;
        }

        // ② 只有 turnOutline 时，按区间铺
        const entries = Array.isArray(info.entries) ? info.entries : EMPTY;
        if (!entries.length) return;
        const t0 = lane.startTime;
        const t1 = lane.endTime === Infinity ? t0 + (entries.length + 1) * 1000 : lane.endTime;
        const span = Math.max(1000, t1 - t0);
        const step = span / (entries.length + 1);
        entries.forEach(function (e, i) {
          const at = t0 + step * (i + 1);
          const turn = e && e.turn != null ? tr('rowTurn', { turn: e.turn }) : '';
          const prompt = e && typeof e.prompt === 'string' ? oneLine(e.prompt, 60) : '';
          const response = e && typeof e.response === 'string' ? oneLine(e.response, 60) : '';
          if (prompt) {
            const ask = baseOf(outlineSeq -= 1, at);
            ask.order = 1;
            ask.lane = lane.index;
            ask.glyph = 'handoff';
            ask.title = tr('rowTask', { text: turn + oneLine(prompt, 34) });
            ask.detail = prompt;
            ask.name = 'subagent-task';
            add(ask);
          }
          if (response) {
            const out = baseOf(outlineSeq -= 1, at + step * 0.35);
            out.order = 1;
            out.lane = lane.index;
            out.glyph = 'commit';
            out.title = tr('rowOutput', { text: turn + oneLine(response, 34) });
            out.detail = response;
            out.name = 'subagent-output';
            add(out);
          }
        });
      });
      // 有更细的子会话轨迹时，去掉父日志那份笼统的「任务」行，避免同一件事写两遍
      for (let di = drafts.length - 1; di >= 0; di -= 1) {
        const d = drafts[di];
        if (d && d.__fromParent && d.name === 'subagent-task') {
          const laneInfo = outlineMap[lanes[d.lane] && lanes[d.lane].id];
          // 只有 turnOutline（逐轮任务+产出）才算「更细」；子会话的工具轨迹不含任务原文，不能顶掉它
          const richer = laneInfo && laneInfo.entries && laneInfo.entries.length;
          if (richer) drafts.splice(di, 1);
        }
      }
      sortDrafts();
    }

    /* ---- 5) 交叉引用：send_message / wait_agent / list_agents 落到相关子泳道 ---- */
    drafts.forEach(function (row) {
      if (row.lane !== 0) return;
      if (row.name !== 'send_message' && row.name !== 'wait_agent' && row.name !== 'list_agents') return;
      const raw = row.__argsRaw || '';
      if (!raw) return;
      let best = null;
      for (let li = 1; li < lanes.length; li += 1) {
        const lane = lanes[li];
        const hit = raw.indexOf(lane.label) >= 0 || (!!lane.id && raw.indexOf(lane.id) >= 0);
        if (!hit) continue;
        if (row.sortTime < lane.startTime) continue;
        if (lane.endTime !== Infinity && row.sortTime > lane.endTime) continue;
        if (!best || lane.startTime > best.startTime) best = lane;
      }
      if (best) {
        row.lane = best.index;
        row.glyph = 'xref';
      }
    });

    /* ---- 6) 连续 ≥3 个只读工具折叠成一行「审查 N 处」 ---- */
    const folded = [];
    let run = [];
    let runLane = -2;
    const flush = function () {
      if (run.length >= 3) {
        const head = run[0];
        const merged = {};
        Object.keys(head).forEach(function (k) { merged[k] = head[k]; });
        merged.glyph = 'review';
        merged.title = tr('rowReview', { count: run.length });
        /* 这一行代表几条事件：N 条原始行被合成 1 行，截断提示要报的是事件数不是行数 */
        merged.__foldedCount = run.length;
        merged.detail = oneLine(run.map(function (r) { return r.title; }).join(' · '), 160);
        folded.push(merged);
      } else {
        run.forEach(function (r) { folded.push(r); });
      }
      run = [];
    };
    drafts.forEach(function (row) {
      const readonly = row.glyph === 'tool' && READ_NAMES.has(row.name) && !row.running;
      if (readonly) {
        if (run.length && row.lane !== runLane) flush();
        runLane = row.lane;
        run.push(row);
        return;
      }
      flush();
      folded.push(row);
    });
    flush();

    /* ---- 7) 截断：只保留最后 rowCap 行（默认 MAX_ROWS，重会话降档为 HEAVY_MAX_ROWS），
     * 但绝不把一次派发（fork→任务→结果→merge）切开 ---- */
    let rows = folded;
    let truncated = 0;
    let hiddenEvents = 0;
    if (rows.length > rowCap) {
      let cut = rows.length - rowCap;
      // 同一 callId 的行属于同一次派发：窗口起点落在组内，就把起点前移到组首
      const groupHead = new Map();
      folded.forEach(function (d, i) {
        const ids = [];
        if (d.callId) ids.push(d.callId);
        // 扇出节点同时属于多个子代理的组：任一子代理被保留，它都得留下
        if (Array.isArray(d.__groupCallIds)) {
          d.__groupCallIds.forEach(function (id) { if (id) ids.push(id); });
        }
        ids.forEach(function (id) { if (!groupHead.has(id)) groupHead.set(id, i); });
      });
      let moved = true;
      while (moved && cut > 0) {
        moved = false;
        for (let i = cut; i < folded.length; i += 1) {
          const head = groupHead.get(folded[i].callId);
          if (head != null && head < cut) { cut = head; moved = true; }
        }
      }
      truncated = cut;
      /* 事件数 ≠ 行数：被切掉的前 cut 行里，合并行各代表 run.length 条原始事件
       * （700 个只读工具折成 1 行 → 行数报 1，事件数是 700）。标签承诺「事件」，就得数事件。 */
      hiddenEvents = 0;
      for (let i = 0; i < cut; i += 1) hiddenEvents += (folded[i].__foldedCount || 1);
      rows = folded.slice(cut);
    }

    /* 窗口内（截断后仍留在树上的）压缩次数。压缩前的历史被 DSH 修剪了，结构上拿不到；
     * 这个数字是唯一能如实告诉用户「为什么面板只剩这么点」的证据。 */
    let compactions = 0;
    /* 同一窗口里所有 compaction 切掉的 token 合计：压缩的真实代价一直是不可见的，
     * 面板只数「压缩了几次」却不数「切掉多少」，就没法回答「这个会话为什么压力大」。
     * 只加（行上的）正数 token，老 Host 不带 tokens 时合计恒为 0 → 底部不显示。 */
    let compactTokens = 0;
    /* 压缩节奏要的是「每次压缩发生在第几条」——单次代价（compactTokens）永远看不出加速还是稳定。
     * 只收留在树上的 compaction 行（与 compactions 同一批），乱序交给 compactionRhythm 排序去重。 */
    const compactionMarks = [];
    rows.forEach(function (d) {
      if (!d.__compaction) return;
      compactions += 1;
      const tk = num(d.__compactTokens, 0);
      if (tk > 0) compactTokens += tk;
      const seq = num(d.seq, NaN);
      if (!isFinite(seq)) return;
      compactionMarks.push({ seq: seq, tokens: tk > 0 ? tk : 0 });
    });
    compactionMarks.sort(function (a, b) { return a.seq - b.seq; });
    const compactionSeqs = compactionMarks.map(function (m) { return m.seq; });

    /* ---- 8) 定稿：写 index / id 并把泳道端点接上 ---- */
    rows.forEach(function (d, i) { d.__id = 'r' + i; });
    {
      // lane 端点（fork/start/merge 的 id）
      launches.forEach(function (L) {
        const lane = L.lane;
        if (!lane) return;
        if (L.forkDraft && L.forkDraft.__id) lane.forkRowId = L.forkDraft.__id;
        if (L.startDraft && L.startDraft.__id) lane.startRowId = L.startDraft.__id;
        if (L.mergeDraft && L.mergeDraft.__id) lane.endRowId = L.mergeDraft.__id;
        lane.active = !L.hasResult;
        if (!L.hasResult) lane.endRowId = null;
      });
      const lastByLane = new Map();
      rows.forEach(function (d) {
        if (d.lane > 0) lastByLane.set(d.lane, d.__id);
      });
      lanes.forEach(function (lane) {
        if (lane.index === 0) return;
        lane.lastRowId = lastByLane.get(lane.index) || lane.startRowId || null;
      });
    }

    const out = rows.map(function (d, i) {
      return {
        id: 'r' + i,
        index: i,
        sortTime: d.sortTime,
        seq: d.seq,
        lane: d.lane,
        glyph: d.glyph,
        title: d.title,
        detail: d.detail || '',
        /* 这行代表几条事件（1 = 未折叠；合并行 = 原始 run 长度）。对外用不带下划线的名字，
         * 自测脚本靠它验「折叠行的计数等于原始 run 长度」。 */
        foldedCount: d.__foldedCount || 1,
        name: d.name || '',
        isError: d.isError === true,
        running: d.running === true,
        callId: d.callId || '',
        appColor: d.appColor || '',
        appGlyph: d.appGlyph || '',
      };
    });

    /* ---- 9) seq 缺口 = 「历史被 DSH 修剪过」唯一可观测的证据 ----
     * 为什么不用 compactions：compaction 节点不进 chat store（legacy.nodes 里一条都没有），
     * 真实会话里那个计数永远是 0。但修剪之后窗口内节点的 seq 会从一个大数开始，中间还可能有
     * 空洞 —— 这是客户端真的读得到的。只在真实数据上算；demo 固定成「从头开始」，别让演示
     * 模式弹「历史被压缩」的提示（那是假数据，会教坏人）。 */
    let history = null;
    if (options && options.demo === true) {
      history = nodeList.length ? { firstSeq: 1, lastSeq: nodeList.length, missing: 0 } : null;
    } else {
      const seqs = [];
      nodeList.forEach(function (n) {
        if (!n || typeof n !== 'object') return;
        const s = n.seq;
        if (typeof s === 'number' && isFinite(s)) seqs.push(s);
      });
      if (seqs.length) {
        seqs.sort(function (a, b) { return a - b; });
        let missing = 0;
        for (let i = 1; i < seqs.length; i += 1) {
          const gap = seqs[i] - seqs[i - 1] - 1;
          if (gap > 0) missing += gap;
        }
        history = { firstSeq: seqs[0], lastSeq: seqs[seqs.length - 1], missing: missing };
      }
    }

    /* ---- 10) 泳道耗时条需要的时间跨度（纯新增字段，不动既有的 startTime/endTime） ----
     * startMs/endMs 取「该泳道留在树上的行」的真实时间（sortTime），而不是派发参数里的
     * callTime —— 行可能被截断、子会话可能没铺满，行上的时间才是用户真看到的那一段。 */
    lanes.forEach(function (lane) {
      let lo = Infinity;
      let hi = -Infinity;
      out.forEach(function (row) {
        if (row.lane !== lane.index) return;
        const t = row.sortTime;
        if (typeof t !== 'number' || !isFinite(t)) return;
        if (t < lo) lo = t;
        if (t > hi) hi = t;
      });
      lane.startMs = lo === Infinity ? null : lo;
      lane.endMs = hi === -Infinity ? null : hi;
    });

    /* ---- 11) 窗口内最慢的一轮（纯新增字段，rows / lanes 一律不动）----
     * 只看真的配到 turn/start 的 turn-end（老 Host 没有 durationMs → 一个都不算 → null）。
     * 并列时留先遇到的那条（seq 升序），结果稳定、可复现。 */
    let slowestTurn = null;
    nodeList.forEach(function (n) {
      if (!n || n.kind !== 'turn-end') return;
      const ms = num(n.durationMs, 0);
      if (!(ms > 0)) return;
      if (slowestTurn && ms <= slowestTurn.ms) return;
      slowestTurn = {
        seq: typeof n.seq === 'number' && isFinite(n.seq) ? n.seq : null,
        turn: typeof n.turn === 'number' && isFinite(n.turn) ? n.turn : null,
        ms: ms,
      };
    });

    return {
      rows: out, lanes: lanes, truncated: truncated, hiddenEvents: hiddenEvents,
      compactions: compactions,
      compactTokens: compactTokens, history: history,
      /* 压缩节奏的两个数据源（纯新增键，rows / lanes 结构不动）：
       * compactionSeqs 给算法（升序 seq）；compactionMarks 给火花线（seq + 该次切掉的 tokens）。 */
      compactionSeqs: compactionSeqs, compactionMarks: compactionMarks,
      /* 最慢的一轮：底部那条「最慢一轮：…」与点击跳转都用它；slowestSeq 是同一 seq 的
       * 直取别名（行定位按 seq 找「回合分隔行」），没有数据时两者都是 null。 */
      slowestTurn: slowestTurn, slowestSeq: slowestTurn ? slowestTurn.seq : null,
    };
  }

  /* ===== 「只显示最近 N 个子代理」：显示层后置过滤（纯函数） =====
   * 为什么是后置：buildRelayTree 必须拿全量节点才能把分叉/合流、行归属算对；
   * 过滤只发生在「画什么」这一层 —— 先完整建树，再裁掉不显示的子代理泳道。
   * 主会话泳道（lanes[0]）永远保留，且不占 limit 名额。
   *
   * 选谁：① active === true 优先（还在跑的最重要）；② 其次 endMs 降序（最近才结束的更相关），
   * endMs 为 null 的按 startMs 降序；③ 还相同按原 index 升序（稳定）。
   * 选中的泳道按原 index 升序重编号成 1..N，行上的 lane 下标跟着重映射（行是绝对定位的，
   * 下标不连续会在树里留下等高的空洞）；行自己的 index 也重排成连续值，与搜索过滤同一套语义。
   * 不改入参：返回新的 rows / lanes 数组与新 lane 对象。
   *
   * 边界：lanes 只有主泳道 / 子泳道数 ≤ limit 时原样返回（hiddenLanes: 0）；
   * limit 非正数或不是有限数字时按 RECENT_LANE_LIMIT 处理；rows / lanes 非数组时返回空结构不抛错。
   */
  function recentLanesFilter(rows, lanes, limit) {
    const rowList = Array.isArray(rows) ? rows : EMPTY;
    const laneList = Array.isArray(lanes) ? lanes : EMPTY;
    const empty = { rows: [], lanes: [], hiddenLanes: 0, hiddenRows: 0 };
    if (!laneList.length) return empty;
    const wanted = typeof limit === 'number' && isFinite(limit) && limit > 0
      ? Math.floor(limit) : RECENT_LANE_LIMIT;
    const cap = wanted > 0 ? wanted : RECENT_LANE_LIMIT;
    const subLanes = [];
    for (let i = 1; i < laneList.length; i += 1) {
      const lane = laneList[i];
      if (lane && typeof lane === 'object') subLanes.push({ lane: lane, pos: i });
    }
    // 装得下就不裁：仍然返回新数组/新对象（调用方可以放心往结果上写）
    if (!subLanes.length || subLanes.length <= cap) {
      return {
        rows: rowList.slice(),
        lanes: laneList.map(function (lane) {
          return lane && typeof lane === 'object' ? Object.assign({}, lane) : lane;
        }),
        hiddenLanes: 0,
        hiddenRows: 0,
      };
    }

    const endedAt = function (lane) {
      const v = lane && lane.endMs;
      return typeof v === 'number' && isFinite(v) ? v : null;
    };
    const startedAt = function (lane) {
      const v = lane && lane.startMs;
      return typeof v === 'number' && isFinite(v) ? v : -Infinity;
    };
    const rank = function (a, b) {
      const la = a.lane;
      const lb = b.lane;
      const aActive = la && la.active === true ? 1 : 0;
      const bActive = lb && lb.active === true ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive; // 还在跑的优先
      const aEnd = endedAt(la);
      const bEnd = endedAt(lb);
      if (aEnd !== bEnd) {
        if (aEnd === null) return 1; // 没结束的（理论上已被 active 收走）排后面
        if (bEnd === null) return -1;
        return bEnd - aEnd; // 最近结束的更相关
      }
      const aStart = startedAt(la);
      const bStart = startedAt(lb);
      if (aStart !== bStart) return bStart - aStart;
      return num(la && la.index, a.pos) - num(lb && lb.index, b.pos);
    };

    const picked = subLanes.slice().sort(rank).slice(0, cap);
    // 重编号一律按原 index 升序：泳道从左到右仍然是最早 → 最晚
    picked.sort(function (a, b) {
      return num(a.lane && a.lane.index, a.pos) - num(b.lane && b.lane.index, b.pos);
    });
    const remap = new Map();
    const newLanes = [];
    const main = laneList[0] && typeof laneList[0] === 'object' ? laneList[0] : null;
    remap.set(num(main && main.index, 0), 0);
    newLanes.push(main ? Object.assign({}, main, { index: 0 }) : main);
    picked.forEach(function (item, i) {
      const newIndex = i + 1;
      remap.set(num(item.lane.index, item.pos), newIndex);
      newLanes.push(Object.assign({}, item.lane, { index: newIndex }));
    });

    const newRows = [];
    let hiddenRows = 0;
    rowList.forEach(function (row) {
      if (!row || typeof row !== 'object') { hiddenRows += 1; return; }
      const key = num(row.lane, 0);
      if (!remap.has(key)) { hiddenRows += 1; return; }
      newRows.push(Object.assign({}, row, { lane: remap.get(key), index: newRows.length }));
    });

    return {
      rows: newRows,
      lanes: newLanes,
      hiddenLanes: laneList.length - newLanes.length,
      hiddenRows: hiddenRows,
    };
  }

  /** 最近 N 个子代理视图的提示文案（没有隐藏时返回空串，UI 据此不画那一行）。 */
  function recentSummary(lanes, hiddenLanes, lang) {
    const hidden = num(hiddenLanes, 0);
    if (!(hidden > 0)) return '';
    // 数量用常量而不是 lanes.length：lanes 可能是全量（调用方视角不同），文案不该跟着变
    return t(isLang(lang) ? lang : 'zh', 'recentNote', { limit: RECENT_LANE_LIMIT, hidden: hidden });
  }

  /* ===== 历史被修剪 / 大会话降档提示（纯函数，UI 与自测共用） =====
   * 背景：DSH 在 compaction 时会修剪旧记录，插件只读得到当前窗口。用户看到的是「树怎么只剩
   * 几十个事件」，却没有任何解释 —— 于是以为插件坏了。这里把已知事实如实说出来。
   * 判据按优先级：① 窗口 seq 起手 > 1 或有空洞（真实环境唯一可观测的证据，见 buildRelayTree
   * 的 history）② 节点数过阈值触发降档 ③ 窗口里真有 compaction 行（旧判据，未来仍有效）。
   *
   * 去重分工（同一件事只说一遍）：
   *  · 历史被修剪 / 降档 —— 由本函数的全宽提示条（data-gt="history-hint"）负责；
   *    修扫过时提示条右侧还会挂「加载更早的事件」按钮（data-gt="load-earlier"，复用 loadOlder，
   *    一次点击只翻一页），所以文案里要说明「能往回翻、但不会自动翻」；
   *  · 「已折叠更早的 N 个事件」—— 仍由既有 .gt-trunc 单独渲染，返回 null；重会话降档时
   *    提示条已经说明「行数上限」，UI 侧会隐藏 .gt-trunc（见 showTrunc）；
   *  · 「加载更早的子代理」—— 由既有图例 + 按钮负责（那是真的还能点出来），返回 null。 */
  /* 「历史缺失」分两类，处置完全不同（实测区分出来的）：
   *  · paged  —— firstSeq > 1：更早的记录只是没加载进来，session.loadOlder() 还能往回翻；
   *  · pruned —— 窗口内部有空洞（missing > 0）：那是压缩时被 DSH 剪掉的，翻页也补不回来。
   * 两者同时成立就是 both：先给按钮试一下，试不出来再如实说「补不回来」。 */
  function missingKind(history) {
    const h = history && typeof history === 'object' && !Array.isArray(history) ? history : null;
    if (!h) return 'none';
    const firstSeq = num(h.firstSeq, 0);
    const missing = num(h.missing, 0);
    const paged = firstSeq > 1;
    const pruned = missing > 0;
    if (paged && pruned) return 'both';
    if (paged) return 'paged';
    if (pruned) return 'pruned';
    return 'none';
  }

  /* 把 Host 分页返回的旧节点并进当前窗口（纯函数，返回新数组，绝不改入参）。
   * 规则：① 有 seq 的按 seq 去重，**同 seq 保留已存在的那个**（实时节点可能比磁盘那份新）；
   * ② 结果按 seq 升序（树要按时间从早到晚铺）；
   * ③ 没有 seq 的节点全部保留，放最前面并保持各自相对顺序（不去重，因为没法判重）。
   * key 用归一化后的数字，字符串 seq（"12"）也算有 seq，避免同一记录因类型不同并存两份。 */
  function historySeqOf(node) {
    const s = node ? node.seq : undefined;
    if (typeof s === 'number' && isFinite(s)) return s;
    if (typeof s === 'string' && s.trim() !== '') {
      const n = Number(s);
      if (isFinite(n)) return n;
    }
    return null;
  }

  function mergeHistoryNodes(current, incoming) {
    const cur = Array.isArray(current) ? current : EMPTY;
    const inc = Array.isArray(incoming) ? incoming : EMPTY;
    const loose = [];                 // 没有 seq 的：保持相对顺序，放最前
    const bySeq = new Map();          // seq → 节点（先来的赢）
    const push = function (list) {
      for (let i = 0; i < list.length; i += 1) {
        const node = list[i];
        if (!node || typeof node !== 'object') continue;
        const seq = historySeqOf(node);
        if (seq === null) { loose.push(node); continue; }
        if (!bySeq.has(seq)) bySeq.set(seq, node);
      }
    };
    push(cur);   // current 先入，冲突时它就是「已存在的那个」
    push(inc);
    const seqs = [];
    bySeq.forEach(function (_v, k) { seqs.push(k); });
    seqs.sort(function (a, b) { return a - b; });
    const out = loose.slice();
    for (let i = 0; i < seqs.length; i += 1) out.push(bySeq.get(seqs[i]));
    return out;
  }

  /* 「这一页历史还属于当前会话吗」：发起时捕获的 sid 与此刻活着的 sid 一模一样才算。
   * 用户在 A 会话点了「从磁盘加载完整历史」，请求飞在路上时切到 B：A 的响应回来时若照旧落进
   * setDiskNodes / setDiskNext / setDiskDead，A 的记录就被并进 B 的树、A 的失败还会把 B 的按钮
   * 永久禁用。换会话复位只清得掉「静止状态」，清不掉已经发出去、还没回来的那个回调 —— 上一版
   * 补了复位、漏了这条在飞路径。这里单点判定，调用方在任何 setter 之前拿它守门，自测也直接打它。 */
  function historyPageOwned(liveSid, requestSid) {
    return liveSid === requestSid;
  }

  /* 「从磁盘补回的历史」那一组状态的复位值 = 各 useState 的初值。
   * 换会话必须回到这里：diskNext 是当前会话的分页游标，留着上一个会话的 before 就会把 Host
   * 问成空页 + hasMore=false，按钮永久变「磁盘历史已全部加载」—— 新会话于是静默看不到自己的
   * 磁盘历史。单点定义：useState 初值与换会话复位对着同一份，避免两处漂移（自测钉住两边相等）。
   * more=true 是「还有下一页」，dead/reason/incomplete 是「读不了 / 为什么 / 数据全不全」的初始结论。
   * loading/olderLoading 是「有请求在飞」的两个瞬时灯：换会话也必须一起收掉 —— 旧会话的响应
   * 回来时会被归属检查整页丢弃（见 historyPageOwned），它不会再替新会话把灯关掉。 */
  const DISK_RESET = {
    nodes: EMPTY,
    next: null,
    more: true,
    dead: false,
    reason: '',
    incomplete: null,
    loading: false,
    olderLoading: false,
    olderDead: false,
  };

  /* 行数护栏：从磁盘补回多少条，就按档位给多少行上限；到 3000 为止不再涨（再涨 DOM 会卡死）。 */
  function historyBudget(loadedCount) {
    const n = num(loadedCount, 0);
    if (n <= 2000) return { maxRows: 1200, warnAt: 2000 };
    if (n <= 5000) return { maxRows: 2400, warnAt: 5000 };
    return { maxRows: 3000, warnAt: 5000 };
  }

  function historyHint(ctx, lang) {
    const c = ctx && typeof ctx === 'object' ? ctx : {};
    const compactions = num(c.compactions, 0);
    const nodes = Array.isArray(c.nodes) ? c.nodes.length : num(c.nodes, 0);
    // heavy 既可由调用方直接给（组件已经算过节点数），也保留按 nodes 推的旧路径（自测在用）
    const heavy = c.heavy === true || nodes > HEAVY_NODES;
    const maxRows = heavy ? HEAVY_MAX_ROWS : MAX_ROWS;
    /* 1) seq 缺口优先：这是「历史被 DSH 修剪过」唯一真实可观测的解释，必须先说
     *    —— 用户看到树只剩几十行时，最需要的答案是「不是插件坏了，是更早的记录被修剪了」，
     *    并且告诉他还能点右侧按钮往回翻。firstSeq > 1 或窗口内有空洞都算。 */
    const h = c.history && typeof c.history === 'object' && !Array.isArray(c.history) ? c.history : null;
    if (h) {
      const kind = missingKind(h);
      if (kind !== 'none') {
        const missing = num(h.missing, 0);
        const firstSeq = num(h.firstSeq, 0);
        const gap = missing > 0 ? t(lang, 'historyGap', { n: missing }) : '';
        /* 已经从磁盘补回的条数（/git-tree/history 真读过一页以上）：>0 时不再说「补不回来」，
         * 换成「已从磁盘补回 N 条」—— 同一条缺失只说一次，说的还是当下的处置而不是死结论。 */
        const restored = num(c.restored, 0);
        // pruned / both 且没从磁盘补过：如实说「这些补不回来」，否则用户会一直点「加载更早」白等
        const lost = missing > 0
          ? (restored > 0 ? ' ' + t(lang, 'historyRestored', { n: restored }) : t(lang, 'historyLost', { n: missing }))
          : '';
        const canPage = kind === 'paged' || kind === 'both';
        // noMore：组件探测过「点了也翻不动」后传进来，用终态文案替换「还能往回翻」
        // restored > 0 时已经说明了磁盘补回多少，不再叠一句「补不回来」自相矛盾
        const page = c.noMore === true
          ? (restored > 0 ? '' : ' ' + t(lang, 'historyNoMore'))
          : (canPage ? ' ' + t(lang, 'historyPaged') : '');
        return {
          level: 'info',
          text: t(lang, 'historyTrimmed', {
            firstSeq: firstSeq > 1 ? firstSeq : 1,
            gap: gap,
            lost: lost,
            page: page,
          }).replace(/。\s+/g, '。').replace(/\s+$/g, ''),
        };
      }
    }
    /* 1.5) incomplete：Host 这一次读盘/映射的预算用完了，拿到的只是会话的一部分 ——
     * 这是**数据本身不全**，不是「没有更早的了」，也不是分页。放在 seq 缺口之后：
     * 缺口那条已经在说「更早的记录去哪了」，这里补一句「本次读到的范围也不全」。
     * 只认布尔 true（老 Host 没有这个键 → 这一条不出现，行为与升级前一致）。 */
    if (c.incomplete === true) {
      return { level: 'info', text: t(lang, 'historyIncomplete') };
    }
    // 2) 重会话降档：说明面板主动砍掉了什么（行数上限 / 不再回看历史子代理）
    if (heavy) {
      return { level: 'info', text: t(lang, 'historyHeavy', { nodes: nodes, rows: maxRows }) };
    }
    // 3) 旧判据保留：未来 DSH 若把 compaction 节点放进 store，这条仍然能用
    if (compactions > 0) {
      return { level: 'info', text: t(lang, 'historyCompact', { n: compactions }) };
    }
    // 4) truncated / lanes<=1 && catalogCount>0：既有 UI 已经各有一条提示，这里不重复
    return null;
  }

  /* ===== CSS（几何/配色照 Lancer，主题 token 全部带 fallback） ===== */
  const CSS = [
    '.gt-root { position:relative; display:flex; flex-direction:column; height:100%; min-height:0; color: var(--dsw-alias-label-primary,#e8eaed); font: 12px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif; }',
    '.gt-head { display:flex; align-items:center; gap:8px; padding:0 10px; height:34px; flex:0 0 auto; border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    '.gt-name { font-weight:600; font-size:12px; }',
    '.gt-count, .gt-meta { color: var(--dsw-alias-label-tertiary,#8b919c); font-size:11px; }',
    '.gt-trunc { flex:0 0 auto; padding:4px 10px; font-size:10.5px; color: var(--dsw-alias-label-tertiary,#8b919c); border-bottom:1px dashed var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    /* 压缩/降档提示：中性色、可换行，不抢事件树的注意力 */
    '.gt-history-hint { flex:0 0 auto; display:flex; align-items:center; gap:8px; padding:4px 10px; font-size:10.5px; line-height:1.45; color: var(--dsw-alias-label-tertiary,#8b919c); border-top:1px dashed var(--dsw-alias-border-l1,rgba(255,255,255,.08)); word-break:break-word; }',
    '.gt-history-hint[data-level="info"] { color: var(--dsw-alias-label-tertiary,#8b919c); }',
    /* 文案占满剩余宽度（可换行），右侧「加载更早的事件」按钮永远留在行内 */
    '.gt-history-hint-text { flex:1 1 auto; min-width:0; }',
    '.gt-history-hint-btn { flex:0 0 auto; padding:1px 7px; font-size:10.5px; }',
    '.gt-history-hint-btn:disabled { opacity:.55; cursor:default; }',
    '.gt-history-hint-count, .gt-history-hint-note { flex:0 0 auto; font-size:10.5px; opacity:.85; }',
    '.gt-recent-note { flex:0 0 auto; padding:3px 10px; font-size:10.5px; line-height:1.45; color: var(--dsw-alias-label-tertiary,#8b919c); border-top:1px dashed var(--dsw-alias-border-l1,rgba(255,255,255,.08)); word-break:break-word; }',
    /* 本规则**故意**不带 min-width:0（不是漏了）：它是 .gt-root（column 方向 flex）的项，在横轴上，
       宽度由 stretch 决定 —— min-width:auto 只在主轴生效，加 min-width:0 实测逐像素无变化（no-op）。
       所以这里不写它：无效改动只会制造「已经兜住了」的错觉。依据 / 失效条件 / 重测手法见
       scripts/lint-css-geometry.mjs 的 MEASURED_EXEMPT，哨兵是 test/logic.mjs 417–421。
       父级若从 column 改成 row，这条结论立刻失效，必须重测。 */
    '.gt-body { position:relative; flex:1 1 auto; min-height:0; display:flex; }',
    '.gt-scroll { flex:1 1 auto; min-height:0; overflow:auto; overscroll-behavior:contain; }',
    '.gt-canvas { position:relative; }',
    '.gt-lines { position:absolute; left:0; top:0; pointer-events:none; }',
    '.gt-row { position:absolute; left:0; right:0; height:26px; display:flex; align-items:center; gap:8px; padding-right:8px; border-radius:6px; cursor:default; }',
    '.gt-row:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.06)); }',
    '.gt-row.sel { background: var(--dsw-alias-interactive-bg-active,rgba(59,130,246,.16)); }',
    '.gt-row.dim { opacity:.3; }',
    '.gt-row:focus-visible { outline:1px solid var(--dsw-alias-brand-primary,#3B82F6); outline-offset:-2px; }',
    /* 跳转后闪一下：1.2s 一次性动画（定时器到点摘 class，不靠 animationend —— 面板可能被隐藏） */
    '.gt-row-flash { animation: gt-row-flash 1.2s ease-out 1; }',
    '@keyframes gt-row-flash { 0% { background: rgba(245,158,11,.42); box-shadow: inset 0 0 0 1px rgba(245,158,11,.85); } 100% { background: transparent; box-shadow: none; } }',
    /* 搜索命中高亮：琥珀底 + 继承文字色（别改字色，暗色主题下会看不见） */
    '.gt-hit { background: rgba(245,158,11,.32); color: inherit; border-radius:3px; padding:0 1px; }',
    '.gt-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '.gt-meta { margin-left:auto; flex:0 0 auto; }',
    /* 顶部泳道卡片：参考 Lancer 的「会话列头」 */
    '.gt-lanes { flex:0 0 auto; display:flex; gap:6px; padding:6px 8px; overflow-x:auto; overscroll-behavior-x:contain; border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    '.gt-lane { all:unset; cursor:pointer; box-sizing:border-box; display:flex; flex-direction:column; gap:1px; flex:0 0 auto; width:104px; padding:4px 6px 4px 7px; border-left:2px solid var(--lc,#3B82F6); border-radius:6px; background: var(--dsw-alias-bg-layer-2,rgba(127,127,127,.09)); }',
    '.gt-lane:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16)); }',
    '.gt-lane[data-on="1"] { background: var(--dsw-alias-interactive-bg-active,rgba(59,130,246,.16)); }',
    /* all:unset 会把浏览器默认的焦点轮廓一起抹掉（它就包含在「所有属性」里），
     * 所以每个用了 all:unset 的可聚焦类都必须自己补 :focus-visible；
     * 用 :focus-visible 而不是 :focus —— 鼠标点击不该出现焦点环，键盘才该。
     * outline 不占空间（offset 取负值，环画在盒内，不会撑破相邻元素）。 */
    '.gt-lane:focus-visible { outline:2px solid var(--dsw-alias-brand-primary,#3B82F6); outline-offset:-1px; }',
    '.gt-lane-name { display:block; font-size:11px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '.gt-lane-state { display:flex; align-items:center; gap:4px; font-size:10px; color: var(--dsw-alias-label-tertiary,#8b919c); }',
    '.gt-lane-dot { width:5px; height:5px; border-radius:50%; background:#22c55e; flex:0 0 auto; }',
    '.gt-lane-dot.idle { background: var(--dsw-alias-label-tertiary,#8b919c); }',
    /* 泳道耗时条：宽度百分比内联，颜色取泳道色，只加一个 inline span，不加嵌套层 */
    '.gt-lane-bar { display:block; height:2px; border-radius:1px; margin-top:1px; }',
    /* 总览：压扁成点阵，只留图形 */
    '.gt-root.dense .gt-title, .gt-root.dense .gt-meta { display:none; }',
    '.gt-root.dense .gt-g-holder { transform: scale(.62); transform-origin: center; }',
    '.gt-root.dense .gt-count { display:none; }',
    '.gt-btn { all:unset; cursor:pointer; flex:0 0 auto; white-space:nowrap; padding:2px 8px; border-radius:6px; font-size:11px; color: var(--dsw-alias-label-secondary,#a8aeb8); border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1)); }',
    '.gt-btn:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08)); }',
    '.gt-btn[data-on="1"] { color: var(--dsw-alias-brand-primary,#3B82F6); border-color: currentColor; }',
    '.gt-btn:focus-visible { outline:1px solid var(--dsw-alias-brand-primary,#3B82F6); outline-offset:1px; }',
    /* 搜索框：头部里唯一可压缩的一格（窄面板先牺牲它，按钮不换行） */
    '.gt-search { flex:1 1 96px; min-width:48px; height:20px; box-sizing:border-box; padding:0 6px; border-radius:6px; border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1)); background: var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06)); color: inherit; font: inherit; font-size:11px; }',
    '.gt-search::placeholder { color: var(--dsw-alias-label-tertiary,#8b919c); }',
    '.gt-search::-webkit-search-cancel-button { display:none; }',
    '.gt-search:focus { outline:1px solid var(--dsw-alias-brand-primary,#3B82F6); outline-offset:0; }',
    '.gt-search-clear { padding:2px 6px; }',
    '.gt-stats { white-space:nowrap; }',
    '.gt-legend { flex:0 0 auto; display:flex; flex-wrap:wrap; gap:2px 10px; padding:5px 10px; font-size:10.5px; line-height:1.5; color: var(--dsw-alias-label-tertiary,#8b919c); border-top:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    '.gt-legend-hint { color: var(--dsw-alias-label-tertiary,#8b919c); opacity:.8; }',
    /* 压缩节奏（底部一行 + 火花线）：加速时用警示色，其余保持次要文字色；颜色全走 token 不写死 */
    '.gt-rhythm { color: var(--dsw-alias-label-tertiary,#8b919c); opacity:.85; }',
    '.gt-rhythm[data-trend="accelerating"] { color: var(--dsw-alias-state-warn-label,#f59e0b); opacity:1; }',
    '.gt-spark { flex:0 0 auto; width:120px; height:16px; vertical-align:middle; }',
    '.gt-spark rect { fill: var(--dsw-alias-label-tertiary,#8b919c); opacity:.5; }',
    '.gt-spark[data-trend="accelerating"] rect { fill: var(--dsw-alias-state-warn-label,#f59e0b); opacity:.9; }',
    /* 压缩有效性（底部一行）：空转 / 有失败是真正的坏消息，用警示色；有效 / 持平保持次要文字色 */
    '.gt-effect { color: var(--dsw-alias-label-tertiary,#8b919c); opacity:.85; }',
    '.gt-effect[data-verdict="churning"], .gt-effect[data-verdict="failing"] { color: var(--dsw-alias-state-warn-label,#f59e0b); opacity:1; }',
    /* 错误导航条：紧贴图例上方一条独立行（顶栏已经排了 8 个按钮 + 搜索框，再挤会压扁搜索框） */
    '.gt-nav { flex:0 0 auto; display:flex; align-items:center; gap:6px; padding:3px 10px; font-size:10.5px; border-top:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); color: var(--dsw-alias-label-tertiary,#8b919c); }',
    '.gt-nav-count { font-variant-numeric: tabular-nums; }',
    '.gt-nav-count[data-on="1"] { color:#f59e0b; }',
    '.gt-nav-btn { padding:0 6px; line-height:1.7; }',
    '.gt-nav-btn:disabled { opacity:.45; cursor:default; }',
    '@media (max-width: 240px) { .gt-meta, .gt-count { display:none !important; } }',
    /* 图形：14×14 容器内居中（.gt-g 的 absolute 保持规格原样，居中由 holder 负责） */
    '.gt-g-holder { position:absolute; width:14px; height:14px; display:flex; align-items:center; justify-content:center; pointer-events:none; }',
    '.gt-g-holder > .gt-g:not(.merge):not(.artifact) { position:static; }',
    '.gt-g { position:absolute; display:grid; place-items:center; line-height:1; }',
    '.gt-g.review { width:14px;height:14px;border-radius:50%;border:1.5px solid var(--lc); }',
    '.gt-g.review svg { width:9px;height:9px;display:block; }',
    '.gt-g.commit { width:11px;height:11px;border-radius:50%;border:2px solid var(--lc);background:transparent; }',
    '.gt-g.push { width:9px;height:9px;border-radius:50%;background:var(--lc); }',
    '.gt-g.start { width:7px;height:7px;border-radius:50%;border:2px solid var(--lc);background:transparent; }',
    '.gt-g.fork { width:9px;height:9px;border-radius:50%;border:2px solid var(--lc);background:transparent; }',
    '.gt-g.merge { width:11px;height:11px;border-radius:50%;border:2px solid var(--lc);background:transparent;position:relative; }',
    '.gt-g.merge::after { content:\'\';position:absolute;inset:2.5px;border-radius:50%;border:1px solid var(--lc); }',
    '.gt-g.handoff { width:8px;height:8px;background:var(--lc);transform:rotate(45deg); }',
    '.gt-g.test { width:13px;height:13px;border-radius:50%;background:#22c55e;color:#fff;font-size:8.5px;font-weight:700; }',
    '.gt-g.test.bad { background:#ef4444; }',
    '.gt-g.error { width:13px;height:13px;border-radius:50%;background:#ef4444;color:#fff;font-size:9px;font-weight:700; }',
    '.gt-g.retry { width:13px;height:13px;border-radius:50%;border:1.5px solid #ef4444;color:#ef4444;font-size:9px; }',
    '.gt-g.artifact { width:12px;height:12px;border:1.5px solid var(--lc);border-radius:2px;position:relative; }',
    '.gt-g.artifact::after { content:\'\';position:absolute;right:-1.5px;top:-1.5px;width:5px;height:5px;background:var(--dsw-alias-bg-base,#14161a);border-left:1.5px solid var(--lc);border-bottom:1.5px solid var(--lc); }',
    '.gt-g.tool { width:4px;height:4px;border-radius:50%;background:var(--lc); }',
    '.gt-g.wait { width:12px;height:12px;border-radius:50%;border:2px solid #f59e0b;background:transparent; }',
    '.gt-g.xref { width:11px;height:11px;border-radius:50%;border:1.5px dashed var(--lc);background:transparent; }',
    /* 工具条调用节点：方形品牌徽标 */
    '.gt-g.app { width:13px;height:13px;border-radius:3px;color:#fff;font-size:7px;font-weight:700;letter-spacing:-.2px;display:grid;place-items:center;box-shadow:0 0 0 1px rgba(0,0,0,.18); }',
    '.gt-g.app.bad { opacity:.55; }',
    /* 上方工具条 */
    '.gt-apps { flex:0 0 auto; display:flex; align-items:center; gap:4px; padding:5px 8px; overflow-x:auto; overscroll-behavior-x:contain; border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); background: var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04)); }',
    '.gt-app { all:unset; cursor:pointer; position:relative; display:flex; flex-direction:column; align-items:center; gap:2px; flex:0 0 auto; width:44px; padding:3px 2px; border-radius:7px; }',
    '.gt-app:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16)); }',
    '.gt-app:active { transform: translateY(1px); }',
    '.gt-app:focus-visible { outline:2px solid var(--dsw-alias-brand-primary,#3B82F6); outline-offset:-1px; }',
    '.gt-app-ico { width:22px; height:22px; border-radius:6px; display:grid; place-items:center; color:#fff; font-size:9px; font-weight:700; overflow:hidden; box-shadow:0 1px 2px rgba(0,0,0,.25); }',
    '.gt-app-ico img { width:100%; height:100%; object-fit:cover; }',
    '.gt-app-name { font-size:9px; line-height:1.1; max-width:44px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color: var(--dsw-alias-label-tertiary,#8b919c); }',
    '.gt-app-add .gt-app-ico { background: transparent; border:1px dashed var(--dsw-alias-border-l2,rgba(127,127,127,.5)); color: var(--dsw-alias-label-tertiary,#8b919c); }',
    '.gt-app-msg { flex:0 0 auto; padding:3px 10px; font-size:10.5px; color: var(--dsw-alias-state-warn-label,#f59e0b); border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    /* 工具条配置来源提示：info 中性色 / warn 琥珀色（跟 .gt-app-msg 一套视觉语言） */
    '.gt-apps-notice { flex:0 0 auto; display:flex; align-items:center; gap:6px; padding:3px 10px; font-size:10.5px; color: var(--dsw-alias-label-tertiary,#8b919c); border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    '.gt-apps-notice[data-level="warn"] { color: var(--dsw-alias-state-warn-label,#f59e0b); }',
    '.gt-apps-notice-text { flex:1 1 auto; min-width:0; }',
    '.gt-apps-notice-close { all:unset; flex:0 0 auto; cursor:pointer; padding:1px 6px; border-radius:5px; font-size:10px; line-height:1.5; opacity:.75; border:1px solid currentColor; }',
    '.gt-apps-notice-close:hover { opacity:1; background: var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16)); }',
    '.gt-apps-notice-close:focus-visible { outline:2px solid var(--dsw-alias-brand-primary,#3B82F6); outline-offset:-1px; }',
    /* 工具条 + 项目菜单的定位锚点（菜单是该行的绝对定位子元素，不掺面板偏移） */
    '.gt-apps-wrap { position:relative; flex:0 0 auto; }',
    '.gt-app-dot { position:absolute; top:3px; right:5px; width:5px; height:5px; border-radius:50%; background: currentColor; opacity:.55; }',
    /* 项目菜单：选「调用了哪个工程」 */
    '.gt-app-menu { position:absolute; z-index:120; min-width:190px; max-width:300px; padding:5px; border-radius:9px; background: var(--dsw-alias-bg-overlay,#1b1d22); border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.14)); box-shadow:0 10px 30px rgba(0,0,0,.45); display:flex; flex-direction:column; gap:2px; }',
    '.gt-app-menu-head { padding:3px 7px 5px; font-size:10.5px; opacity:.62; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }',
    '.gt-app-menu-item { all:unset; cursor:pointer; display:flex; align-items:center; gap:7px; padding:5px 8px; border-radius:6px; font-size:11.5px; }',
    '.gt-app-menu-item:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18)); }',
    '.gt-app-menu-item:focus-visible { outline:2px solid var(--dsw-alias-brand-primary,#3B82F6); outline-offset:-1px; }',
    '.gt-app-menu-dot { flex:0 0 auto; width:6px; height:6px; border-radius:2px; }',
    '.gt-app-menu-dot-plain { background:transparent; border:1px solid currentColor; opacity:.5; }',
    '.gt-app-menu-label { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '.gt-app-menu-plain { opacity:.72; }',
    /* 导出菜单：外壳复用 .gt-app-menu 那套皮，只改贴靠位置（顶栏按钮正下方、右对齐） */
    '.gt-export-wrap { position:relative; flex:0 0 auto; display:flex; }',
    '.gt-export-menu { position:absolute; top:calc(100% + 4px); left:auto; right:0; min-width:150px; z-index:130; }',
    '.gt-export-menu .gt-app-menu-item { padding-left:8px; }',
    /* 光线层：铺满整个面板，永远不吃鼠标（贴 absolute 而不是 fixed，
     * 因为右侧栏滑动时祖先带 transform，fixed 会被它的坐标系带偏） */
    '.gt-beam-layer { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; z-index:95; overflow:visible; }',
    /* 流动光线 */
    '.gt-beam { animation: gt-beam-dash 2.2s cubic-bezier(.4,0,.2,1) infinite; }',
    '@keyframes gt-beam-dash { from { stroke-dashoffset: 134; } to { stroke-dashoffset: 0; } }',
    '@media (prefers-reduced-motion: reduce) { .gt-beam { animation: none !important; } .gt-row-flash { animation: none !important; } }',
    /* 空态 */
    '.gt-empty { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:6px; padding:0 16px; text-align:center; color: var(--dsw-alias-label-tertiary,#8b919c); font-size:11.5px; }',
    '.gt-empty b { color: var(--dsw-alias-label-secondary,#a8aeb8); font-weight:600; font-size:12px; }',
    /* 跟随胶囊 */
    '.gt-capsule { position:absolute; left:50%; transform:translateX(-50%); bottom:26px; z-index:6; cursor:pointer; padding:4px 12px; border-radius:999px; font-size:11px; color: var(--dsw-alias-label-primary,#e8eaed); background: var(--dsw-alias-bg-layer-2,#20242b); border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12)); box-shadow:0 4px 16px rgba(0,0,0,.35); }',
    '.gt-capsule:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08)); }',
    /* 浮层 tooltip */
    '.gt-tip { position:fixed; z-index:80; width:max-content; max-width:320px; padding:8px 10px; border-radius:8px; background: var(--dsw-alias-tooltip-bg,#1b1e24); color: var(--dsw-alias-tooltip-label,#e8eaed); font-size:11.5px; line-height:1.45; box-shadow:0 8px 28px rgba(0,0,0,.4); pointer-events:none; }',
    '.gt-tip-head { display:flex; align-items:center; gap:6px; color: var(--dsw-alias-label-secondary,#a8aeb8); font-size:10.5px; }',
    '.gt-tip-bar { display:inline-block; width:10px; height:3px; border-radius:2px; }',
    '.gt-tip-t { margin-top:2px; font-weight:600; }',
    '.gt-tip-d { margin-top:2px; color: var(--dsw-alias-label-secondary,#a8aeb8); word-break:break-word; }',
    '.gt-tip-e { margin-top:3px; color:#ef4444; }',
    /* 兜底 */
    /* 会话总览（GET /git-tree/sessions）：按燃烧分排的会话列表，色条复用泳道色板 */
    /* min-width:0 不是可删的装饰：.gt-body 是 display:flex，而 flex 项默认 min-width:auto，
       不会收缩到内容宽度以下 —— 缺这一条时本列被内容撑到 1100px、右侧被裁 345px（v1.4.0~v1.26.0 一直是坏的）。
       删掉它布局会静默坏掉，没有任何渲染测试会变红；test/logic.mjs 238 就是这条的哨兵。 */
    '.gt-sessions { flex:1 1 auto; min-width:0; min-height:0; display:flex; flex-direction:column; }',
    /* 工具栏要能换行（v1.40.0）：修 v1.38.0 如实记下的那条「已知限制」——
       300px 最窄档 .gt-sessions 横向 +19px，来源是行外工具栏（.gt-sessions-bar），不是会话行。
       实测（headless Chromium / 1680 视口 / 本文件 CSS / 最坏文案「显示 4 / 共 972 个 · 其中 1 个未统计」）：
         工具栏内容宽 = 标题 46 + 「排序」21 + 下拉 140 + 刷新 40 + 计数 171 + 4×8 间隙 = 450px
         侧栏 756 → 内容宽 735，单行放得下（默认宽的几何一像素不变）
         侧栏 400 → 内容宽 379，横向溢出 16px；侧栏 300 → 内容宽 279，横向溢出 116px
       两条都收不下去：计数格 white-space:nowrap 不可压（171px），<select> 的默认最小宽度是
       浏览器行为（实测稳定 140px，min-width:0 也压不动它）。
       所以让工具栏换行 —— 计数格整格挪到第二行，文字一个都不截。
       >=450px 时行数仍是 1，所以这一条只对窄档生效。test/logic.mjs 301/302 是它的哨兵。 */
    '.gt-sessions-bar { flex:0 0 auto; display:flex; align-items:center; flex-wrap:wrap; gap:8px; padding:5px 10px; border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); container-type:inline-size; }',
    '.gt-sessions-head { font-weight:600; font-size:11.5px; }',
    '.gt-sessions-sort-label { color: var(--dsw-alias-label-tertiary,#8b919c); font-size:10.5px; }',
    /* 宽度上限别再写死像素（v1.55.1）。144px 是照中文文案量的，但英文最长选项
       「Pressure ≈ Compactions」的自然宽是 158px —— headless Chromium / 1680 视口实测，
       680 / 560 / 470 / 400 四档侧栏宽下都恒定截掉 14px（与侧栏宽无关 = 上限设小了，不是窄屏问题）。
       改成「按内容取自然宽、用 100% 封顶」：<select> 的 width:auto 就是最长选项 + 内边距 + 边框 + 箭头，
       实测中文 140px（Chromium 给 <select> 的默认下限）、英文 158px，两种语言都完整显示；
       撑破工具栏的风险由 .gt-sessions-bar 的 flex-wrap（v1.40.0）+ 这里的 100% 封顶兜住。
       test/logic.mjs 355 是这条的哨兵。 */
    '.gt-sessions-sort { flex:0 0 auto; max-width:100%; padding:1px 4px; border-radius:6px; border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1)); background: var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06)); color: inherit; font: inherit; font-size:11px; }',
    /* 请求中的视觉态跟着 aria-disabled 走（不再是 :disabled）：下拉框不再真禁用，
       但「这次请求还在跑」仍要看得出来。test/logic.mjs 358 是这条的哨兵。 */
    '.gt-sessions-sort[aria-disabled="true"] { opacity:.55; }',
    '.gt-sessions-count { margin-left:auto; color: var(--dsw-alias-label-tertiary,#8b919c); font-size:10.5px; white-space:nowrap; }',
    /* container-type:inline-size：侧栏宽是用户拖的，不是视口宽 —— 降级规则必须按「本容器有多宽」判断，
       只有 @media 时把侧栏拖到 400px（视口还是 1680）不会有任何降级，整行溢出 143px（v1.27.0 没修完的那半）。
       它的内容宽 = 会话行的行宽（列表无左右内边距），所以下面的 @container 阈值可以直接对行宽。
       contain 的副作用只作用于本元素内部：行内只有普通文本 span，没有绝对/固定定位后代。 */
    '.gt-sessions-list { flex:1 1 auto; min-height:0; overflow:auto; overscroll-behavior:contain; padding:2px 0; container-type:inline-size; }',
    /* 键盘焦点落在 listbox 上（tabIndex:0）时必须看得见。用 :focus-visible（鼠标点行不画环），
       outline 不占空间（offset 取负值，环画在盒内，不挤动任何一行 —— test 323 是这条的哨兵）。 */
    '.gt-sessions-list:focus-visible { outline:1px solid var(--dsw-alias-brand-primary,#3B82F6); outline-offset:-2px; }',
    /* 「加载更早的会话」：列表之后、说明条之前的一条页脚，flex:0 0 auto 不抢列表高度 */
    '.gt-sessions-more { flex:0 0 auto; display:flex; align-items:center; gap:8px; padding:6px 10px; border-top:1px dashed var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    '.gt-session { display:flex; align-items:center; gap:8px; padding:4px 10px; border-radius:6px; min-width:0; cursor:pointer; }',
    '.gt-session:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.06)); }',
    '.gt-session.sel { background: var(--dsw-alias-interactive-bg-active,rgba(59,130,246,.16)); }',
    '.gt-session.cur .gt-session-title { color: var(--dsw-alias-brand-primary,#3B82F6); }',
    '.gt-session-title { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '.gt-session-cur { flex:0 0 auto; padding:0 4px; border-radius:4px; font-size:9.5px; line-height:1.5; color: var(--dsw-alias-brand-primary,#3B82F6); border:1px solid currentColor; }',
    '.gt-session-meta { flex:0 0 auto; color: var(--dsw-alias-label-tertiary,#8b919c); font-size:10.5px; white-space:nowrap; }',
    /* 会话体积（bytes）：中性色，只描述大小 —— 「32.2MB」不是坏消息也不是好消息，
       所以没有 data-level 变体。与均匀度/趋势同一套中性样式；nowrap 是硬要求：
       换行会把整行撑高、与相邻行错位。 */
    '.gt-session-bytes { flex:0 0 auto; font-size:10.5px; white-space:nowrap; font-variant-numeric:tabular-nums; color: var(--dsw-alias-label-tertiary,#8b919c); }',
    '.gt-session-time { flex:0 0 auto; min-width:52px; text-align:right; color: var(--dsw-alias-label-tertiary,#8b919c); font-size:10.5px; white-space:nowrap; }',
    '.gt-session-bar { flex:0 0 46px; height:4px; border-radius:2px; overflow:hidden; background: var(--dsw-alias-bg-layer-2,rgba(127,127,127,.16)); }',
    '.gt-session-bar-fill { display:block; height:100%; border-radius:2px; }',
    /* 一位小数（0–100.0）最多 5 个字符（"100.0"），2.4em 只够放 3 个数字 → 会溢出到色条上。
     * flex-basis 给到 3.1em（10.5px 字号下约 32.6px）：tabular-nums 最宽 0.6em/字符时
     * "100.0" 约 31.5px，仍有余量；用的是 flex:0 0 定宽，不参与收缩，不会把标题挤变形。 */
    '.gt-session-score { flex:0 0 3.1em; text-align:right; font-size:10.5px; font-variant-numeric:tabular-nums; white-space:nowrap; color: var(--dsw-alias-label-secondary,#a8aeb8); }',
    /* 上下文压力：默认按次要标签色；heavy（>= 20 次/千条）才用警示色 */
    '.gt-session-pressure { flex:0 0 auto; font-size:10.5px; white-space:nowrap; font-variant-numeric:tabular-nums; color: var(--dsw-alias-label-tertiary,#8b919c); }',
    '.gt-session-pressure[data-level="warn"] { color: var(--dsw-alias-state-warn-label,#f59e0b); }',
    /* 工具分布均匀度：中性色（只描述分布，没有好坏档位，所以没有 data-level 变体） */
    '.gt-session-evenness { flex:0 0 auto; font-size:10.5px; white-space:nowrap; font-variant-numeric:tabular-nums; color: var(--dsw-alias-label-tertiary,#8b919c); }',
    /* 工具密度趋势（方向量）：与均匀度同一种中性样式 —— 「在加速」不是好消息也不是坏消息，
       所以没有 data-level 变体。宽度由 .gt-session-title（flex:1 1 auto + min-width:0，v1.27.0 的修法）
       让出来，这一格自身 flex:0 0 auto 不参与伸缩。
       要不要担心撑破？实测（headless Edge + 本文件的真实行 CSS + 13px 基准字号，
       最长的 meta 文案「记录 1,000 · 压缩 3 · 工具 100」）：这一行所有 flex:0 0 auto 的格子
       meta 135.3 + 均匀 64.1 + 趋势 56.6 + 压力 47.2 + 时间 52 + 色条 46 + 6 个 8px gap + 左右 20px 内边距
       = 459px（不含趋势是 402px）。所以宽度 >=480px 时整行刚好放得下（480 时标题还剩 11px），
       **低于 480px 只会挤掉标题/溢出，不会自己收窄** —— 见下面 480px 那条媒体查询。
       （v1.38.0 起窄侧栏由 @container 620/560/500 三档接手：侧栏宽 ≠ 视口宽时 @media 不生效。） */
    '.gt-session-trend { flex:0 0 auto; font-size:10.5px; white-space:nowrap; font-variant-numeric:tabular-nums; color: var(--dsw-alias-label-tertiary,#8b919c); }',
    /* 当前排序键的值格（v1.52.0）：只在按 eventsPerCall / tokenInputPerEvent / outputInputRatio
       排序且该值不是 null 时渲染。它与趋势格同一个位置，但**不同时出现** —— 下面那条
       [data-sortval] 规则把趋势格撤掉，所以这一格是「换」而不是「加」：
       756 最坏档实测净增宽 34.3px（值格 90.9 − 趋势 56.6），右侧 time/bar/score 的 x 不动。
       nowrap 是硬要求（换行会把整行撑高、与相邻行错位，同 bytes/evenness 的口径）。 */
    '.gt-session-sortval { flex:0 0 auto; font-size:10.5px; white-space:nowrap; font-variant-numeric:tabular-nums; color: var(--dsw-alias-label-tertiary,#8b919c); }',
    /* 换格而不是叠加：有值格的行，趋势格让位（它是 620 档就已经被 @container 撤掉的那一格）。 */
    '.gt-session[data-sortval] .gt-session-trend { display:none; }',
    /* 未统计（burn=null）：灰色虚线占位，不画彩色分色条，也不写 0 分 */
    '.gt-session-bar[data-level="none"] { box-sizing:border-box; background:transparent; border:1px dashed var(--dsw-alias-border-l1,rgba(255,255,255,.22)); }',
    '.gt-session-score[data-level="none"] { flex:0 0 auto; font-size:10px; color: var(--dsw-alias-label-tertiary,#8b919c); }',
    /* 同样**故意**不带 min-width:0：父级 .gt-sessions 是 column 方向 flex，本规则在横轴上、宽度由 stretch 决定；
       长串不撑宽靠的是下面的 word-break:break-word（实测 200 字符无空格串、四档宿主溢出全为 0）。
       删掉 word-break 就会真的溢出（+530 / +708 / +758 / +808），这也是 MEASURED_EXEMPT 的失效条件。
       依据与重测手法见 scripts/lint-css-geometry.mjs，哨兵是 test/logic.mjs 417–421。 */
    '.gt-sessions-state { flex:1 1 auto; display:flex; align-items:center; justify-content:center; padding:12px 16px; text-align:center; font-size:11.5px; color: var(--dsw-alias-label-tertiary,#8b919c); word-break:break-word; }',
    '.gt-sessions-state[data-level="warn"] { color: var(--dsw-alias-state-warn-label,#f59e0b); }',
    '.gt-sessions-note { flex:0 0 auto; padding:3px 10px; font-size:10.5px; color: var(--dsw-alias-state-warn-label,#f59e0b); border-top:1px dashed var(--dsw-alias-border-l1,rgba(255,255,255,.08)); word-break:break-word; }',
    /* 当前会话按 Enter 的那句解释（v1.43.0）：不是错误，别借用警告色。
       只在下一次已知操作前存在（换行 / 预览别的会话 / 点行都清掉），不常驻 —— 常驻提示条
       会把列表挤下去，用户还会以为它永远不会消失。min-width:0 + overflow-wrap 是 flex 项纪律。 */
    '.gt-sessions-selfhint { flex:0 0 auto; min-width:0; margin:4px 10px 0; padding:4px 8px; border-radius:6px; border:1px solid rgba(56,189,248,.45); background: rgba(56,189,248,.12); color: var(--dsw-alias-label-primary,#e5e7eb); font-size:11px; line-height:1.45; overflow-wrap:anywhere; }',
    '.gt-sessions-dispatch { flex:0 0 auto; padding:3px 10px; font-size:10.5px; color: var(--dsw-alias-label-secondary,#6b7280); border-top:1px dashed var(--dsw-alias-border-l1,rgba(255,255,255,.08)); word-break:break-word; }',
    /* 每轮调用数：独立一行（派发摘要只在样本够时才出，并进去会把这个指标一起藏掉）。
       两条同时出现时并成一块，不叠两条虚线。 */
    '.gt-sessions-calls { flex:0 0 auto; padding:3px 10px; font-size:10.5px; color: var(--dsw-alias-label-secondary,#6b7280); border-top:1px dashed var(--dsw-alias-border-l1,rgba(255,255,255,.08)); word-break:break-word; font-variant-numeric:tabular-nums; }',
    '.gt-sessions-calls + .gt-sessions-dispatch { border-top:0; padding-top:0; }',
    '.gt-sessions-retries { flex:0 0 auto; padding:3px 10px; font-size:10.5px; color: var(--dsw-alias-label-secondary,#6b7280); border-top:1px dashed var(--dsw-alias-border-l1,rgba(255,255,255,.08)); word-break:break-word; font-variant-numeric:tabular-nums; }',
    '.gt-sessions-foot { flex:0 0 auto; padding:4px 10px; font-size:10.5px; color: var(--dsw-alias-label-tertiary,#8b919c); border-top:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    /* 只读预览（v1.30.0）：顶部横幅 + 会话详情区的「看树」入口。
     * 横幅用警示色边框（不是红色错误）：它在说「你看的不是当前会话」，不是报错。 */
    '.gt-preview-bar { flex:0 0 auto; display:flex; align-items:center; flex-wrap:wrap; gap:8px; margin:2px 8px 4px; padding:4px 8px; border-radius:6px; border:1px solid rgba(245,158,11,.45); background: rgba(245,158,11,.12); font-size:11px; }',
    '.gt-preview-bar[data-level="warn"] { border-color: rgba(239,68,68,.5); background: rgba(239,68,68,.12); }',
    '.gt-preview-text { flex:1 1 180px; min-width:0; font-weight:600; word-break:break-word; }',
    '.gt-preview-note { flex:0 1 auto; max-width:100%; color: var(--dsw-alias-label-secondary,#6b7280); word-break:break-word; }',
    '.gt-preview-back { flex:0 0 auto; }',
'.gt-preview-load { flex:0 0 auto; }',
    '.gt-sessions-preview-open { flex:0 0 auto; display:flex; align-items:center; justify-content:space-between; gap:8px; padding:5px 10px; border-top:1px dashed var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    '.gt-sessions-preview-note { min-width:0; font-size:10.5px; color: var(--dsw-alias-label-tertiary,#8b919c); word-break:break-word; }',
    '.gt-preview-open { flex:0 0 auto; }',
    /* 趋势这一格是本次新增的，所以在它自己要开始挤标题之前先撤掉：
       480px 是本行「含趋势刚好放得下」的实测阈值（459px 固定宽 + gap/内边距 + 至少几像素标题）。
       低于它就整格隐藏 —— 等于把 320~480px 这段的几何**还原成加这一格之前**，
       新指标不会让任何原本没被裁的宽度开始被裁。 */
    '@media (max-width: 480px) { .gt-session-trend { display:none; } }',
    /* 极窄时继续退让（原有规则，未改）：连参考信息一起收掉，只留标题与色条 ——
       它们才真正回答「哪个会话最烧」。 */
    '@media (max-width: 320px) { .gt-session-meta, .gt-session-evenness, .gt-session-time { display:none; } }',
    /* 容器查询降级（v1.38.0）：上面两条 @media 看的是**窗口**，拖窄侧栏时永远不触发
       （实测侧栏拖到 300px、视口仍 1680px，四格 computed display 全是 block）。
       这两条保留：窗口真的很窄时仍然有用 / 是回归保护，但降级不能只靠它们。

       阈值不是拍的，是本机最坏文案（headless Chromium 1680 视口、13px 基准字号、
       meta「记录 999999 · 压缩 9999 · 工具 99999」= 182px、时间「900 天前」= 52px、
       趋势「加速 +500%」= 60px、均匀度「工具均匀 1」= 51px、压力 50px、色条 46、分 25）实测：
         「整行装得下的最小行宽」= 固定格 + 间隙 + 内边距（标题可压到 0 也不许溢出）
         含趋势        466 + 56 + 20 = 542px；再加「当前」徽章 ~38px → 580px
         撤趋势后      406 + 48 + 20 = 474px；+徽章 → 512px
         撤均匀度后    355 + 40 + 20 = 415px；+徽章 → 453px
         再撤 meta/时间 121 + 24 + 20 = 165px（侧栏最窄 300 也装得下）
       阈值在「需要宽 + 40px 标题余量」上下取整：620 / 560 / 500。
       余量留着是有用的：不同系统 CJK 字体、meta 多一位数、时间到五位数都会多几个像素，
       40px 余量实测下带「当前」徽章最紧的一档还剩 41px（真实面板拖拽实测）。
       查询宽 = .gt-sessions-list 内容宽 ≈ .gt-session 的 clientWidth，阈值直接对得上。
       默认侧栏 756px 全部高于 620，所以默认外观一个像素都不变。 */
    /* 体积格（新增）自己的降级点，**比趋势那档更宽**：它排在 meta 之后，是整行里
       最靠左的固定格 —— 它一出现，最先被挤的是标题。
       数字来自真实测量（headless Chromium / 1680 视口 / 本文件行 CSS / 13px 基准字号）：
         · 该格实测宽：900B=25px、566KB=32px、32.2MB=38px；最宽合法形态「999.9MB」≈46px
         · 加一个 8px 间隙 = 54px；756 档实测：标题 253→207（正好 −46 = 38+8），
           meta.x 左移 46，而其中有值之后的所有格子（evenness/trend/pressure/time/bar/score）
           的 x 一像素没动 —— 宽度全由标题让出，没有挤坏右侧任何一格
         · 最坏文案下固定格之和（沿用上面 620/560/500 那套最坏值）：
           meta 182 + 体积 46 + 均匀 51 + 趋势 60 + 压力 50 + 时间 52 + 色条 46 + 分 25 = 512
           加 8 个间隙 64 + 左右内边距 20 = 596px（含「当前」徽章 +38 → 634px）
         · 阈值 = 634 + 40px 标题余量 = 674 → 取整 680（同 620/560/500 的取整口径）
       621~680 这一段：体积撤掉、趋势还在 —— 该段最坏需要 466+56+20+38 = 580px，
       620 及以下交给下面原有的三档，所以窄档几何与加这一格之前完全一致。

       精度注（toolEvenness 2 位 → 4 位，v1.73.x）：均匀度那一格的数字从最宽「0.82」（4 字符）
       变成「0.8158」（6 字符）。上面那个 51px 是按「工具均匀 1」量的（标签 + 1 个数字）：
       2 位最宽约 70px、4 位最宽约 83px（tabular-nums 10.5px ≈ 6.3px/字符，估算是 +13px）。
       所以下面重算时按 **+31px** 加：其中约 19px 是文档里那个 51px 原本就少算的
       （它是按「1」量的，2 位最宽时已经是 70px 了），真正来自 4 位小数的只有约 13px。
       全按最保守的 +31px 重算，四档都还装得下：
         620 档（趋势还在）   542 + 31 = 573 < 620
         560 档（撤趋势）     474 + 31 = 505 < 560
         500 档（撤均匀度）   415px —— 该格这一档起整格不渲染
         680 档（撤体积）     596 + 31 = 627（+「当前」徽章 38 ≈ 665）< 680
       **这一格 flex:0 0 auto 没有定宽**，所以它不会被裁切或截断：多出的宽度一律由标题
       （flex:1 1 auto + min-width:0 + 省略号）让出 —— 这也是「有定宽才需要放宽」这条
       不适用于它的原因（对应断言：test/logic.mjs 272c）。
       结论：阈值一个都不动，只是各档留给标题的余量比原来小一些。 */
    '@container (max-width: 680px) { .gt-session-bytes { display:none; } }',
    '@container (max-width: 620px) { .gt-session-trend { display:none; } }',
    '@container (max-width: 560px) { .gt-session-evenness { display:none; } }',
    '@container (max-width: 500px) { .gt-session-meta, .gt-session-time { display:none; } }',
    /* 工具栏的窄档兜底（v1.40.0，容器是 .gt-sessions-bar 自己）：换行之后计数格独占一行，
       正常情况下最长文案「显示 4 / 共 972 个 · 其中 1 个未统计」= 171px 放得下（内容宽 279）。
       万一文案更长 / 字号更大，单格就比整条还宽 —— 这三件套让它自己收成省略号，
       而不是把工具栏撑出横向滚动（min-width:0 才允许压到内容宽以下，overflow:hidden 才真的裁，
       text-overflow 才显示成省略号）。
       470px = 换行门槛（内容 450 + 左右内边距 20）：只在会换行的档位生效，所以默认宽 756 时
       计数格的 overflow 仍是 visible —— 末字右边那 1px 反锯齿不会被裁（实测 756 截图与改前逐像素相同）。 */
    '@container (max-width: 470px) { .gt-sessions-count { min-width:0; overflow:hidden; text-overflow:ellipsis; } }',
    /* 值格自己的降级点（v1.52.0）：420px 以下是「标题 + 压力 + 色条 + 分」的极窄档
       （实测 400 档标题 237.6、300 档 137.6），值格实测 90.9px 会把标题压掉 98.9px；
       那两档用户此刻更需要看清「这是哪个会话」。整格不渲染 → 400/300 档几何与加这一格之前
       逐像素相同。阈值取 420：400 档必撤，471 档实测标题 308.6（减 98.9 还有 209.7）仍留。 */
    '@container (max-width: 420px) { .gt-session-sortval { display:none; } }',
    '.gt-fail { padding:12px; font-size:11.5px; color:#ef4444; }',
    '.gt-tab-title { font-weight:600; }',
  ].join('\n');

  /* ===== 演示数据（3 条泳道 + 覆盖全部 glyph） ===== */
  let demoCache = null;

  function demoTool(seq, time, name, args, extra) {
    const callTime = extra && typeof extra.callTime === 'number' ? extra.callTime : time - 100;
    const base = {
      kind: 'tool-result',
      seq: seq,
      time: time,
      callId: 'demo-' + seq,
      name: name,
      args: args || null,
      call: { name: name, argsRaw: args ? JSON.stringify(args) : null },
      callTime: callTime,
      content: '',
      isError: false,
      error: null,
      subCalls: [],
    };
    if (extra) Object.keys(extra).forEach(function (k) { base[k] = extra[k]; });
    return base;
  }

  /* 演示数据：全部是「样例对话内容」（用户/助手原文、工具参数、错误消息），不是 UI 文案，
   * 所以不随语言翻译；lang 参数保留给按语言取样的调用方（缺省按中文）。 */
  function getDemoData(lang) {
    if (demoCache) return demoCache;
    const nodes = [
      { kind: 'user', seq: 1, time: 1000, content: '在右侧栏做出 GitTree 事件树，泳道要能分叉。' },
      {
        kind: 'assistant', seq: 2, time: 2000, turn: 1, step: 1,
        blocks: [
          { kind: 'text', text: '先读规格，再改 client.js。' },
          { kind: 'tool-call', callId: 'demo-3', name: 'read', argsRaw: '{"path":"_specs/gittree/SPEC-client.md"}' },
        ],
      },
      demoTool(3, 3000, 'read', { path: '_specs/gittree/SPEC-client.md' }, { callTime: 2900 }),
      demoTool(4, 3100, 'grep', { pattern: 'buildRelayTree' }, { callTime: 3050 }),
      demoTool(5, 3200, 'glob', { pattern: 'dsh-git-tree/**' }, { callTime: 3150 }),
      demoTool(6, 4000, 'edit', { path: 'dsh-git-tree/client.js' }, { callTime: 3900 }),
      demoTool(7, 4500, 'todo_write', { todos: 5 }, { callTime: 4400 }),
      demoTool(8, 5000, 'pwsh', { command: 'git commit -m "feat: gittree"' }, { callTime: 4900 }),
      demoTool(9, 6000, 'pwsh', { command: 'git push origin main' }, { callTime: 5900 }),
      demoTool(10, 7000, 'pwsh', { command: 'pnpm test' }, { callTime: 6900 }),
      demoTool(11, 8000, 'pwsh', { command: 'node build.mjs' }, {
        callTime: 7900, isError: true, error: { message: 'ReferenceError: x is not defined' },
      }),
      demoTool(12, 9000, 'mcp__forma__export', { path: 'out/label.3mf' }, { callTime: 8900 }),
      demoTool(13, 10000, 'wait_agent', { agent: 'reviewer' }, { callTime: 9900 }),
      demoTool(14, 10500, 'send_message', { agent: 'reviewer', message: '看一下 diff' }, { callTime: 10400 }),
      demoTool(15, 11000, 'team_task_create', { subject: 'review client.js' }, { callTime: 10900 }),
      demoTool(16, 15000, 'subagent', { name: 'reviewer', prompt: '审查 client.js 的折叠算法与空心圆绘制，给修法' }, {
        callTime: 11500,
        content: [{ type: 'text', text: '8/8 通过；空心圆要用 SVG mask 挖洞，半径 6.5px' }],
      }),
      demoTool(17, 15500, 'skill', { name: 'code-reviewer' }, { callTime: 15400 }),
      {
        // 同一个助手步里并发派发两个子代理：演示「并行派发 → 扇出两条泳道」
        kind: 'assistant', seq: 22.5, time: 20300, turn: 3, step: 1,
        blocks: [
          { kind: 'text', text: 'tester 和 auditor 一起放出去。' },
          { kind: 'tool-call', callId: 'demo-23', name: 'team_dispatch', argsRaw: '{"name":"tester"}' },
          { kind: 'tool-call', callId: 'demo-24', name: 'team_dispatch', argsRaw: '{"name":"auditor"}' },
        ],
      },
      demoTool(23, 21500, 'team_dispatch', { name: 'tester', prompt: '把 headless 截图脚本跑一遍，回归三种圆圈' }, {
        callTime: 20500,
        content: [{ type: 'text', text: 'v7 截图已出：虚线分叉与合流清楚，三种圆圈可辨' }],
      }),
      demoTool(24, 24500, 'team_dispatch', { name: 'auditor', prompt: '审计交付物清单，挑出漏项' }, {
        callTime: 20500,
        content: [{ type: 'text', text: '漏了 docs/preview.svg 的打包声明，已补' }],
      }),
      {
        kind: 'assistant', seq: 18, time: 22000, turn: 2, step: 1,
        blocks: [{ kind: 'text', text: '两个子代理都回来了，diff 已合并。' }],
      },
      { kind: 'model-retry', seq: 19, time: 23000, attempt: 2, code: 'E_RATE_LIMIT' },
      { kind: 'compaction', seq: 20, time: 24000, reason: '上下文超过阈值' },
      { kind: 'command', seq: 21, time: 25000, command: '/clear' },
      { kind: 'turn-error', seq: 22, time: 26000, code: 'E_TIMEOUT', message: '上游 30s 未响应' },
    ];
    const runningCalls = [{
      callId: 'demo-live',
      name: 'subagent',
      turn: 3,
      step: 1,
      time: 20500,
      phase: 'start',
      argsRaw: '{"name":"watcher","brief":"在飞演示：持续盯日志，发现异常就报"}',
      subCalls: [],
      parentCallId: null,
    }];
    const catalog = [
      { id: 's-reviewer', childSessionId: 's-reviewer', name: 'reviewer', createdAt: 11500, mode: 'default' },
      { id: 's-tester', childSessionId: 's-tester', name: 'tester', createdAt: 20500, mode: 'default' },
    ];
    // 演示「子代理做了什么」：子会话 turnOutline 的形状
    const outlines = {
      's-reviewer': {
        settledMs: 132000,
        entries: [
          { turn: 1, prompt: '审一遍 client.js 的空心圆/泳道线叠压问题', response: '已核对 mask 半径，建议 6.5px' },
          { turn: 2, prompt: '把结论写成 review-lead.md', response: '8/8 PASS，6 条非阻断反驳点' },
        ],
      },
      's-tester': {
        settledMs: 0,
        entries: [
          { turn: 1, prompt: '在 headless 里跑 capture.py --tag v7', response: '' },
        ],
      },
    };
    demoCache = { nodes: nodes, runningCalls: runningCalls, catalog: catalog, outlines: outlines };
    return demoCache;
  }

  /* ===== 模块加载（factory 里才 require react） ===== */
  function loadModule() {
    if (typeof window === 'undefined') return;
    const loader = window.__ModuleLoader__;
    if (!loader || typeof loader.load !== 'function') return;
    window.__ModuleLoader__.load({
      id: '@local/dsh-git-tree',
      factory(require) {
        try { console.log('[git-tree] factory start'); } catch (e) { /* 日志不许抛 */ }
        const React = require('react');
        const h = React.createElement;
        const noop = function () {};
        function warn(ctx, message, err) {
          // 浏览器端没有 Host 的 logger 时也要留痕，否则“注册失败”会静默。
          try { console.warn('[git-tree] ' + message, err); } catch (e) { /* 日志不许抛 */ }
          try {
            if (ctx && ctx.logger && typeof ctx.logger.warn === 'function') {
              ctx.logger.warn('[git-tree] ' + message, err);
            }
          } catch (e) {
            /* 日志也不许抛 */
          }
        }

        function tipPos(x, y) {
          const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1200;
          const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800;
          return {
            left: Math.max(4, Math.min(x + 12, vw - 336)),
            top: Math.max(4, Math.min(y + 12, vh - 180)),
          };
        }

        /** glyph → 本地化后的 label/hint（tooltip 用）。 */
        function glyphMeta(glyph, lang) {
          const meta = GLYPHS[glyph] || GLYPHS.tool;
          const l = isLang(lang) ? lang : 'zh';
          return { label: t(l, meta.labelKey), hint: t(l, meta.hintKey) };
        }

        function laneOf(lanes, index, lang) {
          return lanes && lanes[index]
            ? lanes[index]
            : (lanes && lanes[0]) || { color: LANE_COLORS[0], label: t(isLang(lang) ? lang : 'zh', 'rowMainLane') };
        }

        /** 时间格式化：locale 跟当前语言走；非法 locale 会抛 RangeError，必须兜住。 */
        function timeStr(ms, lang) {
          if (typeof ms !== 'number' || !isFinite(ms)) return '';
          try {
            return new Date(ms).toLocaleTimeString(localeOf(lang));
          } catch (err) {
            try {
              return new Date(ms).toLocaleTimeString();
            } catch (e) {
              return '';
            }
          }
        }

        /* 图形：14×14 holder 里居中；--lc 由行内联覆盖为该行泳道色 */
        function renderGlyph(row, color) {
          const cls = 'gt-g ' + row.glyph + (row.glyph === 'test' && row.isError ? ' bad' : '');
          const style = { '--lc': color };
          let inner = null;
          if (row.glyph === 'app') {
            // 工具条调用：方形图标，用该软件的品牌色 + 它的缩写，一眼能认出是哪个工具
            const appStyle = { background: row.appColor || color };
            return h('span', { className: 'gt-g app' + (row.isError ? ' bad' : ''), style: appStyle },
              row.appGlyph || '•');
          }
          if (row.glyph === 'review') {
            inner = h('svg', { viewBox: '0 0 10 10', 'aria-hidden': 'true' },
              h('path', {
                d: 'M2 5.3 L4.2 7.4 L8.2 2.7',
                fill: 'none', stroke: color, strokeWidth: 1.6,
                strokeLinecap: 'round', strokeLinejoin: 'round',
              }));
          } else if (row.glyph === 'test') {
            inner = row.isError ? '✕' : '✓';
          } else if (row.glyph === 'error') {
            inner = '!';
          } else if (row.glyph === 'retry') {
            inner = '↻';
          }
          return h('span', { className: cls, style: style }, inner);
        }

        /* ErrorBoundary：组件崩了也绝不能把异常抛到 slot 外（会白屏整个入口） */
        class GitTreeBoundary extends React.Component {
          constructor(props) {
            super(props);
            this.state = { error: null };
          }
          static getDerivedStateFromError(error) {
            return { error: error };
          }
          componentDidCatch(error) {
            try {
              console.error('[git-tree] 渲染失败', error); // eslint 意义上的真异常才打
            } catch (e) {
              /* 无 console 也无所谓 */
            }
          }
          render() {
            const err = this.state && this.state.error;
            if (err) {
              const msg = err && err.message ? err.message : String(err);
              return h('div', { className: 'gt-fail' }, 'GitTree 渲染失败: ' + msg);
            }
            return this.props.children;
          }
        }

        const SEL_NODES = function (s) {
          return (s && s.legacy && s.legacy.nodes) || EMPTY;
        };
        const SEL_RUNNING = function (s) {
          return (s && s.legacy && s.legacy.runningCalls) || EMPTY;
        };

        function GitTreeInner(props) {
          props = props || {};
          const useChat = typeof props.useChat === 'function' ? props.useChat : null;
          const useProjection = typeof props.useProjection === 'function' ? props.useProjection : null;
          const useTabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo : null;
          const hasHooks = !!useChat;

          // 偏好：挂载时读一次 localStorage 作为初始 state（之后这四个值变化时写回）
          const prefsRef = React.useRef(null);
          if (prefsRef.current === null) prefsRef.current = readPrefs(prefsStorage());
          const initialPrefs = prefsRef.current;
          // 当前语言必须进 state，否则点「EN / 中」不会重渲染。
          // 判定顺序：显式 lang 键 → prefs.lang → navigator.language 前缀
          const langState = React.useState(function () {
            const stored = readLangKey(prefsStorage());
            const nav = typeof navigator !== 'undefined' ? navigator.language : undefined;
            return resolveLang(nav, stored !== null ? stored : initialPrefs.lang);
          });
          const lang = langState[0];
          const setLang = langState[1];
          // 搜索词：只过滤窗口内的行，不改 buildRelayTree 的截断语义
          const queryState = React.useState('');
          const query = queryState[0];
          const setQuery = queryState[1];
          const tt = function (key, vars) { return t(lang, key, vars); };

          const demoState = React.useState(!hasHooks); // 拿不到 hook 时直接演示数据兜底
          const demo = demoState[0];
          const setDemo = demoState[1];
          const followState = React.useState(initialPrefs.follow); // 自动跟随默认开
          const follow = followState[0];
          const setFollow = followState[1];
          const capsuleState = React.useState(false);
          const showCapsule = capsuleState[0];
          const setShowCapsule = capsuleState[1];
          const selState = React.useState(null);
          const selected = selState[0];
          const setSelected = selState[1];
          /* 跳转后闪一下的行 id（1.2s 后由定时器清空，见 flashRow） */
          const flashState = React.useState(null);
          const flashId = flashState[0];
          const setFlashId = flashState[1];
          const flashTimerRef = React.useRef(0);
          /* 图标 404 / 文件损坏过的 app id。用 Set 存在 state 里（不是每帧新建），
           * 更新走函数式 setState；命中就回落成 glyph 文字，别让破图占着格子。 */
          const iconBrokenState = React.useState(function () { return new Set(); });
          const iconBroken = iconBrokenState[0];
          const setIconBroken = iconBrokenState[1];
          const tipState = React.useState(null);
          const tip = tipState[0];
          const setTip = tipState[1];
          // 聚焦某条泳道（null = 全部）；总览把行高压扁成点阵
          const focusState = React.useState(null);
          const focusLane = focusState[0];
          const setFocusLane = focusState[1];
          const denseState = React.useState(initialPrefs.dense);
          const dense = denseState[0];
          const setDense = denseState[1];
          /* 「只显示最近 N 个子代理」：默认关闭（老用户行为不变），状态记进 prefs。 */
          const recentState = React.useState(initialPrefs.recentOnly === true);
          const recentOnly = recentState[0];
          const setRecentOnly = recentState[1];
          /* 视图：'tree' = 事件树（默认）| 'sessions' = 会话总览。记住上次的选择。 */
          const viewState = React.useState(function () {
            return readViewKey(prefsStorage()) === 'sessions' ? 'sessions' : 'tree';
          });
          const viewMode = viewState[0];
          const setViewMode = viewState[1];
          const sessionsOpen = viewMode === 'sessions';
          /* 会话总览的数据只在这里存：视图关掉就不再请求（没有轮询、没有后台刷新）。
           * 初始列表取上次的本地缓存 —— 打开视图先看到旧列表，再被刷新覆盖。 */
          const sessListState = React.useState(function () {
            return readSessionsCache(prefsStorage()) || EMPTY;
          });
          const sessList = sessListState[0];
          const setSessList = sessListState[1];
          const sessInfoState = React.useState(null);
          const sessInfo = sessInfoState[0];
          const setSessInfo = sessInfoState[1];
          /* 排序选择的初始值：读上次存的（没存过 / 坏值 / storage 抛错 → burn）。
           * 原来硬编码 'burn'，用户选了第 10 个键一刷新就丢（见 readSortKey 上面的注释）。 */
          const sessSortState = React.useState(function () { return readSortKey(prefsStorage()); });
          const sessSort = sessSortState[0];
          const setSessSort = sessSortState[1];
          const sessLoadingState = React.useState(false);
          const sessLoading = sessLoadingState[0];
          const setSessLoading = sessLoadingState[1];
          const sessErrorState = React.useState('');
          const sessError = sessErrorState[0];
          const setSessError = sessErrorState[1];
          const sessSelState = React.useState(null);
          const sessSel = sessSelState[0];
          const setSessSel = sessSelState[1];
          /* 「当前会话按 Enter」的那一句解释（见 sessionsSelfHint）：只在这一种情况下为 true。
           * 不常驻 —— 下一次已知操作（换行 / 预览别的会话 / 点行）就清掉，见 onSessionsKeyDown /
           * openSessionRow。为什么不用 alert：阻塞式对话框会打断键盘流，且浏览器里还带焦点陷阱。 */
          const sessSelfHintState = React.useState(false);
          const sessSelfHint = sessSelfHintState[0];
          const setSessSelfHint = sessSelfHintState[1];
          /* 一次 /stats 拿到的会话级指标：{ id, dispatch, callsPerTurn, retries } 或 null。带上 id 是为了
           * 换行时旧会话的数字不会冒充新会话的（拿到的 id 不一致就整条不显示）。
           * callsPerTurn / retries 都是同一次请求的顶层字段，新老 Host 差别就在这里：老 Host
           * 没有这些键 → undefined → 渲染函数返回空串 → 整条不渲染（不补 0、不占位）。 */
          const sessDispatchState = React.useState(null);
          const sessDispatch = sessDispatchState[0];
          const setSessDispatch = sessDispatchState[1];
          /* 搜索框 → Host 的 q：输入停顿 300ms 才换参数（不逐键打请求，也不在前端过滤） */
          const sessQueryState = React.useState('');
          const sessQuery = sessQueryState[0];
          const setSessQuery = sessQueryState[1];
          /* 刷新用的非变化计数器：q / sort 都没变时也能强制重取一次 */
          const sessNonceState = React.useState(0);
          const sessNonce = sessNonceState[0];
          const setSessNonce = sessNonceState[1];
          /* 「加载更早的会话」：一次点击只翻一页。
           * sessMoreGen 是「这一页还属于当前查询吗」的代号 —— 主请求换 sort/q/刷新、
           * 或关掉视图时 +1，过期的一页回来就整片丢弃（否则会追加到新排序的尾巴上）。 */
          const sessMoreLoadingState = React.useState(false);
          const sessMoreLoading = sessMoreLoadingState[0];
          const setSessMoreLoading = sessMoreLoadingState[1];
          const sessMoreErrorState = React.useState('');
          const sessMoreError = sessMoreErrorState[0];
          const setSessMoreError = sessMoreErrorState[1];
          const sessMoreGenRef = React.useRef(0);
          // 导出菜单：顶栏按钮下方的小菜单 + “已复制”1.5s 瞬时反馈
          const exportMenuState = React.useState(false);
          const exportMenu = exportMenuState[0];
          const setExportMenu = exportMenuState[1];
          const exportCopiedState = React.useState(false);
          const exportCopied = exportCopiedState[0];
          const setExportCopied = exportCopiedState[1];
          const exportWrapRef = React.useRef(null);
          const exportCopyTimer = React.useRef(0);
          // 「加载更早的事件」按钮的瞬时态：一次点击只翻一页，1.2s 内 disabled 防连点
          const olderLoadingState = React.useState(false);
          const olderLoading = olderLoadingState[0];
          const setOlderLoading = olderLoadingState[1];
          /* 实测过「点了也不涨行」的会话：本组件生命周期内记住，别让用户反复点一个死按钮。
           * 只探测一次（点击 → 3s → 出结论），不做轮询，符合「不给会话加压力」。 */
          const olderDeadState = React.useState(false);
          const olderDead = olderDeadState[0];
          const setOlderDead = olderDeadState[1];
          const nodeCountRef = React.useRef(0);
          const olderTimerRef = React.useRef(0);
          /* 「此刻是哪个会话」的活引用：请求发出时捕获 sessionId，响应/定时器回来时与它比对，
           * 不一致就整条丢弃（换会话复位只能清静止状态，清不掉在飞的闭包）。
           * 为什么必须用 ref：回调抓着的是**点击那一刻那次渲染**的闭包，里面的 props.sessionId
           * 永远停在 A；只有 ref 跟着最新一次渲染走。
           * 为什么在渲染期直接赋值而不是放进 useEffect：effect 是提交之后才跑的，
           * 「界面已经切到 B、effect 还没跑」那一小段里 A 的响应正好回来就会漏过去（ref 还是 A）。
           * 渲染期写 ref 在这里是幂等的（同一个 sessionId 反复写同一个值），不产生外部副作用。 */
          const liveSidRef = React.useRef(props.sessionId);
          liveSidRef.current = props.sessionId;
          /* 从磁盘补回的历史（GET /git-tree/history）：diskNodes 单独存，渲染时与实时节点合流。
           * diskNext = 下一页的 before；diskMore=false 是「磁盘历史已全部加载」的终态；
           * diskDead = 路由不可用 / 返回坏了 / 本机 Node 没有 zstd —— 一次结论，按钮隐藏并说明。 */
          const diskNodesState = React.useState(EMPTY);
          const diskNodes = diskNodesState[0];
          const setDiskNodes = diskNodesState[1];
          const diskNextState = React.useState(null);
          const diskNext = diskNextState[0];
          const setDiskNext = diskNextState[1];
          const diskMoreState = React.useState(true);
          const diskMore = diskMoreState[0];
          const setDiskMore = diskMoreState[1];
          const diskLoadingState = React.useState(false);
          const diskLoading = diskLoadingState[0];
          const setDiskLoading = diskLoadingState[1];
          const diskDeadState = React.useState(false);
          const diskDead = diskDeadState[0];
          const setDiskDead = diskDeadState[1];
          const diskReasonState = React.useState('');
          const diskReason = diskReasonState[0];
          const setDiskReason = diskReasonState[1];
          /* 这一次磁盘历史是不是只读到一部分（Host 的 incomplete 三态）：
           * null = 老 Host / 还没读过；true 才在说明条里说「本次只读到部分记录」。
           * 为什么单独一份 state：它管的是「数据全不全」，diskNodes 管的是「读到了几条」。 */
          const diskIncompleteState = React.useState(null);
          const diskIncomplete = diskIncompleteState[0];
          const setDiskIncomplete = diskIncompleteState[1];
          /* 只读预览另一个会话的事件树（不切会话）：null = 看当前会话的实时树。
           * 形状：{ id, status: 'loading'|'ok'|'empty'|'failed', nodes, totalRecords, hasMore, truncated, incomplete, reason }。
           * incomplete 是 Host 的三态：true 只读到一部分 / false 完整 / null 老 Host 没这个键（不知道）。
           * 状态放这里而不是塞进 diskNodes：两者语义不同（diskNodes 是「当前会话从磁盘补回来的分页」，
           * 预览是「另一个会话的整页只读快照」），混用会让「加载完整历史」按钮算错会话。 */
          const previewState = React.useState(null);
          const preview = previewState[0];
          const setPreview = previewState[1];
          /* 预览会话自己的翻页数据（点「加载更早的事件」补回来的那一串）。
           * 为什么单独一份 state：diskNodes 属于**当前会话**，预览的是**另一个会话**，
           * 两者混用会把两个会话的事件画进同一棵树（v1.30.0 注释里的那条硬规矩）。
           * 隔离方式：① 单独 state，永不与 diskNodes 互相赋值；
           * ② 状态里带 sid，读的时候一律过 previewPageOf 校验；
           * ③ 进预览 / 退出预览都把代数 +1 并清空，晚到的响应按代数丢弃（防竞态串会话）。 */
          const previewPageState = React.useState(null);
          const previewPage = previewPageState[0];
          const setPreviewPage = previewPageState[1];
          const previewPageGenRef = React.useRef(0);
          const previewIdRef = React.useRef('');

          // 导出菜单：点菜单外区域或按 Esc 关闭。只在打开时挂 document 监听，关掉就摘，
          // 不常驻 —— 面板被卸载/重挂时也不会留下野监听。
          React.useEffect(function () {
            if (!exportMenu) return undefined;
            if (typeof document === 'undefined' || !document.addEventListener) return undefined;
            const onDocDown = function (ev) {
              const wrap = exportWrapRef.current;
              const target = ev && ev.target;
              if (wrap && target && typeof wrap.contains === 'function' && wrap.contains(target)) return;
              setExportMenu(false);
            };
            const onDocKey = function (ev) {
              if (ev && ev.key === 'Escape') setExportMenu(false);
            };
            document.addEventListener('mousedown', onDocDown);
            document.addEventListener('keydown', onDocKey);
            return function () {
              try { document.removeEventListener('mousedown', onDocDown); } catch (err) { /* ignore */ }
              try { document.removeEventListener('keydown', onDocKey); } catch (err) { /* ignore */ }
            };
          }, [exportMenu]);

          // 卸载时清掉「已复制」的复原定时器，避免定时器打到已卸载的组件上
          React.useEffect(function () {
            return function () {
              try { if (exportCopyTimer.current) clearTimeout(exportCopyTimer.current); } catch (err) { /* ignore */ }
            };
          }, []);

          // 卸载时也清掉「闪一下」的定时器（否则回调会打到已卸载的组件上）
          React.useEffect(function () {
            return function () {
              try { if (flashTimerRef.current) clearTimeout(flashTimerRef.current); } catch (err) { /* ignore */ }
            };
          }, []);

          const scrollRef = React.useRef(null);
          const rootRef = React.useRef(null);
          const mountGuardRef = React.useRef(0);
          const lastTipPos = React.useRef({ x: -999, y: -999 });
          // 面板实际宽度：泳道列距按可用宽度自适应，保证右侧文字永远留在可视区
          const [panelW, setPanelW] = React.useState(0);
          // 子会话的 turnOutline（子代理「做了什么」）：{ laneId: { entries, settledMs } }
          const [outlines, setOutlines] = React.useState(null);
          const outlineFetched = React.useRef({});
          // 上方工具条：配置来自 Host 的 apps.json；本机调用记录按会话存在 localStorage
          const [apps, setApps] = React.useState(FALLBACK_APPS);
          const [calls, setCalls] = React.useState(EMPTY);
          const [appMsg, setAppMsg] = React.useState(null);
          // 工具条配置来源：整个 /git-tree/apps 响应体（source/error 决定提示条）
          const [appsPayload, setAppsPayload] = React.useState(null);
          // 提示条是否已被用户点掉：只隐藏，不清 payload（刷新页面会再出现）
          const [appsNoticeDismissed, setAppsNoticeDismissed] = React.useState(false);
          /* 版本诊断（GET /git-tree/health 的 stale / repoVersion / version）：只在挂载时拉一次。
           * 版本在进程生命周期内不会变，拉一次就够 —— 绝不轮询、不加定时器，失败静默。
           * props.health 是宿主 / 自测的注入点（真实环境没有这个 prop，走下面的 fetch）。 */
          const [health, setHealth] = React.useState(function () {
            return props.health && typeof props.health === 'object' && !Array.isArray(props.health)
              ? props.health : null;
          });
          /* 提示条被点掉后记住：键带 repoVersion + 动作类型（下次真升级 / 换个动作会重新提示），
           * 只读，不写。提前算好文案：lastDiag 的依赖数组在下面更早的位置求值，
           * 晚声明会踩 const 的 TDZ。 */
          const staleInfo = staleNotice(health, lang);
          const staleText = staleInfo.text;
          const staleKind = staleInfo.kind;
          const [staleDismissed, setStaleDismissed] = React.useState(function () {
            return readStaleDismissed(
              health && typeof health.repoVersion === 'string' ? health.repoVersion : '',
              staleKind,
            );
          });
          const staleRepo = staleText && health && typeof health.repoVersion === 'string'
            ? health.repoVersion.trim() : null;
          const showStale = !!staleText && !staleDismissed;
          React.useEffect(function () {
            if (typeof fetch !== 'function') return undefined;
            // 宿主 / 自测已经注入过初始值就不再拉（真实环境没有这个 prop）
            if (props.health && typeof props.health === 'object' && !Array.isArray(props.health)) return undefined;
            let cancelled = false;
            try {
              fetch('/git-tree/health', { credentials: 'same-origin' })
                .then(function (r) { return r && r.ok ? r.json() : null; })
                .then(function (data) {
                  if (cancelled || !data || typeof data !== 'object' || Array.isArray(data)) return;
                  // 老 Host 没有 repoVersion / stale：存 null，面板静默（与升级前行为一致）。
                  // clientStale 缺键时存 null（typeof null !== 'boolean'）——判定时按老语义只看
                  // stale，绝不把「没这个键」当成 false，否则真该重启的提示会被静默掉。
                  const nextHealth = {
                    version: typeof data.version === 'string' ? data.version : null,
                    repoVersion: typeof data.repoVersion === 'string' ? data.repoVersion : null,
                    stale: data.stale === true,
                    clientStale: typeof data.clientStale === 'boolean' ? data.clientStale : null,
                  };
                  setHealth(nextHealth);
                  // 挂载时还不知道版本，拿不到记忆键；拿到 repoVersion 后补读一次（连动作类型一起），
                  // 否则「上次已经点掉过这个版本」会在每次刷新后重新冒出来。
                  setStaleDismissed(readStaleDismissed(
                    typeof nextHealth.repoVersion === 'string' ? nextHealth.repoVersion : '',
                    staleNoticeKind(nextHealth),
                  ));
                })
                .catch(function () { /* 没装 Host 路由就静默 */ });
            } catch (err) { /* 环境没有可用 fetch 就算了 */ }
            return function () { cancelled = true; };
          }, []);
          const beamSvgRef = React.useRef(null);
          const beamRef = React.useRef(null);
          React.useEffect(function () {
            const el = rootRef.current;
            if (!el || typeof ResizeObserver !== 'function') {
              if (el && el.clientWidth) setPanelW(el.clientWidth);
              return;
            }
            const read = function () {
              const w = el.clientWidth || 0;
              setPanelW(function (prev) { return Math.abs(prev - w) < 2 ? prev : w; });
            };
            read();
            const ro = new ResizeObserver(read);
            ro.observe(el);
            return function () { try { ro.disconnect(); } catch (err) { /* ignore */ } };
          }, []);

          // 光线层只建一次；组件卸载时销毁，避免残留 SVG 与 rAF
          React.useEffect(function () {
            beamRef.current = createBeamLayer(beamSvgRef.current);
            return function () {
              if (beamRef.current) { beamRef.current.destroy(); beamRef.current = null; }
            };
          }, []);

          // 偏好写回：首次挂载不写（否则会把「auto 语言」固化成当前语言）
          const prefsReadyRef = React.useRef(false);
          React.useEffect(function () {
            if (!prefsReadyRef.current) {
              prefsReadyRef.current = true;
              return;
            }
            writePrefs(prefsStorage(), {
              lang: lang, dense: dense, follow: follow, focusLane: focusLane, recentOnly: recentOnly,
            });
          }, [lang, dense, follow, focusLane, recentOnly]);

          /* 排序选择写回（v1.58.0）：依赖只有 sessSort，所以**只在排序真的变了**时写一次；
           * 首次挂载跳过 —— 那一刻的值本来就是从 storage 读回来的，再写一遍是空转。
           * 写失败（隐私模式 / 配额满）由 writeSortKey 自己吞掉，不影响界面。 */
          const sortReadyRef = React.useRef(false);
          React.useEffect(function () {
            if (!sortReadyRef.current) {
              sortReadyRef.current = true;
              return;
            }
            writeSortKey(prefsStorage(), sessSort);
          }, [sessSort]);

          // 本机调用记录跟着会话走
          React.useEffect(function () {
            if (demo) return;
            setCalls(readCalls(props.sessionId));
          }, [props.sessionId, demo]);
          /* 「从磁盘补回的历史」跟着会话走：diskNodes / diskNext 是**当前会话**的分页，
           * 换会话不复位就会把上一个会话的游标（before=<A 的 seq>）发到新会话上 —— Host 按 before
           * 回空页 + hasMore=false，按钮于是永久变「磁盘历史已全部加载」，新会话静默看不到自己的
           * 磁盘历史（实测：B 会话点「加载更早」发的是 A 的 before=3）。
           * 依赖只有 sessionId，**故意不放 demo**：放进来后「演示」开关一关就会清掉本会话已加载的
           * 磁盘历史（同一会话内的行为必须一个字节都不变）；挂载那一次是空转（复位值 = 各 useState 初值）。
           * 也绝不放 diskNodes / diskNext：那会让「刚加载的这一页」自己把自己清掉，翻页当场就坏。 */
          React.useEffect(function () {
            if (demo) return;
            setDiskNodes(DISK_RESET.nodes);
            setDiskNext(DISK_RESET.next);
            setDiskMore(DISK_RESET.more);
            setDiskDead(DISK_RESET.dead);
            setDiskReason(DISK_RESET.reason);
            setDiskIncomplete(DISK_RESET.incomplete);
            /* 在飞的灯也一起收：A 的响应回来时会被归属检查整页丢弃，它不会再替 B 把
             * 这两个灯关掉 —— 不在这里收，B 的按钮就永远停在「加载中…」。
             * 反向的误判（B 自己的请求在飞、却被 A 的响应提前解禁）同样不会发生：
             * A 的响应在第一个 setter 之前就 return 了，一个灯都不碰。 */
            setDiskLoading(DISK_RESET.loading);
            setOlderLoading(DISK_RESET.olderLoading);
            /* loadEarlierOnce 那个 3s 探测属于发起它的会话（它比对的是那个会话的行数），
             * 换会话必须连定时器一起作废，否则到点会给新会话判一个「翻不动」（olderDead=true），
             * 新会话的「加载更早」按钮就永久禁用。 */
            try {
              if (olderTimerRef.current) { clearTimeout(olderTimerRef.current); olderTimerRef.current = 0; }
            } catch (err) { /* ignore */ }
            setOlderDead(DISK_RESET.olderDead);
          }, [props.sessionId]);

          // 工具条清单：优先用 Host 的 apps.json，取不到就退回内置的四个
          React.useEffect(function () {
            if (typeof fetch !== 'function') return;
            let cancelled = false;
            fetch('/git-tree/apps', { credentials: 'same-origin' })
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (data) {
                if (cancelled || !data || typeof data !== 'object') return;
                // 整个响应体都留下来：source 说明「是不是示例配置」，error 说明「为什么解析失败」
                setAppsPayload(data);
                if (!Array.isArray(data.apps) || !data.apps.length) return; // 空清单继续用内置兜底
                setApps(data.apps);
              })
              .catch(function () { /* 没装 Host 路由就继续用兜底清单 */ });
            return function () { cancelled = true; };
          }, []);

          /* 搜索框 → q 的防抖：只在会话视图里生效；输入停顿 300ms 才换成 Host 参数，
           * 不逐键打请求（一次输入只等于一次请求）。 */
          React.useEffect(function () {
            if (!sessionsOpen) return undefined;
            const next = query.trim();
            if (next === sessQuery) return undefined;
            const timer = setTimeout(function () { setSessQuery(next); }, 300);
            return function () { clearTimeout(timer); };
          }, [sessionsOpen, query, sessQuery]);

          /* 会话总览的唯一请求入口：进视图才发，sort / q / 刷新变化才重发，关掉立即停。
           * 失败（非 200 / JSON 坏 / 网络错 / 环境没有 fetch）只写一行可读提示：不抛、不白屏、
           * 不留半截列表 —— 这也是本插件「绝不自动加压」的一部分。 */
          React.useEffect(function () {
            if (!sessionsOpen) return undefined;
            let cancelled = false;
            /* 新一代查询：作废在飞的翻页页（代号 +1），并先把上一轮的「还有更多」清掉 ——
             * 换排序 / 换搜索词时，旧按钮指向的 offset 属于旧的列表，点下去会追加错行。 */
            sessMoreGenRef.current += 1;
            setSessMoreLoading(false);
            setSessMoreError('');
            setSessInfo(function (prev) {
              return prev && prev.hasMore === true ? Object.assign({}, prev, { hasMore: false }) : prev;
            });
            setSessLoading(true);
            setSessError('');
            const fail = function (why) {
              if (cancelled) return;
              setSessLoading(false);
              setSessError(why || 'failed');
            };
            if (typeof fetch !== 'function') { fail('unsupported'); return undefined; }
            // 首页：offset 0（sessionsListUrl 不会把 0 写进 URL，与改动前的 URL 逐字相同）
            const url = sessionsListUrl(sessSort, 'desc', SESSIONS_PAGE_LIMIT, 0, sessQuery);
            try {
              fetch(url, { credentials: 'same-origin' })
                .then(function (res) {
                  if (!res || res.ok !== true) throw new Error(res && res.status ? 'HTTP ' + res.status : 'bad-response');
                  return res.json();
                })
                .then(function (data) {
                  if (cancelled) return;
                  if (!data || typeof data !== 'object' || !Array.isArray(data.sessions)) throw new Error('bad-json');
                  setSessLoading(false);
                  setSessError('');
                  setSessList(data.sessions);
                  setSessInfo({
                    root: typeof data.root === 'string' ? data.root : '',
                    total: num(data.total, data.sessions.length),
                    missing: num(data.missing, 0),
                    scanned: num(data.scanned, 0),
                    truncated: data.truncated === true,
                    partial: data.partial === true,
                    /* 会话目录还不存在（全新用户）＝正常起点，不是「读不到」。
                     * 只认布尔 true：老 Host 没这个键、坏形状（"true" / 1）一律按 false，
                     * 行为与升级前逐字一致（见 sessionsEmptyNotice）。 */
                    rootAbsent: data.rootAbsent === true,
                    /* 还有下一页吗：只认 Host 明确的 true。老 Host 没有这个键 →
                     * undefined → false → 按钮不出现（降级行为与改动前完全一致）。 */
                    hasMore: sessionsHasMore(data),
                    /* 本次窗口里几行没统计（Host：statsMissing，整数）。原样存下来、
                     * 判据只在 sessionsStatsMissingNote 一处做（缺失 / 坏形状一律不解释）。
                     * 口径是**首页那一次扫描窗口**：翻页拉来的更早会话不在这个数里，
                     * 那些行自己带 statsReady=false（见 sessStatCell），行级标号照样在。 */
                    statsMissing: data.statsMissing,
                  });
                  writeSessionsCache(prefsStorage(), data.sessions);
                })
                .catch(function (err) { fail(err && err.message ? err.message : 'failed'); });
            } catch (err) {
              fail(err && err.message ? err.message : 'failed');
            }
            return function () { cancelled = true; };
          }, [sessionsOpen, sessSort, sessQuery, sessNonce]);

          /* 派发结构的唯一请求入口：会话视图打开**且选中了某一行**才发；换行 / 刷新按钮才重发。
           * 没有轮询、关掉就停 —— 和会话列表同一条「不给会话加压」的规矩。
           * 失败一律静默：老 Host 没有 dispatch 字段、路由不存在、网络错，都是**正常**的
           * （旧版本本来就没有这个功能）：不抛、不刷 console、不留占位。 */
          React.useEffect(function () {
            if (!sessionsOpen || !sessSel) {
              // 关视图 / 取消选中：清掉，避免下次打开时先闪一下上一个会话的数字
              setSessDispatch(null);
              return undefined;
            }
            let cancelled = false;
            // 换行瞬间先把旧数字换成「还在拿」的空位（同 id 不重设，避免无谓重渲染）
            setSessDispatch(function (prev) {
              return prev && prev.id === sessSel
                ? prev
                /* 还在拿：四个键都先换成 null（「没拿到」），不是补默认值——
                 * null 在渲染函数里同样是整条不渲染，和「老 Host 没这个键」区别只在请求是否已回。 */
                : { id: sessSel, dispatch: null, callsPerTurn: null, retries: null };
            });
            if (typeof fetch !== 'function') return undefined;
            const url = '/git-tree/stats?sessionId=' + encodeURIComponent(sessSel);
            try {
              fetch(url, { credentials: 'same-origin' })
                .then(function (res) { return res && res.ok === true ? res.json() : null; })
                .then(function (data) {
                  if (cancelled) return;
                  const d = data && typeof data === 'object' ? data.dispatch : null;
                  /* callsPerTurn 原样传给渲染函数，**不在这里补默认值**：null / 缺失 / 坏形状
                   * 由 callsPerTurnText 统一判空（补 0 就是把「没测出来」画成「每轮 0 次」）。 */
                  const cpt = data && typeof data === 'object' ? data.callsPerTurn : undefined;
                  /* retries 同样原样透传：null / 缺失 / 坏形状由 retrySummaryText 统一判空，
                   * 这里绝不补 { total: 0 }（补 0 就是把「没测出来」画成「0 次重试」）。 */
                  const rt = data && typeof data === 'object' ? data.retries : undefined;
                  setSessDispatch({
                    id: sessSel,
                    dispatch: d && typeof d === 'object' ? d : null,
                    callsPerTurn: cpt,
                    retries: rt,
                  });
                })
                .catch(function () { /* 老 Host / 网络错：静默当成没有，不显示 */ });
            } catch (err) { /* fetch 同步抛错也不许穿透到渲染 */ }
            return function () { cancelled = true; };
          }, [sessionsOpen, sessSel, sessNonce]);

          /* 预览请求：只在「正在预览且还没出结果」时发一次。一次点击一次请求，
           * 不轮询、不自动翻页 —— 和会话列表同一条「不给会话加压」的规矩。
           * 失败一律落成 status:'failed' + reason，横幅与树区都如实说明，绝不假装成功。 */
          const previewKey = preview
            ? previewIdOf(preview) + '|' + String(preview.status || '')
            : '';
          React.useEffect(function () {
            if (!preview) return undefined;
            const sid = previewIdOf(preview);
            if (!sid || preview.status !== 'loading') return undefined;
            let cancelled = false;
            const finish = function (patch) {
              if (cancelled) return;
              setPreview(function (prev) {
                if (!prev || previewIdOf(prev) !== sid) return prev;
                return Object.assign({}, prev, patch);
              });
            };
            let fetchFn = null;
            try {
              if (typeof fetch === 'function') fetchFn = fetch;
              else if (typeof window !== 'undefined' && typeof window.fetch === 'function') fetchFn = window.fetch;
            } catch (err) { fetchFn = null; }
            if (!fetchFn) { finish({ status: 'failed', reason: 'unsupported' }); return undefined; }
            const url = '/git-tree/history?sessionId=' + encodeURIComponent(sid)
              + '&limit=' + PREVIEW_PAGE_LIMIT;
            let req = null;
            try {
              req = fetchFn(url, { credentials: 'same-origin' });
            } catch (err) {
              finish({ status: 'failed', reason: 'failed' });
              return undefined;
            }
            if (!req || typeof req.then !== 'function') {
              finish({ status: 'failed', reason: 'failed' });
              return undefined;
            }
            req.then(function (res) {
              if (!res || res.ok !== true) {
                const code = res && typeof res.status === 'number' ? res.status : 0;
                /* 404 = Host 里没这个会话（或老 Host 没这条路由）：两种都读不到，如实说，
                 * 别拿一个空树冒充「这个会话没有事件」。 */
                throw new Error(code === 404 ? 'not-found' : (code ? 'HTTP ' + code : 'bad-response'));
              }
              return res.json();
            }).then(function (data) {
              if (data && data.degraded === true) {
                finish({ status: 'failed', reason: 'degraded', nodes: EMPTY });
                return;
              }
              if (!data || data.ok !== true || !Array.isArray(data.nodes)) {
                finish({ status: 'failed', reason: 'bad-json', nodes: EMPTY });
                return;
              }
              const nodes = data.nodes;
              const totalRecords = typeof data.totalRecords === 'number' && isFinite(data.totalRecords)
                ? data.totalRecords : null;
              const hasMore = data.hasMore === true;
              const truncated = data.truncated === true;
              /* 三态存下来，绝不压成 false：false（完整）与缺失（老 Host，不知道）是两件事，
               * 渲染时只判 === true，所以缺失时一条新文案都不会出现。 */
              const incomplete = typeof data.incomplete === 'boolean' ? data.incomplete : null;
              if (!nodes.length) {
                /* 空不是 bug：这个会话的记录被压缩修剪光了（或目录读不到）。如实说明，
                 * 绝不让它走到「还没有事件 / 开始一次对话后…」那句（那是在骗人）。
                 * 两种空必须分开：incomplete=true 是「这次没读出来」，否则才是真的读不到记录 ——
                 * 所以这里把 incomplete 一起存进状态，由 previewNoteText / previewEmptyTitleKey 判。 */
                finish({
                  status: 'empty', nodes: EMPTY, totalRecords: totalRecords,
                  hasMore: hasMore, truncated: truncated, incomplete: incomplete, reason: '',
                });
                return;
              }
              /* 第一页的 nextBefore / hasMore 先记进翻页状态（后续「加载更早」用它当 before）。
               * 老 Host 不返回 nextBefore 时 previewNextBefore 退回「已加载的最小 seq」；
               * 两条都拿不到，点击时如实置「没有位置可翻」，绝不猜一个数字。 */
              if (hasMore) {
                const seedNext = typeof data.nextBefore === 'number' && isFinite(data.nextBefore)
                  ? data.nextBefore : null;
                previewPageGenRef.current += 1;
                setPreviewPage(function (prev) {
                  const base = previewPageOf(prev, sid);
                  return {
                    sid: sid,
                    nodes: base && Array.isArray(base.nodes) ? base.nodes : EMPTY,
                    next: seedNext,
                    more: true,
                    loading: false, dead: false, reason: '',
                  };
                });
              }
              finish({
                status: 'ok', nodes: nodes, totalRecords: totalRecords,
                hasMore: hasMore, truncated: truncated, incomplete: incomplete, reason: '',
              });
            }).catch(function (err) {
              const msg = err && typeof err.message === 'string' ? err.message : 'failed';
              finish({ status: 'failed', reason: msg, nodes: EMPTY });
            });
            return function () { cancelled = true; };
          }, [previewKey]);

          // 这几个 prop 要么一直在、要么一直没有，所以条件调用是安全的（见 SPEC 三）
          const chatNodes = useChat ? useChat(SEL_NODES) : EMPTY;
          const chatRunning = useChat ? useChat(SEL_RUNNING) : EMPTY;
          const catalog = useProjection ? useProjection('subagentCatalog') : undefined;
          const tabInfo = useTabInfo ? useTabInfo() : undefined;

          // 当前会话所属工作区的目录（给工具条的 {cwd} 用）
          const useWorkspaces = typeof props.useWorkspaces === 'function' ? props.useWorkspaces : null;
          const SEL_WS_PATH = function (s) {
            if (!s || !Array.isArray(s.items)) return '';
            const sid = props.sessionId;
            for (let i = 0; i < s.items.length; i += 1) {
              const w = s.items[i];
              if (w && Array.isArray(w.sessionIds) && sid && w.sessionIds.indexOf(sid) >= 0) return w.path || '';
            }
            return '';
          };
          const workspacePath = useWorkspaces ? useWorkspaces(SEL_WS_PATH) : '';

          /* 只读预览：状态里真有 id 才算预览中（坏形状一律当没在预览，回落到当前会话）。
           * 预览优先于演示：两者都开时预览说话（进预览时也已经把 demo 关掉了，这里再兜一层）。 */
          const previewActive = previewIdOf(preview) !== '';
          const previewNodes = previewActive && Array.isArray(preview.nodes) ? preview.nodes : EMPTY;
          // 当前预览会话 id：翻页回调用它判竞态（每帧同步，闭包里读到的永远是最新的那个）
          previewIdRef.current = previewActive ? previewIdOf(preview) : '';
          /* 预览会话的翻页节点：sid 对不上就是空数组（previewPageOf 保证），绝不串会话 */
          const previewPageOwned = previewActive ? previewPageOf(previewPage, previewIdOf(preview)) : null;
          const previewPageNodesArr = previewActive ? previewPageNodes(preview, previewPage) : EMPTY;
          const previewPageLoading = !!(previewPageOwned && previewPageOwned.loading === true);
          // 翻页失败/降级的说明（成功、进行中、没翻过都是空串 → 不占位）
          const previewPageNote = previewPageNoteText(previewPageOwned, lang);
          /* 「加载更早」按钮的出现条件：真的在预览 + 第一页说了还有更早（truncated/hasMore）
           * + 没被判定失败/到底。降级（老 Host / 没 fetch / 请求失败）时按钮收起，原因写在横幅上。 */
          const previewCanPage = previewActive
            && String(preview && preview.status ? preview.status : '') === 'ok'
            && previewNodes.length > 0
            && (preview.truncated === true || preview.hasMore === true)
            && !(previewPageOwned && previewPageOwned.dead === true)
            && !(previewPageOwned && previewPageOwned.more === false);
          const demoData = !previewActive && demo ? getDemoData() : null;
          const sourceNodes = previewActive ? previewNodes : (demo ? demoData.nodes : chatNodes);
          const sourceRunning = previewActive ? EMPTY : (demo ? demoData.runningCalls : chatRunning);
          /* 另一会话拿不到 subagentCatalog（那是当前会话的投影）：泳道退回 callId ——
           * 可接受的降级，绝不为了好看去伪造目录（见 buildRelayTree 里 entry 为 null 的兜底）。 */
          const sourceCatalog = previewActive ? EMPTY : (demo ? demoData.catalog : catalog);

          /* 重会话降档判定：只比较节点数组长度（O(1)），不遍历。
           * heavyRef 给「发现/回看子代理」的 effect 用 —— 那个 effect 只依赖 sessionId，
           * 用 ref 才能读到渲染时的最新判定，又不用为它重启整个轮询。 */
          const heavy = (Array.isArray(sourceNodes) ? sourceNodes.length : 0) > HEAVY_NODES;
          const heavyRef = React.useRef(false);
          heavyRef.current = heavy;

          /* 整树 memo 改用「便宜签名」而不是数组引用：DSH 的 store 很可能每次更新都换数组
           * 引用，内容没变也会整树重建（重会话上这是最大的一笔开销）。
           * sig 覆盖 buildRelayTree 的全部入参（sessionId 防换会话撞签；末尾两条节点的指纹
           * 用于兜住流式回复；
           * outlines / calls 带内容指纹，因为它们是「条数不变、内容变长/变状态」）。
           * 反向要求更重要：sig 一变必定重建 —— 宁可多建，不能显示旧数据。 */
          const nodeArr = Array.isArray(sourceNodes) ? sourceNodes : EMPTY;
          // 「点一次翻一页」要判断行数有没有涨，所以每帧把当前节点数记到 ref（onClick 里读的是最新值）
          nodeCountRef.current = nodeArr.length;
          const runArr = Array.isArray(sourceRunning) ? sourceRunning : EMPTY;
          const catalogArr = Array.isArray(sourceCatalog) ? sourceCatalog : EMPTY;
          const outlineSrc = previewActive ? EMPTY : (demo ? demoData.outlines : outlines);
          const callSrc = (previewActive || demo) ? EMPTY : calls;
          const treeSig = [
            props.sessionId || '',
            /* 预览：同一个 props.sessionId 下换的是「看谁的树」——
             * 不带这两项，换一个预览对象（节点数/tail 恰好相同）就会撞签、显示上一个会话的树。 */
            previewActive ? 'preview' : 'self',
            previewActive ? previewIdOf(preview) + ':' + String(preview.status || '') : '',
            /* 预览翻页同样要进签名：翻回来几页必须重建树（同 diskNodes 那两行的道理：
             * 条数 + 第一条的 seq 兜住「同一页内容变了」） */
            previewPageNodesArr.length,
            previewPageNodesArr.length ? String(historySeqOf(previewPageNodesArr[0]) === null ? '' : historySeqOf(previewPageNodesArr[0])) : '',
            previewPageOwned ? String(previewPageOwned.more === false ? 'end' : 'more') : '',
            nodeArr.length,
            nodeTailSig(nodeArr.length > 1 ? nodeArr[nodeArr.length - 2] : null),
            nodeTailSig(nodeArr.length ? nodeArr[nodeArr.length - 1] : null),
            runArr.length,
            runArr.length && runArr[runArr.length - 1] ? (runArr[runArr.length - 1].callId || '') : '',
            catalogArr.length,
            // 目录项也带上名字：子代理名可能比条目晚到（同一个 id、label 变了）
            catalogArr.map(function (e) {
              return e ? String(e.childSessionId || e.id || '') + ':' + String(e.name || e.label || '') : '';
            }).join(','),
            outlineSignature(outlineSrc),
            callsSignature(callSrc),
            /* 磁盘历史一旦并进来，签名必须跟着变，否则加载完不会重建树（最容易漏的一处）：
             * 条数 + 最后一个磁盘节点的 seq（同一页内容变了也能兜住）。 */
            diskNodes.length,
            diskNodes.length ? String(historySeqOf(diskNodes[diskNodes.length - 1]) === null ? '' : historySeqOf(diskNodes[diskNodes.length - 1])) : '',
            lang,
            demo ? 'demo' : 'live',
            heavy ? 'heavy' : 'light',
          ].join('|');
          const treeCacheRef = React.useRef({ sig: '', tree: null });
          const tree = React.useMemo(function () {
            const cached = treeCacheRef.current;
            if (cached && cached.tree && cached.sig === treeSig) return cached.tree;
            /* 行数上限：真从磁盘补回历史后，按已加载条数抬档（historyBudget 有硬上限 3000，
             * 防止 DOM 爆掉）；还没补的时候维持原来的降档逻辑（重会话 600 / 常规 1200）。 */
            /* 预览的是**另一个会话**：diskNodes 属于当前会话，绝不能并进来（会画出两个会话混在一起的东西）。 */
            /* 预览的翻页节点也抬档：翻回多少条就按多少条给行上限（historyBudget 硬上限 3000）。
             * 没翻页时维持原来的降档逻辑（重会话 600 / 常规 1200），横幅也照旧说「只加载了最近 N 条」。 */
            const rowCap = previewActive
              ? (previewPageNodesArr.length > 0
                ? historyBudget(previewPageNodesArr.length + nodeArr.length).maxRows
                : (heavy ? HEAVY_MAX_ROWS : MAX_ROWS))
              : (diskNodes.length > 0
                ? historyBudget(diskNodes.length).maxRows
                : (heavy ? HEAVY_MAX_ROWS : MAX_ROWS));
            /* 磁盘历史在前、实时节点在后：同一 seq 保留实时那份（mergeHistoryNodes 的「已存在优先」）。
             * 预览时**只并它自己那个会话的翻页节点**（previewPageNodesArr 已按 sid 校验），
             * diskNodes 一行都不并进来 —— 两个会话的事件绝不混进同一棵树。 */
            const treeNodes = previewActive
              ? (previewPageNodesArr.length > 0 ? mergeHistoryNodes(previewPageNodesArr, sourceNodes) : sourceNodes)
              : (diskNodes.length > 0 ? mergeHistoryNodes(diskNodes, sourceNodes) : sourceNodes);
            const built = buildRelayTree(
              treeNodes, sourceRunning, sourceCatalog,
              outlineSrc,
              callSrc,
              lang,
              { maxRows: rowCap, demo: demo === true },
            );
            treeCacheRef.current = { sig: treeSig, tree: built };
            return built;
          }, [treeSig]);
          const fullRows = tree.rows || EMPTY;
          const fullLanes = tree.lanes || [];
          /* 「最近 N 个子代理」：过滤只发生在显示层 —— 树一定先用全量节点建好，
           * 再裁掉不显示的子代理泳道。下面所有下游（泳道卡片 / 行 / 光束 / 导出 / lastDiag）
           * 一律用 rows / lanes 这份**过滤后**的数据，别只换一处（只换一处会画错或越界）。 */
          const recentView = React.useMemo(function () {
            return recentOnly ? recentLanesFilter(fullRows, fullLanes, RECENT_LANE_LIMIT) : null;
          }, [recentOnly, fullRows, fullLanes]);
          const rows = recentView ? recentView.rows : fullRows;
          const lanes = recentView ? recentView.lanes : fullLanes;
          const hiddenLanes = recentView ? recentView.hiddenLanes : 0;
          const truncated = tree.truncated || 0;
          /* 「已折叠更早的 N 个事件」承诺的是事件数：被折叠的合并行各代表 N 条原始事件，
           * tree.truncated 只是折叠后的行数（内部/向后兼容仍保留）。老缓存没有该键时回退行数，
           * 绝不能显示成 0 让提示凭空消失。 */
          const hiddenEvents = num(tree.hiddenEvents, truncated);
          const compactions = tree.compactions || 0;
          // 窗口内压缩合计切掉的 token（老 Host 不带 tokens 时恒为 0 → 底部整条不出现）
          const compactTokens = num(tree.compactTokens, 0);
          /* 压缩节奏：单次代价看不出「在加速还是稳定」，间隔序列才看得出。
           * 样本 < 6 次一律 unknown → 文案为空 → 底部整条不渲染（不显示「未知」占位）。 */
          const rhythm = compactionRhythm(tree.compactionSeqs);
          const rhythmText = compactionRhythmText(rhythm, lang);
          const showRhythm = rhythmText !== '';
          // 火花线数据：没有 tokens 的老 Host 也画（等高细线），所以这里不做 tokens 判空
          const rhythmMarks = tree.compactionMarks || EMPTY;
          /* 压缩有效性：节奏只回答「多频繁」，成功率 + 收益比才回答「有没有用」。
           * tokens 按 seq 升序从上一步的 compactionMarks 里取（不新增 buildRelayTree 的返回键）。 */
          /* marks 里每一条压缩都有一项（没切出 tokens 的补 0，火花线要用它画等高低线）。
           * 如果直接拿它当 tokens 传进去，tokens.length === starts.length 会让 successRate **恒为 1** ——
           * 那就永远判不出 failing，等于把「压缩根本没产出」这件事静默吞掉。
           * 所以只取真的切出来东西的那些：没有 tokens 的那次压缩就是没产出的那次。 */
          const effectTokens = [];
          for (const m of rhythmMarks) {
            if (m && typeof m.tokens === 'number' && m.tokens > 0) effectTokens.push(m.tokens);
          }
          const effect = compactionEffectiveness(tree.compactionSeqs, effectTokens, rhythm);
          const effectText = compactionEffectText(effect, lang);
          const showEffect = effectText !== '';
          /* 最慢的一轮：底部一条「最慢一轮：第 N 轮，X」+ 点了滚到那一行并高亮。
           * 数据来自树本身（窗口内 durationMs 最大的 turn-end）；老 Host 没有 durationMs
           * → slowest 为 null → 整条不渲染（绝不显示「最慢一轮：—」这种占位）。 */
          const slowest = tree.slowestTurn || null;
          const slowestMs = slowest ? num(slowest.ms, 0) : null;
          const slowestDurText = slowestMs ? formatDuration(slowestMs, lang) : '';
          const slowestText = slowestDurText
            ? (slowest.turn == null
              ? tt('slowestTurnBare', { duration: slowestDurText })
              : tt('slowestTurn', { turn: slowest.turn, duration: slowestDurText }))
            : '';
          const history = tree.history || null;
          /* 压缩 / 降档说明条：和「已折叠更早的 N 个事件」「加载更早的子代理」分工见 historyHint 注释 */
          const hint = historyHint({
            compactions: compactions,
            history: history,
            truncated: truncated,
            lanes: lanes,
            catalogCount: catalogArr.length,
            nodes: nodeArr,
            heavy: heavy,
            noMore: olderDead,
            restored: diskNodes.length,
            /* 磁盘这一页的数据本身不全（Host 超时）：说「本次只读到部分记录」。
             * 老 Host 没有这个键 → diskIncomplete 为 null → false → 这一条不出现。 */
            incomplete: diskIncomplete === true,
          }, lang);
          // 窗口起点不在会话开头 = 更早的历史被 DSH 修剪了，但客户端真的能往回翻
          // olderDead：探测过「翻不动」，按钮保留但禁用（让人看到「点过了、没有更多」而不是按钮凭空消失）
          const canLoadEarlier = !!history && num(history.firstSeq, 0) > 1;
          /* 「从磁盘加载完整历史」的可见条件：有 sessionId（否则路由没法定位会话）、
           * 缺失是被压缩修剪掉的（pruned / both）、确实缺了东西、并且没被判定死亡（失败 / 无 zstd）。
           * 一旦点了失败就置 diskDead 隐藏按钮 —— 不挂死按钮。 */
          const diskMissing = history ? num(history.missing, 0) : 0;
          const canLoadDiskHistory = !!props.sessionId && diskMissing > 0
            && (missingKind(history) === 'pruned' || missingKind(history) === 'both') && !diskDead;
          const diskNote = diskDead
            ? (diskReason === 'degraded' ? tt('diskDegraded') : tt('diskFailed'))
            : '';
          // 降档时提示条已经说了「行数上限 N 行」，再挂一条「已折叠 M 个事件」就是同一句话说两遍
          const showTrunc = truncated > 0 && !heavy;

          /* 调试出口：把「这棵树是怎么算出来的」挂到 window.__DSH_GITTREE_DEBUG__.lastDiag。
           * 为什么必须可观测：真实环境里 seq 判据到底有没有生效，只能靠读这个值确认（面板上只有
           * 一行文案）。只新增 lastDiag 一个键，window.__DSH_GITTREE_DEBUG__ 现有键全部不动。 */
          React.useEffect(function () {
            try {
              const dbg = typeof window !== 'undefined' ? window.__DSH_GITTREE_DEBUG__ : null;
              if (!dbg || typeof dbg !== 'object') return;
              dbg.lastDiag = {
                nodeCount: nodeArr.length,
                firstSeq: history ? num(history.firstSeq, 0) : null,
                lastSeq: history ? num(history.lastSeq, 0) : null,
                missing: history ? num(history.missing, 0) : 0,
                heavy: heavy === true,
                hint: hint ? hint.text : null,
                noMore: olderDead === true,
                // 从磁盘补回的条数：真实环境里「按钮点了到底有没有用」只能靠它验
                diskLoaded: diskNodes.length,
                diskMore: diskMore === true,
                /* 「只显示最近 N 个子代理」视图的开合与实际裁掉多少：真实环境里
                 * 「开关到底有没有生效」只能靠读这两组数字确认（面板上只有一行文案）。 */
                recentOnly: recentOnly === true,
                lanesShown: lanes.length,
                lanesHidden: hiddenLanes,
                /* 窗口内压缩合计切掉的 token：真实环境里「压缩代价到底多大」只能靠它验
                 * （老 Host 不带 tokens 时是 0，和「没数据」同义）。 */
                compactTokens: compactTokens,
                /* 压缩节奏的趋势：真实环境里「底部那行为什么没出现」只能靠它确认
                 * （count < 6 时是 unknown，与「没数据」同义）。 */
                compactTrend: rhythm.trend,
                /* 压缩有效性：真实环境里「底部那行为什么这么写」只能靠它确认
                 * （样本不足 / 老 Host 不带 tokens 时是 unknown，与「没数据」同义）。 */
                compactVerdict: effect.verdict,
                /* 最慢一轮的耗时（毫秒）：真实环境里「底部那条为什么没出现」只能靠它确认
                 * （老 Host / 没配对 → null，与「没数据」同义）。 */
                slowestTurnMs: slowestMs,
                /* 磁盘版本 vs 运行中版本不一致时报出的 repo 版本：真实环境里「提示条为什么没出现」
                 * 只能靠它确认（没数据 / 老 Host / 两边一致 → null，与「不提示」同义）。 */
                staleVersion: staleRepo,
                /* 提示条让人做哪个动作（restart / refresh）：真实环境里「为什么叫人重启而不是刷新」
                 * 只能靠它确认（没提示 → null，与「没有这一半」同义）。 */
                staleKind: staleText ? staleKind : null,
                /* 只读预览：真实环境里「横幅/树到底是不是别人的」只能靠这两项确认
                 * （没在预览时是 null，与「预览没生效」可区分）。 */
                preview: previewActive ? previewIdOf(preview) : null,
                previewStatus: previewActive ? String(preview.status || '') : null,
                /* 预览翻页：真实环境里「点加载更早到底有没有用」只能靠这两个数确认
                 * （没翻页时是 0 / false，与「翻了但没拿到」可区分）。 */
                previewPaged: previewPageNodesArr.length,
                previewPageMore: previewPageOwned ? previewPageOwned.more === true : false,
                /* incomplete（Host：这次只读到会话的一部分）：真实环境里「说明条为什么出现 / 没出现」
                 * 只能靠它确认（没在预览 / 老 Host → null，与「完整」可区分）。 */
                previewIncomplete: previewActive ? (preview.incomplete === true) : null,
                diskIncomplete: diskIncomplete === true,
              };
            } catch (err) { /* 全局被冻结/只读就算了，绝不影响面板 */ }
            // olderDead 变了要重写，否则点完读到的是点击前的旧文案；recentOnly 开合同理
          }, [treeSig, olderDead, recentOnly, lanes.length, hiddenLanes, compactTokens, rhythm.trend, effect.verdict, slowestMs, staleRepo, staleKind, previewKey, diskIncomplete]);

          const searchActive = query.trim().length > 0;
          /* 搜索只作用在「已经截断后的窗口」内；过滤后重排 index ——
           * 行是绝对定位的，index 不连续会在树里留下等高的空洞。 */
          const visibleRows = React.useMemo(function () {
            if (!searchActive) return rows;
            const hit = [];
            for (let i = 0; i < rows.length; i += 1) {
              if (matchEvent(rows[i], query)) hit.push(rows[i]);
            }
            return hit.map(function (row, i) { return Object.assign({}, row, { index: i }); });
          }, [rows, query, searchActive]);
          const stats = React.useMemo(function () { return computeStats(rows, lanes); }, [rows, lanes]);

          /* 错误导航的候选下标：按**当前可见行**算（搜索过滤后就只导航过滤结果）。
           * 计数器与跳转必须同源 —— 否则「错误 3/7」可能跳到一条已经被过滤掉的行上。 */
          const errorNav = React.useMemo(function () { return navRows(visibleRows, 'error'); }, [visibleRows]);
          /* 选中行在可见行里的位置（-1 = 没有选中 / 选中行被过滤掉了） */
          const selectedAt = (function () {
            if (selected == null) return -1;
            for (let i = 0; i < visibleRows.length; i += 1) {
              if (visibleRows[i] && visibleRows[i].id === selected) return i;
            }
            return -1;
          })();
          // 选中行本身是第几个错误（-1 = 不是错误行）；显示时 +1，从 1 起
          const errorPos = errorNav.indexOf(selectedAt);

          /* 聚焦泳道读回：只认当前 lanes 里存在的 index ——
           * 历史里那条泳道没了就忽略，否则整棵树会被压暗成一片。 */
          const focusRestoredRef = React.useRef(false);
          React.useEffect(function () {
            if (focusRestoredRef.current) return;
            const idx = initialPrefs.focusLane;
            if (typeof idx !== 'number') { focusRestoredRef.current = true; return; }
            if (!lanes.length) return; // 等泳道加载出来再判定
            focusRestoredRef.current = true;
            for (let i = 0; i < lanes.length; i += 1) {
              if (lanes[i] && lanes[i].index === idx) { setFocusLane(idx); return; }
            }
          }, [lanes]);

          /* 打开「最近 N 个」后，原来聚焦的泳道可能被裁掉：不 reset 的话 dimmed() 会把
           * 剩下的每一条都压暗（focusLane 谁都不等于），整棵树看起来像坏了。 */
          React.useEffect(function () {
            if (!recentOnly || focusLane === null) return;
            let found = false;
            for (let i = 0; i < lanes.length; i += 1) {
              if (lanes[i] && lanes[i].index === focusLane) { found = true; break; }
            }
            if (!found) setFocusLane(null);
          }, [recentOnly, focusLane, lanes]);

          /* 子代理「做了什么」：子会话的事件不在父会话日志里，所以要对每个子会话
           * 短暂 retain（打开它自己的历史），再读它的 Chat 会话快照 —— 里面是它真实的
           * 工具调用与回复，带真实时间戳，可以直接和父会话的行按时间交错。
           * 取不到 Chat 就退回它的 turnOutline 投影（每轮任务/产出）。
           * 都拿不到（子会话已删/未落盘）就静默降级成只有 fork/merge。 */
          const catalogList = Array.isArray(sourceCatalog) ? sourceCatalog : EMPTY;
          const lanesRef = React.useRef(EMPTY);
          /* 这里故意用全量泳道：laneIsActive 只用于「重会话里要不要回看历史子代理」，
           * 属于取数逻辑而不是显示逻辑，不能因为显示过滤把隐藏泳道的状态也改掉。 */
          lanesRef.current = fullLanes;
          /* 第四层 bug：effect 只依赖 [sessionId, demo]，闭包里的 sourceCatalog 被冻结在
           * **首次渲染**（此时还没有子代理，是空数组）。新会话里子代理是之后才出现的，
           * discover() 于是永远返回 []，泳道只剩 turnOutline 的 1~2 行。
           * 用一个每次渲染都更新的 ref 读「当前」catalog。 */
          const catalogRef = React.useRef(EMPTY);
          catalogRef.current = catalogList;
          React.useEffect(function () {
            if (demo) return; // 演示数据自带 outlines，不需要去拉真子会话
            const hostCtx = props.__ctx;
            const svc = hostCtx && hostCtx.sessions;
            /* 静默降级是这里最大的问题：以前 svc/retain 缺失就直接 return，
             * 用户看到的是「子代理只做了任务+结果，什么都没干」，却没有任何线索。
             * 现在把每种放弃原因都打出来（前缀统一 gt-diag，便于抓日志）。 */
            const diag = function (why, extra) {
              try {
                console.log('[git-tree][gt-diag] ' + why + (extra ? ' ' + extra : ''));
              } catch (e) { /* ignore */ }
            };
            if (!svc) { diag('no-sessions-service', 'ctx=' + Object.keys(hostCtx || {}).join('|')); return; }
            if (typeof svc.retain !== 'function') { diag('no-retain', 'keys=' + Object.keys(svc).join('|')); return; }
            const parentId = props.sessionId;
            if (!parentId) { diag('no-parent-session'); return; }
            diag('effect-start', 'parent=' + parentId
              + ' catalog=' + (catalogRef.current || EMPTY).length);

            /* 泳道是否还活跃（重会话降档用）。lane.active 来自父日志「这次派发还没有结果」，
             * 便宜、且和树上画出来的状态一致 —— 不需要再遍历会话历史。 */
            const laneIsActive = function (id) {
              const list = lanesRef.current || EMPTY;
              const key = String(id);
              for (let i = 0; i < list.length; i += 1) {
                const l = list[i];
                if (l && l.index > 0 && String(l.id) === key) return l.active === true;
              }
              return false;
            };

            /* 候选子会话：catalog 投影 + 会话目录里「父会话是当前会话」的那些。
             * 两者都是异步到达的，所以每次调用都重新读 catalogRef.current（不要闭包捕获）。 */
            const discover = function () {
              const seen = {};
              const out = [];
              const push = function (id, mode) {
                if (!id || seen[id] || outlineFetched.current[parentId + ':' + id]) return;
                seen[id] = true;
                out.push({ id: id, mode: mode || 'continuable' });
              };
              (catalogRef.current || EMPTY).forEach(function (e) {
                if (!e || e.mode === 'external') return;
                push(e.childSessionId || e.id, e.mode);
              });
              try {
                const snap = svc.list && typeof svc.list.getSnapshot === 'function' ? svc.list.getSnapshot() : null;
                const byId = snap && snap.byId ? snap.byId : null;
                if (byId && typeof svc.subagentAddress === 'function') {
                  Object.keys(byId).forEach(function (id) {
                    let addr = null;
                    try { addr = svc.subagentAddress(id); } catch (err) { addr = null; }
                    if (addr && addr.parentSessionId === parentId) push(id, addr.mode);
                  });
                }
              } catch (err) { /* 目录读不到就只靠 catalog */ }
              /* 重会话降档（v1.110.2 修正）：**不再把已收工的剔掉**。
               * 旧写法 filter(laneIsActive) 会把「打开面板前就结束」和「排队期间结束」的
               * 子代理每轮都剔一次，而它们又没写过已取标记 —— 于是永远读不到，
               * 泳道只剩父日志那条「任务/结果」。降档的真实目的是「别持续轮询」，
               * 不是「别读」：已经收工的走一次性读取（首读后立即 release），成本比原来更低。
               * 上限与活跃优先的编排交给 planChildReads（可被自测直接打）。 */
              return out;
            };
            const ac = new AbortController();
            const refs = [];
            const chatSubs = {}; // 每个子会话 chat target 的订阅（激活用的，必须留存）
            const chatFacetLogged = {}; // 每个子会话只报一次「facet 缺失」诊断，不刷屏
            let cancelled = false;


            const readProjections = function (ref) {
              const store = ref && ref.binding && ref.binding.session && ref.binding.session.projections;
              if (!store) return null;
              try {
                const outline = readOneProjection(store, 'turnOutline');
                const timing = readOneProjection(store, 'subagentTiming');
                if (Array.isArray(outline) || timing) {
                  return { entries: Array.isArray(outline) ? outline : [], settledMs: timing && timing.settledMs || 0 };
                }
              } catch (err) { /* ignore */ }
              return null;
            };
            const readChat = function (ref, id) {
              const conv = hostCtx.uiConversation;
              if (!conv || typeof conv.binding !== 'function') return null;
              try {
                const target = conv.binding(ref.binding).target('chat');
                if (!target) return null;
                // 关键：target 只有被订阅才会开始组装（ui-conversation README: 首次订阅时激活）
                if (!chatSubs[id] && typeof target.subscribe === 'function') {
                  chatSubs[id] = target.subscribe(function () {});
                }
                const snap = typeof target.getSnapshot === 'function' ? target.getSnapshot() : null;
                const nodes = snap && snap.legacy && Array.isArray(snap.legacy.nodes) ? snap.legacy.nodes : null;
                if (nodes && nodes.length) return nodes;
                /* v1.110.1：空数组有两种完全不同的意思，以前都被当成「还没加载」：
                 *  · facet 已持有（计数 > 0）→ 确实还没折叠出东西，继续轮询是对的；
                 *  · facet 计数为 0 → 组装器根本没跑，这个空数组永远不会变。
                 * 后者以前只能靠「泳道怎么老是 3 行」去猜，现在每个子会话打一次诊断。 */
                try {
                  const info = svc && typeof svc.retainInfo === 'function'
                    ? svc.retainInfo(id) : null;
                  const snap2 = info && typeof info.getSnapshot === 'function' ? info.getSnapshot() : info;
                  const facets = snap2 && snap2.retainedFacets ? snap2.retainedFacets : null;
                  const count = facets && typeof facets.conversation === 'number' ? facets.conversation : undefined;
                  const state = childChatState(nodes, count);
                  if (shouldLogChildChatFacet(state, chatFacetLogged[id] === true)) {
                    chatFacetLogged[id] = true; // 只报一次：写回在决定之后，守卫本身可被断言
                    try { console.log('[git-tree][gt-diag] chat-' + state, id, 'conversation=' + String(count)); } catch (e) { /* ignore */ }
                  }
                } catch (err) { /* 拿不到 retainInfo 就不说话（老 Host 行为不变） */ }
                return null;
              } catch (err) {
                if (!chatErrLogged) {
                  chatErrLogged = true;
                  try { console.log('[git-tree] chat err', String(err && err.message || err)); } catch (e) { /* ignore */ }
                }
                return null;
              }
            };

            /* 读一个子会话：**并行**、**持续重试到拿到丰富数据为止**。
             *
             * 曾经的两个错误（都能单独造成「子代理只跑了一步」）：
             *  ① 轮询只等 8×350ms ≈ 2.8s。子代理要跑几分钟，那时它的 Chat 还没落盘，
             *     于是只读到 turnOutline 的 1 条（任务），泳道就永远 3 行。
             *  ② 拿到「薄数据」也把 outlineFetched 标记成已取 → 之后再也不重试。
             * 现在：薄数据先渲染（用户立刻能看到任务），但**不标记已取**，
             * 只要泳道还活跃就继续轮询（700ms 一次，活跃期最多 5 分钟），拿到 Chat 就替换。
             * 各子会话并行处理，互不阻塞（以前是串行 step，一个慢的全队等着）。 */
            const RICH_MIN_ENTRIES = 2; // turnOutline >= 2 条（任务+产出）才算「丰富」
            const pollChild = function (entry) {
              if (cancelled) return;
              const id = entry.id;
              /* 已收工的子代理：只读一次就收手（v1.110.2）。
               * 旧实现把它们整类剔掉 —— 想省成本，结果是一整条泳道永远空白。
               * 现在读 K 次（首读常只拿到 turnOutline，薄），拿到 Chat 或次数用尽即 release。 */
              const onceOnly = laneIsActive(id) !== true;
              let ref = null;
              try {
                const address = (typeof svc.subagentAddress === 'function' ? svc.subagentAddress(id) : null)
                  || {
                    parentSessionId: parentId,
                    childSessionId: id,
                    mode: entry.mode === 'one-shot' || entry.mode === 'unknown' || entry.mode === 'continuable'
                      ? entry.mode : 'continuable',
                  };
                /* v1.110.1：必须显式持有 conversation facet，否则 Chat 组装器不折叠，
                 * legacy.nodes 恒空 —— 泳道只剩 turnOutline 的任务/结果（静默的「只跑一步」）。 */
                ref = svc.retain(address, childRetainOptions(ac.signal));
                refs.push(ref);
              } catch (err) {
                try { console.log('[git-tree] retain failed', id, String(err && err.message || err)); } catch (e) { /* ignore */ }
                return;
              }
              /* 第五层 bug（真凶）：「子代理已结束」这个判断一直是错的。
               *
               * 原来 settled() 读的是 lane.active，而 lane.active = !hasResult ——
               * hasResult 指的是**派发那一刻**父会话里已经有结果（任务建好了/已受理），
               * 不是子代理跑完。于是每条子泳道一出现就是「已结束」：
               * 第一次读到非空 Chat（实测 chat=5：system + 用户 brief + 首条 assistant）
               * 就同时满足 gotRich && settled()，立刻写 outlineFetched → 之后再也不读，
               * 泳道永远 3 行。而子代理其实在后台跑了 14~27 次工具调用
               * （会话记录 ~/.dsh/sessions 下 session.v4.jsonl.zstd 的 tool/call 计数为证）。
               *
               * 这一版不再相信任何状态位，只相信**它还在不在长**：
               *  · 每 700ms 读一次快照，长度变长就刷新 lastGrow；
               *  · 连续 QUIET_FINAL_MS(45s) 没变长，才算这个子代理收工（降级到 turnOutline 也不再重读）；
               *  · 收工之后仍然每 8s 回看一眼，发现又长了就「复活」继续读 —— 子代理跑到一半
               *    安静 45s（比如在跑一条长命令）而后面还有十几步的情况，靠这一步补回来。
               */
              const QUIET_FINAL_MS = 45000;
              const SLOW_POLL_MS = 1500;
              const RECHECK_MS = 8000;
              let tries = 0;
              let lastCount = -1;
              let lastGrow = Date.now();
              const publish = function (payload) {
                setOutlines(function (prev) {
                  const cur = prev && prev[id];
                  // 已经拿到更长的 Chat 就别退回短的
                  if (cur && cur.nodes && payload.nodes && cur.nodes.length > payload.nodes.length) return prev;
                  if (cur && cur.nodes && !payload.nodes) return prev;
                  const next = Object.assign({}, prev || {});
                  next[id] = payload;
                  return next;
                });
              };
              const countOf = function (payload) {
                if (!payload) return 0;
                if (payload.nodes) return payload.nodes.length;
                return (payload.entries || []).length;
              };
              /* 读一次子会话快照：优先真实 Chat（每一步工具调用都在里面），
               * 读不到才退回 turnOutline 投影（只有每轮任务/产出，很薄）。 */
              const readOnce = function () {
                let payload = null;
                let gotRich = false;
                const chat = readChat(ref, id);
                if (chat && chat.length) {
                  payload = { nodes: chat };
                  gotRich = true;
                } else {
                  const proj = readProjections(ref);
                  if (proj && (proj.entries.length || proj.settledMs)) {
                    payload = proj;
                    gotRich = proj.entries.length >= RICH_MIN_ENTRIES;
                  }
                }
                return { payload: payload, gotRich: gotRich, count: countOf(payload) };
              };
              /* 收工后回看：真收工的子代理这里永远读到同样的长度（每 8s 一次，可以忽略成本）；
               * 还在跑的子代理这里会读到更长，于是复活成 700ms 快读。
               *
               * 重会话降档：① 泳道已经不再活跃的历史子代理**直接停止回看**（大会话上回看的
               * 命中率接近 0，成本却是每个子代理一直读会话 store）；② 仍在回看的那几条把间隔
               * 从 8s 拉到 30s。两者都是「面板自己不再制造压力」的一部分。 */
              const scheduleRecheck = function () {
                if (cancelled) return;
                if (heavyRef.current && !laneIsActive(id)) {
                  diag('child-recheck-stop', id, 'heavy=1');
                  return;
                }
                setTimeout(function () {
                  if (cancelled) return;
                  let cur = null;
                  try { cur = readOnce(); } catch (err) { cur = null; }
                  if (cur && cur.gotRich && cur.count > lastCount) {
                    delete outlineFetched.current[parentId + ':' + id];
                    inFlight[id] = true;
                    lastGrow = Date.now();
                    lastCount = cur.count;
                    diag('child-revive', id, 'count=' + cur.count);
                    publish(cur.payload);
                    poll();
                    return;
                  }
                  scheduleRecheck();
                }, heavyRef.current ? HEAVY_RECHECK_MS : RECHECK_MS);
              };
              const poll = function () {
                if (cancelled) return;
                const got = readOnce();
                if (got.payload) publish(got.payload);
                if (got.count > lastCount) {
                  lastCount = got.count;
                  lastGrow = Date.now();
                }
                tries += 1;
                const quiet = Date.now() - lastGrow;
                if (got.gotRich && quiet >= QUIET_FINAL_MS) {
                  outlineFetched.current[parentId + ':' + id] = true;
                  delete inFlight[id];
                  diag('child-quiet-final', id, 'chat=' + lastCount
                    + ' quiet=' + Math.round(quiet / 1000) + 's tries=' + tries);
                  scheduleRecheck();
                  return;
                }
                /* 一次性档（v1.110.2）：已收工的子代理不持续轮询。
                 * 拿到 Chat 立刻收手；只拿到薄 turnOutline 就再试几次（ONCE_READ_K），
                 * 之后无论厚薄都收手并 release —— 不留在内存里空转，也不假装读到了。
                 * 薄数据仍会 publish（用户先看到任务/每轮摘要），绝不会因为「不够厚」而丢。 */
                if (onceOnly && tries >= ONCE_READ_K) {
                  outlineFetched.current[parentId + ':' + id] = true;
                  delete inFlight[id];
                  diag('child-once', id, 'chat=' + lastCount + ' tries=' + tries
                    + ' rich=' + (got.gotRich ? '1' : '0'));
                  try { if (ref && typeof ref.release === 'function') ref.release(); } catch (err) { /* ignore */ }
                  return;
                }
                if (tries >= 1800) { // 700ms × 1800 ≈ 21 分钟
                  delete inFlight[id];
                  diag('child-give-up', id, 'tries=' + tries + ' chat=' + lastCount
                    + ' quiet=' + Math.round(quiet / 1000) + 's');
                  scheduleRecheck();
                  return;
                }
                setTimeout(poll, quiet >= 12000 ? SLOW_POLL_MS : 700);
              };
              Promise.resolve(ref.ready).then(poll).catch(function (err) {
                try { console.log('[git-tree] ready failed', id, String(err && err.message || err)); } catch (e) { /* ignore */ }
              });
            };

            const run = function (targets) {
              (targets || EMPTY).forEach(pollChild);
            };

            /* 发现 + 处理子会话。
             *
             * 曾经的错误：只处理「还在跑」的子代理（`l.active`），理由是省成本。
             * 后果是所有**已结束**的子代理泳道永远只有 start/任务/结果 三行 ——
             * 用户看到的“子代理只跑了一步”，其实是插件没去读它做过什么。
             * 正确做法：全部子代理都读（有上限、有缓存），活跃的优先。 */
            /* 发现循环：只要有子代理还没拿到「丰富数据」就一直重试。
             *
             * 曾经是 `if (round <= 12) setTimeout(start, 500)` —— 12 轮 ≈ 6 秒就彻底停。
             * 但子代理要跑几分钟，6 秒时它的 Chat 还没落盘，于是永远只剩 turnOutline 的那一条，
             * 泳道固定 3 行。这是「子代理只跑了一步」的第三层原因。
             * 现在：1 秒一轮，只要还有 pending 就继续（最多 10 分钟），
             * 并且新出现的子代理会被自动接上（inFlight 去重，避免同一 id 开两条轮询）。 */
            const inFlight = {};
            let round = 0;
            /* 600 轮 × 1~3s ≈ 20~30 分钟。为什么不再「没 pending 就停」：
             * 子代理可能是分波派出的（实测一次会话里 task-1..6 派了两轮），
             * 第一波都被标记成「已收工」之后发现循环就停了，第二波永远进不来。
             * 树的价值就在于「它一直在长」，所以宁可留着这个 1~3s 的低成本探测。 */
            const MAX_ROUNDS = 600;
            const start = function () {
              if (cancelled) return;
              round += 1;
              const all = discover();
              /* 谁来读、怎么读（v1.110.2）：活跃的持续轮询；已收工的走一次性档。
               * 由 planChildReads 统一编排，重会话的上限也在这里生效（超了打 diag）。 */
              const plan = planChildReads(
                all,
                function (id) { return laneIsActive(id) === true; },
                function (id) { return outlineFetched.current[parentId + ':' + id] === true; },
                HEAVY_CHILD_CAP
              );
              const queuedPoll = plan.poll.filter(function (t) { return !inFlight[t.id]; });
              const queuedOnce = plan.once.filter(function (t) { return !inFlight[t.id]; });
              if (plan.poll.length + plan.once.length > HEAVY_CHILD_CAP) {
                diag('child-cap', 'active=' + plan.poll.length + ' settled=' + plan.once.length
                  + ' cap=' + HEAVY_CHILD_CAP);
              }
              if (queuedPoll.length || queuedOnce.length) {
                if (round === 1 || Object.keys(inFlight).length === 0) {
                  diag('children', 'all=' + all.length + ' poll=' + queuedPoll.length
                    + ' once=' + queuedOnce.length
                    + ' ids=' + queuedPoll.concat(queuedOnce).map(function (t) { return t.id; }).join('|'));
                }
                queuedPoll.concat(queuedOnce).forEach(function (t) { inFlight[t.id] = true; });
                run(queuedPoll.concat(queuedOnce));
              } else if (round === 1) {
                diag('no-children', 'lanes=' + (lanesRef.current || EMPTY)
                  .map(function (l) { return l.index + ':' + (l.active ? 'A' : '-') + ':' + l.id; }).join(',')
                  + ' catalog=' + (catalogRef.current || EMPTY).length);
              }
              // 还有没拿到丰富数据的子代理（或还没发现任何子代理）→ 继续等
              const stillThin = all.some(function (t) {
                return t && t.id && !outlineFetched.current[parentId + ':' + t.id];
              });
              // 前 120 轮（≈2 分钟）1s 一轮盯着；之后降到 3s 一轮，仍然一直盯着（分波派出的也能接上）
              if (round < MAX_ROUNDS) {
                setTimeout(start, round < 120 ? 1000 : 3000);
              } else {
                diag('discovery-stop', 'round=' + round + ' all=' + all.length
                  + ' thin=' + stillThin);
              }
            };
            start();

            return function () {
              cancelled = true;
              try { ac.abort(); } catch (err) { /* ignore */ }
              Object.keys(chatSubs).forEach(function (id) {
                try { if (typeof chatSubs[id] === 'function') chatSubs[id](); } catch (err) { /* ignore */ }
                delete chatSubs[id];
              });
              refs.forEach(function (ref) { try { ref.release(); } catch (err) { /* ignore */ } });
              refs.length = 0;
            };
          }, [props.sessionId, demo]);

          const rowH = dense ? DENSE_ROW_H : ROW_H;
          const laneCount = Math.max(1, lanes.length);
          // 列距先取理想值（放得下顶部卡片），面板变窄就等比压缩，右侧文字列永远留在可视区
          const TEXT_MIN = 148;
          const usable = Math.max(0, (panelW || 420) - TEXT_MIN);
          const pitch = laneCount <= 1 ? LANE_W : Math.max(34, Math.min(LANE_W, usable / (laneCount - 1)));
          const lanesWidth = LANE_X0 + (laneCount - 1) * pitch + 10;
          const canvasW = lanesWidth + TEXT_MIN + 20;
          const canvasH = Math.max(visibleRows.length * rowH, rowH);
          const yOf = function (i) { return i * rowH + rowH / 2; };
          const xOf = function (i) { return LANE_X0 + i * pitch; };
          const dimmed = function (laneIndex) {
            return focusLane !== null && focusLane !== laneIndex;
          };

          /* ===== 导出动作（Markdown 摘要 / 独立 SVG 蓝图） =====
           * 画布尺寸传当前这次渲染算出来的 canvasW/canvasH：导出文件和面板看到的是同一棵树。 */
          const markdownOf = function () {
            return buildMarkdownExport(rows, lanes, lang,
              recentOnly && hiddenLanes > 0 ? { hiddenLanes: hiddenLanes, limit: RECENT_LANE_LIMIT } : null);
          };
          const svgOf = function () {
            return buildSvgExport({ rows: rows, lanes: lanes, canvasW: canvasW, canvasH: canvasH }, lang);
          };
          const flashCopied = function () {
            setExportMenu(false);
            setExportCopied(true);
            try {
              if (exportCopyTimer.current) clearTimeout(exportCopyTimer.current);
              exportCopyTimer.current = setTimeout(function () { setExportCopied(false); }, 1500);
            } catch (err) { setExportCopied(false); }
          };
          const saveExport = function (text, ext, mime) {
            const ok = triggerDownload(text, 'git-tree-' + stampNow() + '.' + ext, mime);
            if (!ok) setAppMsg(tt('exportDownloadFailed')); // 没有 Blob/URL（老环境）：至少给一句提示
            return ok;
          };
          const onExportMd = function () {
            setExportMenu(false);
            saveExport(markdownOf(), 'md', 'text/markdown;charset=utf-8');
          };
          const onExportSvg = function () {
            setExportMenu(false);
            saveExport(svgOf(), 'svg', 'image/svg+xml;charset=utf-8');
          };
          /* 结构化导出：整份对象 JSON.stringify 后走同一条 triggerDownload，
           * 文件名带本地时间戳（git-tree-<yyyyMMdd-HHmm>.json），与 Markdown/SVG 一致。 */
          const jsonOf = function () {
            return JSON.stringify(buildJsonExport({
              rows: rows,
              lanes: lanes,
              stats: stats,
              history: history,
              truncated: truncated,
              noMore: olderDead === true,
              lang: lang,
              demo: demo === true,
              sessionId: props.sessionId || null,
              sessionTitle: props.sessionTitle || null,
            }), null, 2);
          };
          const onExportJson = function () {
            setExportMenu(false);
            saveExport(jsonOf(), 'json', 'application/json;charset=utf-8');
          };

          const onExportCopy = function () {
            const md = markdownOf();
            const fallback = function () {
              // 复制不可用（无 clipboard / 被拒）→ 退化成下载 Markdown，并给一句可见提示
              setExportMenu(false);
              setAppMsg(tt('exportFailed'));
              saveExport(md, 'md', 'text/markdown;charset=utf-8');
            };
            let clip = null;
            try { clip = typeof navigator !== 'undefined' && navigator ? navigator.clipboard : null; } catch (err) { clip = null; }
            if (!clip || typeof clip.writeText !== 'function') { fallback(); return; }
            let pending = null;
            try { pending = clip.writeText(md); } catch (err) { fallback(); return; }
            if (pending && typeof pending.then === 'function') {
              pending.then(function () { flashCopied(); }, function () { fallback(); });
              return;
            }
            flashCopied();
          };

          /* 点上方工具条：① 算出这条光线从哪飞到哪 ② 先记一条本机事件（树里立刻多一个节点）
           * ③ 发光线 ④ 真正启动（Host 按 apps.json 执行，浏览器只送 id / 项目 id）。
           * 有 projects[] 的条目先弹项目菜单 —— 「调用了哪个工程」必须看得见。 */
          const [appMenu, setAppMenu] = React.useState(null);

          const onLaunch = function (app, ev, idx) {
            if (!app) return;
            const btn = ev && ev.currentTarget;
            // 项目菜单：坐标算成「相对工具条这一行」的偏移（外层 .gt-apps-wrap 是 position:relative）
            if (app.projects && app.projects.length > 0) {
              const r = btn && typeof btn.getBoundingClientRect === 'function' ? btn.getBoundingClientRect() : null;
              const wrap = btn && btn.parentElement && btn.parentElement.parentElement;
              const wr = wrap && typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect() : null;
              const x = r && wr ? Math.round(r.left - wr.left) : 6;
              const y = r && wr ? Math.round(r.bottom - wr.top + 2) : 56;
              setAppMenu(function (prev) {
                if (prev && prev.appId === app.id) return null; // 再点一次收起
                return { appId: app.id, x, y };
              });
              setAppMsg(null);
              return;
            }
            setAppMenu(null);
            doLaunch(app, ev, null);
          };

          const doLaunch = function (app, ev, project) {
            if (!app) return;
            const btn = ev && ev.currentTarget;
            const r = btn && typeof btn.getBoundingClientRect === 'function' ? btn.getBoundingClientRect() : null;
            const from = r
              ? { x: r.left + r.width / 2, y: r.top + r.height / 2 }
              : { x: 40, y: 110 };
            const call = {
              id: 'app-' + Date.now().toString(36) + '-' + String(Math.random()).slice(2, 6),
              time: Date.now(),
              appId: app.id,
              label: app.label,
              color: app.color,
              glyph: app.glyph,
              projectId: project ? project.id : '',
              projectLabel: project ? project.label : '',
              ok: true,
            };
            const persist = function (list) {
              saveCalls(props.sessionId, list);
              return list;
            };
            const patch = function (extra) {
              setCalls(function (prev) {
                const base = Array.isArray(prev) ? prev.slice() : [];
                let found = false;
                for (let i = 0; i < base.length; i += 1) {
                  if (base[i] && base[i].id === call.id) { base[i] = Object.assign({}, base[i], extra); found = true; }
                }
                if (!found) base.push(Object.assign({}, call, extra));
                return persist(base);
              });
            };
            const next = persist((Array.isArray(calls) ? calls : []).concat([call]));
            setCalls(next);
            setAppMsg(null);

            /* 落点要在「新节点已经渲染完」之后量：节点是 DOM 里最后一个 app 图标，
             * 直接读它的屏幕矩形最准（跟滚动、跟随、换列都无关）。 */
            const fly = function (attempt) {
              try {
                const holder = scrollRef.current
                  ? scrollRef.current.querySelectorAll('.gt-g-holder .gt-g.app')
                  : null;
                const last = holder && holder.length ? holder[holder.length - 1] : null;
                if (last) {
                  const lr = last.getBoundingClientRect();
                  if (beamRef.current) {
                    beamRef.current.emit(from, { x: lr.left + lr.width / 2, y: lr.top + lr.height / 2 }, app.color);
                  }
                  return;
                }
              } catch (err) { /* 读不到就退回几何位置 */ }
              if (attempt < 6) { setTimeout(function () { fly(attempt + 1); }, 40); return; }
              // 兜底：按几何算（画布最后一行 + lane 0）
              const box = scrollRef.current;
              const canvas = box ? box.querySelector('.gt-canvas') : null;
              const cr = canvas ? canvas.getBoundingClientRect() : null;
              if (cr && beamRef.current) {
                beamRef.current.emit(from, { x: cr.left + xOf(0), y: cr.top + visibleRows.length * rowH }, app.color);
              }
            };
            setTimeout(function () { fly(0); }, 60);

            // 当前工作区目录：优先会话绑定的、其次工作区快照里包含本会话的那个
            let cwd = '';
            try {
              const svc = props.__ctx && props.__ctx.sessions;
              const binding = svc && typeof svc.binding === 'function' ? svc.binding(props.sessionId) : null;
              const session = binding && binding.session;
              /* v1.110.0：DSH 0.3.0 起 binding.session 不再带 cwd/workingDirectory，
               * 改从会话列表快照的 byId 取；旧 Host 仍然读 binding.session。两边都没有就是空串
               * （不拿工作区路径冒充会话目录 —— 那是另一个东西）。 */
              cwd = (session && (session.cwd || session.workingDirectory)) || '';
              if (!cwd) {
                const listObs = svc && svc.list;
                const snap = listObs && typeof listObs.getSnapshot === 'function' ? listObs.getSnapshot() : null;
                const row = snap && snap.byId && props.sessionId ? snap.byId[props.sessionId] : null;
                if (row && typeof row.cwd === 'string') cwd = row.cwd;
              }
            } catch (err) { cwd = ''; }
            if (!cwd && workspacePath) cwd = workspacePath;

            if (typeof fetch !== 'function') { patch({ ok: false, detail: tt('appNoEnv') }); return; }
            fetch('/git-tree/launch', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id: app.id, projectId: project ? project.id : '', cwd: cwd }),
            })
              .then(function (res) { return res.json().catch(function () { return null; }); })
              .then(function (res) {
                if (res && res.ok === true) {
                  const launched = res.launched || {};
                  patch({
                    ok: true,
                    detail: launched.path || tt('appStarted'),
                    projectLabel: launched.project || (project ? project.label : ''),
                  });
                  return;
                }
                const why = (res && (res.message || res.code)) || tt('appLaunchFailedShort');
                patch({ ok: false, detail: why });
                setAppMsg(app.label + (project ? ' · ' + project.label : '') + ' · ' + why);
              })
              .catch(function (err) {
                patch({ ok: false, detail: String(err && err.message || err) });
                setAppMsg(app.label + ' · ' + tt('appLaunchFailed'));
              });
          };

          // 参考 Lancer：分叉/合流是「虚线」曲线，运行中的泳道再叠一条流动光线。
          const view = React.useMemo(function () {
            const byId = new Map();
            visibleRows.forEach(function (r) { byId.set(r.id, r); });
            const items = [];
            const beams = [];
            // 重会话降档：MAX_BEAMS 视为 0 —— 分叉/合流仍画静态虚线底轨，但不再跑流动光线
            const beamCap = heavy ? 0 : MAX_BEAMS;

            lanes.forEach(function (lane) {
              const x = xOf(lane.index);
              const startRow = lane.startRowId ? byId.get(lane.startRowId) : null;
              const lastRow = lane.lastRowId ? byId.get(lane.lastRowId) : null;
              const isMain = lane.index === 0;
              // 子泳道的竖线止于它自己最后一行；合流行在主泳道上，不能把线拉到那边（会多出一截尾巴）
              let y0 = isMain ? 0 : (startRow ? yOf(startRow.index) : 0);
              let y1 = isMain || lane.active
                ? canvasH
                : lastRow ? yOf(lastRow.index) : y0;
              if (y1 < y0) y1 = y0;
              items.push(h('path', {
                key: 'lane-' + lane.index,
                d: 'M ' + x + ' ' + y0 + ' L ' + x + ' ' + y1,
                stroke: lane.color, strokeWidth: 1.4, fill: 'none',
                /* 全色：竖线是泳道最直接的标识，压到 0.8 会让每个子 Agent 的颜色看着发灰。
                 * 聚焦态仍然压暗（语义是「其余泳道是背景」），但不压到看不见。 */
                opacity: dimmed(lane.index) ? 0.3 : 1,
              }));
            });

            lanes.forEach(function (lane) {
              if (lane.index === 0) return;
              const opacity = dimmed(lane.index) ? 0.3 : 1;
              const fork = lane.forkRowId ? byId.get(lane.forkRowId) : null;
              const start = lane.startRowId ? byId.get(lane.startRowId) : null;
              if (fork && start) {
                const x0 = xOf(0);
                const y0 = yOf(fork.index);
                const x1 = xOf(lane.index);
                const y1 = yOf(start.index);
                const d = 'M ' + x0 + ' ' + y0
                  + ' C ' + x0 + ' ' + (y0 + rowH * 0.4) + ', ' + x1 + ' ' + (y1 - rowH * 0.4) + ', ' + x1 + ' ' + y1;
                items.push(h('path', {
                  key: 'fork-' + lane.index, d: d,
                  stroke: lane.color, strokeWidth: 1.3, fill: 'none',
                  strokeDasharray: '3 3', opacity: opacity,
                }));
                // 只有「还在跑」的子代理才给流动光线，历史分叉保持静态虚线
                if (lane.active && beams.length < beamCap) {
                  beams.push({ key: 'beam-' + lane.index, d: d, color: lane.color });
                }
              }
              const last = lane.lastRowId ? byId.get(lane.lastRowId) : null;
              const merge = lane.endRowId ? byId.get(lane.endRowId) : null;
              if (last && merge) {
                const x1 = xOf(lane.index);
                const y1 = yOf(last.index);
                const x0 = xOf(0);
                const y0 = yOf(merge.index);
                const d = 'M ' + x1 + ' ' + y1
                  + ' C ' + x1 + ' ' + (y1 + rowH * 0.4) + ', ' + x0 + ' ' + (y0 - rowH * 0.4) + ', ' + x0 + ' ' + y0;
                items.push(h('path', {
                  key: 'merge-' + lane.index, d: d,
                  stroke: lane.color, strokeWidth: 1.3, fill: 'none',
                  strokeDasharray: '3 3', opacity: opacity,
                }));
              }
            });

            // 光线层：同一条分叉路径再叠一条流动虚线（只在运行中泳道）
            beams.forEach(function (b) {
              items.push(h('path', {
                key: b.key, d: b.d, stroke: b.color, strokeWidth: 2.2, fill: 'none',
                /* 流动光线的可见段长度。原先 '12 110' 只有 10% 占空比 ——
                 * 450px 的路径上只有 ~44px 有颜色，再叠一层 glow 模糊就只剩几个淡糊块，
                 * 看起来像"颜色发灰"而不是"有一道光在跑"。
                 * '22 96' 把占空比提到 ~19%（周期基本不变，仍是流动脉冲），
                 * 段落数从 3.7 降到 3.8 视觉上几乎无差别，但每段能看清了。 */
                strokeLinecap: 'round', strokeDasharray: '22 96',
                filter: 'url(#gt-glow)', className: 'gt-beam',
              }));
            });

            // 每个节点在泳道线上挖一个洞：空心圆（提交/审查/起点）不能被线穿过，
            // 否则“空心”看起来就像被切开的实心。用 SVG mask 而不是描边底色，
            // 这样在明暗两套主题、任意容器底色下都对。
            const holes = visibleRows.map(function (r) {
              return h('circle', {
                key: 'hole-' + r.id,
                cx: xOf(r.lane), cy: yOf(r.index), r: dense ? 4.5 : GLYPH_MASK_R, fill: '#000',
              });
            });

            return { items: items, holes: holes };
          }, [visibleRows, lanes, canvasH, rowH, dense, focusLane, pitch, heavy]);

          // 挂载与行数变化后滚到底：首帧字体/CSS 可能还没算出高度，所以补一帧再滚一次。
          React.useEffect(function () {
            const el = scrollRef.current;
            // 搜索时暂停跟随：过滤后行数变少，自动滚到底会乱跳
            if (!el || !follow || searchActive) return;
            mountGuardRef.current = Date.now();
            const scroll = function () {
              if (!scrollRef.current) return;
              const box = scrollRef.current;
              if (box.scrollHeight > box.clientHeight) box.scrollTop = box.scrollHeight;
            };
            scroll();
            let raf = 0;
            try { raf = requestAnimationFrame(scroll); } catch (err) { raf = 0; }
            const t = setTimeout(scroll, 80);
            return function () {
              if (raf) { try { cancelAnimationFrame(raf); } catch (err) { /* ignore */ } }
              clearTimeout(t);
            };
          }, [visibleRows.length, follow, searchActive]);

          const onScroll = function (e) {
            const el = e && e.currentTarget;
            if (!el || searchActive) return; // 搜索期间不让滚动改跟随状态
            // 刚挂载时的滚动事件不算“用户向上翻”，否则跟随会被自己关掉。
            if (Date.now() - mountGuardRef.current < 400) return;
            const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
            if (gap > 40) {
              setFollow(false);
              setShowCapsule(true);
            } else {
              setFollow(true);
              setShowCapsule(false);
            }
          };

          const resumeFollow = function () {
            setFollow(true);
            setShowCapsule(false);
            const el = scrollRef.current;
            if (el) el.scrollTop = el.scrollHeight;
          };

          /** 长会话只加载了尾部一页时，往回翻一页历史，让更早的子代理回到窗口里。 */
          const loadOlder = function () {
            try {
              const svc = props.__ctx && props.__ctx.sessions;
              if (!svc || typeof svc.binding !== 'function') return;
              const binding = svc.binding(props.sessionId);
              const session = binding && binding.session;
              if (session && typeof session.loadOlder === 'function') {
                const p = session.loadOlder();
                if (p && typeof p.catch === 'function') p.catch(function () {});
              }
            } catch (err) { /* 页面没绑定就什么也不做 */ }
          };

          /* 「加载更早的事件」按钮（说明条右侧）：**复用同一个 loadOlder** ——
           * 一次点击只翻一页，绝不自动连续翻（自动翻会把刚降档掉的会话压力又加回来）。
           * 1.2s 内 disabled + 文案换「加载中…」，避免连点打出一串翻页请求。 */
          const loadEarlierOnce = function () {
            if (olderLoading || olderDead) return;
            /* 这一轮探测属于哪个会话：3s 后定时器到点时拿它认领，切走了就只算过期信号。 */
            const sid = props.sessionId;
            setOlderLoading(true);
            /* 一次点击只翻一页，然后**只探测一次**（3s）：行数涨了就算成功，
             * 没涨就说明这个会话已经没有更早的页（缺失是被压缩修剪掉的），
             * 置终态并如实说明 —— 不让用户对着一个死按钮反复点。 */
            const before = nodeCountRef.current;
            loadOlder();
            try {
              if (olderTimerRef.current) clearTimeout(olderTimerRef.current);
              olderTimerRef.current = setTimeout(function () {
                olderTimerRef.current = 0;
                /* 定时器和 http 回调一样会在换会话后到点，处理却不一样，理由各一条：
                 * ①「加载中…」是防连点的墙钟守卫，不是请求灯，必须**无条件**收掉 ——
                 *   漏收就是按钮永远停在「加载中…」且点不动（比误判更糟）；
                 * ② 结论（翻不动）只属于发起它的会话：A 探测的是 A 的行数，若照旧写进
                 *   setOlderDead，B 的「加载更早」按钮就永久禁用且写着「没有更多」—— 纯污染，
                 *   所以这一条要认领，切走就丢弃。正常路径上换会话复位 effect 已经把定时器
                 *   清掉了（见 DISK_RESET 旁那条），这里是兜住复位被跳过（demo）的边角。 */
                setOlderLoading(false);
                if (!historyPageOwned(liveSidRef.current, sid)) return;
                const grew = (nodeCountRef.current || 0) > before;
                if (!grew) setOlderDead(true);
              }, 3000);
            } catch (err) { setOlderLoading(false); }
          };

          /* 「从磁盘加载完整历史」：消费 Host 的 GET /git-tree/history（一页最多 2000 条，这里固定 500）。
           * 一次点击只翻一页，绝不自动连续翻（自动翻会把会话压力又加回来）。
           * 失败一律静默降级：按钮隐藏 + 提示条说明，绝不让面板白屏或抛错。 */
          const DISK_PAGE_LIMIT = 500;
          const loadDiskOnce = function () {
            if (diskLoading || diskDead) return;
            const sid = props.sessionId;
            if (!sid) { setDiskDead(true); setDiskReason('failed'); return; }
            let fetchFn = null;
            try {
              if (typeof fetch === 'function') fetchFn = fetch;
              else if (typeof window !== 'undefined' && typeof window.fetch === 'function') fetchFn = window.fetch;
            } catch (err) { fetchFn = null; }
            if (!fetchFn) { setDiskDead(true); setDiskReason('failed'); return; }
            setDiskLoading(true);
            const url = '/git-tree/history?sessionId=' + encodeURIComponent(String(sid))
              + (diskNext === null || diskNext === undefined ? '' : '&before=' + encodeURIComponent(String(diskNext)))
              + '&limit=' + DISK_PAGE_LIMIT;
            let req = null;
            try {
              req = fetchFn(url, { credentials: 'same-origin' });
            } catch (err) {
              setDiskLoading(false);
              setDiskDead(true);
              setDiskReason('failed');
              return;
            }
            if (!req || typeof req.then !== 'function') {
              setDiskLoading(false);
              setDiskDead(true);
              setDiskReason('failed');
              return;
            }
            req.then(function (res) {
              if (!res || res.status !== 200) throw new Error('history route failed');
              return res.json();
            }).then(function (data) {
              /* 归属检查必须在**第一个 setter 之前**：切到 B 之后 A 的响应才回来时，
               * 这一页既不能进 B 的 diskNodes / 游标 / 终态，也不能把 B 的「加载中」提前解掉
               * —— B 自己的请求可能正在飞，提前解掉会让按钮提前解禁、连点出两条并发请求。
               * A 那个灯谁收？换会话复位 effect 里已经置 false 了（DISK_RESET.loading），
               * 所以这里直接 return 不会让 B 永远停在「加载中」。
               * 同一会话内 liveSidRef.current === sid 恒成立，下面的写入与升级前逐字相同。 */
              if (!historyPageOwned(liveSidRef.current, sid)) return;
              setDiskLoading(false);
              // degraded：数据本身在磁盘上，只是本机 Node 解不动 zstd —— 如实说明，别假装没这回事
              if (data && data.degraded === true) {
                setDiskDead(true);
                setDiskReason('degraded');
                return;
              }
              if (!data || data.ok !== true || !Array.isArray(data.nodes)) {
                setDiskDead(true);
                setDiskReason('failed');
                return;
              }
              const page = data.nodes;
              /* 三态原样存（true / false / null）：null 是「老 Host 不知道」，不能压成 false。 */
              setDiskIncomplete(typeof data.incomplete === 'boolean' ? data.incomplete : null);
              setDiskNodes(function (prev) { return mergeHistoryNodes(prev, page); });
              const nb = data.nextBefore;
              if (typeof nb === 'number' && isFinite(nb)) setDiskNext(nb);
              else setDiskNext(null);
              // nextBefore 拿不到就没有下一页可翻，别让同一页被反复拉（hasMore 说了有也不算）
              setDiskMore(data.hasMore === true && typeof nb === 'number' && isFinite(nb));
            }).catch(function () {
              /* 失败同样要认归属：A 的请求失败却把 B 的 diskDead 置成 true，
               * B 的按钮就此永久隐藏 + 显示「读不了」—— 比数据混更隐蔽。 */
              if (!historyPageOwned(liveSidRef.current, sid)) return;
              setDiskLoading(false);
              setDiskDead(true);
              setDiskReason('failed');
            });
          };

          /* 「加载更早的事件」（预览态）：用**被预览会话的 sessionId** + before=当前最早 seq 再拉一页，
           * 结果只进 previewPage（带 sid），绝不进 diskNodes —— 两个会话的事件不能混进一棵树。
           * 一次点击只翻一页；失败/降级置 dead 并让按钮收起 + 横幅说明，绝不假装成功。 */
          const loadPreviewEarlierOnce = function () {
            const sid = previewIdRef.current;
            if (!sid) return;
            const owned = previewPageOf(previewPage, sid);
            if (owned && (owned.loading === true || owned.dead === true)) return;
            if (owned && owned.more === false) return;
            const before = previewNextBefore(preview, previewPage);
            if (before === null) {
              /* 没有 seq 就没有 before：这一页之后接不上，如实置终态（不猜数字、不重复请求） */
              setPreviewPage(function (prev) { return previewPageFail(prev, sid, 'no-seq'); });
              return;
            }
            let fetchFn = null;
            try {
              if (typeof fetch === 'function') fetchFn = fetch;
              else if (typeof window !== 'undefined' && typeof window.fetch === 'function') fetchFn = window.fetch;
            } catch (err) { fetchFn = null; }
            if (!fetchFn) {
              setPreviewPage(function (prev) { return previewPageFail(prev, sid, 'unsupported'); });
              return;
            }
            const gen = previewPageGenRef.current + 1;
            previewPageGenRef.current = gen;
            /* 代数 + 当前预览 id 双条件：换会话 / 退出预览后，飞在路上的旧响应一律丢弃 */
            const alive = function () {
              return gen === previewPageGenRef.current && previewIdRef.current === sid;
            };
            setPreviewPage(function (prev) {
              const base = previewPageOf(prev, sid);
              return {
                sid: sid,
                nodes: base && Array.isArray(base.nodes) ? base.nodes : EMPTY,
                next: base ? base.next : null,
                more: true, loading: true, dead: false, reason: '',
              };
            });
            const url = '/git-tree/history?sessionId=' + encodeURIComponent(String(sid))
              + '&before=' + encodeURIComponent(String(before))
              + '&limit=' + PREVIEW_PAGE_LIMIT;
            let req = null;
            try {
              req = fetchFn(url, { credentials: 'same-origin' });
            } catch (err) {
              if (alive()) setPreviewPage(function (prev) { return previewPageFail(prev, sid, 'failed'); });
              return;
            }
            if (!req || typeof req.then !== 'function') {
              if (alive()) setPreviewPage(function (prev) { return previewPageFail(prev, sid, 'failed'); });
              return;
            }
            req.then(function (res) {
              if (!res || res.ok !== true) {
                const code = res && typeof res.status === 'number' ? res.status : 0;
                throw new Error(code ? 'HTTP ' + code : 'bad-response');
              }
              return res.json();
            }).then(function (data) {
              if (!alive()) return;
              if (data && data.degraded === true) {
                setPreviewPage(function (prev) { return previewPageFail(prev, sid, 'degraded'); });
                return;
              }
              if (!data || data.ok !== true || !Array.isArray(data.nodes)) {
                setPreviewPage(function (prev) { return previewPageFail(prev, sid, 'bad-json'); });
                return;
              }
              /* 这一页 0 条 + Host 说数据不全：不是「已经到底」，是这次没读出来。
               * 不区分的话，下面的 no-growth 分支会把它说成「这一页没有更早的记录了」——
               * 和事实正好相反。 */
              if (data.incomplete === true && data.nodes.length === 0) {
                setPreviewPage(function (prev) { return previewPageFail(prev, sid, 'incomplete'); });
                return;
              }
              setPreviewPage(function (prev) {
                const base = previewPageOf(prev, sid);
                const prevLen = base && Array.isArray(base.nodes) ? base.nodes.length : 0;
                const merged = mergePreviewPage(prev, sid, data.nodes, data.nextBefore, data.hasMore);
                /* Host 说还有、这一页却没带来任何新记录 = 翻不动了：置终态，别让人对着死按钮反复点 */
                if (merged && merged.nodes.length <= prevLen) {
                  return previewPageFail(prev, sid, 'no-growth');
                }
                return merged;
              });
            }).catch(function (err) {
              if (!alive()) return;
              const msg = err && typeof err.message === 'string' ? err.message : 'failed';
              setPreviewPage(function (prev) { return previewPageFail(prev, sid, msg); });
            });
          };

          // 卸载时清掉「加载中」复原定时器，别让回调打到已卸载的组件上
          React.useEffect(function () {
            return function () {
              try { if (olderTimerRef.current) clearTimeout(olderTimerRef.current); } catch (err) { /* ignore */ }
            };
          }, []);

          const toggleFollow = function () {
            if (follow) {
              setFollow(false);
              setShowCapsule(true);
            } else {
              resumeFollow();
            }
          };

          const onMove = function (ev) {
            const p = lastTipPos.current;
            const x = ev.clientX;
            const y = ev.clientY;
            if (Math.abs(x - p.x) < 6 && Math.abs(y - p.y) < 6) return;
            lastTipPos.current = { x: x, y: y };
            setTip(function (t) { return (t ? { row: t.row, x: x, y: y } : t); });
          };

          const onRowClick = function (row) {
            setSelected(row.id);
            /* 预览的是**别的会话**：它的事件 seq 属于那个会话，拿它去点当前对话区会跳到
             * 一个毫不相干的位置。所以预览时只做「选中 + 本地滚动」，绝不碰宿主 DOM。 */
            if (previewActive) return;
            try {
              if (typeof document === 'undefined') return;
              let target = null;
              if (row.seq != null && row.seq !== '') {
                try { target = document.querySelector('[data-seq="' + row.seq + '"]'); } catch (e) { target = null; }
              }
              if (!target && row.callId) {
                try { target = document.querySelector('[data-call-id="' + row.callId + '"]'); } catch (e) { target = null; }
              }
              if (target && typeof target.scrollIntoView === 'function') {
                target.scrollIntoView({ behavior: 'smooth', block: 'center' });
              }
            } catch (err) {
              /* 找不到只高亮，不报错 */
            }
          };

          /* 跳转后闪一下：加 class 让 CSS 动画跑 1.2s，定时器到点摘掉。
           * 为什么用定时器而不是 animationend：面板可能切走/被隐藏，animationend 未必来，
           * 残留的 class 会让下一次跳转不触发动画。 */
          const flashRow = function (rowId) {
            if (!rowId) return;
            setFlashId(rowId);
            try {
              if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
              flashTimerRef.current = setTimeout(function () {
                flashTimerRef.current = 0;
                setFlashId(null);
              }, 1200);
            } catch (err) { /* 定时器不可用就只是不闪，不影响跳转 */ }
          };

          /* 把树里的这一行滚进可视区：只改 .gt-scroll 的 scrollTop，不碰宿主 DOM。
           * onRowClick 滚的是「对话区」（找 [data-seq]），那是另一件事，两个都要。 */
          const scrollTreeRow = function (row) {
            try {
              const box = scrollRef.current;
              if (!box || !row || typeof row.index !== 'number') return;
              const view = num(box.clientHeight, 0);
              const cur = num(box.scrollTop, 0);
              const top = row.index * rowH;
              let next = cur;
              if (view > 0 && top >= cur + rowH && top + rowH <= cur + view) return; // 已经在可视区
              if (view > 0) {
                // 目标在视口上下各留一行余量，滚完还能看到邻居上下文
                next = top < cur ? Math.max(0, top - rowH * 2) : Math.max(0, top - view + rowH * 3);
              } else {
                next = Math.max(0, top - rowH * 2);
              }
              if (next === cur) return;
              if (typeof box.scrollTo === 'function') box.scrollTo({ top: next, behavior: 'smooth' });
              else box.scrollTop = next;
            } catch (err) { /* 滚动失败只影响体感 */ }
          };

          /* 导航/搜索跳转的统一入口：选中 + 闪 + 滚到对话 + 滚进树。 */
          const jumpToRow = function (row) {
            if (!row) return;
            onRowClick(row); // 复用既有的「选中 + 滚到对话」行为
            scrollTreeRow(row);
            flashRow(row.id);
          };

          /* 底部「最慢一轮」点击：滚到那一行并高亮 —— 复用 jumpToRow（选中 + 滚对话 + 滚树 + 闪），
           * 不另造一套定位。目标行按 seq 认（回合分隔行 = name 'turn-end' 且 seq === slowest.seq）；
           * 找不到（行被行数上限截断 / 被搜索过滤掉）就什么都不做，绝不假装跳过去了。 */
          const jumpToSlowest = function () {
            if (!slowest) return;
            for (let i = 0; i < visibleRows.length; i += 1) {
              const r = visibleRows[i];
              if (r && r.name === 'turn-end' && r.seq === slowest.seq) {
                jumpToRow(r);
                return;
              }
            }
          };

          /* 在某个类别的候选行之间前后跳（n/N 键与底部控件共用）。
           * dir=1 下一个、dir=-1 上一个；两端循环，空列表直接不动。 */
          const gotoNav = function (kind, dir) {
            const list = navRows(visibleRows, kind);
            if (!list.length) return;
            const next = nextNavIndex(list, selectedAt, dir);
            if (next < 0) return;
            jumpToRow(visibleRows[next]);
          };

          /* 搜索命中之间跳：搜索框里 Enter = 下一个命中，Shift+Enter = 上一个。 */
          const gotoHit = function (dir) {
            if (!searchActive) return;
            const list = [];
            for (let i = 0; i < visibleRows.length; i += 1) {
              if (matchEvent(visibleRows[i], query)) list.push(i);
            }
            if (!list.length) return;
            const next = nextNavIndex(list, selectedAt, dir);
            if (next < 0) return;
            jumpToRow(visibleRows[next]);
          };

          /* 图标加载失败（404 / 文件损坏）→ 记住这个 id，下一帧改渲染 glyph 文字。 */
          const markIconBroken = function (id) {
            if (!id) return;
            setIconBroken(function (prev) {
              if (prev && typeof prev.has === 'function' && prev.has(id)) return prev;
              const next = new Set();
              if (prev && typeof prev.forEach === 'function') prev.forEach(function (v) { next.add(v); });
              next.add(id);
              return next;
            });
          };
          const iconIsBroken = function (id) {
            return !!id && !!iconBroken && typeof iconBroken.has === 'function' && iconBroken.has(id);
          };

          /* 树容器键盘：↑/↓ 与 j/k 移动选中行，Enter = 该行的点击（滚到对话），
           * Esc 清搜索并退出聚焦。输入框里的按键不吞 —— Esc 由 input 自己处理。 */
          const onTreeKeyDown = function (ev) {
            const target = ev && ev.target;
            const tag = target && target.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || (target && target.isContentEditable)) return;
            const key = ev && ev.key;
            const list = visibleRows;
            if (!list.length) return;
            let cur = -1;
            for (let i = 0; i < list.length; i += 1) {
              if (list[i].id === selected) { cur = i; break; }
            }
            if (key === 'ArrowDown' || key === 'j' || key === 'J') {
              ev.preventDefault();
              const next = list[cur < 0 ? 0 : Math.min(list.length - 1, cur + 1)];
              // 键盘换行：选中变了焦点也必须跟着走（roving tabindex），见下面的 focusSelRef 副作用
              if (next) { focusSelRef.current = true; setSelected(next.id); }
              return;
            }
            if (key === 'ArrowUp' || key === 'k' || key === 'K') {
              ev.preventDefault();
              const prev = list[cur < 0 ? 0 : Math.max(0, cur - 1)];
              if (prev) { focusSelRef.current = true; setSelected(prev.id); }
              return;
            }
            // n / N：在错误行之间前后跳（上面已经按 tag 挡掉 input/textarea，输入框不吞键）
            if (key === 'n' || key === 'N') {
              ev.preventDefault();
              gotoNav('error', key === 'N' ? -1 : 1);
              return;
            }
            if (key === 'Enter') {
              if (cur >= 0) { ev.preventDefault(); onRowClick(list[cur]); }
              return;
            }
            if (key === 'Escape') {
              setQuery('');
              setFocusLane(null);
              setExportMenu(false); // 导出菜单也吃 Esc（打开时 document 上另有监听兜底）
            }
          };

          /* 选中行在可见列表里的下标（roving tabindex 的「唯一停点」就落在它身上）。
           * 选中行被搜索过滤掉时是 -1 —— 那就退回「第一行兜底」，键盘不会卡在无停点的树上。 */
          let treeSelIndex = -1;
          for (let si = 0; si < visibleRows.length; si += 1) {
            if (visibleRows[si] && visibleRows[si].id === selected) { treeSelIndex = si; break; }
          }

          const rowEls = React.useMemo(function () {
            return visibleRows.map(function (row, rowIdx) {
              const lane = laneOf(lanes, row.lane, lang);
              const color = lane.color || LANE_COLORS[0];
              const dim = dimmed(row.lane);
              const isSel = selected === row.id;
              return h('div', {
                key: row.id,
                // 稳定 id：roving tabindex 靠它把焦点搬到「刚变成选中」的那一行
                id: treeItemId(row.id),
                role: 'treeitem',
                'aria-level': 1,
                'aria-selected': isSel ? 'true' : 'false',
                tabIndex: rovingTabIndex(rowIdx, treeSelIndex),
                className: 'gt-row' + (isSel ? ' sel' : '') + (dim ? ' dim' : '')
                  + (flashId === row.id ? ' gt-row-flash' : ''),
                style: { top: row.index * rowH, height: rowH, paddingLeft: lanesWidth + 6 },
                onMouseEnter: function (ev) {
                  lastTipPos.current = { x: ev.clientX, y: ev.clientY };
                  setTip({ row: row, x: ev.clientX, y: ev.clientY });
                },
                onMouseMove: onMove,
                onMouseLeave: function () {
                  lastTipPos.current = { x: -999, y: -999 };
                  setTip(null);
                },
                onClick: function () { onRowClick(row); },
              },
                h('span', { className: 'gt-g-holder', style: { left: xOf(row.lane) - 7, top: rowH / 2 - 7 } },
                  renderGlyph(row, color)),
                // 搜索命中的第一处在标题里高亮（无效 query 时 renderHit 原样返回字符串）
                h('span', { className: 'gt-title' }, renderHit(h, row.title, searchActive ? query : '', row.id + '-t')),
                h('span', { className: 'gt-meta' }, row.running ? '⋯' : '')
              );
            });
          }, [visibleRows, lanes, lanesWidth, rowH, selected, focusLane, dense, flashId, query, searchActive]);

          /* 键盘换行之后把**焦点**搬到新选中行 —— roving tabindex 的另一半。
           * 为什么必须搬：不搬的话焦点会停在「刚被取消选中」的旧行上（实测 idx[1] → [2] 时
           * 焦点还在 idx 1，那一行的 tabindex 已变 -1、aria-selected 已变 false）——
           * 读屏器读到的就是一行已经没人选中的东西。 */
          const focusSelRef = React.useRef(false);

          /** 把这一行滚进视口，只滚「差多少」：在视口上方 → 贴顶；在下方 → 贴底；
           * 已经在视区 → 一动不动（键盘换行时最常见的正是这种情况，滚动位置必须纹丝不动）。
           * 为什么不用 scrollTreeRow（点击跳转那个）：它为了让上下文露出来会多滚近一屏，
           * 键盘换行只需要一行，多滚就是「按一下跳一屏」。 */
          const scrollRowMinimal = function (row) {
            try {
              const box = scrollRef.current;
              if (!box || !row || typeof row.index !== 'number') return;
              const view = num(box.clientHeight, 0);
              if (view <= 0) return;
              const cur = num(box.scrollTop, 0);
              const top = row.index * rowH;
              let next = cur;
              if (top < cur) next = top;
              else if (top + rowH > cur + view) next = top + rowH - view;
              if (next === cur) return;
              box.scrollTop = next;
            } catch (err) { /* 滚不动只影响体感，不影响选中 */ }
          };

          React.useEffect(function () {
            if (!focusSelRef.current) return;
            focusSelRef.current = false;
            if (!selected) return;
            /* preventScroll:true 是硬要求：默认的 focus() 会把行滚进视口，和下面的最小滚动
             * 打架 —— 两套滚动叠加，位置就会跳。滚多少只由 scrollRowMinimal 决定。 */
            let el = null;
            try {
              if (typeof document !== 'undefined' && document.getElementById) {
                el = document.getElementById(treeItemId(selected));
              }
            } catch (err) { el = null; }
            if (el && typeof el.focus === 'function') {
              try { el.focus({ preventScroll: true }); } catch (err) { el.focus(); }
            }
            for (let i = 0; i < visibleRows.length; i += 1) {
              if (visibleRows[i] && visibleRows[i].id === selected) {
                scrollRowMinimal(visibleRows[i]);
                break;
              }
            }
          }, [selected]);

          /* 每长出一行就拉一根光线：上一行的图形 → 新行的图形。
           * 为什么放在 DOM 之后：落点必须量**渲染后**的坐标（行会被压缩/换列/滚动），
           * 提前算几何会和实际位置差十几像素。首次挂载不发光（那是历史，不是「刚刚发生」）。 */
          const seenRowsRef = React.useRef(null);
          React.useEffect(function () {
            const ids = visibleRows.map(function (r) { return r.id; });
            const prevIds = seenRowsRef.current;
            seenRowsRef.current = ids;
            if (!prevIds) return;
            const added = ids.filter(function (id) { return prevIds.indexOf(id) < 0; });
            if (!added.length) return;
            const timer = setTimeout(function () {
              try {
                const box = scrollRef.current;
                if (!box || !beamRef.current) return;
                const holders = box.querySelectorAll('.gt-row .gt-g-holder');
                for (let k = 0; k < added.length; k += 1) {
                  const idx = ids.indexOf(added[k]);
                  const cur = holders[idx];
                  const prev = holders[idx - 1] || holders[idx];
                  if (!cur || !prev) continue;
                  const a = prev.getBoundingClientRect();
                  const b = cur.getBoundingClientRect();
                  const row = visibleRows[idx];
                  const lane = laneOf(lanes, row ? row.lane : 0, lang);
                  beamRef.current.emit(
                    { x: a.left + a.width / 2, y: a.top + a.height / 2 },
                    { x: b.left + b.width / 2, y: b.top + b.height / 2 },
                    (row && row.appColor) || (lane && lane.color) || '#3B82F6'
                  );
                }
              } catch (err) { /* 光线是装饰，失败不影响树 */ }
            }, 70);
            return function () { clearTimeout(timer); };
          }, [visibleRows]);

          let tipEl = null;
          if (tip) {
            const tipLane = laneOf(lanes, tip.row.lane, lang);
            const pos = tipPos(tip.x, tip.y);
            tipEl = h('div', { className: 'gt-tip', style: pos },
              h('div', { className: 'gt-tip-head' },
                h('span', null, glyphMeta(tip.row.glyph, lang).label),
                h('span', { className: 'gt-tip-bar', style: { background: tipLane.color } }),
                h('span', null, tipLane.label),
                h('span', null, timeStr(tip.row.sortTime, lang))
              ),
              // 详情只在 tooltip 里出现，所以「标题 + 详情」的高亮都落在这里
              h('div', { className: 'gt-tip-t' }, renderHit(h, tip.row.title, searchActive ? query : '', 'tip-t')),
              tip.row.detail
                ? h('div', { className: 'gt-tip-d' }, renderHit(h, tip.row.detail, searchActive ? query : '', 'tip-d'))
                : null,
              tip.row.isError ? h('div', { className: 'gt-tip-e' }, tt('tipErrorPrefix') + (tip.row.detail || tt('tipErrorFallback'))) : null
            );
          }

          const totalEvents = rows.length + truncated;

          /* 示例配置 / 解析失败提示：跟 appMsg 同一区域但状态独立，互不覆盖。
           * 点掉只是本页隐藏（不放 localStorage）：刷新后重新提示。 */
          const appsNoticeInfo = appsNotice(appsPayload, lang);
          const showAppsNotice = !!appsNoticeInfo && !appsNoticeDismissed;

          /* ===== 会话总览视图（GET /git-tree/sessions）=====
           * 回答用户问过三次的那个问题：「哪个会话被压缩得最凶」。列表按燃烧分排，每行给
           * records / compactions / toolCalls、相对时间与色条；点一行只选中（理由见
           * openSessionRow 的注释），j/k + Enter 与树视图同一套键位。
           * 排序永远走前端兜底（Host 也已排过，这里不改变结果，只保证换视图不用再请求）；
           * 过滤只在「列表还是本地缓存、Host 还没应答」时兜一层，避免展示不匹配的旧行。 */
          /* 搜索态的唯一判据：Host 真的收到了 q（sessQuery），不是「输入框里有字」——
           * 防抖期间 query 变了而 sessQuery 还没变，列表仍是旧的、没过滤，文案不能提前改口；
           * 反过来，清空搜索时也要跟着 sessQuery 一起回到「不搜索」的说法。 */
          const sessSearching = typeof sessQuery === 'string' && sessQuery.trim() !== '';
          const sessVisible = sortSessions(
            sessLoading && sessQuery ? filterSessions(sessList, sessQuery) : sessList,
            sessSort,
            'desc'
          );
          /* total 仍是 Host 的「扫到的会话目录总数」（不随 q 变小），所以它只和 shown 一起交给
           * sessionsCountText —— 措辞（搜索态两个数字各带名词）只在那一个地方决定。 */
          const sessTotal = sessInfo ? num(sessInfo.total, sessVisible.length) : sessVisible.length;
          /* 两个计数，说两件事（v1.56.0）：
           *  · sessNullCount = **当前排序键**下排不出来的行数（计数后缀的判据）。
           *    原来这里只数 s.burn —— 按 toolEvenness 排序时 63% 的行该键为 null（实测本机 200
           *    个会话 126 个），计数却显示 0，等于告诉用户「这些行没有沉底」，而它们就在末尾。
           *  · sessBurnNullCount = burn 为 null 的行数（统计没算出来的行）。
           *    它只喂下面那条「统计只覆盖最近 n 个会话」的预算说明 —— 那句讲的是**统计覆盖**，
           *    不是排序，混进排序键的计数会把「这个指标不适用」误说成「Host 没算」。
           * 两个都用 sessionSortValue 的同一套判据，与 sortSessions 的沉底规则同源。 */
          const sessNullCount = sessSortMissingCount(sessVisible, sessSort);
          const sessBurnNullCount = sessSortMissingCount(sessVisible, 'burn');

          /* 「加载更早的会话」：带 offset = 当前已加载条数再请求一页，**追加**到列表末尾。
           * 三条硬约束：① 只有 Host 说 hasMore === true 时这行才存在（见 sessionsMoreRow）；
           * ② 请求期间禁用（一次点击只发一次，也不和刷新/换排序抢）；
           * ③ 失败只写一行提示，不清列表、不假装翻到了 —— 翻不到就说翻不到。 */
          const onLoadMoreSessions = function () {
            const offset = Array.isArray(sessList) ? sessList.length : 0;
            if (sessMoreLoading === true || offset < 1) return;
            if (typeof fetch !== 'function') { setSessMoreError('unsupported'); return; }
            const gen = sessMoreGenRef.current;
            setSessMoreLoading(true);
            setSessMoreError('');
            try {
              fetch(sessionsListUrl(sessSort, 'desc', SESSIONS_PAGE_LIMIT, offset, sessQuery), { credentials: 'same-origin' })
                .then(function (r) {
                  if (!r || r.ok !== true) throw new Error(r && r.status ? 'HTTP ' + r.status : 'bad-response');
                  return r.json();
                })
                .then(function (data) {
                  // 过期的一页（这中间换了排序 / 搜索词 / 关了视图）：整片丢弃，不追加
                  if (gen !== sessMoreGenRef.current) return;
                  setSessMoreLoading(false);
                  if (!data || typeof data !== 'object' || !Array.isArray(data.sessions)) {
                    setSessMoreError('bad-json');
                    return;
                  }
                  /* 一页真的涨行才算翻到了：空页 / 全是重复行（Host 忽略了 offset、
                   * 或 hasMore 与实际的列表不符）都当「没涨行」—— 收起按钮并写明，
                   * 绝不留一个点了不动、也不解释的死按钮（同 events 视图的 olderDead）。 */
                  const before = Array.isArray(sessList) ? sessList.length : 0;
                  const merged = mergeSessionPages(sessList, data.sessions);
                  setSessList(merged);
                  const grew = merged.length > before;
                  if (!grew) setSessMoreError('no-growth');
                  // 这一页的 hasMore 覆盖旧值：最后一页到了按钮自己消失
                  setSessInfo(function (prev) {
                    return prev
                      ? Object.assign({}, prev, { hasMore: grew && sessionsHasMore(data) })
                      : prev;
                  });
                })
                .catch(function (err) {
                  if (gen !== sessMoreGenRef.current) return;
                  setSessMoreLoading(false);
                  setSessMoreError(err && err.message ? err.message : 'failed');
                });
            } catch (err) {
              setSessMoreLoading(false);
              setSessMoreError(err && err.message ? err.message : 'failed');
            }
          };
          const sessHasMore = sessionsHasMore(sessInfo);
          /* 列表为空该说哪句话：唯一判据在 sessionsEmptyNotice（rootAbsent 优先于 missing）。
           * 空行已经说了同一句时，下面的 missing 说明条不再重复一遍。 */
          const sessNotice = sessionsEmptyNotice(sessInfo, lang, sessSearching);
          const sessEmptyRowShown = !sessLoading && !sessError && sessVisible.length === 0;
          /* 「这些行没统计」的说明条，两个来源、同一件事，只出一条：
           *  · 新 Host 亲口给的 statsMissing > 0 → 「本次 n 行未统计」（数由 Host 说，最准）；
           *  · 老 Host 没有这个键 → 退回原来的预算说明（只覆盖最近 n 个会话 + 为什么）。
           * 两条都在时只出前者：同一件事说两遍会让「n 行没算」这个数变成两个来源。 */
          const sessStatsNoteText = sessionsStatsMissingNote(sessInfo, lang);
          const sessBudgetText = sessStatsNoteText
            ? ''
            : sessionBudgetNote(sessInfo, sessBurnNullCount, lang);
          /* 当前排序键本身的「这条尺子怎么量」（分半信度偏低的那五项才有，其余键空串）：
           * 说明条里出一条整句，同时拼进下拉框的 title（悬停也能看到，不用先滚到底部）。
           * 与上面几条互不影响：四条说明行是兄弟节点，各自按自己的条件出现。 */
          const sessSortCaveatText = sessionsSortCaveat(sessSort, lang);
          const sessMoreEl = sessionsMoreRow(h, {
            hasMore: sessHasMore,
            loading: sessMoreLoading === true,
            disabled: sessLoading === true,
            label: sessionsMoreLabel(sessSearching, lang),
            loadingLabel: tt('sessionsLoading'),
            onLoad: onLoadMoreSessions,
          });
          /* 翻页失败 / 翻不出新行：单独一条说明，**不挂在按钮行里** ——
           * 「没涨行」时按钮要被收起，挂在里面的提示会跟着一起消失。 */
          const sessMoreErrorText = sessMoreError
            ? (sessMoreError === 'unsupported'
              ? tt('sessionsEnv')
              : (sessMoreError === 'no-growth'
                ? tt('sessionsLoadMoreStuck')
                : tt('sessionsLoadMoreFailed', { error: sessMoreError })))
            : '';
          const sessCurrentId = typeof props.sessionId === 'string' ? props.sessionId : '';

          /* 点一行 = 选中 + 高亮，不给「已切换会话」的假承诺。
           *
           * 为什么不真切：面板这一半没有**已验证**的切会话入口。
           *  · client.js 里从头到尾没有 openSession / open_idle_session —— 这两个名字只出现在
           *    Host 侧脚本里，浏览器 ctx 上拿不到；
           *  · ctx.sidebarRight 只有 openTab（打开本插件自己的标签，不切会话）；
           *  · ctx.sessions 在本项目里只用到 list / binding / retain / subagentAddress，
           *    没有切换会话的方法。
           * 所以按约定「找不到就只高亮并写注释」，绝不新造一条没验证的路径去蒙。 */
          const openSessionRow = function (session) {
            const id = session && typeof session.id === 'string' ? session.id : '';
            setSessSel(id || null);
            // 用户下一次操作了：上一次「当前会话不用预览」的解释随之消失，不常驻
            setSessSelfHint(false);
          };

          /* 「看树」= 只读预览另一个会话（**不切会话**）。点了才发一次 /history 请求，
           * 结果喂给同一个 buildRelayTree；「返回当前会话」清掉预览，实时树原样恢复。
           * 为什么不做「切换会话」：面板这一半没有已验证的切会话入口（见上面 openSessionRow 的注释）。 */
          const startPreview = function (id) {
            const sid = typeof id === 'string' ? id.trim() : '';
            if (!sid) return;
            if (sid === sessCurrentId) return; // 当前会话本来就在看实时树，没必要预览自己
            setPreview({
              id: sid,
              status: 'loading',
              nodes: EMPTY,
              reason: '',
              totalRecords: null,
              hasMore: false,
              truncated: false,
            });
            // 树视图里才画树：从会话总览点进来就切过去（记进偏好，与「会话总览」按钮同一个键）
            setViewMode('tree');
            writeViewKey(prefsStorage(), 'tree');
            // 新的一棵树：搜索 / 选中 / 聚焦 / 演示 / 翻页终态都回默认，不带着上一个视图的状态
            setQuery('');
            setSelected(null);
            setFocusLane(null);
            setDemo(false);
            setOlderDead(false);
            /* 换了一个预览对象：上一个会话的翻页数据立即作废 ——
             * 代数 +1 让晚到的响应被丢弃，state 置空让横幅/树回到「还没翻页」。 */
            previewPageGenRef.current += 1;
            setPreviewPage(null);
          };

          /** 返回当前会话的实时树：只清预览，不写盘、不切会话、不动会话状态。 */
          const exitPreview = function () {
            setPreview(null);
            setQuery('');
            setSelected(null);
            setFocusLane(null);
            /* 退出预览同样清干净：删完预览再预览别的会话时，别的会话不可能捡到这一份 */
            previewPageGenRef.current += 1;
            setPreviewPage(null);
          };

          /* 会话详情区的「看树」入口：选中一行之后才出现（放在列表外，所以不会误触，
           * 点行仍然是「选中 + 派发统计」，行为与改动前完全一致）。按钮本身可 Tab + Enter。 */
          const sessPreviewEntry = sessionsOpen && sessSel
            ? previewOpenRow(h, {
              id: sessSel,
              currentId: sessCurrentId,
              label: tt('previewOpen'),
              ariaLabel: tt('previewOpenAria', { id: previewIdLabel(sessSel) }),
              title: tt('previewOpenTitle'),
              onOpen: startPreview,
            })
            : null;

          /* 会话视图键盘：j/k（与树视图一致）+ Enter 看树；输入框 / 下拉聚焦时不吞键。
           * 判定全部在 sessionsKeyPlan（纯函数，test/logic.mjs 直接断言），这里只做副作用：
           *  · move    → 换选中行（v1.42.0 的 ArrowUp/ArrowDown 行为，逐字不变）
           *  · preview → startPreview(id)：进只读预览树（截到 v1.42.0，Enter 只重选一下，
           *              键盘用户根本进不了预览树 —— 这次修的就是它）
           *  · current → 不预览自己（startPreview 内部就 return），改成给一句可见解释
           *  · none    → 什么都不做（未映射的键 / 空列表 / 没选中时的 Enter），不 preventDefault */
          const onSessionsKeyDown = function (ev) {
            const target = ev && ev.target;
            const tag = target && target.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
              || (target && target.isContentEditable)) return;
            if (!sessVisible.length) return;
            const plan = sessionsKeyPlan(sessVisible, sessSel, ev && ev.key, sessCurrentId);
            if (plan.kind === 'none') return;
            ev.preventDefault();
            // 任何一次被识别的键都先撤掉上一次的解释条：它只描述「刚才那一下」
            setSessSelfHint(false);
            if (plan.kind === 'move') {
              setSessSel(plan.id || null);
              return;
            }
            if (plan.kind === 'current') {
              setSessSelfHint(true);
              return;
            }
            startPreview(plan.id);
          };

          /* 三个统计值格统一走 sessStatCell（模块级纯函数，自测直接打）：
           * Host 说没算（statsReady=false）→ 「—」占位；算出来了就连 0 也照实显示。
           * 这里不再有「null 就画 —」的独立实现，判据只有一处。 */

          /* 派发结构一句话：必须同时满足「选中的就是这一行」「拿到的 dispatch 属于它」
           * 且 comparable（样本够）才显示；其余一律空串 → 整条不渲染，不猜、不占位。 */
          const sessDispatchText = sessionsOpen
            && sessDispatch && sessSel && sessDispatch.id === sessSel
            ? dispatchSummaryText(sessDispatch.dispatch, lang)
            : '';

          /* 每轮调用数：与派发摘要同一条请求、同一个「数字必须属于这一行」的判据，
           * 但**分开渲染**。实测 80 个会话里 71 个（89%）从没派发过，并进派发那一条的话，
           * 绝大多数会话根本看不到这个指标。callsPerTurn 为 null / 缺失 / 坏形状时
           * callsPerTurnText 返回空串 → 整条不渲染（不显示「每轮 0 次」）。 */
          const sessCallsText = sessionsOpen
            && sessDispatch && sessSel && sessDispatch.id === sessSel
            ? callsPerTurnText(sessDispatch.callsPerTurn, lang)
            : '';

          /* 重试次数 + 失败原因种类数：同一条 /stats、同一个「数字必须属于这一行」的判据。
           * retries 为 null / 缺失 / 坏形状时 retrySummaryText 返回空串 → 整条不渲染
           * （老 Host 没有这个键，就不能凭空占出一行）。 */
          const sessRetriesText = sessionsOpen
            && sessDispatch && sessSel && sessDispatch.id === sessSel
            ? retrySummaryText(sessDispatch.retries, lang)
            : '';

          /* 行统计不是数字时显示「—」（见 sessStatCell），burn 同理：null = 未统计。
           * 这里不能用 num(s.burn, 0)：那会把「没算出来」画成「0 分，很轻」。 */
          const sessRowEls = sessVisible.map(function (s, i) {
            const id = s && typeof s.id === 'string' ? s.id : '';
            const burn = s ? s.burn : null;
            const level = burnLevel(burn);
            const burnNone = level === 'none';
            /* 这一行的统计到底算没算出来（Host：statsReady）。这是本视图里
             * 「真 0」与「没算到」唯一的分界：false → 三个值格都是「—」占位，
             * 行上再打 data-stats="missing" 与值格 title；true → 连 0 也照实显示。 */
            const statsMissingRow = sessStatsNotMeasured(s);
            const recCell = sessStatCell(s, s && s.records);
            const cmpCell = sessStatCell(s, s && s.compactions);
            const toolCell = sessStatCell(s, s && s.toolCalls);
            /* 上下文压力（Host 契约：pressure / pressureHeavy）。老 Host 没有这两个字段 →
             * formatPressure 返回空串 → 这一格整条不渲染，行的 DOM 与改动前完全一致。 */
            const pressHeavy = !!(s && s.pressureHeavy === true);
            const pressText = formatPressure(s ? s.pressure : null, pressHeavy, lang);
            /* 工具分布均匀度（Host：toolEvenness，0–1 四位小数）。老 Host 没有这个键 →
             * 空串 → 这一格整段不渲染（不画「—」占位：74% 的会话有值，给剩下 26% 画占位符
             * 会让四分之一的行看着像坏了）。见 toolEvennessText 的「绝不显示成 0」。 */
            /* 会话体积（Host：bytes，扫盘时就有、永不 null）。老 Host 没有这个键 / 值坏形状 →
             * 空串 → 这一格整段不渲染（不画「0B」：0B 是空会话，null 是没拿到）。
             * 位置在 meta 之后、均匀度之前：体积 → 记录/压缩/工具 → 均匀度，从粗到细。 */
            const bytesText = formatBytesText(s ? s.bytes : null);
            const evenText = toolEvennessText(s ? s.toolEvenness : null, lang);
            /* 工具密度趋势（Host：callDensityTrend，2 位小数）：老 Host 没有这个键 →
             * 空串 → 这一格整段不渲染（不画「—」占位：95.8% 的会话有值，给剩下的画占位
             * 会让零星的空白看起来像坏了）。见 callDensityTrendText 的「1 不写成加速 1.00」。 */
            const trendText = callDensityTrendText(s ? s.callDensityTrend : null, lang);
            /* 当前排序键的值（v1.52.0，方案 C「按什么排就看什么」）：只有排序键是这几个没有
             * 自己格子的指标（eventsPerCall / tokenInputPerEvent / outputInputRatio /
             * v1.53.0 的 userMessageShare / v1.82.0 的 toolFailRatio）且这一行有值时才出格。
             * 空串 → 整格不渲染：其它排序键下行的 DOM 与 v1.51.0 逐字节相同。 */
            const sortValText = sessionSortKeyValueText(s, sessSort, lang);
            const title = s && typeof s.title === 'string' && s.title.trim()
              ? s.title
              : (id ? id.slice(0, 20) : tt('sessionsNoTitle'));
            const isSel = !!id && sessSel === id;
            const isCur = !!id && id === sessCurrentId;
            return h('div', {
              key: id || 'sess-' + i,
              className: 'gt-session' + (isSel ? ' sel' : '') + (isCur ? ' cur' : ''),
              // 稳定 id：listbox 容器靠 aria-activedescendant 指向它（无选中时容器不渲染该属性）
              id: sessionOptionId(id),
              'data-session': id,
              /* 有值格的行才带这个属性：CSS 靠它把趋势格撤掉（换格而不是叠加，见 .gt-session-sortval
               * 上方的注释）。没有值格时属性不渲染 → 行的 DOM/几何与 v1.51.0 完全一致。 */
              'data-sortval': sortValText ? sessSort : undefined,
              /* Host 明确说这一行没算（statsReady=false）才带这个属性：
               * 老 Host / 算出来了都不带，行 DOM 与升级前一致。 */
              'data-stats': statsMissingRow ? 'missing' : undefined,
              role: 'option',
              'aria-selected': isSel ? 'true' : 'false',
              title: (s && typeof s.project === 'string' && s.project ? s.project + ' · ' : '') + id,
              onClick: function () { openSessionRow(s); },
            },
              h('span', { className: 'gt-session-title' }, title),
              isCur ? h('span', { className: 'gt-session-cur' }, tt('sessionsCurrent')) : null,
              /* 值格：没算的行给「—」并带一句解释（title），算出来的 0 就写 0。
               * 两者在屏上长得不一样 —— 这正是「真 0」与「没算到」此前分不清的那一格。 */
              h('span', Object.assign({
                className: 'gt-session-meta',
                'data-gt': 'session-meta',
              }, statsMissingRow
                ? { 'data-stats': 'missing', title: tt('sessionsStatsMissingRow') }
                : {}), tt('sessionsMeta', {
                records: recCell.text,
                compactions: cmpCell.text,
                toolCalls: toolCell.text,
              })),
              // 会话体积：中性色、只描述事实（大不代表差），所以同样没有 data-level 变体
              bytesText
                ? h('span', {
                  className: 'gt-session-bytes',
                  'data-gt': 'session-bytes',
                  title: tt('sessionsBytesNote'),
                }, bytesText)
                : null,
              // 工具分布均匀度：只描述分布，没有「好/差」档位，所以是中性色
              evenText
                ? h('span', {
                  className: 'gt-session-evenness',
                  'data-gt': 'session-evenness',
                  title: tt('sessionsToolEvennessNote'),
                }, evenText)
                : null,
              /* 方向量单独一格：它回答的是「这个会话越跑越密还是越疏」，与均匀度的「平不平」
               * 是两个问题，并进同一格会让两个量纲（0–1 与 %）混在一句话里。 */
              trendText
                ? h('span', {
                  className: 'gt-session-trend',
                  'data-gt': 'session-trend',
                  title: tt('sessionsTrendNote'),
                }, trendText)
                : null,
              /* 当前排序键的值格：与趋势格同一个位置，且 CSS 保证两者不同时出现
               * （.gt-session[data-sortval] .gt-session-trend { display:none; }）。
               * 所以用户按「事件/调用」排序时，行上那一格就是他正在排的那个数，
               * 而不是再加一格把标题挤没（756 最坏档净增宽只有 34.3px）。 */
              sortValText
                ? h('span', {
                  className: 'gt-session-sortval',
                  'data-gt': 'session-sortval',
                  'data-metric': sessSort,
                  title: tt(SESSION_SORT_VALUE_NOTES[sessSort]),
                }, sortValText)
                : null,
              // 压力 = 每千条记录的压缩次数；pressureHeavy 是唯一一档（>=20），用现有警示色
              pressText
                ? h('span', {
                  className: 'gt-session-pressure' + (pressHeavy ? ' warn' : ''),
                  'data-gt': 'session-pressure',
                  'data-level': pressHeavy ? 'warn' : 'normal',
                }, pressText)
                : null,
              h('span', { className: 'gt-session-time' }, relativeTime(s ? s.mtime : NaN, Date.now(), lang)),
              // burn=null：留一条灰色虚线占位（不画分色条，也不画 0% 的实心条）
              h('span', { className: 'gt-session-bar', 'data-level': level, 'aria-hidden': 'true' },
                burnNone
                  ? null
                  : h('span', {
                    className: 'gt-session-bar-fill',
                    style: {
                      width: Math.max(2, Math.min(100, burn)) + '%',
                      background: BURN_COLORS[level] || BURN_COLORS.low,
                    },
                  })),
              /* 分数文本：Host 的 burn 是 0–100.0 一位小数（改前是整数）。
               * 补零到一位（53 → 53.0、53.44 → 53.4）：不补零的话 100 与 100.0 会长得不一样，
               * 一列右对齐的数字会跳位。burn=null 仍是「未统计」两个字，不写 0 分。
               * 色条宽度用的是同一个 burn 值（百分比），一位小数不影响它。 */
              h('span', { className: 'gt-session-score', 'data-level': level },
                burnNone ? tt('sessionsUncounted') : burn.toFixed(1)));
          });

          /* aria-activedescendant 只在「选中行确实渲染着」时给值；无选中 / 选中行被过滤掉 → 不渲染
           * 这个属性（空串是合法 id 引用，会把读屏器引到不存在的元素上，比没有通道更坏）。 */
          const sessActiveId = activeDescendantId(sessSel, sessVisible);

          const sessionsEl = h('div', {
            className: 'gt-sessions',
            'data-gt': 'sessions-view',
            role: 'group',
            'aria-label': tt('sessionsTitle'),
            /* tabIndex 从这一层挪到下面的 [role=listbox] 了：焦点只有一个入口，
             * 否则包裹层与 listbox 各是一个 tab 停点，而 activedescendant 只覆盖其中一个。 */
            onKeyDown: onSessionsKeyDown,
          },
            h('div', { className: 'gt-sessions-bar' },
              h('span', { className: 'gt-sessions-head' }, tt('sessionsTitle')),
              h('span', { className: 'gt-sessions-sort-label' }, tt('sessionsSortLabel')),
              h('select', {
                className: 'gt-sessions-sort',
                'data-gt': 'sessions-sort',
                'aria-label': tt('sessionsSortLabel'),
                /* 悬停提示：选中那五项时把「这条尺子怎么量」一起带上（不给用户一个只说「排序」
                 * 的 title，也不为它单独造视觉语言）；其余键与升级前逐字一致。 */
                title: sessSortCaveatText
                  ? tt('sessionsSortLabel') + ' — ' + sessSortCaveatText
                  : tt('sessionsSortLabel'),
                value: sessSort,
                /* 请求中**不再用原生 disabled**（v1.55.1）：disabled 会把 select 移出 tab 序列并
                 * 强制失焦 —— 实测按一次 ArrowDown 换键 → 请求发出 → disabled 变 true → 焦点没了，
                 * 想按第二下必须重新点一次（键盘不可用）。这里只播报语义状态，事件在 onChange 里自己拦：
                 * 「一次点击只发一次请求」的目的由下面的提前 return 保证，不靠夺焦。 */
                'aria-disabled': sessLoading === true ? 'true' : 'false',
                onChange: function (ev) {
                  const next = ev && ev.target ? ev.target.value : '';
                  if (sessLoading === true) {
                    /* aria-disabled 只是语义、不拦事件：原生 select 已经把这次按键的选项写进 DOM 了，
                     * 直接 return 会让下拉框显示一个「没生效」的键 —— 拨回真实选择（不触发 change）。 */
                    if (ev && ev.target) ev.target.value = sessSort;
                    return;
                  }
                  setSessSort(isSessionSortKey(next) ? next : 'burn');
                },
              }, SESSION_SORT_KEYS.map(function (k) {
                return h('option', { key: k, value: k }, tt(SESSION_SORT_LABELS[k]));
              })),
              h('button', {
                className: 'gt-btn', type: 'button', 'data-gt': 'sessions-refresh',
                'aria-label': tt('sessionsRefresh'), title: tt('sessionsRefresh'),
                disabled: sessLoading === true,
                onClick: function () { setSessNonce(sessNonce + 1); },
              }, sessLoading ? tt('sessionsLoading') : tt('sessionsRefresh')),
              /* 计数后缀由 sessUncountedSuffix 一处决定（空串 = 整句不出现）：
               * burn 键缺值仍是「其中 n 个未统计」，其它键缺值说「n 个排不出来（这个指标对它们不适用）」
               * —— 行都在、burn 也有值，只是这一维排不了，说成「没统计」会让人去查错的环节。 */
              h('span', { className: 'gt-sessions-count', 'data-gt': 'sessions-count' },
                sessionsCountText(sessVisible.length, sessTotal, sessSearching, lang)
                + sessUncountedSuffix(sessNullCount, sessSort, lang))),
            sessLoading
              ? h('div', {
                className: 'gt-sessions-state', 'data-gt': 'sessions-loading', role: 'status',
              }, tt('sessionsLoading'))
              : null,
            sessError
              ? h('div', {
                className: 'gt-sessions-state', 'data-gt': 'sessions-error', 'data-level': 'warn', role: 'status',
              }, sessError === 'unsupported'
                ? tt('sessionsEnv')
                : tt('sessionsFailed', { error: sessError }))
              : null,
            /* 空列表：全新用户说「还没有会话记录」（正常起点），真读不到说「读不到」，
             * 扫到目录但没会话说「没有会话」—— 三句话由 sessionsEmptyNotice 一处决定。 */
            sessEmptyRowShown
              ? h('div', {
                className: 'gt-sessions-state',
                'data-gt': 'sessions-empty',
                'data-state': sessNotice.kind,
              }, sessNotice.text)
              : null,
            /* 当前会话按 Enter：不预览自己（startPreview 的设计），但必须解释为什么。
             * 只在这一种情况下出现，下一次已知操作就清掉（不是常驻占位，也不用 alert）。 */
            sessSelfHint
              ? sessionsSelfHint(h, tt('sessionsSelfHint'))
              : null,
            /* listbox 是这对列表的**唯一**焦点入口（tabIndex:0）：焦点留在这里，
             * 由 aria-activedescendant 指向被选中行 —— 读屏器跟着容器走就知道选中成了谁。 */
            sessVisible.length
              ? h('div', Object.assign({
                className: 'gt-sessions-list',
                role: 'listbox',
                'aria-label': tt('sessionsTitle'),
                tabIndex: 0,
              }, sessActiveId ? { 'aria-activedescendant': sessActiveId } : {}), sessRowEls)
              : null,
            /* 加载更早的会话：列表之后一条页脚，Host 没说 hasMore 时这行整个是 null */
            sessMoreEl,
            sessMoreErrorText
              ? h('div', {
                className: 'gt-sessions-note', 'data-gt': 'sessions-more-error', 'data-level': 'warn', role: 'status',
              }, sessMoreErrorText)
              : null,
            // 停止条件如实写出来：统计没算完 / 总数比拿到的多，都不许假装完整
            sessInfo && sessInfo.partial
              ? h('div', {
                className: 'gt-sessions-note', 'data-gt': 'sessions-partial', role: 'status',
              }, tt('sessionsPartial'))
              : null,
            /* 真读不到（missing > 0）才说这一句；rootAbsent（目录还不存在）已被 sessionsEmptyNotice
             * 判成正常起点，这里绝不显示 —— 那就是本次修掉的假报错。列表非空时单独一条说明，
             * 列表为空时空行已经说了同一句，不重复。 */
            sessInfo && sessNotice.kind === 'missing' && !sessEmptyRowShown
              ? h('div', {
                className: 'gt-sessions-note', 'data-gt': 'sessions-missing',
              }, sessNotice.text)
              : null,
            /* 响应级「本次 n 行未统计」：Host 的 statsMissing > 0 才出现（唯一判据在
             * sessionsStatsMissingNote，构建入口在 sessionsStatsMissingRow）。 */
            sessionsStatsMissingRow(h, sessStatsNoteText),
            /* 翻出来的更早会话没有统计：说明**为什么**（Host 只给最近 n 个会话算统计，
             * 解压预算有限），别让 null 被读成 0。没有未统计行时整条不出现。 */
            sessBudgetText
              ? h('div', {
                className: 'gt-sessions-note', 'data-gt': 'sessions-budget',
              }, sessBudgetText)
              : null,
            /* 选中了分半信度偏低的那五项 → 多一条说明（与上面三条并列，谁也不覆盖谁）。
             * 整句在说明条里，所以不受下拉框 25 / 11 字的尺子限制，也不需要缩写。 */
            sessionsSortCaveatRow(h, sessSort, lang),
            // 每轮调用数：只描述事实，不判好坏；没测出来就整条不出现
            sessCallsText
              ? h('div', {
                className: 'gt-sessions-calls', 'data-gt': 'sessions-calls',
              }, sessCallsText)
              : null,
            // 派发结构（并行度）：只描述事实，不判好坏
            sessDispatchText
              ? h('div', {
                className: 'gt-sessions-dispatch', 'data-gt': 'sessions-dispatch',
              }, sessDispatchText)
              : null,
            // 重试次数 + 失败原因种类数：没测出来（含老 Host 没这个键）就整条不出现
            sessRetriesText
              ? h('div', {
                className: 'gt-sessions-retries', 'data-gt': 'sessions-retries',
              }, sessRetriesText)
              : null,
            /* 「看树」：只读预览这一行的会话（当前会话不出现 —— 它本来就在看实时树）。
             * 在列表之外，所以点它不会触发行的 onClick；行内不塞按钮，也保住了 listbox/option 语义。 */
            sessPreviewEntry
              ? h('div', {
                className: 'gt-sessions-preview-open', 'data-gt': 'preview-open-row',
              },
                h('span', {
                  className: 'gt-sessions-preview-note', 'data-gt': 'preview-open-note',
                }, tt('previewOpenNote')),
                sessPreviewEntry)
              : null,
            h('div', { className: 'gt-sessions-foot' }, tt('sessionsFoot')));

          /* 全会话时间跨度：给泳道卡片上的耗时条当分母。
           * 分母用 rows 的真实时间（和 computeStats 的 spanMs 同源），为 0 时干脆不画条。 */
          const sessionSpan = stats && stats.spanMs > 0 ? stats.spanMs : 0;

          // 顶部每条泳道一张卡片：这是「哪个会话 / 哪个子代理」的唯一身份来源
          const laneCards = lanes.map(function (lane) {
            const on = focusLane === lane.index;
            /* 泳道耗时条：起止都按**当前可见时间轴**算（会话起点 → 会话终点），
             * 这样所有卡片的分母一致，条长之间可以直接比。null 跨度 = 不画。 */
            const barW = (function () {
              if (!sessionSpan) return 0;
              const s0 = num(lane.startMs, NaN);
              const s1 = num(lane.endMs, NaN);
              if (!isFinite(s0)) return 0;
              const end = isFinite(s1) && s1 > s0 ? s1 : s0;
              const w = Math.round(((end - s0) / sessionSpan) * 100);
              return Math.max(3, Math.min(100, w));
            })();
            const laneBar = barW > 0
              ? h('span', {
                key: 'bar-' + lane.index,
                className: 'gt-lane-bar',
                'aria-hidden': 'true',
                style: { width: barW + '%', background: lane.color },
              })
              : null;
            return h('button', {
              key: 'card-' + lane.index,
              className: 'gt-lane',
              type: 'button',
              'data-on': on ? '1' : '0',
              'data-lane': String(lane.index),
              style: { '--lc': lane.color },
              title: tt(lane.active ? 'laneCardRunning' : 'laneCardDone', { label: lane.label }),
              onClick: function () { setFocusLane(on ? null : lane.index); },
            },
              h('span', { className: 'gt-lane-name' }, lane.label),
              h('span', { className: 'gt-lane-state' },
                h('span', { className: 'gt-lane-dot' + (lane.active ? '' : ' idle') }),
                tt(lane.active ? 'laneRunning' : 'laneDone')),
              // 耗时条：宽度 = 本泳道事件跨度 / 全会话跨度；没跨度（空/单行泳道）就不画
              laneBar
            );
          });

          return h('div', {
            className: 'gt-root' + (dense ? ' dense' : ''),
            ref: rootRef,
            'data-panel': tabInfo && tabInfo.panel && tabInfo.panel.id ? String(tabInfo.panel.id) : '',
          },
            h('style', null, CSS),
            h('header', { className: 'gt-head' },
              h('span', { className: 'gt-name' }, tt('appName')),
              h('span', { className: 'gt-count' }, sessionsOpen
                // 会话视图下这一格说的是会话数，不是事件数（两套计数不混用）
                ? sessionsCountText(sessVisible.length, sessTotal, sessSearching, lang)
                : (searchActive
                  ? tt('countSearch', { hits: visibleRows.length, total: totalEvents })
                  : tt('countEvents', { events: totalEvents, lanes: lanes.length }))),
              h('input', {
                className: 'gt-search',
                type: 'search',
                role: 'searchbox',
                'data-gt': 'search',
                value: query,
                // 会话视图搜的是会话（走 Host 的 q 参数），不是树上的事件行
                placeholder: sessionsOpen ? tt('sessionsSearch') : tt('searchPlaceholder'),
                'aria-label': sessionsOpen ? tt('sessionsSearch') : tt('searchLabel'),
                // 搜索时自动暂停跟随：过滤后行数变少，自动滚到底会乱跳
                onChange: function (ev) { setQuery(ev.target.value); setFollow(false); },
                onKeyDown: function (ev) {
                  // 输入框里的 Esc 只清搜索，不冒泡去动树
                  if (ev.key === 'Escape') { ev.preventDefault(); setQuery(''); return; }
                  // Enter = 下一个命中，Shift+Enter = 上一个（同样滚动 + 选中 + 闪一下）
                  if (ev.key === 'Enter') {
                    ev.preventDefault();
                    // 会话视图：Enter 立刻按当前搜索词问 Host（不等 300ms 防抖），不跳事件行
                    if (sessionsOpen) { setSessQuery(query.trim()); return; }
                    gotoHit(ev.shiftKey ? -1 : 1);
                  }
                },
              }),
              query
                ? h('button', {
                  className: 'gt-btn gt-search-clear', type: 'button', 'data-gt': 'search-clear',
                  'aria-label': tt('searchClear'), title: tt('searchClear'),
                  onClick: function () { setQuery(''); },
                }, '×')
                : null,
              h('button', {
                className: 'gt-btn', type: 'button', 'data-gt': 'lang',
                'aria-label': tt('langTitle'), title: tt('langTitle'),
                'aria-pressed': lang === 'en' ? 'true' : 'false',
                onClick: function () {
                  const next = lang === 'zh' ? 'en' : 'zh';
                  setLang(next);
                  writeLangKey(prefsStorage(), next);
                },
              }, lang === 'zh' ? tt('langSwitchToEn') : tt('langSwitchToZh')),
              h('button', {
                className: 'gt-btn', type: 'button', 'data-gt': 'focus',
                'data-on': focusLane !== null ? '1' : '0',
                'aria-label': tt('btnFocus'), 'aria-pressed': focusLane !== null ? 'true' : 'false',
                onClick: function () { setFocusLane(null); },
              }, focusLane !== null ? tt('btnAll') : tt('btnFocus')),
              h('button', {
                className: 'gt-btn', type: 'button', 'data-gt': 'dense',
                'data-on': dense ? '1' : '0',
                'aria-label': tt('btnDense'), 'aria-pressed': dense ? 'true' : 'false',
                onClick: function () { setDense(!dense); },
              }, tt('btnDense')),
              /* 只显示最近 N 个子代理（默认关闭）：过滤只裁显示层，树仍按全量节点建。 */
              h('button', {
                className: 'gt-btn', type: 'button', 'data-gt': 'recent-only',
                'data-on': recentOnly ? '1' : '0',
                'aria-label': tt('btnRecent'), 'aria-pressed': recentOnly ? 'true' : 'false',
                onClick: function () { setRecentOnly(!recentOnly); },
              }, tt('btnRecent')),
              h('button', {
                className: 'gt-btn', type: 'button', 'data-gt': 'demo',
                'data-on': demo ? '1' : '0',
                'aria-label': tt('btnDemo'), 'aria-pressed': demo ? 'true' : 'false',
                onClick: function () { setDemo(!demo); },
              }, tt('btnDemo')),
              // 会话总览开关：打开后用会话列表替换事件树（省掉整棵树的 DOM）
              h('button', {
                className: 'gt-btn', type: 'button', 'data-gt': 'view-sessions',
                'data-on': sessionsOpen ? '1' : '0',
                'aria-label': tt('btnSessions'), 'aria-pressed': sessionsOpen ? 'true' : 'false',
                onClick: function () {
                  const next = sessionsOpen ? 'tree' : 'sessions';
                  setViewMode(next);
                  writeViewKey(prefsStorage(), next);
                  // 换视图 = 用户已经走开了：上一次「当前会话不用预览」的解释不能跟着带过去
                  setSessSelfHint(false);
                  // 打开时把当前搜索词直接交给 Host：第一次请求就不用旧的 q
                  if (next === 'sessions') setSessQuery(query.trim());
                },
              }, tt('btnSessions')),
              h('button', {
                className: 'gt-btn', type: 'button', 'data-gt': 'fit',
                'data-on': follow ? '1' : '0',
                'aria-label': tt('btnFollow'), 'aria-pressed': follow ? 'true' : 'false',
                onClick: toggleFollow,
              }, tt('btnFollow')),
              // 导出：按钮下方弹一个小菜单（复制 / 下载 Markdown / 下载 SVG）。
              // 外层 div 是定位锚点，菜单绝对定位在它下面，跟工具条的项目菜单同一套皮。
              h('div', { className: 'gt-export-wrap', ref: exportWrapRef },
                h('button', {
                  className: 'gt-btn', type: 'button', 'data-gt': 'export',
                  'aria-haspopup': 'menu',
                  'aria-expanded': exportMenu ? 'true' : 'false',
                  'aria-label': tt('btnExport'), title: tt('btnExport'),
                  onClick: function () { setExportMenu(!exportMenu); },
                }, exportCopied ? tt('exportCopied') : tt('btnExport')),
                exportMenu
                  ? h('div', {
                    className: 'gt-app-menu gt-export-menu',
                    role: 'menu',
                    'data-gt': 'export-menu',
                    'aria-label': tt('btnExport'),
                  },
                    h('button', {
                      className: 'gt-app-menu-item', type: 'button', role: 'menuitem',
                      'data-gt': 'export-copy',
                      onClick: onExportCopy,
                    }, tt('exportCopy')),
                    h('button', {
                      className: 'gt-app-menu-item', type: 'button', role: 'menuitem',
                      'data-gt': 'export-md',
                      onClick: onExportMd,
                    }, tt('exportMd')),
                    h('button', {
                      className: 'gt-app-menu-item', type: 'button', role: 'menuitem',
                      'data-gt': 'export-svg',
                      onClick: onExportSvg,
                    }, tt('exportSvg')),
                    h('button', {
                      className: 'gt-app-menu-item', type: 'button', role: 'menuitem',
                      'data-gt': 'export-json',
                      onClick: onExportJson,
                    }, tt('exportJson')))
                  : null)
            ),
            // 上方工具条：点一下 → 启动 + 树上记一个节点 + 一条光线飞过去。
            // 外面这层是**定位锚点**：项目菜单是它的绝对定位子元素，
            // 所以坐标一律算成「相对本行」的偏移，不掺任何全局面板偏移（否则菜单会画到别处）。
            h('div', { className: 'gt-apps-wrap' },
              h('div', { className: 'gt-apps' },
              apps.map(function (app, idx) {
                return h('button', {
                  key: app.id,
                  className: 'gt-app',
                  type: 'button',
                  'data-app': app.id,
                  title: app.label + (app.note ? ' · ' + app.note : ''),
                  onClick: function (ev) { onLaunch(app, ev, idx); },
                },
                  h('span', { className: 'gt-app-ico', style: { background: app.color || '#3B82F6' } },
                    // 图标文件可能缺失/损坏：onError 记进 iconBroken，下一帧回落成 glyph 文字
                    app.hasIcon && !iconIsBroken(app.id)
                      ? h('img', {
                        src: '/git-tree/icon/' + encodeURIComponent(app.id),
                        alt: '',
                        onError: function () { markIconBroken(app.id); },
                      })
                      : (app.glyph || String(app.label || '').slice(0, 2))),
                  h('span', { className: 'gt-app-name' }, app.label),
                  app.projectCount > 0
                    ? h('span', { className: 'gt-app-dot', title: tt('appProjects', { count: app.projectCount }) })
                    : null);
              }),
              h('button', {
                className: 'gt-app gt-app-add',
                type: 'button',
                title: tt('appConfigTitle'),
                onClick: function () {
                  setAppMsg(tt('appConfigMsg'));
                },
              },
                h('span', { className: 'gt-app-ico' }, '+'),
                h('span', { className: 'gt-app-name' }, tt('appConfig')))
              ),
              // 项目菜单：一条软件下配了多个工程/模型时，先选「哪个项目」再启动
              appMenu
                ? (function () {
                    const app = apps.find(function (a) { return a.id === appMenu.appId; });
                    if (!app) return null;
                    return h('div', {
                      className: 'gt-app-menu',
                      style: { left: Math.max(2, appMenu.x), top: appMenu.y },
                    },
                      h('div', { className: 'gt-app-menu-head' }, tt('appMenuHead', { app: app.label })),
                      (app.projects || []).map(function (p) {
                        return h('button', {
                          key: app.id + ':' + p.id,
                          className: 'gt-app-menu-item',
                          type: 'button',
                          'data-project': p.id,
                          title: p.label,
                          onClick: function (ev) {
                            setAppMenu(null);
                            doLaunch(app, ev, p);
                          },
                        },
                          h('span', { className: 'gt-app-menu-dot', style: { background: app.color || '#3B82F6' } }),
                          h('span', { className: 'gt-app-menu-label' }, p.label));
                      }),
                      h('button', {
                        className: 'gt-app-menu-item gt-app-menu-plain',
                        type: 'button',
                        'data-project': '',
                        onClick: function (ev) { setAppMenu(null); doLaunch(app, ev, null); },
                      }, h('span', { className: 'gt-app-menu-dot gt-app-menu-dot-plain' }),
                         h('span', { className: 'gt-app-menu-label' }, tt('appMenuPlain'))));
                  })()
                : null
            ),
            appMsg ? h('div', { className: 'gt-app-msg' }, appMsg) : null,
            showAppsNotice
              ? h('div', {
                className: 'gt-apps-notice',
                'data-gt': 'apps-notice',
                'data-level': appsNoticeInfo.level,
                role: 'status',
              },
                h('span', { className: 'gt-apps-notice-text' }, appsNoticeInfo.text),
                h('button', {
                  className: 'gt-apps-notice-close',
                  type: 'button',
                  'data-gt': 'apps-notice-dismiss',
                  'aria-label': tt('appsNoticeDismiss'),
                  title: tt('appsNoticeDismiss'),
                  onClick: function () { setAppsNoticeDismissed(true); },
                }, tt('appsNoticeDismiss')))
              : null,
            /* 插件已更新但没重启（GET /git-tree/health）：复用 apps-notice 的结构与关闭按钮，
             * 只换文案与 data-gt。点掉写 localStorage（键带 repoVersion），下次真升级会重新提示。 */
            showStale
              ? h('div', {
                className: 'gt-apps-notice',
                'data-gt': 'stale-version',
                'data-level': 'info',
                role: 'status',
              },
                h('span', { className: 'gt-apps-notice-text' }, staleText),
                h('button', {
                  className: 'gt-apps-notice-close',
                  type: 'button',
                  'data-gt': 'stale-version-dismiss',
                  'aria-label': tt('appsNoticeDismiss'),
                  title: tt('appsNoticeDismiss'),
                  onClick: function () {
                    setStaleDismissed(true);
                    // 键带动作类型：点掉「刷新即可」不该连「需要重启」一起静音
                    writeStaleDismissed(
                      health && typeof health.repoVersion === 'string' ? health.repoVersion : '',
                      staleKind,
                    );
                  },
                }, tt('appsNoticeDismiss')))
              : null,
            /* 只读预览横幅：一眼看出「不是当前会话」+ 一键返回（v1.19.0 规矩：不承诺做不到的事）。
             * 失败/读不到的原因也写在这条里（树区那条说明用的是同一份判据），绝不留白屏。 */
            previewActive
              ? h('div', {
                className: 'gt-preview-bar',
                'data-gt': 'preview-banner',
                'data-level': preview.status === 'failed' ? 'warn' : 'info',
                role: 'status',
              },
                h('span', {
                  className: 'gt-preview-text',
                  'data-gt': 'preview-text',
                  // 短码只够识别，完整 id 留在这里（悬停可看，自测/验收也能直接取）
                  title: previewIdOf(preview),
                  'data-session': previewIdOf(preview),
                }, previewBannerText(preview, lang)),
                previewNoteText(preview, lang, previewPage)
                  ? h('span', { className: 'gt-preview-note', 'data-gt': 'preview-note' },
                    previewNoteText(preview, lang, previewPage))
                  : null,
                /* 预览态的「加载更早的事件」：用被预览会话的 sessionId 翻页。
                 * 翻不动 / 老 Host / 没 fetch → 按钮不出现，原因由下面那条 note 如实说。 */
                previewCanPage
                  ? h('button', {
                    className: 'gt-btn gt-preview-load',
                    type: 'button',
                    'data-gt': 'preview-load-earlier',
                    'aria-label': previewPageLoading ? tt('btnLoading') : tt('btnLoadEarlier'),
                    title: previewPageLoading ? tt('btnLoading') : tt('btnLoadEarlier'),
                    'aria-disabled': previewPageLoading ? 'true' : undefined,
                    disabled: previewPageLoading === true,
                    onClick: loadPreviewEarlierOnce,
                  }, previewPageLoading ? tt('btnLoading') : tt('btnLoadEarlier'))
                  : null,
                previewPageNote
                  ? h('span', { className: 'gt-preview-note', 'data-gt': 'preview-page-note' }, previewPageNote)
                  : null,
                h('button', {
                  className: 'gt-btn gt-preview-back',
                  type: 'button',
                  'data-gt': 'preview-back',
                  'aria-label': tt('previewBack'),
                  title: tt('previewBack'),
                  onClick: exitPreview,
                }, tt('previewBack')))
              : null,
            // 泳道卡片与「已折叠」都是树视图的东西：会话视图里一律不画
            sessionsOpen || !lanes.length ? null : h('div', { className: 'gt-lanes' }, laneCards),
            // 折叠提示只在没有 history-hint 顶替时出现（重会话降档已有「行数上限」说明，别重复）
            sessionsOpen || !showTrunc
              ? null
              : h('div', { className: 'gt-trunc' }, tt('truncOlder', { count: hiddenEvents })),
            // 会话视图不渲染事件树（省掉全部行 DOM 与画布），切回来还是原来那棵树
            sessionsOpen
              ? h('div', { className: 'gt-body gt-body-sessions' }, sessionsEl)
              : h('div', { className: 'gt-body' },
              h('div', { className: 'gt-scroll', ref: scrollRef, onScroll: onScroll },
                h('div', {
                  className: 'gt-canvas',
                  role: 'tree',
                  'aria-label': tt('treeLabel'),
                  onKeyDown: onTreeKeyDown,
                  style: { height: canvasH, minWidth: canvasW, position: 'relative' },
                },
                  h('svg', { className: 'gt-lines', width: canvasW, height: canvasH },
                    h('defs', null,
                      h('filter', { id: 'gt-glow', x: '-60%', y: '-60%', width: '220%', height: '220%' },
                        h('feGaussianBlur', { stdDeviation: '1.2' })
                      ),
                      h('mask', { id: 'gt-node-mask', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: canvasW, height: canvasH },
                        h('rect', { x: 0, y: 0, width: canvasW, height: canvasH, fill: '#fff' }),
                        view.holes
                      )
                    ),
                    h('g', { mask: 'url(#gt-node-mask)' }, view.items)
                  ),
                  rowEls,
                  visibleRows.length === 0
                    ? (previewActive
                      /* 预览读不到 / 读空：说清是哪一种，绝不落到「开始一次对话后…」那句假话上。 */
                      ? h('div', { className: 'gt-empty', 'data-gt': 'preview-empty-state' },
                          h('b', null, tt(previewEmptyTitleKey(preview))),
                          h('span', null, previewNoteText(preview, lang, previewPage) || tt('previewEmpty')))
                      : searchActive
                      // 0 命中：给一行说明 + 清空入口，否则用户以为树坏了
                      ? h('div', { className: 'gt-empty' },
                          h('b', null, tt('searchEmpty', { query: query.trim() })),
                          h('button', {
                            className: 'gt-btn', type: 'button', 'data-gt': 'search-reset',
                            'aria-label': tt('searchClear'),
                            onClick: function () { setQuery(''); },
                          }, tt('searchClear')))
                      : h('div', { className: 'gt-empty' },
                          h('b', null, tt('emptyTitle')),
                          h('span', null, tt('emptyHint'))))
                    : null
                )
              ),
              showCapsule
                ? h('button', { className: 'gt-capsule', type: 'button', onClick: resumeFollow }, tt('capsuleLatest'))
                : null
            ),
            /* 压缩 / 降档说明条：放在底部图例上方 —— 视线正好落在「树为什么这么短」的疑问上，
             * 又不抢树的注意力。role=status 让读屏器在内容变化时能播报。 */
            /* 预览时一律不画这条：它的两个按钮（加载更早 / 从磁盘加载）都作用于
             * props.sessionId（当前会话），在别人的树上挂它们是点错会话的陷阱。 */
            sessionsOpen || previewActive || !hint
              ? null
              : h('div', {
                className: 'gt-history-hint',
                'data-gt': 'history-hint',
                'data-level': hint.level,
                role: 'status',
              },
                h('span', { className: 'gt-history-hint-text' }, hint.text),
                // 只说明「历史被修剪了」不够：真的能点回来。firstSeq > 1 时才有这个按钮。
                canLoadEarlier
                  ? h('button', {
                    className: 'gt-btn gt-history-hint-btn',
                    type: 'button',
                    'data-gt': 'load-earlier',
                    // 无障碍名称必须跟可见文案一致，否则读屏器读的还是「加载更早的事件」
                    'aria-label': olderDead ? tt('btnNoMore') : tt('btnLoadEarlier'),
                    title: olderDead ? tt('btnNoMore') : tt('btnLoadEarlier'),
                    'aria-disabled': (olderLoading || olderDead) ? 'true' : undefined,
                    disabled: olderLoading || olderDead,
                    onClick: loadEarlierOnce,
                  }, olderLoading ? tt('btnLoading') : (olderDead ? tt('btnNoMore') : tt('btnLoadEarlier')))
                  : null,
                /* 压缩修剪掉的记录在磁盘上还在（/git-tree/history）：一页 500 条，点一次翻一页。
                 * 失败 / 降级（本机 Node 没有 zstd）就让按钮消失并在提示条说明，绝不挂死按钮。 */
                canLoadDiskHistory
                  ? h('button', {
                    className: 'gt-btn gt-history-hint-btn',
                    type: 'button',
                    'data-gt': 'load-disk-history',
                    // 无障碍名称必须跟可见文案一致
                    'aria-label': diskLoading ? tt('btnLoading') : (diskMore ? tt('btnLoadDisk') : tt('diskAll')),
                    title: diskLoading ? tt('btnLoading') : (diskMore ? tt('btnLoadDisk') : tt('diskAll')),
                    'aria-disabled': (diskLoading || !diskMore) ? 'true' : undefined,
                    disabled: diskLoading || !diskMore,
                    onClick: loadDiskOnce,
                  }, diskLoading ? tt('btnLoading') : (diskMore ? tt('btnLoadDisk') : tt('diskAll')))
                  : null,
                diskNodes.length > 0
                  ? h('span', {
                    className: 'gt-history-hint-count',
                    'data-gt': 'disk-count',
                  }, tt('diskLoaded', { n: diskNodes.length }))
                  : null,
                diskNote
                  ? h('span', {
                    className: 'gt-history-hint-note',
                    'data-gt': 'disk-note',
                  }, diskNote)
                  : null),
            /* 「只显示最近 N 个子代理」的说明：只在真的裁掉了东西时出现（没裁剪就不打扰） */
            sessionsOpen || !recentOnly || !(hiddenLanes > 0)
              ? null
              : h('div', {
                className: 'gt-recent-note',
                'data-gt': 'recent-note',
                role: 'status',
              }, recentSummary(lanes, hiddenLanes, lang)),
            /* 错误导航条：放在底部图例**上方**一行。
             * 为什么选这里而不是顶栏：顶栏已经挤了 8 个按钮 + 搜索框（窄面板时搜索框只剩 48px），
             * 再加两个按钮会把它压没；底部图例上方是一条空带（提示条本来就在这里），
             * 视线在「树为什么这么短」的疑问区附近，顺手就能点「下一个错误」。
             * 计数器按当前可见行算，和跳转同源（搜索过滤后 n 也跟着变）。 */
            sessionsOpen ? null : h('div', {
              className: 'gt-nav',
              'data-gt': 'nav-error',
              role: 'group',
              'aria-label': tt('navErrorLabel'),
            },
              h('button', {
                className: 'gt-btn gt-nav-btn', type: 'button',
                'data-gt': 'nav-error-prev',
                'aria-label': tt('navErrorPrev'), title: tt('navErrorPrev'),
                disabled: errorNav.length === 0,
                onClick: function () { gotoNav('error', -1); },
              }, '‹'),
              h('span', {
                className: 'gt-nav-count',
                'data-on': errorNav.length ? '1' : '0',
                'aria-live': 'polite',
              }, errorNav.length
                ? tt('navErrorCount', { k: errorPos >= 0 ? errorPos + 1 : 1, n: errorNav.length })
                : tt('navErrorNone')),
              h('button', {
                className: 'gt-btn gt-nav-btn', type: 'button',
                'data-gt': 'nav-error-next',
                'aria-label': tt('navErrorNext'), title: tt('navErrorNext'),
                disabled: errorNav.length === 0,
                onClick: function () { gotoNav('error', 1); },
              }, '›')),
            sessionsOpen ? null : h('footer', { className: 'gt-legend' },
              h('span', null, tt('legendLine1')),
              h('span', null, tt('legendLine2')),
              lanes.length <= 1
                ? (catalogList.length > 0
                  // 已经有子代理、但它们在更早的、还没加载的历史里
                  ? h('span', { className: 'gt-legend-hint' }, tt('legendOlderHint'))
                  : h('span', { className: 'gt-legend-hint' }, tt('legendForkHint')))
                : null,
              // 底部统计：事件 / 泳道 / 跨度 / 错误 / 常用工具（全部走 STRINGS）
              h('span', { className: 'gt-stats', 'data-gt': 'stats' },
                stats.topTools.length
                  ? tt('statsLine', {
                    events: stats.events,
                    lanes: stats.lanes,
                    span: formatSpan(stats.spanMs, lang),
                    errors: stats.errors,
                    tools: stats.topTools.map(function (x) { return x.name + '×' + x.count; }).join(' '),
                  })
                  : tt('statsLineNoTools', {
                    events: stats.events,
                    lanes: stats.lanes,
                    span: formatSpan(stats.spanMs, lang),
                    errors: stats.errors,
                  })),
              // 压缩的实际代价：没有数据时整条不出现（绝不显示「0 tokens」）
              compactTokens > 0
                ? h('span', {
                  className: 'gt-legend-hint',
                  'data-gt': 'compact-tokens',
                }, tt('legendCompacted', { tokens: formatTokens(compactTokens, lang) }))
                : null,
              /* 压缩节奏：紧挨着「共切掉多少」——前者是一次快照，后者才是「在加速还是稳定」。
               * 火花线纯装饰（aria-hidden），读屏只读文案；没有 tokens 数据时它是等高细线。 */
              showRhythm
                ? h('svg', {
                  className: 'gt-spark',
                  'data-gt': 'compact-spark',
                  'data-trend': rhythm.trend,
                  width: 120, height: 16, viewBox: '0 0 120 16',
                  'aria-hidden': 'true', focusable: 'false',
                }, rhythmBars(rhythmMarks, history ? history.firstSeq : NaN, history ? history.lastSeq : NaN)
                  .map(function (b, i) {
                    return h('rect', { key: 'spark' + i, x: b.x, y: b.y, width: 2, height: b.h, rx: 0.5 });
                  }))
                : null,
              showRhythm
                ? h('span', {
                  className: 'gt-legend-hint gt-rhythm',
                  'data-gt': 'compact-rhythm',
                  'data-trend': rhythm.trend,
                }, rhythmText)
                : null,
              /* 压缩有效性：紧挨着节奏 —— 前者说「多频繁」，这一条才说「有没有用」。
               * 样本不足 / 老 Host 不带 tokens 时整条不出现（comparable=false），绝不显示占位。 */
              showEffect
                ? h('span', {
                  className: 'gt-legend-hint gt-effect',
                  'data-gt': 'compact-effect',
                  'data-verdict': effect.verdict,
                }, effectText)
                : null,
              /* 最慢的一轮：整条就是一个按钮 —— 点它 = 滚到那一行并高亮（jumpToRow）。
               * 没有 durationMs 的老 Host 不渲染这一条（slowestText 为空）。 */
              slowestText
                ? h('button', {
                  className: 'gt-btn gt-legend-hint gt-slowest',
                  type: 'button',
                  'data-gt': 'slowest-turn',
                  'aria-label': tt('slowestTurnAria'),
                  title: tt('slowestTurnAria'),
                  onClick: jumpToSlowest,
                }, slowestText)
                : null,
              // 长会话只加载了尾部一页时，早先的子代理不在窗口里：给一个明确的「往前翻」入口
              lanes.length <= 1 && catalogList.length > 0
                ? h('button', {
                  className: 'gt-btn', type: 'button', 'data-gt': 'older',
                  'aria-label': tt('btnOlder'), onClick: loadOlder,
                }, tt('btnOlder'))
                : null),
            // 光线层（整屏固定、不吃鼠标）：所有飞行动效都画在这里
            h('svg', { className: 'gt-beam-layer', ref: beamSvgRef, 'aria-hidden': 'true' },
              h('defs', null,
                h('filter', { id: 'gt-beam-glow', x: '-200%', y: '-200%', width: '500%', height: '500%' },
                  h('feGaussianBlur', { stdDeviation: '2.6', result: 'blur' }),
                  h('feMerge', null,
                    h('feMergeNode', { in: 'blur' }),
                    h('feMergeNode', { in: 'SourceGraphic' })))),
              h('g', null)),
            tipEl
          );
        }

        /* 对外组件 = ErrorBoundary 包住的面板；把 client ctx 顺带传进去，面板要靠它读子会话 projection */
        function GitTreePanel(props) {
          return h(GitTreeBoundary, null, h(GitTreeInner, props));
        }

        /** 注册用的组件：把 ctx 塞进 props（slot 只传框架 props）。 */
        function makePanel(ctx) {
          return function GitTreePanelWithHost(props) {
            return h(GitTreePanel, Object.assign({}, props, { __ctx: ctx }));
          };
        }

        function GitTreeTitle() {
          return h('span', { className: 'gt-tab-title' }, 'GitTree');
        }

        /* 降级抽屉：sidebarRightTabs 不可用时用 shell.overlay 兜底 */
        function makeFallbackDrawer(ctx) {
          return function FallbackDrawer() {
            let sessionId;
            try {
              /* v1.110.0：DSH 0.3.0 起 sessions.list 是 ObservableSnapshot（不是函数）。
               * 新形状取 getSnapshot().ids 的最后一项；旧形状（函数返回数组）照旧。 */
              const svc = ctx && ctx.sessions;
              const list = svc && svc.list;
              let arr = [];
              if (typeof list === 'function') {
                const v = list();
                arr = Array.isArray(v) ? v : (v && Array.isArray(v.items) ? v.items : []);
              } else if (list && typeof list.getSnapshot === 'function') {
                const snap2 = list.getSnapshot();
                const ids = snap2 && Array.isArray(snap2.ids) ? snap2.ids : [];
                arr = ids.map(function (id) { return (snap2.byId && snap2.byId[id]) || { id: id, sessionId: id }; });
              }
              const last = arr.length ? arr[arr.length - 1] : null;
              if (last) sessionId = last.sessionId || last.id;
            } catch (err) {
              sessionId = undefined;
            }
            return h('div', {
              className: 'gt-drawer',
              style: {
                position: 'fixed', right: 0, top: 44, bottom: 0, width: 320, zIndex: 90,
                pointerEvents: 'auto',
                background: 'var(--dsw-alias-bg-layer-1,#16181d)',
                borderLeft: '1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08))',
              },
            }, h(GitTreePanel, { sessionId: sessionId }));
          };
        }

        /* ===== 每个会话首次自动打开一次 ===== */
        function readFlag(key) {
          try {
            if (typeof window === 'undefined' || !window.localStorage) return null;
            return window.localStorage.getItem(key);
          } catch (err) {
            return null;
          }
        }

        function writeFlag(key) {
          try {
            if (typeof window === 'undefined' || !window.localStorage) return;
            window.localStorage.setItem(key, '1');
          } catch (err) {
            /* 隐私模式写不进去也无所谓 */
          }
        }

        /* 每个会话首次自动打开一次。
         * 为什么不用单一来源：`ctx.sidebarRight.mounted` 在某些时机还没产出值，
         * 而 `openTab` 在没有“屏上会话的 store”时会抛。这里三条来源 + 轮询兜底，
         * 任一条拿到 session 就先试开，开成功才写 localStorage 标记。 */
        function installAutoOpen(ctx) {
          const sb = ctx && ctx.sidebarRight;
          const timers = [];
          let stopped = false;
          const handled = Object.create(null); // sid → 本页内已试过（成功或本来就有标记）
          const retries = Object.create(null); // sid → openTab 未就绪的失败次数
          let lastSid = null;

          const later = function (fn, ms) {
            const t = setTimeout(function () {
              if (stopped) return;
              try { fn(); } catch (err) { warn(ctx, 'auto open 定时器异常', err); }
            }, ms);
            timers.push(t);
            return t;
          };

          const isExpanded = function () {
            try {
              return typeof sb.isExpanded === 'function' ? sb.isExpanded() !== false : true;
            } catch (err) {
              return true;
            }
          };

          const openTab = function () {
            if (!sb || typeof sb.openTab !== 'function') throw new Error('sidebarRight.openTab 不存在');
            sb.openTab(TAB_KIND, { revealIfOpened: true });
          };

          // 屏上会话 id：mounted observable → mounted 值/函数 → 会话列表。
          const readSid = function () {
            try {
              const m = sb && sb.mounted;
              if (m && typeof m.getSnapshot === 'function') {
                const v = m.getSnapshot();
                if (v) return v;
              }
              if (typeof m === 'function') {
                const v = m();
                if (v) return v;
              }
              if (m && typeof m === 'object' && typeof m.sessionId === 'string') return m.sessionId;
            } catch (err) { /* 继续往下试 */ }
            try {
              const list = ctx.sessions && ctx.sessions.list;
              const snap = list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : null;
              if (!snap) return null;
              return snap.current || snap.selected || snap.currentSessionId
                || (snap.byId && snap.selectedId ? snap.byId[snap.selectedId] : null) || null;
            } catch (err) {
              return null;
            }
          };

          const attempt = function (sid) {
            if (!sid) return;
            if (handled[sid]) return;
            if (readFlag('dsh.gittree.autoOpened.v1.' + sid)) { handled[sid] = true; return; }
            try {
              openTab();
            } catch (err) {
              // 没有屏上 store 时会抛：同会话短退避重试几次，别把这次机会丢掉。
              retries[sid] = (retries[sid] || 0) + 1;
              if (retries[sid] <= 4) {
                later(function () { attempt(sid); }, 500);
              } else {
                handled[sid] = true;
                warn(ctx, 'openTab 多次未就绪，放弃该会话', err);
              }
              lastSid = sid;
              return;
            }
            // openTab 作用于“当前屏上会话”；切换的瞬间可能已经不是 sid 了，所以重读一次再记账。
            const cur = readSid() || sid;
            handled[sid] = true;
            handled[cur] = true;
            writeFlag('dsh.gittree.autoOpened.v1.' + cur);
            try { console.log('[git-tree] auto opened for', String(cur)); } catch (e) { /* ignore */ }
            if (!isExpanded()) later(function () { try { openTab(); } catch (err) { /* ignore */ } }, 700);
          };

          // 轮询 20 × 600ms = 12s，够等连接世代与会话 store 就绪。
          // 注意：**不要**用全局“已开过”开关 —— 右侧栏布局是按会话存的，
          // 每个会话首次进来都要有自己的那个 tab，否则切会话后就是空面板。
          let tick = 0;
          const loop = function () {
            if (stopped) return;
            tick += 1;
            const sid = readSid();
            if (sid) attempt(sid);
            if (tick < 20) later(loop, 600);
          };
          later(loop, 500);

          // 同时挂 mounted 订阅：之后每次切会话都会触发一次（会话切换不限于启动那 12 秒）。
          let unsub = null;
          try {
            const m = sb && sb.mounted;
            if (m && typeof m.subscribe === 'function') unsub = m.subscribe(function (sid) { attempt(sid); });
          } catch (err) {
            warn(ctx, 'mounted.subscribe 失败', err);
          }
          try { console.log('[git-tree] autoopen installed'); } catch (e) { /* ignore */ }

          return function dispose() {
            stopped = true;
            timers.forEach(function (t) {
              try { clearTimeout(t); } catch (err) { /* ignore */ }
            });
            timers.length = 0;
            if (unsub && typeof unsub === 'function') {
              try { unsub(); } catch (err) { /* ignore */ }
            }
            unsub = null;
          };
        }

        function runEffect(ctx, factory, label) {
          if (ctx && typeof ctx.effect === 'function') {
            try {
              ctx.effect(factory, label);
              return;
            } catch (err) {
              warn(ctx, label + ' 注册抛错', err);
            }
          }
          try {
            factory();
          } catch (err) {
            warn(ctx, label + ' 直接执行抛错', err);
          }
        }

        function registerOverlayFallback(ctx) {
          try {
            if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') return noop;
            const dispose = ctx.slots.inject('shell.overlay', function () {
              return ctx.slots.register({
                name: 'shell.overlay',
                id: 'dsh-git-tree-fallback',
                order: 900,
              }, makeFallbackDrawer(ctx));
            });
            return typeof dispose === 'function' ? dispose : noop;
          } catch (err) {
            warn(ctx, 'shell.overlay 降级也失败', err);
            return noop;
          }
        }

        return {
          inject: ['slots', 'sidebarRight', 'sidebarRightTabs', 'sessions', 'uiConversation'],
          apply(ctx) {
            if (!ctx) return;
            try { console.log('[git-tree] apply'); } catch (e) { /* 日志不许抛 */ }

            // ① 右侧栏 tab 类型；失败就退到 shell.overlay 抽屉
            runEffect(ctx, function () {
              let dispose = noop;
              try {
                dispose = ctx.sidebarRightTabs.register({
                  id: PKG,
                  kind: TAB_KIND,
                  title: function () { return 'GitTree'; },
                  guide: [{
                    id: TAB_KIND,
                    order: 520,
                    title: function () { return 'GitTree 事件树'; },
                    description: function () { return '子代理分叉 / 审查 / 提交 / 推送的会话事件图'; },
                  }],
                });
                try { console.log('[git-tree] tab type registered'); } catch (e) { /* 日志不许抛 */ }
              } catch (err) {
                warn(ctx, 'sidebarRightTabs.register 失败，改用 shell.overlay 降级', err);
                dispose = registerOverlayFallback(ctx);
              }
              return typeof dispose === 'function' ? dispose : noop;
            }, 'git-tree: tab type');

            // ② tab 正文
            runEffect(ctx, function () {
              try {
                return ctx.slots.inject('sidebar.right.pane.tab', function () {
                  return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: PKG }, makePanel(ctx));
                });
              } catch (err) {
                warn(ctx, 'tab 正文注册失败', err);
                return noop;
              }
            }, 'git-tree: tab body');

            // ③ tab 标题
            runEffect(ctx, function () {
              try {
                return ctx.slots.inject('sidebar.right.pane.tab.title', function () {
                  return ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: PKG }, GitTreeTitle);
                });
              } catch (err) {
                warn(ctx, 'tab 标题注册失败', err);
                return noop;
              }
            }, 'git-tree: tab title');

            // ④ 每个会话首次自动打开一次（不装用户根本看不到面板）
            runEffect(ctx, function () { return installAutoOpen(ctx); }, 'git-tree: auto open');
          },
        };
      },
    });
  }

  /* ===== 纯函数挂到调试口（自测脚本要用） ===== */
  try {
    window.__DSH_GITTREE_DEBUG__ = {
      buildRelayTree: buildRelayTree,
      classify: classify,
      GLYPHS: GLYPHS,
      ROW_H: ROW_H,
      LANE_W: LANE_W,
      LANE_X0: LANE_X0,
      LANE_COLORS: LANE_COLORS,
      MAX_ROWS: MAX_ROWS,
      HEAVY_NODES: HEAVY_NODES,
      HEAVY_MAX_ROWS: HEAVY_MAX_ROWS,
      HEAVY_RECHECK_MS: HEAVY_RECHECK_MS,
      historyHint: historyHint,
      recentLanesFilter: recentLanesFilter,
      recentSummary: recentSummary,
      RECENT_LANE_LIMIT: RECENT_LANE_LIMIT,
      missingKind: missingKind,
      mergeHistoryNodes: mergeHistoryNodes,
      historyBudget: historyBudget,
      // 换会话时「从磁盘补回的历史」复位到的那一组值（= 各 useState 初值），自测直接打
      DISK_RESET: DISK_RESET,
      // 在飞响应 / 定时器的归属判定（切会话后整条丢弃），纯函数给自测直接打
      historyPageOwned: historyPageOwned,
      nodeTailSig: nodeTailSig,
      outlineSignature: outlineSignature,
      callsSignature: callsSignature,
      laneX: laneX,
      rowY: rowY,
      demoTool: demoTool,
      getDemoData: getDemoData,
      createBeamLayer: createBeamLayer,
      FALLBACK_APPS: FALLBACK_APPS,
      appsNotice: appsNotice,
      // 版本诊断（/health 的 stale / clientStale + 两个版本号）：纯函数给自测直接打
      staleVersionText: staleVersionText,
      staleNotice: staleNotice,
      staleNoticeKind: staleNoticeKind,
      staleDismissKindKey: staleDismissKindKey,
      staleDismissKey: staleDismissKey,
      readStaleDismissed: readStaleDismissed,
      writeStaleDismissed: writeStaleDismissed,
      STALE_DISMISS_PREFIX: STALE_DISMISS_PREFIX,
      readCalls: readCalls,
      saveCalls: saveCalls,
      STRINGS: STRINGS,
      t: t,
      matchEvent: matchEvent,
      computeStats: computeStats,
      formatSpan: formatSpan,
      formatTokens: formatTokens,
      // 回合耗时（turn-end.durationMs）：纯函数给自测直接打，两种语言都可传
      formatDuration: formatDuration,
      compactRangeText: compactRangeText,
      compactionRhythm: compactionRhythm,
      compactionRhythmText: compactionRhythmText,
      rhythmBars: rhythmBars,
      compactionEffectiveness: compactionEffectiveness,
      compactionEffectText: compactionEffectText,
      // 派发结构（Host /stats 的 dispatch 同口径）：纯函数给自测直接打
      subagentDispatchStats: subagentDispatchStats,
      dispatchSummaryText: dispatchSummaryText,
      callsPerTurnText: callsPerTurnText,
      // 重试次数 + 失败原因种类数（/stats 顶层 retries）：纯函数给自测直接打
      retrySummaryText: retrySummaryText,
      buildMarkdownExport: buildMarkdownExport,
      buildSvgExport: buildSvgExport,
      buildJsonExport: buildJsonExport,
      navRows: navRows,
      nextNavIndex: nextNavIndex,
      hitParts: hitParts,
      HIT_LIMIT: HIT_LIMIT,
      MAX_SVG_ROWS: MAX_SVG_ROWS,
      clockHms: clockHms,
      readPrefs: readPrefs,
      writePrefs: writePrefs,
      resolveLang: resolveLang,
      // 会话总览（GET /git-tree/sessions）的纯函数与本地记忆
      sortSessions: sortSessions,
      filterSessions: filterSessions,
      // 「排不出来」的计数（v1.56.0）：判据跟着当前排序键走，三个纯函数给自测直接打
      sessSortValueMissing: sessSortValueMissing,
      sessSortMissingCount: sessSortMissingCount,
      sessUncountedSuffix: sessUncountedSuffix,
      // 「这一行算没算出来」（Host：statsReady / statsMissing）：纯函数与说明条构建器给自测直接打
      sessStatCell: sessStatCell,
      sessStatsNotMeasured: sessStatsNotMeasured,
      sessionsStatsMissingNote: sessionsStatsMissingNote,
      sessionsStatsMissingRow: sessionsStatsMissingRow,
      // 选中态提示（分半信度偏低的那五项）：判据与整句都是纯函数，自测直接打同一个函数
      sessionsSortCaveat: sessionsSortCaveat,
      sessionsSortCaveatRow: sessionsSortCaveatRow,
      SESS_STAT_PLACEHOLDER: SESS_STAT_PLACEHOLDER,
      // 会话列表翻页（Host：offset / hasMore）：纯函数给自测直接打
      sessionsHasMore: sessionsHasMore,
      mergeSessionPages: mergeSessionPages,
      sessionsListUrl: sessionsListUrl,
      sessionBudgetNote: sessionBudgetNote,
      // 空会话列表该说哪句话（rootAbsent / missing / empty / emptyMatch 四种状态）：纯函数给自测直接打
      sessionsEmptyNotice: sessionsEmptyNotice,
      // 计数文案的唯一入口（v1.57.0）：搜索态「N 个匹配 / 共 M 个会话」，不搜索保持原句
      sessionsCountText: sessionsCountText,
      // 翻页按钮的文案（搜索态说「更多匹配的会话」）：按钮出不出现仍只看 hasMore
      sessionsMoreLabel: sessionsMoreLabel,
      sessionsMoreRow: sessionsMoreRow,
      SESSIONS_PAGE_LIMIT: SESSIONS_PAGE_LIMIT,
      // 只读预览另一个会话（GET /git-tree/history）：横幅/说明/入口按钮的纯函数给自测直接打
      previewIdOf: previewIdOf,
      previewIdLabel: previewIdLabel,
      previewBannerText: previewBannerText,
      previewNoteText: previewNoteText,
      previewEmptyTitleKey: previewEmptyTitleKey,
      previewOpenRow: previewOpenRow,
      // 会话列表键盘（v1.43.0）：Enter 看树 / 当前会话只给解释；三个纯函数给自测直接打
      sessionsEnterPlan: sessionsEnterPlan,
      sessionsKeyPlan: sessionsKeyPlan,
      sessionsSelfHint: sessionsSelfHint,
      // 焦点 ↔ 选中 的 ARIA 通道（v1.45.0）：id 生成器与两套模型（activedescendant / roving）的判据
      domIdPart: domIdPart,
      sessionOptionId: sessionOptionId,
      treeItemId: treeItemId,
      activeDescendantId: activeDescendantId,
      rovingTabIndex: rovingTabIndex,
      PREVIEW_PAGE_LIMIT: PREVIEW_PAGE_LIMIT,
      // 预览会话的往回翻页（previewPage 的合并/隔离/文案）：纯函数给自测直接打
      previewPageOf: previewPageOf,
      previewPageNodes: previewPageNodes,
      previewNextBefore: previewNextBefore,
      mergePreviewPage: mergePreviewPage,
      previewPageFail: previewPageFail,
      previewPageNoteText: previewPageNoteText,
      burnLevel: burnLevel,
      formatPressure: formatPressure,
      formatBytesText: formatBytesText,
      toolEvennessText: toolEvennessText,
      callDensityTrendText: callDensityTrendText,
      // v1.52.0：三个新指标的格式化函数 + 「排序键 → 值格」的机制（方案 C）
      eventsPerCallText: eventsPerCallText,
      tokenInputPerEventText: tokenInputPerEventText,
      outputInputRatioText: outputInputRatioText,
      // v1.53.0：用户消息占比的格式化（0 是有效观测，4 位小数补零）
      userMessageShareText: userMessageShareText,
      // v1.54.0：调用间隔变异系数的格式化（0 也是有效观测，3 位小数补零）
      callGapCvText: callGapCvText,
      // v1.59.0：每轮调用次数的值格（0 也是有效观测，1 位小数补零）
      callsPerTurnCellText: callsPerTurnCellText,
      // v1.82.0：工具失败率的值格（0 也是有效观测，4 位小数补零；绝不压成 0.1 / 0）
      toolFailRatioText: toolFailRatioText,
      sessionSortKeyValueText: sessionSortKeyValueText,
      SESSION_SORT_VALUE_NOTES: SESSION_SORT_VALUE_NOTES,
      relativeTime: relativeTime,
      // 投影新旧两种形状的取值（v1.110.0）：自测直接打这个纯函数
      readOneProjection: readOneProjection,
      // 子会话 retain 选项与 Chat 空数组分类（v1.110.1）：自测直接打这两个纯函数
      childRetainOptions: childRetainOptions,
      childChatState: childChatState,
      planChildReads: planChildReads,
      shouldLogChildChatFacet: shouldLogChildChatFacet,
      SESSION_SORT_KEYS: SESSION_SORT_KEYS,
      SESSION_SORT_LABELS: SESSION_SORT_LABELS,
      isSessionSortKey: isSessionSortKey,
      BURN_COLORS: BURN_COLORS,
      readViewKey: readViewKey,
      writeViewKey: writeViewKey,
      // 排序选择的本地记忆（v1.58.0）：接受假 storage 的纯函数，自测直接打
      readSortKey: readSortKey,
      writeSortKey: writeSortKey,
      SORT_STORAGE_KEY: SORT_STORAGE_KEY,
      DEFAULT_SESS_SORT: DEFAULT_SESS_SORT,
      readSessionsCache: readSessionsCache,
      writeSessionsCache: writeSessionsCache,
      VIEW_STORAGE_KEY: VIEW_STORAGE_KEY,
      SESSIONS_STORAGE_KEY: SESSIONS_STORAGE_KEY,
      // 每次树重建后由组件写入（见 GitTreeInner 里的 effect）；这里只占位，保证键始终存在
      lastDiag: null,
    };
  } catch (err) {
    /* window 不存在时安静跳过 */
  }

  loadModule();
})();

