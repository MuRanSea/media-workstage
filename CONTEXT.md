# Domain Glossary (CONTEXT.md)

This file is the canonical domain model glossary for `media-workstage`. Use these exact terms across code, issues, tickets, and architecture documentation.

---

### Core Concepts

- **Project (工程)**:
  A self-contained folder on disk under the projects root (`./projects` by default) holding one `CanvasWorkspace` (`project.json`: cards + viewport + revision) and the `TaskAsset` files its tasks produced (`assets/`). Card media paths are relative to the project folder, so a project can be copied or moved as a unit. `MediaTask.project_id` links a task to the project whose folder receives its outputs. See ADR 0003.

- **Projects Root (工程目录)**:
  The folder holding every Project, one subfolder each. In the desktop app it is chosen in settings; changing it only switches where the app looks and never moves existing Projects.
  _Avoid_: 工程根目录, workspace dir

- **Data Directory (数据目录)**:
  The folder holding the app's own data that belongs to no Project: the database (Providers, tasks, settings) and outputs of tasks run outside a Project. Chosen in settings in the desktop app; changing it, like the Projects Root, moves nothing.
  _Avoid_: 应用目录, app data

- **Desktop mode / Browser mode (桌面模式 / 浏览器模式)**:
  The two ways the workstage is launched: as the installed desktop app in its own window, or as the standalone backend opened in a web browser. Same UI and data model; only the desktop mode lets the user choose the Projects Root and Data Directory in settings. See ADR 0007.

- **CanvasWorkspace (画布工作区)**:
  The top-level interactive infinite spatial canvas containing cards, connections, viewport transform matrix (`zoom`, `panX`, `panY`), and active user selections.

- **Section (分区)**:
  A labelled rectangular region on the canvas that groups cards visually. It is not a card: it has no ports, takes no connections and is not a `MediaCardNode`. A card belongs to a Section when it lies inside the region (decided by geometry, no member list is stored); moving a Section moves the cards inside it, and a Section can be collapsed to its title bar. Its title is the only annotation mechanism — there are no sticky-note cards. See ADR 0009.
  _Avoid_: 画框, frame (collides with Seedance first/last frames and `Output Frame Snapshots`), 编组 (a Section is a visible region, not a transient selection)

- **SpatialCanvasEngine (空间画布引擎)**:
  The lightweight, zero-dependency canvas transform engine implementing cursor-anchored scaling ($w = (s - \text{pan}_1) / z_1$, $\text{pan}_2 = s - w \cdot z_2$) and fluid multi-ray bezier curve rendering between cards.

- **MediaCardNode (媒体卡片节点)**:
  Any card on the canvas. Two kinds: a **Generation Card** (where a generation is configured) and a **Result Card** (what a generation produced).

- **Generation Card (生成卡)**:
  A card that holds the prompt, model and parameters of an image, video, 3D or text (LLM) generation and can be run any number of times. It holds no output itself: every run yields new Result Cards linked to it.
  _Avoid_: 参数卡

- **Result Card (结果卡)**:
  A card holding exactly one finished output — one image, one video or one text — linked to the Generation Card whose run produced it (or to the Result Card a `Result action` or Midjourney Describe ran on), and the thing other cards connect to and reuse. It appears as soon as the backend accepts the run and shows the run's progress until the output arrives (streaming text gets a Result Card at the first valid upstream event; buffered text appears when the complete response arrives). A generation that yields several outputs (layers, storyboard frames) yields one Result Card per output. Image Result Cards carry an `@图N` tag and video Result Cards an `@视频N` tag (one shared counter); text ones carry none. An **Upload Card** is a Result Card with no source. Deleting its Generation Card leaves a Result Card standing on its own, without a source.
  _Avoid_: 素材卡, asset card (collides with `TaskAsset`), 输出卡

- **3D Generation Card / 3D Result Card (3D 生成卡 / 3D 结果卡)**:
  The 3D kind of Generation Card and Result Card, run only on a Heighliner Provider. A 3D Generation Card takes image cards as references, each assigned a view (主图, or 正面 / 左 / 右 / 背 / 顶 / 底 / 左前 / 右前). One run yields exactly one 3D Result Card holding one **model**: every file format of it the run produced, with the gateway's cover image as its face. A 3D Result Card carries no tag and cannot be connected onward — nothing consumes a model.
  _Avoid_: 模型卡 ("model" already names the AI model a card runs)

- **MediaTask (媒体生成任务)**:
  An asynchronous generation job managed by the local Go backend (`media_tasks` table). Transitions through `Queued` → `Running` → `Succeeded` / `Failed` / `Cancelled` / `Expired`. Tracks token usage (`usage_tokens`) and billing metadata (`billing_details_json`).

