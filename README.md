# sampleproof

**你的 trace 采样器把指标弄坏了多少 —— 以及哪些已经修不回来了。**

零依赖 · 离线 · 只判参数，不接你的后端。

```bash
$ node bin/sampleproof.mjs check examples/fixtures/pipeline-tail.json examples/fixtures/metrics.json \
    --population examples/fixtures/population.json

sampleproof 0.1.0 — 采样后的指标还能不能信

管线   tail-keeps-errors-and-slow（head 0.5 → tail 2+1）
总体   traces=200000 p50=120ms p95=732.8ms σ=1.1 错误率=1.200% attrs=[tenant]
采样   假定速率 0.0500 · 平均 π 0.0607 · π 恒定=否 · 轨迹完整=是
模拟   48,000 条轨迹（保留 2,933）· seed=20261213

指标                判定     规则          真实值   看板值   偏差    噪声  修正
──────────────────  ───────  ───────────  ───────  ───────  ─────  ──────  ────────────
request_count       BIASED   SP003,SP002  200,000  244,417  1.22×   ±2.1%  逐条 HT 加权
error_count         BIASED   SP003,SP002    2,400   23,000  9.58×  ±54.3%  逐条 HT 加权
error_rate          BIASED   SP006          1.20%    9.42%  7.85×  ±42.3%  无标量修正
avg_latency_ms      BIASED   SP004          219.8    349.5  1.59×   ±3.7%  逐条 HT 加权
p95_latency_ms      BIASED   SP005          732.8   1408.9  1.92×   ±5.0%  逐条 HT 加权
tenant_cardinality  UNKNOWN  SP007              3        3      —       —  无需修正

为什么
  request_count  [SP003,SP002] 计数/求和在取值相关采样下有偏
    逐条 HT 加权得到 201,917（1.01×）—— 这是正确修法
  error_count  [SP003,SP002] 计数/求和在取值相关采样下有偏
    逐条 HT 加权得到 2,300（0.96×）—— 这是正确修法
  error_rate  [SP006] 比率有偏，标量修正无效
    逐条 HT 加权得到 1.15%（0.96×）—— 这是正确修法
    · 选择集内 π 不是二段常数，没有标量修正；只能逐条 HT 加权
  avg_latency_ms  [SP004] 均值在取值相关采样下有偏
    逐条 HT 加权得到 222.3（1.01×）—— 这是正确修法
  p95_latency_ms  [SP005] 分位数在取值相关采样下有偏
    方向可证：π 随取值 单调不减 ⇒ 分位数只会偏高
    逐条 HT 加权得到 734.9（1.00×）—— 这是正确修法
    保留样本上算出的分位数（2,933 个样本）近似 95% 区间 [1357.0, 1555.4] —— 这是「这个观测值本身有多不稳」，不是真值的区间
    · 真值 732.77ms，观测极限 1436.96ms（durationMs）
    · p99 真值 1550.72ms（总体模型）
  tenant_cardinality  [SP007] 去重计数不可辨识
    · 去重计数在抽样下不可辨识：只能给出「观测值 ≤ 真值」的单侧界

结论   有偏 · exact 0 / consistent 0 / biased 5 / unknown 1 · 退出码 1
```
<!-- exit: 1 -->
<!-- exact -->


同一份数据的真实错误率是 **1.20%**，看板上是 **9.42%** —— 7.85 倍。
而 `avg_latency_ms` 只偏 1.59 倍。**不同指标的偏差不是同一个数，所以「乘以某个系数」这种修法不可能对。**

## 它解决什么问题

tail sampling 的保留策略与指标取值相关（保错误、保慢请求、保特定租户）。
一旦相关，看板上的数字就不再收敛到总体真值，而**收敛到 π 加权后的那个值**。

这不是理论担忧。OTel Collector 的 tail sampling 配置文档明确警告过，
社区里也有实测：某生产环境启用 tail sampling 后，post-sampler 的错误率是 **11.1%**，真值是 **1.2%**（9.3 倍）。

问题是：**这个偏差对不同指标方向不同、幅度不同，而且「除以采样率」这种常见修法在比率上会错得离谱。**

## 它做什么 / 不做什么

