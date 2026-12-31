# 四轨星图 · osu!mania 4K 星数 V5

[谱面评星](https://sky2002.github.io/osu-star-web/) · [四轨手记](https://sky2002.github.io/osu-star-web/tizhi/) · [PP 推荐](https://sky2002.github.io/osu-star-web/pp/) · [反馈问题](https://github.com/sky2002/osu-star-web/issues/new)

## 选谱和读星

**搜谱**　输入歌名、谱师、难度或 ID 即可查找。打开网页后会在后台加载 22,668 张谱面的目录，下载失败会自动重试。载入总表后可断网查原速星数和 0.50×–2.00× 的七档曲线。

**成绩已读入却没匹配到星数**　如果页面提示「谱面目录没下载成功」，联网后点「重新匹配」即可，不用清档或重新导入。目录里没有的谱面或倍速，可以在四轨手记里用原谱补算。

**拖入大曲包**　选择 `.osu`、`.osz` 或整个文件夹，用 ← / → 在清单中切谱。可按曲包筛选、包内搜索，也可点「算完全包星数」，按原速星数或个人预计 ACC 排序。导入原谱后支持 0.25×–4.00× 调速和 10 秒局部难度图。

**看预计 ACC**　建档后，默认显示 stable 的 V1 准度。选「lazer 305」就能看游戏里显示的准度，个人偏科的 ACC 增减和曲包清单也会一起切换。谱面星数、实验段位、个人星差和本机档案都不变。

评星页用本机能对上键型的原生 lazer 成绩估算彩黄比，没有合适的成绩就按平均水平估算。拖入原谱会用谱面自己的 OD，目录谱缺少 OD 时按 8 算。切换准度不需要联网。

**同谱复打预测与水平曲线（测试版）**　在「当前」水平的标准预测下，勾选「按同谱复打预测」（默认开启）会参考本机同谱同倍速的上次完赛 V1 准度和隔了多久，微调预计 ACC 并给出平时大概率打到的完赛范围（只看真实完赛记录，不保证重打必涨分）。页面底部的「水平与预计 ACC 曲线（测试版）」默认折叠，展开可查看不同水平打这张谱大概能有多准，90%–98% 实线区间更稳。

## 双读数体系：V5 公共星数 vs 伴生段位模型（致玩家与 CAB 评测）

星数 V5 使用 120k SSM + `G1_4ax`，网页默认在本机用 FP32 WASM 运行 s17，一次推理给出两项独立读数。单张谱面在单个倍率下仍用单线程计算。批量评星和倍率曲线共用最多 8 个辅助 Worker，网页会根据设备的处理器核数和内存自动减少并发数。

| 读数 | 原始输出 | 衡量什么 |
| --- | --- | --- |
| **V5 Public Star** · 默认公共星数 | `star_pub` / `out11[0]` | 严格固定 `u = 0`，段位偏移为零。衡量普通 4K 玩家稳定打出 96%（ScoreV1）的实际难度，用于日常评星、跨键型对比和个人准度预测。 |
| **V5 Dan Model** · `r2_4p_safe` 伴生段位模型（实验） | `z_dan_pub` / `out11[4]` | 在公共星底模上独立评估长条、多押叠、振指对 REFORM / LN 过段手感的影响。分数同样对齐 osu! 星数刻度，再对照 97 张锚谱映射为「某段高 / 某段低」，不计入公共星或个人预测。 |

**CAB / 社区外部评测**　单次调用 `_ssm_infer` 或 `_ssm_infer_detail` 即可同时取得 `out11[0] = star_pub` 和 `out11[4] = z_dan_pub`，请按「公共星」和「段位模型」分别评分。网页端可在「进阶对比与诊断」点击「复制读数信息」核对 s17 原始值。

「进阶对比与诊断」可按需加载 s29 双底模校验，或单独对比 v4、v3、P1h、CNN36。旧页面仍可使用 [旧版评星](https://sky2002.github.io/osu-star-web/legacy.html) 和 [旧版手记](https://sky2002.github.io/osu-star-web/tizhi/legacy.html)。

### 用 V5 s17 原生版跑 CAB

从 [V5 s17 原生版发布页](https://github.com/sky2002/osu-star-web/releases/tag/v5-s17-native-1.0.0) 下载对应的 x86-64 FP32 压缩包，解压到独立目录。请把程序、权重 `weights_s17_g1_4ax_pub_fp32.bin` 和说明 `CAB.md` 放在一起。

处理器需支持 AVX2、FMA 和 F16C。Linux 还需 glibc 2.35 或更新版本。安装好 CAB-VA 后，在 CAB-VA 根目录运行对应命令。把示例目录改成实际解压目录的绝对路径，避开空格和 shell 特殊字符，保留 `{input}` 供 CAB 填入谱面路径。

**Windows · PowerShell**　`osu-star-v5-s17-windows-x64.zip`

```powershell
$dir = 'C:/osu-v5'
foreach ($mode in 'public', 'dan') {
    $cmd = "$dir/osu-star-v5.exe --weights $dir/weights_s17_g1_4ax_pub_fp32.bin --threads 8 --output-mode $mode"
    python -m cab.cli run --cmd "$cmd --osu {input}" --server-cmd "$cmd --server" --algo-name "v5-s17-$mode" --scale non-nd --workers 1 --mode standard --tier multi --no-plots --output-dir "results-v5-s17-$mode"
}
```

**Linux · Bash**　`osu-star-v5-s17-linux-x64.zip`

```bash
dir="$HOME/osu-v5"
chmod +x "$dir/osu-star-v5"
for mode in public dan; do
    cmd="$dir/osu-star-v5 --weights $dir/weights_s17_g1_4ax_pub_fp32.bin --threads 8 --output-mode $mode"
    python3 -m cab.cli run --cmd "$cmd --osu {input}" --server-cmd "$cmd --server" --algo-name "v5-s17-$mode" --scale non-nd --workers 1 --mode standard --tier multi --no-plots --output-dir "results-v5-s17-$mode"
done
```

两轮报告分目录保存。`public` 评公共星数 `star_pub`，`dan` 评实验段位读数 `z_dan_pub`。两者都用 `non-nd`，由 CAB 校准。原生版测速用单个常驻进程、8 个推理线程，网页速度请另测。比较完整六维分数时，需在同一台机器上配置 CAB 的 MinaCalc 0.72.3 测速基准，并注明处理器型号和线程数。

只查一张谱时，在解压目录运行下列命令，把 `.osu` 路径换成实际绝对路径。Linux 下把开头的 `./osu-star-v5.exe` 改成 `./osu-star-v5`。

```sh
./osu-star-v5.exe --weights weights_s17_g1_4ax_pub_fp32.bin --threads 8 --output-mode public --osu "C:/maps/chart.osu"
```

## 四轨手记与跨页建档

在谱面评星、四轨手记、PP 推荐三个页面的右上角点「个人档案」头像，就能直接导入成绩文件或选整个游戏目录，不用来回切页。支持 stable 的 `scores.db`、退出 osu!lazer 后的 `client.realm`，以及 `.osr` 回放、成绩 JSON 和采集包 ZIP；选游戏目录时还能连同 `Songs/` 或 `files/` 里的原谱与回放一起导入（lazer 带回放时按真实按键重判 ScoreV1，只有判定数时按六档换算）。临时试看也可以在评星页手填 1–5 局最近成绩。

如果成绩库里不止一个号，或者同时玩官服、私服、stable 和 lazer，导入时会弹出账号勾选框：只勾你自己的号，就能把多个号的成绩算到一起；后续再导入时可以选「合并到当前档案」，或选「替换现有档案」（清掉旧记录只留这次选的号）。遇到同名但不是同一个号时会自动分开列出，避免把别人的成绩混进来。

三个页面自动共享同一份本机档案。手记把有成绩的 14 天节点换算为 V5 公共星数，在水平曲线上用星标标出历史巅峰。超过 14 天没玩时，可用新打的 1–3 局校准当前水平，或按手感微调；校准会保留历史巅峰、偏科与个人斜率，随时可以一键还原。手记还附带五科参考段位（叠、技、乱、切四科按前 100 首类似 BP 权重加权并用历史巅峰托底，长条按前 20 首平均并分倍速列出全部合格谱，只作练图参考）。所有成绩和谱面都在本机处理不上传，导出的匿名 `profile.json` 只含版本、估算参数和历史巅峰（星数与月份），不含账号名、谱面、具体日期或成绩明细。

## PP 推荐

在顶栏打开「PP 推荐」，用当前档案给 4K Ranked 谱面按预计 PP 或「预计涨总 PP」排序。未建档时可拖动目标 96% 星数滑块，用零偏科试看。默认最低预计准度为 95%，可切换 stable / lazer、HT / NM / DT / 全部，按歌名或谱师搜索，排除同谱同倍速的已玩记录，或只看偏科提高准度的谱面（「只看偏科加分谱」与「偏科主因」均按纯 V5 比较，排除复打修正干扰）。「当前水平」会参考同谱同倍速上次准度，若该局超过 90 天且低于当前预期则不再向下拉低预测；切到「历史巅峰」时停用上次准度修正。单谱预测不以旧高分保底，卡片会另列已导入的同端同速个人最佳（PB）和单独插入已获榜的预计净涨总 PP。点「看曲线」直接打开对应谱面与倍速。用 lazer 看推荐时，评星页会自动切到 305 准度，在同一标签页中沿用这张卡片的 OD 和彩黄比。复制链接后再打开，彩黄比按打开链接的浏览器里的成绩重新估算。

**彩黄比怎么算**　同样的 ScoreV1 准度，彩 300 越多，算 PP 用的 320 准度就越高。V5 先按你的水平和偏科估出 ScoreV1。PP 推荐再结合谱面 OD、四轴键型、各倍率的逐音特征和你在该客户端的彩黄比，换算成 320 准度。逐音特征的控彩修正由独立的 S1 模型预先算好，不影响公共星数。stable 直接显示 ScoreV1，lazer 则按 `305 准度 = V1 − (V1 − 320 准度) × 16/61` 精确换算，并把长条尾判计入物件数。官方 SR 来自截至 2026-12-01 的离线索引。

stable 和 lazer 的彩黄比分开算，只用能对上谱面版本和倍速、ScoreV1 至少 80% 的 Ranked 成绩。没找到合适的记录时，先按全服平均估算。老档案在「四轨手记」重拖一次原来的成绩库就能补上彩黄比，已有的水平校准会保留。每局只在本机多记两种准度和客户端，不保存六档判定明细，也不写进 `profile.json`。

**已获、满刷与发挥上沿**　「满刷预计总 PP」默认按「常态」估算，并同步列出当前客户端与已加载范围内的「已获」总 PP；满刷总分会保留同端同速的已导入历史最佳（PB），因此不会低于本页已获总分。切到「发挥上沿」会按个人发挥波动（0.8σ，成绩不足时回退群体均值）估算好状态冲分表现，并同步更新总 PP 与推荐列表，档案和公共星数不变。

默认只算 NM。首次切到 HT（0.75×）、DT（1.5×）、全部，或点「加载 HT / DT 算全 Mod」时，才会加载约 6.90 MB 的变速谱面数据，同时把 HT 和 DT 的成绩也算进个人彩黄比与已获总分。之后即使切回 NM 列表，总 PP 也会从三个 Mod 里取每张谱最高的 PP。前 1,000 张按 100%、95%、90.25%……加权，再加上 Bonus PP。切换客户端或历史巅峰会更新估算，筛选列表不影响总 PP；切到「预计涨总 PP」只保留能提升当前已获榜的谱面。

## tosu V5 离线插件 · 0.5.3

0.5.3 升级了个人预测算法（L2 求解器）：打满 3 局有效成绩后，偶尔在低星谱上打低一局不容易把整体预计 ACC 拖垮，公共星数模型不变。同时，本地成绩库导入支持勾选多个自己的号（官服、私服或同名多号）合到一起估算与补算，stable `Songs/` 和 lazer `files/` 的补算扫盘大幅提速并严格控制内存占用。这个版本号用于区分已发布的 `tosu-v0.5.2`。

1. 从 [Releases](https://github.com/sky2002/osu-star-web/releases) 下载或自行构建 `osu-star-tosu.zip`。解压到 tosu 的 `static` 目录，确认有 `static/osu-star-tosu/index.html`。
2. 启动 tosu，在[计数器列表](http://127.0.0.1:24050/)添加「osu!mania 4K 星数（V5）」，或将[卡片](http://127.0.0.1:24050/osu-star-tosu/)设为 OBS 浏览器源，建议尺寸 460 × 124。
3. 登录 osu! 并选择原生 4K 谱面，卡片即显示公共星和实验段位。保持卡片打开，打完 1–2 局 stable V1，或在[插件设置](http://127.0.0.1:24050/osu-star-tosu/setup.html)导入手记的 `profile.json`，即可查看预计 ACC。设置页可对照当前 96% 水平与历史巅峰，校准手感后仍保留巅峰星数和达成月份。详见[插件说明](tosu/README.md)。

## 本地运行与验证

使用 Node.js 24，在仓库根目录运行 `npm ci`。执行 `node tools/serve.mjs 8790` 后打开[本地评星](http://127.0.0.1:8790/)或[本地手记](http://127.0.0.1:8790/tizhi/)，按 Ctrl+C 停止服务。

`npm run build:tosu` 只用本仓库的发布资产，校验 SHA-256 后生成 `dist/osu-star-tosu/` 和 `dist/osu-star-tosu.zip`。原 P1h 插件保存在 `tosu-legacy/`，用 `node tools/build-tosu-legacy.mjs` 单独打包。

运行 `npm run test:v5`、`npm run test:unit`、`npm run test:tizhi` 和 `npm run test:tosu`。Windows 浏览器验收另需 Python Playwright、Chrome、Edge 及 Golden20 参考样例。用 `V5_REFERENCE_ROOT` 指向参考仓库（默认同级 `osu-diff`），执行 `python -B tests/v5-e2e-browser.py`，覆盖本地根路径和 GitHub Pages 项目路径。

单独验证巅峰与推荐可运行 `node --test tests/v5-pp-and-peak.mjs`。构建 tosu 后执行 `python -B tests/v5-pp-browser.py`，用临时 Chrome 配置、合成成绩与模拟的 tosu 登录消息验证跨页档案、筛选和曲线链接，将截图保存到 `tests/out/v5-ui-preview/`。
