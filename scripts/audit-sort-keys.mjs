#!/usr/bin/env node
/**
 * 24 个排序键的实测质量普查：哪些键真的有信息量，哪些只是同一根轴的不同说法。
 *
 * ## 为什么要有这个脚本
 *
 * 插件有 26 个排序键（见 index.js 的 SESSION_SORT_KEYS），但**从来没人系统回答过「哪些真的有用」**。
 * 一次 200 个真实会话的普查结论是相当严峻的：5 个键与别的键 |rho| > 0.8（同一条轴换个说法），
 * 2 个键众数占比 96%，1 个键只有 38% 的会话有值。那 2 个 96% 的键后来查明是
 * **两种完全不同的病**（见下），旧判据把它们一起报成了 degenerate。
 * 那些数字以前只存在于一次对话里 —— 没有脚本、没有断言，下次谁也不知道怎么复现。
 *
 * 这个脚本把那次普查变成可复跑的：起一个假 ctx 拿到 Host 的 /sessions 路由（与
 * scripts/verify-history-real.mjs 同一套 fixture 手法），对于 24 个键逐个算
 * 覆盖 / 取值数 / 众数占比 / 与其它 19 键的最高 |rho|，并按固定判据给出 verdict。
 *
 * ## 判据（「一个值占了绝大多数行」有两种病，处方相反，必须分开判）
 *
 * 「众数占比 > 50%」本身不是诊断：它同时覆盖下面两种病，而处方正好相反。
 *
 *   scale-collapse  刻度塌缩（**真缺陷，要改刻度**）：本来散在 (M, M+1] 区间里的许多
 *                   不同值被取整压进了 M。既然 (M, M+1] 里有东西，紧邻的 M+1 这一档
 *                   必然也有一大批 —— 那些原本就属于下一档的样本。v1.66 的 burn 就是
 *                   这样：count(M)=125、count(M+1)=51，比值 0.4080。
 *
 *   sparse          真实低频（**不是缺陷，什么都不用改**）：分布本身在 M 之后就断开了，
 *                   M+1 是真空。v1.69 的 compactions / pressure 就是这样：200 个会话里
 *                   192 个从没压缩过 / 压力为 0，count(M+1)=0、比值 0.0000。
 *
 * 判据（众数分支只在众数占比 > 50% 时进入；阈值来由见 SCALE_COLLAPSE_NEXT_RATIO）：
 *
 *   scale-collapse  modeShare > 50% 且 count(M+1)/count(M) >= 0.05
 *   sparse          modeShare > 50% 且 count(M+1)/count(M) <  0.05
 *   degenerate      不同取值 < 3 种（另一个病：取值太少，与分布形状无关）
 *   low-coverage    非 null 覆盖率 < 50%（一半以上的会话量不出这个键）
 *   collinear       与其它 19 键的最高 |rho| > 0.8
 *   ok              以上都不满足
 *
 * 优先级：degenerate（取值太少）> scale-collapse / sparse > low-coverage > collinear > ok。
 * 一个又退化又共线的键，最该说的是「退化」—— 把它报成 collinear 会让读者以为
 * 「反正还有别的键能替代它」，而真相是这个键的取值本身就塌了。
 * 取值太少排最前还有一个算术原因：distinct === 1 时众数占比必然 100%、M+1 必然 0，
 * 不先拦住就会把它判成 sparse（真实低频），而它其实是「只有一个取值」。
 *
 * 相关一律用 tie-aware Spearman（并列取平均秩再算 Pearson），null **成对剔除**，绝不当 0：
 * 没量到的样本不是「0 次调用 / 0 条记录」，把它当 0 会把覆盖率缺口伪装成真实的极值。
 *
 * **众数不在整数刻度上时（例如 1.5），M+1 这条判据标 n/a**：M+1 只有在整数网格上才是
 * 一个分档边界；对连续量拿「众数加 1」去问「下一档有没有人」，问的并不是刻度问题，
 * 答的也不是。这时不猜 sparse 也不猜 scale-collapse，退回低覆盖 / 共线 / ok 判据，
 * 并在 why 里注明 n/a。代价是：以 0.1、10 这类非 1 步长取整的塌缩测不出来
 * （理由见 adjacency() 的注释）—— 宁可漏报也不误报，因为 sparse 是 pass 类，
 * 误报 scale-collapse 却会让人去改一个本来没问题的刻度。
 *
 * ## 第二条判据：「前 N 名分得开吗」（topDistinct / topCap / topRatio / topVerdict）
 *
 * 上面那条 count(M+1)/count(M) 有一个隐含前提：**步长是 1**。众数不是整数时它整条 n/a，
 * 于是「39 个不同取值、前 10 名却挤在 0.78~0.88」这种键（v1.71.0 的 toolEvenness，
 * 值序列 0.88 0.87 0.86 0.84 0.82 0.82 0.79 0.79 0.79 0.78）根本没有任何判据覆盖 ——
 * 它不是塌缩也不是低频，是「前几名读不出差别」。所以另加一条**不做任何步长假设**的判据：
 * 按这个键降序排，只问前 10 行有几个不同的值。
 *
 *   cap   = min(10, distinct)    理论上限（pressure 全库只有 9 个取值 → cap 是 9，不是 10）
 *   d10   = 前 10 行的不同取值数
 *   ratio = d10 / cap
 *
 * **必须用 ratio 而不是 d10**：pressure 的 d10 恰好是 9，但 9/9 = 100% 是满分 ——
 * 只看「d10 >= 9」会把一个干净的键误判成缺陷。有值样本不足 10 个时整条判据 n/a（不猜）。
 *
 * ratio < 0.9 记为 dense：前 10 名有重复取值。**dense 是中性观察，不报警。**
 * 注意：这不一定是缺陷 —— 小样本下不同会话的原始值可能本来就相同，任何精度都分不开。
 * 要判断「是取整压平还是本来就一样」，需要看未取整的原始值，而本脚本只读 /sessions
 * （已取整），拿不到。所以 dense 只作参考，不报警。
 * （v1.72.0 曾把它叫 crowded、并说「处方是提高精度」—— 那个诊断是错的；
 *   实测 [99,1] 的原始 entropy 是 0.0807931359，精度完全够，见 CHANGELOG 1.73.0。）
 *
 * dense **不替换** verdict（sparse / scale-collapse / degenerate / collinear /
 * low-coverage / ok），它是并排的第二列 topVerdict：一个键可以同时是 sparse 和 dense。
 * 也**不进** redundant（没有独立信息）的并集：它说的是「前 N 名有重复取值」这个观察，
 * 既不是「这一维没信息」，也不是「要改刻度 / 要提精度」。
 *
 * ## 第三条判据的机制细分：dupTie / dupValue（同一顶帽子下的两种病，处方相反）
 *
 * 「前 20 名重叠 >= 16/20」只说明**用户切过去看到同一份列表**，没说**为什么**。
 * 实测有两个成因，而且处方正好相反：
 *
 *   tieRate = 该键自己前 20 行里，相邻两行取同一个值的比例（分母 19）
 *             compactions 11/19 = 0.5789、pressure 11/19 = 0.5789、
 *             burn 7/19 = 0.3684、records 1/19 = 0.0526、toolCalls 1/19 = 0.0526
 *
 *   dupTie   两边 tieRate 都 >= 0.5 —— 两个键在多数会话上取同一个值（96% 是 0），
 *            前 20 名其实是被**同一条次级排序**（相等值下按 mtime 降序）排出来的。
 *            它们量的是不同的事，**删任何一个都不对**；真正的问题是「这个键在多数
 *            会话上没有信息」，处方是提覆盖率 / 换判据。
 *   dupValue 否则 —— 值本身就同序（burn ~ toolCalls / records），两个键确实在量
 *            同一件事，处方是合并或删一个。
 *
 * 同一条 dup 判据给出相反的两个下一步动作，所以必须分开标；阈值 0.5 的来由见
 * TIE_HIGH_SHARE 的注释（实测空档 0.3684 ~ 0.5789）。
 *
 * tieRate 只在真跑 overlap 时算得出（要按每个键各排一次，才有「该键自己的前 20 行」）；
 * overlapMatrix(tops, keys, n) 不传 seriesOf 时 tieRate / dupKind 一律 null，
 * 旧调用方与 ⑬⑭⑮ 的行为不变。
 *
 * ## 双口径（--lens）：同一条判据在两个样本集上给出相反答案
 *
 * 「与其它键的最高 |rho| > 0.8 即共线」这条判据**取决于你数了谁**。连续两版各在一个方向上
 * 出过假阴性（都是「只看一个口径就放走了一个已在另一个口径上共线的键」）：
 *
 *   v1.102  某指标  全量 0.724（通过）  /  200 窗口 0.839（翻脸）
 *           —— 只看全量，放走了已经在**生产窗口**里共线的候选
 *   v1.103  stepP90Ms 200 窗口 0.6726（通过） / 全量 0.8066（翻脸）
 *           —— 只看窗口，放走了在全量上已经共线的候选
 *
 * 所以本脚本能一次跑两个口径：
 *
 *   window  生产口径：Host 的扫盘窗口（默认 200 个最新会话，即用户真正看到的样本）
 *   full    全量口径：盘上所有会话（把 GITTREE_SESSIONS_LIMIT / GITTREE_SESSIONS_BUDGET_MS
 *           临时抬高到「不限」，详见 index.js 里那两个读数函数）
 *
 * `--lens both` 时 **collinear = 任一 / 两个口径 max|rho| > 0.8**（取最保守，不误杀：
 * 实测 24 个键里 14 个两个口径都 < 0.8）。逐口径的 max|rho| 与成对样本数都会打印出来；
 * `--json` 里每个键另带 lensRho（两个口径各一份，含 exceeded 标记）与 lensVerdicts / lensCoverage。
 *
 * **redundant（没有独立信息的键）按「逐条判据」合并，方向与 collinear 不同** —— 这是本版补的
 * 另一半机制：以前 `--lens both` 只并了 collinear，redundant / summary 仍只按主口径算，于是
 * 「只是口径不同」的结论被当成两个口径的共识。现在的规则是：
 *   · 共线：任一成立即算（与上面同一条，关系类判据，任一口径上都不可区分）；
 *   · 覆盖 / 刻度（degenerate、scale-collapse）：两个口径都成立才算 —— 窗口覆盖率会被 8 秒预算
 *     压低（partial 的会话字段全 null：toolEvenness 窗口 19.0% / 全量 61.7%），M+1 判据又会在
 *     整数计数键上误报（llmRetries 全量 count(M+1) = 77、比值 0.0724 判 scale-collapse，而它在
 *     窗口口径判 sparse、是真实低频）；
 *   · 只在一个口径上成立的结论**不进** redundant，进 `redundantOneSided`（带口径、判据、两边覆盖率），
 *     文本表格里单独一行打印 —— 不许静默丢掉，否则仍是拿一个口径冒充两个口径；
 *   · 逐口径的判定分布原样列在 `summary.lensLines`（文本里也并排打印），合并数字旁边永远有原始分布。
 *
 * **不要做第三个口径**：「全量里 burn 前 200」把 callsPerTurn 从 0.9389 / 0.8860 拉到 0.4922
 * 判 ok —— 等于洗白一个已共线的键。**选择规则比样本量更 dominant**，两个口径够了。
 *
 * **默认（不加 --lens）仍是单口径 window，输出与历史逐字一致**：既有断言与历次普查数字的
 * 可比性靠这一条。全量口径慢（实测 1360 个会话约 60s），要不要跑由调用方决定。
 *
 * ## 用法
 *   node scripts/audit-sort-keys.mjs              终端表格（默认 200 个样本）
 *   node scripts/audit-sort-keys.mjs --limit 50   只看前 50 个
 *   node scripts/audit-sort-keys.mjs --lens both  两个口径都算（collinear 取任一超标），逐口径打印
 *   node scripts/audit-sort-keys.mjs --lens full  只跑全量口径（全部会话；慢）
 *   node scripts/audit-sort-keys.mjs --reliability           分半信度表（默认 200 个会话；稀疏键用 --limit 600）
 *   node scripts/audit-sort-keys.mjs --reliability --json    分半信度的机器可读输出
 *   node scripts/audit-sort-keys.mjs --json       机器可读（合法 JSON，不含表格）
 *   node scripts/audit-sort-keys.mjs --self-test  用内联 fixture 跑 18 条断言（不读磁盘、不连 Host）
 *   node scripts/audit-sort-keys.mjs --help
 *
 * 退出码：0 = 正常（self-test 全过 / 普查跑完）；1 = self-test 有断言失败；
 *         2 = 参数错误，或者没有可分析的样本（测不了，不是「全部通过」）。
 *
 * 全程只读：对本机 Host 发 1 条 GET（跑 overlap 判据时另有 20 条，--skip-overlap 可省），
 * 不写会话目录、不联网。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import process from 'node:process'
import * as zlib from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)

/* ---------- 判据阈值（改这里就等于改判据） ---------- */

const DEGENERATE_MODE_SHARE = 50   // 众数占比 > 50% 只是「要细看」的入口，不再直接等于退化
const DEGENERATE_MIN_DISTINCT = 3  // 不同取值 < 3 种才是真正的退化（与分布形状无关）

/* 刻度塌缩 vs 真实低频的分界：看众数 M 的紧邻档 M+1 还有没有人。
 *
 * 阈值 0.05 是从真实数据定出来的，不是拍脑袋 —— 两边各留 8 倍以上余量：
 *   刻度塌缩  burn（v1.66，取整到整数）  count(M+1)/count(M) = 51/125 = 0.4080
 *   真实低频  compactions（v1.69）        count(M+1)/count(M) =  0/192 = 0.0000
 *   真实低频  pressure（v1.69）           count(M+1)/count(M) =  0/192 = 0.0000
 * 0.4080 与 0.0000 之间空了两个数量级，0.05 落在中间：离低频繁例还有无穷倍余量，
 * 离塌缩范例也有 8 倍余量。真出现 0.01~0.05 这类骑墙样本，说明这个键的刻度值得
 * 单独看一眼，但那已经不是「取整压平」这个机制了。 */
const SCALE_COLLAPSE_NEXT_RATIO = 0.05
const LOW_COVERAGE = 50            // 非 null 覆盖率 < 50% 即覆盖不足
const COLLINEAR_MAX_RHO = 0.8      // 与任一其它键 |rho| > 0.8 即共线
const MIN_PAIRED = 3               // 算相关系数至少要 3 对（与 check-metric-candidates.mjs 一致）

/* 「前 N 名分得开吗」—— 与上面所有判据**无关的独立维度**，理由见文件头。
 *
 * 阈值 0.9 = 前 10 行里至少 9 个不同取值才算分得开。真实数据校准（200 个会话）：
 *   toolEvenness   d10 7 / cap 10 = 70%  → dense（中性观察，不报警）
 *   burn           d10 9 / cap 10 = 90%  → ok（刚好过线）
 *   callsPerTurn   d10 9 / cap 10 = 90%  → ok
 *   pressure       d10 9 / cap  9 = 100% → ok（cap 生效，不是缺陷）
 * 0.9 落在 0.8 与 1.0 之间：前 10 只有 7 个不同，排队读不出差别；9/10 只是「一对并列」。
 *
 * 阈值只决定「记不记这个观察」，不决定「报不报警」：dense 永远不是缺陷标签，
 * 因为脚本拿不到未取整的原始值，无法区分「取整压平」与「样本太小本来就相等」。 */
const TOP_ROWS = 10
const TOP_DENSE_RATIO = 0.9

/* dup 的机制细分阈值：两边 tieRate 都 >= 0.5 才叫 dupTie（靠同一条次级排序）。
 *
 * 0.5 是从实测定的，两侧都留了余量（200 个会话的前 20 行，相邻同值比例）：
 *   靠次级排序  compactions 11/19 = 0.5789、pressure 11/19 = 0.5789
 *              （96% 的会话是 0；相等值下按 mtime 降序排，前 20 名其实由时间决定）
 *   值本身同序  burn 7/19 = 0.3684、records 1/19 = 0.0526、toolCalls 1/19 = 0.0526
 * 0.3684 与 0.5789 之间有空档，0.5 落在中间：离值同序那一侧还有 0.13 的余量，
 * 离次级排序那一侧还有 0.08。**两边都要满足**：只看自己会把 burn ~ toolCalls
 * 这种「自己 0.37、对方 0.05」错判成 dupTie（真正的机制是值本身同序）。
 * 出现 0.45~0.55 的骑墙样本时，说明这个键的同值程度正好在中间 —— 那是要重定阈值的信号，
 * 不是让它在两个标签之间摇摆的理由。 */
const TIE_HIGH_SHARE = 0.5

