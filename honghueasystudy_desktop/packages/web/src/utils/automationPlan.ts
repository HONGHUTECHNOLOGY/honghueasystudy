/**
 * 自动化方案执行器（渲染进程）
 *
 * 负责三件事，全部围绕「每次启动浏览器都自动把课上完」：
 *   1. 自动刷课：等登录脚本跑完 → 读课程列表 → 进入记住的那门课；
 *   2. 每日定时：到点拉起浏览器（启动即执行自动化脚本），到点暂停/关闭；
 *   3. 状态汇总：把方案与执行进度交给远程台展示（远程不能直接读渲染进程内存）。
 *
 * 为什么放在渲染进程而不是主进程：
 *   真正的浏览器操作都在 ScriptWorker 子进程里，渲染进程通过 `Process.callWorker`
 *   跟它对话；主进程只能经 CommandBridge 转一手。定时器、状态、UI 都在渲染进程，
 *   放这里可以少一层转发，也不会出现「主进程以为在跑、渲染进程根本没动」的分裂。
 */
import { reactive } from 'vue';
import {
	activeSession,
	autoStopOverride,
	canStartSession,
	dateKey,
	isCourseDone,
	lastFinishedSession,
	markCourseDone,
	migrateSpanToDuration,
	nextRunAt,
	normalizeBrowserAutomation,
	pickCourse,
	SCHEDULE_GRACE_MINUTES,
	scheduleSummary,
	type AutomationCourseRef,
	type AutomationSchedule,
	type AutomationTarget,
	type BrowserAutomation
} from '@honghu-desktop/app/src/scripts/plan';
import { store } from '../store';
import { Browser } from '../fs/browser';
import { Folder } from '../fs/folder';
import { Process, processEvents } from './process';
import { notify } from './notify';
import { remote } from './remote';
import { planPlatformStarts, platformKeyFrom, type PlatformCandidate } from './platformQueue';

/** 自动刷课的执行状态 */
export interface StudyStatus {
	state: 'idle' | 'waiting' | 'running' | 'done' | 'error';
	/** 给人看的一句话 */
	message: string;
	/** 正在处理的课程名 */
	courseName: string;
	updatedAt: number;
	/** 最近一次成功进入课程的时间 */
	enteredAt: number;
}

/** 远程台展示用的方案摘要（随状态快照一起上报） */
export interface AutomationSummary {
	study: { enabled: boolean; courseName: string; target: AutomationTarget };
	/**
	 * 当前课程页是否支持「章节 / 作业 / 考试」三栏
	 *
	 * `undefined` = 还没进过课程，不知道；`true` = 超星；`false` = 别的平台。
	 * 远程台据此决定要不要显示那三个目录。
	 */
	catalog?: boolean;
	/**
	 * 此刻是不是正站在课程页上
	 *
	 * 三个目录只在课程页里才有入口，没进课时点下去必然报错，所以远程台要用它
	 * 把那一排按钮置灰。异步探测的结果由 `refreshCourseReady` 写进 `courseReady`。
	 */
	courseReady: boolean;
	schedule: {
		enabled: boolean;
		startTime: string;
		endTime: string;
		days: number[];
		endAction: string;
		maxMinutes: number;
		/** 错过开始时间是否补执行（远程台据此显示「错过不补」） */
		catchUp: boolean;
		/** 下一次自动启动时间戳（0 表示算不出来） */
		nextRunAt: number;
		summary: string;
	};
	state: StudyStatus['state'];
	message: string;
	updatedAt: number;
	enteredAt: number;
}

/** 每个实例的执行状态（响应式，界面直接用） */
export const studyStatus = reactive<Record<string, StudyStatus>>({});

/**
 * 每个实例最近一次进入的课程站点是否支持「章节 / 作业 / 考试」三栏目录
 *
 * 只有超星（mooc1 / mooc2-ans）有这套菜单，其它平台的课程页长得完全不一样，
 * 硬读只会一直报「页面上找不到」。用进入课程时拿到的 URL 判断一次，
 * 菜单就只在该出现的地方出现。
 *
 * 没有记录（从未进入过课程）时是 `undefined`——那时既不隐藏也不承诺，交由界面提示。
 */
export const catalogSupport = reactive<Record<string, boolean>>({});

/**
 * 每个实例此刻是不是正站在课程页上
 *
 * 界面上的「章节 / 作业 / 考试」三个目录只有课程页里才有入口。没进课时把它们
 * 点亮，用户点下去只会收到一句「还没有进入课程页」；所以由桌面端去问子进程
 * （`catalogReady`），问到才点亮，进课之后才放开。
 */
export const courseReady = reactive<Record<string, boolean>>({});

/** 记一下「在不在课程页」，顺便让远程台立刻看到变化 */
export function markCourseReady(uid: string, ready: boolean): void {
	if (!!courseReady[uid] === !!ready) return;
	courseReady[uid] = !!ready;
	processEvents.emit('automation-state', uid);
}

/**
 * 问一次子进程：现在在课程页上吗
 *
 * 不抛异常：这是个状态查询，问不到就当「不在」，界面保持置灰。
 * 手工在浏览器里点进课程也能识别出来（子进程按 URL 在现有标签里找）。
 */
export async function refreshCourseReady(uid: string): Promise<boolean> {
	const proc = Process.from(uid);
	if (!proc || proc.status !== 'launched') {
		markCourseReady(uid, false);
		return false;
	}
	try {
		const result = await proc.callWorkerTimeout('catalogReady', [], 20 * 1000);
		const ready = !!(result && result.ready);
		markCourseReady(uid, ready);
		return ready;
	} catch {
		markCourseReady(uid, false);
		return false;
	}
}

/** 判断一个页面 URL 属于哪套课程目录体系 */
export function isChaoxingCourseUrl(url: string): boolean {
	return /\/\/[^/]*(chaoxing|xuexitong)\.com/i.test(String(url || ''));
}

/** 正在跑自动刷课的实例（防重入） */
const studyLocks: Record<string, boolean> = {};
/** 本次启动是否已经触发过自动刷课（浏览器关闭时清空） */
const studyTriggered: Record<string, boolean> = {};
/** 本次启动的自动刷课失败次数（避免无限重试把页面刷爆） */
const studyAttempts: Record<string, number> = {};
/**
 * 同平台排队的提示去重
 *
 * 调度器 20 秒一拍，被挡住的那一台每拍都会重新判断一次；同一句话反复写日志、
 * 反复推到远程台没有意义，只在「排队原因变了」的时候更新一次。
 */
const queueNote: Record<string, string> = {};

/**
 * 被「暂停刷课」停下来的实例
 *
 * 暂停必须真的停住：`pauseStudy` 会把 `studyTriggered` 清掉（好让下一场定时
 * 还能重新进课），而调度器每 20 秒会调一次 `triggerStudy` —— 只清标记的话，
 * 暂停 20 秒后就被自己拉起来了。同理，被暂停的实例不该继续占着平台，
 * 否则同平台排队的下一门永远轮不到。
 */
const studyPaused: Record<string, boolean> = {};

const MAX_STUDY_ATTEMPTS = 3;
/** 等浏览器就绪的上限：用户可能同时点定时启动和手动启动 */
const LAUNCH_TIMEOUT = 3 * 60 * 1000;
/** 等登录脚本跑完的上限（滑块/短信登录慢的时候确实要几分钟） */
const AUTOMATION_TIMEOUT = 5 * 60 * 1000;
/**
 * 读课程列表的 RPC 超时
 *
 * 子进程会先等启动时的登录脚本跑完（最长 AUTOMATION_TIMEOUT）再导航 + 抽取，
 * 沿用原来的 120 秒会在这个等待还没结束时就报「操作超时」，而且子进程其实还在正常等待。
 * 末尾再留两分钟给导航课程页与 iframe 抽取。
 */
export const COURSE_LIST_TIMEOUT = AUTOMATION_TIMEOUT + 2 * 60 * 1000;
/** 定时器节拍 */
const TICK_INTERVAL = 20 * 1000;

/** 取浏览器实体（配置树里的响应式对象，改动会自动落盘） */
export function findBrowser(uid: string): Browser | undefined {
	try {
		return Browser.from(uid);
	} catch {
		return undefined;
	}
}

/** 配置树里的全部浏览器实例 */
export function allBrowsers(): Browser[] {
	try {
		const root = Folder.from(store.render.browser.root.uid);
		return (root ? root.findAll((e) => e.type === 'browser') : []) as Browser[];
	} catch {
		return [];
	}
}

/** 读方案（自动补默认值，兼容没有 automation 字段的旧存档） */
export function readPlan(browser: Browser): BrowserAutomation {
	/** 旧的「起止时间段」在这里统一折算成「启动时间点 + 单次时长」，调用方拿到的永远是同一套语义 */
	return migrateSpanToDuration(normalizeBrowserAutomation((browser as unknown as { automation?: unknown }).automation));
}

/**
 * 写方案
 *
 * 赋值发生在响应式实体上，`watch(() => store.render, deep)` 会节流落盘，
 * 不需要额外调用保存接口。
 *
 * **记账字段（lastRunDate / lastStopDate / runStartedAt / studyStartedAt）一律沿用实体里的当前值。**
 * 界面上那份 `plan` 是挂载时的镜像，用户在面板里勾一下星期几就会整份写回；
 * 如果镜像里的记账字段是旧的，就会把调度器刚写下的「今天已启动」抹掉 ——
 * 下一轮 tick 立刻再启动一次，单次时长也从头计时。这类字段只由调度器写。
 */
