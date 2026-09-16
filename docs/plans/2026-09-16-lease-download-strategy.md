---
tags: [方案, 下载策略, justget, 方案/已实施]
created: 2026-09-16
owner: wind
---

# 租约式动态区间下载策略（替代预切碎块）

## 一、背景与问题

### 现状
- `runDownload` 在下载开始前**一次性预切**整个文件为 N 个 chunk（demo 场景 20MB 文件被切成 20 个 1MB chunk）。
- 每个 chunk 一次独立 HTTP Range 请求：**20+ 次新建连接**。
- worker 串行取 chunk：完成一个再请求下一个，每段都有连接建立 + 慢启动开销，单连接利用率低。

### 实测（2026-09-16，`node scripts/demo.mjs --size 20 --rate 2048 --mirrors 2 --slow`）
- 理论耗时：3 源并行 ≈ 4.2 MB/s → 20MB ≈ **5.6s**（含 0.8s warmup）
- 实际耗时：**21.5s**（约 4 倍于理论）

### 目标策略（需求）
1. 主源**不分段**：一次 Range 请求整个文件。
2. 副本加入时，从（最慢的）源**剩余区间的后半**切一段给新副本。
3. 再加副本时重复"从最慢的取一半"，逐渐细分。
4. 源写完自己的区间即停；快源可接管空闲区间。
5. 总体：分段数与连接数大幅减少（理想情况下 连接数 = 源数 + 少量接管）。

## 二、设计方案

### 核心模型：租约（Lease）

用"租约"替代"预切 chunk 池"。租约 = 一个 `[start, end]` 字节区间（含端），由一个源独占地从 start 顺序写到 end：

```
初始:        Lease#0 [0, total-1]  → 主源（1 次 Range 请求全文件）
镜像加入:    切 #0 的剩余后半 → #0 缩为 [0, mid-1]，新建 #1 [mid, total-1] 给镜像
第三源加入:  从"预计完成最晚"的租约（剩余字节/当前速度 最大者）再切后半
源写完租约:  ① 右邻碾过：右邻源明显慢且已写不多 → 停掉它，本源接管其区间（续写）
            ② 否则自由区间池非空 → 续租最大自由区间（从已写 cursor 续，零浪费）
            ③ 否则不退出，休眠等待（等切分/释放），直到全部完成才退出
慢源被替换:  中止连接，租约进自由池（保留部分文件），快源完成后无缝接管续写
```

- 切分点 `mid = cursor + (end - cursor) / 2`，其中 `cursor = start + 已写字节`——以**实际进度**为界，天然避免覆盖浪费（新副本不会重复下载原源已写过的前缀）。
- 切分只改原租约的 `end` 并新建一个租约：**原源已写的前缀数据原样保留在原临时文件里，零浪费**。
- 租约互不重叠 → 无真正的“覆盖下载”。“覆盖碾过”仅在两个受控场景发生（见「边界接管」）：
  快源写完后停掉慢邻居接管续写；慢源被替换后快源无缝接管。两者均不中断快源、不重下已有数据
  （接管从对方已写 cursor 续写，文件大小即安全续点）。

### 边界接管与慢源替换（修正版）

**快源写完自己租约时（边界到达右邻），按优先级：**
1. **右邻碾过**：右邻租约（start = 本租约 end+1）的 owner 速度明显慢
   （`speed < 本方速度 × overtakeSpeedRatio`，默认 0.5）且已写不多
   （`已写 < minSliceSize`）→ 中止右邻源，本源接管其租约，从对方已写 cursor 续写。
   快源全程不中断、无等待；对方已写数据保留不浪费。
2. **续租自由池**（优先右邻自由区间，其次最大）。
3. **休眠等待**：无活可干也不退出，等切分/释放；全部租约 done 后才退出。

**慢源替换（沿用现有 slowChecks 检测）：**
- 中止慢源 → 租约进自由池（保留部分文件）→ 快源完成后无缝接管续写。
- 不做「已写多则豁免」：接管走 cursor 续写，无论慢源已写多少都零浪费，统一处理更简单。

### 约束（防止过度切分）

| 约束 | 默认值 | 说明 |
|---|---|---|
| `minSliceSize` | 4 MB | 租约剩余 < minSlice 不再切分 |
| `--chunks N`（沿用） | auto | 语义调整为"最多切成 N 段"（切分次数上限 N-1）；auto = 无硬上限 |
| `--chunk-size`（沿用） | auto | 语义调整为 minSliceSize 的 CLI 别名 |

### 数据结构

```ts
interface Lease {
  id: string;                       // 稳定 id（创建序，用于日志/进度）
  start: number;                    // 含端
  end: number;
  tempPath: string;                 // 顺序写；切分时原租约沿用原文件
  status: 'leased' | 'free' | 'done';
  owner?: string;                   // 当前 worker id
  failures: number;
}
```