/** 与 index.js 的 SESSION_SORT_KEYS 逐字一致，顺序也一样：这就是被测的 24 个键。
 *  v1.80.0 新增 llmRetries，插在 callGapCv 之前 —— 与 index.js 的顺序逐字保持一致。
 *  v1.103.0 的 18 → 20：resultCharsPerCall 插在 eventsPerCall 之后（同属「一次调用」口径）、
 *  stepMedianMs 插在 jobDurationMs 之后（同属墙钟耗时），callGapCv 仍是最后一个键。
 *  **本版 20 → 22，是双口径复核第一次真用**：4 个候选（argsCharsPerCall / asstCharsPerMsg /
 *  outputTokensPerMsg / streamElsPerMsg）先临时进这张表跑 `--lens both --skip-overlap`，
 *  只有两个通过（measures 见下），另两个撤回：
 *    argsCharsPerCall    window 0.7384 / full 0.6637 → 保留（插在 callDensityTrend 之后）
 *    streamElsPerMsg     window 0.3952 / full 0.4686 → 保留（插在 userMessageShare 之后）
 *    asstCharsPerMsg     window 0.9173 / full 0.8950 → 撤回（与 outputTokensPerMsg 共线）
 *    outputTokensPerMsg  window 0.9173 / full 0.8950 → 撤回（同一对里的另一个）
 *  被驳回的两个在 /sessions 响应里照发，只是不进排序键 —— 两个口径都超 0.8 的键不进下拉框。
 *
 * 这是**第三份手抄表**（另两份：index.js 的 SESSION_SORT_KEYS、client.js 的下拉框）。
 * v1.99.0 它曾停在 17 键而其余两份是 18 键，当时整套测试全绿、靠人读文档才发现。
 * 本版 25 → 26：readLinesMed 与 shellFailRate 两个候选先一起临时进这张 27 键表跑
 * `--lens both --skip-overlap`（window 199 个会话 / full 1373 个会话，任一 |rho| > 0.8 即驳回）：
 *   readLinesMed   0.4349 / 0.2754 → 通过，进表（插在 resultCharsPerCall 之后：同属「内容体量」一族）
 *   shellFailRate  0.4330 / 0.2395 → 没被共线驳回，但**不进表**：分半信度只有 0.10
 *                  （事件率不是会话稳定属性，排出来的是噪声），只进 /sessions 响应。
 * 两个都判 low-coverage（窗口覆盖 19.5% / 21.5%、全量 49.4% / 46.6%）：覆盖不足不是驳回理由
 * （toolEvenness 窗口覆盖 23.5% 照样是排序键），但 readLinesMed 的「八成会话没读过文件」是它
 * 在窗口口径里的真实可用度 —— 与 toolEvenness 的「六成空」同一类事实，用户看得见空行。
 * 本版 22 → 24：最后两个候选（toolLatencyMedianMs / reasoningShare）在同一张 24 键候选表上
 *  跑 `--lens both --skip-overlap`，两个都通过：
 *    toolLatencyMedianMs  0.7305 / 0.5984 → 通过（⚠️ 距 0.8 只有 6.95pp；窗口那对只有 44 个样本）
 *    reasoningShare       0.3527 / 0.3834 → 通过
 *  位置与 index.js 逐字一致：reasoningShare 在 streamElsPerMsg 之后、callsPerTurn 之前（共用
 *  assistant/message 条数这个分母），toolLatencyMedianMs 在 stepMedianMs 之后、callGapCv 之前
 *  （同属墙钟耗时），callGapCv 仍是最后一个键。
 *
 * 自 v1.101.0 起 **test/logic.mjs 的 436 会把本数组与 SESSION_SORT_KEYS 逐字比对（含顺序）**：
 * 只改这里、不改 index.js（或反过来）会直接让 logic 变红，不必再靠人工核对。
 * `--self-test` 仍然只用内联 fixture 跑本脚本自己的 18 条断言 —— 它读不到 index.js，
 * 不替人做这份比对；那份比对在 logic 436 里。 */
const SORT_KEYS = [
  'burn',
  'mtime',
  'records',
  'compactions',
  'toolCalls',
  'bytes',
  'pressure',
  'toolEvenness',
  'callDensityTrend',
  'argsCharsPerCall',
  'eventsPerCall',
  'resultCharsPerCall',
  'readLinesMed',
  'tokenInputPerEvent',
  'outputInputRatio',
  'userMessageShare',
  'streamElsPerMsg',
  'reasoningShare',
  'callsPerTurn',
  'llmRetries',
  'toolFailRatio',
  'jobDurationMs',
  'stepMedianMs',
  'toolLatencyMedianMs',
  /* 本版 24 → 25：流式延迟族（同一份 dt 原料的三个切面）只取 streamP90Ms 一个进表。
   * 三个候选先一起临时进这张 27 键表（既有 24 + 三个候选）跑 `--lens both --skip-overlap`，
   * 双口径 max|rho|（window 随 8s 解压预算抖动：同表重跑 streamP90Ms 是 0.2632；全量稳定）：
   *   streamP90Ms   0.2434 / 0.4535 → 通过（jobDurationMs / llmRetries），插在 toolLatencyMedianMs 之后
   *   streamMaxMs   0.4345 / 0.6762 → 不进表（stepMedianMs；距 0.8 只剩 12.38pp，且与 P90 同一条轴）
   *   ttftMedianMs  0.3046 / 0.3791 → 不进表（它根本不是 TTFT，且众数 0 占 80%，字段已从代码里删掉）
   * 位置与 index.js 逐字一致；callGapCv 仍是最后一个键。 */
  'streamP90Ms',
  'callGapCv',
]

/** 表格展示顺序：越小越先显示。真缺陷排在前面，sparse 是 pass 类所以靠近 ok。 */
const VERDICT_RANK = {
  'scale-collapse': 0, degenerate: 1, collinear: 2, 'low-coverage': 3, sparse: 4, ok: 5,
}
/** 判定优先级（classify() 的实际检查顺序，也是 JSON 里 criteria.priority 的值）。 */
const VERDICT_ORDER = ['degenerate', 'scale-collapse', 'sparse', 'low-coverage', 'collinear', 'ok']
/** 算「这个键没有独立信息」的判定集合：sparse 不在里面 —— 真实低频是健康分布。 */
const REDUNDANT_VERDICTS = new Set(['scale-collapse', 'degenerate', 'collinear', 'low-coverage'])

const DEFAULT_LIMIT = 200 // 与 index.js 的 SESSIONS_LIMIT / SESSIONS_MAX_LIMIT 一致

/* ---------- 双口径（--lens）：判据在两个样本集上，任一超标即共线 ---------- */

/** 生产口径：Host 扫盘窗口（默认 200 个最新会话）。用户真正看到的样本。 */
const LENS_WINDOW = 'window'
/** 全量口径：盘上所有会话。抬 index.js 的两个环境变量换来，见 fullLensEnv。 */
const LENS_FULL = 'full'
const LENS_NAMES = [LENS_WINDOW, LENS_FULL]
/** 全量口径的「不限」窗口：/sessions?limit=100000 且 GITTREE_SESSIONS_LIMIT 同值，
 *  盘上有多少会话就扫多少。取这个数只是「比任何一台机器的会话数都大」。 */
const FULL_LENS_LIMIT = 100000
/** 全量口径的解压预算（毫秒）。实测 1360 个会话约 60s，留 3 倍余量；
 *  **必须一起抬预算** —— 只抬窗口会让更多会话撞上同一个 8 秒墙，第二个口径拿到的仍是残缺统计。 */
const FULL_LENS_BUDGET_MS = 180000
/* 样本少于这个数就加一句警告：n 小的时候秩相关几乎必然接近 ±1，
 * 24 个键会成片判成 collinear（--limit 5 实测 12 个，18 键时的历史快照），那是小样本假象不是结论。 */
const SMALL_SAMPLE = 30

/* ---------- 统计工具（口径与 check-metric-candidates.mjs 相同） ---------- */

/** 并列取平均秩：并列块 [i..j] 全部赋 (i+j)/2 + 1（秩从 1 起）。 */
function averageRanks(xs) {
  const order = xs.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0])
  const ranks = new Array(xs.length)
  let i = 0
  while (i < order.length) {
    let j = i
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j += 1
    const avg = (i + j) / 2 + 1
    for (let k = i; k <= j; k += 1) ranks[order[k][1]] = avg
    i = j + 1
  }
  return ranks
}

function pearson(xs, ys) {
  const n = xs.length
  if (n < MIN_PAIRED) return null
  let mx = 0
  let my = 0
  for (let i = 0; i < n; i += 1) { mx += xs[i]; my += ys[i] }
  mx /= n
  my /= n
  let num = 0
  let dx = 0
  let dy = 0
  for (let i = 0; i < n; i += 1) {
    const a = xs[i] - mx
    const b = ys[i] - my
    num += a * b
    dx += a * a
    dy += b * b
  }
  if (dx === 0 || dy === 0) return null // 某一列没有方差，相关系数无定义
  return num / Math.sqrt(dx * dy)
}

/** tie-aware Spearman = 平均秩上的 Pearson。 */
function spearman(xs, ys) {
  if (xs.length !== ys.length) throw new Error('spearman 两列长度不一致')
  if (xs.length < MIN_PAIRED) return null
  return pearson(averageRanks(xs), averageRanks(ys))
}

/** 成对剔除：任一列为 null 的样本整对丢掉（绝不当 0 用）。 */
function pairUp(left, right) {
  const xs = []
  const ys = []
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (a === null || b === null) continue
    xs.push(a)
    ys.push(b)
  }
  return { xs, ys }
}

/** 把会话行上的一个键收成「有限数字或 null」：null / undefined / NaN / Infinity / 字符串一律算没量到。
 *  不把字符串 "12" 猜成 12 —— 这个普查的每个结论都依赖「null 就是不知道」。 */
