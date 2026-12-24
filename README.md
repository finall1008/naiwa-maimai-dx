# Naiwa plays maimai DX (奶蛙打舞萌 3D 物理仿真)

基于 Three.js + TypeScript + Vite + FastAPI 的奶蛙（Naiwa）游玩 maimai DX 3D 物理仿真引擎。

> **免责声明 / Disclaimer**：本项目为社区爱好者制作的开源 3D 物理与编舞仿真工具，与 SEGA Corporation 无任何关联。本仓库**不包含任何官方游戏曲目、音频、曲绘、官谱或解密密钥**；默认附带的打击音效与音符皮肤来自开源项目 [TeamMajdata/MajdataPlay](https://github.com/TeamMajdata/MajdataPlay)（GPL-3.0）。若使用本地 HDD 挂载功能，请确保你已合法持有对应游戏数据。

## 核心特性
- **Majdata.Net 在线选谱即打**：内置 [Majdata.Net](https://majdata.net/) 社区谱面搜索、榜单浏览、粘贴谱面链接直达与服务端代理缓存，点击难度即可自动规划动作并立即开打。
- **真机物理判定解耦**：8 枚实体机械外键（0–6mm 行程）+ 33 区内屏电容阵列（含 `A0..A7` 内外双判与三分支并行 WiFi 判定），完全独立于编舞规划。
- **人体生物力学约束**：解析 2-Bone IK、旋前臂胶囊防穿模、悬空 Z 轴立交防死锁、闭环躯干前倾臂展补偿，120Hz 实时审计。
- **通用真人手法编舞**：支持交替张手对拍（`dual_chord`）、双对点满圈双扫、外键+相邻 E/A 内屏合扫、多段同向弧星丝带、C0 长按中途换手接力、多圈重叠 Touch 延迟避雷、慢速滑条终点物理驻停与延迟划，并支持纯内屏模式与指定手法导入。
- **高还原 3D 视觉与开源音画资源**：联体双人机台、非对称梨形大肚奶蛙与简易火柴人双模型切换、滑条箭头模板查表与 MajdataPlay 开源皮肤及打击音效。

## Docker 部署与可选挂载自有 HDD
默认启动即可直接使用 **Majdata.Net 在线选谱** 与 **本地导入（`maidata.txt` / `.ma2`）**，也可选择以**严格只读**方式挂载你合法持有的 maimai DX HDD 目录（含 `StreamingAssets/A000` 与 `Option/Axxx`，或含 `.7z`/`A*.zip`、`.app`/`.opt` 容器的目录）以解锁本地全曲库。

```bash
cp .env.example .env
# 如需挂载本地 HDD，在 .env 中设置 MAIMAI_HDD_DIR=/path/to/maimai-hdd
docker compose up -d --build
```

- 首次挂载压缩包或 `.app`/`.opt` 容器目录时，容器后台仅抽提必需的 `Music.xml`、`.ma2`、`SoundData/music*.acb/.awb` 与 `ui_jacket_*.ab` 到 `./cache/hdd_extracted/`，后续重启直接复用缓存；
- 音频（`vgmstream-cli` + `ffmpeg` → MP3 192k，支持 Range 拖动）、曲绘（`UnityPy` → WebP）以及 Majdata.Net 点播资源均按需持久化缓存至 `./cache/`；
- 如需自定义音效或音符皮肤，可直接将同名 `.wav` / `.png` 放入 `./cache/custom_assets/sfx/` 与 `./cache/custom_assets/skins/`（或通过环境变量 `ASSET_OVERRIDE_DIR` 指定目录），无需重新构建镜像即可优先加载。

## 本地导入谱面与指定动作（`choreography.json`）
在「曲库 / 导入 → 本地导入」中可选择或一次性拖放四件套（`maidata.txt` / `.ma2` + 音频 + 曲绘 + 可选 `choreography.json`）：

- **固定时间轴模式**：附带 `choreography.json` 后跳过自动分手、优化与闭环修复，严格按作者提供的 `left` / `right` `PlannedTask[]` 驱动真实物理判定、变速、暂停、跳转与重播，并运行只读诊断（`evaluatePlan`）。
- **JSON 绑定格式**：`{ version: 1, chartSha256, difficulty, notes, left, right }`，其中 `chartSha256` 为原谱面文件原始字节的 64 位小写 SHA-256 hex，`difficulty` 与解析后 `chart.difficulty` 一致，`notes` 等于 `chart.notes.length`。校验失败将显式报错，不会静默降级。
- **恢复自动编舞**：点击「动作」旁的**移除**按钮即可立即恢复自动编舞；切换不同谱面会自动清空旧动作文件。

## 开发与测试
```bash
npm install
npm run dev
npm run build
npx tsx scripts/testAuthoredPlan.ts
npx tsx scripts/testMotion.ts
npx tsx scripts/audit.ts --simai /path/to/maidata.txt
```

## 开源协议
本项目采用 **GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later)** 开源，详见 [LICENSE](./LICENSE)；第三方开源资产与依赖声明见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
