# AGENT EXECUTION PLAN: Piano2Score (纯钢琴音频转五线谱桌面应用 v2.2)

> **System Prompt / Role Instruction for Coding Agent**:
> 你是负责开发 `Piano2Score` 桌面端应用的 AI 软件工程 Agent。
> 你的核心任务是构建一个**将纯钢琴音频（WAV/MP3/FLAC/M4A）转化为高可读性标准五线谱（MusicXML / 矢量 PDF）**的本地 PC 应用。
> 请严格按照本规范中的**目录结构、锁死版本的模型栈、严格按拓扑依赖排序的 5 步管线、带磁盘持久化的异步任务 API 契约、基于环境变量注入的动态端口握手协议、复拍子兼容的分段线性插值公式以及合规打包策略**编写代码。严禁擅自引入外部未声明的系统级依赖（如 LilyPond 或系统全局 FFmpeg）。

---

## 1. 核心架构与技术栈强制约束 (Tech Stack & Architectural Decisions)

### 1.1 核心算法与模型选型依据
* **声学转录 (Audio $\rightarrow$ Notes + Pedal)**: 采用 **`transkun==2.0.1`**（基于 Yujia Yan & Zhiyao Duan, *"Scoring Time Intervals using Non-Hierarchical Transformer for Automatic Piano Transcription"*, arXiv:2307.04305，采用 Transformer + Neural Semi-CRF 直接对音符起止区间建模）。
  * *选型依据*：在 MAESTRO v3 基准上其实测 Onset F1 达 $\sim 98.2\%$，Offset F1 显著优于传统逐帧 Onset & Frames 架构；更重要的是，其 PyPI 官方内置权重在训练阶段消除了延音踏板造成的物理音尾延长（直接回归手指真实离键时刻），同时独立输出 CC64 延音踏板事件，从源头解决了五线谱跨小节连音线泛滥的顽疾。
* **动态节拍与小节追踪 (Audio $\rightarrow$ Beats/Downbeats)**: 采用 **`beat-this==1.1.0`** (CPJKU, ISMIR 2024，PyPI 正式版，无需 DBN 后处理即可跟踪 Rubato 自由速度)。
* **符号化量化与双谱表生成**: `music21==9.1.0` + 软约束动态规划左右手分轨器 (`HandSeparator`)。
* **五线谱渲染与矢量 PDF 导出**:
  * 渲染：`OpenSheetMusicDisplay (OSMD) 1.8.x`
  * **PDF 导出主路径（强制约束）**：**严禁在后端调用 LilyPond/MuseScore CLI，也严禁依赖字体支持残缺的 `svg2pdf.js`**。PDF 导出统一采用 **Electron 原生 `webContents.printToPDF`**（前端切换到无 UI 控件的 `@media print` 专用排版视图后，由主进程直接调用 Chromium 内核打印引擎输出内嵌 Bravura 音乐字体的 100% 矢量 PDF）。
* **音频解码与播放同步**:
  * 后端解码：随包内置 **FFmpeg（LGPLv2.1 `shared` 动态链接构建，含配套动态库）**，所有输入音频统一通过 `ffmpeg` 子进程解码并重采样为 `44100 Hz, Mono, float32 PCM WAV` 供后续管线读取。
  * 前端播放：`Wavesurfer.js v7` (原曲播放与波形) + `@tonejs/midi` + `Tone.js` (五线谱合成音对比试听)。

---

## 2. 项目目标目录结构 (Target Directory Tree)

Agent 在初始化项目时必须严格创建以下文件树（注意 `pipeline/` 下 `step1` 至 `step5` 已按严格的数据依赖拓扑顺序排列）：

