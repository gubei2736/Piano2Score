# Piano2Score

一款面向**纯钢琴独奏音频**的本地桌面端自动扒谱与五线谱校对工具，基于 Electron + React + FastAPI + Transkun V2 + Beat This! 构建，全流程离线运行，支持一键将钢琴录音转换为可交互编辑的双谱表五线谱、MIDI 瀑布流及高清 PDF / MusicXML / 分手 MIDI 乐谱。

---

## 核心特性

### 1. 端到端本地钢琴转录流水线
- **音频解码 (`step0_audio_decode.py`)**：内置 LGPL FFmpeg 解码常见音频格式（WAV / MP3 / FLAC / M4A / OGG / AAC）。
- **音符与踏板转录 (`step1_transcribe.py`)**：集成 Transkun V2 模型提取钢琴音符起止时间、力度与延音踏板区间，并对踏板断点与尾音进行上下文缝合与噪点过滤。
- **动态节拍与拍号分析 (`step2_beat_track.py`)**：使用 Beat This! 跟踪自由速度（Rubato）拍点与强拍，融合声学与符号特征自动推断常见拍号（`2/4`、`3/4`、`4/4`、`6/8`、`9/8`、`12/8`），并支持长休止后强拍重对齐与手动强拍相位偏移。
- **装饰音与重影清理 (`step3_clean_and_grace.py`)**：自动识别短时值倚音候选并滤除踏板残余泛音杂音。
- **左右手声部分离 (`step4_hand_split.py`)**：基于软跨度 Viterbi 动态规划分离左右手声部，支持双手交叉（Hand Crossing）织体并自动标注低置信度/交界待确认音符。
- **大谱表制谱与排版 (`step5_to_xml.py`)**：通过 `music21` 生成标准双谱表 MusicXML，支持单手双声部（Voice 1 / Voice 2）、强弱力度记号、跳音标记、极繁调号等音优选（如 `C# Major` 自动归一化为 `Db Major`）、同小节八度拼写一致性优化，以及标准原版 / 初学者简化版双模式切换。

### 2. 双视图交互工作台与音色播放
- **五线谱视图 (`SheetCanvas.tsx`)**：基于 OpenSheetMusicDisplay（OSMD）的矢量五线谱渲染，支持 `Alt + 滚轮` 无损缩放、深浅护眼纸张切换、实时小节游标跟随与点击选音编辑。
- **MIDI 瀑布流视图 (`MidiWaterfallCanvas.tsx`)**：60fps Canvas 88 键瀑布流与交互式钢琴键盘，支持鼠标长按持续发声、滑动连奏（Glissando）、Web MIDI 实体键盘录入与编辑模式手动补音。
- **多轨同步播放 (`AudioSyncStrip.tsx` / `TopPlayerBar.tsx`)**：集成 WaveSurfer.js 声波对照轨与 Tone.js Salamander Grand Piano 采样器（带压缩与混响总线及踏板延音计算），支持「原曲」「原曲 + 五线谱同听」「五线谱」三模式切换及 `0.25x - 2.50x` 自定义倍速播放。

### 3. 精细编辑、撤销与多格式导出
- **音符级与全局级编辑**：支持单音左右手切换、升降半音、修改时值、微调拍位、同拍位补音、删除；支持全局切换调号、拍号、速度（BPM）、繁简度与强拍小节线偏移（`-1 拍` / `+1 拍`）。
- **多步撤销与暂存**：后端维护 30 步轻量快照栈，支持 `Ctrl+Z` / `Ctrl+Y` 撤销重做以及曲目草稿本地暂存恢复。
- **多格式导出**：支持动态排页填满页面的高清 A4 PDF 乐谱、标准 `.musicxml` 与左右手分轨 `.mid` 导出。

