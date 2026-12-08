import { app, dialog, clipboard, shell } from 'electron';
import { eq, gt, rcompare } from 'semver';
import { Logger } from '../logger';
import { join, dirname, resolve } from 'path';
import { existsSync, mkdirSync, readFileSync, readdirSync, rm, rmSync, statSync, writeFileSync } from 'fs';
import * as fsMod from 'fs';
import { getCurrentWebContents, moveWindowToTop } from '../utils';
import { downloadFromMirrors, hostOf, normalizeUrls } from '../utils/download-source';
import { downloadDifferential } from '../utils/differential';
import { killStaleInstaller, resolveInstallDir, spawnInstallerWizard } from '../utils/installer';
import { progressLogPath } from '../utils/update-window';
import { detectLinuxDistro, pickPlatformInstaller } from '../utils/platform-installer';
import { HonghuApi, ChangelogVersion, UpdateInformationResource } from '@honghu-desktop/common';

const logger = Logger('updater');

/** 安装包临时目录名（放在系统 temp 下，不污染安装目录） */
const PENDING_DIR_NAME = 'honghu-update';
/** 旧版差分基准目录名（曾放在 temp 下，5.12+ 已迁到 userData，这里只用于清理残留） */
const LEGACY_DIFF_BASE_DIR_NAME = 'honghu-update-base';

export interface UpdateCheckResult {
	/** 是否成功完成检测（false 表示网络/解析失败，不能据此判断版本高低） */
	ok: boolean;
	/** 当前运行的版本 */
	current: string;
	/** 远程清单里的最新版本号（无新版本时即当前版本） */
	latest?: string;
	hasUpdate: boolean;
	error?: 'network' | 'unknown';
	/**
	 * 历史字段：旧版在提示更新前会探一遍下载源，全部不可达时置为 'unreachable' 并静默跳过。
	 *
	 * 现在不再探测（见 checkUpdate 里的说明），这个字段恒为 undefined，保留仅为兼容
	 * 仍在读它的渲染端代码。
	 */
	blocked?: 'unreachable';
}

export interface UpdateDownloadResult {
	ok: boolean;
	/** 失败原因，供渲染端展示 */
	reason?: 'no-installer' | 'no-install-dir' | 'manual-download' | 'cancelled';
	tag?: string;
	/** 安装包大小（字节） */
	size?: number;
	/** 覆盖安装的目标目录 */
	installDir?: string;
}

/** 已下载完成、等待安装的安装包 */
interface PendingInstaller {
	tag: string;
	exePath: string;
	installDir: string;
	size?: number;
}

/** 落盘的待安装任务（重启后还能继续装，避免白下 260MB） */
interface PendingMeta {
	tag: string;
	exePath: string;
	installDir?: string;
	size?: number;
	downloadedAt: number;
}

const PENDING_META_NAME = 'pending.json';

/**
 * 安装任务留痕。
 *
 * 之前 `installUpdate()` 调度成功后不留任何记录，重启后 `restorePendingInstaller()`
 * 只会说「上次已经下载完成，随时可以安装」——用户根本分不清是没点安装、点了没生效，
 * 还是装失败了。写一份 job 记录后，重启时能读进度窗口日志，把真实结果告诉用户。
 */
interface InstallJob {
	tag: string;
	startedAt: number;
	waitPid: number;
	logPath: string;
	mode: 'progress-window' | 'silent' | 'wizard';
}

const INSTALL_JOB_NAME = 'install-job.json';

/** 任务记录超过这个时长还遇到「版本没升上去」，就认为上次安装没成功 */
const INSTALL_JOB_STALE_MS = 30 * 60 * 1000;

let pendingInstaller: PendingInstaller | null = null;

/**
 * 是否正在写安装包（下载 / 差分拼装中）。
 *
 * cleanupUpdateResidue 在「没有待安装任务」时会整删临时目录 —— 下载进行中
 * pendingInstaller 还是 null，若此时用户点「检查更新」就会把正在写的文件删掉。
 */
let downloading = false;

/** 主程序名：注册表反推的目录里要确认确实是本程序，防止装进同名残留目录 */
const APP_EXE_NAMES = ['鸿鹄易学.exe'];

/**
 * 从版本清单里挑出比当前版本更高的最新一条。
 *
 * 原实现用 versions.find(...) 取「第一个」更高的版本，
 * 清单若不是严格升序（手工追加时很容易乱序）就会漏掉真正的最新版，
 * 这里改为取最大值。
 */
function pickNewest(current: string, versions: UpdateInformationResource[]): UpdateInformationResource | undefined {
	const newer = (versions || []).filter((v) => {
		if (!v || typeof v.tag !== 'string') return false;
		try {
			return gt(v.tag, current);
		} catch {
			// 非法 semver 直接忽略，不能让一条脏数据让整个检测失效
			return false;
		}
	});
	newer.sort((a, b) => {
		try {
			return rcompare(a.tag, b.tag);
		} catch {
			return 0;
		}
	});
	return newer[0];
}

/**
 * 更新弹窗里最多列出几个版本的日志。
 *
 * 跨大版本的用户（比如 5.0 → 5.4）会同时命中好几段，全列出来就变成长文；
 * 截断后仍保留最新的这些，旧的自然会被用户忽略。
 */
const NOTES_MAX_VERSIONS = 6;
/** 单个小节里的条目上限，防止某次版本刷出几十条把弹窗撑爆 */
const NOTES_MAX_ITEMS = 12;

/**
 * 从官网更新日志里截取「当前版本之后、最新版本之前」的段落。
 *
 * 只挑比 current 新的：已经装过的版本再列一遍没有意义。
 * 版本号解析失败（旧的脏数据）一律跳过，不能让日志把更新流程带崩。
 */
function collectNotes(current: string, newestTag: string, changelog: any): ChangelogVersion[] {
	const list = Array.isArray(changelog?.versions) ? changelog.versions : [];
	const picked: ChangelogVersion[] = [];

	for (const v of list) {
		if (!v || typeof v.version !== 'string') continue;
		try {
			if (!gt(v.version, current)) continue;
			if (newestTag && gt(v.version, newestTag)) continue;
		} catch {
			continue;
		}
		const sections = (Array.isArray(v.sections) ? v.sections : [])
			.map((s: any) => ({
				title: String(s?.title || '').trim() || '更新',
				items: (Array.isArray(s?.items) ? s.items : [])
					.map((x: any) => String(x))
					.filter(Boolean)
					.slice(0, NOTES_MAX_ITEMS)
			}))
			.filter((s: { items: string[] }) => s.items.length);
		if (!sections.length) continue;
		picked.push({ version: v.version, date: typeof v.date === 'string' ? v.date : '', sections });
	}

	picked.sort((a, b) => {
		try {
			return rcompare(a.version, b.version);
		} catch {
			return 0;
		}
	});
	return picked.slice(0, NOTES_MAX_VERSIONS);
}

/** 更新日志的内存缓存：同一次运行里手动点几次「检查更新」不必反复拉 */
let changelogCache: { at: number; data: any } | null = null;
const CHANGELOG_TTL = 10 * 60 * 1000;
/**
 * 拉取失败只短暂缓存。
 *
 * 启动检测经常发生在网络还没就绪时（Wi-Fi 刚连上、代理还没起、DNS 还没通），
 * 若像成功结果一样缓存 10 分钟，用户紧接着点「检查更新」就会整整十分钟都看不到日志。
 */