```text
piano2score/
├── package.json
├── scripts/
│   ├── fetch_models.py              # 下载并 SHA256 强校验模型权重与 LGPL shared 版 FFmpeg
│   └── build_python_env.py          # 执行 conda-pack 并修复 Windows 路径与激活脚本
├── docs/
│   └── ui_design.html               # 极简直观版 UI 交互原型参考 (供前端样式与交互还原)
├── resources/                       # 随安装包分发的二进制、动态库、许可证与离线模型权重
│   ├── bin/
│   │   ├── win-x64/                 # 解压自 ffmpeg-n7.0-latest-win64-lgpl-shared-7.0.zip/bin
│   │   │   ├── ffmpeg.exe
│   │   │   ├── avcodec-61.dll       # 及同目录其余 avformat/avutil/swresample 等配套 DLL
│   │   │   └── LICENSE.txt          # LGPLv2.1 合规声明文件
│   │   └── mac-arm64/
│   │       ├── ffmpeg               # LGPLv2.1 shared 构建及配套 .dylib
│   │       └── LICENSE.txt
│   └── models/                      # 离线预置权重 (由 scripts/fetch_models.py 强校验)
│       ├── transkun_v2.pt           # Transkun 2.0.1 权重 (~50.8 MB, MIT License)
│       └── beat_this_final0.ckpt    # Beat This 1.1.0 final0 权重 (~78.0 MB, MIT License)
├── electron/
│   ├── main.ts                      # 主进程：环境变量注入 Token、握手核验、printToPDF 导出与进程守护
│   └── preload.ts                   # 暴露安全 IPC 接口 (getBackendConfig, selectAudioFile, exportPdf)
├── src/                             # 前端极简直观 UI (React 18 + TS + Tailwind)
│   ├── App.tsx                      # 主视图状态机 (导入态 -> SSE 进度态 -> 乐谱校对态)
│   ├── components/
│   │   ├── TopPlayerBar.tsx         # 播放控制 + [只听原曲 | 同时对比听 | 只听五线谱] 切换 + 导出触发
│   │   ├── SheetCanvas.tsx          # OSMD 五线谱画布 + 音符点击悬浮气泡 + @media print 打印排版容器
│   │   ├── AudioSyncStrip.tsx       # 底部音频波形条 + 分段线性时间游标同步
│   │   └── QuickFixSidebar.tsx      # 右侧极简面板 (AI 低置信度音符确认卡 + 全局调号/拍号/简洁度)
│   ├── utils/
│   │   └── timeMap.ts               # 核心：物理秒数 (sec) <-> 乐谱拍数 (quarterLength) 正反向分段线性插值
│   └── types/
│       └── api.ts                   # 前后端严格对齐的 TypeScript 接口定义
└── backend/                         # Python 本地推理引擎
    ├── requirements-lock.txt        # 严格锁死版本的依赖清单
    ├── server.py                    # FastAPI 入口 (Token 鉴权中间件 + 动态端口握手 + 父进程创建时间戳看门狗)
    ├── job_store.py                 # 任务状态管理与磁盘持久化 ({job_dir}/events_state.json)
    ├── pipeline/
    │   ├── __init__.py
    │   ├── step0_audio_decode.py    # 路径安全校验 + 调用内置 LGPL ffmpeg 解码标准 PCM WAV
    │   ├── step1_transcribe.py      # 调用 transkun 输出原始 notes (含后验概率) + sustain pedals
    │   ├── step2_beat_track.py      # 调用 beat_this 提取节拍/小节线 + 启发式拍号 + 构建复拍子兼容的 q(t) 映射
    │   ├── step3_clean_and_grace.py # 依赖 step2 的局部拍长 T_beat 与网格偏离度，执行重叠修剪与相对装饰音识别
    │   ├── step4_hand_split.py      # 基于软跨度惩罚与声部平滑度的 Viterbi 左右手分离
    │   └── step5_to_xml.py          # 使用 music21 构建含标准 Ped./* 记号与调号识别的双谱表 MusicXML
    └── benchmarks/                  # 准确率回归评测闭环
        ├── evaluate_pipeline.py     # 基于 mir_eval 计算指标与符号可读性门槛
        └── synthetic_fixtures/      # 随仓 CC0 合成钢琴测试集 (供 CI 自动化回归，不依赖外部版权数据)
```

---

## 3. 工程分发、依赖矩阵与合规规范 (Packaging, Matrix & Licensing)

