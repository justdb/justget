---
tags: [方案, agent-skills, skills.sh, justget, 方案/已实施]
created: 2026-12-12
owner: wind
---

# justget Agent Skills（发布到 skills.sh）

## 一、背景与目标

justget 是多源竞速分块下载器（CLI + Node 库 + 浏览器版），目前只在 npm 与 README 层面提供
使用说明。AI coding agent（Claude Code、Cursor、Codex、pi 等）需要一个「何时用、怎么用」的
程序性知识文件才能在下载慢/超时/需要镜像时自动用上 justget。

目标：

1. 在公开仓 `justdb/justget` 内编写 3 个 agent skills，符合 `skills.sh` 生态格式（`SKILL.md`）。
2. 技能随仓库进入 skills.sh 目录，可 `npx skills add justdb/justget --skill <name>` 安装；
   同时随 npm 包分发，可 `npx skills add justget`（npm 源）安装。
3. README 增加安装说明，方案文档随仓维护。

## 二、发布机制调研（2026-12-12）

- skills.sh 没有独立上传接口：skill = 公开 GitHub 仓库中的 `skills/<name>/SKILL.md`
  （标准发现目录，容器目录向下最多 3 层）。
- 目录索引来自 `skills` CLI（vercel-labs/skills）的匿名遥测：用户安装过的源才会出现在搜索/
  排行榜。因此「发布」= 技能进公开仓 → push GitHub → 跑一次安装触发索引。
- npm 包也可以携带技能：`skills sync` 会发现已安装依赖里的 `skills/<name>/SKILL.md`，
  也可在 `package.json` 用 `skills` 数组声明技能包。

## 三、方案设计

### 3.1 技能清单（3 个）

| 技能 | 使用场景 | 内容要点 |
|---|---|---|
| `justget` | agent 需要下载大文件（GitHub release、模型、镜像），网络慢/超时/需要镜像回退 | `npx -y justget <url> -o <file>`；`-m` 多镜像；checksum 校验；断点续传；`--quiet`；常见公开镜像示例（注明时效性）；关键调参 |
| `justget-library` | 在 Node 代码/脚本/服务中集成下载能力 | `import { download } from 'justget'`；mirrors + onProgress；checksum；核心 options；错误处理；ESM/Node ≥ 18 |
| `justget-browser` | 浏览器前端/扩展/Worker 下载大资源 | `import { download } from 'justget/browser'`；Blob/Uint8Array；localStorage 学习型镜像缓存；Web Crypto 校验；内存存储注意点 |

### 3.2 目录与格式

```
skills/
├── justget/SKILL.md
├── justget-library/SKILL.md
└── justget-browser/SKILL.md
```

- frontmatter 必填 `name`（小写连字符）与 `description`（决定 agent 何时加载，需写清触发场景）。
- 正文英文（公开面英文纪律），步骤化、可在 agent 上下文里直接执行；少枚举参数，以
  `justget --help` 为准，降低与代码版本漂移的风险。

### 3.3 README 与 npm 打包

- `README.md`（双语）与 `README.en.md` 增加 "Agent skills" 小节：安装命令 + 技能表。
- `package.json` 的 `files` 增加 `skills/`，让 npm 包携带技能：
  - `npx skills add justget`（npm 源，不依赖 GitHub 可达性）
  - 项目内 `npm i -D justget` 后 `npx skills sync` 链接技能，版本随包锁定。

### 3.4 发布流程

1. 本仓提交（commit）。
2. **经用户同意后** `git push origin main`（红线：任何 push 先问）。
3. 跑一次 `npx skills add justdb/justget`（或 `npx skills add justget`）触发 skills.sh 索引。
4. 验证：`npx skills find justget` 与 `https://skills.sh/api/search?q=justget`。

## 四、影响面

- 纯新增文档（3 个 SKILL.md + 方案文档）+ README 小节 + package.json `files` 一行。
- 不触碰下载核心代码，不影响现有单测。
- npm 包体积增加少量文本。

## 五、风险与对策

| 风险 | 对策 |
|---|---|
| skills.sh 索引依赖遥测，push 后不一定立即出现 | 主动跑一次安装触发；用搜索 API 验证；文档注明可延迟 |
| 镜像 URL 时效性 | 只给模式与少量公开示例，正文提示先验证镜像可用 |
| 技能与代码版本漂移 | 正文以 `justget --help` 为准，少写死参数细节 |
| `description` 导致误触发/不触发 | 写清「何时用」的具体场景（慢、超时、大文件、镜像、校验） |
| 公开面脱敏 | 技能文本只含公开信息，禁止私有镜像/内网地址 |
| push 红线 | push 前单独征求用户明确同意 |

## 六、验证计划

1. 临时目录：`npx skills add ~/workspace/justget --skill <name> -a claude-code -y` 逐一验证
   发现、frontmatter 解析与落盘。
2. 检查安装产物文件内容与目录结构。
3. push 后：远端安装验证 + skills.sh 搜索验证。
4. justget 仓 `npm run lint`（文档改动不做全量回归，必要时补）。

## 七、实施记录（2026-12-12）

### 已完成

- 新增 `skills/justget/SKILL.md`、`skills/justget-library/SKILL.md`、`skills/justget-browser/SKILL.md`。
- `README.md` / `README.en.md` 增加 Agent Skills 小节与 aiti 生态成员说明（参照 aiti 扩展 README 的 About aiti 写法）；`package.json` 的 `files` 加入 `skills/`。
- 本地验证（全部通过）：
  - `npx skills add <repo> --list`：发现 3 个技能，frontmatter 解析正常。
  - `npx skills add <repo> --skill '*' -a pi -y`：3 个技能安装到 `.agents/skills/`，`skills-lock.json` 生成。
  - `npm pack --dry-run`：`skills/*/SKILL.md` 已进包（96 files，83.1 kB）。
  - 打包 tgz → 临时项目 `npm i -D` → `npx skills sync -a pi -y`：3 个技能同步成功。
- 已 push：`9892ccf..1a03fe2`（origin/main）。
- 远端源安装验证：`npx skills add justdb/justget --skill '*' -a pi -y` 成功装 3 个技能（GitHub 克隆较慢，首次 150s 超时，给足 10 分钟后成功）。
- skills.sh 发布：仓库页已上线 <https://skills.sh/justdb/justget>（首次安装后生成，页面当前列出 `justget`；其余 2 个与搜索索引由 skills.sh 侧异步刷新，暂无手动入口）。

### 待办 / 观察

- [ ] skills.sh 页面与搜索（`npx skills find justget` / `https://skills.sh/api/search?q=justget`）索引刷新后核对是否列出全部 3 个技能。
- [ ] justget-internal 母本是否同步 `skills/` 与 README 小节（本次只在公开仓 `justdb/justget` 落地）。

### 偏差

- `skills add` 不支持 npm 包源，npm 分发路径用 `npm i -D justget && npx skills sync`（README 与本节已按此修正）。
