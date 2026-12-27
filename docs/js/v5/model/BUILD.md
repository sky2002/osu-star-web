# V5 单线程 FP32 WASM

每个 Worker 使用独立的单线程模块。两种构建均保留 W3 谱面守卫、W1 局部窗口与 W5 预解析接口。SIMD 版合入 W11 的标准 SIMD128 补丁，标量回退版逐字节不变。两份权重直接来自 `v5-release-r1`，文件名、长度和 SHA-256 见上层 `wasm-loader.js`。

相对 W13 预览版，SIMD WASM 从 414,203 字节降至 339,308 字节，减少 74,895 字节（18.08%）。W11 独立包为 334,396 字节，只有文本接口。网页构建保留预解析导出，必须成对发布本目录的胶水模块和 WASM。

## 复现与验收

在网页仓库根目录通过 PowerShell 运行。构建依赖只读的研究仓库、其已就绪的 W3 Emscripten 7.0.5 缓存、Binaryen 134、Python 3.13、Node 24 和 Git。脚本核对 W3 清单、源文件及 W1、W11 补丁摘要，启用 `EM_FROZEN_CACHE`，只向系统临时目录输出。先叠加 W1 和 W5 并编译标量版，再将 `analysis/v5-wasm-speed-r1/speed_opt.patch` 应用于临时 `cpp/`，以 `-msimd128` 编译 SIMD 版。

W3 的 `wasm-opt --mvp-features --enable-simd` 验证及 `llvm-objdump` 反汇编均通过。SIMD 版共 134,033 条指令，含 8,965 条标准 SIMD128 指令。标量版只使用 MVP。两版均为 32 位非共享内存，初始 32 MiB，上限 512 MiB，无 relaxed SIMD、原子指令或 pthread，运行不要求跨源隔离。

```powershell
python -B docs/js/v5/model/build-prepared.py F:\osu-diff
```

将下面的临时目录替换为脚本输出的路径。省略 `V5_ENGINE_DIR` 可核验网页现用版本。省略 `V5_REFERENCE_ROOT` 时只运行仓库内自带的 ABI 和加载器测试。

```powershell
$env:V5_ENGINE_DIR = '<Temporary build>\output\dist'
$env:V5_REFERENCE_ROOT = 'F:\osu-diff'
node --test tests/v5-wasm-prepared.mjs tests/v5-wasm-loader.mjs
```

设置 `V5_REFERENCE_ROOT` 后，测试会核对 W11、W7 构建清单、权重、发布清单和 Golden20 原谱的 SHA-256。网页预解析接口分别与 W11 标准 SIMD 及 W7 标量的文本接口逐值对照。每版以 s17 和 s29 分别运行 20 张原速谱，每颗种子包含 220 项整谱输出及 978 个 10 秒窗口，要求与对应文本接口完全一致。

发布清单提供六项参考值，包含两颗种子的公共星与原始星、s17 段位刻度、双底模公共星。两颗种子各自的完整 11 项另与 W3、W7 存档核对。W1 `windows.csv` 校验 s17 局部公共星，`abi.csv` 校验两列窗口星数、头数、起止时间、稀疏标记及最难窗。SIMD 另覆盖 1443309 超长谱的 869 窗。跨版本星数绝对误差要求小于 1e-5。合成谱覆盖 0.25 至 4.00 倍的七个速率，注册后擦除测试缓冲区，验证后续推理独立于原字节。

本版 SIMD 在 Node 24 的最大绝对误差为发布清单 1.75402e-6、W3/W7 完整输出 2.94840e-10、W1 共 1,847 窗 5.70203e-6。与 W11 标准文本接口相比，440 个整谱数值及 1,956 个分窗记录逐项一致。

发布时同步更新 `wasm-loader.js` 中的 WASM 长度与 SHA-256。胶水模块 URL 也随 WASM 摘要变化。

| 文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| ssm_v5_fp32_simd.mjs | 15,364 | `0b9249b743599eb132b90e7e17c5201442c8939129719497117599570d6f4efd` |
| ssm_v5_fp32_simd.wasm | 339,308 | `da8c55e4393c606a0c89a39983352be9487d201fd4de4a63219c38214d5ed8cb` |
| ssm_v5_fp32_scalar.mjs | 15,649 | `a619d43dd46cd4ff3389fa1ad0588dda4241fcc9476bed47bfd29e06e5cef82f` |
| ssm_v5_fp32_scalar.wasm | 357,604 | `b21cd62dc64d757448a4c2ea393f900c24b4dd790f4acc4faa2ad7846a8f3d7e` |

## 扩展接口

原有 `ssm_infer` 等接口保持兼容。W1 的 `ssm_infer_detail.patch` 提供局部窗口，`prepared.patch` 在临时源码中把文本读取与变速处理分开。`prepared.cpp` 为每个入口复用 W3 的谱面校验。所有句柄限同一单线程模块内使用。

- `ssm_prepare_chart(ptr,len)` 校验谱面并保存原始时间、长条分隔符、原列和顺序。成功返回正整数，之后可立即释放文本。失败返回 −1，通过 `ssm_last_error()` 读取错误。
- `ssm_infer_prepared(engine,id,rate,out11)` 每次重新按速率计算双时钟、动作顺序和特征，复用已解析的谱面。s17 和 s29 可以共享同一个 id。
- `ssm_infer_prepared_detail(engine,id,rate,out11,rows,capacity,count,hardest)` 的尾部参数与 W1 的 `ssm_infer_detail(engine,ptr,len,rate,...)` 一致。每行六个双精度数依次为起止毫秒、公共星、原始星、起头音数、稀疏标记。空窗两列星值为 NaN。起止时间相对第一个起头音。最后两个指针分别写入 32 位行数和从零起算的最难行索引。返回值 0 表示成功，1 表示需要扩大行容量，−1 表示错误。
- `ssm_destroy_chart(id)` 在谱面被替换或退出时释放已解析的数据。释放后的 id 永不复用。
