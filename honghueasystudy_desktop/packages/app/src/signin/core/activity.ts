import { API } from './api';
import { chaoxingAppUserAgent, cxGet, cxPost, sleep } from './http';
import type { ChaoxingCookies, Course, SigninActivity, SigninType } from './types';

export const TOO_FREQUENT = 'TooFrequent';

/**
 * 查询单个课程的全部有效签到活动
 *
 * 同一门课程同一时刻可能有多个有效活动（例如教师重复发起），全部返回；
 * 「请求过于频繁」由服务端返回 data=null，统一交给调用方处理。
 */
export async function getActivities(
	cookies: ChaoxingCookies,
	course: Course
): Promise<SigninActivity[] | typeof TOO_FREQUENT> {
	const result = await cxGet(API.ACTIVE_LIST, cookies, {
		fid: 0,
		courseId: course.courseId,
		classId: course.classId,
		_: Date.now()
	});

	let parsed: any;
	try {
		parsed = JSON.parse(result.data);
	} catch {
		throw new Error('签到活动接口返回异常');
	}

	// 请求过于频繁时服务端返回 data=null
	if (parsed.data === null || parsed.data === undefined) return TOO_FREQUENT;

	const activeList: any[] = parsed.data.activeList || [];
	const rawExt = parsed.data.ext;
	const ext = rawExt === undefined || rawExt === null ? '' : typeof rawExt === 'string' ? rawExt : JSON.stringify(rawExt);
	const activities: SigninActivity[] = [];
	const seen = new Set<string>();
	for (const item of activeList) {
		const otherId = Number(item.otherId);
		if (!Number.isFinite(otherId) || otherId < 0 || otherId > 5) continue;
		if (item.status !== 1) continue;
		// 开始超过两小时的活动视为无效
		if (item.startTime && (Date.now() - Number(item.startTime)) / 1000 >= 7200) continue;

		const activeId = String(item.id || item.activeId || '');
		if (!activeId || seen.has(activeId)) continue;
		seen.add(activeId);
		activities.push({
			activeId,
			name: item.nameOne || item.name || '签到活动',
			courseId: course.courseId,
			classId: course.classId,
			otherId,
			ext
		});
	}
	return activities;
}

/**
 * 逐个课程检测全部签到活动
 *
 * 按 5 个课程一组并发，汇总所有课程的有效活动（按 activeId 去重）。
 * 部分课程请求过频时，只要其它课程检测到活动就先返回活动；
 * 一个都没检测到且出现过过频才返回 TOO_FREQUENT。
 */
export async function traverseCourseActivities(
	cookies: ChaoxingCookies,
	courses: Course[]
): Promise<SigninActivity[] | typeof TOO_FREQUENT> {
	if (courses.length === 0) return [];

	const collected: SigninActivity[] = [];
	const seen = new Set<string>();
	let tooFrequent = false;
	const BATCH_SIZE = 5;

	for (let i = 0; i < courses.length; i += BATCH_SIZE) {
		const batch = courses.slice(i, i + BATCH_SIZE);
		const results = await Promise.allSettled(batch.map((course) => getActivities(cookies, course)));
		for (const item of results) {
			if (item.status === 'rejected') {
				// 单课程解析失败不影响其它课程
				continue;
			}
			const value = item.value;
			if (value === TOO_FREQUENT) {
				tooFrequent = true;
				continue;
			}
			for (const activity of value) {
				if (seen.has(activity.activeId)) continue;
				seen.add(activity.activeId);
				collected.push(activity);
			}
		}
	}

	if (collected.length) return collected;
	if (tooFrequent) return TOO_FREQUENT;
	return [];
}

/** 兼容旧调用：只返回检测到的第一个有效活动 */
export async function traverseCourseActivity(
	cookies: ChaoxingCookies,
	courses: Course[]
): Promise<SigninActivity | typeof TOO_FREQUENT | null> {
	const result = await traverseCourseActivities(cookies, courses);
	if (result === TOO_FREQUENT) return result;
	return result[0] || null;
}

/** 获取签到活动的详细信息（类型、是否拍照等） */
export async function getPPTActiveInfo(cookies: ChaoxingCookies, activeId: string): Promise<any | null> {
	const result = await cxGet(API.PPT_ACTIVE_INFO, cookies, { activeId }, {
		'User-Agent': chaoxingAppUserAgent(cookies)
	});
	try {
		const parsed = JSON.parse(result.data);
		return parsed.data || null;
	} catch {
		return null;
	}
}

function preSignQuery(cookies: ChaoxingCookies, activity: SigninActivity): string {
	return new URLSearchParams({
		courseId: activity.courseId || '',
		classId: activity.classId || '',
		activePrimaryId: activity.activeId,
		general: '1',
		sys: '1',
		ls: '1',
		appType: '15',
		uid: cookies._uid || '',
		isTeacherViewOpen: '0'
	}).toString();
}

/** 预签到页面地址（提交签到时作为 Referer） */
export function buildPreSignUrl(cookies: ChaoxingCookies, activity: SigninActivity): string {
	return `${API.PRE_SIGN}?${preSignQuery(cookies, activity)}`;
}