### 3.1 目标系统与硬件加速策略
* **Windows (x64)**:
  * **Standard CPU 版 (默认分发)**：**纯 `CPU (MKL / OpenMP)`**（使用 PyTorch 官方 CPU wheel，严禁引入已弃用且版本互斥的 `torch-directml`；开启 `torch.set_num_threads(os.cpu_count())`，3 分钟曲目推理约 $25\sim 40\text{ s}$）。
  * **Pro GPU 版 (独立构建 Target)**：**`CUDA 12.1`**（使用 `torch==2.4.1+cu121`，3 分钟曲目推理 $< 4\text{ s}$）。
* **macOS (Apple Silicon `arm64`)**:
  * 原生启用 `torch.device("mps")` 硬件加速，若算子不支持则自动回退 `CPU`（`PYTORCH_ENABLE_MPS_FALLBACK=1`）。

### 3.2 `conda-pack` 构建与 Windows 已知坑规避 (`scripts/build_python_env.py`)
1. 使用 `micromamba` 创建 `python=3.10.14` 环境并安装 `backend/requirements-lock.txt`。
2. 执行 `conda-pack --ignore-missing-files -o runtime-python.tar.gz` 并解压至短路径 `C:\p2s_env`（规避 Windows `MAX_PATH 260` 字符限制）。
3. **关键规避**：Electron 拉起子进程时**严禁调用 `Scripts/activate.bat`**（其在包含空格或中文的用户目录下极易失败）。主进程直接调用 `<extraResources>/python-runtime/python.exe`，并通过 `spawn` 的 `env` 显式注入：
   * `PATH`: 拼接 `python-runtime`、`python-runtime/Library/bin`、`python-runtime/Scripts` 以及 `resources/bin/<platform>`
   * `PYTHONNOUSERSITE`: `"1"`（彻底隔离用户本机 Python 环境污染）
   * `PYTORCH_ENABLE_MPS_FALLBACK`: `"1"`

### 3.3 随包资源、模型权重与 LGPL 合规校验 (`scripts/fetch_models.py`)
| 组件 | 制品来源 | 许可证 | 合规与校验要求 |
| :--- | :--- | :--- | :--- |
| **FFmpeg** | `BtbN/FFmpeg-Builds` (`ffmpeg-n7.0-latest-win64-lgpl-shared-7.0.zip`) | **LGPL v2.1** | 必须使用 `lgpl-shared` 动态链接构建（满足 LGPL 允许用户替换动态库的合规要求），严禁使用含 `gpl`/`nonfree` 的构建；将 `bin/` 下 `ffmpeg.exe` 与全部 `.dll` 及 `LICENSE.txt` 随包分发，强校验压缩包 SHA256。 |
| **Transkun V2** | `transkun==2.0.1` wheel 内置 `pretrained/2.0.pt` | **MIT License** | 构建期提取至 `resources/models/transkun_v2.pt` 并强校验 SHA256。 |
| **Beat This!** | CPJKU 官方 `final0.ckpt` | **MIT License** | 构建期下载至 `resources/models/beat_this_final0.ckpt` 并强校验 SHA256。 |

### 3.4 锁死版本的兼容矩阵 (`backend/requirements-lock.txt`)
```txt
# Web & Async Server
fastapi==0.115.0
uvicorn==0.30.6
sse-starlette==2.1.3
pydantic==2.9.2
psutil==6.0.0

# Core Deep Learning (CPU Build uses default PyPI index; CUDA Build appends --extra-index-url https://download.pytorch.org/whl/cu121)
torch==2.4.1
torchaudio==2.4.1
numpy==1.26.4
scipy==1.14.1

# Piano Transcription & Beat Tracking (Locked Versions)
transkun==2.0.1
beat-this==1.1.0
einops==0.8.0
soxr==0.5.0.post1
rotary-embedding-torch==0.8.3
tqdm==4.66.5

# Symbolic Music & Evaluation
music21==9.1.0
mir_eval==0.7
pretty_midi==0.2.10
```

---

## 4. 进程生命周期、环境变量 Token 注入与双向握手协议 (Sidecar Lifecycle & Security)