- **TaskAsset (任务产出资产)**:
  A granular output item produced by a `MediaTask` (`task_assets` table). Accommodates single outputs as well as multi-asset outputs:
  - Base Image & Transparent PNG Layers (up to 16 layers with `z_index` and `bounding_box_json` from Seedream 5.0 Pro layer decomposition).
  - Storyboard Image Sequences (up to 15 images from Seedream 5.0 Lite sequential generation).
  - Video File & Output Frame Snapshots.

- **Provider (服务商)**:
  One configured connection the user generates through: a stable ID, a renameable display name, a base URL, a credential and the models bound to it. Every Provider speaks exactly one `Protocol`; several Providers may share a Protocol and offer the same model, told apart by display name. Cards and tasks reference a Provider by its ID. See ADR 0004.
  _Avoid_: channel, 渠道

- **Preset Provider (预置服务商)**:
  A Provider that ships with the app (火山方舟, MiniMax, OpenAI, …) under a fixed legacy ID. It can be renamed and have its credential cleared, but never deleted. User-added Providers are **Custom Providers (自定义服务商)** and can be deleted; one can be added for any Protocol that can run cards, and it offers the same built-in models as the Preset Provider of its Protocol.

- **Protocol (接入协议)**:
  The API dialect a Provider speaks (Ark native, MiniMax, OpenAI-compatible, Anthropic, Gemini, APIMart, MJ Proxy, Heighliner, LINK42). The Anthropic protocol (Messages API) runs text cards only. Determines which `ProviderAdapter` serves the Provider and which card kinds it can run.
  _Avoid_: provider type, vendor

- **Heighliner protocol (Heighliner 平台协议)**:
  The Heighliner gateway's own protocol: its media platform protocol (`/media/v1`) for image, video and 3D cards plus its Chat Completions entry for text cards, all through one key. A Heighliner Provider is configured with the gateway's root address and is only ever user-added (no Preset Provider); its models come from the gateway's catalogs. The gateway's vendor-native and APIMart entries are not this protocol.
  _Avoid_: 媒体平台 (alone — the gateway also serves text), 网关服务商

- **LINK42 protocol (LINK42 接入协议)**:
  LINK42's own protocol: Chat Completions for text cards, the Images API for image cards, and the Videos API for video cards, all through one key. A LINK42 Provider is configured with the gateway's root address (`https://www.link42.ai`). The app ships one Preset Provider for it; further Custom Providers speak the same protocol. The models bound to it are the ones in that key's catalog, and a known model family's limits are this protocol's own **模型定义**. Reference files it uses are **LINK42 assets** of that Provider. A video card runs in one **LINK42 video mode**. The OpenAI-compatible, Ark, Anthropic, and Gemini protocols are not this protocol. See ADR 0013 and ADR 0014.
  _Avoid_: 渠道, OpenAI 中转

- **Capability descriptor (能力描述)**:
  What one model on a Heighliner Provider declares it accepts, as listed in the gateway's catalog: its parameters with their allowed values, the reference roles it takes (and whether each takes an asset library item), and its vendor options. A Heighliner card offers exactly what the descriptor declares, never what the same model accepts on another Protocol.
  _Avoid_: model spec, 模型定义

- **模型定义**:
  The limits a Protocol writes down for a model family: which parameters, reference roles, and values a card of that Protocol may offer. A Heighliner model has a **Capability descriptor** instead.
  _Avoid_: model spec, 能力描述

- **Delivery (交付)**:
  Storing the outputs of a successful Heighliner generation locally. An artifact counts only after its file is saved and recorded. While delivery is pending, query the same gateway task and reuse saved files. At the end the delivery is complete, partial or unavailable; none of those makes a succeeded generation fail. An expired artifact cannot be renewed (ADR 0012).

- **Sample (样片)**:
  A 480p preview made with the main Seedance 2.5 model on a Heighliner Provider, not Flash. Its Result Card offers 1080p and 4K Result Actions, each a separate task inheriting the source inputs. The gateway honors the reference for 7 or 14 days, depending on the vendor creation date (ADR 0011).

- **ProviderAdapter (服务商适配器)**:
  The architectural boundary seam that isolates one `Protocol`'s third-party API contract. Translates generic `MediaTaskRequest` into protocol-specific payloads and normalizes polling responses; each Provider gets its own adapter instance.

- **ArkAdapter (火山方舟适配器)**:
  The concrete provider adapter for Volcengine Ark native APIs (Seedance 2.5/2.0 video generation, Seedream 5.0 image generation).

- **MiniMaxAdapter (海螺适配器)**:
  The concrete provider adapter for MiniMax official video generation APIs (MiniMax-H3, Video-01).