const CHANGELOG_FAIL_TTL = 60 * 1000;

/**
 * @param force 手动检查更新时强制刷新，避免拿到几分钟前的旧日志
 */
async function loadChangelog(force = false): Promise<any> {
	const age = changelogCache ? Date.now() - changelogCache.at : Infinity;
	const ttl = changelogCache?.data ? CHANGELOG_TTL : CHANGELOG_FAIL_TTL;
	if (!force && changelogCache && age < ttl) return changelogCache.data;

	const data = await HonghuApi.getChangelogSafe().catch(() => null);
	changelogCache = { at: Date.now(), data };
	if (!data) logger.warn('更新日志拉取失败，本次更新弹窗将不展示日志');
	return data;
}

/**
 * 更新残留清理。
 *
 * - 旧版就地更新（<=3.2.0）会在 resources/ 下留 `app-old-*`（约 77MB）与 `pending-update`，
 *   现在不再走那条路，升级到本版后一并清掉。
 * - 只在新版本已经跑起来之后（即本次启动）清理，因此不会影响回滚：
 *   若上次替换失败，app 目录仍是旧的，此时残留的 app-old-* 反而可能是唯一可用副本，
 *   所以这里只在 app 目录结构完整时才删。
 */
export function cleanupUpdateResidue() {
	if (!app.isPackaged) return;
	try {
		const appPath = app.getAppPath();
		const parent = dirname(appPath);
		if (existsSync(parent)) {
			const currentIntact = existsSync(join(appPath, 'package.json')) && existsSync(join(appPath, 'lib'));
			if (!currentIntact) {
				logger.warn('当前程序目录结构不完整，跳过更新残留清理');
			} else {
				const legacyPending = join(parent, 'pending-update');
				if (existsSync(legacyPending)) {
					rm(legacyPending, { recursive: true, force: true }, () => {});
					logger.info('已清理旧版就地更新的临时目录');
				}
				for (const name of readdirSync(parent)) {
					if (!name.startsWith('app-old-')) continue;
					rm(join(parent, name), { recursive: true, force: true }, (err) => {
						if (err) logger.warn('清理旧版本目录失败', name, err);
						else logger.info('已清理旧版本备份目录', name);
					});
				}
			}
		}
		// 安装包临时文件：没有待安装任务、也不在下载中时才清，避免长期占用 260MB+
		if (!pendingInstaller && !downloading) {
			// 删之前最后补种一次基准：pending.json 丢了但安装包还在时，这里是唯一的救回机会
			seedDiffBaseFromPending();
			const tmp = pendingDir();
			if (existsSync(tmp)) rm(tmp, { recursive: true, force: true }, () => {});
		}
		// 旧版把差分基准放在 temp 下（300MB+）：先搬到 userData，再回收
		migrateLegacyDiffBase();
		// 基准目录按数量收敛：首次/手动安装由安装器直接写进来，没有这一步会一直滚大
		pruneDiffBases();
	} catch (e) {
		logger.warn('清理更新残留失败', e);
	}
}

function pendingDir() {
	return join(app.getPath('temp'), PENDING_DIR_NAME);
}

function pendingMetaPath() {
	return join(pendingDir(), PENDING_META_NAME);
}

function installJobPath() {
	return join(pendingDir(), INSTALL_JOB_NAME);
}

function writeInstallJob(job: InstallJob) {
	try {
		mkdirSync(pendingDir(), { recursive: true });
		writeFileSync(installJobPath(), JSON.stringify(job, null, 4));
	} catch (e) {
		logger.warn('写入安装任务记录失败', e);
	}
}

function readInstallJob(): InstallJob | null {
	try {
		if (!existsSync(installJobPath())) return null;
		const job = JSON.parse(readFileSync(installJobPath(), 'utf8')) as InstallJob;
		return job && typeof job.tag === 'string' ? job : null;
	} catch {
		return null;
	}
}

/** 读取进度窗口日志的尾部，写进 updater.log —— 下次启动一眼能看出上次卡在哪一步 */
function reportProgressLog(logPath?: string) {
	if (!logPath || !existsSync(logPath)) {
		logger.warn('上次安装没有留下进度窗口日志（进程可能根本没起来）');
		return '';
	}
	try {
		const lines = readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
		const tail = lines.slice(-30);
		logger.warn('上次安装进度窗口日志（末 ' + tail.length + ' 行）：\n' + tail.join('\n'));
		return tail.slice(-8).join(' | ');
	} catch (e) {
		logger.warn('读取安装日志失败', e);
		return '';
	}
}

function savePendingMeta(pending: PendingInstaller) {
	try {
		mkdirSync(pendingDir(), { recursive: true });
		const meta: PendingMeta = {
			tag: pending.tag,
			exePath: pending.exePath,
			installDir: pending.installDir,
			size: pending.size,
			downloadedAt: Date.now()
		};
		writeFileSync(pendingMetaPath(), JSON.stringify(meta, null, 4));
	} catch (e) {
		// 记录失败不影响本次安装，只是重启后要重新下载
		logger.warn('写入待安装任务记录失败', e);
	}
}

/**
 * 差分复用的基准包目录：放在 userData 下，不放系统 temp。
 *
 * temp 随时会被系统、磁盘清理工具或用户自己清空，基准包一丢就退化成全量下载（260MB+）；
 * userData 在卸载前不会被系统清理动到，装一次就能撑过整个版本周期。
 * 仍然与 pendingDir 分开：安装时 pending 会被整删，基准包必须活下来。
 */
const DIFF_BASE_DIR_NAME = 'update-base';

/**
 * 基准包最多保留几份（含当前版本那份）。
 *
 * 保留而不是每次清空：用户回退到旧版本时还能直接用上对应基准。
 * 正常情况是硬链接，不额外占空间；硬链接失败才复制，所以上限别开太大。
 */
const DIFF_BASE_KEEP = 3;

function diffBaseDir(): string {
	return join(app.getPath('userData'), DIFF_BASE_DIR_NAME);
}

/** 版本号相等判断：'v5.11.1' 与 '5.11.1' 视为同一版；解析不了就退回字符串比较 */
function sameVersion(a: string, b: string): boolean {
	const x = String(a || '').trim();
	const y = String(b || '').trim();
	if (!x || !y) return false;
	try {
		return eq(x, y);
	} catch {
		return x === y;
	}
}

/**
 * 找一份可用于差分的旧安装包。
 *
 * 只认「基准版本 == 当前已安装版本」的那份（例如已装 5.11.1 就用 base-5.11.1.exe）。
 * 版本对不上说明这份包不是用户手上正在跑的那个（下完没装、回退过旧版、或别的原因留下的），
 * 虽然拿它拼装最终仍会被 sha256 校验兜住，但复用命中率会明显下降，等于用全量的时间赌一次差分。
 * 因此宁可回退全量，也不使用版本不匹配的基准。
 *
 * 版本不匹配的旧基准**不删**：用户回退到那个版本时还能直接复用。
 * 必须连配套 blockmap 一起存在才算可用 —— 没有旧 blockmap 就不知道旧包里每块的偏移，
 * 差分支路走不下去。
 */
