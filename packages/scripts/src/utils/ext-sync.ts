/**
 * 扩展 ⇄ 桌面端 实时同步通道（`/hh-ext-sync`）
 *
 * 背景：原来只有 `/hh-automation-state` 一条报文，语义被写死成「页面流光开关」，
 * 业务信息（比如「这门课任务点全刷完了」）无处可放，桌面端只能靠轮询目录图标、
 * 等安静时长去猜「脚本到底做完没有」。
 *
 * 现在拆成一条独立的实时同步通道，报文按 `event` 分类型：
 *   state           运行状态（active/心跳），用于流光与「脚本已停」判断
 *   course-finished 一门课的任务点全部完成，带课程名/地址，桌面端可立即收工换课
 * 后续要同步别的东西，直接加 event 即可，不用再新开接口。
 *
 * 桌面端由 Playwright 路由 `/hh-ext-sync` 直接应答，请求不会真的发到网课服务器。
 * 纯扩展环境没有这条路由：第一次收到 404 / 非桥接响应就永久关闭通道，
 * 避免刷课期间每 20 秒向平台多发一次无意义请求。
 */

/** 每个页面上下文一个随机会话；不同标签、不同任务可以同时常显，互不覆盖。 */
const SESSION_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);
const HEARTBEAT_MS = 20_000;

/** 同步通道的固定路径，改这里就两端一起改 */
export const EXT_SYNC_ENDPOINT = '/hh-ext-sync';

/** 事件名常量，避免两端手写字符串对不上 */
export const EXT_SYNC_EVENTS = {
	/** 运行状态：active 为 true 表示脚本正在跑，false 表示已结束 */
	STATE: 'state',
	/** 一门课的任务点全部完成（脚本自己确认过，不是猜的） */
	COURSE_FINISHED: 'course-finished'
} as const;

export type ExtSyncEventName = (typeof EXT_SYNC_EVENTS)[keyof typeof EXT_SYNC_EVENTS] | (string & {});

/** 旧通道名：老版本桌面端只认这个，仅用于运行状态的兜底 */
const LEGACY_STATE_ENDPOINT = '/hh-automation-state';

const runningLabels = new Set<string>();
let heartbeat: ReturnType<typeof setInterval> | undefined;
let supported = true;
/** 新通道被判定不可用（老桌面端）时置位：之后状态报文直接走旧通道，不再每次都试一遍 404 */
let legacyOnly = false;

function stopHeartbeat() {
	if (heartbeat) clearInterval(heartbeat);
	heartbeat = undefined;
}

function disableBridge() {
	supported = false;
	stopHeartbeat();
}

/** 通道是否还可用（桌面端关掉 / 纯扩展环境时为 false） */
export function isExtSyncSupported() {
	return supported;
}

/** 发一次请求；只有「真的被桌面端桥接应答」才算成功，其它都算这条通道不可用 */
async function sendTo(endpoint: string, payload: Record<string, unknown>, keepalive: boolean) {
	const res = await fetch(endpoint, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ channel: EXT_SYNC_ENDPOINT, at: Date.now(), ...payload }),
		cache: 'no-store',
		keepalive
	});
	const data = (await res.json()) as { environment?: string };
	if (!res.ok || data.environment !== 'playwright') {
		throw new Error(`status=${res.status} env=${data.environment}`);
	}
}

/**
 * 发送一条同步报文。
 *
 * 两处兜底，都是为了「换了通道不能让老用户直接哑掉」：
 *   1. 新通道不可用时，运行状态（state）退回旧通道 `/hh-automation-state`
 *      —— 老桌面端只认这个，退回去至少流光和「脚本已停」还能用；
 *      业务事件没有旧通道可退（老端会把事件报文当成「脚本已停」），直接放弃，
 *      桌面端仍有目录轮询兜底。
 *   2. 所有通道都失败才关闭桥接，避免每 20 秒往平台多发一次无意义请求。
 *
 * 失败一律静默降级：同步只是辅助，不能因为桌面端没开就影响刷课本身。
 */
async function post(payload: Record<string, unknown>, keepalive = false) {
	if (!supported) return false;

	const endpoints: string[] = [];
	if (!legacyOnly) endpoints.push(EXT_SYNC_ENDPOINT);
	/** 只有运行状态有旧通道可退 */
	if (payload.event === EXT_SYNC_EVENTS.STATE) endpoints.push(LEGACY_STATE_ENDPOINT);

	/**
	 * 这条报文没有任何可用通道（老桌面端 + 业务事件）：静默放弃。
	 *
	 * 不能在这里关桥接 —— 桥接还负责运行状态，一关连流光和「脚本已停」都没了。
	 */
	if (endpoints.length === 0) return false;

	let lastError = '';
	for (const endpoint of endpoints) {
		try {
			await sendTo(endpoint, payload, keepalive);
			if (endpoint !== EXT_SYNC_ENDPOINT) legacyOnly = true;
			return true;
		} catch (e) {
			lastError = `${endpoint}: ${(e as Error)?.message || e}`;
		}
	}

	/**
	 * 只有「运行状态」发不出去才算通道坏了
	 *
	 * 状态是心跳和桥梁健康探测，失败说明桌面端没开 / 路由没了，可以关掉通道止损；
	 * 业务事件失败只影响这一次事件（桌面端还有轮询兜底），不能因此把状态通道一起关掉。
	 */
	if (payload.event !== EXT_SYNC_EVENTS.STATE) {
		console.warn(`[鸿鹄] 事件同步失败（不影响运行状态）：${lastError || '无可用通道'}`);
		return false;
	}

	console.warn(`[鸿鹄] 同步通道关闭：${lastError || '未知原因'}`);
	disableBridge();
	return false;
}

function reportState(label: string, active: boolean, keepalive = false) {
	return post(
		{
			event: EXT_SYNC_EVENTS.STATE,
			source: `${SESSION_ID}:${label}`,
			label,
			active
		},
		keepalive
	);
}

function reportAll(active: boolean, keepalive = false) {
	for (const label of runningLabels) void reportState(label, active, keepalive);
}

/**
 * 上报某类自动任务的运行状态。
 *
 * 相同 label 重复开启是幂等的；不同 label 独立计数，例如「课程学习」里嵌入
 * 「章节测试」时，答题结束不会把仍在运行的课程学习状态一起关掉。
 */
export function setExtensionAutomation(active: boolean, label = '扩展自动任务') {
	if (active) {
		if (runningLabels.has(label)) return;
		runningLabels.add(label);
		void reportState(label, true);
		if (supported && !heartbeat) {
			heartbeat = setInterval(() => reportAll(true), HEARTBEAT_MS);
		}
		return;
	}

	if (!runningLabels.delete(label)) return;
	void reportState(label, false);
	if (runningLabels.size === 0) stopHeartbeat();
}

/**
 * 实时同步一条业务事件给桌面端（不等结果、失败静默）。
 *
 * @example
 * emitExtensionEvent('course-finished', { course: '大学英语', url: location.href });
 */
export function emitExtensionEvent(event: ExtSyncEventName, data: Record<string, unknown> = {}) {
	/** 不返回 Promise：调用方都是「发完就走」，避免没人接的 rejection */
	void post({ event, source: SESSION_ID, data });
}

/** 页面跳转/关闭来不及走 finally 时，主动清理；即使丢失，桌面端心跳租约也会兜底回收。 */
window.addEventListener('pagehide', () => reportAll(false, true));