function numeric(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/* ---------- 单个键的质量 ---------- */

/** 覆盖率 / 取值数 / 众数占比：只看非 null 观测，分母分别是样本数与观测数。 */
function describeSeries(values, sampleSize) {
  const present = values.filter((v) => v !== null)
  const counts = new Map()
  for (const v of present) counts.set(v, (counts.get(v) || 0) + 1)
  let mode = null
  let modeCount = 0
  for (const [value, count] of counts) {
    if (count > modeCount) { mode = value; modeCount = count }
  }
  return {
    present: present.length,
    coverage: sampleSize > 0 ? (present.length / sampleSize) * 100 : 0,
    distinct: counts.size,
    // 一条非 null 都没有时众数占比是 0，不是 NaN：后面 distinct < 3 会把它判成 degenerate。
    modeShare: present.length > 0 ? (modeCount / present.length) * 100 : 0,
    mode,
    modeCount,
    counts,
  }
}

/**
 * 「众数旁边那一档还有没有人」—— 区分刻度塌缩与真实低频的唯一证据。
 *
 * 只看 M+1 的计数，不看「下一个被观测到的值」。这两者的区别是关键：
 * 把 M+1 换成「比 M 大的最小值」会错得离谱 —— 例如 {0×8, 5, 6} 这个真实低频样本，
 * 下一个被观测到的值是 5，比值 1/8 = 0.125 > 0.05，就会把一个干干净净的
 * 「大家真的都是 0」误报成刻度塌缩。要问的是「整数网格上 M 的紧邻档空不空」，
 * 不是「下一个非空档有多远」。
 *
 * 因此 M+1 只在 M 是整数时才有意义（M 落在整数网格上，M+1 就是它的下一档）；
 * M 是 1.5 这类小数时，网格本身可能是 0.1 或 0.01，M+1 根本不是分档边界，
 * 只好标 n/a、不下这个结论（见文件头「n/a」那段和它承认的漏报代价）。
 *
 * 防御：modeCount 不可能是 0（M 就是众数），真为 0 时返回 null 而不是 Infinity / NaN，
 * 让上层退回普通判据，别让一个不可能发生的事故变成一个伪造的判定。
 */
function adjacency(mode, modeCount, counts) {
  const blank = { modeValue: mode, nextValue: null, nextValueCount: null, nextRatio: null }
  if (mode === null || !Number.isFinite(mode) || !Number.isInteger(mode)) return blank
  if (modeCount <= 0) return blank
  const nextValue = mode + 1
  const nextValueCount = counts.get(nextValue) || 0
  return { modeValue: mode, nextValue, nextValueCount, nextRatio: nextValueCount / modeCount }
}

/**
 * 「按这个键降序排，前 N 行分得开吗」—— 独立于步长的第二条判据（理由见文件头）。
 *
 * 为什么不是「前 10 行的最小值 vs 最大值」之类的距离判据：那又要假设步长和量纲
 * （toolEvenness 的值域 0~1，bytes 是 1e7 量级），而「有几个不同的值」是纯计数的，
 * 对任何刻度、任何分布形状都成立。
 *
 * cap 必须是 min(TOP_ROWS, distinct) 而不是常数 TOP_ROWS：pressure 全库只有 8 个
 * 取值，不管怎么排前 10 行最多 8 个不同 —— 拿 8 去除以 10 会把它算成 80% 的缺陷，
 * 而它其实是「这个键能给出的全部信息都分开了」，满分。这也是自测 ⑩ 钉住的那条。
 *
 * 有值样本不足 TOP_ROWS 个时不下结论：拿 4 个值算出 ratio 1.0 会让任何键在
 * 小样本下都看起来健康，那是假象不是证据。返回 n/a，topRatio / topDistinct 均为 null。
 */
function topSpread(values) {
  const present = values.filter((v) => v !== null)
  const distinct = new Set(present).size
  if (present.length < TOP_ROWS) {
    return {
      topDistinct: null,
      topCap: null,
      topRatio: null,
      topVerdict: 'n/a',
      topWhy: '有值样本 ' + present.length + ' 个 < ' + TOP_ROWS + '，前 ' + TOP_ROWS + ' 名判据 n/a',
    }
  }
  const top = present.slice().sort((a, b) => b - a).slice(0, TOP_ROWS)
  const topDistinct = new Set(top).size
  const topCap = Math.min(TOP_ROWS, distinct)
  const topRatio = topDistinct / topCap
  return {
    topDistinct,
    topCap,
    topRatio,
    topVerdict: topRatio < TOP_DENSE_RATIO ? 'dense' : 'ok',
    topWhy: '前 ' + TOP_ROWS + ' 行（' + fmtVal(top[0]) + ' ~ ' + fmtVal(top[top.length - 1]) + '）只有 ' +
      topDistinct + ' 个不同取值，上限 ' + topCap + '，ratio ' + (topRatio * 100).toFixed(1) + '%',
  }
}

/**
 * 对一个键下判定。顺序就是优先级：
 *   degenerate（取值太少）> scale-collapse / sparse > low-coverage > collinear > ok。
 * 返回 { verdict, why }，why 是一句话说明命中了哪条判据（表格和 JSON 都带它，
 * 免得读者只看 verdict 却不知道怎么复现这个结论）。
 */
function classify(row) {
  /* 取值太少必须第一个判：distinct === 1 时众数占比必然 100%、count(M+1) 必然 0，
   * 先进众数分支就会把它误判成 sparse。它和分布形状无关，是另一类病。 */
  if (row.distinct < DEGENERATE_MIN_DISTINCT) {
    return { verdict: 'degenerate', why: '不同取值 ' + row.distinct + ' 种 < ' + DEGENERATE_MIN_DISTINCT }
  }
  /* 众数分支：同样的症状拆成两种病。M+1 那一档还有人 = 塌缩（真缺陷）；
   * 那一档是真空 = 真实低频（不用改）。阈值来由见 SCALE_COLLAPSE_NEXT_RATIO。 */
  if (row.modeShare > DEGENERATE_MODE_SHARE && row.nextRatio !== null) {
    const head = '众数占比 ' + row.modeShare.toFixed(1) + '% > ' + DEGENERATE_MODE_SHARE +
      '%，M+1（' + row.nextValue + '）计数 ' + row.nextValueCount + '，比值 ' + row.nextRatio.toFixed(4)
    if (row.nextRatio >= SCALE_COLLAPSE_NEXT_RATIO) {
      return {
        verdict: 'scale-collapse',
        why: head + ' >= ' + SCALE_COLLAPSE_NEXT_RATIO + '：相邻档还有一批样本，取值是被刻度取整压平的，要改刻度',
      }
    }
    return {
      verdict: 'sparse',
      why: head + ' < ' + SCALE_COLLAPSE_NEXT_RATIO + '：众数之后是真空，真实低频，不是刻度问题',
    }
  }
  /* 众数是小数：M+1 不是这个刻度上的分档边界，这条判据测不了。
   * 不猜（猜 sparse 会把塌缩放过、猜 collapse 会让人去改没问题的刻度），
   * 退回普通判据，并把「测不了」写进 why 免得读者以为它被判过。 */
  const noAdjacency = row.modeShare > DEGENERATE_MODE_SHARE && row.nextRatio === null
    ? '；众数占比 ' + row.modeShare.toFixed(1) + '% 但众数 ' + fmtVal(row.modeValue) +
      ' 不在整数刻度上，M+1 判据 n/a（不判 sparse / scale-collapse）'
    : ''
  if (row.coverage < LOW_COVERAGE) {
    return {
      verdict: 'low-coverage',
      why: '覆盖率 ' + row.coverage.toFixed(1) + '% < ' + LOW_COVERAGE + '%' + noAdjacency,
    }
  }
  if (row.maxAbsRho !== null && row.maxAbsRho > COLLINEAR_MAX_RHO) {
    return {
      verdict: 'collinear',
      why: '|rho| ' + Math.abs(row.maxRho).toFixed(4) + ' > ' + COLLINEAR_MAX_RHO + '（与 ' + row.maxRhoWith + '）' + noAdjacency,
    }
  }
  return { verdict: 'ok', why: noAdjacency.replace(/^；/, '') }
}

/**
 * 普查主体：给定样本行与键名列表，返回每个键的指标 + 判定。
 * **纯函数、不碰磁盘**：self-test 直接喂内联 fixture，真实模式喂 /sessions 的行。
 */
function analyze(samples, keys, pairN = false) {
  const sampleSize = samples.length
  const series = new Map(keys.map((key) => [key, samples.map((s) => numeric(s[key]))]))
  const rows = keys.map((key) => {
    const values = series.get(key)
    const d = describeSeries(values, sampleSize)
    /* 与其它 19 个键逐一算 |rho|，取最大的那个。null 成对剔除：
     * 「这条会话这个键没量到」不参与，也不当 0。 */
    let maxRho = null
    let maxRhoWith = null
    /* maxRhoN = 这个最高 |rho| 是在几对上算出来的（成对剔除后的 n，不是样本总数）。
     * 只在双口径（pairN=true）时写进结果行：单口径的历史 JSON 字段集合保持不变。 */
    let maxRhoN = null
    for (const other of keys) {
      if (other === key) continue
      const { xs, ys } = pairUp(values, series.get(other))
      const rho = spearman(xs, ys)
      if (rho === null) continue
      if (maxRho === null || Math.abs(rho) > Math.abs(maxRho)) {
        maxRho = rho
        maxRhoWith = other
        maxRhoN = xs.length
      }
    }
    const adj = adjacency(d.mode, d.modeCount, d.counts)
    const top = topSpread(values)
    const row = {
      key,
      coverage: d.coverage,
      distinct: d.distinct,
      modeShare: d.modeShare,
      modeValue: adj.modeValue,
      nextValue: adj.nextValue,
      nextValueCount: adj.nextValueCount,
      nextRatio: adj.nextRatio,
      topDistinct: top.topDistinct,
      topCap: top.topCap,
      topRatio: top.topRatio,
      topVerdict: top.topVerdict,
      topWhy: top.topWhy,
      maxRho,
      maxAbsRho: maxRho === null ? null : Math.abs(maxRho),
      maxRhoWith,
      present: d.present,
      /* 这两个字段只有真跑 overlap（main() 里回填）才算得出来；
       * 先占位 null，让 --skip-overlap 与 --json 的字段集合保持稳定（解析方不用判字段存在）。 */
      tieRate: null,
      dupKind: null,
      verdict: 'ok',
      why: '',
    }
    if (pairN) row.maxRhoN = maxRhoN
    const c = classify(row)
    row.verdict = c.verdict
    row.why = c.why
    return row
  })
  return { sampleSize, rows }
}

/** 汇总：各 verdict 计数 + 「没有独立信息」的键（scale-collapse / degenerate / collinear / low-coverage 的并集）。
 *  sparse **不算**没有独立信息：真实低频是健康的分布，把它列进去会让人去改一个没问题的键。
 *  dense 也不算，理由同上（见文件头）：它只是一个中性观察（前 N 名有重复取值），
 *  脚本拿不到原始值，分不清「取整压平」与「本来就相等」，所以既不报警也不进并集。
 *  前 N 名那一维单独汇总在 topCounts / dense / topLine，不混进 counts —— 两列并排。 */
/** 前 20 名 id 重叠判据：与其它键的前 20 名列表重叠 >= 80%（16/20）就算 dup。
 *  为什么不用 rho：rho 量的是「值的单调相关」，而用户切排序键时看到的是「列表」。
 *  实测 mtime~compactions 的 rho 只有 0.15，但前 20 名重叠 15/20 —— 因为 compactions
 *  96% 是 0，相等值下按 mtime 降序做次级排序，前段其实由时间决定。rho 看不出这件事。 */
const OVERLAP_ROWS = 20
const OVERLAP_DUP_RATIO = 0.8

/**
 * 「这个键自己的前 20 行里，相邻两行有多少对取同一个值」。
 *
 * values 必须是**按该键降序**取的前 n 个值（与 tops 同序），否则量到的不是
 * 「用户在这个排序键下看到的这 20 行」，而是别的次序 —— 那就答错了问题。
 *
 * null 也算相等（null === null 为 true）：两个都量不到的会话在列表里是并列的，
 * 先后确实由次级排序决定。但**整列都是 null** 时必须返回 null —— 那说明这个键
 * 压根没量到，不是「大量同值」；报成 1.0 会把「没测」说成「同值」。
 */
function tieRateOf(values) {
  if (!Array.isArray(values) || values.length < 2) return null
  if (values.every((v) => v === null)) return null
  let tied = 0
  for (let i = 0; i + 1 < values.length; i += 1) if (values[i] === values[i + 1]) tied += 1
  return tied / (values.length - 1)
}

/**
 * dup 的机制子标签：描述「这个键与它的 topOverlapWith 那一个」的关系。
 * 两边 tieRate 都 >= TIE_HIGH_SHARE → dupTie（靠同一条次级排序）；
 * 否则 dupValue（值本身同序）。任一侧为 null（这个键没量到）按「不满足两者都高」处理，
 * 记 dupValue —— 拿不到证据时不**声称**是次级排序导致的。
 * 只有判了 dup 才调用本函数：**不是 dup 时 dupKind 是 null，不是 dupValue**
 * （「没有重复」与「重复的原因是值同序」是两件事）。
 */
function dupKindOf(a, b) {
  if (a === null || b === null) return 'dupValue'
  return a >= TIE_HIGH_SHARE && b >= TIE_HIGH_SHARE ? 'dupTie' : 'dupValue'
}

/** 两个 id 列表的交集大小。 */
function overlapOf(a, b) {
  const setB = new Set(b)
  let n = 0
  for (const id of a) if (setB.has(id)) n += 1
  return n
}

/**
 * 对每个键算出「与其它键的前 N 名 id 列表的最高重叠」，并在给了值序列时细分机制。
 *
 * tops:     Map<key, string[]>（已按该键降序排好的前 N 个 id）
 * seriesOf: 可选，Map<key, (number|null)[]> —— 与 tops **同序**的前 N 个值，
 *           用来算 tieRate（相邻同值比例）与 dupKind（dupTie / dupValue）。
 *           不传时 tieRate / dupKind 一律 null，返回结构向后兼容（v1.75.0 的调用方
 *           与自测 ⑬⑭⑮ 不受影响）。
 *
 * 返回 Map<key, { count, with, ratio, verdict, tieRate, dupKind }>
 * 样本不足（任一键的前 N 名不足 N 个）时 verdict = 'n/a'，dupKind 为 null。
 */
function overlapMatrix(tops, keys, n, seriesOf) {
  const hasSeries = seriesOf instanceof Map
  const tieOf = (key) => {
    if (!hasSeries) return null
    const values = seriesOf.get(key)
    /* 值序列短于 n 个位置时不下结论（与 tops 不足 n 个同一条纪律：不拿 3 个样本硬比 20 个位置）。 */
    if (!Array.isArray(values) || values.length < n) return null
    return tieRateOf(values.slice(0, n))
  }
  const out = new Map()
  for (const key of keys) {
    const mine = tops.get(key) || []
    if (mine.length < n) {
      out.set(key, { count: null, with: null, ratio: null, verdict: 'n/a', tieRate: tieOf(key), dupKind: null })
      continue
    }
    let best = -1
    let bestWith = null
    for (const other of keys) {
      if (other === key) continue
      const theirs = tops.get(other) || []
      if (theirs.length < n) continue
      const count = overlapOf(mine, theirs)
      if (count > best) { best = count; bestWith = other }
    }
    if (best < 0) {
      out.set(key, { count: null, with: null, ratio: null, verdict: 'n/a', tieRate: tieOf(key), dupKind: null })
      continue
    }
    const ratio = best / n
    const verdict = ratio >= OVERLAP_DUP_RATIO ? 'dup' : 'ok'
    const tieRate = tieOf(key)
    /* 没有值序列（没跑 overlap 的旧调用方）时不猜机制：dupKind 为 null 而不是 dupValue。 */
    const dupKind = hasSeries && verdict === 'dup' ? dupKindOf(tieRate, tieOf(bestWith)) : null
    out.set(key, { count: best, with: bestWith, ratio, verdict, tieRate, dupKind })
  }
  return out
}

function summarize(rows, overlaps) {
  const counts = {
    ok: 0, collinear: 0, sparse: 0, 'scale-collapse': 0, degenerate: 0, 'low-coverage': 0,
  }
  for (const row of rows) counts[row.verdict] += 1
  const topCounts = { ok: 0, dense: 0, 'n/a': 0 }
  for (const row of rows) topCounts[row.topVerdict] += 1
  const redundant = rows.filter((row) => REDUNDANT_VERDICTS.has(row.verdict)).map((row) => row.key)
  const sparse = rows.filter((row) => row.verdict === 'sparse').map((row) => row.key)
  const dense = rows.filter((row) => row.topVerdict === 'dense').map((row) => row.key)
  /* overlap 是可选的：不传（或传 null）时 summary 里不出现 overlap 字段，
   * 这样 --self-test 与「只想看 rho」的调用方行为不变。 */
  const overlapCounts = { ok: 0, dup: 0, 'n/a': 0 }
  const dup = []
  if (Array.isArray(overlaps) && overlaps.length > 0) {
    for (const item of overlaps) overlapCounts[item.verdict] += 1
    for (const item of overlaps) if (item.verdict === 'dup') dup.push(item.key)
  }
  const hasOverlap = Array.isArray(overlaps) && overlaps.length > 0
  /* dup 的机制细分：把「值本身同序」与「靠同一条次级排序」分开数 —— 处方相反。
   * 只有真跑过 overlap 且带了值序列（tieRate 非 null 或 dupKind 非 null）时才出这两个集合；
   * 否则 dupKindLine 为 null，不硬编一个「值同序 0 个」去冒充结论。 */
  const dupTie = []
  const dupValue = []
  if (hasOverlap) {
    for (const item of overlaps) {
      if (item.verdict !== 'dup') continue
      if (item.dupKind === 'dupTie') dupTie.push(item.key)
      else if (item.dupKind === 'dupValue') dupValue.push(item.key)
    }
  }
  const kindsKnown = hasOverlap && dupTie.length + dupValue.length > 0
  return {
    counts,
    topCounts,
    overlapCounts,
    redundant,
    sparse,
    dense,
    dup,
    dupTie,
    dupValue,
    dupKindLine: kindsKnown
      ? '前 ' + OVERLAP_ROWS + ' 名重叠（dup）：' + dup.length + ' 个 —— 值同序 ' + dupValue.length +
        ' 个（' + (dupValue.join('、') || '无') + '）、靠次级排序 ' + dupTie.length +
        ' 个（' + (dupTie.join('、') || '无') + '）'
      : null,
    line: rows.length + ' 个键：ok ' + counts.ok + ' / collinear ' + counts.collinear +
      ' / sparse ' + counts.sparse + ' / scale-collapse ' + counts['scale-collapse'] +
      ' / degenerate ' + counts.degenerate + ' / low-coverage ' + counts['low-coverage'],
    topLine: '前 ' + TOP_ROWS + ' 名判据：ok ' + topCounts.ok + ' / 重复 dense ' + topCounts.dense +
      ' / n/a ' + topCounts['n/a'],
    overlapLine: hasOverlap
      ? '前 ' + OVERLAP_ROWS + ' 名重叠判据：ok ' + overlapCounts.ok + ' / 重复 dup ' + overlapCounts.dup +
        ' / n/a ' + overlapCounts['n/a']
      : null,
  }
}

/** 表格排序：按 verdict 优先级分组，组内按 |rho| 降序（最像别人的排前面），再按键名。
 *  这样读者先看到最该处理的键，而不用自己在 20 行里找。 */
function orderRows(rows) {
  return rows.slice().sort((a, b) => (
    VERDICT_RANK[a.verdict] - VERDICT_RANK[b.verdict]
    || (b.maxAbsRho === null ? -1 : b.maxAbsRho) - (a.maxAbsRho === null ? -1 : a.maxAbsRho)
    || a.key.localeCompare(b.key)
  ))
}

/* ---------- 终端输出 ---------- */

function fmtPct(v) { return v.toFixed(1) + '%' }
function fmtRho(v) { return v === null ? 'n/a' : v.toFixed(4) }
/** 众数值：时间戳这类大数用科学计数，别把一列撑歪。 */
function fmtVal(v) {
  if (v === null || v === undefined) return 'n/a'
  if (Math.abs(v) >= 1e6) return v.toExponential(3)
  return String(v)
}
function fmtRatio(v) { return v === null ? 'n/a' : v.toFixed(4) }

function printTable(rows, meta) {
  /* 双口径（--lens both）才加逐口径的两组列：默认单口径的表格一个字都不变。 */
  const dual = meta.dual === true
  const lensCell = (row, lens) => {
    const entry = row.lensRho && row.lensRho[lens]
    if (!entry || entry.absRho === null) return 'n/a'
    return fmtRho(entry.absRho) + (entry.exceeded ? '!' : '')
  }
  const lensN = (row, lens) => {
    const entry = row.lensRho && row.lensRho[lens]
    return entry && entry.n !== null ? String(entry.n) : 'n/a'
  }
  const head = [
    '键', '覆盖', '取值', '众数', '众数值', 'M+1', 'M+1/M',
    '前10不同', '上限', '前10/上限', '前10判定',
    ...(dual ? ['ρ窗口', 'n窗口', 'ρ全量', 'n全量'] : []),
    'max|ρ|', '与之最相关',
    '前20重叠', '与谁重叠', '重叠判定', '相邻同值', '重复机制', '判定',
  ]
  const body = rows.map((row) => [
    row.key,
    fmtPct(row.coverage),
    String(row.distinct),
    fmtPct(row.modeShare),
    fmtVal(row.modeValue),
    row.nextValueCount === null ? 'n/a' : String(row.nextValueCount),
    fmtRatio(row.nextRatio),
    row.topDistinct === null ? 'n/a' : String(row.topDistinct),
    row.topCap === null ? 'n/a' : String(row.topCap),
    fmtRatio(row.topRatio),
    row.topVerdict,
    ...(dual ? [lensCell(row, LENS_WINDOW), lensN(row, LENS_WINDOW), lensCell(row, LENS_FULL), lensN(row, LENS_FULL)] : []),
    fmtRho(row.maxRho),
    row.maxRhoWith === null ? 'n/a' : row.maxRhoWith,
    row.topOverlap === undefined || row.topOverlap === null ? 'n/a' : String(row.topOverlap),
    row.topOverlapWith === undefined || row.topOverlapWith === null ? 'n/a' : row.topOverlapWith,
    row.overlapVerdict === undefined || row.overlapVerdict === null ? 'n/a' : row.overlapVerdict,
    row.tieRate === undefined || row.tieRate === null ? 'n/a' : row.tieRate.toFixed(4),
    row.dupKind === undefined || row.dupKind === null ? 'n/a' : row.dupKind,
    row.verdict,
  ])
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i].length)))
  const line = (cells) => '  ' + cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ')
  const rule = '  ' + widths.map((w) => '─'.repeat(w)).join('  ')
  console.log('')
  console.log(line(head))
  console.log(rule)
  for (const cells of body) console.log(line(cells))

  console.log('')
  console.log('  样本：' + meta.sampleSize + ' 个会话（root=' + meta.root + '，total=' + meta.total +
    '，scanned=' + meta.scanned + (meta.truncated ? '，truncated' : '') +
    (meta.partial ? '，partial=有会话没量完' : '') + '）')
  if (dual) {
    /* 两个口径各自数了谁、算了多少、有没有量完 —— 缺这三项，读者无法判断 max|ρ| 是在什么样本上得的。 */
    for (const entry of meta.lenses) {
      console.log('  口径 ' + entry.lens + '：样本 ' + entry.sampleSize + ' 个（total=' + entry.total +
        '，scanned=' + entry.scanned + (entry.truncated ? '，truncated' : '') +
        (entry.partial ? '，partial=有会话没量完' : '') + '）')
    }
    console.log('  共线判据：任一 / 两个口径 max|ρ| > ' + COLLINEAR_MAX_RHO +
      ' 即 collinear（取最保守，不误杀）；逐口径列里带 ! 的值表示该口径已超标')
  }
  console.log('  判据：degenerate = 取值<' + DEGENERATE_MIN_DISTINCT +
    '；众数>' + DEGENERATE_MODE_SHARE + '% 时按 count(M+1)/count(M) 分档：>= ' + SCALE_COLLAPSE_NEXT_RATIO +
    ' = scale-collapse（刻度塌缩，要改刻度）、< ' + SCALE_COLLAPSE_NEXT_RATIO + ' = sparse（真实低频，不用改）' +
    '；low-coverage = 覆盖<' + LOW_COVERAGE + '%；collinear = |ρ|>' + COLLINEAR_MAX_RHO)
  console.log('  优先级：degenerate > scale-collapse/sparse > low-coverage > collinear > ok' +
    '；众数不在整数刻度上时 M+1 判据 n/a（不判 sparse / scale-collapse）')
  console.log('  前 ' + TOP_ROWS + ' 名判据（独立维度，不替换上面的判定）：cap = min(' + TOP_ROWS +
    ', 不同取值)，ratio = 前 ' + TOP_ROWS + ' 行不同取值数 / cap；ratio < ' + TOP_DENSE_RATIO +
    ' 记为 dense（前 ' + TOP_ROWS + ' 名有重复取值；中性观察，不是缺陷）' +
    '；有值样本 < ' + TOP_ROWS + ' 个时 n/a')
  if (meta.summary.overlapLine) {
    console.log('  前 ' + OVERLAP_ROWS + ' 名重叠判据（独立维度）：与其它键前 ' + OVERLAP_ROWS +
      ' 名 id 列表重叠 >= ' + (OVERLAP_DUP_RATIO * 100) + '% 记为 dup —— 用户切换排序键看到的是同一份列表' +
      '；rho 量不到这件事（rho 量值的相关，用户看的是列表）')
  }
  console.log('')
  console.log('  ' + meta.summary.line)
  console.log('  ' + meta.summary.topLine)
  if (meta.summary.overlapLine) console.log('  ' + meta.summary.overlapLine)
  if (meta.summary.sparse.length > 0) {
    console.log('  真实低频（sparse，不是刻度问题，什么都不用改）：' + meta.summary.sparse.join('、'))
  }
  if (meta.summary.dense.length > 0) {
    const detail = meta.summary.dense.map((key) => {
      const row = rows.find((r) => r.key === key)
      return key + '（' + fmtPct(row.topRatio * 100) + '）'
    })
    console.log('  前 ' + TOP_ROWS + ' 名重复（dense，仅供参考，不是缺陷）：' + meta.summary.dense.length +
      ' 个 → ' + detail.join('、'))
  } else {
    console.log('  前 ' + TOP_ROWS + ' 名重复（dense，仅供参考，不是缺陷）：0 个（前 ' + TOP_ROWS + ' 名都分得开）')
  }
  if (meta.summary.dup && meta.summary.dup.length > 0) {
    const detail = meta.summary.dup.map((key) => {
      const row = rows.find((r) => r.key === key)
      return key + '（' + row.topOverlap + '/' + OVERLAP_ROWS + ' 与 ' + row.topOverlapWith + '）'
    })
    console.log('  前 ' + OVERLAP_ROWS + ' 名重叠（dup，切换后看到同一份列表）：' + meta.summary.dup.length +
      ' 个 → ' + detail.join('、'))
  } else if (meta.summary.overlapLine) {
    console.log('  前 ' + OVERLAP_ROWS + ' 名重叠（dup）：0 个（各键的头部列表都不同）')
  }
  if (meta.summary.dupKindLine) {
    console.log('  ' + meta.summary.dupKindLine)
    console.log('    机制：相邻同值 = 该键前 ' + OVERLAP_ROWS + ' 行相邻两行值相同的比例（分母 ' +
      (OVERLAP_ROWS - 1) + '）；dup 时两边都 >= ' + TIE_HIGH_SHARE + ' 记 dupTie' +
      '（靠同一条次级排序 → 提覆盖率 / 换判据）、否则 dupValue（值本身同序 → 合并或删一个），两者处方相反')
  }
  if (meta.summary.redundantLine) {
    /* 双口径（--lens both）：redundant 是**合并后**的结论，逐口径的原始分布并排给出 ——
     * 读者要能看见「两个口径各自怎么判」，而不是被一个合并数字糊住。 */
    console.log('  ' + meta.summary.redundantLine)
    console.log('    合并规则：' + meta.summary.redundantRule)
    ;(meta.summary.lensLines || []).forEach((item) => {
      console.log('    口径 ' + item.lens + ' 自己的分布（原样，不合并）：' + item.line)
    })
    console.log('    ' + meta.summary.redundantOneSidedLine)
  } else if (meta.summary.redundant.length > 0) {
    console.log('  没有独立信息的键（' + meta.summary.redundant.length + ' 个，' +
      'scale-collapse + degenerate + collinear + low-coverage 的并集）：' + meta.summary.redundant.join('、'))
  } else {
    console.log('  没有独立信息的键：无（' + SORT_KEYS.length + ' 个键都通过）')
  }
  if (meta.sampleSize < SMALL_SAMPLE) {
    console.log('')
    console.log('  ⚠ 样本只有 ' + meta.sampleSize + ' 个（< ' + SMALL_SAMPLE + '）：秩相关在小样本上几乎必然接近 ±1，')
    console.log('    collinear 会成片误报（--limit 5 实测 12 个）。这些判定只当探针，不当结论；请用默认 ' + DEFAULT_LIMIT + ' 个样本。')
  }
  console.log('')
}