function findDiffBase(): { exe: string; blockmap: string } | undefined {
	const dir = diffBaseDir();
	let names: string[] = [];
	try {
		names = readdirSync(dir).filter((f) => /^base-.+\.exe$/i.test(f));
	} catch {
		// 目录还不存在：从没留过基准
		return undefined;
	}

	const current = app.getVersion();
	const candidates: { exe: string; blockmap: string; mtime: number }[] = [];
	for (const name of names) {
		const m = /^base-(.+)\.exe$/i.exec(name);
		if (!m || !sameVersion(m[1], current)) continue;
		const exe = join(dir, name);
		const blockmap = exe + '.blockmap';
		if (!existsSync(blockmap)) continue;
		try {
			candidates.push({ exe, blockmap, mtime: statSync(exe).mtimeMs });
		} catch {
			// 刚好被清理掉，忽略
		}
	}

	if (!candidates.length) {
		const kept =
			names
				.map((n) => n.replace(/^base-/i, '').replace(/\.exe$/i, ''))
				.filter(Boolean)
				.join(' / ') || '无';
		logger.info(`没有与当前版本 ${current} 匹配的差分基准（已有：${kept}），下次走全量下载`);
		return undefined;
	}

	candidates.sort((a, b) => b.mtime - a.mtime);
	logger.info('使用与当前版本匹配的差分基准：' + candidates[0].exe);
	return { exe: candidates[0].exe, blockmap: candidates[0].blockmap };
}

/** pending 目录里某个版本的 blockmap 落盘位置（与 fetchBlockmap 的约定一致） */
function pendingBlockmapOf(tag: string) {
	return join(pendingDir(), `blockmap-${tag}.blockmap`);
}

/**
 * 把刚校验通过的安装包（或即将/已经安装上的安装包）留作下次差分的基准。
 *
 * 用硬链接而不是复制：同一个卷上零成本，也不额外占 325MB。
 * 硬链接失败（userData 与 temp 不在同一卷、文件系统不支持）再退回复制。
 * blockmap 只有 300KB 左右，直接复制。
 *
 * 文件名带版本号（base-<tag>.exe），并按数量保留最近几份：
 * 不再每次更新都把历史基准清空 —— 用户回退到旧版本时仍能命中对应基准。
 *
 * 默认 blockmap 缺了就不留（留一个没法差分的旧包只是白占空间）；
 * 但「安装完成后补种」这条路允许 keepWithoutBlockmap：手动安装 / 首次安装的用户
 * 本地只有安装包本体、没有 blockmap，先把本体留下，等能用时再用。
 */
function keepAsDiffBase(exePath: string, tag: string, blockmapPath?: string, keepWithoutBlockmap = false) {
	const hasMap = !!blockmapPath && existsSync(blockmapPath);
	if (!hasMap && !keepWithoutBlockmap) {
		logger.info('没有可用的 blockmap，本次不保留差分基准（下次更新走全量）');
		return;
	}
	const dir = diffBaseDir();
	const target = join(dir, `base-${tag}.exe`);
	const targetMap = target + '.blockmap';
	try {
		mkdirSync(dir, { recursive: true });
		const sameExe = existsSync(target) && statSync(target).size === statSync(exePath).size;
		const sameMap = hasMap ? existsSync(targetMap) && statSync(targetMap).size === statSync(blockmapPath!).size : true;
		if (!(sameExe && sameMap)) {
			// 必须先删旧目标：linkSync 遇到已存在的文件直接 EEXIST，不会覆盖
			try {
				rmSync(target, { force: true });
				rmSync(targetMap, { force: true });
			} catch {}
			try {
				// 硬链接：同卷零拷贝；pending 里的文件被删掉后链接依然有效
				fsMod.linkSync(exePath, target);
			} catch {
				fsMod.copyFileSync(exePath, target);
			}
			if (hasMap) fsMod.copyFileSync(blockmapPath!, targetMap);
			logger.info(
				hasMap ? '已保留差分基准：' + target : '已保留安装包本体（缺少 blockmap，暂不能用于差分）：' + target
			);
		}
		pruneDiffBases(target);
	} catch (e) {
		logger.warn('保留差分基准失败（下次更新会走全量）', e);
	}
}

/**
 * 是否已经有「与当前安装版本精确匹配、且带配套 blockmap」的基准。
 *
 * 用于补种/迁移前的判断：没有精确匹配的基准时，下一次更新一定退回全量下载，
 * 才值得去临时目录里翻安装包。不打印日志 —— 调用方自己知道缺不缺。
 */
function hasDiffBaseForCurrent(): boolean {
	const dir = diffBaseDir();
	const current = app.getVersion();
	try {
		for (const name of readdirSync(dir)) {
			const m = /^base-(.+)\.exe$/i.exec(name);
			if (!m || !sameVersion(m[1], current)) continue;
			if (existsSync(join(dir, name + '.blockmap'))) return true;
		}
	} catch {
		// 目录还不存在：肯定没有
	}
	return false;
}

/**
 * 把旧版留在 %TEMP%\honghu-update-base 的差分基准搬到 userData，搬完再回收。
 *
 * 5.12.0 及更早还放在 temp 下，而 temp 随时会被系统、磁盘清理工具或用户自己清空 ——
 * 2026-12-08 的 5.12.0 → 5.13.0 就是这么退化成整包下载 343MB 的：前一天存的
 * base-5.12.0.exe 已经被系统收走。升级到本版后再遇到这个目录**不能直接 rm**：
 * 里面那份 base-<当前版本>.exe 往往是用户机器上唯一可用的差分源，删掉等于
 * 下个版本再全量下一次。
 *
 * 只搬「exe + blockmap 成对」的文件：缺 blockmap 就不知道旧包里每块的偏移，
 * 差分支路走不下去。同卷是硬链接（零拷贝），跨卷才真复制一份 343MB。
 * 迁移失败时保留原目录，下次启动再试，绝不先删后搬。
 */