export function writePlan(browser: Browser, plan: any): BrowserAutomation {
	const next = migrateSpanToDuration(normalizeBrowserAutomation(plan));
	const current = readPlan(browser);
	next.schedule.lastRunDate = current.schedule.lastRunDate;
	next.schedule.lastStopDate = current.schedule.lastStopDate;
	next.schedule.runStartedAt = current.schedule.runStartedAt;
	next.schedule.studyStartedAt = current.schedule.studyStartedAt;

	/** 课程名单指纹：多选时代光比第一门是不够的，勾上第二门也得算「改过」 */
	const courseKey = (list: AutomationCourseRef[] | undefined) =>
		(list || []).map((item) => String(item && item.name) + '|' + String(item && item.platform)).join('>');

	/** 这一次保存有没有动到「自动刷课」 */
	const studyChanged =
		current.study.enabled !== next.study.enabled ||
		current.study.target !== next.study.target ||
		String((current.study.course && current.study.course.name) || '') !==
			String((next.study.course && next.study.course.name) || '') ||
		String((current.study.course && current.study.course.label) || '') !==
			String((next.study.course && next.study.course.label) || '') ||
		courseKey(current.study.courses) !== courseKey(next.study.courses);

	const saved = applyPlan(browser, next);

	/**
	 * 刚把课选好 / 刚打开开关：浏览器若已经开着，立刻补一次进课。
	 *
	 * 定时任务经常在「手机还在配置」的同一分钟里把浏览器拉起来，那一下方案里可能
	 * 还没有课程，触发被「还没有选择要刷的课程」挡掉了，用户就得等到下一次定时才生效。
	 * 保存这一刻是最可靠的重试时机，顺手补一次比让用户干等 20 秒 tick 更符合直觉。
	 */
	if (studyChanged && next.study.enabled && next.study.course) {
		/** 用户刚改了要刷的课/目标：这是明确要它跑，把上一轮的暂停解掉 */
		delete studyPaused[browser.uid];
		queueMicrotask(() => {
			/**
			 * 正在跑就不要在这里改标记
			 *
			 * 界面点「确定」时选课弹窗自己会立刻开跑（`runStudyNow`），写方案只是后续效果。
			 * 这时如果重置「本次启动已触发过」的标记，等这一轮刷完调度器又会被放行，
			 * 白白再读一遍课程、再报一次「都已刷完」。
			 */
			if (studyLocks[browser.uid]) return;
			/**
			 * 一轮刷课结束后这个标记不会自动复位，而它挡的是「同一次启动重复拉起」。
			 * 用户刷完一轮再重新选课保存时，保留它会让保存这一刻的触发被直接挡掉，
			 * 只能等调度器下一拍（20 秒）才动 —— 表现就是「保存了却不会立刻开始」。
			 */
			studyTriggered[browser.uid] = false;
			studyAttempts[browser.uid] = 0;
			triggerStudy(browser.uid, '保存方案');
		});
	}

	return saved;
}

/**
 * 底层写入：连记账字段一起写
 *
 * 只允许调度器内部使用 —— 界面与远程保存都必须走 `writePlan`。
 */
function applyPlan(browser: Browser, next: BrowserAutomation): BrowserAutomation {
	(browser as unknown as { automation: BrowserAutomation }).automation = next;
	return next;
}

/** 课程引用（选课接口返回的字段子集） */
export interface CourseLike {
	id: string;
	name: string;
	url?: string;
	label?: string;
	platform?: string;
}

/** 记住课程（选课成功后调用） */
export function rememberCourse(browser: Browser, course: CourseLike): BrowserAutomation {
	return rememberCourses(browser, [course]);
}

/**
 * 记住多门课程（批量刷课选课成功后调用）
 *
 * `study.course` 同步写成第一门：旧界面、远程台、`triggerStudy` 都还在读它。
 * 已经从选择里删掉的课，它的「已刷完」记录也一并清掉 —— 用户把课删了，
 * 留着那条记录只会在下次重新加回来时莫名其妙地跳过。
 */
export function rememberCourses(
	browser: Browser,
	courses: CourseLike[],
	studyPlan?: { id: string; name: string; platformId: string }
): BrowserAutomation {
	const plan = readPlan(browser);

	const seen = new Set<string>();
	const list: AutomationCourseRef[] = [];
	for (const course of courses || []) {
		const name = String((course && course.name) || '').trim();
		if (!name) continue;
		const platform = String((course && course.platform) || '');
		const key = name + '|' + platform;
		if (seen.has(key)) continue;
		seen.add(key);
		list.push({
			id: String((course && course.id) || ''),
			name,
			url: String((course && course.url) || ''),
			label: String((course && course.label) || ''),
			platform,
			savedAt: Date.now()
		});
	}

	plan.study.courses = list;
	plan.study.course = list[0] || null;
	/** 继续教育记住计划：下次自动刷课要按同一个计划重读课程，不能随机挑第一个 */
	plan.study.planId = String((studyPlan && studyPlan.id) || '');
	plan.study.planName = String((studyPlan && studyPlan.name) || '');
	plan.study.platformId = String((studyPlan && studyPlan.platformId) || '');
	plan.study.done = (plan.study.done || []).filter((item) =>
		list.some((course) => course.name === item.name && (course.platform || '') === (item.platform || ''))
	);

	writePlan(browser, plan);
	return plan;
}

/** 清除「已刷完」记录：清掉之后这些课会被重新排进队列 */
export function clearDoneCourses(browser: Browser): BrowserAutomation {
	const plan = readPlan(browser);
	plan.study.done = [];
	writePlan(browser, plan);
	return plan;
}

function setStatus(uid: string, patch: Partial<StudyStatus>): void {
	const before = studyStatus[uid] || { state: 'idle', message: '', courseName: '', updatedAt: 0, enteredAt: 0 };
	studyStatus[uid] = {
		...before,
		...patch,
		updatedAt: Date.now()
	};
	/** 让远程台立刻看到进度，而不是等下一次 3 秒心跳 */
	processEvents.emit('automation-state', uid);
}

export function getStatus(uid: string): StudyStatus {
	return studyStatus[uid] || { state: 'idle', message: '', courseName: '', updatedAt: 0, enteredAt: 0 };
}

/**
 * 触发一次自动刷课（幂等）
 *
 * 三个入口共用：浏览器就绪（`status` 事件）、调度 tick、保存方案。
 * 每台实例一次启动只触发一次（`studyTriggered`），失败按次数放开重试，
 * 避免在「课程已过期」这类硬错误上把页面刷成一片空白。
 */
function triggerStudy(uid: string, why: string): void {
	const browser = findBrowser(uid);
	if (!browser) return;

	const plan = readPlan(browser);
	if (!plan.study.enabled || !plan.study.course) return;

	const proc = Process.from(uid);
	if (!proc || proc.status !== 'launched') return;

	if (studyTriggered[uid] || studyLocks[uid]) return;
	/** 用户/定时刚暂停过：别在这时候又把它拉起来 */
	if (studyPaused[uid]) return;

	studyTriggered[uid] = true;
	studyAttempts[uid] = (studyAttempts[uid] || 0) + 1;
	planLog(uid, `触发自动刷课（${why}，第 ${studyAttempts[uid]} 次）`);

	runStudy(uid, { silent: studyAttempts[uid] > 1 }).catch((e) => {
		console.warn('自动刷课失败', errorText(e));
		/** 失败后放开重试额度，下一次定时/启动还能再试 */
		if ((studyAttempts[uid] || 0) < MAX_STUDY_ATTEMPTS) {
			setTimeout(() => {
				studyTriggered[uid] = false;
			}, 60 * 1000);
		}
	});
}

/** 方案摘要：随快照上报给远程台 */
export function automationSummary(browser: Browser): AutomationSummary {
	const plan = readPlan(browser);
	const status = getStatus(browser.uid);
	/**
	 * 目录支持：优先用本次运行实测的结果（进入课程时按 URL 判定），
	 * 没有就退回「记住的课程平台」——用户重启应用后仍能正确隐藏菜单。
	 */
	let catalog: boolean | undefined = catalogSupport[browser.uid];
	if (catalog === undefined && plan.study.course && plan.study.course.platform) {
		catalog = plan.study.course.platform === 'chaoxing';
	}
	const selected = plan.study.courses || [];
	return {
		study: {
			enabled: plan.study.enabled,
			courseName: selected.length
				? selected.length > 1
					? `${selected[0].name} 等 ${selected.length} 门`
					: selected[0].name
				: plan.study.course
				? plan.study.course.name
				: '',
			target: plan.study.target
		},
		catalog,
		courseReady: !!courseReady[browser.uid],
		schedule: {
			enabled: plan.schedule.enabled,
			startTime: plan.schedule.startTime,
			endTime: plan.schedule.endTime,
			days: plan.schedule.days,
			endAction: plan.schedule.endAction,
			maxMinutes: plan.schedule.maxMinutes,
			catchUp: plan.schedule.catchUp,
			nextRunAt: plan.schedule.enabled ? nextRunAt(plan.schedule, new Date()) || 0 : 0,
			summary: scheduleSummary(plan.schedule)
		},
		state: status.state,
		message: status.message,
		updatedAt: status.updatedAt,
		enteredAt: status.enteredAt
	};
}

// ---------------------------------------------------------------- 基础等待

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(e: any): string {
	if (!e) return '未知错误';
	return String(e && e.message ? e.message : e);
}

/**
 * 自动刷课链路写日志
 *
 * 这条链路九成时间在「等」：等登录脚本、等课程列表、等卡片跳转。界面只有一句话，
 * 出问题时（比如「登录完成了却没进课」）光看界面判断不了卡在哪一步。
 * 统一按 `[自动刷课]` 前缀落盘，随后在 `logs/<日期>/render.log` 里就能按顺序看到全过程。
 */
function planLog(uid: string, text: string): void {
	const line = `[自动刷课][${String(uid || '').slice(0, 8)}] ${text}`;
	console.log(line);
	try {
		remote.logger.call('info', line);
	} catch {
		// 日志写不进去不影响刷课
	}
}

/** 等一个条件成立，超时返回 false */
async function waitFor(check: () => boolean, timeout: number, interval = 800): Promise<boolean> {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		if (check()) return true;
		await sleep(interval);
	}
	return false;
}

/** 等浏览器就绪（必要时自己拉起） */
async function ensureLaunched(browser: Browser): Promise<Process> {
	let proc = Process.from(browser.uid);

	/**
	 * 残留的「已关闭」实例要先摘掉再启动。
	 *
	 * `Process.from` 取的是数组里第一个同 uid 的实例，如果它停在 closed，
	 * 新启动的实例永远拿不到状态（后续 waitFor 会一直看到 closed），
	 * 表现就是「自动刷课卡在等待浏览器就绪，最后超时」。
	 */
	if (proc && proc.status === 'closed') {
		Process.remove(browser.uid);
		proc = undefined;
	}

	/** 已经在启动/运行就不重复 fork：重复启动会抢同一个 user-data-dir */
	if (!proc) {
		await browser.launch();
		proc = Process.from(browser.uid);
	}

	if (!proc) throw new Error('浏览器启动失败，请检查浏览器路径与设置');

	const ok = await waitFor(
		() => {
			const current = Process.from(browser.uid);
			return !!current && current.status === 'launched';
		},
		LAUNCH_TIMEOUT,
		1000
	);

	if (!ok) throw new Error('等待浏览器启动超时');
	return Process.from(browser.uid) as Process;
}