/* ---------- 真实数据：起假 ctx，拿 Host 的 /sessions ---------- */

/** 与 scripts/verify-history-real.mjs 同一套手法：假 ctx 只实现注册路由必需的三个口子。 */
async function fetchSessions(limit, sortKey) {
  const mod = await import(pathToFileURL(join(REPO, 'index.js')).href)
  if (typeof mod.resetSessionsCache === 'function') mod.resetSessionsCache()

  const routes = []
  const ctx = {
    get: () => ({ requestRejection: () => undefined }),
    effect: (fn) => { fn() },
    webServer: { register: (def) => { routes.push(def); return () => {} } },
  }
  mod.apply(ctx)

  const path = '/git-tree/sessions?limit=' + limit + (sortKey ? '&sort=' + sortKey + '&order=desc' : '')
  const route = routes.find((r) => {
    if (r.path === '/git-tree/sessions') return true
    if (r.kind === 'prefix' && path.startsWith(r.path)) return true
    return false
  })
  if (!route) throw new Error('Host 没有注册 /git-tree/sessions 路由')

  const req = {
    method: 'GET', url: path, headers: {},
    async *[Symbol.asyncIterator]() {},
    resume() {},
  }
  const chunks = []
  const res = new Writable({
    write(chunk, _e, cb) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); cb() },
  })
  res.statusCode = 0
  res.headers = {}
  res.setHeader = function (k, v) { this.headers[String(k).toLowerCase()] = v }
  const finished = new Promise((resolve) => res.on('finish', resolve))
  await route.handler(req, res)
  if (!res.writableEnded) res.end()
  await finished

  const text = Buffer.concat(chunks).toString('utf8')
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error('GET ' + path + ' 返回的不是 JSON：' + text.slice(0, 200))
  }
  if (res.statusCode !== 200 || !body || !Array.isArray(body.sessions)) {
    throw new Error('GET ' + path + ' 失败：status=' + res.statusCode + ' body=' + JSON.stringify(body).slice(0, 200))
  }
  return {
    samples: body.sessions,
    root: body.root,
    total: body.total,
    scanned: body.scanned,
    partial: body.partial === true,
    truncated: body.truncated === true,
  }
}

/* ---------- 双口径：同一个 Host，两个样本集 ---------- */

/**
 * 在「全量口径」的两个环境变量下跑一次 fetch，跑完原样还原。
 *
 * 为什么必须动环境变量：index.js 里扫盘窗口 / 返回上限 / 解压预算是**三个夹子**（200 / 200 / 8s），
 * 不抬它们，全量口径会退化成同一个残缺窗口 —— 只抬 limit 不抬 budget，实测过，没用。
 * index.js 的两个读数函数是**每次调用都读环境**的（不是模块常量），所以同一个进程里能切口径；
 * 常量方案在这里必然失效（第一个 import 之后就冻住了）。
 *
 * 还原一定要在 finally 里：拉完全量后还要按 --limit 跑前 20 名重叠（primary 口径）与 /json 输出，
 * 环境残留会让它们吃到抬高的窗口，那是一次「口径悄悄变了」的事故。
 */
async function withFullLensEnv(fn, budgetMs) {
  const prevLimit = process.env.GITTREE_SESSIONS_LIMIT
  const prevBudget = process.env.GITTREE_SESSIONS_BUDGET_MS
  process.env.GITTREE_SESSIONS_LIMIT = String(FULL_LENS_LIMIT)
  process.env.GITTREE_SESSIONS_BUDGET_MS = String(budgetMs)
  try {
    return await fn()
  } finally {
    if (prevLimit === undefined) delete process.env.GITTREE_SESSIONS_LIMIT
    else process.env.GITTREE_SESSIONS_LIMIT = prevLimit
    if (prevBudget === undefined) delete process.env.GITTREE_SESSIONS_BUDGET_MS
    else process.env.GITTREE_SESSIONS_BUDGET_MS = prevBudget
  }
}

/** 拉一个口径的样本：window = 生产窗口（--limit，缺省 200）；full = 全部会话（不受 --limit 限制）。 */
async function fetchLens(lens, options, sortKey, limitOverride) {
  if (lens === LENS_FULL) {
    return withFullLensEnv(() => fetchSessions(FULL_LENS_LIMIT, sortKey), options.lensBudgetMs)
  }
  const limit = limitOverride === undefined ? options.limit : limitOverride
  return fetchSessions(limit, sortKey)
}

/**
 * 把两个口径的逐键结果合并成一列。
 *
 * **形状判据取主口径**（覆盖 / 取值数 / 众数 / M+1 / 前 10 名）：它们描述的是「这个键在生产
 * 窗口里长什么样」，换样本集就不再是同一句话，混着用会让人以为结论来自一个口径。
 * **共线判据取两个口径的较大者**：任一 > 0.8 即 collinear —— 取最保守。
 * 为什么保守不会误杀：实测 24 个键里 14 个两个口径都 < 0.8；翻脸的只有 llmRetries ~ compactions /
 * ~ pressure（0.289 → 0.821），而那个键本来就因 scale-collapse / sparse 不合格。
 *
 * 第三个口径**不能做**（见文件头）：选择规则（谁的样本、取哪一段）比样本量更 dominant，
 * 「全量里 burn 前 200」能把 callsPerTurn 从 0.9389 / 0.8860 洗到 0.4922。
 */
function mergeLensRows(primaryRows, perLens) {
  const lensNames = [...perLens.keys()]
  const rowOf = (lens, key) => perLens.get(lens).rows.find((row) => row.key === key)
  return primaryRows.map((row) => {
    const merged = { ...row }
    const lensRho = {}
    let worst = null
    for (const lens of lensNames) {
      const src = rowOf(lens, row.key)
      const entry = {
        rho: src.maxRho,
        absRho: src.maxAbsRho,
        with: src.maxRhoWith,
        n: src.maxRhoN,
        exceeded: src.maxAbsRho !== null && src.maxAbsRho > COLLINEAR_MAX_RHO,
      }
      lensRho[lens] = entry
      if (entry.absRho !== null && (worst === null || entry.absRho > worst.absRho)) {
        worst = { ...entry, lens }
      }
    }
    merged.lensRho = lensRho
    /* 逐口径的判定与覆盖率也留在行上：合并后**形状判据取主口径**（见函数头的形状判据说明），
     * 但「另一个口径怎么判」必须能被看见 —— 否则读者会把这张表的 verdict 当成两个口径的共识。 */
    merged.lensVerdicts = Object.fromEntries(lensNames.map((lens) => {
      const src = rowOf(lens, row.key)
      return [lens, src === undefined ? null : src.verdict]
    }))
    merged.lensCoverage = Object.fromEntries(lensNames.map((lens) => {
      const src = rowOf(lens, row.key)
      return [lens, src === undefined ? null : src.coverage]
    }))
    merged.collinearLenses = lensNames.filter((lens) => lensRho[lens].exceeded)
    merged.maxRhoLens = worst === null ? null : worst.lens
    if (worst !== null) {
      merged.maxRho = worst.rho
      merged.maxAbsRho = worst.absRho
      merged.maxRhoWith = worst.with
    } else {
      merged.maxRho = null
      merged.maxAbsRho = null
      merged.maxRhoWith = null
    }
    const c = classify(merged)
    merged.verdict = c.verdict
    merged.why = c.why
    /* 驳回的是哪个口径必须写在判定理由里：只说「|rho| 0.839」而不说「这在窗口口径上」，
     * 读者会拿它去对全量的 0.724，然后以为脚本在自相矛盾。 */
    if (merged.verdict === 'collinear') {
      if (merged.collinearLenses.length === lensNames.length) {
        merged.why += '（两个口径都超标）'
      } else if (merged.maxRhoLens !== null) {
        merged.why += '（只有 ' + merged.maxRhoLens + ' 口径超标）'
      }
    }
    return merged
  })
}

/* ---------- 双口径合并：没有独立信息的键（--lens both 专用） ---------- */

/** 单口径下一行的三条「没有独立信息」判据。**拆开**才谈得上逐条合并 —— 它们的失效方式不一样。
 *
 * ⚠️ 三条都从**这一行自己的 verdict** 取值，不看原始 coverage / rho：判定里已经有优先级
 * （degenerate > scale-collapse / sparse > low-coverage > collinear > ok）。绕过优先级会出事 ——
 * compactions / pressure 的 |rho| 是 1.0000（两个口径都是），但它们被判 sparse（真实低频）：
 * 拿原始 rho 当「共线」会把这两个键塞进 redundant，而那条并集从头就写着「sparse 不进」。
 * 判据与合并规则都必须站在同一个 verdict 上，否则合并出来的名单和表里的判定对不上。 */
function redundantFlagsOf(row) {
  return {
    collinear: row.verdict === 'collinear',
    lowCoverage: row.verdict === 'low-coverage',
    scaleBad: row.verdict === 'degenerate' || row.verdict === 'scale-collapse',
  }
}

/**
 * 把两个口径的「没有独立信息」合并成一列 —— **逐条判据**合并，不是整列取交或取并。
 *
 * 三条判据的失效方式不同，所以合并方向也不同：
 *
 *   · 共线（键与键的关系）：**任一**口径超标即算。任一口径上「这两份列表分不开」都是真的用户
 *     可见后果；而且合并后还能指出是哪一口径（collinearLenses / lensVerdicts）—— 信息不丢。
 *     这条与 mergeLensRows 里的 collinear 规则一致。
 *   · 覆盖（这个键能不能测）：**两个口径都** < 50% 才算覆盖不足。窗口覆盖率会被 8 秒解压预算
 *     压低 —— partial 的会话字段全是 null，那是「没量完」，不是「键不可测」：实测
 *     toolEvenness 窗口 19.0% / 全量 61.7%。拿窗口口径判它「没有独立信息」等于把扫描预算
 *     当成了键的属性。
 *   · 刻度（degenerate / scale-collapse，这个键自己不分档）：**两个口径都**成立才算。刻度是键的
 *     固定属性，真塌缩会在两个口径上都出现；只在一个口径上出现的更像 M+1 判据在整数计数键上的
 *     误报 —— 实测 llmRetries 全量 count(M+1) = 77、比值 0.0724 被判 scale-collapse，而它在窗口
 *     口径判 sparse（真实低频）。据此把它列进「建议删/合并」的名单是错的。
 *
 * 因此 **redundant 合并后整体更松**（只保留两个口径都稳的结论），但**只在一个口径上成立的结论
 * 不进名单却必须列出来**（oneSided）—— 否则就是拿一个口径冒充两个口径，那正是这次要修的缺陷。
 */