### 4. 本地 Agent 自动校对控制接口
- 后端提供带随机 Token 鉴权（`X-P2S-Token`）的本地 HTTP API，右侧栏「Agent」面板支持一键复制连接配置与校对提示词：
  - `GET /api/v1/jobs/{job_id}/reviews`：返回待确认音符与结构化 `suggestion`（含 `evidence`、`alternative` 与 `audio_check_recommended`）。
  - `POST /api/v1/jobs/{job_id}/notes/verify`：服务端直接计算并缓存基频/泛音 SNR 与起音跃迁频谱证据。
  - `GET /api/v1/jobs/{job_id}/reference`：基于 `source_audio_hash` 查询同源历史任务参考。
  - `POST /api/v1/jobs/{job_id}/reviews/validate` & `POST /api/v1/jobs/{job_id}/reviews/resolve`：基于 OpenAPI `oneOf` 强校验、支持干跑预检、`Idempotency-Key` 幂等重放与乐观锁 `expected_revision`。
  - `GET /api/v1/jobs/{job_id}/events` & `GET /api/v1/agent/events`：同时兼容前端 SSE 实时同步与非阻塞 `?since=` 游标轮询。

---

## 目录结构

```text
Piano2Score/
├── backend/
│   ├── server.py               # FastAPI 本地推理与 Agent 控制接口
│   ├── job_store.py            # 任务状态持久化、事件流与幂等缓存
│   ├── pipeline/               # step0 ~ step5 转录制谱流水线及频谱核验模块
│   ├── benchmarks/             # 合成基准测试集与评估脚本
│   ├── requirements-lock.txt   # 后端 Python 运行时依赖
│   └── requirements-dev.txt    # 测试与本地开发依赖
├── electron/
│   ├── main.ts                 # Electron 主进程（单实例、Sidecar 管理、PDF 导出、剪贴板 IPC）
│   └── preload.ts              # 安全预加载桥接脚本
├── src/
│   ├── App.tsx                 # 工作台主状态与音频引擎编排
│   ├── components/             # 五线谱、MIDI 瀑布流、播放条、波形轨与校对侧边栏
│   ├── utils/                  # 时间映射、分页排布、Web MIDI 封装
│   └── types/                  # 前后端接口与全局 IPC 类型定义
├── scripts/
│   ├── fetch_models.py         # 下载并 SHA256 校验离线模型与 FFmpeg
│   └── build_python_env.py     # 构建独立打包 Python 运行时环境
└── tests/
    └── test_pipeline_and_server.py
```

---

## 快速开始

### 环境要求
- Node.js 18+ 与 npm
- Python 3.10（推荐 Conda 虚拟环境），支持 CUDA GPU 加速或 CPU 推理

### 1. 安装依赖

```bash
# 安装前端与 Electron 依赖
npm install

# 安装后端 Python 依赖与测试依赖
pip install -r backend/requirements-lock.txt
pip install -r backend/requirements-dev.txt
```

### 2. 下载离线模型与 FFmpeg

模型权重（Transkun V2、Beat This!）及内置 FFmpeg 不随源码仓库分发，请运行校验脚本自动获取：

```bash
python scripts/fetch_models.py
```

### 3. 本地开发运行

```bash
# 同时启动 Vite 开发服务器与 Electron 桌面端
npm run dev
```

### 4. 测试与打包构建

```bash
# 运行后端流水线与 API 单元测试
pytest tests/test_pipeline_and_server.py -q

# 前端类型检查、Vite 构建与 Electron 编译
npm run build

# 打包为轻量安装版（Windows NSIS 安装包，不含大模型与运行时，首次启动按需下载并支持自定义目录）
npm run dist:installer

# 打包为全离线免安装目录版（输出至 release/win-unpacked）
npm run pack

# 打包安装包（Windows NSIS / macOS DMG）
npm run dist
```

---

## 说明

- 本项目专为**纯钢琴独奏音频**设计，暂不包含多乐器人声分离模块；导入带鼓点或人声的混音音频会产生非钢琴噪点。
- 模型权重及运行缓存均存储在本地，不上传任何用户音频数据。
