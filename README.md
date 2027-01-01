# 四轨星图 · osu!mania 4K 谱面评星

> 一套在浏览器本地运行的 **osu!mania 4K 难度评星、个人准度预测、练图手记与 PP 推荐**工具。
>
> 所有谱面和成绩都在你的本机计算，不上传任何游戏数据。

**[打开谱面评星](https://sky2002.github.io/osu-star-web/)** · **[四轨手记](https://sky2002.github.io/osu-star-web/tizhi/)** · **[PP 推荐](https://sky2002.github.io/osu-star-web/pp/)** · **[反馈问题](https://github.com/sky2002/osu-star-web/issues/new)**

---

## 一眼看懂站里的几个模型

网页默认使用 **V5 完整版**，同时也提供超轻量的 **V5 Spark（测试版）** 极速模式，以及几代历史模型供同谱对比：

| 模型 | 权重体积 | 一句话特点 | 在哪用 / 适合什么场景 |
| --- | ---: | --- | --- |
| **V5（默认主力 · s17）** | 4.59 MB | 连续时间状态空间网络 + 五头整谱求根；按均衡 4K 玩家稳定打出 96%（ScoreV1）定公共星，驱动全站个人偏科、预计 ACC、手记与 PP 推荐。 | 全站默认；日常评星、查个人预计 ACC、看四轴偏科与实验段位。 |
| **V5 双底模复核（s17 + s29）** | +4.59 MB | 额外加载一套独立训练的备用权重 `s29`，与主模型取谱面星均值。 | 评星页「进阶工具 → 双模型复核」按需开启；给关键谱交叉复核。 |
| **V5 伴生段位模型（实验）** | 同 V5 | 同一次推理顺带输出的段位视角读数（`z_dan_pub`），专门贴近社区 REFORM / LN 过段手感，对照 97 张锚谱给出「某段高 / 某段低」，不混入公共星。 | 评星页右侧「实验段位估算」卡片；看谱面接近几段。 |
| **V5 Spark（测试版）** | **14.4 KiB** | 把 V5 蒸馏压缩 300 多倍得到的纯 JS 超轻量状态机（仅 3,692 参数），不下载主 WASM 权重即可秒算本地原谱、倍速曲线、批量曲包与 10 秒局部难度图。 | 评星页「**极速省流模式**」开关，或「进阶工具 → 模型对比」；弱网、低配设备、图一乐或一次扫整包本地谱（看偏科和段位可一键切回 V5）。 |
| **v4**（历史） | 按需下载 | 上一代长记忆逐音网络，附带六维键型分项（叠 / 乱 / 切 / 技 / 长条 / 耐力）。 | 「进阶工具 → 模型对比」或 [旧版页面](https://sky2002.github.io/osu-star-web/legacy.html)。 |
| **v3**（历史） | 按需下载 | 早期端到端逐动作曲线 + 整谱卷积模型。 | 「进阶工具 → 模型对比」。 |
| **CNN36**（历史） | 按需下载 | 时间格卷积 + 树模型叠加版（仅支持原 OD 下的 1.00× / 1.50×）。 | 「进阶工具 → 模型对比」。 |
| **P1h**（历史） | 按需下载 | 初代逐音估计 + 手工特征树模型。 | 「进阶工具 → 模型对比」。 |

> **为什么同一张谱的“星数”和“段位”分开算？**
>
> **公共星数（`star_pub`）** 对所有人完全一致，衡量的是各项能力均衡的玩家稳打 96% 有多难；**个人偏科**只用来算你自己的预计 ACC；**实验段位（`z_dan_pub`）** 则用来对照社区段位体感，三者各算各的，互不串味。

---

## 玩家上手指南

### 1. 谱面评星

- **秒搜目录谱**：后台自动缓存 22,668 张 4K 谱面目录，输入歌名、谱师、难度或 ID 即可零等待查看原速星数与 `0.50×–2.00×` 曲线（下载中断会自动重试，也可点「重新下载 / 重新匹配」）。
- **拖入本地原谱或整包**：直接把 `.osu`、`.osz` 或整个曲包文件夹拖进页面，用 `← / →` 翻谱、按星数或预计 ACC 排序，支持 `0.25×–4.00×` 任意调速和 **10 秒局部难度图**。
- **极速省流模式 · V5 Spark（测试版）**：打开搜索栏下方的「极速省流模式」开关后，本地原谱测星、调速曲线、批量扫包和 10 秒局部图全部走 **14.4 KiB** 的纯 JS 引擎，完全不下载 4.59 MB 主模型；目录谱继续零下载查表。随时可点「切回 V5 完整版并重算」查看个人偏科、预计 ACC 和实验段位。
- **看个人预计 ACC**：导入成绩或手填 1–5 局近期成绩后，可切换查看 **stable V1** 与 **lazer 305** 准度，支持「按同谱复打预测（测试版）」和折叠区里的「水平与预计 ACC 曲线（测试版）」。

### 2. 四轨手记与跨页档案

- 在任意页面右上角点「个人档案」头像就能直接导入成绩，支持 stable `scores.db`、退出 osu!lazer 后的 `client.realm`、`.osr` 回放、成绩 JSON 与采集包 ZIP；选整个游戏目录还能顺带用 `Songs/` 或 `files/` 里的原谱补算未收录谱。
- 如果有官服、私服或多号记录，导入时可按账号勾选合并，或选择「替换现有档案」；同名不同号会自动拆开防混档。
- 三个页面自动共用同一份本机档案。手记按 14 天节点画出 V5 水平曲线与历史巅峰，附带五科参考段位（叠 / 技 / 乱 / 切 / 长条），支持用近 1–3 局微调当前手感并一键还原。导出的匿名 `profile.json` 不含账号名、谱面或具体成绩明细。

### 3. PP 推荐

- 按当前档案给 4K Ranked 谱面按 **预计 PP** 或 **预计涨总 PP** 排序（没建档也能拖目标 96% 星数滑块试看）。
- 支持筛选 stable / lazer、HT / NM / DT / 全 Mod、最低预计准度、排除已玩、或只看偏科加分谱；结合独立的 **S1 控彩查表**把 ScoreV1 换算为 320 / lazer 305 准度。
- 默认显示「常态」预计与已导入的同端同速个人最佳（PB）；可一键切到「**发挥上沿**」（按个人波动 `0.8σ` 估算好状态冲分表现），或切到「**历史巅峰**」对照巅峰水平。首次开启 HT / DT 时会按需加载约 6.90 MB 的变速目录数据。

### 4. tosu 离线实时插件 · 0.5.3

在游戏选歌界面或 OBS 直播画面上实时显示 V5 公共星、实验段位与个人预计 ACC（已内置 L2 低分防拖垮求解器与多账号本地扫盘）。

1. 从 [Releases](https://github.com/sky2002/osu-star-web/releases) 下载（或本地执行 `npm run build:tosu` 构建）`osu-star-tosu.zip`，解压到 tosu 的 `static` 目录，确认存在 `static/osu-star-tosu/index.html`。
2. 启动 tosu，在 [计数器列表](http://127.0.0.1:24050/) 添加「osu!mania 4K 星数（V5）」，或将 [卡片](http://127.0.0.1:24050/osu-star-tosu/) 作为 OBS 浏览器源（建议尺寸 `460 × 124`）。
3. 进游戏选 4K 谱面即显示星数与段位；打 1–2 局或在 [插件设置](http://127.0.0.1:24050/osu-star-tosu/setup.html) 导入 `profile.json` 即可显示预计 ACC。详见 [插件说明](tosu/README.md)。

---

## 外部评测（CAB-VA）与本地开发

<details>
<summary>展开：V5 s17 原生命令行跑 CAB-VA（Windows / Linux）</summary>

从 [V5 s17 原生版发布页](https://github.com/sky2002/osu-star-web/releases/tag/v5-s17-native-1.0.0) 下载对应平台的 x86-64 FP32 压缩包（需 CPU 支持 AVX2 / FMA / F16C，Linux 需 glibc 2.35+），解压到独立目录，确保程序、`weights_s17_g1_4ax_pub_fp32.bin` 与 `CAB.md` 同目录。

单次推理同时提供公共星 `star_pub`（`--output-mode public` / `out11[0]`）和实验段位 `z_dan_pub`（`--output-mode dan` / `out11[4]`），外部评测请分开建目录与评分，并统一使用 `--scale non-nd`。

**Windows · PowerShell**（`osu-star-v5-s17-windows-x64.zip`）

```powershell
$dir = 'C:/osu-v5'
foreach ($mode in 'public', 'dan') {
    $cmd = "$dir/osu-star-v5.exe --weights $dir/weights_s17_g1_4ax_pub_fp32.bin --threads 8 --output-mode $mode"
    python -m cab.cli run --cmd "$cmd --osu {input}" --server-cmd "$cmd --server" --algo-name "v5-s17-$mode" --scale non-nd --workers 1 --mode standard --tier multi --no-plots --output-dir "results-v5-s17-$mode"
}
```

**Linux · Bash**（`osu-star-v5-s17-linux-x64.zip`）

```bash
dir="$HOME/osu-v5"
chmod +x "$dir/osu-star-v5"
for mode in public dan; do
    cmd="$dir/osu-star-v5 --weights $dir/weights_s17_g1_4ax_pub_fp32.bin --threads 8 --output-mode $mode"
    python3 -m cab.cli run --cmd "$cmd --osu {input}" --server-cmd "$cmd --server" --algo-name "v5-s17-$mode" --scale non-nd --workers 1 --mode standard --tier multi --no-plots --output-dir "results-v5-s17-$mode"
done
```

单谱命令行查询（Linux 将开头换为 `./osu-star-v5`）：

```sh
./osu-star-v5.exe --weights weights_s17_g1_4ax_pub_fp32.bin --threads 8 --output-mode public --osu "C:/maps/chart.osu"
```

比较六维总分中的速度项时，请在同机使用 CAB-VA 的 MinaCalc 0.72.3 测速基准并注明 CPU 型号与线程数。网页端可在「进阶工具」点击「复制读数信息」核对 `s17` 原始值。

</details>

<details>
<summary>展开：V5 Spark 原生命令行跑 CAB-VA（Windows / Linux）</summary>

从 [V5 Spark 原生版发布页](https://github.com/sky2002/osu-star-web/releases/tag/v5-spark-native-1.0.0) 下载对应平台的 x86-64 单线程压缩包（需 CPU 支持 AVX2 / FMA，Linux 需 glibc 2.35+），解压到独立目录，确保程序、`weights_v5_spark_fp32.bin`（与网页端相同的 14.4 KiB FP32 权重）与 `CAB.md` 同目录。

V5 Spark 原生版仅输出公共星 `star_pub`（不含实验段位 `z_dan_pub`），外部评测统一使用 `--scale non-nd` 与单工作进程常驻服务。

**Windows · PowerShell**（`osu-star-v5-spark-windows-x64.zip`）

```powershell
$dir = 'C:/osu-v5-spark'
$cmd = "$dir/osu-star-v5-spark.exe --weights $dir/weights_v5_spark_fp32.bin"
python -m cab.cli run --cmd "$cmd --osu {input}" --server-cmd "$cmd --server" --algo-name "v5-spark" --scale non-nd --workers 1 --mode standard --tier multi --no-plots --output-dir "results-v5-spark"
```

**Linux · Bash**（`osu-star-v5-spark-linux-x64.zip`）

```bash
dir="$HOME/osu-v5-spark"
chmod +x "$dir/osu-star-v5-spark"
cmd="$dir/osu-star-v5-spark --weights $dir/weights_v5_spark_fp32.bin"
python3 -m cab.cli run --cmd "$cmd --osu {input}" --server-cmd "$cmd --server" --algo-name "v5-spark" --scale non-nd --workers 1 --mode standard --tier multi --no-plots --output-dir "results-v5-spark"
```

单谱命令行查询（Linux 将开头换为 `./osu-star-v5-spark`，可附加 `--rate 1.5` 或 `--od 8`）：

```sh
./osu-star-v5-spark.exe --weights weights_v5_spark_fp32.bin --osu "C:/maps/chart.osu"
```

比较六维总分中的速度项（SP）时，请在同机使用 CAB-VA 内置的 MinaCalc 测速基准并注明 CPU 型号；网页纯 JS 版与原生 C++ 版的耗时请分开报告。

</details>

<details>
<summary>展开：本地预览、构建与自动化测试</summary>

需要 Node.js 24，在仓库根目录安装依赖并启动静态服务：

```sh
npm ci
node tools/serve.mjs 8790
```

启动后访问 [本地评星](http://127.0.0.1:8790/)、[本地手记](http://127.0.0.1:8790/tizhi/) 或 [本地 PP 推荐](http://127.0.0.1:8790/pp/)，按 `Ctrl+C` 停止。旧页面位于 `/legacy.html` 与 `/tizhi/legacy.html`。

- **构建 tosu 插件**：`npm run build:tosu`（仅使用本仓发布资产并校验 SHA-256，输出到 `dist/osu-star-tosu/` 与 `dist/osu-star-tosu.zip`；旧版 P1h 插件用 `node tools/build-tosu-legacy.mjs`）。
- **单元测试**：依次运行 `npm run test:v5`、`npm run test:unit`、`npm run test:tizhi`、`npm run test:tosu`（其中 `tests/v5-spark.mjs` 核验 V5 Spark 权重与数学一致性）。
- **浏览器端到端验收**（需 Python Playwright 与 Chrome / Edge）：
  - V5 完整端到端：`python -B tests/v5-e2e-browser.py`（可用 `V5_REFERENCE_ROOT` 指定参考目录，默认同级 `osu-diff`）。
  - V5 Spark 极速省流模式验证：`python -B tests/v5-spark-browser.py`（校验零重型资源下载、调速、局部图、曲包与模型对比）。
  - PP 与巅峰回归：`node --test tests/v5-pp-and-peak.mjs`、`python -B tests/v5-pp-browser.py`。

</details>