/** 活动列表里的 ext 缺失时（例如 IM 消息构造的活动）重新拉一次活动列表补齐 */
async function resolveActivityExt(cookies: ChaoxingCookies, activity: SigninActivity): Promise<string> {
	if (activity.ext) return activity.ext;
	if (!activity.courseId || !activity.classId) return '';
	try {
		const list = await getActivities(cookies, { courseId: activity.courseId, classId: activity.classId });
		if (list === TOO_FREQUENT) return '';
		const found = list.find((item) => item.activeId === activity.activeId);
		if (found?.ext) {
			activity.ext = found.ext;
			return found.ext;
		}
	} catch {
		/* 拉取失败时按空 ext 继续 */
	}
	return '';
}

/** 新版预签到：POST 到 data-xxt（Host 仍为 mobilelearn），失败回退旧域名 */
async function requestNewPreSign(cookies: ChaoxingCookies, activity: SigninActivity) {
	const query = preSignQuery(cookies, activity);
	const ext = await resolveActivityExt(cookies, activity);
	// 表单编码必须转义：ext 是 JSON 串，包含 { } " : 等字符
	const body = `ext=${encodeURIComponent(ext)}`;
	const appHeaders = {
		'X-Requested-With': 'XMLHttpRequest',
		'User-Agent': chaoxingAppUserAgent(cookies)
	};
	try {
		const result = await cxPost(`${API.PRE_SIGN_DATA}?${query}`, cookies, body, appHeaders);
		if (result.status !== 404) return result;
	} catch {
		/* 域名不可达时回退旧入口 */
	}
	return cxPost(`${API.PRE_SIGN}?${query}`, cookies, body, appHeaders);
}

/** 预签到：向服务端登记本次签到（课程签到） */
export async function preSign(cookies: ChaoxingCookies, activity: SigninActivity): Promise<void> {
	const response = await requestNewPreSign(cookies, activity);
	if (response.status === 403) {
		throw new Error('[预签]登录凭证已失效(403)');
	}
	if (response.status >= 400) {
		throw new Error(`[预签]请求失败(${response.status})`);
	}
	const preSignBody = String(response.data || '');
	// 失败时服务端返回整页 HTML，提取纯文本便于定位（成功页不会命中这些文案）
	const preSignText = preSignBody
		.replace(/<script[\s\S]*?<\/script>/gi, ' ')
		.replace(/<style[\s\S]*?<\/style>/gi, ' ')
		.replace(/<[^>]+>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	if (preSignText.includes('校验失败') || preSignText.includes('未查询到活动数据')) {
		throw new Error(`[预签]${preSignText.slice(0, 200)}`);
	}

	// 再请求 analysis/analysis2 完成登记，失败不影响后续签到
	const appHeaders = { 'User-Agent': chaoxingAppUserAgent(cookies) };
	try {
		const analysisResult = await cxGet(
			API.ANALYSIS,
			cookies,
			{
				vs: 1,
				DB_STRATEGY: 'RANDOM',
				aid: activity.activeId
			},
			appHeaders
		);
		let code = '';
		const matched = analysisResult.data.match(/code='\+'([a-f0-9]+)'/);
		if (matched) {
			code = matched[1];
		} else {
			const start = analysisResult.data.indexOf("code='+'");
			if (start >= 0) {
				code = analysisResult.data.substring(start + 8);
				const end = code.indexOf("'");
				code = code.substring(0, end >= 0 ? end : code.length);
			}
		}

		await cxGet(API.ANALYSIS2, cookies, { DB_STRATEGY: 'RANDOM', code }, appHeaders);
	} catch {
		/* empty */
	}

	await sleep(500);
}

/** 预签到：无课程的群聊签到 */
export async function preSign2(
	cookies: ChaoxingCookies,
	args: { activeId: string; chatId: string; tuid: string }
): Promise<string> {
	const result = await cxGet(API.CHAT_PRE_SIGN, cookies, {
		activeId: args.activeId,
		code: '',
		uid: cookies._uid,
		courseId: 'null',
		classId: 0,
		general: 0,
		chatId: args.chatId,
		appType: 0,
		tid: args.tuid,
		atype: 'null',
		sys: 0
	});
	return result.data;
}

/** 解析签到类型的中文名称 */
export function getSignTypeName(info: any): string {
	switch (Number(info?.otherId)) {
		case 0:
			return Number(info?.ifphoto) === 1 ? '拍照签到' : '普通签到';
		case 2:
			return '二维码签到';
		case 3:
			return '手势签到';
		case 4:
			return '位置签到';
		case 5:
			return '签到码签到';
		default:
			return '未知签到';
	}
}

/** 由群聊预签页面推测签到类型 */
export function speculateType(pageHtml: string): SigninType {
	if (pageHtml.indexOf('拍照') >= 0) return 'photo';
	if (pageHtml.indexOf('位置') >= 0) return 'location';
	if (pageHtml.indexOf('二维码') >= 0) return 'qr';
	return 'general';
}

/** 活动类型 -> 签到类型 */
export function activityToSignType(activity: SigninActivity, info?: any): SigninType {
	const otherId = Number(info?.otherId ?? activity.otherId);
	if (otherId === 2) return 'qr';
	if (otherId === 3) return 'gesture';
	if (otherId === 4) return 'location';
	if (otherId === 5) return 'code';
	if (Number(info?.ifphoto ?? activity.ifphoto) === 1) return 'photo';
	return 'general';
}
