# 内置的 lazer 读取器

本目录的 `realm-reader.mjs` 来自 W19 的 `lazer-realm-wasm-r1` 发布包。它是独立的纯 JavaScript 模块，支持未加密的 Realm Core 22、23 和 24。构建时按发布清单验证 36,134 字节和 SHA-256。请勿把个人成绩库放在本目录。

## 接口约定

`isRealmFileHeader(bytes)` 检查 24 字节文件头的签名和版本。`readLazerClientRealm(fileOrArrayBuffer)` 异步读取文件，浏览器直接传入 File，按页读取。返回值的 `totalScores` 是全库成绩条数，`maniaScores` 仅含 mania 成绩。

导入时要求 `passed === true`、`keys === 4`、未标记 `deleted`。以 `beatmapMd5` 匹配，`dateUtcMs` 是 UTC 毫秒。使用读取器从六档判定得出的 `accuracyV1`（0–1），乘以 100 转为百分数。固定倍速 `rate` 包含自定义 `speed_change`。查表包覆盖 0.5–2.0×。跳过无有效判定、动态倍速和不支持的模组。

玩家名忽略大小写。只有大于 1 的整数才作为在线 ID。同名成绩最多只有一个在线 ID 时，离线与旧版成绩归入同一档案。若有多个在线 ID，按 ID 分开，无 ID 的成绩独列为「离线/无ID」。请在设置页核对玩家名和 ID 后再应用。缺少玩家名、原始准度越界或模组与判定统计解析失败时，跳过相应成绩并提示。数据库结构或对象链接损坏时仍停止读取。

## 授权补算

选择 lazer 的 `files/` 目录后，插件用 `beatmapFileHash`（SHA-256）直接定位谱面，再用 `beatmapMd5` 校验文件内容。缺少哈希或选择全量时，插件会检查候选文件头。读取器能关联谱面集文件时，`hasExternalStoryboard` 标记该谱面集是否包含外置故事板。

读取和拟合都在本地后台线程完成。成绩库档案只保存该账号的模型参数和统计摘要。补算缓存单独按谱面 MD5 和倍速保存 11 项模型输出，不含原始成绩、文件路径或玩家名。