| 做 | 不做 |
|---|---|
| 给一条采样管线 + 指标清单 + 总体模型，判每个指标还能不能代表真实值 | 不实现采样器（这是 OTel Collector / 各种 agent 的事） |
| 给出偏差因子、修正形式（HT / Möbius / 无标量修正）、分位数的偏差方向证明 | 不接你的后端、不拉你的数据 |
| 修不了就明说不可辨识（退出码 3），不落进「没问题」 | 不猜总体：p50 / p95 / 错误率要你给，或者用 `fit` 反推 |
| 同 seed 逐字节可复现 | 不做实时监控 |

## 安装

零运行时依赖，只需要 Node ≥ 22。

```bash
git clone https://github.com/LanYangYangCN/sampleproof.git
cd sampleproof
node bin/sampleproof.mjs version
```
<!-- skip: 需要网络；版本输出由下面这条本地命令真验 -->

```bash
node bin/sampleproof.mjs version
```
<!-- exit: 0 -->
<!-- out: 0.1.0 -->

也可以直接 `npm link` 之后用 `sampleproof`。

## 快速开始

### 1. 一条均匀采样管线：一切正常，除了去重计数

```bash
node bin/sampleproof.mjs check examples/fixtures/pipeline-uniform.json examples/fixtures/metrics.json \
  --population examples/fixtures/population.json
```
<!-- exit: 3 -->
<!-- out: 结论   证据不足 · exact 4 / consistent 1 / biased 0 / unknown 1 · 退出码 3 -->

5 个指标可用，1 个不可辨识 —— 去重计数在抽样下只能给单侧界，所以退出码是 3 而不是 0。

### 2. 一条 tail 采样管线：五个指标全偏

```bash
node bin/sampleproof.mjs check examples/fixtures/pipeline-tail.json examples/fixtures/metrics.json \
  --population examples/fixtures/population.json
```
<!-- exit: 1 -->
<!-- out: 结论   有偏 · exact 0 / consistent 0 / biased 5 / unknown 1 · 退出码 1 -->

### 2b. 真实世界的反模式：既保错误、又保慢请求

```bash
node bin/sampleproof.mjs check examples/fixtures/pipeline-otel.json examples/fixtures/metrics.json \
  --population examples/fixtures/population.json
```
<!-- exit: 1 -->
<!-- out: error_count         BIASED   SP003,SP002    2,400   24,417  10.17×  ±44.9%  逐条 HT 加权 -->

这是 OTel Collector tail sampling 最常见的配置写法：`status_code = ERROR` 保 100%，`latency > 1s` 保 100%，
其余 10%。两个策略叠加后错误计数偏 **10.17 倍**，均值偏 2.12 倍，分位数偏 2.43 倍 ——
三个指标的偏差因子互不相同，所以任何「统一乘一个系数」的修法都只能修对一个。

### 3. 同一管线，改用逐条 HT 加权：全部恢复

```bash
node bin/sampleproof.mjs check examples/fixtures/pipeline-errors-only.json examples/fixtures/metrics-ht.json \
  --population examples/fixtures/population.json
```
<!-- exit: 0 -->
<!-- out: 结论   可用 · exact 2 / consistent 3 / biased 0 / unknown 0 · 退出码 0 -->

管线没变（还是 tail 只保错误），变的是**指标声明了自己会用 HT 加权**。工具于是拿 HT 的观测去互证，
判定从「有偏」变成「一致」。这就是「修法有效」的机器可验版本。

### 4. span 级采样：诚实弃权

```bash
node bin/sampleproof.mjs check examples/fixtures/pipeline-span.json examples/fixtures/metrics.json \
  --population examples/fixtures/population.json
```
<!-- exit: 3 -->
<!-- out: 模拟   未运行（span 级采样：v0.1 不建模 span 数分布，数字列一律留空）· seed=20261213 -->

span 级采样下「一条轨迹是否完整」取决于它有几个 span。v0.1 不建模这个分布，
所以不输出任何数字 —— 而不是输出一批「忽略 span 阶段」算出来的假数。

### 5. 看采样链的每一阶段

```bash
node bin/sampleproof.mjs explain examples/fixtures/pipeline-tail.json --population examples/fixtures/population.json
```
<!-- exit: 0 -->
<!-- out: 假定速率 0.050000 · 总体平均 π 0.060727 · 相对差 -17.66% -->

