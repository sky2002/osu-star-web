# 四轨星图 · osu!mania 4K 星数 V5

[谱面评星](https://sky2002.github.io/osu-star-web/) · [四轨手记](https://sky2002.github.io/osu-star-web/tizhi/) · [PP 推荐](https://sky2002.github.io/osu-star-web/pp/) · [反馈问题](https://github.com/sky2002/osu-star-web/issues/new)

## 选谱和读星

**搜谱**　输入歌名、谱师、难度或 ID 即可查找。22,668 张谱面的离线目录按需加载，载入总表后可断网查原速星数和 0.50×–2.00× 的七档曲线。

**拖入大曲包**　选择 `.osu`、`.osz` 或整个文件夹，用 ← / → 在清单中切谱。可按曲包筛选、包内搜索，也可点「算完全包星数」，按原速星数或个人预计 ACC 排序。导入原谱后支持 0.25×–4.00× 调速和 10 秒局部难度图。

## 双读数体系：V5 公共星数 vs 伴生段位模型（致玩家与 CAB 评测）

星数 V5 使用 120k SSM + `G1_4ax`，默认以 s17 在本机运行单线程 FP32 WASM。一次推理给出两项独立读数。

| 读数 | 原始输出 | 衡量什么 |
| --- | --- | --- |
| **V5 Public Star** · 默认公共星数 | `star_pub` / `out11[0]` | 严格固定 `u = 0`，段位偏移为零。衡量普通 4K 玩家稳定打出 96%（ScoreV1）的实际难度，用于日常评星、跨键型对比和个人准度预测。 |
| **V5 Dan Model** · `r2_4p_safe` 伴生段位模型（实验） | `z_dan_pub` / `out11[4]` | 在公共星底模上独立评估长条、多押叠、振指对 REFORM / LN 过段手感的影响。分数同样对齐 osu! 星数刻度，再对照 95 张锚谱映射为「某段高 / 某段低」，不计入公共星或个人预测。 |

**CAB / 社区外部评测**　单次调用 `_ssm_infer` 或 `_ssm_infer_detail` 即可同时取得 `out11[0] = star_pub` 和 `out11[4] = z_dan_pub`，请按「公共星」和「段位模型」分别评分。网页端可在「进阶对比与诊断」点击「复制读数信息」核对 s17 原始值。

「进阶对比与诊断」可按需加载 s29 双底模校验，或单独对比 v4、v3、P1h、CNN36。旧页面仍可使用 [旧版评星](https://sky2002.github.io/osu-star-web/legacy.html) 和 [旧版手记](https://sky2002.github.io/osu-star-web/tizhi/legacy.html)。

## 四轨手记

直接拖入 stable 的 `scores.db`，或退出 osu!lazer 后拖入 `client.realm`。同时选择 lazer 的 `files/` 目录可关联原谱与回放，按键重判 ScoreV1。只有判定数时按六档换算。也可在评星页手填 1–5 局最近成绩。

三个页面通过同源 IndexedDB 共享档案。手记将有成绩的 14 天节点换算为 V5 公共星数，在水平曲线上用星标标出历史巅峰。超过 14 天没玩时，可用新打的 1–3 局校准当前水平，或按手感微调。校准保留历史巅峰、偏科与个人斜率，支持一键还原。成绩和谱面在本机处理，导出的 `profile.json` 包含版本和拟合参数，可附巅峰星数及月份，不含账号、具体日期或对局。

## PP 推荐

在顶栏打开「PP 推荐」，用当前档案给 4K Ranked 谱面按预计 PP 排序。未建档时可拖动目标 96% 星数滑块，用零偏科试看。默认最低预计准度为 95%，可切换 stable / lazer、NM / DT / 全部，按歌名或谱师搜索，排除同谱同倍速的已玩记录，或只看偏科提高准度的谱面。点「看曲线」直接打开对应谱面与倍速。

个人预测采用 V5 P1，再通过现有准度换算和 osu!mania PP 公式估算收益。官方 SR 来自截至 2026-12-01 的离线索引。实际 PP 还取决于具体判定分布。偏科影响以准度增减表示，公共星始终固定为零偏科。推荐数据只在推荐页按需读取，首次选择 DT 或全部时再加载约 6.90 MB 的完整变速读数。

## tosu V5 离线插件 · 0.5.1

1. 从 [Releases](https://github.com/sky2002/osu-star-web/releases) 下载或自行构建 `osu-star-tosu.zip`。解压到 tosu 的 `static` 目录，确认有 `static/osu-star-tosu/index.html`。
2. 启动 tosu，在[计数器列表](http://127.0.0.1:24050/)添加「osu!mania 4K 星数（V5）」，或将[卡片](http://127.0.0.1:24050/osu-star-tosu/)设为 OBS 浏览器源，建议尺寸 460 × 124。
3. 登录 osu! 并选择原生 4K 谱面，卡片即显示公共星和实验段位。保持卡片打开，打完 1–2 局 stable V1，或在[插件设置](http://127.0.0.1:24050/osu-star-tosu/setup.html)导入手记的 `profile.json`，即可查看预计 ACC。设置页可对照当前 96% 水平与历史巅峰，校准手感后仍保留巅峰星数和达成月份。详见[插件说明](tosu/README.md)。

## 本地运行与验证

使用 Node.js 24，在仓库根目录运行 `npm ci`。执行 `node tools/serve.mjs 8790` 后打开[本地评星](http://127.0.0.1:8790/)或[本地手记](http://127.0.0.1:8790/tizhi/)，按 Ctrl+C 停止服务。

`npm run build:tosu` 只用本仓库的发布资产，校验 SHA-256 后生成 `dist/osu-star-tosu/` 和 `dist/osu-star-tosu.zip`。原 P1h 插件保存在 `tosu-legacy/`，用 `node tools/build-tosu-legacy.mjs` 单独打包。

运行 `npm run test:v5`、`npm run test:unit`、`npm run test:tizhi` 和 `npm run test:tosu`。Windows 浏览器验收另需 Python Playwright、Chrome、Edge 及 Golden20 参考样例。用 `V5_REFERENCE_ROOT` 指向参考仓库（默认同级 `osu-diff`），执行 `python -B tests/v5-e2e-browser.py`，覆盖本地根路径和 GitHub Pages 项目路径。

单独验证巅峰与推荐可运行 `node --test tests/v5-pp-and-peak.mjs`。构建 tosu 后执行 `python -B tests/v5-pp-browser.py`，用临时 Chrome 配置、合成成绩与模拟的 tosu 登录消息验证跨页档案、筛选和曲线链接，将截图保存到 `tests/out/v5-ui-preview/`。