function migrateLegacyDiffBase() {
	const legacy = join(app.getPath('temp'), LEGACY_DIFF_BASE_DIR_NAME);
	if (!existsSync(legacy)) return;

	/*
	 * 已经有与当前版本精确匹配的基准就不再搬：剩下的只对「回退版本」有用，
	 * 而跨卷时一份要真复制 343MB，启动阶段同步复制会把主线程卡住，得不偿失。
	 */
	if (hasDiffBaseForCurrent()) {
		rm(legacy, { recursive: true, force: true }, (err) => {
			if (err) logger.warn('回收旧版差分基准目录失败', err);
			else logger.info('当前版本已有差分基准，直接回收旧版留在临时目录的副本');
		});
		return;
	}

	const current = app.getVersion();
	const pairs: { exe: string; tag: string; mtime: number }[] = [];
	try {
		for (const name of readdirSync(legacy)) {
			const m = /^base-(.+)\.exe$/i.exec(name);
			if (!m) continue;
			const exe = join(legacy, name);
			if (!existsSync(exe + '.blockmap')) continue;
			try {
				pairs.push({ exe, tag: m[1], mtime: statSync(exe).mtimeMs });
			} catch {
				// 刚好被清理掉，忽略
			}
		}
	} catch (e) {
		logger.warn('读取旧版差分基准目录失败', e);
		return;
	}

	if (!pairs.length) {
		// 只有没跑完的残留（没有 blockmap），没有可搬的东西
		rm(legacy, { recursive: true, force: true }, () => {});
		logger.info('旧版差分基准目录里没有成套的基准包，直接回收');
		return;
	}

	// 当前版本排最前：它才是下一次更新真正用得上的那份；其余只在名额有余时顺便带上
	pairs.sort((a, b) => {
		const ac = sameVersion(a.tag, current) ? 0 : 1;
		const bc = sameVersion(b.tag, current) ? 0 : 1;
		return ac !== bc ? ac - bc : b.mtime - a.mtime;
	});

	let moved = 0;
	for (const p of pairs) {
		if (moved >= DIFF_BASE_KEEP) break;
		keepAsDiffBase(p.exe, p.tag, p.exe + '.blockmap');
		// keepAsDiffBase 内部吞掉异常，只能靠目标文件是否存在来判断这一步成没成
		const target = join(diffBaseDir(), `base-${p.tag}.exe`);
		if (existsSync(target) && existsSync(target + '.blockmap')) moved++;
		else logger.warn(`迁移差分基准失败（保留临时目录，下次启动重试）：${p.exe}`);
	}

	if (!moved) {
		logger.warn('旧版差分基准一份都没迁成功，暂不回收临时目录');
		return;
	}
	logger.info(`已把 ${moved} 份旧版差分基准从临时目录迁到 ${diffBaseDir()}`);
	rm(legacy, { recursive: true, force: true }, (err) => {
		if (err) logger.warn('回收旧版差分基准目录失败', err);
		else logger.info('已回收旧版留在临时目录的差分基准');
	});
}

/**
 * 用临时目录里「当前版本」的安装包补种差分基准。
 *
 * 覆盖两条会漏掉基准的路径：
 *   1. 安装器的 `customInstall` 自复制失败（见 build/installer.nsh，失败会写日志）；
 *   2. pending.json 丢过（清理工具、手工删），但安装包和 blockmap 还躺在临时目录里。
 *
 * 必须在删临时目录之前调用。临时目录里没有当前版本的包就什么也不做 —— 不猜、
 * 不拿别的版本的包冒充，拼装结果再被 sha256 拦下只会白费一次下载。
 *
 * @param excludeExe 本次即将被写入的安装包路径（updateApp 用）。硬链接出去的基准
 *   和被下载写入的文件若是同一个 inode，下载一截断就把基准也一起毁了 —— 和
 *   differential.ts 里「先写 .part」防的是同一件事，这里直接跳过它。
 */
function seedDiffBaseFromPending(excludeExe?: string) {
	const current = app.getVersion();
	if (hasDiffBaseForCurrent()) return;

	const dir = pendingDir();
	if (!existsSync(dir)) return;

	// blockmap 必须落成这个名字才对得上（见 fetchBlockmap / pendingBlockmapOf）
	const blockmap = pendingBlockmapOf(current);
	if (!existsSync(blockmap)) {
		logger.info(`临时目录里没有 ${current} 的 blockmap，无法补种差分基准`);
		return;
	}

	const candidates: string[] = [];
	const skip = excludeExe ? resolve(excludeExe) : '';
	// pending.json 里的 exePath 最可信，先用它
	try {
		const meta = JSON.parse(readFileSync(pendingMetaPath(), 'utf8')) as PendingMeta;
		if (meta && typeof meta.exePath === 'string' && sameVersion(meta.tag, current) && existsSync(meta.exePath)) {
			if (resolve(meta.exePath) !== skip) candidates.push(meta.exePath);
		}
	} catch {
		// 没有或坏了，退回按文件名认
	}
	try {
		for (const name of readdirSync(dir)) {
			if (!/\.exe$/i.test(name)) continue;
			// honghueasystudy-5.13.0-setup-win-x64.exe
			const m = /^.*?-(\d+(?:\.\d+)+?(?:-[\w.]+)?)-setup/i.exec(name);
			if (!m || !sameVersion(m[1], current)) continue;
			const exe = join(dir, name);
			if (resolve(exe) === skip) continue;
			if (!candidates.includes(exe)) candidates.push(exe);
		}
	} catch {
		// 读不了就只靠 pending.json
	}

	if (!candidates.length) {
		logger.info(`临时目录里没有 ${current} 的安装包，无法补种差分基准（下次更新会全量下载）`);
		return;
	}
	candidates.sort((a, b) => {
		try {
			return statSync(b).mtimeMs - statSync(a).mtimeMs;
		} catch {
			return 0;
		}
	});

	keepAsDiffBase(candidates[0], current, blockmap);
	if (hasDiffBaseForCurrent()) logger.info(`已用临时目录里的 ${current} 安装包补种差分基准：${candidates[0]}`);
	else logger.warn(`补种差分基准失败，下次更新会全量下载：${candidates[0]}`);
}

/**
 * 只淘汰超出保留数量的旧基准（连同配套 blockmap），不整目录清空。
 *
 * 配额只算「成套的」（exe + blockmap）：没 blockmap 的孤儿包不能差分，
 * 不该占掉一份名额把它挤出去；但**当前版本**那份无论有没有 blockmap 都保留 ——
 * 那是用户机器上唯一对应当前程序的安装包，手动/首次安装只能留下这一份。
 */
function pruneDiffBases(keepExe?: string) {
	const dir = diffBaseDir();
	const files: { name: string; version: string; mtime: number; usable: boolean }[] = [];
	const junk: string[] = [];
	try {
		for (const name of readdirSync(dir)) {
			const m = /^base-(.+)\.exe$/i.exec(name);
			if (!m) {
				// base-*.exe.blockmap 跟 exe 成对处理；其余都是没跑完的残留
				// （例如安装器复制了但重命名失败，会留下一个别的名字的安装包）
				if (!/^base-.+\.exe\.blockmap$/i.test(name)) junk.push(name);
				continue;
			}
			let mtime = 0;
			let usable = false;
			try {
				const exe = join(dir, name);
				mtime = statSync(exe).mtimeMs;
				usable = existsSync(exe + '.blockmap');
			} catch {}
			files.push({ name, version: m[1], mtime, usable });
		}
	} catch {
		return;
	}
	files.sort((a, b) => b.mtime - a.mtime);

	const current = app.getVersion();
	const keep = new Set<string>();
	if (keepExe) keep.add(keepExe);
	/*
	 * 当前安装版本那份永久锁定。
	 *
	 * 它是唯一能精确匹配的基准；「一路点更新但都不安装」会不断写入新的基准，
	 * 若单纯按 mtime 淘汰，旧的那份几次之后就被挤掉（它恰好是最旧的），
	 * 之后每次更新只能全量下载。这里先把它保住，剩余名额再给最新的。
	 */
	for (const f of files) {
		if (sameVersion(f.version, current)) keep.add(join(dir, f.name));
	}
	let usableKept = files.filter((f) => f.usable && keep.has(join(dir, f.name))).length;
	for (const f of files) {
		if (!f.usable) continue;
		const exe = join(dir, f.name);
		if (keep.has(exe)) continue;
		if (usableKept >= DIFF_BASE_KEEP) break;
		keep.add(exe);
		usableKept++;
	}
	for (const f of files) {
		const exe = join(dir, f.name);
		if (keep.has(exe)) continue;
		try {
			rmSync(exe, { force: true });
			rmSync(exe + '.blockmap', { force: true });
			logger.info('已淘汰旧差分基准：' + f.name);
		} catch (e) {
			logger.warn('清理旧差分基准失败：' + f.name, e);
		}
	}
	for (const name of junk) {
		try {
			rmSync(join(dir, name), { force: true });
			logger.info('已清理基准目录里的无效文件：' + name);
		} catch (e) {
			logger.warn('清理基准目录无效文件失败：' + name, e);
		}
	}
}