function mergeLensRedundant(perLens, ordered) {
  const lensNames = [...perLens.keys()]
  const rowOf = (lens, key) => perLens.get(lens).rows.find((row) => row.key === key)
  const redundant = []
  const criteria = {}
  const oneSided = []
  for (const row of ordered) {
    const flags = new Map()
    const srcs = new Map()
    for (const lens of lensNames) {
      const src = rowOf(lens, row.key)
      srcs.set(lens, src === undefined ? null : src)
      flags.set(lens, src === undefined ? null : redundantFlagsOf(src))
    }
    const evaluated = lensNames.filter((lens) => flags.get(lens) !== null)
    const complete = evaluated.length === lensNames.length
    const hits = []
    if (evaluated.some((lens) => flags.get(lens).collinear)) hits.push('collinear')
    if (complete && evaluated.every((lens) => flags.get(lens).lowCoverage)) hits.push('low-coverage')
    if (complete && evaluated.every((lens) => flags.get(lens).scaleBad)) hits.push('scale')
    if (hits.length > 0) {
      redundant.push(row.key)
      criteria[row.key] = hits
      continue
    }
    /* 只在一个口径上成立：进 oneSided（带是哪个口径、哪条判据、覆盖率），不进 redundant。 */
    for (const lens of evaluated) {
      const f = flags.get(lens)
      const why = []
      if (f.lowCoverage) why.push('low-coverage')
      if (f.scaleBad) why.push(srcs.get(lens).verdict)
      if (why.length === 0) continue
      oneSided.push({
        key: row.key,
        lens,
        criteria: why,
        verdict: srcs.get(lens).verdict,
        coverage: srcs.get(lens).coverage,
        coverageByLens: Object.fromEntries(evaluated.map((l) => [l, srcs.get(l).coverage])),
      })
    }
  }
  const rule = '共线任一成立即算；覆盖与刻度（degenerate / scale-collapse）要两个口径都成立才算；' +
    '只在一个口径上成立的不进名单，单独列在下面'
  const line = redundant.length > 0
    ? '没有独立信息的键（' + redundant.length + ' 个，双口径合并）：' + redundant.join('、')
    : '没有独立信息的键：无（' + SORT_KEYS.length + ' 个键在两个口径上都通过）'
  const detail = oneSided.map((item) =>
    item.key + '（' + item.lens + ' ' + item.criteria.join(' / ') +
    '，覆盖 ' + fmtPct(item.coverageByLens[lensNames[0]]) +
    (lensNames.length > 1 ? ' / ' + fmtPct(item.coverageByLens[lensNames[1]]) : '') + '）')
  const oneSidedLine = oneSided.length > 0
    ? '只在一个口径上成立（不进名单，但列出来）：' + detail.join('、')
    : '只在一个口径上成立的结论：无'
  return { redundant, criteria, oneSided, rule, line, oneSidedLine }
}

/** 逐口径的判定分布（双口径下并排打印）：**每一条都是一整个口径的独立结论**。 */
function lensVerdictCounts(perLens) {
  const out = []
  for (const [lens, entry] of perLens) {
    const summary = summarize(entry.rows)
    out.push({ lens, counts: summary.counts, line: summary.line })
  }
  return out
}

/* ---------- 分半信度（--reliability）：一个键自己的两个半场对不对得上 ---------- */

/*
 * 为什么要有这一段：G1–G5 与双口径全部在问「这个键与别的键 / 与分母是什么关系」，
 * 没有一条问「这个键测的是会话的属性，还是事件的噪声」。代价已经付过一次 —— 判据写在
 * SESSION_SORT_KEYS 的注释里：shellFailRate 的双口径 max|rho| 是 0.4330 / 0.2395，
 * 比很多已上线的键还干净，但把每个会话的 shell 结果按到达顺序劈成两半、两半各算一个失败率，
 * 620 个会话上的 Spearman 只有 0.1011 —— 排序出来的是噪声，所以它没进表。
 * 同一套检验下 readLinesMed 是 0.6135（517 个会话）：一个能复现，一个不能。
 * 那个判断只活在 CHANGELOG 里，没有脚本、没有断言 —— 这一段把它变成可复跑的测量。
 *
 * 算法（三件事都定死在这里，改这里就等于改判据）：
 *  1) **怎么切**：按事件**到达顺序**（会话文件的行序 = 时间序）对半切 ——
 *     前半 = 前 floor(n/2) 条非空行，后半 = 剩下 ⌈n/2⌉ 条；奇数条多出来的那条**固定落在后半**。
 *     为什么不按时间中位数切：会话中间有大段空闲（等人、等后台任务），按时间切常切出
 *     「前半 1 条 / 后半 400 条」，那不是两个可比的观测。
 *  2) **每半太短怎么办**：每半至少 RELIABILITY_MIN_HALF 条事件（即会话至少 8 条），
 *     不够的整条会话跳过。只有 1~3 条事件的半场，比率只能取 0 / 0.5 / 1，
 *     量到的是「刀切在哪」，不是键。
 *  3) **相关系数**：tie-aware **Spearman**（并列取平均秩），null 成对剔除（任一半没量到就丢这一对）。
 *     为什么是秩相关而不是 Pearson：这些键的用途是**排序**，用户看到的是列表；比值类键的取值
 *     大量并列（0、0.5、1），Pearson 会被并列堆出的尖峰带偏。与仓库其它判据用同一种相关，
 *     数字之间才能互相比。
 *
 * 两半的指标由**生产的同一段代码**算：把两半各写成一个临时 .jsonl，交给 index.js 的
 * enrichSessions（内部就是 measureSession）去量。**不在这里重抄 26 个公式** —— 抄一遍
 * 就等于从那一刻起有了第二份实现，下一次改口径必然漂。代价是每半多一次读盘 + 一次解析。
 *
 * **哪些键不适用**（逐条写进表里，不是「没测」）：
 *  · 外部量（mtime / bytes）：两半共享同一个文件 stat，根本没有两个值可相关；
 *  · 计数 / 求和（records / compactions / toolCalls / llmRetries / jobDurationMs）：
 *    半场值是 extent，两半同时被会话长度支配（h1 + h2 = n），高相关是**算术恒等式**不是信度。
 *    records 最假：按序号对半切后 h1 ≡ ⌊n/2⌋、h2 ≡ ⌈n/2⌉，两列的秩相关只反映 n。
 *    → 这类键**照样测、照样打印那个数**，但判 inapplicable —— 让下一个人一眼看见
 *      「假高」（0.99）长什么样，而不是以为它真过了。
 *  · 全队列归一化分（burn）：分母是这批会话三项各自的最大值，半场的分母是另一批最大值 ——
 *    两半不是同一把尺，且 burnMap 不外露，这里不重算第二个版本。
 *  · 跨切点的配对（stepMedianMs / toolLatencyMedianMs / callsPerTurn / jobDurationMs）：
 *    每半各丢约 1 对 start/end。对强度指标（中位数）影响可忽略；计数类本来就不适用。
 */

/** 每半至少 4 条事件（会话至少 8 条）：更短的半场里比率只可能取 0 / 0.5 / 1。 */
const RELIABILITY_MIN_HALF = 4
/* 分半信度的两条线。**与 check-metric-candidates.mjs 的 G6_MIN_RELIABILITY /
 * G6_REJECT_RELIABILITY 必须是同一个数**：测量在这里，判定在那里；两处各写一个数，
 * 等于给自己留了一个可以悄悄放宽的口子。
 *
 * 位置由实测分布定，不是按「看起来合理」取的整数。本版实测（`--reliability --limit 600`，
 * 599 个成对会话，17 个可测键）：
 *   -0.3992  userMessageShare      0.2154  resultCharsPerCall     0.4875  streamP90Ms
 *   -0.1986  callDensityTrend      0.2479  outputInputRatio       0.5004  streamElsPerMsg
 *    0.1774  toolFailRatio         0.3078  argsCharsPerCall       0.5321  callGapCv
 *    0.3184  tokenInputPerEvent    0.5376  stepMedianMs
 *    0.3777  toolEvenness          0.6474  toolLatencyMedianMs
 *    0.4755  reasoningShare        0.6963  readLinesMed
 *                                  0.7293  pressure
 *                                  0.8011  eventsPerCall
 * 两条线各自落在**空档**里：
 *   0.30 在 0.2479 与 0.3078 之间（两侧余量 0.052 / 0.008）；
 *   0.50 在 0.4875 与 0.5004 之间（空档只有 0.013，压线的 streamElsPerMsg 0.5004 确实是边界键；
 *        想要更宽的空档只能把线上移到 0.55 —— 0.5376~0.6474 宽 0.11，代价是 callGapCv /
 *        stepMedianMs 也落进观察带。判据的意义没有变，所以不为了整洁挪线）。
 * 历史锚点（两边都留了 ≥ 0.08 的余量，这就是「线为什么不能更严 / 更松」的直接证据）：
 *   shellFailRate  0.2205（本版 202 对）/ 0.1011（CHANGELOG 记的 620 会话）→ 必须 reject；
 *   readLinesMed   0.6963（本版 119 对）/ 0.6135（CHANGELOG 记的 517 会话）→ 必须 pass。
 * 任何「不驳回 shellFailRate 那一档」的线（>= 0.23 都不行）都不合格；任何把 readLinesMed
 * 判成噪声的线（> 0.61）也不合格。0.50 / 0.30 是唯一同时满足两边且各自站在空档上的组合。
 * ⚠️ 同一台机器两次运行在第 3~4 位小数上会抖（窗口随新会话移动）：实测 toolFailRatio 0.1774 / 0.1831、
 *    argsCharsPerCall 0.3078 / 0.3171。**线与空档的关保持不变** —— 所以判据挂在档位边界上，
 *    不挂在「某个具体数字」上。 */
const RELIABILITY_PASS = 0.5
const RELIABILITY_REJECT = 0.3
/** 成对会话少于 30 个时只报数、判 n/a —— **样本不足不是低信度**，不能拿 8 对算出一个 0.1 去定罪。 */
const RELIABILITY_MIN_PAIRS = 30
/** 一个会话两半的测量预算（毫秒）。与 index.js 的 8 秒窗口同量级：整条会话能在这个预算里量完，
 *  两半各自只会更小。超预算的半场 statsReady=false → 这一对剔除，不猜。 */
const RELIABILITY_HALF_BUDGET_MS = 8000
/** zstd 帧魔数：与会话文件同一种格式（index.js 的 ZSTD_MAGIC）。
 *  多帧文件必须逐帧解 —— zstdDecompressSync 只吃第一帧（30MB 只出 248 字节）。 */
const RELIABILITY_ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
/** Node < 22.15 没有 zstd：本机测不了信度，**明说**，不退回一个空表冒充「都通过」。 */
const reliabilityZstd = typeof zlib.zstdDecompressSync === 'function' ? zlib.zstdDecompressSync : null

/** 分半信度的**锚点行**：不在 SORT_KEYS 里，但每次都要测 —— 它们是这条判据的历史校准点。
 *  shellFailRate：SESSION_SORT_KEYS 的注释记着「620 个会话上 0.1011，所以不进表」。
 *  这个数以前只活在 CHANGELOG 里；把它每次一起测出来，算法一旦漂就能立刻看见，
 *  而不是等下一个人再拿 CHANGELOG 的数字来对。它不参与「可测键分布」的统计。 */
const RELIABILITY_ANCHOR_KEYS = ['shellFailRate']

/** 键 -> [适用范围, 理由]。只有 intensive 能用分半信度判；其余三档逐条写明为什么不用。 */
const RELIABILITY_SCOPE = {
  burn: ['cohort', '全队列归一化分：分母是这批会话三项各自的最大值，半场的分母是另一批最大值 —— 两半不是同一把尺；且 burnMap 不外露，这里不重算第二份实现'],
  mtime: ['external', '纯外部量（文件 mtime）：两半共享同一个 stat，没有两个值可相关'],
  bytes: ['external', '纯外部量（文件字节数）：同上'],
  records: ['extensive', '计数：按序号对半切后 h1 ≡ ⌊n/2⌋、h2 ≡ ⌈n/2⌉，秩相关只反映 n —— 下面那个「假高」就是这个机制'],
  compactions: ['extensive', '计数：两半同时被会话长度支配（h1 + h2 = n），高相关是算术恒等式'],
  toolCalls: ['extensive', '计数：同上'],
  llmRetries: ['extensive', '计数：同上（且多数会话是 0，两半的 0 天然一致）'],
  jobDurationMs: ['extensive', '时长之和：半场值是这半场的总和，同样受会话长度支配'],
}

/** 临时抬扫盘窗口跑一次（只给 --reliability 取更多 id 用）：跑完原样还原，
 *  与 withFullLensEnv 同一条纪律 —— 环境残留会让后续路径吃到抬高的窗口。 */
async function withScanWindow(limit, fn) {
  const prev = process.env.GITTREE_SESSIONS_LIMIT
  process.env.GITTREE_SESSIONS_LIMIT = String(limit)
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env.GITTREE_SESSIONS_LIMIT
    else process.env.GITTREE_SESSIONS_LIMIT = prev
  }
}

/** 一个键的适用范围。没登记的键默认 intensive（半场值是可比的强度量）。 */
function reliabilityScopeOf(key) {
  const entry = RELIABILITY_SCOPE[key]
  return entry === undefined ? ['intensive', null] : entry
}

/** 半场值：多数键直接读 measureSession 交出来的字段；pressure 是 publicSession 里算的比率
 *  （measureSession 不发它），这里调生产那一个 pressureOf，公式仍然只有一份。 */
function reliabilityValueOf(measured, key, mod) {
  if (key === 'pressure') return mod.pressureOf(measured)
  return numeric(measured[key])
}

/**
 * 把一个会话的所有行读出来（多帧 zstd 逐帧解，纯 .jsonl 直读）。
 * 与 index.js 的 readSessionLines 是同一套帧切法；不导出那个函数是因为 index.js 只允许**加**
 * 纯函数、不许动现有代码。ZSTD_MAGIC 是格式常量，不是口径 —— 这里不复制任何口径。
 * 返回 { lines } / { lines, timedOut: true } / { lines, degraded: true }（本机解不动）。
 */
async function readLinesForSplit(files, deadline) {
  const lines = []
  const collect = (text) => {
    for (const part of text.split('\n')) if (part.trim()) lines.push(part)
  }
  for (const file of files) {
    if (Date.now() > deadline) return { lines, timedOut: true }
    if (file.zstd) {
      if (!reliabilityZstd) return { lines, degraded: true }
      let buffer
      try {
        buffer = await readFile(file.path)
      } catch {
        continue
      }
      const starts = []
      for (let at = buffer.indexOf(RELIABILITY_ZSTD_MAGIC, 0); at >= 0; at = buffer.indexOf(RELIABILITY_ZSTD_MAGIC, at + 4)) {
        starts.push(at)
      }
      if (!starts.length) continue
      let index = 0
      while (index < starts.length) {
        if (Date.now() > deadline) return { lines, timedOut: true }
        const start = starts[index]
        let end = index
        let text = null
        while (end < starts.length) {
          const stop = end + 1 < starts.length ? starts[end + 1] : buffer.length
          try {
            text = reliabilityZstd(buffer.subarray(start, stop)).toString('utf8')
            break
          } catch {
            end += 1
          }
        }
        // 一个解不开的帧 = 这份数据不完整：如实降级，绝不当成「这半已经读完」。
        if (text === null) return { lines, degraded: true }
        collect(text)
        index = end + 1
      }
    } else {
      let text
      try {
        text = await readFile(file.path, 'utf8')
      } catch {
        continue
      }
      collect(text)
    }
  }
  return { lines }
}

/** 对半切：前 floor(n/2) 条 / 剩下 ⌈n/2⌉ 条。不够两半各 RELIABILITY_MIN_HALF 条 → null（整条跳过）。 */
function splitHalves(lines) {
  const n = lines.length
  if (n < RELIABILITY_MIN_HALF * 2) return null
  const cut = Math.floor(n / 2)
  return [lines.slice(0, cut), lines.slice(cut)]
}

/** 量一个会话的两半：写成两个临时 .jsonl，交给生产的 enrichSessions 去算 26 个字段。
 *  临时目录整个删掉（哪怕中途抛错），不在盘上留残余。 */