1. **环境变量注入 Token 与双向防伪握手**：
   * Electron 主进程生成随机 32 字节十六进制 `authToken`，并在应用私有数据目录 `{appData}/Piano2Score/runtime/`（而非全局公共 Temp 目录）创建唯一握手文件路径 `handshakePath`。
   * **禁止通过命令行参数传递 Token**（防止其他本地进程通过 `wmic process` 或 `ps aux` 窃取命令行参数）。主进程将 `P2S_AUTH_TOKEN: authToken` 通过 `child_process.spawn` 的 `env` 环境变量注入子进程：
     `python -m backend.server --handshake-file <handshakePath> --parent-pid <process.pid> --data-dir <appDataPath>`
   * `server.py` 从 `os.environ["P2S_AUTH_TOKEN"]` 读取密钥，绑定 `("127.0.0.1", 0)` 获取系统分配的空闲端口 `free_port`，启动后向 `handshakePath` 原子写入包含 Token SHA256 摘要的握手载荷：
     ```json
     {
       "port": 54321,
       "pid": 19284,
       "token_sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
       "status": "ready"
     }
     ```
   * Electron 主进程读取握手文件后，校验 `token_sha256 === sha256(authToken)` 通过后方才发起后续通信，并立即删除磁盘上的握手临时文件。
2. **本地 API 鉴权与路径安全边界**：
   * **鉴权中间件**：`server.py` 校验所有 `/api/v1/*` 请求（`/health` 除外）。普通 HTTP 请求必须携带 Header `X-P2S-Token: <authToken>`；由于浏览器原生 `EventSource` 不支持自定义 Header，SSE 接口 `/api/v1/jobs/{job_id}/events` 支持通过 Query 参数 `?token=<authToken>` 鉴权。
   * **音频路径安全校验 (`step0_audio_decode.py`)**：严禁盲目读取任意文件。后端接收到 `audio_path` 后，必须校验：(a) 扩展名属于 `{.wav, .mp3, .flac, .m4a, .ogg, .aac}`；(b) 规范化路径非符号链接或设备文件；(c) 读取前 12 字节校验常见音频容器 Magic Bytes（如 `RIFF`, `ID3`, `fLaC`, `ftyp` 等）。
3. **防 PID 复用看门狗 (Watchdog)**：
   * `server.py` 启动时立即记录 `expected_create_time = psutil.Process(parent_pid).create_time()`。
   * 后台守护线程每 $2\text{ s}$ 检查一次：若 `not psutil.pid_exists(parent_pid)` **或者** `abs(psutil.Process(parent_pid).create_time() - expected_create_time) > 1.0`（说明原 Electron 进程已死且 PID 被操作系统复用于新进程），Python 立即调用 `os._exit(0)` 自毁。
4. **磁盘持久化与崩溃无损恢复 (`job_store.py`)**：
   * 每个任务完成 `step4` 后，必须将符号化中间状态（音符列表、踏板区间、`time_map`、拍号/调号）序列化写入 `{data_dir}/jobs/{job_id}/events_state.json`。
   * 若 Python 子进程因异常被主进程重启，前端随后发来的 `POST /api/v1/jobs/{job_id}/requantize` 若发现内存无此 `job_id`，自动从磁盘加载 `events_state.json` 继续执行重排，绝不向前端返回 `404`。

---

## 5. 核心算法与数学规范 (Core Algorithmic Pipeline)

> **管线执行顺序说明**：为了使装饰音判定与残余音尾修剪能够使用局部节拍周期 $T_{\text{beat}}$ 和量化网格偏离度 $|\Delta q|$，管线严格按 `step1 (转录)` $\rightarrow$ `step2 (节拍追踪与时间映射)` $\rightarrow$ `step3 (踏板清理与装饰音识别)` $\rightarrow$ `step4 (左右手分离)` $\rightarrow$ `step5 (MusicXML 生成)` 的拓扑顺序执行。

### 5.1 声学转录与全局置信度计算 (`step1_transcribe.py`)
1. 调用 `transkun` 获取音符事件 $N = \{n_i = (\text{pitch}_i, t_{\text{on}, i}, t_{\text{off}, i}, v_i, p_{\text{conf}, i})\}$ 及延音踏板区间 $P$。
2. **全局置信度 (`acc_confidence_estimate`) 明确定义**：
   * 若底层模型返回每个音符的后验概率 $p_{\text{conf}, i} \in (0, 1]$，则定义为算术均值：
     $$\text{acc\_confidence\_estimate} = \frac{1}{|N|} \sum_{i=1}^{|N|} p_{\text{conf}, i}$$
   * 若未直接暴露逐音符概率，则在 `step4` 完成后基于音符与节拍网格的归一化偏离度 $\delta_i$ 及左右手分离边际概率合成：$p_{\text{conf}, i} = \exp(-2.0 \cdot \delta_i) \cdot p_{\text{hand\_margin}, i}$。

