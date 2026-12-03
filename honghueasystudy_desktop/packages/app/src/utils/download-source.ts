import { createReadStream, createWriteStream, rmSync, statSync } from 'fs';
import { createHash } from 'crypto';
import axios from 'axios';
import { UpdateInformationResource } from '@honghu-desktop/common';

/**
 * 更新包多源下载。
 *
 * 独立于 electron，便于直接跑单测：主进程只负责传进度回调和日志回调。
 */

/** 各源下载时：这么久收不到任何数据就判定该源不可用，直接切下一个 */
export const MIRROR_STALL_MS = 20000;

/**
 * 提示更新前的可达性探测超时。
 *
 * 探测发生在窗口显示之后（`did-finish-load` + 1s，且不 await），**不影响启动速度**。
 * 它只决定「多久之后才会弹更新提示」：超时越长，提示来得越晚、越容易在用户已经切到
 * 别的程序时突然把窗口提到最前。后台下载用另一套 20 秒停滞阈值，不受此值影响。
 */
export const PROBE_TIMEOUT_MS = 6000;

/**
 * 下载更新包时使用的 UA。
 *
 * **不能用浏览器 UA**：GitCode 会校验「UA 与 TLS 指纹是否一致」，非浏览器客户端
 * （Node / axios）却声称自己是 Chrome / Edge 时，下载入口直接返回 418，
 * 表现就是「浏览器点官网链接能秒下，桌面端一直 418」。
 *
 * 也不能留 axios 默认 UA：部分 CDN 节点会拦。
 *
 * 用一个明确自报家门的客户端 UA：既不像浏览器（不会触发一致性校验），
 * 也不再是 axios 默认值（不会被当成脚本流量）。
 */
export const DOWNLOAD_USER_AGENT = 'HonghuEasyStudy/1.0 (Windows NT 10.0; Win64; x64; updater)';

export interface DownloadOptions {
	sha256?: string;
	size?: number;
	onProgress?: (rate: number, total: number, received: number) => void;
	/** 日志出口：主进程写 Logger，测试写 console */
	onLog?: (level: 'info' | 'warn', message: string) => void;
	/** 停滞判定阈值（毫秒），测试时可调小 */
	stallMs?: number;
	/** 是否允许断点续传（dest 已有内容时接着写），默认 true */
	resume?: boolean;
}

/**
 * 下载失败的原因分类。
 *
 * 这个区分直接决定「半成品留不留」：
 * - 网络类（停滞 / 中断 / 超时 / 5xx）：留着，下次从断点接着下；
 * - 内容类（大小不符 / SHA256 不符 / 服务器返回错误页）：必须删掉，否则会拿一个坏包继续往里追加。
 */
export class DownloadError extends Error {
	/** 半成品是否还能续传 */
	readonly resumable: boolean;
	/** HTTP 状态码：网络层错误时带出来，用于识别 416（Range 不被接受） */
	httpStatus?: number;

	constructor(message: string, resumable: boolean) {
		super(message);
		this.name = 'DownloadError';
		this.resumable = resumable;
	}
}

/** 已下载的字节数；文件不存在或读不到按 0 处理 */
function sizeOfFile(file: string): number {
	try {
		return statSync(file).size;
	} catch {
		return 0;
	}
}

/** 流式计算整个文件的 sha256（续传时无法沿用边下边算的 hash，只能最后读一遍） */
function hashFile(file: string): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const hash = createHash('sha256');
		const rs = createReadStream(file);
		rs.on('data', (chunk: Buffer) => hash.update(chunk));
		rs.on('error', (e) => reject(e));
		rs.on('end', () => resolve(hash.digest('hex')));
	});
}

/** 校验本地已有文件是否就是清单里那个包 */
async function verifyLocalFile(file: string, opts: DownloadOptions): Promise<boolean> {
	if (opts.size && sizeOfFile(file) !== opts.size) return false;
	if (!opts.sha256) return true;
	try {
		const actual = await hashFile(file);
		return actual.toLowerCase() === String(opts.sha256).toLowerCase();
	} catch {
		return false;
	}
}

function mb(bytes: number): string {
	return (bytes / 1024 / 1024).toFixed(1) + 'MB';
}

/** 把候选地址整理成去重后的 http(s) 列表 */
export function normalizeUrls(urls: unknown): string[] {
	const list = (Array.isArray(urls) ? urls : []).filter(
		(u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u)
	);
	return [...new Set(list)];
}

/** 把清单里的多源地址整理成去重后的候选列表；urls 优先，url 兜底（兼容旧版清单） */
export function normalizeSources(version: UpdateInformationResource): string[] {
	return normalizeUrls([...(Array.isArray(version.urls) ? version.urls : []), version.url]);
}

