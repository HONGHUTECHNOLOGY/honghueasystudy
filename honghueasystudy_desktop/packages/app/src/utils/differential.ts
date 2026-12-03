/**
 * 安装包的差分下载，复用 electron-builder 随安装包一起产出的 `.blockmap`。
 *
 * ── 为什么用 blockmap ────────────────────────────────────────────────
 * 之前试过自研一份 CDC 块清单，能用但没必要：
 * blockmap 是打包时就生成的，发布侧不用多产一个文件、更新清单也不用多一个字段。
 *
 * 实测 5.7.2 → 5.9.1（325MB，16177 块，块长 8~32KB 变长）：
 *   按 checksum 集合比对   命中 15856 块 = 318.9MB，98.0% 可复用
 *   按同位置对齐比对       命中 7 块 = 0.1%（容器前面的文件大小一变，
 *                          后面所有块整体平移约 8.5MB，边界全错开）
 * 所以**只能按内容（checksum）匹配，不能按偏移匹配**。
 *
 * ── 不需要复现 checksum 算法 ─────────────────────────────────────────
 * blockmap 里的 checksum 是 24 字符 base64，实测不等于 sha256 前 18 字节的
 * base64，是 app-builder 内部规则。客户端不需要算它：只要拿新旧两份 blockmap
 * 比较字符串，命中块按旧 blockmap 的偏移从旧安装包复制即可（实测逐字节一致）。
 *
 * ── 边界情况 ─────────────────────────────────────────────────────────
 * 任一份 blockmap 解析不了、块长对不上、收益过低、源不支持 Range …… 一律返回
 * null 让调用方回退全量下载。抛错只用于「已经动手写了但结果不对」，调用方必须
 * 删掉半成品再重下，绝不能拿半成品去装。
 */

import {
	closeSync,
	createReadStream,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeSync
} from 'fs';
import { createHash } from 'crypto';
import { gunzipSync } from 'zlib';
import axios from 'axios';
import { DOWNLOAD_USER_AGENT, MIRROR_STALL_MS } from './download-source';

/** blockmap 里单个文件的块表（按顺序排列，偏移由块长累加得到） */
export interface BlockmapParts {
	/** 每块的 checksum（字符串，仅用于比对） */
	checksums: string[];
	/** 每块的字节长度 */
	sizes: number[];
}

export interface DifferentialOptions {
	/** 新包的下载地址，按优先级排列（Range 请求用第一个可用的 http 源） */
	sources: string[];
	/** 输出文件（拼装结果） */
	dest: string;
	/** 本地保留的旧安装包，用于复用其中的块 */
	baseFile: string;
	/** 旧安装包配套的 blockmap（本地缓存） */
	baseBlockmap: string;
	/** 新安装包的 blockmap（已下载到本地） */
	blockmap: string;
	/** 期望的整包 sha256，拼装完成后必须用它兜底校验 */
	sha256?: string;
	/** 期望的整包大小 */
	size?: number;
	/**
	 * 进度回调。
	 *
	 * 与全量下载不同，这里的百分比是**按需下载的字节**算的：差分通常一上来就复用了
	 * 98%，若按整包算进度条会瞬间跳到 98% 再慢慢爬最后 2%，看起来像卡死。
	 * 所以 total/received 只统计网络下载部分，复用字节通过 reused/fullSize 单独带出去，
	 * 让界面能显示「已复用 318.9MB，只需下载 6.4MB」。
	 *
	 * @param percent 下载进度（0~100）
	 * @param total 需要下载的总字节
	 * @param received 已下载字节
	 * @param reused 从旧安装包复用的字节
	 * @param fullSize 整包大小
	 */
	onProgress?: (percent: number, total: number, received: number, reused: number, fullSize: number) => void;
	onLog?: (level: 'info' | 'warn', message: string) => void;
}

export interface DifferentialResult {
	/** 从旧包复用的字节数 */
	reused: number;
	/** 实际从网络下载的字节数 */
	downloaded: number;
}

/** 本地复制段的最大合并长度：太大就要一次性分配大 Buffer */
const MAX_COPY_SEG = 4 * 1024 * 1024;
/** 需要下载的区间合并阈值：低于 1MB 的空隙直接一起下，省 TCP 开销 */
const MERGE_GAP = 1024 * 1024;
/** 超过这么多段就说明差异太碎，多次 Range 请求反而不划算 */
const MAX_RANGES = 200;