### 5.2 动态节拍网格、复拍子步长定义与双向分段线性映射 (`step2_beat_track.py`)
1. 调用 `beat_this` 获得节拍时刻序列 $B = [b_0, b_1, \dots, b_{M-1}]$（单位：秒）与强拍（小节线）序列 $D \subset B$。
2. **启发式拍号估计（诚实边界与回退机制）**：
   * 统计相邻两个 Downbeat 之间的节拍数众数 $K = \text{mode}(\text{beats\_per\_bar})$。
   * 对每拍内部做 $1/2$ 细分点与 $1/3$（三连音）细分点的音头对齐能量比 $R_{3/2}$：
     * 若 $K = 3$：默认输出 `"3/4"`；
     * 若 $K = 2$：当 $R_{3/2} > 1.35$ 时输出 `"6/8"`，否则输出 `"2/4"`；
     * 若 $K = 4$：当 $R_{3/2} > 1.35$ 时输出 `"12/8"`，否则默认输出 `"4/4"`；
     * 其他非常规情况一律安全回退为 `"4/4"`，并将响应字段标记为 `"time_signature_is_heuristic": true`，供用户在右侧栏通过 `override_time_signature` 一键修正。
3. **单拍四分音符增量 ($\Delta q_{\text{beat}}$) 与复拍子容量对齐（关键数学约束）**：
   * `beat_this` 在 `6/8` ($K=2$) 和 `12/8` ($K=4$) 曲目中输出的每个节拍对应一个**附点四分音符（Dotted Quarter Note，等于 3 个八分音符 = $1.5\text{ quarterLength}$）**；而在单纯拍（`2/4`, `3/4`, `4/4`）中对应一个**四分音符（$1.0\text{ quarterLength}$）**。
   * 因此，记谱单拍的 `quarterLength` 步长 $\Delta q_{\text{beat}}$ 必须根据当前生效的拍号确定：
     $$\Delta q_{\text{beat}} = \begin{cases} 1.5, & \text{if time\_signature} \in \{\text{"6/8"}, \text{"9/8"}, \text{"12/8"}\} \\ 1.0, & \text{otherwise (e.g., "2/4", "3/4", "4/4")} \end{cases}$$
   * 第 $k$ 个节拍对应的累积四分音符坐标为 $q_k = k \cdot \Delta q_{\text{beat}}$。由此保证 `6/8` 每小节恰好为 $2 \times 1.5 = 3.0\text{ ql}$，`12/8` 每小节恰好为 $4 \times 1.5 = 6.0\text{ ql}$，与 `music21` 的小节容量完全吻合，避免小节欠满或溢出产生碎休止符。
   * **术语统一约定**：API 输出的 `time_map[].beat`（如 $1, 2, \dots, K$）以及 `average_bpm` 均以**记谱拍（Tactus Beat，即复拍子中以附点四分音符为一拍，与谱头 `♩. = 66` 记法一致）**为单位。
4. **正反向分段线性时间映射 ($t \leftrightarrow q$)**：
   * 给定物理时间 $t$，当 $b_k \le t < b_{k+1}$ 时，记局部一拍物理时长为 $T_{\text{beat}, k} = b_{k+1} - b_k$，其对应的乐谱 `quarterLength` 坐标 $q(t)$ 为：
     $$q(t) = q_k + \Delta q_{\text{beat}} \cdot \frac{t - b_k}{b_{k+1} - b_k}$$
   * 曲首弱起（$t < b_0$）与曲尾（$t \ge b_{M-1}$）分别使用首两拍与末两拍的局部斜率线性外推。
   * 后端输出 `time_map` 锚点数组，前端 `src/utils/timeMap.ts` 实现完全对称的二分查找分段线性插值，实现 Rubato 变速下的零漂移游标同步。

