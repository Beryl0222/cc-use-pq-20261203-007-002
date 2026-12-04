# 货箱接续软分配算子

这套 TypeScript 算子用来试算到达批次和接续班次的分配，给出指定边际和代价下的货量估计、目标灵敏度及可回查制品。示例使用虚构批次，输出是连续货量估计。

## 运行

```sh
npm run build
npm start -- solve examples/transfer.json /tmp/transfer.json
npm start -- verify /tmp/transfer.json
npm start -- direction examples/transfer.json examples/direction.json /tmp/transfer-direction.json
npm test
npm run acceptance
```

输入有 `left`、`right`、`arcs`、`features`、`coefficients`、`temperature` 及算例名称。两侧同名编号可用，连接编号在算例内唯一，连接两端组合不重复。只在清单的边上分配。每边代价等于基础代价与特征点积之和；最小化运输代价与熵代价之和，输出记为正值的势以温度缩放。两侧边际按各自相对误差一同核对；小于一单位的边际使用绝对误差。非零输入量最少万分之一单位。结果依稳定编号排序，方向向量也按连接编号的升序。

先通过二部流找能满足边际的可行支撑。结构零与边际为零分别报告。样本中可能有结构零上的较低代价，较低的代价仍无法挪用其他必要的货量。过大的代价差可能让实际正支撑在浮点结果中下溢，此状态保留边际诊断，无法提供有保证的梯度。

`rules` 可提供 `sweeps`、`tolerance`、`visits`、`checkEvery`。一次双侧扫描计四遍数值边访问，包括计算各侧对数和的最大值与指数累加。一项边量核对计一遍。结构预检、报告汇总和参数校对无需占用此数值预算；一般规模受输入上限约束。`checkpoint RUN OUTPUT` 导出断点，请把生成的文件作为下一次 `solve` 的第四个参数，同时提供新运行选项。断点只属于完全相同的边际、允许连接、代价和温度。

## 分析与核对

- `compare` 比较两个已验算的分配制品。连接编号相同但两端变化时单列。
- `audit` 查看分量边际、结构零、数值预算及方向资格。`range` 接受 `{"arcs":["ax"]}`，返回逐条边在可行域的各自上下界。
- `direction` 比较成本方向解析结果、有限差分与转置内积。接收 `costDirection` 及可选的 `seed`、`step`、`solve`、`linear`。
- `adjoint` 接收 `seed` 及可选的 `solve`、`linear`，返回连接及特征方向。被约束抵消的公共特征方向为零。
- `fit` 接收 `observations` 数组，每项含 `arc`、`value`、`weight`，可同时指定系数界限、正则、步长和求解次数。断点可以继续迭代。更改观测或者代价基线后重新拟合。
- `observations` 和 `identify` 接收 `probes`，每条有 `name`、`arcs`、`measured`、`variance`。读数可以缺省成 `null`。共同边的读数在偏差报告中单列，辨识以给定有效观测额外报告局部雅可比的秩。
- `price` 对照不带熵的最小运输代价，核对温度变化的边量响应。`trace` 接受 `low`、`high`、`points`。
- `closures` 接收若干带名称的断边组，分别从相同的未执行计划重新求解。`frontier` 批量比较参数；`select` 对每组结果应用调用方的上下界后保留互不压倒的候选。
- `batch` 在一次可控预算下顺次处理多个独立算例。用 `npm start -- help` 查看所有参数。

## 双货类共用接续

`shared-*` 系列处理两个货类共用同一接续班次容量的联合分配。标记 `reserve` 的货类持有已确认保留运力（硬约束，只能在登记的 `services` 内兑现），另一货类只能使用前者尚未实际占用的共用容量。联合在同一张网络上求解，因此不会出现各自软分配后重复占用同一车位，也不做硬性固定切分而制造缺口。

输入字段：`classes`（恰好一个保留类）、按货类归属的 `supplies`/`demands`、带共用 `capacity` 的 `services`、带 `classId`/`service` 与代价特征的 `lanes`、以及 `reservations`（每条声明 `required` 与可兑现班次）。保留量先经最大流做可行性扫描，再以带下界的最小费用流钉进可兑现班次；词法权重保证在满足保留优先级的前提下最小化运输代价。

- `shared-solve PROBLEM OUTPUT [RULES]` 输出逐车道流、逐货类账目（含 `reservedMet`/`reservedShort`，未满足保证绝不计入 `arranged`）、班次占用与已满清单、还能真实消费的替代 `alternatives`（`headroom` 为该车道在供给与班次共用容量下的可再消费量，`demandRoom` 单列需求节点余量；为零表示只能靠其他车道改道让出）及按货类拆分的班次影子价。每条车道在网络中是独立链，车道身份不会被共享容量的汇流打散。
- `shared-release BEFORE AFTER OUTPUT [RULES]` 支持先报部分货量：资料改变后逐车道给出强制退回量与剩余可消费量，汇总安全释放总量与新满班次。
- `shared-margin PROBLEM REQUEST OUTPUT [RULES]` 从一类货物的观测回传代价影响，对每个特征做双侧有限差分。共享上限与保留约束同时接近改变、双侧斜率不一致时判为折点，只给次梯度区间并把该特征列入 `blockedFeatures`，同时报告另一货类在服务级的真实位移；可微特征才进入 `safePriceDirection`。
- `shared-fit PROBLEM REQUEST OUTPUT [RULES]` 沿可微特征做投影梯度更新，折点特征保持冻结并回传限制。
- 状态 `reservation-infeasible` 单列哪条保留量、在哪些班次缺多少；`fullServices` 指出哪处共同容量已满。示例见 `examples/shared-before.json`、`shared-after.json`（同一班次晚到一笔保留需求的对照）、`shared-kink.json`（双侧不可微对照）与 `shared-infeasible.json`。

核心入口也可通过 `artifact/run`、`support/prepare` 和 `numeric/adjoint` 独立调用，数值求解只依赖本地数据。