function mb(bytes: number): string {
	return (bytes / 1024 / 1024).toFixed(1) + 'MB';
}

/**
 * 解析 blockmap。
 *
 * electron-builder 产出的是 gzip 压缩的 JSON（version "2"）；个别工具链会写成
 * 未压缩的 JSON，两种都认。解析不了 / 结构不对返回 null，由调用方回退全量。
 */
export function readBlockmap(file: string): BlockmapParts | null {
	try {
		const raw = readFileSync(file);
		let text: string;
		try {
			text = gunzipSync(raw).toString('utf8');
		} catch {
			text = raw.toString('utf8');
		}
		const json = JSON.parse(text);
		if (String(json?.version) !== '2') return null;
		const files = Array.isArray(json?.files) ? json.files : [];
		for (const f of files) {
			if (!Array.isArray(f?.checksums) || !Array.isArray(f?.sizes)) continue;
			if (!f.checksums.length || f.checksums.length !== f.sizes.length) continue;
			const sizes = f.sizes.map((n: unknown) => Number(n));
			if (sizes.some((n: number) => !Number.isFinite(n) || n <= 0)) continue;
			return { checksums: f.checksums.map((x: unknown) => String(x)), sizes };
		}
		return null;
	} catch {
		return null;
	}
}

/** 每块的起始偏移（块表是顺序排列的，长度累加即偏移） */
function offsetsOf(sizes: number[]): number[] {
	const out = new Array<number>(sizes.length);
	let p = 0;
	for (let i = 0; i < sizes.length; i++) {
		out[i] = p;
		p += sizes[i];
	}
	return out;
}

/** 把相邻的小段合并成一次请求；间隔小于 gap 的也算相邻 */
function mergeRanges(ranges: { start: number; end: number }[], gap: number): { start: number; end: number }[] {
	if (!ranges.length) return [];
	const sorted = ranges.slice().sort((a, b) => a.start - b.start);
	const out = [{ ...sorted[0] }];
	for (let i = 1; i < sorted.length; i++) {
		const last = out[out.length - 1];
		const cur = sorted[i];
		if (cur.start - last.end <= gap) {
			last.end = Math.max(last.end, cur.end);
		} else {
			out.push({ ...cur });
		}
	}
	return out;
}

/** 把目标文件里连续、且来源也连续的块合成一次写入 */
function mergeCopies(
	copies: { from: number; to: number; size: number }[]
): { from: number; to: number; size: number }[] {
	const out: { from: number; to: number; size: number }[] = [];
	for (const c of copies) {
		const last = out[out.length - 1];
		if (
			last &&
			last.from + last.size === c.from &&
			last.to + last.size === c.to &&
			last.size + c.size <= MAX_COPY_SEG
		) {
			last.size += c.size;
		} else {
			out.push({ ...c });
		}
	}
	return out;
}

/** 读满指定区间：readSync 在少数情况下会短读，必须循环 */
function readFully(fd: number, buf: Buffer, position: number): void {
	let off = 0;
	while (off < buf.length) {
		const n = readSync(fd, buf, off, buf.length - off, position + off);
		if (n <= 0) throw new Error('读取旧安装包时提前结束（文件可能被截断）');
		off += n;
	}
}

/** 流式计算整包 sha256，避免把 325MB 一次性读进内存 */
function hashFile(file: string): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const hash = createHash('sha256');
		const rs = createReadStream(file);
		rs.on('data', (chunk: Buffer) => hash.update(chunk));
		rs.on('error', reject);
		rs.on('end', () => resolve(hash.digest('hex')));
	});
}