### 5.3 同声部残余重叠修剪与相对装饰音识别 (`step3_clean_and_grace.py`)
1. **基于局部拍长 $T_{\text{beat}}$ 的相对装饰音（Grace Note）判据**：
   * 利用 `step2` 已求出的音符所在拍周期 $T_{\text{beat}}$（秒）以及音符起点距最近量化网格点的偏差 $|\Delta q(n_i)|$。
   * 若 $n_i$ 同时满足以下 3 个相对条件（**不限制音高跨度，支持肖邦式大跨度远距离倚音**），则标记 `is_grace = True`，不占用主拍网格时值：
     1. 物理时值极短：$t_{\text{off}, i} - t_{\text{on}, i} \le \min(0.10\text{ s}, 0.18 \cdot T_{\text{beat}})$；
     2. 紧贴后继主音 $n_{\text{main}}$：$0.015\text{ s} \le t_{\text{on, main}} - t_{\text{on}, i} \le 0.20 \cdot T_{\text{beat}}$ 且 $v_i < v_{\text{main}}$；
     3. $n_{\text{main}}$ 比 $n_i$ 更接近量化网格点（$|\Delta q(n_{\text{main}})| < |\Delta q(n_i)|$）。
2. **同声部残余重叠修剪**：若非装饰音 $n_i$ 与相近音区（$|\text{pitch}_i - \text{pitch}_k| \le 12$）的后继音符 $n_k$ 满足 $t_{\text{on}, k} < t_{\text{off}, i}$ 且 $t_{\text{on}, k} - t_{\text{on}, i} \ge 0.05\text{ s}$，截断符号音尾：$t_{\text{sym\_off}, i} = \min(t_{\text{off}, i}, t_{\text{on}, k})$。

### 5.4 左右手声部分离动态规划 (`step4_hand_split.py`)
1. 将音头间距 $< 30\text{ ms}$ 的非装饰音聚类为同时发声簇 $C_t$。
2. 对每个簇寻找分割点（将簇拆分为左手集合 $L_t$ 与右手集合 $R_t$），通过 Viterbi 动态规划最小化全局序列代价：
   $$\mathcal{L} = \sum_{t} \Big( \text{SpanCost}(L_t) + \text{SpanCost}(R_t) + w_{\text{vl}} \cdot \text{VoiceLeadingCost}(L_{t-1}, L_t, R_{t-1}, R_t) + w_{\text{bias}} \cdot \text{PitchCenterCost}(L_t, R_t) \Big)$$
3. **软化跨度代价函数 (`SpanCost`) — 支持十度及宽跨度浪漫派曲目**：
   设单手簇的音高跨度为 $s = \max(H_t) - \min(H_t)$（若 $|H_t| \le 1$ 则 $s = 0$）：
   $$\text{SpanCost}(H_t) = \begin{cases} 0, & s \le 12 \text{ (八度以内无惩罚)} \\ 1.5 \cdot (s - 12)^2, & 12 < s \le 16 \text{ (九度至十度施加平滑二次软惩罚，允许肖邦/拉赫十度伴奏)} \\ 24.0 + 15.0 \cdot (s - 16)^2, & 16 < s \le 21 \text{ (十一度以上强惩罚，仅在双手音区极端远离时允许)} \\ 10^4, & s > 21 \text{ (物理极限软封顶，绝不使用 } +\infty \text{ 以防 DP 图断路)} \end{cases}$$
4. **低置信度复核标记**：若某音符归入左手与归入右手的局部最优路径代价差 $< 15\%$，或 $p_{\text{conf}, i} < 0.75$，标记 `"needs_review": true`。

### 5.5 双谱表生成、调号估计与高兼容性踏板记号 (`step5_to_xml.py`)
1. **调号启发式估计**：使用 `music21.analysis.discrete.KrumhanslSchmuckler` 对全曲音高时值直方图估计调号，并在 API 输出中标记 `"key_is_heuristic": true`，支持用户在右侧面板一键覆盖。
2. **OSMD 踏板兼容性规避**：由于 OSMD 对 MusicXML `<direction-type><pedal type="start" line="yes"/></direction-type>` 在跨行处存在渲染重叠 Bug，v1 统一在左手低音谱表下方插入标准文本表情记号：踏板踩下处插入斜体加粗 `music21.expressions.TextExpression("Ped.")`，抬起处插入 `"*"`。