/**
 * 等启动时那批自动化脚本跑完
 *
 * 子进程在 `runAutomationScripts` 结束后会发 `automation-done`；
 * 没配脚本时它也会立刻发，所以正常情况几乎马上返回。
 * 万一子进程在发之前就挂了（比如扩展加载失败），靠超时兜底继续往下走 ——
 * 这时候读课程列表通常也会失败，但至少用户能看到真实原因。
 */
async function waitAutomationDone(uid: string, timeout: number): Promise<void> {
	const proc = Process.from(uid);
	if (!proc) return;
	if (proc.status !== 'launched') return;

	/**
	 * 脚本已经跑完了就直接放行。
	 *
	 * 只挂监听会有竞态：已经登录过的用户，`runAutomationScripts` 几秒就结束，
	 * `automation-done` 可能比监听注册更早到达，事件错过之后就再也不会来，
	 * 于是白等满超时（5 分钟）才去读课程 —— 用户看到的就是「登录早就完成了，就是不动」。
	 */
	if (proc.automationDoneAt) {
		planLog(uid, '登录脚本早已执行完成，直接读课程列表');
		return;
	}

	planLog(uid, '等待登录脚本执行完成…');
	await new Promise<void>((resolve) => {
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			proc.off('automation-done', finish);
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(finish, timeout);
		proc.once('automation-done', finish);
	});
	planLog(uid, '登录脚本执行完成');
}

/** 读课程列表（带重试：登录后页面渲染有延迟，第一次经常是空列表） */
async function listCoursesWithRetry(
	uid: string,
	proc: Process,
	attempts = 3,
	planId = '',
	platformId = ''
): Promise<{ courses: { id: string; name: string; url: string; label?: string }[]; platform: string; hint: string }> {
	let last: any = { courses: [], platform: '', hint: '' };

	for (let index = 0; index < attempts; index++) {
		setStatus(uid, {
			state: 'running',
			message: index === 0 ? '正在读取课程列表…' : `正在读取课程列表（第 ${index + 1}/${attempts} 次）…`
		});
		last = await proc.callWorkerTimeout(
			'listCourses',
			[{ refresh: index === 0, planId: planId, platformId: platformId }],
			COURSE_LIST_TIMEOUT
		);
		const count = last && Array.isArray(last.courses) ? last.courses.length : 0;
		planLog(
			uid,
			`第 ${index + 1} 次读课程列表：${count} 门${last && last.platform ? '（' + last.platform + '）' : ''}`
		);
		if (count > 0) return last;
		if (index < attempts - 1) await sleep(8000);
	}

	return last || { courses: [], platform: '', hint: '' };
}

// ---------------------------------------------------------------- 自动刷课

/**
 * 轮询课程动静的节拍
 *
 * 5 秒一次：`studyState` 只是读 DOM，开销可以忽略；原来 60 秒太钝，
 * 一门课刷完最多要空等整整一分钟才可能被看见。
 * 配合扩展的实时同步通道（`hh-ext-sync`：`state` / `course-finished` 事件），
 * 脚本一停、一门课刷完，最多 5 秒就能被感知到。
 */
const COURSE_TICK = 5 * 1000;
/**
 * 进课后多久还完全读不到目录、也没有播放，就判定这门课没有可刷内容
 *
 * 这是**结构判定**（这门课压根没有章节目录），不是「长时间没反应就关掉」：
 * 完成 / 卡住的判断只看脚本信号和目录，不再看「安静了多久」。
 */
const COURSE_NO_CONTENT_MS = 60 * 1000;

/** 选中的课程里还没刷完的那些（保持勾选顺序） */
export function pendingCourses(study: BrowserAutomation['study']): AutomationCourseRef[] {
	const courses = (study && study.courses) || [];
	return courses.filter((course) => !isCourseDone(study, course));
}

/**
 * 进一门课
 *
 * 点了卡片但页面没动不能算成功：智慧树这类站点的卡片只是容器，真正的入口在卡片里的
 * 「继续学习」按钮；点错元素时页面一动不动，旧代码却照样回一句「已进入课程」。
 * 统一在这里判，失败直接抛，交给调用方重读列表重试。
 */
async function enterCourseOnce(
	uid: string,
	proc: Process,
	hit: { id: string; name: string; url?: string }
): Promise<{ url?: string; title?: string; moved?: boolean }> {
	const result = await proc.callWorkerTimeout(
		'enterCourse',
		[{ id: hit.id, name: hit.name, url: hit.url || '' }],
		120 * 1000
	);
	planLog(uid, `进入课程返回：${(result && result.url) || '（无地址）'}`);
	if (result && result.moved === false) {
		throw new Error(`点开了课程卡片，但页面没有跳转（当前仍是：${result.url || '课程列表页'}）。可能站点改了入口。`);
	}
	return result;
}

/**
 * 检查一门课是否刷完
 *
 * 只用只读信息判断，**不切页、不点菜单、不自己推下一节**——刷课是脚本的事，
 * 它按顺序往下刷、刷完自然停；这里一旦插手（比如跳回课程主页读目录），
 * 反而把正在播的视频打断。
 *
 * 判据只有「脚本说了什么」+「目录还剩几节」，**既没有「安静多久就关掉」，
 * 也没有「等满多少分钟就放弃」**：
 *   1. 脚本上报完成事件 / 弹出完成提示        → done
 *   2. 目录全绿且没有播放                     → done
 *   3. 脚本明确报停 / 报卡住，而目录还有剩     → stuck（换一节没刷完的继续）
 *   4. 进课一分钟完全读不到目录也没有播放     → idle（这门课没有可刷内容）
 *   5. 被用户暂停 / 浏览器没了                 → stalled
 *   6. 连续多次问不到进度（子进程无响应）      → lost（浏览器那边出问题了）
 *
 * 也就是说：刷不刷得完由脚本负责说清楚，桌面端只负责听、以及「脚本停了但没刷完」时
 * 换一节继续；它不会因为「等太久」把这门课丢掉，一直挂到有结论为止。
 */
async function waitCourseFinished(
	uid: string,
	courseName: string
): Promise<'done' | 'idle' | 'stalled' | 'stuck' | 'lost'> {
	/** 进课时间：只用于「这门课到底有没有内容」的结构判定 */
	const startedAt = Date.now();
	/** 连续问不到进度的次数：子进程没响应时不能一直干等 */
	let missing = 0;
	/** 「事件说完成、目录说没完成」这条警告的时间戳：5 秒一问，不节流会刷屏 */
	let lastConflictLog = 0;
	/** 脚本报停 / 报卡住的连续命中次数：单次命中可能只是页面正在切换 */
	let stoppedHits = 0;
	/**
	 * 周期快照：URL 变化时必打，其余情况 60 秒打一条
	 *
	 * 用户遇到的是「刷得好好的突然就关了」，而结论日志只有一句「脚本已停止推进」——
	 * 中间那段时间页面在哪、目录读没读到、有没有在播，全都无从回溯。
	 */
	let lastSnapshotAt = 0;
	let lastSnapshotUrl = '';

	/** 没有时间上限：一直等到脚本给出结论，或浏览器/暂停把循环打断 */
	for (;;) {
		await sleep(COURSE_TICK);
		if (studyPaused[uid]) return 'stalled';

		const proc = Process.from(uid);
		if (!proc || proc.status !== 'launched') return 'stalled';

		type StudySnapshot = {
			playing: number;
			/** 快照取自哪张页面：判断「读不到目录」是没内容还是没站在学习页上 */
			url?: string;
			chapterId: string;
			activeTask: string;
			chapters: { total: number; done: number; remaining: number };
			finished: boolean;
			/** 扩展通过实时同步通道上报「本门课任务点已全部完成」 */
			courseFinished?: boolean;
			blocked: string;
		};
		const state = await proc.callWorkerTimeout('studyState', [], 20 * 1000).catch(() => null as StudySnapshot | null);

		if (!state) {
			missing += 1;
			if (missing >= 3) {
				planLog(uid, `${courseName}：连续 ${missing} 次读不到刷课进度（浏览器那边无响应），跳过这门`);
				return 'lost';
			}
			continue;
		}
		missing = 0;

		/** 周期性快照（URL 变化必打、其余 60 秒一条），做为「突然关掉」之前的状态证据 */
		{
			const urlNow = state.url || '';
			if (urlNow !== lastSnapshotUrl || Date.now() - lastSnapshotAt > 60 * 1000) {
				lastSnapshotUrl = urlNow;
				lastSnapshotAt = Date.now();
				planLog(
					uid,
					`${courseName}：快照 目录 ${state.chapters.total}（完成 ${state.chapters.done}，剩余 ${
						state.chapters.remaining
					}）/ 播放 ${state.playing} / 脚本${state.scriptStopped ? '已停' : '运行中'}${
						state.blocked ? ' / 卡住：' + state.blocked : ''
					}${state.courseFinished ? ' / 上报已完成' : ''} / 页 ${urlNow.slice(0, 80) || '(无地址)'}`
				);
			}
		}

		/** 脚本自己弹了「全部任务点已完成！」：这是它对自己工作的结论，直接用 */
		if (state.finished) {
			planLog(uid, `${courseName}：脚本提示「全部任务点已完成」`);
			return 'done';
		}

		const remain = state.chapters && state.chapters.remaining >= 0 ? state.chapters.remaining : -1;

		/**
		 * 扩展主动上报「本门课任务点已全部完成」（实时同步通道 course-finished）
		 *
		 * 这条比 `state.finished` 更可靠：后者是读页面弹窗文本猜的，弹窗在 closed
		 * shadow root 里常常读不到；而这条是脚本确认过 `isFinishedAllChapters()` 之后
		 * 主动推上来的，收到就能立刻收工关标签、换下一门，不必再等安静时长兜底。
		 *
		 * 但结论仍要和目录对一遍：`remain > 0` 说明目录明摆着还有没刷的节，
		 * 这时宁可不信事件（可能来自上一门课、或页面结构错乱），继续按常规判据走，
		 * 也不能把没刷完的课记成已完成。
		 */
		if (state.courseFinished) {
			/**
			 * 目录必须真的读到了才认这条事件
			 *
			 * `remaining = -1` 是「目录没读到」，不是「剩余 0 节」。以前拿 `remain <= 0`
			 * 一把梭，目录一读不到就退化成「事件一上报立刻判完成」—— 表现就是
			 * 「一个视频刚放完就跳下一门」，而那门课其实还有别的视频没刷。
			 */
			const chaptersRead = !!state.chapters && state.chapters.total > 0;
			if (chaptersRead && remain <= 0) {
				planLog(
					uid,
					`${courseName}：扩展上报「课程已完成」（目录 ${state.chapters.done}/${state.chapters.total} 节），立即收工`
				);
				return 'done';
			}
			/** 5 秒一问，冲突说明最多每分钟记一次，否则日志面板会被刷屏 */
			if (Date.now() - lastConflictLog > 60 * 1000) {
				lastConflictLog = Date.now();
				planLog(
					uid,
					chaptersRead
						? `${courseName}：扩展上报已完成，但目录还剩 ${remain} 节未完成，先按常规判据继续观察`
						: `${courseName}：扩展上报已完成，但章节目录没读到，不敢认，继续观察`
				);
			}
		}

		/**
		 * 目录全绿且没有播放：真的刷完了，直接收工
		 *
		 * 这里不看「安静了多久」：目录里每一条都带「已完成 / N个待完成任务点」，
		 * 全部为已完成就是硬结论。
		 *
		 * 这里**不能**再加「没有活动任务点」：超星学习页顶部的任务点 tab
		 * （`#prev_tab li.active`）几乎一直挂着当前这一节，`activeTask` 永远非空。
		 */
		if (remain === 0 && state.playing === 0) {
			const by = state.scriptStopped ? '脚本已上报结束 + ' : '';
			planLog(uid, `${courseName}：${by}目录 ${state.chapters.done}/${state.chapters.total} 节全部完成、无播放，收工`);
			return 'done';
		}

		/**
		 * 脚本自己报停、或自己说卡住（「仍有任务点未完成 / 闯关没通过」），而目录还有剩
		 *
		 * 这才是「脚本不会再往后推」的可靠证据 —— 不是靠等几分钟猜的。
		 * 判成 `stuck` 交给上层：重新挑一节未完成的进去接着刷，不直接放弃整门课。
		 * 要求连续两次命中：页面正好在切章节时，脚本可能短暂报停一下。
		 */
		const scriptStuck = (state.scriptStopped || !!state.blocked) && remain > 0;
		if (scriptStuck) {
			stoppedHits += 1;
			if (stoppedHits >= 2) {
				const reason = state.blocked || '脚本已停止推进';
				planLog(uid, `${courseName}：${reason}，目录还剩 ${remain} 节未完成`);
				return 'stuck';
			}
		} else {
			stoppedHits = 0;
		}

		/**
		 * 结构判定：进课一段时间后读不到章节目录、也没有任何播放
		 *
		 * **前提是当前真的站在学习页上**。页面被「下一节」带到课程主页、被导航去
		 * 首页、或者学习页的 iframe 还没加载出来时，同样一条目录都读不到 ——
		 * 那不是「这门课没有任务点」，而是「没在看任务点」。这种情况必须交给上层
		 * 走「重新进一节未完成」的重试（`stuck`），绝不能当成刷完/无内容跳过：
		 * 一旦判成 idle，`runStudy` 会直接 `closeCoursePages()` 把课程页导航走，
		 * 用户看到的就是「明明还有任务点没刷完，页面却自己关了」。
		 */
		if (state.chapters.total === 0 && state.playing === 0) {
			if (Date.now() - startedAt < COURSE_NO_CONTENT_MS) continue;

			const url = state.url || '';
			/**
			 * 学习页的 URL 特征
			 *
			 * 超星：`/mycourse/studentstudy`、`/knowledge/cards`、`/knowledge/studentstudy`；
			 * 继续教育：hash 路由 `#/v_video`。
			 * 漏掉继续教育这一条，它的学习页会被判成「不在学习页」，于是走
			 * 「重新进一节未完成」的重试 —— 那套只管超星的三栏目录，必然失败，
			 * 一门课就被白白跳过了。
			 */
			const onStudyPage = /\/knowledge\/(cards|studentstudy)|\/mycourse\/studentstudy|#\/v_video/i.test(url);
			if (!onStudyPage) {
				/**
				 * 继续教育的课程详情页是「进课后的中间态」：详情页本身没有播放器，
				 * 由扩展的详情脚本自动跳到第一节（`#/v_video`）。
				 *
				 * 这里如果立刻判「不在学习页」就会去走超星那套三栏重试，
				 * 必然失败并把整门课跳过。所以先在详情页多等一会儿，
				 * 让它自己进节；真的等不到再按异常处理。
				 */
				if (/#\/v_courseDetails/i.test(url) && Date.now() - startedAt < COURSE_NO_CONTENT_MS * 2) {
					continue;
				}
				planLog(uid, `${courseName}：页面不在学习页（${url.slice(0, 90) || '无地址'}），重新进课重试`);
				return 'stuck';
			}

			planLog(uid, `${courseName}：学习页里读不到章节目录也没有播放，跳过这门（不记已完成）`);
			return 'idle';
		}
	}
}