/** 从指定地址取一段字节，直接落到文件的指定位置 */
async function fetchRange(
	url: string,
	fd: number,
	start: number,
	end: number,
	stallMs: number,
	onBytes: (n: number) => void
): Promise<void> {
	const res = await axios.get(url, {
		responseType: 'stream',
		timeout: 20000,
		maxRedirects: 5,
		headers: { 'User-Agent': DOWNLOAD_USER_AGENT, Range: `bytes=${start}-${end - 1}` },
		validateStatus: (s) => s === 200 || s === 206
	});
	// 200 说明这个源忽略了 Range，会回整个文件：绝不能往拼装中的文件里写
	if (res.status !== 206) {
		res.data?.destroy?.();
		throw new Error(`${url} 不支持 Range（HTTP ${res.status}）`);
	}

	let pos = start;
	let lastTick = Date.now();
	const timer = setInterval(() => {
		if (Date.now() - lastTick > stallMs) {
			try {
				res.data?.destroy?.(new Error('stall'));
			} catch {}
		}
	}, Math.min(2000, Math.max(200, Math.floor(stallMs / 4))));

	try {
		for await (const chunk of res.data as AsyncIterable<Buffer>) {
			lastTick = Date.now();
			writeSync(fd, chunk, 0, chunk.length, pos);
			pos += chunk.length;
			onBytes(chunk.length);
			if (pos >= end) break;
		}
	} finally {
		clearInterval(timer);
	}

	if (pos < end) throw new Error(`分段不完整：期望到 ${end}，实际 ${pos}`);
}

/**
 * 尝试用旧包 + 新旧两份 blockmap 拼出新包。
 *
 * 返回 null 表示「这次不走差分」（blockmap 不可用、能省的不多、源不支持 Range 等），
 * 调用方直接回退全量下载即可，不需要当成错误处理。
 * 抛错只用于「已经动手写了但结果不对」的情况，调用方应当清理半成品再回退。
 */
