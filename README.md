# 训程信证

车队可以用这个本地工具复核培训提示。讲师端登记「发过哪条提示」，独立显示端证明「展示了哪条提示」或明确报告展示失败，学员端单独确认。每一端持有各自的 Ed25519 密钥。练习使用合成数据，证据结论只适用于登记的培训活动。

## 运行

使用 Node.js 22.23.4。项目无第三方依赖。构建检查、测试和从发端到封存的合成演示均可离线执行。

```sh
npm run build
npm test
npm run acceptance
npm run provisional
node drill/cli.js --help
```

演示在临时目录生成三对密钥，写入乱序来件，再核验受信登记、封存链与外存回执，最后移除临时数据。合成演练见 `fixtures/classroom.json`；分歧期间的临时复查弧（同序号双签名、共有前段放行、更早分歧到达后重查收窄）见 `tools/provisional-demo.js`，可用 `npm run provisional` 离线运行。

## 登记和签发

按角色分别运行 `keygen --path`。每个目录包含可分享的公钥文档及仅由该端保管的私钥文档。入账方通过 `register --db --input` 登记 UTF-8 JSON，字段为 `id`、`opensAt`、`endsAt`、`endpoints`。每个端为 `{role,actor,key}`，其中 `key` 是公钥文档的 `publicKey`。角色为 `publisher`、`display`、`learner`，公钥和端标识均须独立。保留返回的 `trustHash`，用独立可信渠道交给发端和复核人员。时间使用 Unix 毫秒，演练窗口含开始、不含结束。

各端可离线运行 `outbox-bind`，以独立 SQLite 待寄库绑定登记及外部摘要。用 `outbox-issue` 输入 `{request,at,kind,data}` 和私钥文档。签发程序在同一事务内写入信封并推进本端链。同一请求原样重试可得到原信封，使用同一请求号更改内容会被拒绝。发端留最后一个序号作封口，序号上限为 256。

来件信封为 `{body,signature}`。正文必须包含 `session,actor,role,seq,prior,at,kind,data`。首帧前序摘要为 64 个零，后续前序指向上一封信封的 SHA-256。签名作用域为 `drill-exchange/v1/frame` 加换行符及规范 JSON。规范 JSON 对对象键排序，保留数组顺序，并使用 UTF-8。

| 类型 | 合法发端 | 正文字段 |
| --- | --- | --- |
| `notice` | 讲师端 | `id` 与 `cue`，类别可用 `attention-boundary`、`hands-on`、`practice-end` |
| `display` | 显示端 | `notice` 指向发题信封摘要，`outcome` 为 `shown` 或 `unavailable` |
| `answer` | 学员端 | `display` 指向已展示信封摘要，`outcome` 为 `reviewed` 或 `declined` |
| `seal` | 任一已登记端 | `count` 等于本端封口序号减一 |

`outbox-list` 查询签发序号与观察状态，`outbox-send` 生成可直接由 `collect` 接收的信封批。页游标取列表返回的 `next`。重试模式保留未知及等待中的来件。操作者可通过 `outbox-record` 写入 `{session,role,entries:[{digest,state}]}`，记录所见回执供重寄调度。这些字段属于本地观察。签名和入账结论由收件库独立核验。若知道丢失的前序或摘要，使用 `outbox-retransmit` 输入 `{id,role,ranges:[{from,to}],digests:[]}`，取出返回的 `frames` 以原签名补寄，另查看 `unavailable`。`outbox-audit` 核对本地签发链、当前前沿及请求索引。手工整合时，可用 `next` 查看接收头并用 `sign` 为完整正文签名。各端应使用各自持久的发端待寄库来保证连续签发。

## 收件、证据和封存

`receive` 接收单个信封，`collect` 接收 `{frames:[...]}`，每批最多 128 份，各件分别入账。签验通过才可入库。暂缺前序或跨角色凭证时返回 `pending`，缺件补齐后自动重新判断。错绑、时序倒置、同一发端重复声明同一业务对象等问题会拒绝推进签名链。可迟交发生于窗口内的凭证，入账时间须不早于事件，并按演练单调前进。`--now` 可为合成活动传入固定测试时刻，默认使用本地时钟。

相同信封可幂等重投。同一角色序号出现另一份真实签名时，收件保留双方，阻断该角色继续链接，并暂停整场封存。每场最多保留 256 份冲突来件，达到容量后新冲突以错误返回。此版本由操作者复查分歧，产品中没有替换已签原件的操作。

`status` 查各端前沿和完结障碍，`worklist` 找链缺口与缺失的上游材料，`events` 查入账事件，`frames` 按角色查序号。`evidence` 按摘要查原件、签名、前序和引用它的来件。`fork` 可按角色、序号并列查看签名原件与备选帧。

`notice` 或 `notices` 区分签发、明确无法展示、已展示、明确复核或拒绝，以及有分歧的证据。封存以后，缺少展示证据与已展示但未确认会分别显示。窗口结束且各角色链完整无争议时，`finalize` 封存三条链头、登记摘要与事件计数。重复封存返回已保存结果。此后仅允许已有原件的幂等重投。