/**
 * 执行一次自动刷课（批量）
 *
 * 勾了几门就按顺序刷几门：已刷完（`done`）的先跳过，一门课刷完就关掉它的标签页，
 * 回个人主页点下一门。作业 / 考试没有可轮询的进度，仍旧走「进课打开一份就返回」。
 *
 * `silent` 为真时不弹桌面通知（定时任务里由定时器统一汇报，避免半夜弹窗）。
 */
export async function runStudy(uid: string, opts?: { silent?: boolean }): Promise<StudyStatus> {
	const browser = findBrowser(uid);
	if (!browser) throw new Error('浏览器实例不存在');

	const plan = readPlan(browser);
	const selected = plan.study.courses || [];

	if (studyLocks[uid]) return getStatus(uid);

	/** 非「自动往下刷章节」的场景交给单门逻辑：没有可轮询的完成信号 */
	if (plan.study.target !== 'chapter' || !selected.length) return runStudySingle(uid, opts);

	const queue = pendingCourses(plan.study);
	if (!queue.length) {
		const message = '选中的课程都已刷完（可在批量刷课里清除记录后重刷）';
		setStatus(uid, { state: 'done', message, courseName: '' });
		planLog(uid, message);
		return getStatus(uid);
	}

	studyLocks[uid] = true;
	/** 新一轮真的开始了：解除暂停，之后 `triggerStudy` 才能正常重试 */
	delete studyPaused[uid];

	const first = queue[0];
	setStatus(uid, {
		state: 'waiting',
		message: `等待浏览器就绪（共 ${queue.length} 门待刷）…`,
		courseName: first.name
	});
	planLog(
		uid,
		`开始批量刷课：待刷 ${queue.length} 门（${queue.map((item) => item.name).join(' / ')}），进课后 ${
			plan.study.target
		}`
	);

	try {
		const proc = await ensureLaunched(browser);

		setStatus(uid, { state: 'waiting', message: '等待登录脚本执行完成…' });
		await waitAutomationDone(uid, AUTOMATION_TIMEOUT);

		/**
		 * 拿最新的进程句柄再读列表
		 *
		 * 等登录脚本这几分钟里，浏览器可能已经被关掉并重新拉起（登录脚本自己跳转、
		 * 用户手动关页面、崩溃重启都会）。还拿着启动时那个旧句柄去 RPC 的话，
		 * 请求发不出去、回复也永远不来，界面就停在「正在读取课程列表…」。
		 */
		const live = Process.from(uid);
		if (!live || live.status !== 'launched') throw new Error('浏览器已关闭，无法读取课程列表');

		/**
		 * 课程列表只读一次：每门课按名字重新定位，中途列表重排也能对上。
		 * 列表页被关掉/被课程页顶掉时会重读，所以这里是 `let`。
		 */
		let list = await listCoursesWithRetry(uid, live, 3, plan.study.planId, plan.study.platformId);
		const failures: string[] = [];
		let finished = 0;

		for (let index = 0; index < queue.length; index++) {
			if (studyPaused[uid]) {
				planLog(uid, '已被暂停，停止批量刷课');
				break;
			}

			const course = queue[index];
			setStatus(uid, {
				state: 'running',
				message: `正在进入课程：${course.name}（${index + 1}/${queue.length}）`,
				courseName: course.name
			});
			planLog(uid, `第 ${index + 1}/${queue.length} 门：${course.name}`);

			let hit = pickCourse(list.courses || [], course);
			if (!hit) {
				/** 列表页可能被关掉、或列表重排过：重读一次再判定 */
				list = await listCoursesWithRetry(uid, proc, 2, plan.study.planId, plan.study.platformId).catch(() => list);
				hit = pickCourse(list.courses || [], course);
			}
			if (!hit) {
				failures.push(`${course.name}（列表里没有这门课）`);
				planLog(uid, `${course.name}：课程列表里没有找到，跳过`);
				continue;
			}

			try {
				let result: any;
				try {
					result = await enterCourseOnce(uid, proc, hit);
				} catch (first: any) {
					/**
					 * 进课失败最常见的原因就是「课程列表页没了」：手动关掉了、或被课程页顶掉了。
					 * 重读一次列表（worker 会自己找回 / 重开列表页）再试一次，别让整门课直接判死。
					 */
					planLog(uid, `${course.name}：进课失败 ${errorText(first)}，重读课程列表后重试`);
					list = await listCoursesWithRetry(uid, proc, 2, plan.study.planId, plan.study.platformId).catch(() => list);
					const again = pickCourse(list.courses || [], course);
					if (!again) throw first;
					hit = again;
					result = await enterCourseOnce(uid, proc, again);
				}
				planLog(uid, `进入课程返回：${(result && result.url) || '（无地址）'}`);

				catalogSupport[uid] = isChaoxingCourseUrl((result && result.url) || hit.url || '');
				markCourseReady(uid, true);
				/** 学习时长只从第一门课开始算：每门都重置会让「单次时长」永远走不到头 */
				if (index === 0) noteStudyStarted(browser);

				/** 刷新记住的课程：编号 / 直链会随列表变化，下次直接用最新的 */
				const entered = hit;
				const refreshed = readPlan(browser);
				refreshed.study.courses = (refreshed.study.courses || []).map((item) =>
					item.name === course.name
						? {
								...item,
								id: entered.id,
								url: entered.url || (result && result.url) || '',
								platform: list.platform || item.platform || '',
								savedAt: Date.now()
						  }
						: item
				);
				writePlan(browser, refreshed);

				/** 走到这里 target 必为 chapter：其它目标在函数开头就交给单门逻辑了 */
				let nothingToStudy = false;
				let chapterNote = '';
				let opened: { entered: boolean; message: string; empty?: boolean } = { entered: false, message: '' };
				if (catalogSupport[uid]) {
					setStatus(uid, {
						state: 'running',
						message: `正在打开${TARGET_SHORT[plan.study.target]}：${course.name}`,
						courseName: course.name
					});
					opened = await openStudyTarget(uid, plan.study.target).catch((e: any) => ({
						entered: false,
						message: errorText(e)
					}));
					chapterNote = opened && opened.message ? `（${opened.message}）` : '';
					/**
					 * 进不去任何章节就别等了
					 *
					 * 有的课压根没有任务点（纯资料 / 全部已完成 / 能被闯关锁着），
					 * 这时 `enterNextChapter` 会明说原因。再走「等刷完」就是干等 5~10 分钟，
					 * 用户看到的就是「进去之后卡死」。
					 */
					nothingToStudy =
						!opened.entered &&
						(!!opened.empty || /章节已经全部完成|都刷完了|只支持超星|目录里一节都没有/.test(opened.message || ''));
					await refreshCourseReady(uid);
				}

				if (nothingToStudy) {
					/**
					 * 目录空的课不能记「已刷完」
					 *
					 * 一节都没有通常是内容还没发布；记成完成的话，老师之后补了章节，
					 * 这门课也会被永久跳过。只跳过本轮，下次启动还会再试（成本就是几秒）。
					 */
					const emptyCourse = !!opened.empty || /目录里一节都没有/.test(opened.message || '');
					if (emptyCourse) {
						failures.push(`${course.name}（目录里没有章节）`);
						planLog(uid, `${course.name}：目录里一节都没有，跳过（不记已完成）`);
					} else {
						const latest = readPlan(browser);
						markCourseDone(latest.study, { name: hit.name, platform: list.platform || '' });
						writePlan(browser, latest);
						finished += 1;
						planLog(uid, `${course.name}：没有可刷的章节${chapterNote}，直接记为完成`);
					}
					setStatus(uid, {
						state: 'running',
						message: emptyCourse
							? `${course.name} 目录里没有章节，换下一门`
							: `${course.name} 没有可刷的章节，换下一门`,
						courseName: course.name
					});
					await proc.callWorkerTimeout('closeCoursePages', [], 30 * 1000).catch(() => undefined);
					await sleep(2000);
					continue;
				}

				setStatus(uid, { state: 'running', message: `正在刷课：${course.name}`, courseName: course.name });
				let outcome = await waitCourseFinished(uid, course.name);

				/**
				 * 脚本停在后面章节，但目录里还有没刷完的
				 *
				 * 脚本只会往后推：到最后一节就停住，前面漏掉的任务点它不管，
				 * 自己弹一句「已经抵达最后一个章节！但仍然有任务点未完成」。
				 * 这时别整门课跳过 —— 重新挑一节未完成的进去，脚本会接着刷。
				 * 最多补 2 次，避免和脚本来回拉扯。
				 */
				for (let retry = 0; retry < 2 && outcome === 'stuck'; retry++) {
					planLog(uid, `${course.name}：重新进一节未完成的继续刷（第 ${retry + 1} 次）`);
					setStatus(uid, {
						state: 'running',
						message: `重新进入未完成章节：${course.name}`,
						courseName: course.name
					});

					const again = await openStudyTarget(uid, plan.study.target).catch((e: any) => ({
						entered: false,
						message: errorText(e)
					}));
					if (!again.entered) {
						planLog(uid, `${course.name}：没有更多能进的章节（${again.message || '未知原因'}）`);
						outcome = 'idle';
						break;
					}

					await refreshCourseReady(uid);
					setStatus(uid, { state: 'running', message: `正在刷课：${course.name}`, courseName: course.name });
					outcome = await waitCourseFinished(uid, course.name);
				}

				if (outcome === 'done') {
					const latest = readPlan(browser);
					markCourseDone(latest.study, { name: hit.name, platform: list.platform || '' });
					writePlan(browser, latest);
					finished += 1;
					planLog(uid, `${course.name}：任务点已全部完成，记录并关闭课程标签`);
					await proc.callWorkerTimeout('closeCoursePages', [], 30 * 1000).catch(() => undefined);
					await sleep(3000);
					continue;
				}

				if (outcome === 'stalled') {
					failures.push(`${course.name}（刷课被暂停）`);
					planLog(uid, `${course.name}：刷课被暂停，停止批量`);
					break;
				}

				if (outcome === 'idle') {
					failures.push(`${course.name}（脚本已停，任务点可能没刷完）`);
					planLog(uid, `${course.name}：脚本已停止推进，跳过这门`);
					await proc.callWorkerTimeout('closeCoursePages', [], 30 * 1000).catch(() => undefined);
					await sleep(2000);
					continue;
				}

				if (outcome === 'stuck') {
					failures.push(`${course.name}（还有章节没刷完，脚本不再往后推进）`);
					planLog(uid, `${course.name}：补进未完成章节之后仍然卡住，先跳过（不记已完成）`);
					await proc.callWorkerTimeout('closeCoursePages', [], 30 * 1000).catch(() => undefined);
					await sleep(2000);
					continue;
				}

				/** `lost`：连续多次读不到进度，浏览器/子进程那边出问题了 */
				failures.push(`${course.name}（浏览器无响应，读不到刷课进度）`);
				planLog(uid, `${course.name}：浏览器无响应，先跳过`);

				/** 出问题也要把课程标签关掉，否则下一门会在它上面接着点 */
				await proc.callWorkerTimeout('closeCoursePages', [], 30 * 1000).catch(() => undefined);
				await sleep(2000);
			} catch (e) {
				const text = errorText(e);
				failures.push(`${course.name}（${text}）`);
				planLog(uid, `${course.name}：失败 ${text}`);
			}
		}

		const total = queue.length;
		const message = failures.length
			? `批量刷课结束：完成 ${finished}/${total} 门，未完成 ${failures.length} 门（${failures.join('；')}）`
			: `批量刷课结束：${finished}/${total} 门已刷完`;
		setStatus(uid, { state: failures.length ? 'error' : 'done', message, courseName: '' });
		planLog(uid, message);
		if (!opts || !opts.silent) {
			notify('自动刷课', message, `auto-study-${uid}`, {
				type: failures.length ? 'error' : 'success',
				duration: 8000
			});
		}
		return getStatus(uid);
	} catch (e) {
		const message = errorText(e);
		/** 跨进程传回来的错误只剩 message，顺带把栈的前几行记下来，出问题时才有得查 */
		const stack =
			e && (e as any).stack
				? String((e as any).stack)
						.split('\n')
						.slice(0, 3)
						.join(' <- ')
				: '';
		setStatus(uid, { state: 'error', message, courseName: '' });
		planLog(uid, '失败：' + message + (stack ? ` @ ${stack}` : ''));
		if (!opts || !opts.silent) {
			notify('自动刷课失败', message, `auto-study-${uid}`, { type: 'error', duration: 8000 });
		}
		throw e;
	} finally {
		studyLocks[uid] = false;
	}
}