看板乘的是 0.05，真实的平均保留率是 0.0607 —— 差 17.66%。这个差本身就是 `request_count` 偏差的一部分。

### 6. 看分层：每一层的权重、π 与贡献

```bash
node bin/sampleproof.mjs strata examples/fixtures/pipeline-tail.json --population examples/fixtures/population.json --limit 5
```
<!-- exit: 0 -->
<!-- out: 共 5 层 · 平均 π 0.060727 · 假定速率 0.050000 -->

### 7. 从看板上仅有的两个数反推总体

```bash
node bin/sampleproof.mjs fit --p50 120 --p95 900 --error-rate 0.012
```
<!-- exit: 0 -->
<!-- out: "sigma": 1.224974 -->

`fit` 输出的就是 `population.json` 的格式，可以直接喂给 `check --population`。

### 8. 规则表

```bash
node bin/sampleproof.mjs rules
```
<!-- exit: 0 -->
<!-- out: sampleproof — 规则表（13 条） -->

### 9. 五种管线并排对比

```bash
node examples/demo.mjs
```
<!-- exit: 0 -->
<!-- out: 结论：判定完全由「π 是否与指标取值相关」决定，与采样率高低无关。 -->

## 判定枚举

四个值，`unknown` 必须在场 —— 不可辨识不等于「没问题」。

| 判定 | 含义 | 退出码 |
|---|---|---|
| `exact` | 样本量趋于无穷时收敛到真值，且没有有限样本误差以外的偏差 | 0 |
| `consistent` | 收敛到真值，但估计量本身有不可消除的有限样本误差（分位数） | 0 |
| `biased` | 收敛到某个**不等于真值**的数；报告给出偏差因子与修法 | 1 |
| `unknown` | 判不了：不可辨识、或三层互证不一致、或轨迹不完整 | 3 |

## 规则表

`scripts/check-rules-sync.mjs` 把这张表与 `src/verdict.mjs` 的 `RULES` 双向对账，一条不一致就红。

| 规则 | 级别 | 标题 | 含义 |
|---|---|---|---|
| SP001 | info | 均匀采样：全局速率修正有效 | π 在总体上恒定，计数/求和乘 1/π 无偏 |
| SP002 | warn | 假定速率与平均采样概率不一致 | 看板乘的那个数不是总体的平均保留率 |
| SP003 | error | 计数/求和在取值相关采样下有偏 | 必须逐条 HT 加权，不能除一个全局速率 |
| SP004 | error | 均值在取值相关采样下有偏 | 样本均值收敛到 π 加权均值，不是总体均值 |
| SP005 | error | 分位数在取值相关采样下有偏 | 方向由 π 的单调性决定，幅度给出极限值 |
| SP006 | error | 比率有偏，标量修正无效 | 二段结构可用 Möbius 反演；否则只能逐条加权 |
| SP007 | warn | 去重计数不可辨识 | 抽样只会漏掉稀有值，只有单侧界 |
| SP008 | error | span 级采样破坏轨迹完整性 | 轨迹级指标要求整条轨迹的 span 齐全 |
| SP009 | info | 比率对常数采样率免疫 | 这正是「错误率看起来总是对的」的原因 |
| SP010 | info | 分位数一致但有有限样本误差 | 给出次序统计量的近似置信区间 |
| SP011 | error | 两层证据矛盾，弃权 | 代数极限与模拟观测不一致，不给结论 |
| SP012 | warn | 空输入不是通过 | 没有指标或总体为空时退出码 3 |
| SP013 | info | 逐条 HT 加权后无偏 | 这是正确修法：按每条命中的策略权重加权 |

## 为什么「除以采样率」不够

错误率的例子。设总体错误率 `p`，tail 策略对错误轨迹保留 `k_num = 1`、对其余保留 `k_rest = 0.1`。
看板上看到的比率是：

```
r = p·k_num / (p·k_num + (1-p)·k_rest)
```

代入 `p = 0.012`：`r = 0.012 / (0.012 + 0.0988) = 0.1083`，看起来像 10.8%。