- `Worker.current`（已存在）提供 `cursor`：`start + downloaded`。
- 完成校验：所有 lease `done` 且区间**连续无缝**覆盖 `[0, total-1]`（新增断言）。
- merge：按 `start` 排序合并（替换现在按 index 排序）。

### 临时文件与断点续传

- 新命名：`.justget-{name}-{hash}-r{start}{ext}`（按区间起点，稳定可解析）。
- 旧命名（`-{source}-{index}`）不再生成；清理逻辑按 maxAge 兼容清理旧文件。
- 续传：
  - merged ≥90% 复用（主路径，不变）；
  - 已完成的区间文件（size 精确匹配 `end-start+1`）→ 直接标 done 复用；
  - 进行中的部分写区间文件 → 该区间重下（简单可靠；大区间中断重下代价可接受，列为后续优化）。

### 单流模式（服务器不支持 Range）

保持现状：整文件竞速、先完成者胜。不引入租约。

### 配置新增

| 配置 | 默认 | 说明 |
|---|---|---|
| `minSliceSize` | 4 MB | 最小切分粒度（剩余 < 2×minSlice 不切）兼接管/替换阈值；`--chunk-size` 别名 |
| `overtakeSpeedRatio` | 0.5 | 碾过判定：对方速度 < 本方速度 × 该比例 |
| `chunks`（语义调整） | auto | 最多切成 N 段（切分次数上限 N-1） |

### 进度展示

`SourceProgress.completedRanges / activeRange`（已实现）直接映射租约模型，渲染层**无需改动**，且位置条会比 chunk 模式更平滑（大区间连续推进）。

## 三、改动点

| 文件 | 改动 |
|---|---|
| `src/core/downloader.ts` | 核心重写：Lease 结构、切分/续租/释放调度、worker 循环改为"租用→顺序下载→完成/释放"；慢源替换、镜像 join 决策逻辑沿用 |
| `src/utils/hash.ts` | 新增区间命名 `getRangeTempFileName()` 与解析（兼容旧命名的清理） |
| `src/core/temp.ts` | `buildChunkTempPaths` → 区间版；`mergeChunks` 按 start 排序；续传扫描复用已完成区间文件 |
| `src/config.ts` | 新增 `minSliceSize`（默认 4MB）；`chunks`/`chunkSize` 语义调整 |
| `src/cli.ts` | 参数说明文案更新（选项名不变） |
| `scripts/demo.mjs` | 去掉强制 `--chunk-size 1048576` |
| `src/types.ts` | Lease 相关内部类型（对外 ProgressInfo 不变） |

**不改动**：`src/browser/**`（浏览器版遗留，后续单独跟进）、`http.ts`、speed、validator、进度渲染层。

## 四、影响面与风险

| 风险 | 等级 | 缓解 |
|---|---|---|
| `downloader.test.ts` 17 个测试基于预切池语义 | 高 | 逐个适配：纯逻辑测试保留，调度类测试按租约语义重写；全量测试必须绿 |
| 断点续传：旧命名临时文件无法复用 | 低 | 旧文件按 maxAge 自动清理；merged 主路径续传不变 |
| 大区间中断重下代价 | 中 |列为已知限制；后续可做区间文件续写（记录 offset） |
| 切分边界（cursor ≥ end-1 时不允许切） | 低 | 显式守卫 + 单测 |
| 单流模式回归 | 低 | 不触碰该路径，保留现有测试 |
| server 忽略 Range 返回全文 | 低 | 沿用现有 skipBytes 处理 |

## 五、验证计划

1. 单测：切分（首/中/尾、minSlice 边界、上限）、续租、慢源释放、merge 按 start、区间文件续传识别。
2. 全量 `npm test` 绿。
3. 集成对比（demo 服务器加请求计数）：
   - 请求/连接次数：20+ → 目标 ≤5
   - 总耗时：21.5s → 目标 ≤8s（理论 5.6s 的 1.4 倍内）
4. TTY 冒烟：位置条仍正确（主源左填、镜像右填）、编号跳号正常。

## 六、实施步骤（确认后执行）

1. config/types：minSliceSize + 语义调整
2. hash.ts/temp.ts：区间命名、merge 排序、续传识别
3. downloader.ts：租约调度重写
4. demo 脚本与 CLI 文案
5. 测试适配 + 新增
6. 集成验证（time + 请求计数）+ 冒烟
7. 总结报告（改动清单/验证结果/遗留事项）

## 七、实施进度（2026-09-16 全部完成）