export function hostOf(url: string) {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

/**
 * 按来源决定是否走系统代理。
 *
 * - GitCode 走的是国内 CDN（file-cdn.gitcode.com），经代理反而绕远甚至被拦，强制直连；
 *   直连不通时多源回退会自动切到 GitHub，不会卡死在这里。
 * - GitHub 直连在部分网络下不可用，保留 axios 默认行为（读取 HTTP_PROXY/HTTPS_PROXY 等环境代理）。
 */
function proxyFor(url: string): false | undefined {
	try {
		const host = new URL(url).host;
		if (/(^|\.)gitcode\.com$/i.test(host)) return false;
	} catch {}
	return undefined;
}

/**
 * 从单个源下载，失败后可从断点继续。
 *
 * 为什么值得做：安装包 325MB，`downloadFromMirrors` 里一次网络抖动就会
 * 把已经下完的几百 MB 全部删掉重来。服务端本身支持 Range（探测阶段就在用
 * `Range: bytes=0-0`），没有理由不复用。
 *
 * 三个要点：
 * - 本地已有文件先校验一次：上次下完但进程被杀（没来得及写 pending.json）时直接收工。
 * - 大小/校验不符属于「内容坏了」，必须删掉重下；网络中断才保留半成品。
 * - 服务端忽略 Range 返回 200 时要覆盖写，不能追加，否则文件会变成两段拼起来的垃圾。
 */
export function downloadOne(url: string, dest: string, opts: DownloadOptions = {}): Promise<void> {
	const resume = opts.resume !== false;
	const existing = resume ? sizeOfFile(dest) : 0;

	return (async () => {
		if (existing > 0 && opts.size && existing === opts.size && (await verifyLocalFile(dest, opts))) {
			opts.onLog?.('info', `本地已有完整安装包（${mb(opts.size)}），跳过下载：${hostOf(url)}`);
			opts.onProgress?.(100, opts.size, opts.size);
			return;
		}

		let offset = existing;
		if (offset > 0 && (!opts.size || offset >= opts.size)) {
			// 比清单还大，或大小一致但校验没过：残留不可信，从头来
			opts.onLog?.('warn', `本地残留文件不可用（${mb(offset)}），重新下载：${hostOf(url)}`);
			try {
				rmSync(dest, { force: true });
			} catch {}
			offset = 0;
		}

		try {
			await streamOne(url, dest, offset, opts);
		} catch (e: any) {
			// 服务端不认这个断点（416）：丢掉残留，从头再来一次
			if (offset > 0 && e?.httpStatus === 416) {
				opts.onLog?.('warn', `断点无效（HTTP 416），丢弃本地残留重新下载：${hostOf(url)}`);
				try {
					rmSync(dest, { force: true });
				} catch {}
				await streamOne(url, dest, 0, opts);
				return;
			}
			throw e;
		}
	})();
}

/**
 * 建立连接并写盘。startOffset 由调用方根据本地文件大小给出，本函数只负责「从哪接着写」。
 */
function streamOne(url: string, dest: string, startOffset: number, opts: DownloadOptions): Promise<void> {
	const stallMs = opts.stallMs ?? MIRROR_STALL_MS;
	let stream: any;
	let writer: any;
	let timer: any;
	let received = 0;
	let lastTick = Date.now();
	let settled = false;
	let writeFrom = startOffset;
	/** writeFrom === 0 时才有意义：边下边算的 hash */
	const liveHash = createHash('sha256');

	const cleanup = () => {
		clearInterval(timer);
		try {
			stream?.destroy();
		} catch {}
		try {
			writer?.destroy();
		} catch {}
	};

	return new Promise<void>((resolve, reject) => {
		const fail = (err: Error, resumable: boolean) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err instanceof DownloadError ? err : new DownloadError(err?.message || String(err), resumable));
		};

		const headers: Record<string, string> = { 'User-Agent': DOWNLOAD_USER_AGENT };
		if (startOffset > 0) headers.Range = `bytes=${startOffset}-`;

		axios
			.get(url, {
				responseType: 'stream',
				timeout: 20000,
				maxRedirects: 5,
				headers,
				proxy: proxyFor(url),
				validateStatus: (s) => s === 200 || s === 206
			})
			.then((res) => {
				if (settled) {
					res.data?.destroy?.();
					return;
				}
				const partial = res.status === 206;
				if (startOffset > 0 && !partial) {
					// 服务端忽略了 Range（返回 200 + 完整文件）：之前那些字节作废，覆盖写
					opts.onLog?.('warn', `源不支持断点续传，丢弃已下载的 ${mb(startOffset)} 从头下载：${hostOf(url)}`);
					writeFrom = 0;
				}

				const restLength = Number(res.headers['content-length']) || 0;
				// 206 的 content-length 只是剩余长度，总量要把起点加回来
				const total = partial && writeFrom > 0 ? writeFrom + restLength : restLength || opts.size || 0;

				if (partial && writeFrom > 0) {
					opts.onLog?.(
						'info',
						`从断点继续下载（已有 ${mb(writeFrom)} / ${total ? mb(total) : '未知大小'}）：${hostOf(url)}`
					);
				}

				stream = res.data;
				// 续传必须追加写，否则会把已下载的部分截断
				writer = createWriteStream(dest, { flags: writeFrom > 0 ? 'a' : 'w' });

				timer = setInterval(() => {
					if (Date.now() - lastTick > stallMs) {
						fail(new Error(`下载停滞超过 ${Math.round(stallMs / 1000)} 秒`), true);
					}
				}, Math.min(2000, Math.max(200, Math.floor(stallMs / 4))));

				stream.on('data', (chunk: Buffer) => {
					received += chunk.length;
					lastTick = Date.now();
					if (writeFrom === 0) liveHash.update(chunk);
					const done = writeFrom + received;
					opts.onProgress?.(total ? Math.min(100, (done / total) * 100) : 0, total, done);
				});
				stream.on('error', (e: any) => fail(e, true));
				writer.on('error', (e: any) => fail(e, true));
				writer.on('close', () => {
					if (settled) return;
					void (async () => {
						if (settled) return;
						try {
							const actualSize = sizeOfFile(dest);
							if (opts.size && actualSize !== opts.size) {
								return fail(
									new DownloadError(
										`包大小不符：期望 ${opts.size} 字节，实际 ${actualSize} 字节（源可能返回了错误页或被截断）`,
										false
									),
									false
								);
							}
							if (opts.sha256) {
								// 续传时 liveHash 只有后半段，必须整文件重算
								const actual = writeFrom === 0 ? liveHash.digest('hex') : await hashFile(dest);
								if (actual.toLowerCase() !== String(opts.sha256).toLowerCase()) {
									return fail(
										new DownloadError(`SHA256 校验失败（期望 ${opts.sha256}，实际 ${actual}）`, false),
										false
									);
								}
							}
							if (settled) return;
							settled = true;
							clearInterval(timer);
							opts.onProgress?.(100, total || actualSize, actualSize);
							resolve();
						} catch (e: any) {
							fail(e, false);
						}
					})();
				});
				stream.pipe(writer);
			})
			.catch((e) => {
				const status = e?.response?.status;
				const err = new DownloadError(e?.message || String(e), status !== 416);
				err.httpStatus = status;
				fail(err, status !== 416);
			});
	});
}