- **MidjourneyAdapter (Midjourney 适配器)**:
  The concrete provider adapter for the MJ Proxy protocol (midjourney-proxy's `/mj` API, spoken by self-hosted proxies and new-api style relays). Dispatches on task mode: imagine (the 2×2 grid kept as one image; the card's aspect ratio becomes `--ar` unless the prompt sets its own; connected images go inline as reference images, shrunk to fit the proxy's size limit), `action` (a `Result action`), `blend` (2–5 connected images) and `describe` (an image's prompts, returned as a text Result Card). The card's speed mode is sent as the proxy's `accountFilter.modes`, never added to the prompt. A base URL ending in `/midjourney` is a Heighliner gateway's native Midjourney entry instead, run on its versioned workflow (`X-Heighliner-MJ-Response-Version`): imagine (ratio as `size`, speed as `speed`, defaulting to `fast` because the gateway's `relax` default fails on plans without Relax, the task ID as `Idempotency-Key`) and plain U/V on the platform task ID; reference images, Blend and Describe are refused there. Follow-ups run at their source task's speed.

- **Bot type (MJ 机器人类型)**:
  What an MJ Proxy Provider can bind as its models: `MID_JOURNEY` or `NIJI_JOURNEY`, sent as the request's `botType`. The preset model is the gateway's documented billing model `mj_imagine`, which sends no `botType` and leaves the proxy's default; the bot types are added by hand. On the native `/midjourney` entry the model is never sent, and `NIJI_JOURNEY` is refused.
  _Avoid_: MJ model version (`--v` / `--niji` stay prompt parameters)

- **Upload Card (上传卡片)**:
  A Result Card with no source holding a user-picked image or video (`type: 'upload'`, `mediaKind`). The file is saved into the project (`assets/uploads/`) and can be sent to the **Upload Platform** for a **Platform Asset ID** (素材库 `asset://<id>`, usable once review turns `Active`, Seedance only) and/or a **File URL** (7-day download link). Wired to a video card it becomes a reference: images as `reference_image` (`@图N`), videos as `reference_video` (`@视频N`, multi-reference mode, on models that take reference videos). A video reference must be uploaded first; images fall back to the saved file. A video Result Card uploads and wires in the same way. A file used by a LINK42 Provider is a **LINK42 asset** of that Provider, not a Platform Asset ID.

- **Upload Platform (上传平台)**:
  Where Upload Cards and video Result Cards send their files: the Heighliner platform's own business API (asset library `/api/volcengine/assets/*`, file store `/api/files/upload`), configured on its own page in Settings with separate addresses and API keys for the asset library and file links. It is not a Provider and no Provider's settings are used for uploads (ADR 0008). A **LINK42 asset** is not uploaded here.
  _Avoid_: uploading "to a provider"

- **Result action (结果动作)**:
  A follow-up a provider offers on a finished task's result, such as Midjourney's U1–U4 / V1–V4 / reroll buttons. Stored on the task (`result_actions`) with the provider's own ID and shown as buttons on the Result Card. Running one submits a new task whose params name the source task and the action (the server checks the source task offered it) and yields a new Result Card sourced from the Result Card it ran on, its line labelled with the action ("U2", "重绘").
  _Avoid_: derived card, 派生卡 (the output is an ordinary Result Card)

- **Asset library reference (素材库参考)**:
  A Seedance video card's reference to an item already in the Ark asset library (素材库 & 虚拟人像库), entered by its asset ID and sent as `asset://<ASSET_ID>` in the image, video or audio slot. Ark protocol and `all_modal` only. The prompt names it by modality and position (`图N`, `视频N`, `音频N`, counted after the connected cards), never by the ID. Files of your own go through an Upload Card instead.
  _Avoid_: asset (alone — collides with `TaskAsset` and `LocalAssetStore`), LINK42 素材

- **LINK42 video mode (LINK42 视频方式)**:
  How a LINK42 video card uses the files connected to it. Exactly one of 文生/首尾帧, 参考创作, 编辑, or 延长. 编辑 and 延长 each require a reference video; with no reference video the card offers only 文生/首尾帧, and the connected images are frames. In 首尾帧 the first connected image is the first frame and the second is the last; another image and this mode cannot run. On Seedance 2.5, 首尾帧 uses an adaptive ratio, and 编辑 locks adaptive duration and the source ratio. 参考创作, 编辑, and 延长 send connected images as reference images. A mode that has more files than it allows cannot run. The four modes are the Seedance 2.x family's. Seedance 1.x has no video mode: duration and resolution stay on the card and are written into the prompt suffix, connected images go in order, and too many means the card cannot run. Generate-audio appears on 1.5 only. Wherever a card shows generate-audio, it defaults on and the request always sends true or false.
  _Avoid_: omni mode, 全模态