- 有人会想「那就除以采样率」：`0.1083 / 0.1 = 1.083` → **108%**，真值是 **1.2%**，差 90 倍。
- 正确的做法是反演：`p = r·k_rest / (k_num + r·(k_rest − k_num)) = 0.01083 / 0.90253 = 0.012` ✓

关键点：**修正量随观测值变化**，所以任何标量因子都不可能对。这就是 `SP006` 与
「无标量修正」这个结论的来源。工具对每个比率指标检查选择集内的 π 是否恰好两段常数：
是，就给 Möbius 公式；不是，就明说只能逐条 HT 加权。

分位数同理，但更麻烦 —— 没有闭式反演。工具能做的两件事：

1. **证明方向**：若 π 随取值单调不减（保留慢请求），则分位数只会**偏高**，不会偏低。
2. **给出极限值**：在 π 加权的条件 CDF 上取分位数，就是「看板会收敛到哪」。

`p95` 在示例里真值 732.8ms、看板 1408.9ms（1.92×），方向与幅度都能对上。

## 输出与集成

`--json` 给 CI 消费。字段与文本报告一一对应，`exitCode` 与进程退出码一致：

```bash
node bin/sampleproof.mjs check examples/fixtures/pipeline-tail.json examples/fixtures/metrics.json \
  --population examples/fixtures/population.json --json > /tmp/sp.json
node -e "const r=require('/tmp/sp.json'); console.log(r.headline, r.summary.counts, r.exitCode)"
```
<!-- exit: 0 -->
<!-- out: 有偏 { exact: 0, consistent: 0, biased: 5, unknown: 1 } 1 -->

门禁用法：

```bash
# 只关心「确证有偏」，不可辨识不阻断
node bin/sampleproof.mjs check <pipeline.json> <metrics.json> --population <pop.json> --fail-on biased

# 只报告，不阻断（CI 里先看数据）
node bin/sampleproof.mjs check <pipeline.json> <metrics.json> --population <pop.json> --fail-on none
```
<!-- skip: 片段示例，参数是占位符，不可直接执行 -->

## 设计约束

这些不是「尽量」，是**被断言锁住**的（`test/layers.test.mjs`）：

- **零依赖**：`src/` 下除 `cli.mjs` 外没有文件 import `node:*`，也没有任何第三方包。
- **分层单向**：13 个模块分 8 层，依赖只从上层指向下层，同层不互相依赖。
- **不用 `process.exit()`**：只用 `process.exitCode`，否则管道场景会丢 stdout。
- **确定性**：同 seed 输出逐字节一致；`scripts/stress.mjs` 用 4 并发 × 3 轮核对 SHA-256。
- **判定层是纯函数**：`verdict.mjs` 只吃结果结构，不 import 上下层 —— 这样 SP011 可被直接测到。

## 验证

五道门，全部可以自己跑：

```bash
npm test            # 200 个用例
npm run sync        # README 规则表 ↔ RULES 双向对账
npm run check:readme # 本文件里每条命令真跑，输出逐字节比对
npm run mutate      # 14 条变异，每条都必须被预期的用例抓住
npm run stress      # 4 并发 × 3 轮 + 5 份 spec × 3 轮 SHA-256 一致
```
<!-- skip: check:readme 不能在自己的门禁里再跑一遍自己 -->

## 参考与差异化

竞品核实（读正文，不只读标题）：

| 项目 | 是什么 | 有没有在判「采样后指标还可不可信」 |
|---|---|---|
| `OpenGateAdmin/tail-sampling-slo-bias-2026` | 一次真实 OTel Collector 的实测报告（post-sampler 11.1% vs 真值 1.2%） | 否。关键词 `horvitz` / `thompson` / `identifiab` / `unbiased` / `correction` / `estimator` / `quantile` 全部 0 命中 |
| `Trysac/u236-trace-sampling-policy` | 纯 Python 采样策略库 | 否。同样 0 命中 |
| GitHub `tail sampling in:name` 的 38 个仓 | 全部是**采样器实现**（keep 规则、buffer、late-span 决策） | 否。没有一个是「审计采样器把指标弄坏了多少」 |

**差异化定位：别人做采样器，我们判采样器。** 有真实外部实测佐证这个问题存在（9.3 倍），
但没有工具化、可复现的判定。sampleproof 就是那把尺子。

## 许可

MIT。见 `LICENSE`。