/** 同一个源最多尝试几次：CDN 偶发连接重置 / 5xx / 中途断流，重试一次往往就通了 */
export const SOURCE_ATTEMPTS = 3;

/** 同一个源两次尝试之间的间隔，给 CDN 一点恢复时间 */
export const SOURCE_RETRY_DELAY_MS = 1200;

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 删除下载到一半的文件。
 *
 * Windows 上流刚 abort 时写句柄可能还没释放，直接 rmSync 会抛 EBUSY/EPERM；
 * 重试几次基本都能删掉。即使最终没删掉也不影响后续：createWriteStream 默认会截断重写。
 */
async function removePartial(file: string): Promise<void> {
	for (let i = 0; i < 6; i++) {
		try {
			rmSync(file, { force: true });
			return;
		} catch {
			await wait(120);
		}
	}
}

export interface MirrorDownloadOptions extends DownloadOptions {
	/** 每个源的尝试次数（含首次），默认 3 */
	attemptsPerSource?: number;
	/** 重试间隔（毫秒），默认 1200 */
	retryDelayMs?: number;
}

/**
 * 多源下载：每个源先重试若干次，仍失败再换下一个源。
 *
 * 顺序是「源优先」而不是「次数优先」：同一源连续重试比来回切源更容易命中
 * CDN 的临时抖动（换源会重新走 DNS + 握手，慢且未必更可靠）。
 * 失败时按错误类型决定半成品去留：网络中断留着续传，大小/校验不符才删掉重来。
 *
 * 校验必须放在这里而不只是下载之后 —— 镜像站最常见的故障是「返回 200 但内容是错误页」，
 * 那种情况只有校验能发现，否则会拿一个坏包去覆盖用户的程序目录。
 */
