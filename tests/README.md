# justget/browser 测试指南

## 测试环境

- 浏览器：Chrome / Firefox / Edge 最新版
- 测试页面：`tests/browser-test.html`
- 需要 HTTPS 或 localhost（SHA-256 校验依赖 `crypto.subtle`，仅安全上下文可用）

## 测试步骤

### 1. 安装测试包

```bash
npm install justget
```

### 2. 启动本地服务

```bash
# 在仓库根目录
python3 -m http.server 8888
# 或任意静态服务器，然后访问 /tests/browser-test.html
```

或直接双击打开 HTML（但需注意：动态 import 本地 module 受 CORS 限制，推荐用本地静态服务器）。

### 3. 测试场景

#### 场景 A：7 个 face-api 资产全量竞速

| 资产 | 大小 | 源 |
|---|---|---|
| face-api.js | 1.3MB | jsdelivr / unpkg / Gitee |
| 检测模型 | 193KB | jsdelivr / unpkg / Gitee |
| 对齐模型 | 357KB | jsdelivr / unpkg / Gitee |
| 识别模型 | 6.4MB | jsdelivr / unpkg / Gitee |
| manifest 文件 ×3 | 31KB | jsdelivr / unpkg / Gitee |

**预期**：
- 全部 SHA-256 校验通过
- 最快源自动胜出，其余 abort
- 浏览器缓存正常生效（二次加载 < 50ms）

#### 场景 B：403 降级

- 主源设为 npmmirror（返回 403）
- 自动降级到 jsdelivr / unpkg / Gitee
- 不报错，完成下载

#### 场景 C：学习型缓存

- 第一轮：某镜像胜出
- 第二轮：胜出镜像自动提为主站，跳过预热
- 清除 localStorage 后恢复原始顺序

### 4. 反馈格式

```json
{
  "测试人": "姓名",
  "日期": "2026-08-23",
  "网络": "重庆内网",
  "浏览器": "Chrome 116",
  "结果": {
    "全量竞速": "通过/失败",
    "403降级": "通过/失败",
    "缓存学习": "通过/失败",
    "最快源": "jsdelivr/unpkg/Gitee",
    "总耗时": "12.3s"
  },
  "备注": "任何问题或建议"
}
```

## 反馈渠道

- 提交 GitHub Issue：https://github.com/justdb/justget/issues
- 或直接回复本消息