/**
 * 执行一次「读取课程 → 进入课程」（单门）
 *
 * 作业 / 考试以及只选了一门且不开批量时的兜底路径：进去把内容打开就返回，
 * 后续推进交给页面里的脚本。
 *
 * `silent` 为真时不弹桌面通知（定时任务里由定时器统一汇报，避免半夜弹窗）。
 */
async function runStudySingle(uid: string, opts?: { silent?: boolean }): Promise<StudyStatus> {
	const browser = findBrowser(uid);
	if (!browser) throw new Error('浏览器实例不存在');

	const plan = readPlan(browser);
	const course = plan.study.course;
	if (!course) throw new Error('还没有选择要刷的课程');

	if (studyLocks[uid]) return getStatus(uid);
	studyLocks[uid] = true;
	/** 新一轮真的开始了：解除暂停，之后 `triggerStudy` 才能正常重试 */
	delete studyPaused[uid];

	setStatus(uid, { state: 'waiting', message: '等待浏览器就绪…', courseName: course.name });
	planLog(
		uid,
		`开始：目标课程「${course.name}」${course.label ? '（' + course.label + '）' : ''}，进课后 ${plan.study.target}`
	);

	try {
		const proc = await ensureLaunched(browser);

		setStatus(uid, { state: 'waiting', message: '等待登录脚本执行完成…' });
		await waitAutomationDone(uid, AUTOMATION_TIMEOUT);

		const list = await listCoursesWithRetry(uid, proc, 3, plan.study.planId, plan.study.platformId);

		const hit = pickCourse(list.courses || [], course);
		if (!hit) {
			const detail = list.courses && list.courses.length ? `（列表里没有同名课程）` : list.hint ? `：${list.hint}` : '';
			throw new Error(`没有找到课程「${course.name}」${detail}`);
		}
		planLog(uid, `选中「${hit.name}」（${hit.id}${hit.label ? '·' + hit.label : ''}）`);

		setStatus(uid, { state: 'running', message: `正在进入课程：${hit.name}`, courseName: hit.name });
		const result = await proc.callWorkerTimeout(
			'enterCourse',
			[{ id: hit.id, name: hit.name, url: hit.url || '' }],
			120 * 1000
		);
		planLog(uid, `进入课程返回：${(result && result.url) || '（无地址）'}`);

		/**
		 * 点了卡片但页面没动，不能当成功。
		 *
		 * 智慧树这类站点的卡片只是容器，真正的入口在卡片里的「继续学习」按钮；
		 * 点错元素时页面一动不动，但旧代码会照样回一句「已进入课程」，
		 * 用户看到的就是「登录完成了，却压根没进课」。宁可报错，让人能一眼看出卡在哪。
		 */
		if (result && result.moved === false) {
			throw new Error(
				`点开了课程卡片，但页面没有跳转（当前仍是：${result.url || '课程列表页'}）。` +
					'可能是站点改了入口，请在浏览器里手动进入一次，或点面板里的「执行一次」重试。'
			);
		}

		/** 记住这门课属于哪套体系：只有超星有「章节 / 作业 / 考试」三栏，其它平台不该显示那套菜单 */
		catalogSupport[uid] = isChaoxingCourseUrl((result && result.url) || hit.url || '');

		/** 刷新记住的课程：编号/直链会随列表变化，下次直接用最新的 */
		const refreshed = readPlan(browser);
		const freshCourse = {
			...(refreshed.study.course || course),
			id: hit.id,
			name: hit.name,
			url: hit.url || (result && result.url) || '',
			label: hit.label || '',
			platform: list.platform || '',
			savedAt: Date.now()
		};
		refreshed.study.course = freshCourse;
		/** 多选时代真正生效的是 `courses`：`course` 只是它的镜像，不改这里等于白改 */
		refreshed.study.courses = (refreshed.study.courses || []).map((item) =>
			item.name === course.name ? { ...item, ...freshCourse } : item
		);
		writePlan(browser, refreshed);

		/**
		 * 超星：接着打开方案里指定的那一块内容
		 *
		 * 用户要的是「从当前进度往下刷」，不是「挑一节」；也有人希望自动打开作业/考试。
		 * 送到位之后超星脚本会自己往下推，这一步失败不阻断整体流程——
		 * 课已经进去了，用户仍能在面板里手动点。
		 */
		markCourseReady(uid, true);
		/** 课程页已经打开：定时任务的学习时长从这一刻起算（不含登录等待时间） */
		noteStudyStarted(browser);
		const target = plan.study.target;
		let chapterNote = '';
		if (catalogSupport[uid] && target !== 'none') {
			setStatus(uid, {
				state: 'running',
				message: `正在打开${TARGET_SHORT[target]}…`,
				courseName: hit.name
			});
			const next = await openStudyTarget(uid, target).catch((e: any) => ({ entered: false, message: errorText(e) }));
			if (next && next.message) chapterNote = '　·　' + next.message;
			/** 打开内容后页面已经不是课程页了，如实反映一次：界面上的三个目录会跟着变灰 */
			await refreshCourseReady(uid);
		}

		const message = `已进入课程：${hit.name}${chapterNote}`;
		setStatus(uid, { state: 'done', message, courseName: hit.name, enteredAt: Date.now() });
		planLog(uid, '完成：' + message);
		if (!opts || !opts.silent) {
			notify('自动刷课', message, `auto-study-${uid}`, { type: 'success' });
		}
		return getStatus(uid);
	} catch (e) {
		const message = errorText(e);
		setStatus(uid, { state: 'error', message, courseName: course.name });
		planLog(uid, '失败：' + message);
		if (!opts || !opts.silent) {
			notify('自动刷课失败', message, `auto-study-${uid}`, { type: 'error', duration: 8000 });
		}
		throw e;
	} finally {
		studyLocks[uid] = false;
	}
}