export async function downloadFromMirrors(
	sources: string[],
	dest: string,
	opts: MirrorDownloadOptions = {}
): Promise<string> {
	const failures: string[] = [];
	const log = opts.onLog || (() => {});
	const attempts = Math.max(1, opts.attemptsPerSource ?? SOURCE_ATTEMPTS);
	const retryDelay = Math.max(0, opts.retryDelayMs ?? SOURCE_RETRY_DELAY_MS);

	for (let i = 0; i < sources.length; i++) {
		const url = sources[i];

		for (let attempt = 1; attempt <= attempts; attempt++) {
			try {
				log('info', `下载更新包（源 ${i + 1}/${sources.length}，第 ${attempt}/${attempts} 次）：${hostOf(url)}`);
				await downloadOne(url, dest, opts);
				log('info', '下载完成：' + url);
				return url;
			} catch (e: any) {
				const msg = e?.message || String(e);
				const resumable = e instanceof DownloadError ? e.resumable : false;
				if (resumable) {
					// 网络类失败：半成品留着，下一次尝试或下一个源直接接着写
					const kept = sizeOfFile(dest);
					if (kept > 0) log('warn', `已下载的 ${mb(kept)} 已保留，稍后从断点继续`);
				} else {
					// 内容类失败（大小/校验不符）：留着只会污染后面的追加写
					await removePartial(dest);
				}

				if (attempt < attempts) {
					log('warn', `源下载失败，准备重试（${attempt + 1}/${attempts}）：${hostOf(url)} — ${msg}`);
					await wait(retryDelay);
					continue;
				}

				log('warn', `源不可用，切换下一个：${url} — ${msg}`);
				failures.push(`${hostOf(url)}（尝试 ${attempts} 次）：${msg}`);
			}
		}
	}

	throw new Error('所有下载源均不可用：\n  ' + failures.join('\n  '));
}

export interface ProbeAttempt {
	url: string;
	ok: boolean;
	/** 供日志展示：HTTP 状态码 / 超时 / 网络错误 */
	detail: string;
}

export interface ProbeResult {
	/** 是否至少有一个源可用 */
	ok: boolean;
	/** 第一个可用的源 */
	url?: string;
	attempts: ProbeAttempt[];
}

/**
 * 探测单个地址能否真正下载。
 *
 * 两个必须注意的点：
 * - **只能用带 Range 的 GET**。GitCode 的附件地址对 HEAD 直接返回 401（实测），
 *   用 HEAD 探测会把唯一可用的源误判成死链，导致永远不提示更新。
 * - **拿到响应头就要销毁流**。服务器可能忽略 Range 直接返回 200 + 整个安装包，
 *   读下去等于白下 324MB；responseType 设成 stream 才有机会在首块数据前中断。
 */
export async function probeOne(url: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeAttempt> {
	try {
		const res = await axios.get(url, {
			responseType: 'stream',
			timeout: timeoutMs,
			maxRedirects: 5,
			headers: { 'User-Agent': DOWNLOAD_USER_AGENT, Range: 'bytes=0-0' },
			proxy: proxyFor(url),
			validateStatus: () => true
		});
		try {
			res.data?.destroy?.();
		} catch {}
		// 200 是服务器忽略了 Range（仍然可用），206 才是标准的分段响应
		const ok = res.status === 200 || res.status === 206;
		return { url, ok, detail: `HTTP ${res.status}` };
	} catch (e: any) {
		const detail = e?.code === 'ECONNABORTED' ? `超时 ${timeoutMs}ms` : e?.code || e?.message || String(e);
		return { url, ok: false, detail: String(detail) };
	}
}

/**
 * 并发探测所有下载源，任一可达即可。
 *
 * 必须并发：两个源都不可达时，串行会让提示延后到 2×超时。
 * 这里不影响启动（探测在窗口显示之后才开始），影响的只是「更新提示多久出现」。
 */
export async function probeSources(
	sources: string[],
	opts: { timeoutMs?: number; onLog?: (level: 'info' | 'warn', msg: string) => void } = {}
): Promise<ProbeResult> {
	const list = normalizeUrls(sources);
	if (!list.length) return { ok: false, attempts: [] };

	const attempts = await Promise.all(list.map((url) => probeOne(url, opts.timeoutMs ?? PROBE_TIMEOUT_MS)));
	const hit = attempts.find((a) => a.ok);

	const log = opts.onLog || (() => {});
	for (const a of attempts) {
		log(a.ok ? 'info' : 'warn', `探测 ${hostOf(a.url)}：${a.detail}`);
	}

	return { ok: !!hit, url: hit?.url, attempts };
}