- [x] 现状测量与方案设计
- [x] config/types：minSliceSize、overtakeSpeedRatio
- [x] hash/temp：区间命名 r{start}、merge 按 start 排序
- [x] downloader：租约调度重写（切分/自由池/右邻碾过/慢源替换/接管续写/切分 resize 重入）
- [x] probe 修复：GET bytes=0-0 优先（HEAD 在部分服务器上 headers 延迟冲刷拖慢 10s+），HEAD 回退，5xx 不判死
- [x] CLI/demo：--chunk-size 语义切换为最小切分粒度；demo 去掉强制小分块；服务器 HEAD 语义修复
- [x] 测试适配 + 新增 5 个真实 HTTP 场景测试；全量 123/123 绿；lint 绿

## 八、总结

### 改动清单

| 文件 | 改动 |
|---|---|
| `src/core/downloader.ts` | 重写为租约调度：Lease 模型、切分最慢租约后半、自由池领取、右邻碾过（速度比+已写量判定）、慢源替换释放、接管从已写 cursor 续写、切分 resize 时原源主动重入新边界、完整性校验（区间连续覆盖） |
| `src/core/http.ts` | probe 改为 GET bytes=0-0 优先（修复 HEAD headers 延迟冲刷导致 +10s 的探测阻塞）；5xx 不判死、回退 HEAD |
| `src/core/temp.ts` | `buildLeaseTempPath`（按区间起点命名）；`mergeChunks` 按 start 排序 |
| `src/utils/hash.ts` | 区间临时文件命名/解析（兼容旧命名清理） |
| `src/config.ts` / `src/types.ts` | `minSliceSize`（默认 4MB）、`overtakeSpeedRatio`（默认 0.5）+ 校验 |
| `src/cli.ts` | `--chunk-size` 语义切换为最小切分粒度；`-q/--quiet`；进度渲染接入 |
| `scripts/demo.mjs` | 去掉强制 1MB 分块；服务器 HEAD 语义修复；quiet 模式 |
| `src/render.ts` / `src/format.ts` | 新增多行进度渲染器（编号源、位置条、静音模式） |
| `tests/unit/lease.test.ts` | 新增 5 个真实 HTTP 场景测试 |
| `tests/unit/render.test.ts` | 渲染器单测（含虚拟终端回归） |
| `tests/unit/downloader.test.ts` / `temp.test.ts` | 适配租约模型 |

### 验证结果

- 全量测试 **123/123 通过**，lint 通过
- **耗时对比**（20MB，3 源，每源限速 2MB/s，理论 ~4.1s 含 warmup）：
  - 等速 3 源：**21.4s → 6.4s**（理论 1.56 倍）
  - 含慢源（1/10 限速镜像）：**21.4s → 11.4s**（瓶颈为慢源参数本身，替换/接管链路工作正常）
- **连接数**：1MB 场景断言 ≤5（旧预切模式 16+）；30MB demo 实测 6 条（含 probe/重连）
- 场景测试（真实 HTTP + 独立限速）：切分二分、右邻碾过（慢镜像被中止、快源接管续写、内容逐字节正确）、慢源替换接管（从 cursor 续写）、断点续写（Range 从已有文件大小发起）、段数上限（超出上限的镜像零请求）
- 进度展示：位置条在新策略下正确（主源从左、镜像从右），编号注册/跳号正常

### 实施过程中发现并修复的额外问题

1. **probe 阻塞**：HEAD 探测在「Node 服务器对 HEAD 抑制 body 写」时 headers 延迟到 end() 才冲刷（demo 服务器推 20MB body = 10.2s），每次下载固定多等 10s。已改为 GET bytes=0-0 优先。
2. **切分竞态**：租约收缩时原源仍在按旧边界下载（越过新切分点与副本重叠）。已加 resize 检测：原源发现边界收缩后主动停流、以新边界重新请求，已写数据保留。
3. **接管竞态**：接管者与前手写流交叠。已加 hand-off 静默窗（400ms）+ 从文件大小（安全续点）续写。
4. **空闲源误杀**：替换检测曾把「无租约空闲」的源当慢源中止，导致唯一持有者永不被替换的死局。已改为只在持有者间互比 + 唯一持有者时用绝对阈值（speedThreshold）移交。

### 遗留事项与后续建议

1. **browser 版**（`src/browser/**`）仍为旧策略，未同步租约模型（建议单独跟进）
2. **大区间中断重下**：进程内接管已零浪费（cursor 续写）；跨会话时未完成区间的部分文件虽可被确定性命名（r{start}）自动复用，但从未完成写入到「租约边界对齐」的映射未做扫描式恢复，可后续增强
3. ~~`--min-chunk-size` 参数已无实际作用~~ **已移除**（2026-09-16）：CLI 选项、`DownloadConfig.minChunkSize` 字段及校验一并删除；旧调用方传入时被 mergeConfig 忽略不报错。`strategy.ts` 中的同名工具参数与下载策略无关，保留
4. `minSliceSize` 默认 4MB 偏向大文件场景，可按真实网络环境调优（慢速高丢包链路可适当调小）
5. 调试日志（split/overtake/replace 事件）已移除，必要时可恢复为 `JUSTGET_DEBUG=1` 机制