/** 暂停刷课（不关浏览器） */
export async function pauseStudy(uid: string, opts?: { keepTab?: boolean }): Promise<string> {
	const proc = Process.from(uid);
	if (!proc) throw new Error('浏览器未运行');

	const result = await proc.callWorkerTimeout('stopStudy', [{ keepTab: !!(opts && opts.keepTab) }], 60 * 1000);
	const message = (result && result.message) || '已暂停刷课';
	setStatus(uid, { state: 'idle', message });
	/** 暂停要停住：清掉触发标记的同时记下「别自动拉起」，也让出同平台排队的位置 */
	studyPaused[uid] = true;
	studyTriggered[uid] = false;
	studyAttempts[uid] = 0;
	return message;
}

/** 手动「立即执行一次」：等同定时到点，但不改定时记录 */
export async function runStudyNow(uid: string): Promise<StudyStatus> {
	const browser = findBrowser(uid);
	if (!browser) throw new Error('浏览器实例不存在');
	studyTriggered[uid] = true;
	return runStudy(uid);
}

/**
 * 读取继续教育「我的课程」里的培训计划（第一步）
 *
 * 课程挂在计划下，必须先选计划再读课程；非继续教育平台返回空列表。
 */
export async function fetchCoursePlans(
	uid: string,
	opts?: { refresh?: boolean }
): Promise<{
	platform: string;
	plans: { id: string; name: string; platformId: string; finished: boolean }[];
	hint: string;
}> {
	const proc = Process.from(uid);
	if (!proc) throw new Error('请先启动浏览器');
	if (proc.status !== 'launched') throw new Error('浏览器正在启动，请稍候');
	const refresh = !opts || opts.refresh !== false;
	return proc.callWorkerTimeout('listCoursePlans', [{ refresh }], COURSE_LIST_TIMEOUT);
}

/** 读取课程列表供用户选择（会导航到课程页，需要浏览器已启动） */
export async function fetchCourseList(
	uid: string,
	opts?: { refresh?: boolean; planId?: string; platformId?: string }
): Promise<{ courses: { id: string; name: string; url: string; label?: string }[]; platform: string; hint: string }> {
	const proc = Process.from(uid);
	if (!proc) throw new Error('请先启动浏览器');
	if (proc.status !== 'launched') throw new Error('浏览器正在启动，请稍候');

	const refresh = !opts || opts.refresh !== false;
	return proc.callWorkerTimeout(
		'listCourses',
		[{ refresh, planId: opts?.planId || '', platformId: opts?.platformId || '' }],
		COURSE_LIST_TIMEOUT
	);
}

// ---------------------------------------------------------------- 课程内容（章节 / 作业 / 考试）

/**
 * 目录类型
 *
 * 类型在这里单独声明，不从 `@honghu-desktop/app/src/worker` 导入：
 * 那个模块会连带 `playwright-core` 等纯 Node 依赖，打进渲染进程会直接炸。
 */
export type CatalogKind = 'chapter' | 'work' | 'exam';

export interface CatalogItem {
	id: string;
	title: string;
	no: string;
	depth: number;
	status: 'done' | 'todo' | 'locked' | 'unknown';
	state: string;
	hint: string;
	clickable: boolean;
	onclick: string;
}

export interface CourseCatalog {
	kind: CatalogKind;
	title: string;
	url: string;
	items: CatalogItem[];
	summary: string;
	empty: boolean;
	message: string;
}

/** 读课程内部目录（章节 / 作业 / 考试），需要在课程页上点菜单并等 iframe */
export async function fetchCatalog(uid: string, kind: CatalogKind): Promise<CourseCatalog> {
	const proc = Process.from(uid);
	if (!proc) throw new Error('请先启动浏览器');
	if (proc.status !== 'launched') throw new Error('浏览器正在启动，请稍候');

	return proc.callWorkerTimeout('listCourseCatalog', [{ kind }], 90 * 1000);
}

/**
 * 进入目录里的某一条
 *
 * 章节跳到学习页由刷课脚本接管；作业、考试跳到答题页由做题脚本接管。
 */
export async function openCatalog(
	uid: string,
	kind: CatalogKind,
	id: string
): Promise<{ url: string; title: string; message: string }> {
	const proc = Process.from(uid);
	if (!proc) throw new Error('请先启动浏览器');
	if (proc.status !== 'launched') throw new Error('浏览器正在启动，请稍候');

	return proc.callWorkerTimeout('openCatalogItem', [{ kind, id }], 90 * 1000);
}

/** `enterNextChapter` 的返回：没进成也算正常结果，所以不用异常表达 */
export interface NextChapterResult {
	entered: boolean;
	chapterId: string;
	title: string;
	no: string;
	/** 还有多少节可进（含即将进入的这一节） */
	remaining: number;
	/** 目录里一节都没有（空课程 / 内容还没发布）：要跳过，但不能记成「已刷完」 */
	empty?: boolean;
	message: string;
	url: string;
}

/**
 * 从当前进度继续：进入第一个还没刷完的章节
 *
 * 这是「自动推进」的起点。后面的章节由超星脚本按闯关顺序自己往下推，
 * 不用一节一节点——所以界面上的主按钮是这一个，单节点的「刷课」只作备用。
 */
export async function enterNextChapter(uid: string, opts?: { skipIds?: string[] }): Promise<NextChapterResult> {
	const proc = Process.from(uid);
	if (!proc) throw new Error('请先启动浏览器');
	if (proc.status !== 'launched') throw new Error('浏览器正在启动，请稍候');

	return proc.callWorkerTimeout('enterNextChapter', [{ skipIds: (opts && opts.skipIds) || [] }], 3 * 60 * 1000);
}

/** 进课目标的短文案（用在「正在打开…」这类进行时提示里，长篇文案塞不进去） */
const TARGET_SHORT: Record<AutomationTarget, string> = {
	none: '课程',
	chapter: '章节',
	work: '作业',
	exam: '考试'
};

/**
 * 进课后按方案打开对应的内容
 *
 * 章节交给 `enterNextChapter`（它会挑第一个「已解锁且还有任务点」的并进入）；
 * 作业/考试没有「进度」可言，取第一份待处理且还能点的即可 —— 锁定态点下去
 * 只会弹「暂未开放」，所以必须跳过。
 *
 * 失败用返回值表达而不是抛异常：进课本身是成功的，不该因为「没有作业」
 * 就把整次自动刷课判成失败。
 */
async function openStudyTarget(
	uid: string,
	target: AutomationTarget
): Promise<{ entered: boolean; message: string; empty?: boolean }> {
	if (target === 'none') return { entered: false, message: '' };

	if (target === 'chapter') {
		const result = await enterNextChapter(uid);
		/** empty 要透传：上层靠它区分「目录为空（跳过本轮）」和「已完成（记为完成）」 */
		return { entered: !!result.entered, message: result.message || '', empty: !!result.empty };
	}

	/** target 只剩 work / exam，正好就是目录类型 */
	const kind: CatalogKind = target;
	const label = target === 'work' ? '作业' : '考试';
	const catalog = await fetchCatalog(uid, kind);

	const hit = (catalog.items || []).find((item) => item.status === 'todo' && item.clickable && item.id);
	if (!hit) {
		const locked = (catalog.items || []).filter((item) => item.status === 'locked').length;
		const fallback =
			locked > 0
				? `暂时没有可${target === 'work' ? '做' : '考'}的${label}，${locked} 份还没解锁`
				: `这门课没有待${target === 'work' ? '做' : '考'}的${label}`;
		return { entered: false, message: catalog.message || fallback };
	}

	const landed = await openCatalog(uid, kind, hit.id);
	return { entered: true, message: `已打开${label}：${(landed && landed.title) || hit.title}` };
}

// ---------------------------------------------------------------- 同平台排队

/** 这台实例配的第一个自动程序的图标地址（登录脚本图标通常就是平台域名） */
function firstScriptIcon(browser: Browser): string {
	const scripts = ((browser as unknown as { automationScripts?: any[] }).automationScripts || []) as any[];
	for (const script of scripts) {
		const icon = String((script && script.icon) || '');
		if (icon) return icon;
	}
	return '';
}

/**
 * 一台实例属于哪个平台
 *
 * 依次取：选课时记下的平台 id → 课程直链域名 → 登录脚本图标域名。
 * 三个都拿不到时返回空串 —— 宁可不排队（保持原来的并行），
 * 也不要凭空把两台不相干的机器归成一组、把用户的学习卡住。
 */
export function platformKeyOf(browser: Browser): string {
	const plan = readPlan(browser);
	return platformKeyFrom(plan.study.course, firstScriptIcon(browser));
}