- **LINK42 asset (LINK42 素材)**:
  A file kept under one LINK42 Provider's key and addressed as that gateway's `asset://<id>`. The Upload Card or Result Card that supplied the file remembers the reference for that Provider; a different Provider uploads again. The app does not list or delete these, and it does not declare a virtual portrait. See ADR 0014.
  _Avoid_: 素材库参考, 上传平台, Platform Asset ID

- **LocalAssetStore (本地资产库)**:
  The local filesystem repository responsible for caching uploaded reference assets, downloading finished generation outputs, and serving them via local HTTP endpoints.

- **TaskPoller (任务轮询调度器)**:
  The backend scheduler that submits tasks (a bounded number at once) and queries cloud provider task status endpoints at configured intervals until a terminal state is reached or the poll timeout passes (48 hours for videos, counted from submission), featuring IPM rate-limiting protection and startup recovery: a task the app was closed on resumes polling by its stored provider task ID.

- **SyncEvent (同步事件)**:
  Real-time state broadcast pushed from the backend to the frontend canvas via SSE (`GET /api/tasks/events`).

---

### Billing & Rate Limiting Rules (Ark & MiniMax Contract)

1. **IPM (Images Per Minute) & Concurrency Throttling**:
   - Ark enforces strict account-level IPM limits per model version.
   - **Layer Decomposition Pre-deduction**: Seedream 5.0 Pro layer decomposition pre-deducts **17 IPM** upon task submission, refunded/adjusted post-generation based on actual layer count.
   - Local Poller maintains a local token bucket limiter to prevent triggering cloud QPS/IPM rejection.

2. **Video Generation Metering**:
   - Seedance 2.5/2.0 billing is metered by resolution, output duration, and token usage (`completion_tokens`).
   - For adaptive duration (`duration: -1`), billed duration is calculated based on returned total frames (`frames / 24`).
   - When input includes reference video, minimum token threshold constraints apply.

---

### Video Task Validation Rules (Ark 5.1 & MiniMax Contract)

1. **3 种互斥场景 (Mutually Exclusive Modes)**:
   - **All-Modal Reference (`all_modal`)**:
     - Supported inputs: 0–30 reference images (`reference_image`), 0–10 videos (`reference_video`), 0–10 audios (`reference_audio`).
     - Frame role assignment: Handled via natural language in Prompt (e.g., `以图1为首帧与主体，图2为背景`).
   - **Strict First & Last Frame (`first_last_frame`)**:
     - Supported inputs: Exactly 1 image (`first_frame`) or 2 images (`first_frame` + `last_frame`).
     - `ratio` parameter must be forced to `adaptive`.
   - **Text-to-Video (`text_to_video`)**:
     - Pure text prompt without reference assets.

2. **Model Capabilities Matrix**:
   - `Seedance 2.5`: Resolutions `480p`, `720p` (default), `1080p` (10-bit H.265); Duration `[4, 30]s` or `-1` (adaptive); Max refs: 30; Audio & MOV support.
   - `Seedance 2.0 Pro`: Resolutions `480p`, `720p`, `1080p`, `4k`; Duration `[4, 15]s` or `-1`; Max refs: 9.
   - `MiniMax-H3`: Resolutions `720P`, `1080P`, `2K`; Duration `5s`, `6s`, `10s`, `15s`; Max refs: 2.
   - `Video-01`: Resolutions `720P`, `1080P`; Duration `6s`.

---

### Image Task Validation Rules (Ark 6.1 Seedream 5.0 Series)

1. **尺寸配置方式互斥规则**:
   - **方式 1（档位预设）**: 指定档位（5.0 Pro: `1K`/`1.5K`/`2K`/`auto`; 5.0 Lite: `2K`/`3K`/`4K`），由 Prompt 自然语言描述宽高比，模型自动映射对应标准像素。
   - **方式 2（显式宽高像素）**: 显式传入 `<width>x<height>` 字符串。
     - 5.0 Pro: 总像素严格限制在 `[921600, 4624220]`，宽高比 `[1/16, 16]`。
     - 5.0 Lite: 总像素严格限制在 `[3686400, 16777216]`，宽高比 `[1/16, 16]`。

2. **特性支持差异**:
   - 5.0 Pro 独占：图层拆分（`layer_decomposition: true`，产出 1 底图 + 最多 16 个带 bounding box 的透明 PNG 图层）。
   - 5.0 Lite 独占：连续组图连环画分镜（`sequential_image_generation: "auto"`，最多 15 张）。