export async function downloadDifferential(opts: DifferentialOptions): Promise<DifferentialResult | null> {
	const log = opts.onLog || (() => {});

	const next = readBlockmap(opts.blockmap);
	if (!next) {
		log('warn', '新版本 blockmap 解析失败，改用全量下载');
		return null;
	}
	const base = readBlockmap(opts.baseBlockmap);
	if (!base) {
		log('warn', '旧版本 blockmap 解析失败，改用全量下载');
		return null;
	}

	const total = next.sizes.reduce((a, b) => a + b, 0);
	if (opts.size && total !== opts.size) {
		log('warn', `blockmap 合计 ${mb(total)} 与安装包 ${mb(opts.size)} 不一致，改用全量下载`);
		return null;
	}

	let baseSize = 0;
	try {
		baseSize = statSync(opts.baseFile).size;
	} catch {
		log('info', '本地没有可复用的旧安装包，走全量下载');
		return null;
	}
	/*
	 * 旧包必须和旧 blockmap 严格配对：两者在基准目录里是成套保存的，
	 * 一旦对不上（temp 被清理工具截断、用户手工换过文件），按偏移从旧包读块就会
	 * 读到文件末尾之外。与其在拼装中途抛错，不如在这里就判定为「不可差分」。
	 */
	const baseTotal = base.sizes.reduce((a, b) => a + b, 0);
	if (baseSize !== baseTotal) {
		log('warn', `本地旧安装包 ${mb(baseSize)} 与旧 blockmap 记录的 ${mb(baseTotal)} 不一致，走全量下载`);
		return null;
	}

	const started = Date.now();
	const newOffsets = offsetsOf(next.sizes);
	const baseOffsets = offsetsOf(base.sizes);
	const baseIndex = new Map<string, number>();
	for (let i = 0; i < base.checksums.length; i++) {
		if (!baseIndex.has(base.checksums[i])) baseIndex.set(base.checksums[i], i);
	}

	// 逐块规划：命中就记一次复制，未命中就记一段待下载
	let reused = 0;
	const copies: { from: number; to: number; size: number }[] = [];
	const missing: { start: number; end: number }[] = [];
	for (let i = 0; i < next.checksums.length; i++) {
		const size = next.sizes[i];
		const j = baseIndex.get(next.checksums[i]);
		if (j !== undefined && base.sizes[j] === size) {
			copies.push({ from: baseOffsets[j], to: newOffsets[i], size });
			reused += size;
		} else {
			missing.push({ start: newOffsets[i], end: newOffsets[i] + size });
		}
	}

	const downloadBytes = total - reused;
	// 省不到 10% 就别折腾了：拼装和多次 Range 请求本身也有成本
	if (downloadBytes > total * 0.9) {
		log('info', `差分只能省 ${mb(downloadBytes)}，收益过低，走全量下载`);
		return null;
	}

	const ranges = mergeRanges(missing, MERGE_GAP);
	if (ranges.length > MAX_RANGES) {
		log('warn', `差异过于零碎（${ranges.length} 段），走全量下载`);
		return null;
	}

	// 缺失块按源顺序逐个尝试：GitCode 挂了就换 GitHub，别为一个源整包重下 325MB
	const urls = opts.sources.filter((u) => /^https?:\/\//i.test(u));
	if (ranges.length && !urls.length) {
		log('warn', '没有可用的下载地址，走全量下载');
		return null;
	}

	log(
		'info',
		`差分层已命中：复用 ${mb(reused)}（${((reused / total) * 100).toFixed(1)}%），` +
			`需下载 ${mb(downloadBytes)}，分 ${ranges.length} 段`
	);

	/*
	 * 先写到 .part 再原子替换。
	 *
	 * 不能直接 openSync(dest, 'w')：基准包是用硬链接存的，dest 有可能和它指向
	 * 同一个 inode，一截断就把唯一的差分基准也清空了；而且中途失败会留下半成品。
	 */
	const partFile = opts.dest + '.part';
	let netDone = 0;
	const report = () => {
		const percent = downloadBytes > 0 ? Math.min(99.9, (netDone / downloadBytes) * 100) : 99.9;
		opts.onProgress?.(percent, downloadBytes, netDone, reused, total);
	};
	// 立刻报一次 0%：界面要能马上显示「已复用多少、只需下载多少」
	report();

	let fd: number | undefined;
	let baseFd: number | undefined;
	let assembled = false;
	try {
		fd = openSync(partFile, 'w');
		baseFd = openSync(opts.baseFile, 'r');
		// 先落所有命中的块（按旧包偏移读出来，写到新位置）；这段不推进进度，瞬间完成
		for (const seg of mergeCopies(copies)) {
			const buf = Buffer.allocUnsafe(seg.size);
			readFully(baseFd, buf, seg.from);
			writeSync(fd, buf, 0, seg.size, seg.to);
		}

		for (const r of ranges) {
			let lastErr: any;
			const before = netDone;
			for (const source of urls) {
				try {
					await fetchRange(source, fd, r.start, r.end, MIRROR_STALL_MS, (n) => {
						netDone += n;
						report();
					});
					lastErr = undefined;
					break;
				} catch (e: any) {
					lastErr = e;
					// 这一段可能已经写入一部分，回滚计数再换源，否则进度会超过 100%
					netDone = before;
					report();
					log('warn', `该源取段失败，换下一个源：${e?.message || e}`);
				}
			}
			if (lastErr) throw lastErr;
		}
		assembled = true;
	} finally {
		if (baseFd !== undefined) {
			try {
				closeSync(baseFd);
			} catch {}
		}
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
		// 中途失败（源不支持 Range、断流、磁盘满）：别把 325MB 半成品留在 temp 里
		if (!assembled) {
			try {
				rmSync(partFile, { force: true });
			} catch {}
		}
	}

	// 拼装结果必须与官方安装包逐字节一致，否则宁可重下
	const expect = (opts.sha256 || '').toLowerCase();
	if (expect) {
		const actual = await hashFile(partFile);
		if (actual.toLowerCase() !== expect) {
			try {
				rmSync(partFile, { force: true });
			} catch {}
			throw new Error(`差分拼装结果校验失败（期望 ${expect}，实际 ${actual}）`);
		}
	} else {
		log('warn', '清单未提供安装包 sha256，差分拼装结果无法校验');
	}

	/*
	 * 原子替换：先删掉旧目标再改名。
	 *
	 * 先 unlink 是必须的 —— 目标如果是指向基准包的硬链接，rename 覆盖它虽然不会
	 * 改动基准内容，但删掉链接更保险；且 Windows 上残留的被占用文件会让 rename 失败，
	 * 这种情况抛出后由调用方回退全量。
	 */
	try {
		rmSync(opts.dest, { force: true });
	} catch {}
	renameSync(partFile, opts.dest);

	opts.onProgress?.(100, downloadBytes, downloadBytes, reused, total);
	log(
		'info',
		`差分下载完成：复用 ${mb(reused)}，实下约 ${mb(downloadBytes)}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`
	);
	return { reused, downloaded: downloadBytes };
}