async function measureHalves(halves, mod) {
  const dir = mkdtempSync(join(tmpdir(), 'gt-reliability-'))
  try {
    const rows = halves.map((lines, i) => {
      const path = join(dir, 'half' + (i + 1) + '.jsonl')
      writeFileSync(path, lines.join('\n') + '\n', 'utf8')
      /* zstd:false + 明文 .jsonl：走的正是生产里「未压缩会话」那一条路径，
       * 连 readFiles 的语义都对得上（两半各读到 1 个文件 → null/0 的分工与生产一致）。 */
      return { id: 'half' + (i + 1), files: [{ path, size: 0, mtime: 0, zstd: false }] }
    })
    await mod.enrichSessions(rows, RELIABILITY_HALF_BUDGET_MS)
    return rows
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * 27 个键的分半信度普查。返回 { sampleSize, used, skipped, keys }，keys 里每行：
 * { key, kind, applicable, reliability, pearson, pairs, why }。
 * 只读：扫盘 + 读会话 + 写自己创建的临时目录，不碰会话目录、不联网、不改任何会话文件。
 */
async function reliabilitySurvey(options) {
  const mod = await import(pathToFileURL(join(REPO, 'index.js')).href)
  if (typeof mod.enrichSessions !== 'function' || typeof mod.findSessionById !== 'function' || typeof mod.pressureOf !== 'function') {
    throw new Error('index.js 没有导出 enrichSessions / findSessionById / pressureOf，无法测量分半信度')
  }
  if (!reliabilityZstd) {
    const err = new Error('本机 Node 没有 zlib.zstdDecompressSync（需要 >= 22.15）：多帧 .zstd 会话读不出来，' +
      '分半信度**测不了**。这是「测不了」，不是「都通过」。')
    err.untestable = true
    throw err
  }
  const root = mod.sessionsRoot()
  /* 大于 DEFAULT_LIMIT 的样本要抬窗口上限才拿得到（/sessions 的行数上限是 max(200, 窗口)）：
   * 只抬窗口不抬预算也是白抬，预算沿用默认（这一步只要 id，统计没量完不影响名单）。 */
  const window = options.limit > DEFAULT_LIMIT
    ? await withScanWindow(options.limit, () => fetchSessions(options.limit))
    : await fetchSessions(options.limit)
  const ids = window.samples.map((s) => s.id).filter((id) => typeof id === 'string' && id)
  const skipped = { missing: 0, short: 0, timeout: 0, unmeasured: 0, degraded: 0 }
  const pairs = []
  for (const id of ids) {
    const found = mod.findSessionById(root, id)
    if (!found || !Array.isArray(found.files) || found.files.length === 0) { skipped.missing += 1; continue }
    /* 解压预算与生产同量级：读一趟是为了切两半，不是要重算整条会话；两半的测量另有各一份预算。 */
    const read = await readLinesForSplit(found.files, Date.now() + RELIABILITY_HALF_BUDGET_MS)
    if (read.degraded) { skipped.degraded += 1; continue }
    if (read.timedOut) { skipped.timeout += 1; continue }
    const halves = splitHalves(read.lines)
    if (halves === null) { skipped.short += 1; continue }
    const measured = await measureHalves(halves, mod)
    if (!measured.every((row) => row.statsReady)) { skipped.unmeasured += 1; continue }
    pairs.push({ id, n: read.lines.length, halves: measured })
  }
  const keys = [...SORT_KEYS, ...RELIABILITY_ANCHOR_KEYS].map((key) => {
    const [kind, why] = reliabilityScopeOf(key)
    const xs = []
    const ys = []
    for (const pair of pairs) {
      const a = reliabilityValueOf(pair.halves[0], key, mod)
      const b = reliabilityValueOf(pair.halves[1], key, mod)
      if (a === null || b === null) continue
      xs.push(a)
      ys.push(b)
    }
    const rho = spearman(xs, ys)
    const r = pearson(xs, ys)
    const enough = xs.length >= RELIABILITY_MIN_PAIRS
    let verdict
    if (kind !== 'intensive') verdict = 'inapplicable'
    else if (rho === null) verdict = 'n/a'
    else if (!enough) verdict = 'n/a'
    else if (rho >= RELIABILITY_PASS) verdict = 'pass'
    else if (rho < RELIABILITY_REJECT) verdict = 'reject'
    else verdict = 'observe'
    return {
      key,
      kind,
      anchor: RELIABILITY_ANCHOR_KEYS.includes(key),
      applicable: kind === 'intensive',
      verdict,
      reliability: rho,
      pearson: r,
      pairs: xs.length,
      enough,
      why: why === null
        ? (rho === null
          ? '两半都不为空的会话不足 ' + MIN_PAIRED + ' 对，或某一半没有方差 —— 算不出相关'
          : (enough ? null : '成对会话 ' + xs.length + ' 个 < ' + RELIABILITY_MIN_PAIRS + '：样本不足，不判（不足 ≠ 低信度）'))
        : why,
    }
  })
  return {
    root,
    sampleSize: ids.length,
    windowTotal: window.total,
    used: pairs.length,
    skipped,
    keys,
  }
}


const RELIABILITY_VERDICT_WORD = {
  pass: 'pass', observe: 'observe', reject: 'reject', 'n/a': 'n/a', inapplicable: 'inapplicable',
}

function fmtRhoOrDash(v) { return v === null ? 'n/a' : v.toFixed(4) }

/** 打印分半信度表。行序：可测键按信度升序（最该担心的排前面），不适用键排最后按名字。 */
function printReliability(survey) {
  /* 锚点行（shellFailRate 这类历史校准点）单独一块：它们不是排序键，不参与「可测键分布」的统计，
   * 但每次都要打印 —— 算法一旦漂，那个历史数字就是最先变的一个。 */
  const anchors = survey.keys.filter((row) => row.anchor === true)
  const applicable = survey.keys.filter((row) => row.applicable && row.anchor !== true)
  const inapplicable = survey.keys.filter((row) => !row.applicable)
  const measured = applicable.filter((row) => row.reliability !== null && row.pairs >= RELIABILITY_MIN_PAIRS)
  const ordered = applicable.slice().sort((a, b) => (
    (a.reliability === null ? 2 : 0) - (b.reliability === null ? 2 : 0)
    || (a.reliability === null ? 0 : a.reliability) - (b.reliability === null ? 0 : b.reliability)
    || a.key.localeCompare(b.key)
  )).concat(anchors.slice().sort((a, b) => a.key.localeCompare(b.key)))
    .concat(inapplicable.slice().sort((a, b) => a.key.localeCompare(b.key)))
  const head = ['键', '半场类型', '信度', 'Pearson', '成对', '判定']
  const body = ordered.map((row) => [
    row.key,
    row.kind,
    fmtRhoOrDash(row.reliability),
    fmtRhoOrDash(row.pearson),
    String(row.pairs),
    RELIABILITY_VERDICT_WORD[row.verdict] || row.verdict,
  ])
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i].length)))
  const line = (cells) => '  ' + cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ')
  console.log('')
  console.log('分半信度（--reliability）：把一个键自己的前半 / 后半相关起来 —— 高 = 会话属性，低 = 事件噪声')
  console.log('  样本 ' + survey.sampleSize + ' 个生产窗口会话（root=' + survey.root + '，total=' + survey.windowTotal +
    '）| 参与成对 ' + survey.used + ' 个')
  console.log('  跳过：事件太短 ' + survey.skipped.short + ' / 超预算 ' + survey.skipped.timeout +
    ' / 没量到 ' + survey.skipped.unmeasured + ' / 会话定位不到 ' + survey.skipped.missing +
    ' / 解压降级 ' + survey.skipped.degraded)
  console.log('  切法：按事件到达顺序对半切（前半 ⌊n/2⌋ 条、后半 ⌈n/2⌉ 条），奇数条多出来的那条固定落在后半；' +
    '每半至少 ' + RELIABILITY_MIN_HALF + ' 条事件，不够的会话整条跳过')
  console.log('  两半的指标由生产的 measureSession 算（两半各写一个临时 .jsonl 交给 enrichSessions），不重抄公式')
  console.log('  相关：tie-aware Spearman，null 成对剔除；成对会话 < ' + RELIABILITY_MIN_PAIRS +
    ' 判 n/a（样本不足 ≠ 低信度）；>= ' + RELIABILITY_PASS + ' pass / < ' + RELIABILITY_REJECT + ' reject / 中间 observe')
  console.log('')
  console.log(line(head))
  console.log('  ' + widths.map((w) => '─'.repeat(w)).join('  '))
  for (const cells of body) console.log(line(cells))
  console.log('')
  if (measured.length > 0) {
    const values = measured.map((row) => row.reliability).sort((a, b) => a - b)
    const median = values.length % 2 === 1
      ? values[(values.length - 1) / 2]
      : (values[values.length / 2 - 1] + values[values.length / 2]) / 2
    const low = measured.filter((row) => row.reliability < RELIABILITY_REJECT)
    const mid = measured.filter((row) => row.reliability >= RELIABILITY_REJECT && row.reliability < RELIABILITY_PASS)
    const high = measured.filter((row) => row.reliability >= RELIABILITY_PASS)
    const label = (list) => (list.length === 0 ? '无' : list.map((row) => row.key + ' ' + row.reliability.toFixed(4)).join('、'))
    console.log('  分布（' + measured.length + ' 个可测键）：最低 ' + values[0].toFixed(4) + '（' +
      measured.find((row) => row.reliability === values[0]).key + '）/ 中位 ' + median.toFixed(4) +
      ' / 最高 ' + values[values.length - 1].toFixed(4) + '（' +
      measured.find((row) => row.reliability === values[values.length - 1]).key + '）')
    console.log('    < ' + RELIABILITY_REJECT + '（' + low.length + ' 个，事件噪声）：' + label(low))
    console.log('    ' + RELIABILITY_REJECT + ' ~ ' + RELIABILITY_PASS + '（' + mid.length + ' 个，观察带）：' + label(mid))
    console.log('    >= ' + RELIABILITY_PASS + '（' + high.length + ' 个，会话属性）：' + label(high))
  } else {
    console.log('  ⚠ 没有一个键凑够 ' + RELIABILITY_MIN_PAIRS + ' 对：这份样本测不出信度（测不了，不是通过）')
  }
  const nulls = applicable.filter((row) => row.reliability === null)
  if (nulls.length > 0) {
    console.log('  算不出相关（' + nulls.length + ' 个）：' + nulls.map((row) => row.key + '（' + row.pairs + ' 对）').join('、'))
  }
  if (anchors.length > 0) {
    console.log('')
    console.log('  锚点行（不在排序键里、但每次一起测）：' + anchors.map((row) => row.key + ' ' +
      (row.reliability === null ? 'n/a' : row.reliability.toFixed(4)) + '（成对 ' + row.pairs + '）').join('、') +
      '　—— shellFailRate 这一档（≈0.10）就是「不进表」的那一条判据；每次重测它，算法漂了立刻看得见')
  }
  if (inapplicable.length > 0) {
    console.log('')
    console.log('  分半信度**不适用**（' + inapplicable.length + ' 个）—— 逐条理由：')
    for (const row of inapplicable) {
      console.log('    ' + row.key.padEnd(20) + row.kind.padEnd(11) + (row.reliability === null ? '参考值 n/a' : '参考值 ' + row.reliability.toFixed(4) + '（假高，别读成信度）') + '　' + row.why)
    }
  }
  console.log('')
}

/** --reliability --json 的机器可读载荷。字段是**新加的一层**：默认（不带 --reliability）的 JSON 一个字都不变。 */
function reliabilityPayload(survey) {
  return {
    ok: true,
    mode: 'reliability',
    generatedAt: new Date().toISOString(),
    sample: {
      sessions: survey.sampleSize,
      root: survey.root,
      total: survey.windowTotal,
      used: survey.used,
      skipped: survey.skipped,
    },
    criteria: {
      minHalfEvents: RELIABILITY_MIN_HALF,
      minPairs: RELIABILITY_MIN_PAIRS,
      pass: RELIABILITY_PASS,
      reject: RELIABILITY_REJECT,
      split: '按事件到达顺序对半切：前半 ⌊n/2⌋ 条、后半 ⌈n/2⌉ 条（奇数条多的落后半）',
      correlation: 'tie-aware Spearman，null 成对剔除',
      halfValues: '两半各写一个临时 .jsonl，交给 index.js 的 enrichSessions（= measureSession）测量，不重抄公式',
    },
    keys: survey.keys,
  }
}

/* ---------- self-test：内联 fixture，18 条断言 ---------- */

/** 用「键 -> 一列值」的列式 fixture 造样本行；行长 = 最长那一列（旧的 8 条断言用 10 行，新加的 3 条用 20 行）。 */
function fixture(columns) {
  const size = Math.max(...Object.values(columns).map((col) => col.length))
  const rows = []
  for (let i = 0; i < size; i += 1) {
    const row = {}
    for (const [key, col] of Object.entries(columns)) row[key] = col[i] === undefined ? null : col[i]
    rows.push(row)
  }
  return rows
}

function rowOf(result, key) {
  return result.rows.find((row) => row.key === key)
}

