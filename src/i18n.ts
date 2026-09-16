/**
 * Minimal i18n helper: t("english text") returns the translated string for the
 * detected locale (zh) or the original English text (en).
 *
 * Locale detection:
 *   1. explicit override via setLocale()
 *   2. browser: navigator.language
 *   3. node: LC_ALL / LC_MESSAGES / LANG / LANGUAGE
 * Everything defaults to English when no Chinese locale is detected.
 */

export type Locale = 'en' | 'zh';

/** minimal global shape so this compiles under both node (no DOM lib) and browser builds */
declare const navigator: { language?: string } | undefined;

let forced: Locale | undefined;
let detected: Locale | undefined;

function detect(): Locale {
  // browser / web
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  if (nav && typeof nav.language === 'string') {
    return nav.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  }
  // node
  if (typeof process !== 'undefined' && process.env) {
    const env = process.env;
    const raw = `${env.LC_ALL ?? ''} ${env.LC_MESSAGES ?? ''} ${env.LANG ?? ''} ${env.LANGUAGE ?? ''}`.toLowerCase();
    if (raw.includes('zh')) return 'zh';
  }
  return 'en';
}

/** Current locale / current locale */
export function getLocale(): Locale {
  if (forced) return forced;
  if (!detected) detected = detect();
  return detected;
}

/**
 * Force a locale ('en' | 'zh'); 'auto' re-enables detection.
 * Useful for tests and programmatic control.
 */
export function setLocale(locale: Locale | 'auto'): void {
  forced = locale === 'auto' ? undefined : locale;
  detected = undefined;
}

/** Chinese translations keyed by the English source text */
const zh: Record<string, string> = {
  // CLI help
  'Multi-source racing chunked downloader': '多源竞速分块下载器',
  'URL to download': '下载地址',
  'Output file path': '输出文件路径',
  'Mirror URL, repeatable': '镜像地址（可多次指定）',
  'Primary warmup time (ms)': '主站预热时间 (ms)',
  'Speed threshold below which mirrors start (bytes/s)': '低于此速度启动镜像 (bytes/s)',
  'Above this speed, skip mirrors (bytes/s)': '主站超过此速度则不启动镜像 (bytes/s)',
  'File size threshold for mirrors (bytes)': '启动镜像的最小文件大小 (bytes)',
  'Minimum time before replacing a slow source (ms)': '慢源替换最短等待时间 (ms)',
  'Source replacement check interval (ms)': '源替换检查间隔 (ms)',
  'Max lease (range) count': '最大区间（租约）数',
  'Min slice size in bytes': '最小切分粒度 (bytes)',
  'Retry count per source': '每源重试次数',
  'Retry delay (ms)': '重试间隔 (ms)',
  'Download timeout (ms)': '下载超时 (ms)',
  'Connection timeout (ms)': '连接超时 (ms)',
  'Expected checksum for validation': '预期校验和',
  'Checksum algorithm (md5|sha1|sha256|sha512)': '校验算法 (md5|sha1|sha256|sha512)',
  'Disable progress display': '关闭进度显示',
  'Quiet mode: no progress or source summary': '静音模式：不显示进度与源汇总',

  // progress renderer
  joined: '加入',
  active: '进行中',
  waiting: '等待中',
  completed: '完成',
  failed: '失败',
  'Download complete': '下载完成',
  'Download failed': '下载失败',

  // downloader errors
  'url is required': 'url 必填',
  'output is required': 'output 必填',
  'Download failed: no source could complete': '下载失败：所有源均失败',
  'No active workers and leases pending': '无可用源且仍有区间未完成',
  'All sources failed': '所有源均失败',
  'Download timeout': '下载超时',
  'Lease not done': '区间未完成',
  'Lease gap': '区间不连续',
  'Lease coverage mismatch': '区间覆盖不完整',
  'Lease incomplete': '区间不完整',
  'No download produced output': '未产生输出文件',
  'Checksum mismatch': '校验和不匹配',

  // config validation
  'primaryWarmupTime must be non-negative': 'primaryWarmupTime 不能为负',
  'speedThreshold must be non-negative': 'speedThreshold 不能为负',
  'fastPrimaryThreshold must be non-negative': 'fastPrimaryThreshold 不能为负',
  'sizeThreshold must be non-negative': 'sizeThreshold 不能为负',
  'minReplaceTime must be non-negative': 'minReplaceTime 不能为负',
  'replaceCheckInterval must be non-negative': 'replaceCheckInterval 不能为负',
  'connectTimeout must be non-negative': 'connectTimeout 不能为负',
  'chunks must be at least 1': 'chunks 至少为 1',
  'minSliceSize must be at least 1': 'minSliceSize 至少为 1',
  'retries must be non-negative': 'retries 不能为负',
  'timeout must be non-negative': 'timeout 不能为负',
  'overtakeSpeedRatio must be in (0, 1)': 'overtakeSpeedRatio 必须在 (0, 1) 之间',
  'Unsupported checksumAlgorithm': '不支持的校验算法',
};

/** Translate an English source text into the active locale */
export function t(text: string): string {
  if (getLocale() === 'zh') return zh[text] ?? text;
  return text;
}