---

## 6. 前后端 API 契约 (FastAPI Unified Specification)

> **路径与鉴权强制要求**：所有接口统一以 `/api/v1` 为前缀，且必须通过 `X-P2S-Token` Header 或 `?token=` Query 参数校验。

### 6.1 `GET /api/v1/health`
* **Response (`200 OK`)**:
```json
{ "status": "ok", "device": "cuda", "models_loaded": true }
```

### 6.2 `POST /api/v1/jobs` (异步创建转录任务)
* **Request Body**:
```json
{
  "audio_path": "D:/Music/chopin_op9_no2.mp3",
  "quantize_grid": "1/16",
  "simplicity_mode": "standard",
  "enable_pedal_clean": true
}
```
* **Response (`202 Accepted`)**:
```json
{ "job_id": "job_7f9a2b", "status": "queued" }
```

### 6.3 `GET /api/v1/jobs/{job_id}/events?token=<authToken>` (SSE 实时进度流)
* **SSE Event Stream**:
```text
event: progress
data: {"stage": "decode", "percent": 10, "message": "正在使用内置 LGPL FFmpeg 解码音频..."}

event: progress
data: {"stage": "transcribe", "percent": 50, "message": "正在运行 Transkun V2 提取音符与延音踏板..."}

event: progress
data: {"stage": "beat_track", "percent": 75, "message": "正在运行 Beat This 分析自由速度与小节线..."}

event: progress
data: {"stage": "quantize", "percent": 90, "message": "正在分离左右手声部并排版五线谱..."}

event: completed
data: {"job_id": "job_7f9a2b", "result_url": "/api/v1/jobs/job_7f9a2b/result"}
```

### 6.4 `GET /api/v1/jobs/{job_id}/result` (获取完整乐谱与同步映射表)
* **Response (`200 OK`)**:
```json
{
  "job_id": "job_7f9a2b",
  "detected_key": "Eb Major",
  "key_is_heuristic": true,
  "detected_time_signature": "12/8",
  "time_signature_is_heuristic": true,
  "average_bpm": 66.0,
  "acc_confidence_estimate": 0.962,
  "musicxml_content": "<?xml version=\"1.0\" encoding=\"UTF-8\"?>...",
  "time_map": [
    { "sec": 0.42, "ql": 0.0, "measure": 1, "beat": 1 },
    { "sec": 1.33, "ql": 1.5, "measure": 1, "beat": 2 }
  ],
  "notes_metadata": [
    {
      "id": "note_104",
      "pitch": "F5",
      "midi": 77,
      "measure": 2,
      "beat": 1.0,
      "onset_sec": 14.20,
      "duration_ql": 0.25,
      "hand": "right",
      "confidence": 0.68,
      "needs_review": true
    }
  ]
}
```

### 6.5 `POST /api/v1/jobs/{job_id}/requantize` (基于磁盘状态恢复的快速重排)
当用户在前端修改单个音符属性或切换调号/拍号时调用。若内存未命中则自动从 `{data_dir}/jobs/{job_id}/events_state.json` 恢复状态；若用户覆盖了 `override_time_signature`（例如从 `4/4` 改为 `12/8`），则按 `§5.2` 重新计算 $\Delta q_{\text{beat}}$ 与 `time_map` 后执行 `step5_to_xml.py`。
* **性能 SLA**：常规曲目（$\le 120$ 小节）响应时间 `< 400 ms`，长曲（$> 200$ 小节）响应时间 `< 800 ms`。
* **Request Body**:
```json
{
  "override_key": "Eb Major",
  "override_time_signature": "12/8",
  "simplicity_mode": "standard",
  "note_patches": [
    { "id": "note_104", "hand": "left", "midi_offset": 0, "deleted": false }
  ]
}
```
* **Response (`200 OK`)**: 返回更新后的 `musicxml_content`、`time_map` 与 `notes_metadata`。