/** 18 条断言，只看 analyze() / summarize() / overlapMatrix() 的输出 —— 不读磁盘、不连 Host。 */
function runSelfTest() {
  let pass = 0
  let fail = 0
  const check = (label, cond, detail) => {
    if (cond) pass += 1
    else fail += 1
    console.log('  ' + (cond ? 'PASS' : 'FAIL') + '  ' + label + (detail ? '  ' + detail : ''))
  }
  console.log('')
  console.log('  self-test：（内联 fixture，不读磁盘、不连 Host；条数以实际跑完为准）')

  /* ① 刻度塌缩检出：10 个值里 6 个是 1、3 个是 2（比值 3/6 = 0.5 >= 0.05）→ scale-collapse。
   *    陪跑键取完全同序，顺带验证 scale-collapse 压过 collinear（|rho| 会是 1）。
   *    写 6 个 1 而不是 5 个：5/10 = 50%，判据是「> 50%」，50% 根本不进这个分支。 */
  {
    const collapsed = [1, 1, 1, 1, 1, 1, 2, 2, 2, 5]
    const r = analyze(fixture({ collapsed, twin: collapsed.slice() }), ['collapsed', 'twin'])
    const row = rowOf(r, 'collapsed')
    check('① 众数 60%、M+1 比值 0.5 → scale-collapse（不报 collinear）',
      row.verdict === 'scale-collapse' && row.nextValueCount === 3 &&
      Math.abs(row.nextRatio - 0.5) < 1e-12 && Math.abs(Math.abs(row.maxRho) - 1) < 1e-9,
      'verdict=' + row.verdict + ' modeValue=' + row.modeValue + ' M+1=' + row.nextValueCount +
      ' ratio=' + fmtRatio(row.nextRatio) + ' |rho|=' + fmtRho(row.maxAbsRho))
  }

  /* ② 真实低频检出：10 个值里 8 个是 0，其余是 5 / 6 → M+1（1）是真空 → sparse。
   *    这条同时钉死「sparse 不报警」：它不能出现在 summarize().redundant 里。 */
  {
    const r = analyze(fixture({
      rare: [0, 0, 0, 0, 0, 0, 0, 0, 5, 6],
      filler: [1, 3, 5, 7, 9, 2, 4, 6, 8, 10],
    }), ['rare', 'filler'])
    const row = rowOf(r, 'rare')
    const summary = summarize(r.rows)
    check('② 众数 80%、M+1 计数 0 → sparse，且不算「没有独立信息」',
      row.verdict === 'sparse' && row.nextValueCount === 0 && row.nextRatio === 0 &&
      !summary.redundant.includes('rare') && summary.counts.sparse === 1,
      'verdict=' + row.verdict + ' M+1=' + row.nextValueCount + ' ratio=' + fmtRatio(row.nextRatio) +
      ' redundant=' + JSON.stringify(summary.redundant))
  }

  /* ③ 小数众数：众数 1.5 → M+1 不是整数网格上的分档边界 → 判据标 n/a，
   *    既不猜 sparse 也不猜 scale-collapse（自测只断言「没被这条判据定过罪」）。 */
  {
    const r = analyze(fixture({
      decimal: [1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 2.7, 3.9, 4.1, 5.3],
      filler: [1, 3, 5, 7, 9, 2, 4, 6, 8, 10],
    }), ['decimal', 'filler'])
    const row = rowOf(r, 'decimal')
    check('③ 众数 1.5（小数）→ M+1 判据 n/a，不误判成 sparse / scale-collapse',
      row.modeValue === 1.5 && row.nextValueCount === null && row.nextRatio === null &&
      row.verdict !== 'sparse' && row.verdict !== 'scale-collapse',
      'verdict=' + row.verdict + ' modeValue=' + row.modeValue + ' ratio=' + fmtRatio(row.nextRatio) +
      ' why=' + (row.why || '(空)'))
  }

  /* ④ 取值太少 = degenerate（保留原义），并且必须压过众数分支：
   *    这个 fixture 的 M+1 比值 4/6 = 0.667，光看众数分支会判成 scale-collapse。 */
  {
    const r = analyze(fixture({
      twoOnly: [1, 1, 1, 1, 1, 1, 2, 2, 2, 2],
      filler: [1, 3, 5, 7, 9, 2, 4, 6, 8, 10],
    }), ['twoOnly', 'filler'])
    const row = rowOf(r, 'twoOnly')
    check('④ 只有 2 种取值 → degenerate（优先于众数分支）',
      row.verdict === 'degenerate' && row.distinct === 2 &&
      Math.abs(row.modeShare - 60) < 1e-9 && row.nextRatio > SCALE_COLLAPSE_NEXT_RATIO,
      'verdict=' + row.verdict + ' distinct=' + row.distinct +
      ' modeShare=' + row.modeShare.toFixed(1) + '% ratio=' + fmtRatio(row.nextRatio))
  }

  /* ⑤ 低覆盖检出：10 个会话，某个键只有 3 个非 null（30%）→ low-coverage。
   * 3 个值各不相同、众数 33.3%，所以它不会先命中众数分支或 degenerate。 */
  {
    const r = analyze(fixture({
      thin: [1, null, 2, null, 3, null, null, null, null, null],
      filler: [1, 3, 5, 7, 9, 2, 4, 6, 8, 10],
    }), ['thin', 'filler'])
    const row = rowOf(r, 'thin')
    check('⑤ 覆盖率 30% → low-coverage',
      row.verdict === 'low-coverage' && Math.abs(row.coverage - 30) < 1e-9,
      'verdict=' + row.verdict + ' coverage=' + row.coverage.toFixed(1) + '% distinct=' + row.distinct +
      ' modeShare=' + row.modeShare.toFixed(1) + '%')
  }

  /* ⑥ 共线检出：两个键完全同序 → 都判 collinear（|rho|=1），但不是 degenerate
   *    （10 个值各不同、众数 10%）。 */
  {
    const seq = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]
    const r = analyze(fixture({ twinA: seq, twinB: seq.slice() }), ['twinA', 'twinB'])
    const a = rowOf(r, 'twinA')
    const b = rowOf(r, 'twinB')
    /* 一条断言里同时扣「|rho|=1 ⇒ collinear」与「不是 degenerate」：
     * 只断前者的话，把 collinear 的实现改成「凡共线都先报 collinear」也能过 —— 那正好违反优先级。 */
    check('⑥ 两键完全同序 → 都 collinear（|rho|=1）且不是 degenerate',
      a.verdict === 'collinear' && b.verdict === 'collinear' &&
      Math.abs(Math.abs(a.maxRho) - 1) < 1e-9 && Math.abs(Math.abs(b.maxRho) - 1) < 1e-9 &&
      a.distinct === 10 && a.modeShare === 10,
      'A: verdict=' + a.verdict + ' rho=' + fmtRho(a.maxRho) + ' vs ' + a.maxRhoWith +
      ' distinct=' + a.distinct + ' modeShare=' + a.modeShare.toFixed(1) + '%' +
      '；B: verdict=' + b.verdict + ' rho=' + fmtRho(b.maxRho))
  }

  /* ⑦ 健康：一个键 10 个不同值、与陪跑键无相关 → ok。 */
  {
    const r = analyze(fixture({
      solo: [5, 9, 1, 7, 3, 10, 2, 8, 4, 6],
      ramp: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    }), ['solo', 'ramp'])
    const row = rowOf(r, 'solo')
    check('⑦ 10 个不同值、无相关 → ok',
      row.verdict === 'ok' && row.distinct === 10 && row.coverage === 100 && row.maxAbsRho <= COLLINEAR_MAX_RHO,
      'verdict=' + row.verdict + ' distinct=' + row.distinct + ' max|rho|=' + fmtRho(row.maxAbsRho))
  }

  /* ⑧ 优先级：既退化又共线的键必须报 degenerate，不是 collinear。
   *    用 2 种取值（5 / 5）钉住 distinct<3 这一条，而不是靠众数分支。 */
  {
    const both = [1, 1, 1, 1, 1, 2, 2, 2, 2, 2] // 2 种取值，众数恰好 50%
    const r = analyze(fixture({ both, bothTwin: both.slice() }), ['both', 'bothTwin'])
    const row = rowOf(r, 'both')
    check('⑧ 既退化又共线 → degenerate（优先级高于 collinear）',
      row.verdict === 'degenerate' && row.distinct === 2 && Math.abs(Math.abs(row.maxRho) - 1) < 1e-9,
      'verdict=' + row.verdict + ' distinct=' + row.distinct +
      ' modeShare=' + row.modeShare.toFixed(1) + '% |rho|=' + fmtRho(row.maxAbsRho))
  }

  /* ⑨ 前 N 名有重复取值：20 个值、15 种取值，降序前 10 行是 10 10 9 9 8 8 7 7 6 6
   *    —— 只有 5 个不同取值，cap 仍是 10，ratio 5/10 = 0.5 < 0.9 → dense（中性观察，不报警）。
   *    这是「步长假设」测不到的那一类：众数占比只有 10%，M+1 判据根本进不去。 */
  {
    const crowdedTop = [10, 10, 9, 9, 8, 8, 7, 7, 6, 6, 5, 4, 3, 2, 1, 0, -1, -2, -3, -4]
    const r = analyze(fixture({
      crowdedTop,
      filler: Array.from({ length: 20 }, (_, i) => i + 1),
    }), ['crowdedTop', 'filler'])
    const row = rowOf(r, 'crowdedTop')
    check('⑨ 前 10 行只有 5 个不同取值（cap 10）→ ratio 0.5 → dense（不报警）',
      row.topVerdict === 'dense' && row.topDistinct === 5 && row.topCap === 10 &&
      Math.abs(row.topRatio - 0.5) < 1e-12,
      'topVerdict=' + row.topVerdict + ' d10=' + row.topDistinct + ' cap=' + row.topCap +
      ' ratio=' + fmtRatio(row.topRatio))
  }

  /* ⑩ cap 生效，不是误报（**这条最重要**）：20 个值但总共只有 4 种取值
   *    （4×3 / 3×3 / 2×3 / 1×11），降序前 10 行恰好把 4 种都取到 → d10 = 4。
   *    此时 cap = min(10, 4) = 4，ratio = 4/4 = 1.0 → ok。
   *    如果把 cap 写死成 10（忽略上限），ratio 会变成 4/10 = 0.4 → 误判 dense。
   *    这正是真实数据里 pressure（全库只有 8 个取值、8/8 = 满分）会被误判的机制。 */
  {
    const fewDistinct = [
      4, 4, 4, 3, 3, 3, 2, 2, 2,
      1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    ]
    const r = analyze(fixture({
      fewDistinct,
      filler: Array.from({ length: 20 }, (_, i) => i + 1),
    }), ['fewDistinct', 'filler'])
    const row = rowOf(r, 'fewDistinct')
    check('⑩ 总共只有 4 种取值 → cap 4、ratio 4/4 = 1.0 → ok（cap 生效，不是 dense）',
      row.topVerdict === 'ok' && row.topDistinct === 4 && row.topCap === 4 &&
      Math.abs(row.topRatio - 1) < 1e-12,
      'topVerdict=' + row.topVerdict + ' d10=' + row.topDistinct + ' cap=' + row.topCap +
      ' ratio=' + fmtRatio(row.topRatio) + '（若 cap 恒 10 则会算出 0.4000 → 误报 dense）')
  }

  /* ⑪ 样本不足：只有 5 个非 null → 前 10 行判据 n/a，topRatio / topDistinct 都是 null。
   *    不拿 5 个值算出一个 1.0 来假装健康：小样本上的满分是假象不是证据。 */
  {
    const r = analyze(fixture({
      thinTop: [5, 4, 3, 2, 1, null, null, null, null, null],
      filler: Array.from({ length: 10 }, (_, i) => i + 1),
    }), ['thinTop', 'filler'])
    const row = rowOf(r, 'thinTop')
    check('⑪ 只有 5 个有值样本 → topVerdict n/a、topRatio null',
      row.topVerdict === 'n/a' && row.topRatio === null && row.topDistinct === null &&
      row.topCap === null,
      'topVerdict=' + row.topVerdict + ' topRatio=' + String(row.topRatio) +
      ' present=' + row.present)
  }

  /* ⑫ dense 只是观察，不是缺陷标签：复用 ⑨ 的 fixture，钉死两件事 ——
   *    (a) 它出现在 summary.dense 里（能被看见）；
   *    (b) 它**不**进 summary.redundant（没有独立信息）的并集，也不改写 verdict。
   *    这条守的是「中性」二字：v1.72.0 的 crowded 会被读者当成缺陷，dense 不许有这个副作用。 */
  {
    const crowdedTop = [10, 10, 9, 9, 8, 8, 7, 7, 6, 6, 5, 4, 3, 2, 1, 0, -1, -2, -3, -4]
    /* 陪跑键用「打散后的 1..20」而不是等差数列：等差数列与 crowdedTop 的 |rho| 会接近 1，
     * 两个键都会先判 collinear，redundant 里出现 crowdedTop 就不再是 dense 造成的了 ——
     * 这条断言必须让 verdict 落在 ok 上，才能单独钉住「dense 不往 redundant 里加东西」。 */
    const shuffled = [3, 17, 5, 19, 7, 1, 9, 13, 11, 15, 2, 18, 4, 20, 6, 14, 8, 12, 10, 16]
    const r = analyze(fixture({
      crowdedTop,
      filler: shuffled,
    }), ['crowdedTop', 'filler'])
    const row = rowOf(r, 'crowdedTop')
    const summary = summarize(r.rows)
    check('⑫ dense 只是观察：进 summary.dense、不进 redundant 并集、不改写 verdict',
      row.topVerdict === 'dense' && summary.dense.includes('crowdedTop') &&
      !summary.redundant.includes('crowdedTop') && summary.topCounts.dense === 1,
      'topVerdict=' + row.topVerdict + ' verdict=' + row.verdict +
      ' dense=' + JSON.stringify(summary.dense) + ' redundant=' + JSON.stringify(summary.redundant))
  }

  /* ⑬ 两个键的前 20 名 id 完全相同 → 都判 dup。
   *    这条钉的是「用户切换排序键看到同一份列表」这个可感知事实。 */
  {
    const ids = Array.from({ length: 20 }, (_, i) => 's' + i)
    const tops = new Map([['a', ids], ['b', ids.slice()]])
    const m = overlapMatrix(tops, ['a', 'b'], 20)
    check('⑬ 两个键前 20 名 id 完全相同 → 都判 dup（20/20 = 1.0 >= 0.8）',
      m.get('a').verdict === 'dup' && m.get('b').verdict === 'dup' &&
      m.get('a').count === 20 && m.get('a').with === 'b' && m.get('a').ratio === 1,
      'a=' + JSON.stringify(m.get('a')) + ' b=' + JSON.stringify(m.get('b')))
  }

  /* ⑭ 两个键前 20 名完全不同 → ok（不能因为「有个别的键」就报警）。
   *    这条防的是把 dup 写成「只要重叠就算」，那会让 105 对全报。 */
  {
    const a = Array.from({ length: 20 }, (_, i) => 'a' + i)
    const b = Array.from({ length: 20 }, (_, i) => 'b' + i)
    const m = overlapMatrix(new Map([['a', a], ['b', b]]), ['a', 'b'], 20)
    check('⑭ 两个键前 20 名 id 完全不同 → ok（重叠 0/20 = 0 < 0.8）',
      m.get('a').verdict === 'ok' && m.get('a').count === 0 && m.get('a').ratio === 0,
      'a=' + JSON.stringify(m.get('a')))
  }

  /* ⑮ 有值会话不足 20 个 → n/a（不拿 10 个样本去比 20 个位置）。 */
  {
    const short = ['x1', 'x2', 'x3']
    const m = overlapMatrix(new Map([['a', short], ['b', short.slice()]]), ['a', 'b'], 20)
    check('⑮ 前 20 名凑不满 → n/a（不拿 3 个样本硬比）',
      m.get('a').verdict === 'n/a' && m.get('a').count === null && m.get('a').ratio === null,
      'a=' + JSON.stringify(m.get('a')))
  }

  /* ⑯ 重叠 20/20 且两边前 20 行大量同值 → dupTie（靠同一条次级排序）。
   *    值的相邻同值比例 13/19 = 0.6842 >= TIE_HIGH_SHARE，两边都高 —— 这正是
   *    compactions ~ pressure（都是 0.5789）的机制：值本身没什么信息，列表由 mtime 决定。 */
  {
    const ids = Array.from({ length: 20 }, (_, i) => 's' + i)
    const tied = [5, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 2, 1, 1, 1, 0, 0, 0, -1, -1]
    const m = overlapMatrix(
      new Map([['tieA', ids], ['tieB', ids.slice()]]),
      ['tieA', 'tieB'], 20,
      new Map([['tieA', tied], ['tieB', tied.slice()]]),
    )
    check('⑯ 重叠 20/20、两边相邻同值 13/19 = 0.684 → dupTie（靠同一条次级排序）',
      m.get('tieA').verdict === 'dup' && m.get('tieA').dupKind === 'dupTie' &&
      m.get('tieB').dupKind === 'dupTie' &&
      Math.abs(m.get('tieA').tieRate - 13 / 19) < 1e-12,
      'A=' + JSON.stringify(m.get('tieA')))
  }

  /* ⑰ **最关键的一条**：重叠 20/20 但值两两不同 → dupValue，不是 dupTie。
   *    它钉死「重叠相同 ≠ 机制相同」：若把 dupKind 写成恒 dupTie，这条必红。
   *    对应真实数据里的 burn ~ toolCalls（18/20，tieRate 0.3684 / 0.0526）。 */
  {
    const ids = Array.from({ length: 20 }, (_, i) => 's' + i)
    const uniq = Array.from({ length: 20 }, (_, i) => 20 - i)
    const m = overlapMatrix(
      new Map([['valA', ids], ['valB', ids.slice()]]),
      ['valA', 'valB'], 20,
      new Map([['valA', uniq], ['valB', uniq.slice()]]),
    )
    check('⑰ 重叠 20/20 但值两两不同（tieRate 0）→ dupValue（不能一律叫 dupTie）',
      m.get('valA').verdict === 'dup' && m.get('valA').dupKind === 'dupValue' &&
      m.get('valB').dupKind === 'dupValue' && m.get('valA').tieRate === 0,
      'A=' + JSON.stringify(m.get('valA')))
  }

  /* ⑱ 不传 seriesOf（v1.75.0 的调用方式）→ tieRate / dupKind 都是 null，verdict 不变。
   *    这条守的是向后兼容：旧调用方不传值序列时不能凭空编一个机制标签出来。 */
  {
    const ids = Array.from({ length: 20 }, (_, i) => 's' + i)
    const m = overlapMatrix(new Map([['oldA', ids], ['oldB', ids.slice()]]), ['oldA', 'oldB'], 20)
    check('⑱ 不传 seriesOf → verdict 仍是 dup，tieRate / dupKind 为 null（旧行为不变）',
      m.get('oldA').verdict === 'dup' && m.get('oldA').tieRate === null && m.get('oldA').dupKind === null,
      'A=' + JSON.stringify(m.get('oldA')))
  }

  console.log('')
  console.log('  self-test：' + pass + '/' + (pass + fail) + ' 通过' + (fail === 0 ? '' : '（' + fail + ' 条失败）'))
  return fail === 0
}

/* ---------- CLI ---------- */