/** 本次定时真正该收尾的时刻（算不出来返回 null） */
function runDeadline(schedule: AutomationSchedule, now: Date): number | null {
	const session = activeSession(schedule, now);
	/** 已经不在自己那一场会话里：这一趟事实上结束了 */
	if (!session || schedule.lastRunDate !== session.id) return null;

	let deadline = session.end;
	if (schedule.maxMinutes > 0) {
		deadline = Math.min(deadline, runDurationBase(schedule) + schedule.maxMinutes * 60 * 1000);
	}
	return deadline;
}

/**
 * 单次学习时长的起算点
 *
 * 优先用「真正进入课程页」的时刻，登录/等滑块不算学习时间；
 * 还没进课（含进课失败）时退回启动时刻，兜底保证浏览器不会无限挂着。
 */
function runDurationBase(schedule: AutomationSchedule): number {
	return schedule.studyStartedAt > 0 ? schedule.studyStartedAt : schedule.runStartedAt;
}

/**
 * 这一台此刻是不是正占着平台在刷课
 *
 * 三个阶段都算占用：
 *   1. 正在启动 / 等登录脚本 / 进课（`waiting`、`running`）—— 这时候另一门课挤进来，
 *      平台看到的就是两个会话同时在线，正是「不允许同时刷多节课」要避免的；
 *   2. 已经进课（`done`）之后由扩展接着刷，桌面端收不到「刷完了」的事件，
 *      只能按方案算出的收尾时刻判断（单次时长到点、或本场会话结束）；
 *   3. 被「暂停刷课」停下来的 —— `pauseStudy` 会打上 `studyPaused`，那台已经
 *      不在刷了，不该继续占着平台，否则后面排队的永远轮不到。
 */
function holdsPlatform(browser: Browser, now: Date): boolean {
	const proc = Process.from(browser.uid);
	if (!proc || (proc.status !== 'launched' && proc.status !== 'launching')) return false;

	const plan = readPlan(browser);
	if (!plan.study.enabled || !plan.study.course) return false;

	const state = getStatus(browser.uid).state;
	if (state === 'waiting' || state === 'running') return true;
	/**
	 * 进课失败（课程被删、登录掉线）：它并没有在刷，不能把整条队堵到收尾时刻。
	 * 这类失败本来就会在几分钟内重试，真重试成功的话下一拍又会重新占住平台。
	 */
	if (state === 'error') return false;
	/** 被「暂停刷课」停下的实例已经让出平台，后面排队的可以接上 */
	if (studyPaused[browser.uid]) return false;

	if (plan.schedule.runStartedAt > 0) {
		const deadline = runDeadline(plan.schedule, now);
		/** deadline 为 null：不在本场会话里了，收尾逻辑下一拍会补做，这里先不占位 */
		return deadline === null ? false : now.getTime() < deadline;
	}
	return false;
}

/** 一拍之内的排队名单 */
interface PlatformQueue {
	/** 被挡住、这一拍不能启动的实例 → 谁占着平台 */
	blocked: Record<string, { uid: string; name: string; course: string; unlimited: boolean }>;
}

/**
 * 算出「这一拍谁可以先启动」
 *
 * 只对开了「错过补执行」的方案生效：补执行会在软件刚打开时把几门错过的课
 * 同时判成「该跑了」，而平台往往不允许同时刷多节课。规则放在
 * `platformQueue.ts` 的纯函数里（可单测），这里只负责把浏览器实体翻译成
 * 「哪个平台 / 是否占着 / 会话什么时候开始的」三件事。
 *
 * 被挡住的实例**不写 `lastRunDate`** —— 排队不等于「今天跑过了」，
 * 前一台收尾后的下一拍还要再试。没开补执行的方案完全不参与排队。
 *
 * 导出是为了单测能直接验「平台识别 + 是否占用 + 排队」这一整条映射，
 * 纯逻辑本身在 `platformQueue.ts`。
 */
export function buildPlatformQueue(browsers: Browser[], now: Date): PlatformQueue {
	const candidates: PlatformCandidate[] = browsers.map((browser) => {
		const plan = readPlan(browser);
		const session = plan.schedule.enabled ? activeSession(plan.schedule, now) : null;
		/** 这一拍真的想启动：开关开着、在窗口里、今天还没跑过、而且来得及 */
		const wants =
			!!session &&
			plan.schedule.catchUp &&
			plan.schedule.lastRunDate !== session.id &&
			canStartSession(plan.schedule, session, now);

		return {
			uid: browser.uid,
			platform: platformKeyOf(browser),
			holds: holdsPlatform(browser, now),
			dueAt: wants && session ? session.start : null
		};
	});

	const { blocked: owners } = planPlatformStarts(candidates);

	const blocked: PlatformQueue['blocked'] = {};
	for (const uid of Object.keys(owners)) {
		const holder = browsers.find((item) => item.uid === owners[uid]);
		const plan = holder ? readPlan(holder) : null;
		blocked[uid] = {
			uid: owners[uid],
			name: (holder && holder.name) || '另一台实例',
			course: (plan && plan.study.course && plan.study.course.name) || '',
			/**
			 * 占着平台的那门课没设单次时长：它不会自己收尾，后面排队的只能干等。
			 * 面板上要把这句说出来，否则用户看到的就是「一直排队中」。
			 */
			unlimited: !plan || plan.schedule.maxMinutes <= 0
		};
	}
	return { blocked };
}

// ---------------------------------------------------------------- 定时器

let tickTimer: ReturnType<typeof setInterval> | undefined;
let ticking = false;
let started = false;

/**
 * 定时器回调
 *
 * `tick` 内部已有 try/catch，这里再兜一层：将来若有人改动漏掉某个分支的 catch，
 * 单独一个未处理的 rejection 就会让整个调度器静默失效，而用户完全看不出来。
 */
function safeTick(): void {
	tick().catch((e) => console.warn('[自动化] 调度异常', e));
}

/** 触发一次（用锁防止与上一个 tick 叠加） */
async function tick(): Promise<void> {
	if (ticking) return;
	ticking = true;

	try {
		const browsers = allBrowsers();
		/**
		 * 同平台排队名单每拍重算一次
		 *
		 * 放在循环外：判定要看「这一拍整体谁在跑、谁想跑」，逐台现算会出现
		 * 后一台看不到前一台刚被放行的情况，几门课照样一起冲出去。
		 */
		const queue = buildPlatformQueue(browsers, new Date());

		for (const browser of browsers) {
			const plan = readPlan(browser);
			const uid = browser.uid;

			/**
			 * ⓪ 扩展的「定时停止」跟随桌面方案
			 *
			 * 扩展自己有一套 stopTimeMinutes，桌面定时任务期间必须以桌面时间为准，
			 * 否则扩展可能提前几分钟/几小时暂停。每个节拍都下发一次：任务开始、方案被修改、
			 * 任务结束（下发 null 回退到扩展自己的设置）都能在 20 秒内生效。
			 */
			syncAutoStop(browser);

			/**
			 * ① 课程页还在不在：三个目录能不能点，全看这一句
			 *
			 * 只让子进程比一次 URL，很轻；不 await 是为了别让一台慢实例卡住整个 tick
			 * （后面还有定时判断，卡住会连带别的浏览器不启动）。
			 */
			refreshCourseReady(uid).catch(() => {});

			/**
			 * ① 自动刷课：浏览器一起来就进课。
			 *
			 * 触发收敛在 `triggerStudy` 里（浏览器就绪事件 / 本 tick / 保存方案三处共用），
			 * 它内部带幂等与重试上限，这里只负责「到点了就试一次」。
			 */
			triggerStudy(uid, '调度');

			/** ② 定时：到点启动 / 到点收尾 */
			if (!plan.schedule.enabled) continue;
			await handleSchedule(browser, plan.schedule, queue);
		}
	} catch (e) {
		console.error('自动化定时任务执行失败', e);
	} finally {
		ticking = false;
	}
}