/**
 * 下载新版本的 blockmap（约 300KB）。
 *
 * electron-builder 打包时就会生成、随安装包一起发布，不需要额外产物。
 * 走同一套多源下载 + sha256 校验；任何一步失败都当成「没有差分可用」，
 * 由调用方回退全量，不影响更新本身。
 */
async function fetchBlockmap(
	info: { urls?: string[]; sha256?: string; size?: number } | undefined,
	tag: string
): Promise<string | undefined> {
	const sources = normalizeUrls(info?.urls);
	if (!sources.length) return undefined;
	const file = join(pendingDir(), `blockmap-${tag}.blockmap`);
	try {
		await downloadFromMirrors(sources, file, {
			sha256: info?.sha256,
			size: info?.size,
			// 清单很小，不值得为它保留断点
			resume: false,
			attemptsPerSource: 1,
			onLog: (level, msg) => (level === 'warn' ? logger.warn(msg) : logger.info(msg))
		});
		return file;
	} catch (e: any) {
		logger.warn('blockmap 获取失败，改用全量下载：' + (e?.message || e));
		return undefined;
	}
}

/**
 * 清理 pending 目录里不属于本次更新的残留。
 *
 * 之前这里是整目录 rm -rf，等于每次点更新都把上次下到一半的 325MB 删掉。
 * 现在只清「别的版本的安装包 / blockmap」和「旧日志」，当前版本的安装包保留给断点续传。
 * pending.json / install-job.json 一律不动：它们的生命周期由 clearPendingInstaller 管。
 */
function prunePendingDir(dir: string, keepExe: string) {
	let entries: string[] = [];
	try {
		entries = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of entries) {
		if (name === keepExe) continue;
		const stale = /\.(exe|blockmap|log)$/i.test(name);
		if (!stale) continue;
		try {
			rmSync(join(dir, name), { force: true });
		} catch (e) {
			logger.warn('清理旧安装包残留失败：' + name, e);
		}
	}
}

/** 清掉待安装任务（安装包 + 记录） */
export function clearPendingInstaller() {
	pendingInstaller = null;
	try {
		rmSync(pendingDir(), { recursive: true, force: true });
	} catch (e) {
		logger.warn('清理安装包临时目录失败', e);
	}
}

/**
 * 恢复上次已下载但未安装的安装包。
 *
 * NSIS 静默安装完成后不会拉起应用，用户也可能点了「稍后安装」就直接关掉软件；
 * 这两种情况下安装包已经躺在临时目录里，重启后应当直接提示安装而不是重新下 260MB。
 * 只能靠落盘的 pending.json 认出来 —— 内存里的 pendingInstaller 随进程退出就没了。
 */
export async function restorePendingInstaller(): Promise<boolean> {
	if (!app.isPackaged) return false;
	try {
		if (!existsSync(pendingMetaPath())) return false;

		const meta = JSON.parse(readFileSync(pendingMetaPath(), 'utf8')) as PendingMeta;
		if (!meta || typeof meta.exePath !== 'string' || !existsSync(meta.exePath)) {
			logger.info('待安装任务已失效（安装包不存在），清理');
			clearPendingInstaller();
			return false;
		}
		// 大小对不上说明文件被截断或替换过，不敢直接装
		if (meta.size && statSync(meta.exePath).size !== meta.size) {
			logger.warn('安装包大小与记录不符，清理');
			clearPendingInstaller();
			return false;
		}

		const current = app.getVersion();
		let newer = false;
		try {
			newer = typeof meta.tag === 'string' && gt(meta.tag, current);
		} catch {
			newer = false;
		}
		if (!newer) {
			/*
			 * 版本已经不低了：说明上次装成功了。
			 *
			 * 清 pending 之前先把安装包本体留到 update-base —— 装完 pending 会被整删，
			 * 而这份正是「当前版本」的安装包，下次差分全靠它。走的是硬链接，
			 * 正常不额外占空间；只有跨卷才会真复制一份。
			 */
			logger.info(`待安装版本 ${meta.tag} 不高于当前 ${current}，已安装，转存安装包后清理残留`);
			keepAsDiffBase(meta.exePath, meta.tag, pendingBlockmapOf(meta.tag), true);
			clearPendingInstaller();
			return false;
		}

		pendingInstaller = {
			tag: meta.tag,
			exePath: meta.exePath,
			installDir: meta.installDir || '',
			size: meta.size
		};
		logger.info(`恢复上次已下载的安装包：${meta.tag}（${meta.exePath}）`);

		/*
		 * 版本仍然低于待装版本，说明上次那次安装没有落盘。
		 * 有 job 记录 = 用户点过「立即安装」，此时不要再笼统地说「已下载待安装」，
		 * 而是把进度窗口日志读出来，并给渲染端一个明确的「上次安装未完成」状态。
		 */
		const job = readInstallJob();
		const attempted = !!job && job.tag === meta.tag && Date.now() - job.startedAt < INSTALL_JOB_STALE_MS;
		/*
		 * 现在走的是可见安装向导，它不会写 `update-window.log`（那是已废弃的静默安装
		 * 方案留下的）。这里若照旧去读，只会打出一句「进程可能根本没起来」的误导日志。
		 */
		let logTail = '';
		if (attempted) {
			if (job!.mode === 'wizard') {
				logger.warn('上次通过可见安装向导安装，未走静默方案，因此没有进度窗口日志');
			} else {
				logTail = reportProgressLog(job!.logPath);
			}
		}

		getCurrentWebContents().send('update-downloaded', {
			tag: meta.tag,
			size: meta.size,
			installDir: meta.installDir,
			runDir: dirname(app.getPath('exe')),
			restored: true,
			failed: attempted,
			exePath: meta.exePath,
			logPath: attempted ? job!.logPath : undefined,
			logTail
		});
		return true;
	} catch (e) {
		logger.warn('恢复待安装任务失败', e);
		return false;
	}
}

/** 临时盘剩余空间（字节）；拿不到就返回 -1，不阻塞更新 */
function freeSpaceOf(dir: string): number {
	try {
		// statfsSync 是 Node 18.15+ 的 API，Electron 35（Node 22）自带；
		// 但当前 @types/node 版本没声明它，这里按需取用
		const statfsSync = (fsMod as any).statfsSync as ((p: string) => { bavail: number; bsize: number }) | undefined;
		if (typeof statfsSync !== 'function') return -1;
		const s = statfsSync(dir);
		return Number(s.bavail) * Number(s.bsize);
	} catch {
		return -1;
	}
}

function describeError(e: any): string {
	const code = e?.code;
	if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY') {
		return '文件被占用或没有写入权限。请先关闭所有浏览器窗口和正在运行的任务后重试；若仍失败，请右键以管理员身份运行本软件再更新。';
	}
	if (code === 'ENOSPC') {
		return '磁盘空间不足。安装包约 260MB，请先清理磁盘。';
	}
	return String(e?.message || e);
}