function usage() {
  console.log(`
24 个排序键的实测质量普查（覆盖 / 取值数 / 众数 / M+1 比值 / 最高相关 / 判定）

用法：
  node scripts/audit-sort-keys.mjs [选项]

选项：
  --limit <n>    样本数上限（默认 ${DEFAULT_LIMIT}，与 Host 的 SESSIONS_LIMIT 一致；上限 ${DEFAULT_LIMIT}）
                 只作用于 window 口径；full 口径永远扫全部会话
  --lens <口径>  window（默认，生产窗口）/ full（全量，慢）/ both（两个都算）
                 both 时 collinear = **任一**口径 max|rho| > ${COLLINEAR_MAX_RHO}，逐口径的 max|rho| 与 n 都会打印
  --lens-budget-ms <n>  全量口径的解压预算毫秒（默认 ${FULL_LENS_BUDGET_MS}）
  --json         输出 JSON（合法 JSON，不含表格）
  --reliability  测 ${SORT_KEYS.length} 个键的**分半信度**：把一个会话的事件按到达顺序对半切，两半各算一遍
                 同一个键，再对足够多的会话求两半的秩相关 —— 高 = 这个键量的是会话属性，
                 低 = 量的是事件噪声（shellFailRate 0.1011 就是这一档，见 SESSION_SORT_KEYS 的注释）。
                 读真实会话文件（--limit 个生产窗口会话），每半的指标由生产的 measureSession 算。
                 不加这个参数时输出与历史逐字节一致。
  --self-test    用内联 fixture 跑 18 条断言（不读磁盘、不连 Host）
  --skip-overlap 跳过「前 20 名重叠」判据（该判据要按 24 个键各排一次，约 40 秒）
  --help         显示本说明

判据（改动等于改判据）：
  degenerate      不同取值 < ${DEGENERATE_MIN_DISTINCT}
  scale-collapse  众数占比 > ${DEGENERATE_MODE_SHARE}% 且 count(M+1)/count(M) >= ${SCALE_COLLAPSE_NEXT_RATIO}
                  —— 刻度塌缩：相邻档还有一批样本，取值是被取整压平的，要改刻度
  sparse          众数占比 > ${DEGENERATE_MODE_SHARE}% 且 count(M+1)/count(M) <  ${SCALE_COLLAPSE_NEXT_RATIO}
                  —— 真实低频：众数之后是真空，分布本身如此，什么都不用改
  low-coverage    非 null 覆盖率 < ${LOW_COVERAGE}%
  collinear       与其它键的最高 |rho| > ${COLLINEAR_MAX_RHO}
  ok              以上都不满足
  优先级：degenerate > scale-collapse / sparse > low-coverage > collinear > ok
  众数不在整数刻度上（如 1.5）时 M+1 判据标 n/a，既不判 sparse 也不判 scale-collapse。

  —— 另有一条**独立维度**（不替换上面的 verdict，两列并排）：

  dense           按该键降序排的前 ${TOP_ROWS} 行有重复取值：
                  topRatio = 前 ${TOP_ROWS} 行不同取值数 / min(${TOP_ROWS}, 全部不同取值数) < ${TOP_DENSE_RATIO}
                  —— 中性词，只说「前 ${TOP_ROWS} 名有重复取值」，**不报警**。
                  注意：**这不一定是缺陷** —— 小样本下不同会话的原始值可能本来就相同，
                  任何精度都分不开。要判断「是取整压平还是本来就一样」，需要看未取整的原始值，
                  而本脚本只读 /sessions（已取整），拿不到。所以 dense 只作参考，不报警。
  ok（topVerdict） topRatio >= ${TOP_DENSE_RATIO}：前 ${TOP_ROWS} 行至少 ${Math.ceil(TOP_ROWS * TOP_DENSE_RATIO)} 个不同取值
  n/a（topVerdict）有值样本 < ${TOP_ROWS} 个，判不了（topRatio 为 null）
                  为什么要除 cap 而不是固定 ${TOP_ROWS}：pressure 全库只有 9 个取值，9/9 = 100% 是满分。

  —— 前 20 名重叠（dup）的**机制细分**（仍不替换 verdict）：

  相邻同值        tieRate = 该键按自身排序的前 ${OVERLAP_ROWS} 行里，相邻两行值相同的次数 / ${OVERLAP_ROWS - 1}
                  （整列都是 null → null，不是 1.0）

  dupTie          判 dup 且**两边** tieRate 都 >= ${TIE_HIGH_SHARE}：两个键在多数会话上取同一个值，
                  前 ${OVERLAP_ROWS} 名是被**同一条次级排序**排出来的（相等值下按 mtime 降序）。
                  它们量的是不同的事，「删任何一个都不对」；真正的问题是「这个键在多数会话上没有信息」，
                  处方是**提覆盖率 / 换判据**。
  dupValue        判 dup 但不是 dupTie：值本身同序，两个键确实在量同一件事，处方是**合并或删一个**。

  为什么必须分开：两条路径都判 dup，但给人的下一步动作相反。实测 compactions / pressure 的
  tieRate 都是 0.5789（96% 的会话是 0），而 burn 0.3684、records / toolCalls 0.0526 ——
  阈值 ${TIE_HIGH_SHARE} 落在 0.3684 ~ 0.5789 这个空档里（详见 TIE_HIGH_SHARE 注释）。
  tieRate 只看前 ${OVERLAP_ROWS} 行；--skip-overlap 时不发那 20 次请求，tieRate / dupKind 一律为 null。

被普查的 ${SORT_KEYS.length} 个键：
  ${SORT_KEYS.join(' ')}

退出码：0 = 通过；1 = self-test 有断言失败；2 = 参数错误 / 没有可分析的样本（测不了）
`)
}

function parseArgs(argv) {
  const options = {
    limit: DEFAULT_LIMIT,
    json: false,
    selfTest: false,
    help: false,
    skipOverlap: false,
    /* 分半信度模式（--reliability）：只测「这个键自己两半对不对得上」，与另外三道判据无关，
     * 所以默认关闭 —— 不加这个参数时本脚本的输出与历史逐字节一致。 */
    reliability: false,
    lensGiven: false,
    /* 默认仍是单口径 window：不加 --lens 时输出与历史逐字一致（既有断言与历次普查数字的
     * 可比性靠这一条 —— 默认口径一改，以前每一次 collinear 结论都得重读）。 */
    lens: LENS_WINDOW,
    lensBudgetMs: FULL_LENS_BUDGET_MS,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') { options.json = true; continue }
    if (arg === '--self-test') { options.selfTest = true; continue }
    if (arg === '--help' || arg === '-h') { options.help = true; continue }
    if (arg === '--skip-overlap') { options.skipOverlap = true; continue }
    if (arg === '--reliability') { options.reliability = true; continue }
    if (arg === '--lens') {
      options.lensGiven = true;
      const raw = argv[i + 1]
      if (raw === 'both') options.lens = 'both'
      else if (raw === LENS_WINDOW || raw === LENS_FULL) options.lens = raw
      else return { error: '--lens 只认 window / full / both（拿到 ' + JSON.stringify(raw) + '）' }
      i += 1
      continue
    }
    if (arg === '--lens-budget-ms') {
      const raw = argv[i + 1]
      const value = Number(raw)
      if (raw === undefined || !Number.isInteger(value) || value <= 0) {
        return { error: '--lens-budget-ms 需要一个正整数毫秒（拿到 ' + JSON.stringify(raw) + '）' }
      }
      options.lensBudgetMs = value
      i += 1
      continue
    }
    if (arg === '--limit') {
      const raw = argv[i + 1]
      const value = Number(raw)
      /* 严格校验：--limit 缺值 / 0 / 负数 / 小数 / 非数字一律 exit 2。
       * limit 直接决定样本数，静默回落到默认值会让「我明明传了 50」变成 200 个样本。 */
      if (raw === undefined || !Number.isInteger(value) || value <= 0) {
        return { error: '--limit 需要一个正整数（拿到 ' + JSON.stringify(raw) + '）' }
      }
      /* 普查口径：与 Host 的 SESSIONS_LIMIT 一致，封顶 DEFAULT_LIMIT。
       * --reliability 例外：信度是**测量**，稀疏键（readLinesMed / toolEvenness / shellFailRate）
       * 只有几十个会话两半都有观测，200 个样本凑不够 30 对就判不了 —— 那时允许往上抬。
       * 这里只记原值，封不封顶在循环结束后按 options.reliability 决定（参数顺序不影响语义）。 */
      options.limitRaw = value
      options.limit = options.reliability ? value : Math.min(value, DEFAULT_LIMIT)
      i += 1
      continue
    }
    return { error: '未知参数：' + arg }
  }
  /* --reliability 测的是「这个键自己两半对不对得上」，与「数了谁」无关：它固定按生产窗口样本
   * （--limit）测，不切口径。同时传 --lens 是有歧义的（读者会以为表里两个口径各一个数），
   * 所以直接拒绝，而不是静默忽略一个用户明确写出来的参数。 */
  /* 参数顺序不该改语义：--limit 写在 --reliability 前面时，上面按当时的 reliability 值封了顶。
   * 结束时统一重算一次（没给 --limit 就没有 limitRaw，保持默认）。 */
  if (options.limitRaw !== undefined) {
    options.limit = options.reliability ? options.limitRaw : Math.min(options.limitRaw, DEFAULT_LIMIT)
  }
  if (options.reliability && options.lensGiven) {
    return { error: '--reliability 与 --lens 不能同时用：分半信度固定按生产窗口（--limit）样本测，没有逐口径版本' }
  }
  return { options }
}

/* ---------- 主流程 ---------- */

async function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.error) {
    console.error(parsed.error)
    console.error('用 --help 看用法。')
    process.exit(2)
  }
  const options = parsed.options
  if (options.help) {
    usage()
    process.exit(0)
  }
  if (options.selfTest) {
    process.exit(runSelfTest() ? 0 : 1)
  }
  /* 分半信度是**独立的一次测量**（读会话文件、写临时 .jsonl），与下面的普查/双口径互不影响：
   * 不走那两条路径，也就不可能改变它们任何一行的输出。 */
  if (options.reliability) {
    let survey
    try {
      survey = await reliabilitySurvey(options)
    } catch (error) {
      console.error('分半信度测不了：' + (error instanceof Error ? error.message : String(error)))
      process.exit(2)
    }
    if (options.json) {
      console.log(JSON.stringify(reliabilityPayload(survey), null, 2))
      process.exit(0)
    }
    printReliability(survey)
    process.exit(0)
  }

  const dual = options.lens === 'both'
  const lensOrder = dual ? [...LENS_NAMES] : [options.lens]
  /* 顺序固定 window → full：先按**默认环境**拿生产窗口（--limit），再临时抬变量拿全量。
   * 反过来的话窗口口径会吃到抬高的窗口 —— 那就不是「用户在界面上看到的样本」了。 */
  const perLens = new Map()
  for (const lens of lensOrder) {
    const one = await fetchLens(lens, options)
    if (one.samples.length === 0) {
      console.error('没有可分析的样本（口径 ' + lens + '）：/git-tree/sessions 返回 0 条（root=' + one.root +
        '）。这是「测不了」，不是通过。')
      process.exit(2)
    }
    const { sampleSize, rows } = analyze(one.samples, SORT_KEYS, dual)
    perLens.set(lens, { lens, fetched: one, sampleSize, rows })
  }
  const primary = perLens.get(lensOrder[0])
  const fetched = primary.fetched
  const sampleSize = primary.sampleSize
  const rows = dual ? mergeLensRows(primary.rows, perLens) : primary.rows
  const ordered = orderRows(rows)

  /* 前 N 名重叠：需要按每个键各排一次（20 次 GET），拿前 OVERLAP_ROWS 个 id。
   * 这条判据量的是「用户切换排序键时看到的是不是同一份列表」，rho 量不到这件事。
   * --skip-overlap 可以跳过（慢启动场景）。 */
  let overlaps = null
  /* 全量口径跑重叠判据要对每个键各扫一次全量（20 × 约 60s），不可行 —— 自动跳过并明说，
   * 不假装算过（tieRate / dupKind 为 null 本来就表示「没算」，不是「没重叠」）。 */
  const overlapSkippedForFull = primary.lens === LENS_FULL
  if (overlapSkippedForFull) {
    console.error('警告：全量口径下跳过「前 20 名重叠」判据（每个键一次全量扫盘不可行）。tieRate / dupKind 记为 n/a。')
  }
  if (!options.skipOverlap && !overlapSkippedForFull) {
    const tops = new Map()
    /* 值序列与 tops **同序**（都按该键降序取前 OVERLAP_ROWS 行）：
     * tieRate 量的正是「用户在这个排序键下看到的前 20 行里相邻两行同不同值」。 */
    const seriesOf = new Map()
    const want = Math.max(OVERLAP_ROWS, options.limit)
    for (const key of SORT_KEYS) {
      /* 重叠判据只看主口径（window）：它量的是「用户切排序键时看到的前 20 行」，
       * 而用户看到的就是生产窗口 —— 全量前 20 名不是用户看到的列表。 */
      const one = await fetchLens(primary.lens, options, key, want)
      const head = one.samples.slice(0, OVERLAP_ROWS)
      tops.set(key, head.map((s) => String(s.id)))
      seriesOf.set(key, head.map((s) => numeric(s[key])))
    }
    const matrix = overlapMatrix(tops, SORT_KEYS, OVERLAP_ROWS, seriesOf)
    overlaps = SORT_KEYS.map((key) => ({ key, ...matrix.get(key) }))
    for (const row of ordered) {
      const o = matrix.get(row.key)
      row.topOverlap = o.count
      row.topOverlapWith = o.with
      row.topOverlapRatio = o.ratio
      row.overlapVerdict = o.verdict
      row.tieRate = o.tieRate
      row.dupKind = o.dupKind
    }
  }

  const summary = summarize(ordered, overlaps)
  /* 双口径才改写 redundant / 追加逐口径分布：**默认单口径的输出与历史逐字节一致**，
   * 所以这些字段只在 dual 分支里出现（printTable 与 JSON 也只在 dual 时读它们）。 */
  if (dual) {
    const mergedRed = mergeLensRedundant(perLens, ordered)
    summary.redundant = mergedRed.redundant
    summary.redundantCriteria = mergedRed.criteria
    summary.redundantOneSided = mergedRed.oneSided
    summary.redundantRule = mergedRed.rule
    summary.redundantLine = mergedRed.line
    summary.redundantOneSidedLine = mergedRed.oneSidedLine
    summary.lensLines = lensVerdictCounts(perLens)
  }
  const meta = {
    sampleSize,
    root: fetched.root,
    total: fetched.total,
    scanned: fetched.scanned,
    partial: fetched.partial,
    truncated: fetched.truncated,
    summary,
    /* 下面三项只在双口径时有内容；单口径下 printTable 不会打印它们、JSON 也不会带上，
     * 所以默认输出与历史逐字一致。 */
    dual,
    primaryLens: primary.lens,
    lenses: [...perLens.values()].map((entry) => ({
      lens: entry.lens,
      sampleSize: entry.sampleSize,
      root: entry.fetched.root,
      total: entry.fetched.total,
      scanned: entry.fetched.scanned,
      partial: entry.fetched.partial,
      truncated: entry.fetched.truncated,
    })),
  }

  if (options.json) {
    const payload = {
      ok: true,
      generatedAt: new Date().toISOString(),
      sample: {
        sessions: sampleSize,
        root: fetched.root,
        total: fetched.total,
        scanned: fetched.scanned,
        partial: fetched.partial,
        truncated: fetched.truncated,
      },
      criteria: {
        degenerateModeShare: DEGENERATE_MODE_SHARE,
        degenerateMinDistinct: DEGENERATE_MIN_DISTINCT,
        scaleCollapseNextRatio: SCALE_COLLAPSE_NEXT_RATIO,
        adjacencyRule: 'count(M+1)/count(M)；M 必须是整数，否则 nextValueCount / nextRatio 为 null（n/a）',
        lowCoverage: LOW_COVERAGE,
        collinearMaxRho: COLLINEAR_MAX_RHO,
        priority: VERDICT_ORDER,
        topRows: TOP_ROWS,
        topDenseRatio: TOP_DENSE_RATIO,
        topRule: 'topDistinct = 按该键降序前 ' + TOP_ROWS + ' 行的不同取值数；topCap = min(' + TOP_ROWS +
          ', 全部不同取值数)；topRatio = topDistinct/topCap；topRatio < ' + TOP_DENSE_RATIO +
          ' = dense（中性观察，不是缺陷；独立维度，不替换 verdict，不进 redundant 并集）；有值样本 < ' +
          TOP_ROWS + ' 个时 topVerdict = n/a。每个键另带 topWhy（一句话说明这个判定怎么来的）',
        overlapRows: OVERLAP_ROWS,
        overlapDupRatio: OVERLAP_DUP_RATIO,
        tieHighShare: TIE_HIGH_SHARE,
        tieRule: 'tieRate = 按该键降序前 ' + OVERLAP_ROWS + ' 行里相邻两行值相同的次数 / ' +
          (OVERLAP_ROWS - 1) + '（整列都是 null → null，不是 1.0）。dupKind 只在 verdict = dup 时有值：' +
          '两边 tieRate 都 >= ' + TIE_HIGH_SHARE + ' → dupTie（靠同一条次级排序），否则 dupValue（值本身同序）；' +
          '未跑 overlap（--skip-overlap）或没传值序列时 tieRate / dupKind 均为 null',
      },
      keys: ordered,
      summary,
      warning: sampleSize < SMALL_SAMPLE
        ? '样本只有 ' + sampleSize + ' 个（< ' + SMALL_SAMPLE + '）：秩相关在小样本上几乎必然接近 ±1，collinear 会成片误报，只当探针'
        : null,
    }
    if (dual) {
      /* 双口径的额外字段**只在这里**出现：单口径的历史 JSON 字段集合一个都不加，
       * 免得把 key 集合当契约的解析方突然看到新键。 */
      payload.lens = {
        mode: 'both',
        primary: primary.lens,
        budgetMs: options.lensBudgetMs,
        collinearRule: '任一 / 两个口径 max|rho| > ' + COLLINEAR_MAX_RHO + ' 即 collinear（取最保守，不误杀）',
        /* redundant 的合并规则与 collinear **不同**（逐条判据）：共线任一即算，覆盖与刻度要两个口径
         * 都成立 —— 理由见 mergeLensRedundant 的文档注释，这里给出机器可读的那份。 */
        redundantRule: meta.summary.redundantRule,
        redundantCriteria: meta.summary.redundantCriteria,
        redundantOneSided: meta.summary.redundantOneSided,
        lensLines: meta.summary.lensLines,
        items: meta.lenses,
      }
      payload.criteria.collinearRule = payload.lens.collinearRule
    }
    console.log(JSON.stringify(payload, null, 2))
    process.exit(0)
  }

  printTable(ordered, meta)
  process.exit(0)
}

try {
  await main()
} catch (error) {
  console.error('普查失败：' + (error instanceof Error ? error.message : String(error)))
  process.exit(2)
}