---

## 7. 准确率回归评估闭环与版权合规 (`backend/benchmarks/evaluate_pipeline.py`)

为兼顾 CI 自动化验证、真实录音鲁棒性与数据集版权合规，评测闭环分为两层：

1. **Tier-1 随仓合成确定性回归集 (`synthetic_fixtures/`, CC0 协议)**:
   * 由脚本使用标准正弦/钢琴包络合成 3 首已知 Ground Truth MIDI 的音频（包含：标准四四拍练习曲、含十度左手跨度的 `12/8` 拍 Rubato 夜曲片段、含快速装饰音与延音踏板的片段），直接提交在代码仓库中供每次代码修改自动回归。
2. **Tier-2 本地可选真实录音评测 (MAESTRO v3 Subset)**:
   * **版权红线说明**：MAESTRO 数据集受 **CC BY-NC-SA 4.0（非商业性使用）** 约束，**严禁将任何 MAESTRO 音频或 MIDI 文件打包进应用安装包或上传至商业私有仓库**。仅通过环境变量 `MAESTRO_LOCAL_DIR` 在开发者本机存在时触发评测。
3. **量化验收门槛 (Pass Criteria)**:
   * **声学音头准确率 (`mir_eval.transcription.precision_recall_f1_overlap`, 容差 $\pm 50\text{ ms}$)**：Tier-1 合成集 `Onset F1 >= 95.0%`；Tier-2 真实 Rubato 录音集 `Onset F1 >= 93.5%`。
   * **节拍追踪准确率 (`mir_eval.beat.f_measure`, 容差 $\pm 70\text{ ms}$)**：`Beat F1 >= 88.0%`。
   * **符号谱面可读性硬指标 (Symbolic Sanity Gate)**：
     * **碎休止符密度**：生成的 `MusicXML` 中，时值 $\le 1/32$ 的休止符占比 $\le 3.5\%$。
     * **极端跨度控制率**：单手同时发声跨度 $> 16$ 半音（超过十度）的小节数占比 $\le 2.0\%$（既允许合法的十度伴奏，又防止左右手大面积分轨错乱）。

---

## 8. Agent 分步开发与验收清单 (Step-by-Step Execution Checklist)

- [ ] **Step 1 (合规资源拉取)**: 实现并运行 `scripts/fetch_models.py`，下载 LGPLv2.1 `shared` 版 `ffmpeg`（含全部 `.dll`/`.dylib` 动态库与 `LICENSE.txt`）、提取 `transkun_v2.pt` 与 `beat_this_final0.ckpt`，完成 SHA256 强校验。
- [ ] **Step 2 (核心算法管线与回归测试)**: 严格按拓扑顺序实现 `backend/pipeline/step0` 至 `step5`（含复拍子 $\Delta q_{\text{beat}} = 1.5$ 步长对齐、基于 $T_{\text{beat}}$ 的相对装饰音判据、软跨度 DP 与 `Ped./*` 表情记号），运行 `python -m backend.benchmarks.evaluate_pipeline` 确保 Tier-1 回归集全部 PASS。
- [ ] **Step 3 (环境变量鉴权、持久化与异步 API)**: 实现 `backend/server.py` 与 `job_store.py`，编写集成测试验证：(a) `P2S_AUTH_TOKEN` 通过环境变量传递且握手文件 `token_sha256` 校验一致；(b) 未带 `authToken` 请求返回 `401`；(c) 模拟子进程重启后调用 `/requantize` 仍能从磁盘 `events_state.json` 成功恢复并在 `< 800 ms` 内返回。
- [ ] **Step 4 (极简前端与零漂移音画同步)**: 严格参照 `docs/ui_design.html` 还原 UI。实现 `src/utils/timeMap.ts` 分段线性正反向插值，验证播放原曲时 OSMD 游标在变速乐段精准同步，且点击音符弹出悬浮修改气泡。
- [ ] **Step 5 (原生矢量 PDF 导出与打包)**: 实现 `@media print` 乐谱打印样式与 Electron `webContents.printToPDF` 导出链路；运行 `scripts/build_python_env.py` 与 `electron-builder` 完成免安装依赖的桌面端打包。