/**
 * 检测更新。
 *
 * @param manual 用户手动触发：失败时不再静默，由调用方直接把结果展示给用户
 */
export async function checkUpdate(manual = false): Promise<UpdateCheckResult> {
	const current = app.getVersion();

	// 启动时顺手清理上次更新留下的残留，不阻塞检测
	cleanupUpdateResidue();

	/*
	 * 更新日志与清单**并行**拉取。
	 *
	 * 两者同站同量级（13KB / 20KB），串行等于白等一倍：先拿清单再拉日志的话，
	 * 网络差时日志那 5s 超时会直接推迟「发现新版本」弹窗。这里先发出去，
	 * 真正要用的时候再 await（多半已经回来了）；日志拉不到也不影响更新本身。
	 */
	const changelogPromise = loadChangelog(manual);

	const infos = await HonghuApi.getInfosSafe().catch(() => null);
	if (!infos) {
		logger.warn('检测更新失败：远程配置拉取失败');
		return { ok: false, current, hasUpdate: false, error: 'network' };
	}

	const versions = infos.versions || [];
	const newest = pickNewest(current, versions);

	logger.info('检测更新', { current, count: versions.length, newest: newest?.tag, manual });

	if (newest) {
		const downloaded = pendingInstaller && pendingInstaller.tag === newest.tag;
		if (downloaded) {
			// 安装包已经在临时目录里：再弹「发现新版本」只会让人重复下载一遍
			logger.info('该版本安装包已下载完成，等待用户安装');
			if (manual) {
				getCurrentWebContents().send('update-downloaded', {
					tag: pendingInstaller!.tag,
					size: pendingInstaller!.size,
					installDir: pendingInstaller!.installDir,
					restored: true
				});
			}
		} else {
			/*
			 * 这里不再做「下载源可达性预检」。
			 *
			 * 清单不是手写的：CI 的 desktop-build 先把安装包传完（GitHub + GitCode 两边），
			 * 再派发 update-manifest，后者用 Range GET 逐条探链、任一不通就 fail-closed 拒绝写清单
			 * （见 .github/workflows/desktop-build.yml 的 Dispatch update manifest）。
			 * 也就是说「清单里有这个 tag」本身已经等于「两边都能下载」，本地再探一遍只会：
			 *   1) 把更新提示白白推迟 0~6 秒（探测是并发 HTTP，但慢源会拖满超时）；
			 *   2) 在代理抖动 / 公司网络临时拦截时，把「有新版本」误判成「下载源不可达」而静默不提示，
			 *      用户反而永远看不到更新。
			 * 真下载失败也不必在这里拦：updateApp 有自己的兜底（打开下载页 / 复制错误日志）。
			 */
			// 附上「面向用户」的更新日志：拉不到就不带，弹窗照样能弹
			const notes = collectNotes(current, newest.tag, await changelogPromise);
			if (notes.length) {
				logger.info(`附带更新日志 ${notes.length} 段：${notes.map((n) => n.version).join(' / ')}`);
			}
			moveWindowToTop();
			getCurrentWebContents().send('detect-new-app-version', { ...newest, notes });
		}
	}

	return { ok: true, current, latest: newest?.tag || current, hasUpdate: !!newest };
}

/**
 * 启动时静默检测。
 *
 * 先恢复上次已下载但没装的安装包（静默安装后应用不会自动启动，用户也可能点了「稍后」），
 * 再检测版本 —— 顺序不能反：cleanupUpdateResidue 在没有待安装任务时会把临时目录整个删掉。
 */
export async function updater() {
	await restorePendingInstaller();
	await checkUpdate(false);
}

/**
 * 第一步：下载安装包并校验。
 *
 * 不在这一步退出应用 —— 261MB 的下载期间用户还能继续用，
 * 下完由渲染端弹窗确认，再调 installUpdate() 真正安装。
 */
