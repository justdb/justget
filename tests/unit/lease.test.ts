/**
 * 租约式动态区间下载：场景级集成测试（真实 HTTP + 独立限速）
 * Lease-based download: scenario tests over real local HTTP servers
 *
 * 覆盖 / Covered scenarios:
 *  1. 切分二分：镜像加入切走主源剩余区间的后半，两源各持一段
 *  2. 右邻碾过：快主源写完自己后，停掉"明显慢且已写不多"的慢镜像并接管续写
 *  3. 慢源替换：慢主源被中止，快镜像接管续写（从已写 cursor 续，零浪费）
 *  4. 断点续写：已有部分租约文件时，从文件大小处发起 Range（不重下前缀）
 *  5. 段数上限：--chunks N 约束最大租约数
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { download } from '../../src/core/downloader.js';
import { buildLeaseTempPath } from '../../src/core/temp.js';
import { createTestServer, makeTempDir, makeContent } from './helpers.js';
import type { TestServer } from './helpers.js';

const KB = 1024;
const servers: TestServer[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) void s.close();
});

/** 请求总数（跨所有服务器）/ total requests across servers */
function totalRequests(...ss: TestServer[]): number {
  return ss.reduce((n, s) => n + s.requests.length, 0);
}

describe('lease: split in half when a mirror joins', () => {
  it('splits the primary lease and finishes with few connections', async () => {
    const SIZE = 1024 * KB;
    const content = makeContent(SIZE, 11);
    // 两源等速（160KB/s），minSlice 64KB 允许切分
    const primary = await createTestServer({ content, throttleMs: 100 });
    const mirror = await createTestServer({ content, throttleMs: 100 });
    servers.push(primary, mirror);
    const dir = makeTempDir();
    const output = path.join(dir, 'out.bin');

    // 捕获进度帧，验证下载中源速度非零（测速采样必须计入进行中租约）
    const sourceSpeeds: number[] = [];
    const result = await download({
      url: `${primary.baseUrl}/out.bin`,
      output,
      mirrors: [`${mirror.baseUrl}/out.bin`],
      options: {
        primaryWarmupTime: 0,
        minSliceSize: 64 * KB,
        retries: 0,
        sizeThreshold: 0,
        speedThreshold: 512 * KB,
        fastPrimaryThreshold: 1024 * KB * KB,
        onProgress: (p) => {
          for (const s of p.sources) sourceSpeeds.push(s.speed);
        },
      },
    });

    expect(fs.readFileSync(output).equals(content)).toBe(true);
    expect(result.bytes).toBe(SIZE);
    // 至少存在一帧源速度 > 0（bytesWritten 在租约完成前不增加，采样必须含实时字节）
    expect(sourceSpeeds.some((v) => v > 0)).toBe(true);
    // 连接数远低于旧预切模式（1MB/64KB = 16 段）：≤ 源数 + 少量重试/接管
    expect(totalRequests(primary, mirror)).toBeLessThanOrEqual(5);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 30_000);
});

describe('lease: overtake a slow right neighbor', () => {
  it('fast primary aborts the slow mirror and resumes its range', async () => {
    const SIZE = 512 * KB;
    const content = makeContent(SIZE, 12);
    // 主源快（800KB/s），镜像慢（20KB/s）
    const primary = await createTestServer({ content, throttleMs: 20 });
    const mirror = await createTestServer({ content, throttleMs: 800 });
    servers.push(primary, mirror);
    const dir = makeTempDir();
    const output = path.join(dir, 'out.bin');

    const result = await download({
      url: `${primary.baseUrl}/out.bin`,
      output,
      mirrors: [`${mirror.baseUrl}/out.bin`],
      options: {
        primaryWarmupTime: 0,
        minSliceSize: 32 * KB, // 镜像已写 < 32KB → 满足碾过条件
        overtakeSpeedRatio: 0.5,
        retries: 0,
        sizeThreshold: 0,
        speedThreshold: 512 * KB,
        fastPrimaryThreshold: 1024 * KB * KB,
        minReplaceTime: 60_000, // 屏蔽替换检测，专测碾过
      },
    });

    // 内容正确（碾过接管从镜像已写 cursor 续写，无缺失无重叠）
    expect(fs.readFileSync(output).equals(content)).toBe(true);
    expect(result.bytes).toBe(SIZE);
    const p = result.sources.find((s) => s.id === 'primary');
    const m = result.sources.find((s) => s.id === 'mirror-0');
    // 快主源存活并完成；慢镜像被碾过中止
    expect(p?.status).toBe('completed');
    expect(m?.status).toBe('failed');
    // 镜像被停时写得很少（租约未完成不计入 bytesWritten）
    expect(m?.bytes ?? 0).toBeLessThan(32 * KB);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 30_000);
});

describe('lease: slow-source replacement with resume takeover', () => {
  it('aborts the slow primary; mirror takes over from its cursor', async () => {
    const SIZE = 512 * KB;
    const content = makeContent(SIZE, 13);
    // 主源慢（40KB/s），镜像快（267KB/s）
    const primary = await createTestServer({ content, throttleMs: 400 });
    const mirror = await createTestServer({ content, throttleMs: 60 });
    servers.push(primary, mirror);
    const dir = makeTempDir();
    const output = path.join(dir, 'out.bin');

    const result = await download({
      url: `${primary.baseUrl}/out.bin`,
      output,
      mirrors: [`${mirror.baseUrl}/out.bin`],
      options: {
        primaryWarmupTime: 0,
        minSliceSize: 32 * KB,
        retries: 0,
        sizeThreshold: 0,
        speedThreshold: 512 * KB,
        fastPrimaryThreshold: 1024 * KB * KB,
        minReplaceTime: 0,
        replaceCheckInterval: 50,
      },
    });

    expect(fs.readFileSync(output).equals(content)).toBe(true);
    expect(result.bytes).toBe(SIZE);
    const p = result.sources.find((s) => s.id === 'primary');
    const m = result.sources.find((s) => s.id === 'mirror-0');
    // 慢主源被替换中止；快镜像接管完成
    expect(p?.status).toBe('failed');
    expect(m?.status).toBe('completed');
    expect((m?.bytes ?? 0)).toBeGreaterThan(SIZE / 2);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 30_000);
});

describe('lease: resume from partial range temp file', () => {
  it('requests Range starting at the existing file size', async () => {
    const SIZE = 512 * KB;
    const content = makeContent(SIZE, 14);
    const s = await createTestServer({ content, supportRange: true });
    servers.push(s);
    const dir = makeTempDir();
    const output = path.join(dir, 'out.bin');

    // 预置部分租约文件（前 100KB），模拟上次中断
    const partial = makeContent(100 * KB, 14);
    fs.writeFileSync(buildLeaseTempPath(output, 0), partial);

    const result = await download({
      url: `${s.baseUrl}/out.bin`,
      output,
      options: { primaryWarmupTime: 0, retries: 0 },
    });

    expect(fs.readFileSync(output).equals(content)).toBe(true);
    expect(result.bytes).toBe(SIZE);
    // 首个真实下载请求的 Range 应从 100KB 处开始（不重下前缀；跳过 probe 的 bytes=0-0 探测）
    const rangeReq = s.requests.find(
      (r) => r.method === 'GET' && r.headers.range !== 'bytes=0-0'
    );
    expect(rangeReq?.headers.range).toBe(`bytes=${100 * KB}-${SIZE - 1}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 30_000);
});

describe('lease: max lease count (--chunks)', () => {
  it('caps the number of leases', async () => {
    const SIZE = 512 * KB;
    const content = makeContent(SIZE, 15);
    const primary = await createTestServer({ content, throttleMs: 40 });
    const m1 = await createTestServer({ content, throttleMs: 40 });
    const m2 = await createTestServer({ content, throttleMs: 40 });
    servers.push(primary, m1, m2);
    const dir = makeTempDir();
    const output = path.join(dir, 'out.bin');

    const result = await download({
      url: `${primary.baseUrl}/out.bin`,
      output,
      mirrors: [`${m1.baseUrl}/out.bin`, `${m2.baseUrl}/out.bin`],
      options: {
        primaryWarmupTime: 0,
        chunks: 2, // 最多 2 段：mirror-1 无租约可拿，纯等待
        minSliceSize: 32 * KB,
        retries: 0,
        sizeThreshold: 0,
        speedThreshold: 512 * KB,
        fastPrimaryThreshold: 1024 * KB * KB,
      },
    });

    expect(fs.readFileSync(output).equals(content)).toBe(true);
    expect(result.bytes).toBe(SIZE);
    // mirror-1 从未分到区间：不应发起任何下载请求（仅可能 0 次）
    expect(m2.requests.filter((r) => r.method === 'GET').length).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 30_000);
});
