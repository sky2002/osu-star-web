# V5 本地运行与联调

从网页仓库根目录运行 `node tools/serve.mjs 8790`，打开 [谱面评星](http://127.0.0.1:8790/)、[四轨手记](http://127.0.0.1:8790/tizhi/) 和 [PP 推荐](http://127.0.0.1:8790/pp/)。请用同一主机名、端口和浏览器配置，三页依靠同源 IndexedDB 共享档案。静态站使用 HTTPS 或 localhost，无需跨源隔离响应头。评星和手记的 `legacy.html` 保留旧版，`v5.html` 兼容旧书签。

## 引擎与曲线

- `await createV5Runtime({wasmBaseUrl,s17Url,s29Url,manifest})` 默认使用 `./model/`。注册单谱调用 `const chart = await runtime.prepareChart(bytes)`，切速调用 `await chart.infer(rate,{detail:true,dual:false})`。一次性任务可直接用 `runtime.infer(bytes,rate,options)`。结束后调用 `chart.dispose()` 和 `runtime.dispose()`。测试可传 `abi.infer(bytes,rate,{model,detail})` 返回具名对象或 out11 数组。
- W1–W3 的 out11 依次为 `star_pub, star_hm, star_nat, z_dan, z_dan_pub, v0, v1, v2, v3, s, g`。双底模只把 `star_pub` 换成两次公共星的均值。曲线、段位、偏科和个人预测均保留 s17 口径。W1 窗口毫秒数相对首个起头音，空窗星数为 null。构建和 C ABI 见 [model/BUILD.md](model/BUILD.md)。
- 单线程 SIMD 验证使用 10 字节代码节加必需的模块头、类型节和函数节。加载器按版本和 SHA-256 校验 Cache API 命中数据，通过 Emscripten 的 `instantiateWasm` 注入已校验的字节。s29 和 `legacy.js` 仅在主动校验、对比时使用。
- `new V5WorkerClient()` 提供 `registerChart(id,bytes,{transfer:true})`、`importFiles(files)`、`infer(id,rate,options)`、`batch(ids,rate,{onPoint})`、`curve(id,rates,{onPoint})`、`search(text,{catalog:true})`、`lookupMany(requests)` 与 `catalogCurve(md5)`。传递所有权会使原缓冲区失效。进度对象含 `chartId,rate,rating` 或 `error`。同一 scope 的新任务替代旧任务，`cancel(scope)` 使旧 Promise 抛出 `AbortError`。组件销毁时调用 `close()`。
- 常驻 Worker 负责查表、切速、详情和双底模。原谱与结果缓存常驻，预解析句柄另设 32 MiB 的 LRU 预算，优先保留当前谱。多点曲线和至少四张谱的批算在仍有两个以上不同读数待算时才加载辅助池。并发上限为逻辑核数减一，限制在 1–4，报告内存不超过 4 GiB 时最多 2 个。曲线和曲包共享上限，按输入顺序回报结果。
- 每个辅助 Worker 私有一份单线程 WASM 和一个预解析句柄。常驻线程完成校验与缓存写入后，辅助线程只读同源 Cache API 中的 WASM 和 s17。缓存不可用或线程启动失败时由常驻线程接手。取消时立即终止相应的忙碌辅助线程，空闲 15 秒自动回收。常驻线程内已进入的同步 WASM 调用在返回时交出执行权。

## W8 目录与校准

- `model/catalog/manifest.json` 指向 22,668 张谱的 V5L1 总表和 16 个 V5D1 分片。评星页和手记打开后在后台读取清单、总表和 `model/catalog-metadata.json.gz`，冷缓存共 3,014,796 字节。发布新目录时需同步更新 `catalog-retry.js` 内的清单字节数和 SHA-256。原速 11 项读数和 0.50× 到 2.00× 每 0.25× 的七点曲线均来自总表。曲线按 0.001★ 存储，选择变速档时按 MD5 首位加载共享的 `by-md5/` 分片取得完整读数。旧版 `search-index.json.gz` 不参与 W8 查询。
- 初始示例使用自带 s17 实测值，局部图仅示意独立切片。导入原谱后由预解析 WASM 计算整谱上下文中的局部窗口，可按 0.01× 调速。
- 目录、PP 索引和 S1 下载每次最多等 30 秒，失败后间隔 0.5 秒、1 秒再试，最多共三次。校验通过的文件可在同源标签页间复用。超时后本轮重试绕过浏览器存储，继续校验文件。搜索和匹配可用 `throwOnFailure:true` 区分下载失败与未收录，批量查询的 `V5_CATALOG` 错误在 `rows` 中保留已取得的精确读数。
- `estimateDan(rating,references,group)` 只读取 `z_dan_pub`。参照文件 `model/dan-references-v5.json` 提供 reform、reformSingles、ln 三组。ζ 整段使用 emik 版 #4123991，单曲使用与整段逐音核对过的 SAMPLE Pack 4 的 Vertex Beta、Weird Autumn、Finixe 和 Angel Dust。四轨手记也只按这五个文件的 MD5 认定 ζ 实过，达线记录与个人估段分开。先按段平均，再做 PAV 和 0.05 近档合并。超出范围会设置 `extrapolated`。
- 三页由 `ui.js` 读取 `model/frozen_v5_plugin_params.json` 并核对文件摘要、权重和轴顺序。更换校准时应同步更新所绑定的摘要并重跑金标。纯数学模块在未传 params 时使用 r1 参数，V5 业务显式传入 `normalizeParams(raw)`。输入优先采用 s17 的 `star_hm`。手填只有公共星时按发布刻度反算，并使用中性斜率与零偏科特征。
- 本地成绩对象的 `at` 为 UTC 毫秒，`acc` 为百分数。导入层将准度除以 100 后调用 `fitProfile(plays,params,{history:true})`。低层 `createPlugin(params).solve(history)` 则使用按 UTC 秒递增的 `{ts,acc,prior_cnt,out11}`，其中 acc 为 0 至 1 的小数。

## W6 与隐私

导入外部变速历史时，只要需要目录变速明细，就并行请求全部 16 个分片，冷缓存合计 6,902,380 字节。查询目标不决定分片或重试集合。单谱交互仍按需读取对应分片。

外部成绩须核对整谱判定数后才参与拟合。普通成绩核对物件数，单独判尾的 ScoreV2 还要加长条数。缺少计数时保留为「待匹配」，可在元数据恢复或导入原谱后重新匹配。旧版未核实的成绩首次打开时先用本地缓存复核，未完局不进入预测或导出的参数。

`predictAccuracy(profile,rating,{params,method})` 支持 P1_prior、P2_prior_gh。输出 acc、gap96 与单轴 acc 增量均为小数，显示时乘以 100。正星差表示此轴有利。按长条、常规多押叠、四连振指、技巧排列。零局返回 `acc:null`。单轴影响逐一置零重算，不能直接相加。

`exportAnonymousProfile(profile)` 返回对象，`importAnonymousProfile(textOrObject)` 读回。文件 schema 为 `osu-star-v5-profile`，版本 1。顶层包括 schema、version、paramsVersion 与 player，可附 `peakStarPub`、`peakMonth`（UTC 年月）。player 只带 theta、u、beta、行优先的 36 项 cov6、n、nodes。与 tosu 共享时请匹配 paramsVersion。姓名、具体日期、原始成绩、谱面标识和历史轨迹留在本机。预览匿名诊断包和下载文件均不会自动发送。

## 个人推荐

`pp/worker.js` 并行读取 W8 总表、官方 SR 索引、V5 曲目信息和 S1 控彩表，核对目录版本、源摘要、bid、MD5、物件数和长条数。冻结的 S1-s17 表按 bid 保存 HT、NM、DT 三档的逐音特征控彩修正，压缩后 871,570 字节。加载时校验清单、压缩包与原始数据的 SHA-256，按需将 int16 解码为六个残差系数。HT 和 DT 的完整星数读数按需从 16 个分片加载。可靠的 Ranked 候选共 55,988 项，NM 18,660 项，HT 和 DT 各 18,664 项。

批量预测用校准后的 level、u 和 beta 计算 P1。stable 按 ScoreV1 显示，lazer 按 305 显示并计入长条尾判。两端都经 `convertV1` 估算 320 准度后调用 `maniaPp`，个人彩黄比按同一换算模型的残差估算。偏科加分比较四轴同时归零前后的准度。每页 30 项单独调用 `predictAccuracy` 计算各轴影响。lazer 卡片通过同一标签页的一次性会话数据传递该谱速的系数、个人偏置和卡片预测。评星页无需下载控彩表，换谱、换速或本地上传时使用 G2c。

## 回归

在仓库根目录运行 `npm run test:v5`、`npm run test:unit`、`npm run test:tizhi`、`npm run test:tosu`。W1/W3/W7 扩展核验需要只读参考目录，具体命令见构建说明。Windows 系统 Chrome 与 Edge 端到端验收用 `python -B tests/v5-e2e-browser.py`，详见[验收记录](E2E-REPORT.md)。