export async function updateApp(newVersion: UpdateInformationResource): Promise<UpdateDownloadResult> {
	logger.info('开始更新 : ' + JSON.stringify({ tag: newVersion?.tag, installers: newVersion?.installers }));

	if (!newVersion || typeof newVersion.tag !== 'string') {
		throw new Error('更新信息异常：缺少版本号');
	}
	const { tag } = newVersion;

	// mac / linux：不做自动安装（mac 未签名会被 Gatekeeper 拦，linux 的 deb/rpm 需要 root），
	// 但按当前平台+架构挑出对应安装包，直接开下载链接，不让用户去 Release 页自己找
	if (process.platform !== 'win32') {
		const pick = pickPlatformInstaller(newVersion.installers, {
			platform: process.platform,
			arch: process.arch,
			distro: process.platform === 'linux' ? detectLinuxDistro() : undefined
		});
		if (pick) {
			logger.info(`下载 ${process.platform}/${process.arch} 安装包：${pick.installer.name}（${pick.installer.ext}）`);
			await shell.openExternal(pick.installer.urls[0]);
			await dialog.showMessageBox({
				title: '鸿鹄易学更新程序',
				message: `新版本 ${tag}\n\n${pick.guide}`,
				type: 'info',
				noLink: true
			});
			return { ok: false, reason: 'manual-download' };
		}

		// 清单里没有对应平台的包（只发了 Windows），或没有匹配当前架构的产物：退回下载页
		const platformUrl = (newVersion.app_downloads as Record<string, string | undefined> | undefined)?.[
			process.platform
		];
		logger.warn(`清单没有 ${process.platform}/${process.arch} 的安装包，改为打开下载页`);
		await shell.openExternal(platformUrl || 'https://easystudy.honghutech.eu.org');
		await dialog.showMessageBox({
			title: '鸿鹄易学更新程序',
			message: `新版本 ${tag} 需要手动安装。\n\n已为你打开下载页面，请下载与当前系统架构（${process.arch}）匹配的安装包，安装后重新打开软件。`,
			type: 'info',
			noLink: true
		});
		return { ok: false, reason: 'manual-download' };
	}

	if (!app.isPackaged) {
		await dialog.showMessageBox({
			title: '鸿鹄易学更新程序',
			message: '开发模式下不支持自动更新。',
			type: 'info',
			noLink: true
		});
		return { ok: false, reason: 'cancelled' };
	}

	const installer = newVersion.installers?.win32;
	const sources = normalizeUrls(installer?.urls);

	if (!installer || !sources.length) {
		// 清单没带安装包信息：退回「打开下载页手动安装」，绝不让用户点了没反应
		logger.warn('清单缺少 installers.win32，改为打开下载页');
		const page = newVersion.app_downloads?.win32 || 'https://easystudy.honghutech.eu.org';
		await shell.openExternal(page);
		await dialog.showMessageBox({
			title: '鸿鹄易学更新程序',
			message: `新版本 ${tag} 需要下载安装包安装：已为你打开下载页面，下载后覆盖安装即可。`,
			type: 'info',
			noLink: true
		});
		return { ok: false, reason: 'no-installer' };
	}

	// 安装目录：可信的当前 exe 目录 → 注册表记录的安装位置。
	// 用户可能在 win-unpacked / 临时目录里跑旧副本，或装了新版但没重启，
	// 这时当前 exe 所在目录并不是真正要覆盖的位置，必须回退到注册表。
	const resolved = await resolveInstallDir({ exePath: app.getPath('exe'), exeNames: APP_EXE_NAMES });
	if (!resolved.dir) {
		logger.warn('无法确定安装目录，改为打开下载页：' + JSON.stringify(resolved.candidates));
		const page = newVersion.app_downloads?.win32 || 'https://easystudy.honghutech.eu.org';
		await shell.openExternal(page);
		await dialog.showMessageBox({
			title: '鸿鹄易学更新程序',
			message: `新版本 ${tag} 需要手动安装。\n\n${resolved.error}\n已为你打开下载页面，下载安装包后覆盖安装即可。`,
			type: 'info',
			noLink: true
		});
		return { ok: false, reason: 'no-install-dir' };
	}
	const installDir = resolved.dir;
	logger.info(`安装目录（来源：${resolved.source === 'registry' ? '注册表' : '当前运行目录'}）：${installDir}`);
	if (resolved.registryDir && resolved.registryDir.toLowerCase() !== installDir.toLowerCase()) {
		logger.warn(`注册表记录的目录（${resolved.registryDir}）与将安装的目录不一致`);
	}

	// 目录合法性已在 resolveInstallDir 里逐个候选校验过（存在性 + 内含主程序 exe）

	const dir = pendingDir();
	const exePath = join(dir, installer.name || `honghu-setup-${tag}.exe`);
	const logPath = join(dir, `update-${tag}.log`);

	try {
		downloading = true;
		mkdirSync(dir, { recursive: true });
		/*
		 * 清临时目录之前先补种一次基准：里面可能还躺着「当前版本」的安装包和 blockmap
		 * （上次下载后没用上、pending.json 丢了、安装器自复制又失败），
		 * 而 prunePendingDir 会把它们删掉 —— 那是差分唯一的救命稻草。
		 * 传 exePath 排除本次要写的那份，避免硬链接后下载截断把基准一起毁掉。
		 */
		seedDiffBaseFromPending(exePath);
		// 保留当前版本的安装包（可能是上次中断留下的半成品），只清别的版本
		prunePendingDir(dir, installer.name || `honghu-setup-${tag}.exe`);
		writeFileSync(
			logPath,
			JSON.stringify(
				{ tag, installDir, exePath, sources, expectSha256: installer.sha256, expectSize: installer.size },
				null,
				4
			)
		);

		// 磁盘预检：安装包 + 解压安装（NSIS 会临时占用约两倍）
		const required = (installer.size || 0) * 2.5;
		const free = freeSpaceOf(app.getPath('temp'));
		if (required > 0 && free > 0 && free < required) {
			throw new Error(
				`磁盘空间不足：安装包 ${(required / 1024 / 1024 / 2.5).toFixed(0)}MB，` +
					`临时盘仅剩 ${(free / 1024 / 1024).toFixed(0)}MB。请清理磁盘后重试。`
			);
		}

		logger.info(`安装包来源（${sources.length} 个）：` + sources.map(hostOf).join(' → '));
		logger.info('下载到 : ' + exePath);

		/*
		 * 对象化：渲染端要同时显示百分比、已下载/总量、速度与剩余时间。
		 *
		 * 差分时 total/received 只统计网络下载部分（几百 KB ~ 几 MB），
		 * 复用字节单独用 reused/fullSize 带出去，界面才能说清「为什么进度条没从 0 爬到 100」。
		 */
		const sendProgress = (
			percent: number,
			totalLength: number,
			received: number,
			reused?: number,
			fullSize?: number
		) => {
			getCurrentWebContents().send('update-download', {
				percent: Math.max(0, Math.min(100, percent)),
				received,
				total: totalLength,
				...(reused ? { reused, fullSize: fullSize || totalLength } : {})
			});
		};

		/*
		 * 先试差分：用新旧两份 blockmap 比对，只下载变化的块再拼装成完整安装包。
		 * 条件是「清单里带了 blockmap」且「本地留着旧安装包 + 它的 blockmap」，
		 * 任一不满足就静默回退全量。差分只是优化，绝不能因为它失败而让更新走不下去。
		 */
		let diffDone = false;
		let blockmapFile: string | undefined;
		if (installer.blockmap) {
			// 动手前再兜一次底：旧版把基准放在 temp 里、安装器自复制也可能失败，
			// 补上了这次就还是走差分，补不上才整包下载（migrate 内部会自己判断要不要搬）
			migrateLegacyDiffBase();
			const base = findDiffBase();
			if (base) {
				blockmapFile = await fetchBlockmap(installer.blockmap, tag);
				if (blockmapFile) {
					try {
						const result = await downloadDifferential({
							sources,
							dest: exePath,
							baseFile: base.exe,
							baseBlockmap: base.blockmap,
							blockmap: blockmapFile,
							sha256: installer.sha256,
							size: installer.size,
							onProgress: sendProgress,
							onLog: (level, msg) => (level === 'warn' ? logger.warn(msg) : logger.info(msg))
						});
						if (result) {
							diffDone = true;
							logger.info(
								`差分下载完成：复用 ${(result.reused / 1024 / 1024).toFixed(1)}MB，` +
									`实下 ${(result.downloaded / 1024 / 1024).toFixed(1)}MB`
							);
						}
					} catch (e: any) {
						logger.warn('差分拼装失败，回退全量下载：' + (e?.message || e));
						try {
							rmSync(exePath, { force: true });
						} catch {}
					}
				}
			} else {
				// 明确写出「这一版要整包下」，日志里能直接量出代价，省得再猜差分为什么没生效
				const fullMb = ((installer.size || 0) / 1024 / 1024).toFixed(0);
				logger.info(
					`本地没有与 ${app.getVersion()} 匹配的差分基准（或缺少配套 blockmap），` + `本次整包下载 ${fullMb}MB`
				);
			}
		}

		let used = '';
		if (!diffDone) {
			used = await downloadFromMirrors(sources, exePath, {
				sha256: installer.sha256,
				size: installer.size,
				onLog: (level, msg) => (level === 'warn' ? logger.warn(msg) : logger.info(msg)),
				onProgress: sendProgress
			});
			// 这次走了全量，但把本版本的 blockmap 留下：下次更新才有差分的基础
			if (installer.blockmap && !blockmapFile) {
				blockmapFile = await fetchBlockmap(installer.blockmap, tag);
			}
		}

		if (!installer.sha256) logger.warn('清单未提供安装包 sha256，跳过完整性校验');
		else logger.info('安装包 SHA256 校验通过（' + (diffDone ? '差分拼装' : hostOf(used)) + '）');

		// 留一份给下次差分用：安装时 pending 目录会被整个删掉，所以必须另存
		keepAsDiffBase(exePath, tag, blockmapFile);

		pendingInstaller = { tag, exePath, installDir, size: installer.size };
		savePendingMeta(pendingInstaller);
		getCurrentWebContents().send('update-downloaded', {
			tag,
			size: installer.size,
			installDir,
			runDir: dirname(app.getPath('exe'))
		});
		return { ok: true, tag, size: installer.size, installDir };
	} catch (e) {
		logger.error('更新包下载失败', e);
		pendingInstaller = null;
		const message = describeError(e);
		/*
		 * 下载是最容易「检测到更新但走不下去」的一步：所有源都可能因为
		 * 清单写错、附件被删、公司网络封了 GitCode/GitHub 而全挂。
		 * 这时必须给一条出路 —— 打开下载页手动装，而不是只让用户「继续使用」。
		 */
		const page = newVersion.app_downloads?.win32 || 'https://easystudy.honghutech.eu.org';
		const { response } = await dialog.showMessageBox({
			title: '鸿鹄易学更新程序',
			message:
				'下载新版本失败:\n' + message + '\n\n当前版本未受影响，可以继续使用。\n如需立即升级，可打开下载页手动安装。',
			type: 'error',
			noLink: true,
			defaultId: 1,
			cancelId: 1,
			buttons: ['打开下载页', '继续使用', '复制错误日志']
		});
		if (response === 0) {
			logger.info('下载失败，改为打开下载页：' + page);
			await shell.openExternal(page);
		} else if (response === 2) {
			clipboard.writeText(String(e) + '\n\n' + message);
		}
		rm(dir, { recursive: true, force: true }, () => {});
		throw e;
	} finally {
		downloading = false;
	}
}