`export` 输出第 1 版完整档案。复核人员以独立保存的 `--trust` 运行 `verify --input`，验签并从来件重新形成封存结果。要核对归档时刻和入账顺序，可由入账方另外运行 `receipt`，经独立渠道保存返回文档，并在复核时传 `--receipt`。登记摘要绑定外部认可的公钥，封存根绑定三条签名链。入账和封存时刻由接收方记录，外存回执可以检测记录随后是否变化。`audit` 重建本地收件库的前沿、索引与事件记录，发现差异时返回退出码 2。外存回执同样是一个需由复核方独立保管的记录。

## 分歧期间的临时复查与有限结论

同一角色同一序号出现两份内容不同但签名都有效的来件时，系统保留全部原材料并暂停整场封存。调查需要时间，但值班员可以先对**因果链完全落在当时已知分歧双方共有前段**的学员答复出具临时复查结论；正式封存仍须等分歧解决。

判定不按提示编号或冲突序号排除，而是按摘要 tracing：从每条学员 `answer` 的 `data.display` 找到展示帧，再从展示帧的 `data.notice` 找到发题帧，并沿三端各自的 `prior` 签名链回走到首帧。对收件进度中已知的每个分歧 `role@seq`，把首件与全部备选帧的 `prior` 链逐序号对齐，只承认所有分支持有的同一摘要组成的**共有前段**。一条答复的整条锥内材料必须：

- 跨角色引用与三条 `prior` 链都能解析到已验签原件，序号、角色、链接、事件时序和展示 `shown` 状态一致；
- 不直接命中任何分歧端点（首件或备选），且该角色链上的每个节点都在该分歧的已核实共有前段内。

逐条结论为 `cleared`（可先使用）、`contested`（确定落到已知分歧分支或共有前段之外）、`undetermined`（缺少必要前序或共有前段尚不能核实，列出缺失摘要，不猜测分支）或 `not_usable`（类型、时序、链接或展示状态等硬缺陷）。只有 `cleared` 摘要进入结论的 `scope`。

临时结论是不可改写的带哈希文档（格式 `drill-provisional/v1`），内嵌登记配置、收件进度水印（证据日志游标 `logOrdinal`、日志哈希 `logHash`、三端链头、全部已知分歧摘要及各备选的入账日志序号）、每个分歧重算的共有前段、锥内全部签名原件和逐条判定。文档哈希覆盖全部内容；复核人员无需收件库即可离线重算。

| 命令 | 作用 |
| --- | --- |
| `provisional-create --db --id <演练> --input <JSON> [--now]` | 办理：输入可含 `note` 与可选 `answers:[摘要]`（缺省评估库内全部学员答案），按当前收件进度出具临时结论，返回完整文档 |
| `provisional-narrow --db --id <演练> --input <JSON> [--now]` | 收窄：输入 `{conclusion, include:[摘要], reason, note?}`；`include` 必须是原结论评估过的答复，按当前证据重新判定，出具 `mode:"narrow"`、带 `parent` 的新结论；新范围只含此刻仍 `cleared` 的交集 |
| `provisional-recheck --db --id <演练> --input <{conclusion}> [--now]` | 重查：用当前收件进度重算原结论的全部答复，记录新增分歧（含更早序号）、每条决定变化与 `stillUsable`，结果存入重查历史；原结论不动 |
| `provisional-list --db --id <演练>` | 列出全部临时结论、模式、父结论、水印游标、各决定计数与范围（最新在前） |
| `provisional-show --db --id <演练> --conclusion <编号>` | 查看完整结论文档及历次重查报告 |
| `provisional-export --db --id <演练> --conclusion <编号>` | 导出可交复核方保存的结论文档 |
| `provisional-verify --input <结论文档> --trust <登记trustHash>` | 离线复核：校验文档哈希与独立可信登记摘要，验签内嵌原件，重算收件水印、共有前段和逐条判定；被改动时退出码 1 |

办理/收窄的输入文件为 UTF-8 JSON；结论编号可用 `id` 指定（小写标识），缺省生成 `pv-` 加随机十六进制。若之后在更早序号收到有据分歧，对旧结论运行 `provisional-recheck` 会看到原放行答复变为 `contested`、`stillUsable:false`；旧文档仍可通过 `provisional-verify`，其水印游标与当时分歧集合说明“当时为什么这样办理”。下一次使用必须以新的 `provisional-create` 或 `provisional-narrow` 在新水印下重新确定范围。临时结论保存在收件库的 `provisional`、`provisional_answers`、`provisional_rechecks` 表中，属于值班操作记录与可独立保管的临时材料，不进入第 1 版正式封存档案，也不改变 `finalize` 对 `forked` 流的等待。

## 源码入口

`drill/cli.js` 接参数并调用各职责。 `drill/wire` 定义身份、通信帧和签名。 `drill/dispatch` 提供发端待寄链、补寄和回执整理。 `drill/session` 保存已登记身份、场次时钟与封存。 `drill/inbox` 执行接收、因果核对和前沿推进。 `drill/review` 提供证据查询和可从签名原件重建的审核；其中 `provisional-core.js` 是共有前段与答复因果锥的纯判定，`provisional.js` 负责临时结论的办理、重查、收窄、落库与离线复核。接收与待寄库分存，均使用本地 SQLite。