/** 单台实例的定时逻辑 */
async function handleSchedule(browser: Browser, schedule: AutomationSchedule, queue?: PlatformQueue): Promise<void> {
	const uid = browser.uid;
	const now = new Date();
	const session = activeSession(schedule, now);

	if (session) {
		if (schedule.lastRunDate !== session.id) {
			/**
			 * 已经错过开始时间，而用户没有勾「补执行」（默认）：
			 *
			 * 把这一场记成「今天已处理」然后等明天。不记的话每个 20 秒节拍都会
			 * 重新判断一次，用户上午九点打开软件、十一点又被拉起来刷课 ——
			 * 正是「过了时间点还会自动运行」的成因。
			 *
			 * `runStartedAt` 保持 0，收尾逻辑据此认定「这一场没有真正启动过」，
			 * 不会在用户手动用着浏览器时把窗口关掉。
			 */
			if (!canStartSession(schedule, session, now)) {
				patchSchedule(browser, { lastRunDate: session.id, runStartedAt: 0, studyStartedAt: 0 });
				syncAutoStop(browser);
				const message = `已错过 ${schedule.startTime} 的定时启动（超过 ${SCHEDULE_GRACE_MINUTES} 分钟），今天不再执行；需要时点「立即执行一次」`;
				planLog(uid, message);
				setStatus(uid, { state: 'idle', message });
				return;
			}

			/**
			 * 同平台排队：前一门课还没跑完，这一门先不启动。
			 *
			 * 补执行会在软件刚打开时把几门错过的课同时判成「该跑了」，而不少平台
			 * 不允许同一账号同时刷多节课（会互相顶号、判异常）。这里让它等一等：
			 * **不写 `lastRunDate`** —— 排队不等于「今天跑过了」，前一台收尾后
			 * 下一拍还要再试；也不能只写日志，面板/手机上要能看到「在排队」，
			 * 否则用户看到的就是「到点了却什么都没发生」。
			 */
			const blockedBy = queue && queue.blocked[uid];
			if (blockedBy) {
				const who = blockedBy.course ? `「${blockedBy.course}」` : `「${blockedBy.name}」`;
				const message = blockedBy.unlimited
					? `同平台排队中：等 ${who} 结束 —— 它未设单次时长，可能一直占用（同平台不同时刷多门课）`
					: `同平台排队中：等 ${who} 本次学习结束后再开始（同平台不同时刷多门课）`;
				if (queueNote[uid] !== message) {
					queueNote[uid] = message;
					planLog(uid, message);
					setStatus(uid, { state: 'waiting', message });
				}
				return;
			}

			const proc = Process.from(uid);
			const alive = !!proc && (proc.status === 'launched' || proc.status === 'launching');

			/** 记下「这一场已经处理过」，先写再启动：启动失败也不该每 20 秒重试一次 */
			patchSchedule(browser, { lastRunDate: session.id, runStartedAt: Date.now(), studyStartedAt: 0 });
			/** 新的一场定时开始：解除上一场留下的暂停，否则启动后不会被拉去进课 */
			delete studyPaused[uid];
			/** 轮到了：把上一拍挂着的「排队中」擦掉，后面由刷课流程接管状态 */
			if (queueNote[uid]) {
				delete queueNote[uid];
				if (getStatus(uid).state === 'waiting') {
					setStatus(uid, { state: 'idle', message: '同平台排队结束，已轮到本门课' });
				}
			}
			/**
			 * 记账字段刚变化，立刻重算一次覆盖。
			 *
			 * 浏览器是本轮才拉起的会从 init 快照里拿到正确时间，但「浏览器早就开着
			 * （手动启动 / 上一场没收尾）」的情况只能靠实时下发；不补这一下就要等
			 * 下一个 20 秒节拍，那段时间扩展还在按自己的 stopTimeMinutes 计时。
			 */
			syncAutoStop(browser);

			if (!alive) {
				console.log(`[自动化] 定时启动浏览器：${browser.name}（${session.id} ${schedule.startTime}）`);
				/**
				 * 没课可进就得说清楚是哪一种「没配好」：没选课 / 选了但开关没开。
				 * 否则课白开一上午，用户只看到「启动了却什么都没干」。
				 */
				const study = readPlan(browser).study;
				const chosen = study.courses || [];
				if (!chosen.length) {
					planLog(uid, '定时启动：方案里还没有课程，无法自动进课');
					notify(
						'定时任务已启动浏览器',
						'这台浏览器还没有选择要学习的课程，请在「自动刷课」里选一门。',
						`auto-nocourse-${uid}`,
						{ type: 'info', duration: 10000 }
					);
				} else if (!study.enabled) {
					planLog(uid, '定时启动：已选课但「自动刷课」开关是关的');
					notify(
						'定时任务已启动浏览器',
						`已选 ${chosen.length} 门课程（${chosen[0].name}${
							chosen.length > 1 ? ' 等' : ''
						}），但「自动刷课」开关没打开，所以不会自动进课。`,
						`auto-nostudy-${uid}`,
						{ type: 'info', duration: 10000 }
					);
				}
				/**
				 * 不 await：拉起浏览器要几十秒，await 会把整个 tick 卡住，
				 * 后面几台实例的定时判断全部延后。启动完成后由 status 事件触发自动刷课。
				 */
				browser.launch().catch((e) => {
					notify('定时启动失败', errorText(e), `auto-launch-${uid}`, { type: 'error', duration: 8000 });
					setStatus(uid, { state: 'error', message: '定时启动失败：' + errorText(e) });
				});
			}
			return;
		}

		/**
		 * 单次最长学习时长
		 *
		 * 从「真正进入课程页」起算，登录/等滑块/加载列表的时间不算学习时间；
		 * 还没进课时退回启动时刻兜底，进课失败（例如课程被删）也能正常收尾。
		 */
		if (schedule.maxMinutes > 0 && schedule.runStartedAt > 0) {
			const elapsed = Date.now() - runDurationBase(schedule);
			if (elapsed > schedule.maxMinutes * 60 * 1000) {
				await applyEndAction(browser, schedule, 'max-minutes', session.id);
			}
		}
		return;
	}

	/**
	 * 已经过了窗口：补做一次收尾（应用关掉再打开也能补上）
	 *
	 * 只对「真正启动过」的场次收尾（`runStartedAt > 0`）：错过时间被跳过的那一场
	 * 也写了 `lastRunDate`，但浏览器可能是用户自己开的，不能替他关掉。
	 */
	const finished = lastFinishedSession(schedule, now);
	if (
		finished &&
		schedule.lastRunDate === finished.id &&
		schedule.lastStopDate !== finished.id &&
		schedule.runStartedAt > 0
	) {
		await applyEndAction(browser, schedule, 'schedule-end', finished.id);
	}

	/**
	 * 还在排队就过了窗口：这一场作废
	 *
	 * 不清理的话面板会一直挂着「同平台排队中」，用户以为还在等，
	 * 实际上今天已经不会再启动了。
	 */
	if (queueNote[uid]) {
		delete queueNote[uid];
		if (getStatus(uid).state === 'waiting') {
			setStatus(uid, { state: 'idle', message: '本次定时窗口已结束，排队取消' });
		}
	}
}

/**
 * 把「扩展定时停止」的覆盖下发给浏览器进程
 *
 * 只对运行中的实例有用：没启动的浏览器下次启动时 worker 的 init 载荷里已经带了方案快照，
 * 页面一加载就能拿到正确的时间；这里负责的是「运行期间方案被改动 / 任务结束」的实时同步。
 */
function syncAutoStop(browser: Browser): void {
	const proc = Process.from(browser.uid);
	if (!proc || proc.status !== 'launched' || !proc.worker) return;

	const plan = readPlan(browser);
	proc.worker('setAutoStop', autoStopOverride(plan.schedule, new Date()));
}

/** 改方案的定时字段（合并当前值，避免覆盖用户在界面上的其它改动） */
function patchSchedule(browser: Browser, patch: Partial<AutomationSchedule>): void {
	const plan = readPlan(browser);
	plan.schedule = normalizeBrowserAutomation({ ...plan, schedule: { ...plan.schedule, ...patch } }).schedule;
	/** 走底层写入：这里的 patch 就是要改记账字段 */
	applyPlan(browser, plan);
}

/**
 * 记录「这一场定时真正开始学习了」
 *
 * 进入课程页成功时调用：单次学习时长从这一刻起算，登录、等滑块、读课程列表
 * 这些时间不再计入。重复进课（比如换目标、重新执行）不重开计时 ——
 * 一场定时的时长是这一场整体的上限，不是每次进课都给一份新的。
 *
 * 手动打开的浏览器也会走 `runStudy`，但那时没有「本场会话」，直接跳过。
 */
function noteStudyStarted(browser: Browser): void {
	const plan = readPlan(browser);
	const schedule = plan.schedule;
	if (!schedule.enabled) return;
	if (schedule.runStartedAt <= 0 || schedule.studyStartedAt > 0) return;

	const session = activeSession(schedule, new Date());
	if (!session || schedule.lastRunDate !== session.id) return;

	patchSchedule(browser, { studyStartedAt: Date.now() });
	/** 起算点变了，收尾时刻跟着变：立刻下发给扩展，别等下一个 20 秒节拍 */
	syncAutoStop(browser);
	planLog(
		browser.uid,
		schedule.maxMinutes > 0
			? `已进入课程，开始计算学习时长（上限 ${schedule.maxMinutes} 分钟）`
			: '已进入课程，开始计算学习时长'
	);
}

/**
 * 到点收尾
 *
 * `reason` 只用于日志与提示文案，不影响动作本身。
 */
async function applyEndAction(
	browser: Browser,
	schedule: AutomationSchedule,
	reason: 'schedule-end' | 'max-minutes',
	sessionId: string
): Promise<void> {
	const uid = browser.uid;
	const proc = Process.from(uid);

	console.log(`[自动化] ${reason === 'max-minutes' ? '达到单次时长上限' : '定时结束'}，开始收尾：${browser.name}`);

	try {
		if (schedule.endAction === 'none') {
			/* 用户明确要求「到点不处理」：只记录，不动浏览器 */
		} else {
			if (proc) {
				if (schedule.endAction === 'pause' || schedule.endAction === 'pause-close') {
					try {
						await pauseStudy(uid);
					} catch (e) {
						console.warn('暂停刷课失败（继续关闭流程）', e);
					}
				}
				if (schedule.endAction === 'pause-close' || schedule.endAction === 'close') {
					await browser.close().catch((e) => console.warn('关闭浏览器失败', e));
				}
			}
		}
	} finally {
		const plan = readPlan(browser);
		plan.schedule = {
			...plan.schedule,
			lastStopDate: sessionId || dateKey(new Date()),
			runStartedAt: 0,
			studyStartedAt: 0
		};
		applyPlan(browser, plan);
		/**
		 * 收尾后立刻告诉扩展「定时任务已结束」，让还在页面上（例如 keepTab 只暂停）
		 * 的实例回退到它自己保存的 stopTimeMinutes；不必等下一个 20 秒节拍。
		 */
		syncAutoStop(browser);
		setStatus(uid, {
			state: 'idle',
			message: reason === 'max-minutes' ? '已达到单次学习时长上限，已暂停' : '定时结束，已收尾'
		});
	}
}

/** 启动自动化调度（幂等） */
export function startAutomationScheduler(): void {
	if (started) return;
	started = true;

	processEvents.on('status', handleProcessStatus);
	processEvents.on('automation-done', handleAutomationDone);

	tickTimer = setInterval(safeTick, TICK_INTERVAL);

	/** 启动后先补一次：应用刚打开时可能正处在定时窗口内，或者刚刚错过收尾时间 */
	setTimeout(safeTick, 4000);
	console.log('[自动化] 调度器已启动');
}

export function stopAutomationScheduler(): void {
	if (tickTimer) {
		clearInterval(tickTimer);
		tickTimer = undefined;
	}
	processEvents.off('status', handleProcessStatus);
	processEvents.off('automation-done', handleAutomationDone);
	started = false;
}

/** 浏览器状态变化：启动→触发自动刷课；关闭→清掉本次启动的标记 */
function handleProcessStatus(uid: string): void {
	const proc = Process.from(uid);

	if (!proc) {
		studyTriggered[uid] = false;
		studyAttempts[uid] = 0;
		/** 浏览器都没了，排队提示和暂停标记也跟着作废，免得下次打开还挂着上一轮的状态 */
		delete queueNote[uid];
		delete studyPaused[uid];
		/** 浏览器没了，课程页自然也没了：三个目录要立刻变灰 */
		markCourseReady(uid, false);
		if (studyStatus[uid] && studyStatus[uid].state !== 'idle') {
			setStatus(uid, { state: 'idle', message: '浏览器已关闭' });
		}
		return;
	}

	if (proc.status === 'launched') {
		const browser = findBrowser(uid);
		if (!browser) return;

		/** 启动/导航之后重新问一次：用户可能自己点进了某门课 */
		refreshCourseReady(uid).catch(() => {});

		triggerStudy(uid, '浏览器就绪');
	}
}

/** 登录脚本跑完：如果启动事件没触发到（例如方案是启动后才启用的），这里补一次 */
function handleAutomationDone(uid: string): void {
	handleProcessStatus(uid);
}