/**
 * 安装专用退出：先通知渲染端同步保存，再用 `app.exit()` 强制结束。
 *
 * 不能用 `app.quit()`：它触发的 `window.on('close')` 会 preventDefault，进程退出
 * 完全依赖渲染端回执；而 `closeAllBrowser()` 只判断 `processes.length`（不看运行状态），
 * 一个残留的浏览器对象就会弹确认框把流程挂死。这时安装进度窗口的 `WaitPid`
 * 永远等不到进程消失，安装器根本不会启动 —— 用户看到的就是「软件退出后没反应」。
 * `app.exit()` 不触发任何 close/before-quit 事件，是最确定的退出方式。
 */
function exitForInstall(delay: number) {
	try {
		const wc = getCurrentWebContents();
		if (wc && !wc.isDestroyed()) wc.send('prepare-exit');
	} catch (e) {
		logger.warn('通知渲染端保存配置失败（不影响安装）', e);
	}
	setTimeout(() => {
		logger.info('安装流程：强制退出本进程（app.exit）');
		app.exit(0);
	}, delay);
}

/**
 * 第二步：静默覆盖安装并退出。
 *
 * 用安装包而不是替换 resources/app：安装包会把 Electron 运行时、内置扩展 extension/、
 * bin/chrome、bin/cloudflared、bin/ocr 一起对齐；只换 app 层这些会停在旧版本。
 *
 * 调用前渲染端已关闭浏览器实例（安装器要改写被占用的目录）。
 */
export async function installUpdate(): Promise<{ ok: boolean }> {
	const pending = pendingInstaller;
	if (!pending) throw new Error('没有待安装的更新包，请重新检查更新');
	if (!existsSync(pending.exePath)) {
		clearPendingInstaller();
		throw new Error('安装包已被清理，请重新检查更新');
	}

	// 安装目录重新解析：从下载到现在可能已经变了
	// （用户在别的目录装了新版、或换了启动方式），不能照搬下载时的结论
	const resolved = await resolveInstallDir({ exePath: app.getPath('exe'), exeNames: APP_EXE_NAMES, force: true });
	if (!resolved.dir) {
		throw new Error(resolved.error || '无法确定安装目录');
	}
	if (resolved.dir.toLowerCase() !== (pending.installDir || '').toLowerCase()) {
		logger.warn(`覆盖安装目录已变化：${pending.installDir || '(空)'} → ${resolved.dir}`);
	}
	pending.installDir = resolved.dir;

	logger.info(`启动安装程序：${pending.exePath}`);
	logger.info(
		`覆盖安装目录：${pending.installDir}（来源：${resolved.source === 'registry' ? '注册表' : '当前运行目录'}）`
	);

	const logPath = progressLogPath(pendingDir());

	/*
	 * 安装前先把本体留到 update-base。
	 *
	 * 安装向导接管后本进程就退出了，装完 pending 目录会被清理；这里先落一份（硬链接，
	 * 同卷零成本），装成功后当前版本正好与它匹配，下次更新直接差分。
	 * 就算安装被用户取消，留下的也只是多一份候选基准，不影响什么。
	 */
	keepAsDiffBase(pending.exePath, pending.tag, pendingBlockmapOf(pending.tag), true);

	if (process.platform === 'win32') {
		/*
		 * 可见安装：先启动安装器（**不带 /S**），再退出本进程。
		 *
		 * 不再走「静默安装 + 外部进度窗口」那一套：静默安装期间界面为零，安装器又必须由
		 * 「应用退出之后」的进程接力；一旦接力进程出问题（实测 ps1 会把日志自己锁死、也活在
		 * 不了无桌面会话里），整段过程就是黑盒，用户只知道软件退出了。现在安装器会显示
		 * 自己的进度页，装没装完、装到哪一步都看得见。
		 *
		 * 更新时目录不可改：安装包**保留**目录页（`allowToChangeInstallationDirectory: true`，
		 * 首次安装让用户自选），但启动参数带 `/updated` 时 electron-builder 模板里的
		 * `skipPageIfUpdated` 会跳过目录页，目标目录只由 `/D=` 决定；`/currentuser` 再跳过
		 * 「所有用户 / 当前用户」选择页。这样更新不会装出第二份。
		 * 注意 `instFilesPre` 的「目标目录不含应用名就追加子目录」兜底仍在，
		 * 所以 `/D=` 必须是真实安装目录（不能是它的父目录）。
		 *
		 * **5.5.0 起不再回退静默安装**：静默失败时用户完全无从判断，宁可明确报错并帮他把
		 * 安装包定位出来，让他手动双击。
		 */
		// 先清掉残留的同名安装器：NSIS 单实例锁会让新安装器直接 Abort（退出码 2 且全静默）
		const killed = await killStaleInstaller(pending.exePath);
		if (killed) {
			logger.warn(`已结束 ${killed} 个残留安装器进程（否则会占住 NSIS 单实例锁）`);
		}
		const launched = spawnInstallerWizard({
			exePath: pending.exePath,
			installDir: pending.installDir,
			onSpawn: (pid) => logger.info('安装向导已启动（pid=' + pid + '），即将退出本程序')
		});
		if (launched.ok) {
			writeInstallJob({
				tag: pending.tag,
				startedAt: Date.now(),
				waitPid: process.pid,
				logPath,
				mode: 'wizard'
			});
			logger.info('退出以完成安装（安装向导接管，装完可在向导里直接启动新版本）');
			// NSIS 要先解压自身再显示向导；退得太早，用户只会看到窗口一闪
			exitForInstall(3000);
			return { ok: true };
		}
		logger.warn('安装向导启动失败，不再回退静默安装：' + (launched.error || '未知原因'));
		try {
			shell.showItemInFolder(pending.exePath);
		} catch (e) {
			logger.warn('定位安装包失败', e);
		}
		throw new Error('无法启动安装向导，已在文件夹中定位安装包，请手动双击安装');
	}

	/*
	 * 非 Windows 平台走不到这里：mac / linux 在 updateApp 里就改为打开下载页了。
	 * 保留一个明确报错，避免将来误接回静默安装 —— 5.5.0 起自动更新一律可见。
	 */
	throw new Error('当前平台不支持自动安装，请手动下载安装包');
}
