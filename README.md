# 转运接入边界审查

为非急救转运协作的网络管理员提供离线分区检查。使用者登记合成终端、隔离承诺和逐阶段配置，核对关键服务是否仍可用、公网预约侧是否始终隔离，以及观察者提供的快照有没有偏离审批。程序只处理本地文件及本地记录库，提交配置不会向设备发出网络请求。

## 运行与角色

使用固定的 Node.js 22.23.4、内置 SQLite 和 Node 测试框架。项目无第三方包。运行 `npm test` 执行检查，`npm run build` 检查所有 JavaScript 语法，`npm run acceptance` 通过公开命令完成一轮临时变更和账簿审计，`npm start` 查看全部操作。

数据库和输入文件由受信的本地用户通过系统权限保护。记录中的操作者编号表示在该受控环境登记的业务职责。初始化需要拓扑、承诺和 `operators`（每项含 `id` 与 `role`）。设计者用 `network` 提交，安全审查员用 `safety` 复核，独立观察者用 `observer` 登记设备配置快照和本地合成观察记录。事务避免两份已批准的变更并行覆盖。已办理历史可复核，命令不会自动应用配置。

## 配置格式和判断

拓扑对象有三个数组。分区 `zones` 包含 `id`、`network`（规范 IPv4 CIDR）、`edge`（边界设备）。端点 `endpoints` 包含 `id`、`zone`、`address`。设备 `devices` 包含 `id`、`active`、`peers`、`routes` 和 `rules`。邻接双向登记，路由指定 `network`、`via`、`metric`。

连接先按所在设备的首条匹配规则处理，没匹配到即由默认策略阻断。规则填写 `id`、`action`、`source`、`destination`，可选 `protocol`（tcp/udp）、`ports`（首末端口，含边界）、`track`。筛选侧可以包含 `zone`、`network` 或两者，空对象匹配所有。明确允许的 TCP 规则可以登记当前连接的返回流量，该许可只在见过去向请求的同一边界生效。UDP 承诺验证单向。

路由采用最长前缀，之后按最小 metric 选择；若仍有不同的等优先下一跳，报告无法唯一判断。不可达、环路和设备离线都不足以证明分区政策生效。规则位置、路由原因以及 TCP 返回路径都可查询。拓扑指纹忽略设备、端点、分区、路由集合的输入顺序，保留规则顺序。

通信承诺填写 `id`、`source`、`destination`、`protocol`、`port`、`kind`（required 或 isolated）、`reason`，可选 `returnPort`。每一侧用一个 `endpoint` 或 `zone`。分区承诺展开为所有登记端点组合。阶段验证还保留初始展开的关键组合，防止终端迁出后静默缩小覆盖。

## 办理与审计

方案包含 `id`、`base`（已认可拓扑指纹）、`reason`、`stages`。每阶段包含 `id`、`reason`、`operations`，每项操作填写 `kind`、`target` 和 `value`。支持替换设备规则、替换路由、启停设备、迁移端点，动作名见源码中的配置合同。阶段作为一个设备配置观察点，所有阶段均须通过方可批准。

`observe` 输入为 `step` 与完整 `topology`。必须从上一认可阶段继续，按新报告核对通信结果和预计指纹。配置偏离时暂停整份变更，`restore-report` 对照最后认可快照列出配置差异和受影响承诺。恢复文件包含 `topology`、`reason`，经独立审查后可清除暂停并重新登记其余变更。实际偏离快照在账簿里保留。

`coverage` 将有 `id`、`source`、`destination`、`protocol`、`ports`、`owner`、`purpose` 的合成服务清单与承诺对照，找出未覆盖、冲突及缺少服务登记的范围。 `evidence` 为登记过的拓扑对照只读观察。观察集有 `snapshot`、`from`、`until` 与 `observations`，每行记录 `id`、`source`、`from`、`to`、`protocol`、`port`、`signal`、`observedAt`。`boundary` 记录说明边界设备的判定（`blocked` 或 `forwarded`，须填 `device`，可填 `rule` 指明判定规则），`terminal` 记录说明终端是否得到完整应答（`delivered` 或 `no-response`）。no-response 显示为证据不足；只看到前向允许的 forwarded 显示为部分符合，不能单独印证连接。所有时间均用带三位毫秒的 UTC 字符串。

## 联合核验

边界设备与终端侧各自记录通信事实，两者可能不同时到达。安全员用 `require-evidence` 为需双边证据的承诺登记允许的来源（`boundary`、`terminal` 或两者）以及应覆盖时段；相同内容重复登记幂等，重新登记整体替换。观察员用 `submit-evidence` 提交本地合成观察集，提交回执列出本次材料补上了哪些仍缺的条件（`filled`）以及各项承诺的最新状态。

`joint-review`（默认当前配置段，可指定快照指纹）按承诺联合核对，状态分为 confirmed、pending、drift、conflict。受限分区只认确定的边界阻断（在审批预测的设备与规则上确证 blocked），终端超时不增加可信度；关键通信区分终端完整应答与边界只看到前向允许，只有一方时段的材料保持待核对（pending）并逐项列出仍缺条件及缺口的时段。同一承诺在同一配置段出现真实分歧（如边界确证阻断而终端报告完整应答）时状态为 conflict；材料与审批预测相背离（如阻断发生在未预测的设备）时状态为 drift。两种情况下复核输出都列出相关声明（集合指纹、记录编号、提交人、观察时间）以便追查。跨配置段（different_snapshot）、没有共同观察区间（no_common_window）、来源未登记（source_not_allowed）、落在登记时段或共同区间之外（outside_period、outside_common_window）的材料不能混用，输出会逐条注明原因。

阶段确认（`observe`）时若任一已登记承诺在相关配置段存在分歧或背离，该阶段不予确认，方案进入 evidence-hold，依赖该证据的后续阶段与完成确认都被阻止；不依赖它的承诺仍可单独得到结论。`status` 输出当前配置段的联合核验摘要。登记、提交与阻止都入账，`verify` 与 `history` 一并核对。

`history` 按游标核对哈希连续性，可提供另处保管的锚点。 `verify` 复核已存方案、快照、授权与账簿之间的一致性。退出码 1 表示命令或输入失败，2 表示检查发现问题，0 表示命令已办理。预检不代替设备实际观测，无源时间或丢包不能证明隔离策略。示例只包含合成网络和服务标识。
