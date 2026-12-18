import { Instance as Chalk } from 'chalk';
import { LoggerCore } from '../logger.core';
import path, { basename } from 'path';
import fs from 'fs';
import {
	chromium,
	BrowserContext,
	Page,
	Frame,
	Route,
	ElementHandle,
	LaunchOptions,
	Response,
	Request
} from 'playwright-core';
import { AppStore } from '../../types';
import { AutomationScripts } from '../scripts/index';
import {
	attachAutomationOverlay,
	getAutomationOverlay,
	isOperatingAction,
	type AutomationOverlay
} from './automation-overlay';
import { Config } from '../scripts/interface';
import { isFieldVisible } from '../scripts/script-values';
import _get from 'lodash/get';
import child_process from 'child_process';
import { getBrowserMajorVersion, getBuiltinExtensionPaths } from '../utils/browser';
import {
	autoStopOverride,
	migrateSpanToDuration,
	normalizeBrowserAutomation,
	type AutoStopOverride,
	type BrowserAutomation
} from '../scripts/plan';

const { bgRedBright, bgBlueBright, bgYellowBright, bgGray } = new Chalk({ level: 2 });

/**
 * 读课程列表前最多等启动时的登录脚本多久
 *
 * 登录脚本要处理滑块 / 短信验证码，慢的时候确实要几分钟。
 * 超时后也不能硬读：那时平台还停在首页，抽到的全是推荐卡片。
 */
const AUTOMATION_READY_TIMEOUT = 5 * 60 * 1000;

/** 继续教育的「我的课程」页：培训计划列表（课程挂载在计划下，这里不是课程列表） */
const CHINAHRT_PLAN_URL = 'https://gp.chinahrt.com/index.html#/v_trainplan_list';

/** 读课程列表的入参：继续教育必须先选计划，再按计划读课程 */
type CourseListOptions = { refresh?: boolean; planId?: string; platformId?: string };

/**
 * 页面结构摘要（逐个 frame 执行）
 *
 * 超星这类平台把课程/作业放在跨域 iframe 里：只取主文档只能拿到一层壳，
 * 题目节点（`mark_name` / `TiMu` / `num_option`）一个都进不来 —— issue #17
 * 的导出就是这样白跑一趟。Playwright 读 frame 走 CDP，不受同源限制，
 * 所以主文档和每个子 frame 各跑一次，分别落盘。
 *
 * 回调会被序列化到页面上下文执行，**必须自包含**；体积上限靠 `limits` 传入。
 */
const collectDomSummary = (limits: { containers: number; links: number; textBlocks: number; fields: number }) => {
	const flat = (el: Element) => (el.textContent || '').replace(/\s+/g, ' ').trim();

	const groups = new Map<string, Element[]>();
	const all = Array.from(document.querySelectorAll('body *')).slice(0, 3000);
	for (const el of all) {
		const cls = String(el.className || '').trim();
		if (!cls || cls.length > 140) continue;
		const key = el.tagName.toLowerCase() + '|' + cls;
		const list = groups.get(key);
		if (!list) {
			groups.set(key, [el]);
		} else if (list.length < 40) {
			list.push(el);
		}
	}

	const containers = Array.from(groups.entries())
		.filter(([, list]) => list.length >= 2)
		.sort((a, b) => b[1].length - a[1].length)
		.slice(0, limits.containers)
		.map(([key, list]) => ({
			key,
			count: list.length,
			text: flat(list[0]).slice(0, 160),
			html: (list[0].outerHTML || '').replace(/\s+/g, ' ').slice(0, 500)
		}));

	/** 链接：判断「课程/作业入口在哪」最直接 */
	const links = Array.from(document.querySelectorAll('a[href]'))
		.slice(0, limits.links * 2)
		.map((a) => ({
			text: flat(a).slice(0, 60),
			href: (a as HTMLAnchorElement).href,
			title: a.getAttribute('title') || '',
			cls: String(a.className || '').slice(0, 80)
		}))
		.filter((item) => item.text || item.title)
		.slice(0, limits.links);

	/** 独立的短文本块：课程名/作者名多半在这里，配合 class 更容易定选择器 */
	const textBlocks: { tag: string; cls: string; text: string }[] = [];
	for (const el of all) {
		if (textBlocks.length >= limits.textBlocks) break;
		if (el.children.length > 0) continue;
		const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
		if (text.length < 2 || text.length > 60) continue;
		textBlocks.push({
			tag: el.tagName.toLowerCase(),
			cls: String(el.className || '').slice(0, 80),
			text
		});
	}

	const fields = Array.from(document.querySelectorAll('input, textarea, select, button'))
		.slice(0, limits.fields)
		.map((el) => ({
			tag: el.tagName.toLowerCase(),
			type: el.getAttribute('type') || '',
			name: el.getAttribute('name') || '',
			placeholder: el.getAttribute('placeholder') || '',
			text: flat(el).slice(0, 40),
			cls: String(el.className || '').slice(0, 60)
		}));

	/**
	 * 图片清单
	 *
	 * 公式题排查的核心线索：到底是 `<img>`、`data-src` 懒加载，还是 CSS 背景图。
	 * `src` 与 `currentSrc` 都留，前者是原始地址（可能是空/data:），后者是实际加载的。
	 */
	const images = Array.from(document.querySelectorAll('img'))
		.slice(0, 60)
		.map((img) => ({
			src: img.getAttribute('src') || '',
			currentSrc: img.currentSrc || '',
			dataSrc: img.getAttribute('data-src') || '',
			cls: String(img.className || '').slice(0, 80),
			w: img.naturalWidth || img.width || 0,
			h: img.naturalHeight || img.height || 0,
			alt: img.getAttribute('alt') || ''
		}))
		.filter((item) => item.src || item.currentSrc || item.dataSrc);

	/**
	 * 公式形态
	 *
	 * 超星/智慧树的公式可能是 MathJax（`mjx-container`）、原生 MathML（`math`）、
	 * 服务端渲染的图片（`img.tex_img` 或带 latex 的 img）—— 三种处理方式完全不同，
	 * 这里直接给出命中数量与首个样本，省得靠猜。
	 */
	const formulaSelectors = [
		'math',
		'mjx-container',
		'.MathJax',
		'.MathJax_Display',
		'.MJXc-display',
		'img.tex_img',
		'img[tex]',
		'img[src*="latex"]',
		'.mathml',
		'.tex'
	];
	const formulas = formulaSelectors
		.map((sel) => {
			const list = document.querySelectorAll(sel);
			return {
				sel,
				count: list.length,
				sample: list.length && list[0] ? (list[0].outerHTML || '').replace(/\s+/g, ' ').slice(0, 300) : ''
			};
		})
		.filter((item) => item.count > 0);

	/** CSS 背景图：有些平台把选项图放在 `background-image` 上，只扫 `<img>` 会一张都收不到 */
	const backgroundImages: { tag: string; cls: string; image: string }[] = [];
	for (const el of all.slice(0, 1500)) {
		if (backgroundImages.length >= 20) break;
		let bg = '';
		try {
			bg = getComputedStyle(el).backgroundImage || '';
		} catch {
			continue;
		}
		if (!bg || bg === 'none' || bg.indexOf('url(') === -1) continue;
		backgroundImages.push({
			tag: el.tagName.toLowerCase(),
			cls: String(el.className || '').slice(0, 80),
			image: bg.slice(0, 300)
		});
	}

	/**
	 * 存储键名
	 *
	 * 必须把取 storage 对象本身也包进 try：about:blank、沙箱 iframe、chrome:// 页面上
	 * 读 localStorage 会直接抛 SecurityError，把整个摘要打挂（实测踩过）。
	 */
	const storageKeys = (getter: () => Storage) => {
		try {
			return Object.keys(getter()).slice(0, 60);
		} catch {
			return [];
		}
	};

	const cookieNames = () => {
		try {
			return document.cookie
				.split(';')
				.map((item) => item.split('=')[0].trim())
				.filter(Boolean);
		} catch {
			return [];
		}
	};

	return {
		href: location.href,
		title: document.title,
		readyState: document.readyState,
		viewport: { width: window.innerWidth, height: window.innerHeight },
		documentSize: {
			width: document.documentElement.scrollWidth,
			height: document.documentElement.scrollHeight
		},
		counts: {
			elements: document.querySelectorAll('*').length,
			links: document.querySelectorAll('a[href]').length,
			iframes: document.querySelectorAll('iframe').length,
			images: document.querySelectorAll('img').length
		},
		containers,
		links,
		textBlocks,
		fields,
		images,
		formulas,
		backgroundImages,
		storage: {
			local: storageKeys(() => localStorage),
			session: storageKeys(() => sessionStorage),
			/** 只留名字，不落 cookie 值 */
			cookies: cookieNames()
		},
		iframes: Array.from(document.querySelectorAll('iframe'))
			.map((item: HTMLIFrameElement) => item.src)
			.slice(0, 20)
	};
};

/**
 * 读课程时允许在登录页上等待多久
 *
 * 登录脚本「结束」不等于「登录成功」：脚本内部的异常都被吞掉转成 `script-error`，
 * 而智慧树登录成功后还要在 login → passport → www 之间连续跳转。
 * 自动刷课 / 手机端往往就在这一刻来读课程，太早抽取只能拿到空列表。
 * 这里给它一个有限窗口；窗口用完仍未登录就返回明确原因，
 * 避免把「登录还没完成」误报成「没找到课程」。
 * 15 秒与渲染端 3 次重试（间隔 8 秒）配合，失败反馈不会被拖得过慢。
 */
const LOGIN_LANDING_TIMEOUT = 15 * 1000;

/**
 * 脚本日志前缀
 *
 * 必须与 `packages/scripts/src/projects/background.ts` 的
 * `CONSOLE_BRIDGE_PREFIX` 完全一致：脚本的 `$console` 只写扩展内部数组，
 * 桌面端读不到，所以它额外用这个前缀打一遍页面 console，这里再捞出来。
 */
const SCRIPT_LOG_PREFIX = '[鸿鹄]';

/** 已挂过 console 监听的页面（重复挂会重复输出同一行） */
const consoleWatchedPages = new WeakSet<Page>();

/**
 * 把脚本日志从页面 console 转到 worker 的 stdout
 *
 * 目的：远程控制要看得到「正在学习 / 已提交答案 / 章节测试已完成」这些节点。
 * 这些文本同时也是渲染进程推断任务进度（已作答 / 已完成）的唯一素材，
 * 缺了它们进度数字永远是 0。
 *
 * 只转发带前缀的行：网课页面的第三方 console 输出量极大，全量转发会把
 * 日志数组冲爆，也会让远程端看不清真正有用的信息。
 */
function watchScriptConsole(page: Page) {
	if (consoleWatchedPages.has(page)) return;
	consoleWatchedPages.add(page);

	page.on('console', (message) => {
		try {
			const text = message.text();
			if (!text.startsWith(SCRIPT_LOG_PREFIX)) return;
			/** 其他扩展脚本即使没有显式生命周期接入，发生自动学习日志时也会亮一次。 */
			getAutomationOverlay(page.context())?.pulse();
			const line = text.slice(SCRIPT_LOG_PREFIX.length).trim();
			if (line) console.log(line);
		} catch {
			// 页面已销毁时 text() 可能抛错，忽略这一行即可
		}
	});
}

type AS = { name: string; configs: Record<string, Config> };

type BrowserInfo = { name: string; notes: string; tags: { color: string; name: string }[] };

type BrowserConfig = {
	/** 是否启用弹窗 */
	enable_dialog?: boolean;
};

/**
 * 单个页面的前台状态采样结果
 *
 * known=false 表示这次没取到（页面正在跳转/已销毁），不能当作「不可见」，
 * 否则一个正在加载的页面会把「当前页」挤到别的标签上。
 */
interface PageState {
	page: Page;
	url: string;
	title: string;
	visible: boolean;
	focused: boolean;
	known: boolean;
	/** 本次采样中第一次出现（用户刚开的标签，几乎一定在前台） */
	fresh: boolean;
	/** 最近一次被观测到持有焦点的时间 */
	focusedAt: number;
	/** 最近一次被观测到可见的时间 */
	visibleAt: number;
}

/** 页面内视频的播放状态（远程台用来区分「正常播放」和「真的卡住」） */
export interface MediaState {
	playing: boolean;
	/** 当前播放位置（秒） */
	currentTime: number;
	/** 总时长（秒），直播/未知为 0 */
	duration: number;
}

/**
 * 课程内部的三个目录
 *
 * 超星（以及同构的 mooc2 站点）把课程内容拆成三套互不相通的列表，
 * 各自有独立的 iframe 和鉴权参数（`enc` 每个目录都不一样、由服务端在点击时算出），
 * 所以只能「点菜单 → 读 iframe」，不能自己拼 URL。
 */
export type CatalogKind = 'chapter' | 'work' | 'exam';

/** 目录里的一个条目：一个章节 / 一份作业 / 一场考试 */
export interface CatalogItem {
	/** 平台侧 id：chapterId / workId / examId */
	id: string;
	title: string;
	/** 章节编号（1.2.3），作业与考试为空 */
	no: string;
	/** 章节层级（编号段数），作业与考试恒为 0 */
	depth: number;
	/**
	 * 归一化状态
	 *
	 * `locked` 是超星「闯关模式」的产物：前面的任务点没做完，后面的章节连 onclick 都没有，
	 * 点也点不进去 —— 自动刷课必须跳过它们，不能当普通「待完成」重试。
	 */
	status: 'done' | 'todo' | 'locked' | 'unknown';
	/** 平台原文状态（已完成 / 待完成 / 待做 …） */
	state: string;
	/** 补充说明：`2 个任务点未完成` / `完成49%任务点可参加考试` / `剩余…` */
	hint: string;
	/** 是否可进入（有没有 onclick / href） */
	clickable: boolean;
	/** 原始 onclick 文本，进入时复用，省得再解析一遍 */
	onclick: string;
	/**
	 * 所属「章」的标题，例如 `1 必修部分` / `2 选修部分`；作业与考试为空。
	 *
	 * 超星同一门课里可以既有必修又有选修，**目录顺序并不保证必修在前**，
	 * 而平台自带的「下一节」只认 DOM 顺序 —— 这是「必修还剩一堆却去刷选修」的根源。
	 */
	group?: string;
	/** 目录里的原始序号，用于同组内保持平台给的先后（闯关模式下不能乱） */
	order?: number;
	/**
	 * 是不是「当前正在学的这一节」
	 *
	 * 用户可能在目录里手动点了某一节，这时自动刷课不应该再把他拽回第一节 ——
	 * 「每次开始刷课都从第一节开始」就是没认这个标记造成的。
	 */
	active?: boolean;
}

/** 一个目录的读取结果 */
export interface CourseCatalog {
	kind: CatalogKind;
	/** 目录名：章节 / 作业 / 考试 */
	title: string;
	url: string;
	items: CatalogItem[];
	/** 进度摘要，例如 `4/329 任务点`、`0/0`、`1 份作业` */
	summary: string;
	/** 列表是否为空 */
	empty: boolean;
	/** 给用户看的一句话（空态、全部锁定等） */
	message: string;
}

/**
 * 继续教育页面内的接口读取函数
 *
 * 这些函数会被 Playwright 序列化后送进页面执行，所以：
 * 1. 不能引用模块作用域的任何变量（包括常量）；
 * 2. 不能用 `async/await` —— tsc target 是 es2016，会被降级成 `__awaiter` / `__generator`，
 *    页面里没有这些 helper，evaluate 会抛错并被 catch 吞掉，表现就是「读到 0 条」。
 * 一律用 Promise 链。
 */
export function fetchChinahrtPlansInPage(): Promise<
	{ id: string; name: string; platformId: string; finished: boolean }[]
> {
	const clean = (value: any) =>
		String(value == null ? '' : value)
			.replace(/\s+/g, ' ')
			.trim();
	let token = '';
	try {
		token = sessionStorage.getItem('jwtToken') || '';
	} catch (e) {
		token = '';
	}
	const headers: { [key: string]: string } = token ? { hrttoken: token } : {};
	const getJson = (url: string) =>
		fetch(url, { credentials: 'include', headers: headers })
			.then((response) => response.json())
			.catch(() => null);
	const parse = (res: any): { id: string; name: string; platformId: string; finished: boolean }[] => {
		const data = res && res.data;
		const raw = data && (data.listData || data.list || (Array.isArray(data) ? data : []));
		if (!Array.isArray(raw)) return [];
		const result: { id: string; name: string; platformId: string; finished: boolean }[] = [];
		for (const item of raw) {
			const id = clean(item && (item.id || item.trainplanId || item.planId));
			if (!id) continue;
			const name =
				clean(item && (item.planName || item.trainplanName || item.name || item.title || item.projectName)) ||
				'未命名计划';
			let platformId = clean(item && (item.platform_id || item.platformId));
			if (!platformId) {
				try {
					platformId = clean(sessionStorage.getItem('platformId'));
				} catch (e) {
					platformId = '';
				}
			}
			result.push({ id: id, name: name, platformId: platformId, finished: false });
		}
		return result;
	};

	return Promise.all([
		getJson('/gp6/lms/stu/trainplan/list?isFinish=0&t=' + Date.now()),
		getJson('/gp6/lms/stu/trainplan/list?isFinish=1&t=' + Date.now())
	])
		.then((results) => {
			const merged: { id: string; name: string; platformId: string; finished: boolean }[] = [];
			const seen: { [key: string]: boolean } = {};
			(results || []).forEach((res: any, index: number) => {
				for (const item of parse(res)) {
					if (seen[item.id]) continue;
					seen[item.id] = true;
					item.finished = index === 1;
					merged.push(item);
				}
			});
			return merged;
		})
		.catch(() => []);
}

/**
 * 按培训计划分页读完整课程列表
 *
 * 列表接口是服务端分页（`curPage` / `pageSize`），DOM 上只渲染当前页。
 * 用 pageSize=20 逐页拉，直到短页或累计数量达到 total，避免第 2 页之后的课永远读不到。
 * 返回的地址是课程详情 hash 直链，`enterCourse` 直接打开，不再依赖页面上的临时标记。
 */
export function fetchChinahrtCoursesInPage(arg: { trainplanId: string; platformId: string }): Promise<{
	items: { id: string; name: string; url: string; label?: string }[];
	total: number;
}> {
	const clean = (value: any) =>
		String(value == null ? '' : value)
			.replace(/\s+/g, ' ')
			.trim();
	const trainplanId = clean(arg && arg.trainplanId);
	let platformId = clean(arg && arg.platformId);
	if (!platformId) {
		try {
			platformId = clean(sessionStorage.getItem('platformId'));
		} catch (e) {
			platformId = '';
		}
	}
	let token = '';
	try {
		token = sessionStorage.getItem('jwtToken') || '';
	} catch (e) {
		token = '';
	}
	const headers: { [key: string]: string } = token ? { hrttoken: token } : {};
	const items: { id: string; name: string; url: string; label?: string }[] = [];
	const seen: { [key: string]: boolean } = {};
	const pageSize = 20;

	const readPage = (curPage: number): Promise<void> => {
		if (!trainplanId || curPage > 50) return Promise.resolve();
		const qs = new URLSearchParams({
			trainplanId: trainplanId,
			platformId: platformId,
			curPage: String(curPage),
			pageSize: String(pageSize),
			selectCourseClassId: '',
			classType: '',
			learnFinish: '',
			sortField: '1',
			sortType: 'DESC',
			t: String(Date.now())
		});
		return fetch('/gp6/lms/stu/trainplanCourseHandle/selected_course?' + qs.toString(), {
			credentials: 'include',
			headers: headers
		})
			.then((response) => response.json())
			.then((res: any) => {
				const data = (res && res.data) || {};
				const raw = data.courseStudyList || data.list || [];
				const list = Array.isArray(raw) ? raw : [];
				const total = Number(data.totalCount || data.total || data.count || data.totalSize || 0);
				for (const course of list) {
					const courseId = clean(course && (course.courseId || course.id));
					const name = clean(course && (course.courseName || course.name || course.title));
					if (!courseId || !name || seen[courseId]) continue;
					seen[courseId] = true;
					const hash = new URLSearchParams({
						courseId: courseId,
						trainplanId: trainplanId,
						platformId: platformId,
						fromPage: 'selected'
					});
					const label = clean(course && (course.courseTypeName || course.typeName));
					const item: { id: string; name: string; url: string; label?: string } = {
						id: courseId,
						name: name,
						url: location.origin + location.pathname + '#/v_courseDetails?' + hash.toString()
					};
					if (label) item.label = label;
					else if (course && course.ifLive) item.label = '直播课';
					items.push(item);
				}
				const enough = total > 0 ? items.length >= total : list.length < pageSize;
				if (!list.length || enough) return;
				return readPage(curPage + 1);
			})
			.catch(() => undefined);
	};

	return readPage(1).then(() => ({ items: items, total: items.length }));
}

/**
 * 在选课列表里按课程名定位卡片（页面内执行，同步实现）
 *
 * 进课必须走「真实点击卡片」：平台详情页靠卡片上的 `goCourseDetail()` 打开，
 * 直接拼地址开新标签会被路由守卫弹回列表。这里只负责找到卡片并滚进可视区，
 * 真正的鼠标点击交给 Playwright（`locator.click`）。
 *
 * 分页时当前页只有一页课程，找不到就由外层点「下一页」再找。
 */
export function locateChinahrtCardInPage(arg: { name: string }): { index: number; name: string } | null {
	const clean = (value: any) =>
		String(value == null ? '' : value)
			.replace(/\s+/g, ' ')
			.trim();
	const norm = (value: any) => clean(value).replace(/[\s\u3000]+/g, '').toLowerCase();
	const want = norm(arg && arg.name);
	if (!want) return null;

	const cards = Array.prototype.slice.call(document.querySelectorAll('.course-list li')) as HTMLElement[];
	const exact: { index: number; name: string }[] = [];
	const loose: { index: number; name: string }[] = [];

	for (let i = 0; i < cards.length; i++) {
		const card = cards[i];
		const titleEl = card.querySelector('h3');
		const name = clean(
			(titleEl && (titleEl.textContent || titleEl.getAttribute('title'))) || ''
		);
		if (!name) continue;
		const n = norm(name);
		if (n === want) exact.push({ index: i, name: name });
		else if (n.indexOf(want) >= 0 || want.indexOf(n) >= 0) loose.push({ index: i, name: name });
	}

	/** 精确同名优先；只有唯一「包含」匹配时才认，避免点进名字相近的另一门课 */
	const hit = exact.length ? exact[0] : loose.length === 1 ? loose[0] : null;
	if (!hit) return null;

	try {
		cards[hit.index].scrollIntoView({ block: 'center' });
	} catch (e) {}

	/** 记下课程名：进课时按名称二次校验，避免列表重排后点错卡片 */
	try {
		cards[hit.index].setAttribute('data-hh-course-name', hit.name);
	} catch (e) {}

	return hit;
}

/** 点列表的「下一页」（页面内执行，同步实现）；没有下一页返回 false */
export function clickChinahrtNextPageInPage(): boolean {
	const isDisabled = (el: Element) => {
		const cls = String((el as HTMLElement).className || '');
		if (/is-disabled|disabled/i.test(cls)) return true;
		if ((el as HTMLButtonElement).disabled) return true;
		return el.getAttribute('aria-disabled') === 'true';
	};

	const nextButtons = Array.prototype.slice.call(
		document.querySelectorAll('.el-pagination .btn-next, .pagination .btn-next, .pager .btn-next, .btn-next')
	) as HTMLElement[];
	for (const el of nextButtons) {
		if (isDisabled(el)) continue;
		if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') continue;
		el.click();
		return true;
	}

	/** 兜底：数字页码里点当前页的下一个 */
	const pager = Array.prototype.slice.call(document.querySelectorAll('.el-pager li, .pager li')) as HTMLElement[];
	const activeIndex = pager.findIndex((el) => /active|current/i.test(String(el.className || '')));
	if (activeIndex >= 0 && activeIndex < pager.length - 1) {
		pager[activeIndex + 1].click();
		return true;
	}
	return false;
}

interface Langs {
	error_when_executable_not_found?: string;
	error_when_browser_version_too_high?: string;
	error_when_browser_launch_failed_too_fast?: string;
	error_when_extension_version_too_low?: string;
	error_when_playwright_selector_timeout?: string;
	webrtc_page_loading_notice?: string;
}

/** 脚本工作线程 */
export class ScriptWorker {
	uid: string = '';
	browser?: BrowserContext;
	logger?: LoggerCore;
	/** 拓展路径 */
	extensionPaths: string[] = [];
	/** 执行的自动化程序列表 */
	automationScripts: AS[] = [];
	/**
	 * 启动时的定时方案快照
	 *
	 * 渲染进程在 init 里带过来，用于「还没有收到实时下发」时给扩展算一份覆盖：
	 * 定时任务期间扩展的定时停止要按桌面方案的时间走，不能按它自己记忆的 stopTimeMinutes。
	 */
	private automationPlan: BrowserAutomation | null = null;
	/** 渲染进程实时下发的覆盖；null 表示明确「当前没有定时任务」 */
	private autoStopOverrideValue: AutoStopOverride | null = null;
	/** 是否收到过实时下发（收到之后不再使用启动快照兜底） */
	private autoStopPushed = false;
	/** 可关闭的浏览器拓展主页 */
	store?: AppStore;
	/** 浏览器中软件设置的名字 */
	browserInfo?: BrowserInfo;
	config?: BrowserConfig;
	/** 上一次判定为「当前页」的页面对象，多个页面同分时沿用，避免来回跳 */
	private lastActivePage?: Page;
	/** 每页的 CDP 会话：用来关掉 Playwright 的焦点模拟（否则 hasFocus 恒为 true） */
	private cdpSessions = new WeakMap<Page, any>();
	/** 已经出现过的页面：用于识别「用户刚打开的新标签」 */
	private seenPages = new WeakSet<Page>();
	/** 焦点冲突（多页同时 focused）是否已记过日志，避免每次轮询刷屏 */
	private focusConflictLogged = false;
	/** 每页最近一次被观测到在前台/可见的时间，用于「浏览器整体失焦」时回退 */
	private pageActivity = new WeakMap<Page, { focusedAt: number; visibleAt: number }>();
	/**
	 * 远程自动化（登录 / 选课）使用的页面
	 *
	 * 优先复用**已经存在的标签**：浏览器如果配了「启动后自动运行自动程序」，
	 * 登录态和课程页早就在某个标签里了，这时再 `newPage()` 得到的是一张
	 * about:blank —— 既抽不到课程，又会在电脑上莫名多出一个空白标签。
	 */
	private automationPage?: Page;
	/**
	 * 进入后的课程页（超星 `…/mycourse/stu?courseid=…`）
	 *
	 * 与 `automationPage` 刻意分开：那个字段是「课程列表页」，被课程页顶掉的话，
	 * 下次读列表会去课程页里找课，一门都找不到。
	 * 读章节 / 作业 / 考试都要在**这一个**页面上点菜单，所以必须单独记住它。
	 */
	private coursePage?: Page;
	/**
	 * 当前这门课的课程主页地址（`…/mycourse/stu?courseid=…`）
	 *
	 * 课程主页一旦被关掉、或被学习页顶掉（同一个标签点了章节就变成 `studentstudy`），
	 * 手上的 `coursePage` 引用就失效了。记住地址才能重开回来 —— 批量刷课要靠它
	 * 判断「这门课还有没有没刷的章」，课程被用户手动关掉时也靠它恢复。
	 */
	private courseHomeUrl = '';
	/**
	 * 上一次识别到的平台 id
	 *
	 * 登录脚本有时会自己开新标签、或把原页面关掉，此时手上没有平台页面了；
	 * 记住上一次的平台，`course.list` 才仍然知道该打开哪个课程列表页。
	 */
	private automationPlatformId = '';
	/**
	 * 启动时那批自动化脚本（登录脚本）是否已全部结束
	 *
	 * `launched` 是在登录脚本**之前**上报的：这时平台还停在首页，页面上是推荐卡片。
	 * 拿着这个时刻去读课程列表，读到的就是与课程无关的首页内容，
	 * 还会把登录流程正在用的页面导航走，所以读课程前必须先等这里置位。
	 */
	private automationReady = false;
	/** 正在等「登录脚本跑完」的调用方；超时的会自行移除 */
	private automationReadyWaiters = new Set<(ok: boolean) => void>();
	static langs?: Langs;
	static lang: (key: keyof Langs, def?: string, replace?: Record<string, string>) => string = (key, def, replace) => {
		const result = _get(ScriptWorker.langs, key, def);
		return (replace ? result?.replace(/\{\{(\w+)\}\}/g, (_, k) => replace[k] || '') : result) as string;
	};

	static getTransformedErrorMessage = (error: string, extra_placeholder?: Record<string, string>) => {
		if (error.match(/Timeout .+ exceeded/)) {
			return ScriptWorker.lang(
				'error_when_playwright_selector_timeout',
				'页面元素查找超时，请检查元素是否存在/可见或选择器是否正确。',
				{ error: error, ...extra_placeholder }
			);
		}
		return error;
	};

	init({
		store,
		uid,
		cachePath,
		automationScripts,
		automation,
		browserInfo,
		config,
		langs
	}: {
		store: AppStore;
		uid: string;
		cachePath: string;
		automationScripts: AS[];
		/** 定时方案快照（旧存档可能没有该字段） */
		automation?: BrowserAutomation | null;
		browserInfo: BrowserInfo;
		config: BrowserConfig;
		langs: Langs;
	}) {
		this.debug('正在初始化进程...');

		this.store = store;
		ScriptWorker.langs = langs;

		this.uid = uid;
		// 只加载鸿鹄易学内置扩展，不再加载脚本猫/篡改猴等外部脚本管理器
		this.extensionPaths = getBuiltinExtensionPaths(store.paths.extensionsFolder);

		// 自动化程序
		this.automationScripts = automationScripts;

		/** 定时方案：旧存档缺字段 / 旧版「起止时间段」都统一折算成当前语义 */
		this.automationPlan = automation ? migrateSpanToDuration(normalizeBrowserAutomation(automation)) : null;

		// 初始化日志
		this.logger = new LoggerCore(store.paths['logs-path'], false, 'script', path.basename(cachePath));

		// 浏览器中软件设置的名字
		this.browserInfo = browserInfo;
		this.config = config;

		this.debug('初始化成功');
	}

	/**
	 * 同步定时任务对扩展「定时停止」的覆盖
	 *
	 * 渲染进程每个调度节拍都会调用：定时任务开始 / 方案被修改 / 任务结束时各下发一次。
	 * 扩展进入学习页时请求 `/hh-autostop`，拿到这里的值；为 null 时回退到它自己保存的
	 * `stopTimeMinutes`。
	 */
	setAutoStop(override?: AutoStopOverride | null): void {
		const next: AutoStopOverride | null =
			override && override.active
				? {
						active: true,
						pause: !!override.pause,
						endAt: override.pause ? Number(override.endAt) || 0 : 0
				  }
				: null;

		/**
		 * 调度器每个节拍都会下发一次，值没变就不要落日志 ——
		 * 渲染端只保留最近 300 行，每 20 秒一行会把真正有用的日志挤掉。
		 */
		const prev = this.autoStopOverrideValue;
		const changed =
			prev && next
				? prev.active !== next.active || prev.pause !== next.pause || prev.endAt !== next.endAt
				: prev !== next;

		/** 不论值有没有变，收到过一次实时下发后就不再使用启动快照兜底 */
		this.autoStopPushed = true;
		if (!changed) return;

		this.autoStopOverrideValue = next;
		this.debug(`[定时停止] 覆盖已更新：${JSON.stringify(next)}`);
	}

	/** 当前应下发给扩展的覆盖：实时下发优先，没有下发过则用启动快照现算 */
	private currentAutoStopOverride(): AutoStopOverride | null {
		if (this.autoStopPushed) return this.autoStopOverrideValue;
		if (!this.automationPlan) return null;
		return autoStopOverride(this.automationPlan.schedule, new Date());
	}

	/**
	 * 启动时的登录脚本已全部结束（成功、失败、异常都会走到这里）
	 *
	 * 幂等：启动链路里成功分支和兜底 catch 都会通知，重复调用不能出问题。
	 */
	private markAutomationReady(): void {
		if (this.automationReady) return;
		this.automationReady = true;
		this.debug('[启动] 登录脚本执行结束，可以读取课程列表');
		const waiters = Array.from(this.automationReadyWaiters);
		this.automationReadyWaiters.clear();
		for (const waiter of waiters) waiter(true);
	}

	/**
	 * 等启动时的登录脚本跑完
	 *
	 * 返回 false 表示等待超时（脚本可能卡在滑块 / 短信）。
	 * 调用方此时不能硬读：平台还停在首页，抽到的是推荐卡片之类不相干的内容。
	 */
	private waitAutomationReady(timeout: number): Promise<boolean> {
		if (this.automationReady) return Promise.resolve(true);
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const finish = (ok: boolean) => {
				if (settled) return;
				settled = true;
				this.automationReadyWaiters.delete(finish);
				resolve(ok);
			};
			/**
			 * 定时器不用单独清理：先结束时 `settled` 已置位，
			 * 到点后的回调会立刻返回，不会再触碰任何状态。
			 */
			setTimeout(() => finish(false), timeout);
			this.automationReadyWaiters.add(finish);
		});
	}

	async launch(
		options: Required<Pick<LaunchOptions, 'executablePath' | 'headless' | 'args'>> & {
			userDataDir: string;
			/**
			 * 开发者调试端口
			 *
			 * >0 时额外给浏览器加 `--remote-debugging-port`，外部工具（DevTools / 脚本 / AI）
			 * 可以直接连进来看页面真实 DOM：http://127.0.0.1:<端口>/json
			 */
			devToolsPort?: number;
			/** 是否显示「正在自动操作中」流光（渲染端设置，默认开启） */
			autoGlow?: boolean;
		}
	) {
		if (this.extensionPaths.length) {
			this.debug(
				'加载拓展：',
				this.extensionPaths.map((p) => basename(p))
			);
		} else {
			this.debug('浏览器拓展为空');
		}

		/**
		 * 启动参数必须合并，不能覆盖。
		 *
		 * 原实现是 `options.args = formatExtensionArguments(...)`：前端传进来的任何参数
		 * （自定义开关、调试端口）都会被这一行直接冲掉，排查页面问题最需要的入口就此消失。
		 */
		const extensionArguments = formatExtensionArguments(this.extensionPaths);
		const extraArguments = Array.isArray(options.args) ? options.args : [];
		options.args = [...extensionArguments, ...extraArguments];

		if (options.devToolsPort && options.devToolsPort > 0) {
			options.args.push(
				`--remote-debugging-port=${options.devToolsPort}`,
				// 外部 WebSocket 连接（DevTools / Puppeteer / Playwright connectOverCDP）必须放行来源
				'--remote-allow-origins=*'
			);
			this.debug(`开发者调试端口已开放：http://127.0.0.1:${options.devToolsPort}`);
		}

		const start_time = Date.now();

		/** =============================== 检测谷歌浏览器是否可用 =============================== */
		if (!fs.existsSync(options.executablePath)) {
			console.error(
				ScriptWorker.lang(
					'error_when_executable_not_found',
					`浏览器可执行文件不存在，请在设置中更换浏览器路径。：${options.executablePath}`,
					{ executablePath: options.executablePath }
				)
			);
			return await this.close();
		}

		const major = getBrowserMajorVersion(options.executablePath);
		console.log('major', major);
		const isEdge = options.executablePath.toLowerCase().includes('edge');
		// Chrome 138+ 禁止 --load-extension 命令行加载扩展；Edge 不受此限制（全平台生效）
		if (major && major > 137 && !isEdge) {
			console.error(
				ScriptWorker.lang(
					'error_when_browser_version_too_high',
					'当前浏览器版本过高，无法自动加载鸿鹄易学扩展，请在设置-浏览器路径中切换“软件内置”浏览器，如果没有内置浏览器，请重新在官网下载最新鸿鹄易学软件并安装'
				)
			);
			return await this.close();
		}

		/** =============================== 检测拓展是否可用 =============================== */
		for (const extensionPath of this.extensionPaths) {
			if (!fs.existsSync(extensionPath)) {
				console.error(`拓展不存在：${extensionPath}`);
				return await this.close();
			}

			if (!fs.existsSync(path.join(extensionPath, 'manifest.json'))) {
				console.error(`拓展格式不正确，缺少manifest.json：${extensionPath}`);
				return await this.close();
			}

			const manifest = JSON.parse(fs.readFileSync(path.join(extensionPath, 'manifest.json'), 'utf-8'));
			// 检查是否为 MV2 拓展，如果是则报错
			if (_get(manifest, 'manifest_version', 2) < 3) {
				const name = getExtensionName(extensionPath);
				console.error(
					ScriptWorker.lang(
						'error_when_extension_version_too_low',
						`该拓展版本较低：{{name}}，请尝试前往软件左侧-应用中心-卸载并重新安装。`,
						{ name }
					)
				);
				return await this.close();
			}
		}

		/** 启动浏览器 */
		try {
			await launchBrowser({
				/**
				 * 启动时的自动化脚本（登录）全部结束后，才允许读课程列表。
				 *
				 * 注意不能用 onAutomationDone 当信号：没配脚本、或脚本名对不上时它不会被调用。
				 */
				onAutomationFinish: () => this.markAutomationReady(),
				/**
				 * 启动时自动跑的登录脚本跑完后，把「登录后落在哪一页 / 哪个平台」记住。
				 *
				 * 不接这一步的话，远程端来读课程时 worker 对登录结果一无所知：
				 * 它既不知道去哪个平台读课程，也不知道该复用哪一张标签，
				 * 只能自己新开一张 —— 那正好是一张 about:blank，于是一门课都读不到。
				 */
				onAutomationDone: (result) => {
					if (result.platformId) {
						this.automationPlatformId = result.platformId;
						console.log(`[启动] 自动化程序落地平台：${result.platformId}`);
					}
					if (result.page && !result.page.isClosed()) {
						this.automationPage = result.page;
						console.log(`[启动] 自动化程序落地页：${result.page.url()}`);
					}
				},
				onLaunch: (browser) => {
					this.browser = browser;

					/** URL事件解析器 */
					this.browser?.on('page', (page) => {
						const match = page.url().match(/hh-action_(.+)/);
						if (match?.[1]) {
							const action = match[1];
							const actions: any = {
								'bring-to-top': () => {
									// 通过命令行打开此页面后会置顶浏览器，并自动关闭当前事件页面
									page.close();
								}
							};

							actions[action]();
						}
					});

					/**
					 * 远程控制：页面新增/跳转/关闭时通知渲染进程刷新页面列表。
					 * 只发送轻量信号，具体数据由渲染进程按需调用 getPages() 拉取。
					 */
					const notifyPageChange = () => send('page-changed', this.uid);
					/** 新开的页和启动时就存在的页都要挂同一套监听，抽成函数避免只挂一半 */
					const watchPage = (page: Page) => {
						/**
						 * 页面跳转必须留痕（只记主框架、且 URL 真的变了）
						 *
						 * 「学习页自己没了」有两种：被 `page.close()` 关掉（有 `close` 日志）
						 * 和被导航走（以前一条日志都没有）。后者会让 `studyState` 从此读不到
						 * 章节目录，被上层判成「没有可刷内容」直接跳过 —— 但页面上明明还有任务点没刷完。
						 */
						let lastNavUrl = page.url();
						page.on('framenavigated', (frame) => {
							try {
								if (frame === page.mainFrame()) {
									const next = page.url();
									if (next !== lastNavUrl) {
										console.log(
											`[自动化] 页面跳转：${(lastNavUrl || '(空)').slice(0, 90)} → ${(next || '(空)').slice(0, 90)}`
										);
										lastNavUrl = next;
									}
								}
							} catch {}
							notifyPageChange();
						});
						/**
						 * 标签被关掉必须留痕
						 *
						 * 用户只看到「课程标签自己没了」，日志里却什么都没有：关页的地方有
						 * `page.close()`，平台自己也会关，人也会手动关，光看现象分不出是谁干的。
						 * 关掉的是哪张页是唯一能回溯的线索，顺手标一下它是不是我们记着的那几张。
						 */
						page.on('close', () => {
							try {
								const url = page.url() || '(空)';
								const tag =
									page === this.coursePage ? '课程页' : page === this.automationPage ? '自动化落地页' : '普通页';
								const left = this.browser ? this.browser.pages().filter((item) => !item.isClosed()).length : -1;
								console.log(`[自动化] 标签已关闭（${tag}）：${url}（剩余 ${left} 张）`);
							} catch {}
							notifyPageChange();
						});
						/**
						 * 渲染进程崩溃同样会让标签「自己没了」
						 *
						 * 超星学习页里塞着视频 iframe + 播放器，跑一整夜崩溃并不罕见；
						 * 崩溃不会走 `close` 的常规路径（和人为关闭表现一样），
						 * 以前连一行日志都没有，只能猜。崩溃时顺手记一下它是谁。
						 */
						page.on('crash', () => {
							try {
								const tag =
									page === this.coursePage ? '课程页' : page === this.automationPage ? '自动化落地页' : '普通页';
								console.log(`[自动化] 标签崩溃（渲染进程挂掉）(${tag})：${page.url() || '(空)'}`);
							} catch {}
							notifyPageChange();
						});
						/** 脚本日志：新开的标签也要接上，否则登录后新页里的学习日志全部丢失 */
						watchScriptConsole(page);
						notifyPageChange();
					};
					this.browser?.on('page', watchPage);
					/** 整个浏览器上下文被关掉：这条不记，日志上就只剩「后面什么都没有了」 */
					this.browser?.on('close', () => console.log('[自动化] 浏览器上下文已关闭（整个浏览器没了）'));
					/**
					 * 启动时就存在的页面不会再触发 page 事件，必须补挂
					 *
					 * 补挂的不能只有脚本日志：`page.on('close')` 也一起挂上，否则启动前就开着的
					 * 那张课程标签被关掉时同样一声不响，等于漏掉最该查的那种情况。
					 */
					this.browser?.pages().forEach(watchPage);

					// 浏览器启动完成
					send('launched');
				},

				automationScripts: this.automationScripts,
				/**
				 * 扩展进入学习页时会请求 `/hh-autostop`，用这里的值决定定时停止时刻。
				 * 定时任务期间按桌面方案走，其余时候返回 null，扩展回退到自己的配置。
				 */
				getAutoStop: () => this.currentAutoStopOverride(),
				/**
				 * 「正在自动操作中」流光开关。
				 *
				 * 由渲染端读设置后随启动参数传下来 —— worker 是 fork 出来的子进程
				 * （ELECTRON_RUN_AS_NODE），`require('electron')` 在那里解析不到，
				 * 不能在这里直接调 crypto 解密存档（会 Cannot find module 'electron'）。
				 */
				autoGlow: options.autoGlow !== false,
				bookmarksPageUrl: this.store
					? `http://localhost:${this.store?.server.port || 15319}/index.html#/bookmarks?uid=${this.uid}`
					: undefined,
				serverPort: this.store?.server.port || 15319,
				closeableExtensionHomepages: [],
				authToken: this.store?.server.authToken || '',
				browserInfo: this.browserInfo,
				uid: this.uid,
				config: this.config,
				/**
				 * 调试端口只用于拼启动参数，不往下传给 launchBrowser。
				 * 用 delete 而不是解构丢弃，避免触发 noUnusedLocals。
				 */
				...(() => {
					const rest = { ...options } as typeof options & { devToolsPort?: number };
					delete rest.devToolsPort;
					return rest;
				})()
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);

			// 浏览器异常关闭
			if (err instanceof Error) {
				if (
					err.message.includes('browser has been closed') ||
					err.message.includes('Target closed') ||
					err.message.includes('Browser closed')
				) {
					// 5秒内异常关闭，可能是浏览器问题
					if (Date.now() - start_time < 5 * 1000) {
						console.error(
							ScriptWorker.lang(
								'error_when_browser_launch_failed_too_fast',
								'异常启动，请尝试重启浏览器，或者在设置中更换其他浏览器',
								{
									error: err.message.substring(0, 500)
								}
							)
						);
					} else {
						console.error('异常关闭，请尝试重启浏览器。', err.message.substring(0, 500));
					}
				} else {
					console.error('错误 : ', err.message.substring(0, 500));
				}
			} else {
				console.error('未知错误 : ', String(err).substring(0, 500));
			}

			/**
			 * 无论哪种失败都要显式告诉渲染进程。
			 * 否则界面只能干等看门狗的 120 秒，期间一直显示「启动中」，
			 * 用户看到的是「浏览器明明起来了、状态却不动」。
			 */
			send('launch-failed', ScriptWorker.getTransformedErrorMessage(message));
			return await this.close();
		}

		// 浏览器初始化完成
		send('init');
	}

	async close() {
		await this.browser?.close();
		this.browser = undefined;
		send('browser-closed');
		process.exit();
	}

	// TODO
	async bringToFront() {
		this.browser?.pages().at(-1)?.bringToFront();
	}

	/**
	 * 获取当前活动页面的截图（JPEG base64）
	 *
	 * 使用 Playwright 截图而非系统窗口截图：
	 * 能精确对应浏览器实例，且窗口被遮挡、最小化时依然可用。
	 *
	 * 页面选择优先级：
	 * 1. 远程端明确指定的 page 索引（用户在远程台切了标签页）
	 * 2. 前台可见的标签页（document.visibilityState === 'visible'）
	 * 3. 最后一个标签页
	 *
	 * 取「前台可见页」而不是简单取第一个/最后一个：脚本经常会在后台新开标签页
	 * （验证码、跳转中转页），这些页面内容静止，取错会导致远程画面长时间停留在一张不变的图上。
	 */
	async snapshot(options?: { quality?: number; page?: number }): Promise<string> {
		const pages = this.browser?.pages() || [];
		if (pages.length === 0) {
			throw new Error('浏览器尚未打开任何页面');
		}

		const requested = options && typeof options.page === 'number' ? options.page : -1;
		let page: Page | undefined;

		if (requested >= 0 && requested < pages.length) {
			page = pages[requested];
		} else {
			/**
			 * 不指定页码时必须和页面列表用同一套判定。
			 * 这里原来单独按 visibilityState 找，而 Playwright 下所有标签都是 visible，
			 * 结果永远截到第一个页面（与列表里标的「当前」还可能不一致）。
			 */
			page = await this.pickActivePage();
			if (!page) page = pages[pages.length - 1];
		}

		const quality = options && options.quality ? Math.min(Math.max(options.quality, 20), 90) : 55;

		const buffer = await page.screenshot({
			type: 'jpeg',
			quality,
			timeout: 10000,
			animations: 'disabled',
			caret: 'hide'
		});

		return Buffer.isBuffer(buffer) ? buffer.toString('base64') : '';
	}

	/**
	 * 获取当前浏览器实例的所有页面
	 *
	 * active 标记真正的前台标签，远程台据此把「默认查看的标签页」定位到用户正在看的那一页，
	 * 而不是永远截第一页。
	 */
	async getPages(): Promise<{ url: string; title: string; active: boolean }[]> {
		const pages = this.browser?.pages() || [];
		if (pages.length === 0) return [];

		const states = await this.collectPageStates(pages);
		const active = this.resolveActivePage(states);

		/** 任何时刻最多只有一个页面 active，远程端的「当前」徽标与默认截图页都依赖这个唯一性 */
		return states.map((state) => ({
			url: state.url,
			title: state.title,
			active: state.page === active
		}));
	}

	/**
	 * 一键获取当前页面信息（开发者调试用）
	 *
	 * 把页面「原样」落盘，交给人工或 AI 分析真实 DOM：
	 * - `page.html`：主文档完整 DOM 序列化
	 * - `page-frame-<n>.html`：每个子 frame 的 DOM（超星/智慧树的题目都在跨域 iframe 里，
	 *   只取主文档只能拿到一层壳）
	 * - `page.png`：当前视口截图
	 * - `info.json`：URL / 标题 / 平台 / 每个 frame 的摘要（同构容器分组 / 链接 / 文本块 /
	 *   表单 / 图片清单 / 公式形态 / CSS 背景图 / 存储键）
	 *
	 * 全程只读：不点击、不填表、不修改页面。落盘位置跟随日志目录
	 * （`<logs>/debug-dumps/<时间戳>-<host>/`），方便直接打包发出去。
	 */
	async dumpPage(options?: { page?: number }): Promise<{
		dir: string;
		url: string;
		title: string;
		platformId: string;
		files: { name: string; size: number }[];
		containerCount: number;
		frameCount: number;
	}> {
		const pages = (this.browser?.pages() || []).filter((item) => !item.isClosed());
		if (pages.length === 0) throw new Error('浏览器尚未打开任何页面');

		const requested = options && typeof options.page === 'number' ? options.page : -1;
		let page: Page | undefined;
		if (requested >= 0 && requested < pages.length) {
			page = pages[requested];
		} else {
			/** 和截图/页面列表同一套「当前页」判定，避免抓到后台的验证码中转页 */
			page = await this.pickActivePage();
			if (!page) page = pages[pages.length - 1];
		}

		const url = page.url();
		const title = await page.title().catch(() => '');
		const platformId = detectCoursePlatform(url)?.id || '';

		const root = path.join(this.store?.paths?.['logs-path'] || process.cwd(), 'debug-dumps');
		const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
		let host = 'page';
		try {
			host = new URL(url).host.replace(/[^\w.-]/g, '_') || 'page';
		} catch {
			// about:blank / data: 之类没有 host
		}
		const dir = path.join(root, `${stamp}-${host}`);
		fs.mkdirSync(dir, { recursive: true });

		/**
		 * 结构摘要
		 *
		 * 「同构重复容器」是识别列表/卡片最有效的线索：课程卡片、菜单项、章节行
		 * 都是同一份 class 重复 N 次。这里按 `tag|class` 分组后按数量排序，
		 * 顺带带上第一个样本的文本与 HTML，肉眼即可判断哪一组是课程列表。
		 */
		const files: { name: string; size: number }[] = [];
		const write = (name: string, content: string) => {
			const target = path.join(dir, name);
			fs.writeFileSync(target, content, 'utf8');
			files.push({ name, size: fs.statSync(target).size });
		};

		/**
		 * 逐个 frame 抓取
		 *
		 * 主文档写 `page.html`（沿用旧文件名），其余写 `page-frame-<n>.html`。
		 * 超星的作业页、智慧树的课程内容都在跨域 iframe 里：只抓主文档等于只抓到一层壳，
		 * 题目节点一个都进不来（issue #17 就是这么白跑一趟的）。
		 */
		const mainFrame = page.mainFrame();
		const frames = page.frames();
		const frameItems: any[] = [];
		let mainSummary: any;

		for (let i = 0; i < frames.length; i++) {
			const frame = frames[i];
			const isMainFrame = frame === mainFrame;
			const fileName = isMainFrame ? 'page.html' : `page-frame-${i + 1}.html`;
			const item: any = {
				index: i + 1,
				name: '',
				url: '',
				isMainFrame,
				title: '',
				file: '',
				elements: 0,
				images: 0,
				formulaNodes: 0,
				error: ''
			};

			/** frame 可能在遍历途中被移除，url / name 也要兜住 */
			try {
				item.url = frame.url();
				item.name = frame.name() || '';
			} catch {
				// ignore
			}

			let frameSummary: any;
			try {
				frameSummary = await frame.evaluate(collectDomSummary, {
					containers: isMainFrame ? 40 : 20,
					links: isMainFrame ? 120 : 40,
					textBlocks: isMainFrame ? 120 : 40,
					fields: isMainFrame ? 60 : 20
				});
			} catch (err) {
				item.error = err instanceof Error ? err.message : String(err);
			}

			if (frameSummary) {
				item.title = frameSummary.title || '';
				item.elements = frameSummary.counts?.elements || 0;
				item.images = frameSummary.counts?.images || 0;
				item.formulaNodes = Array.isArray(frameSummary.formulas)
					? frameSummary.formulas.reduce((sum: number, f: any) => sum + (Number(f?.count) || 0), 0)
					: 0;
				item.summary = frameSummary;
				if (isMainFrame) mainSummary = frameSummary;
			}

			try {
				const html = await frame.content();
				if (html) {
					write(fileName, html);
					item.file = fileName;
				}
			} catch (err) {
				if (!item.error) item.error = err instanceof Error ? err.message : String(err);
			}

			frameItems.push(item);
		}

		const summary = mainSummary || {};

		write(
			'info.json',
			JSON.stringify(
				{
					dumpedAt: new Date().toISOString(),
					url,
					title,
					platformId,
					userAgent: await page.evaluate(() => navigator.userAgent).catch(() => ''),
					frameCount: frameItems.length,
					summary,
					/** 每个 frame 各一份摘要：主文档往往只是壳，题目在子 frame 里 */
					frames: frameItems
				},
				null,
				2
			)
		);

		try {
			const shot = await page.screenshot({ type: 'png', timeout: 15000, animations: 'disabled', caret: 'hide' });
			const target = path.join(dir, 'page.png');
			fs.writeFileSync(target, shot);
			files.push({ name: 'page.png', size: fs.statSync(target).size });
		} catch (err) {
			console.warn('截图失败（不影响 HTML 与结构摘要）：', err instanceof Error ? err.message : String(err));
		}

		console.log(`[调试] 已导出页面信息：${dir}`);

		return {
			dir,
			url,
			title,
			platformId,
			files,
			containerCount: Array.isArray((summary as any)?.containers) ? (summary as any).containers.length : 0,
			frameCount: frameItems.length
		};
	}

	/**
	 * 采集每个页面的前台状态
	 *
	 * 关键：Playwright 默认对每个 page 打开 Emulation.setFocusEmulationEnabled，
	 * 效果是**所有标签**的 document.hasFocus() 都为 true、visibilityState 都为 visible。
	 * 直接拿它判「当前页」会全部同分，只能沿用初始索引 —— 表现就是「明明前台是别的标签，
	 * 远程永远显示第一个」。实测关闭该模拟后 hasFocus 才反映真实标签焦点，
	 * 且 click / fill 等自动化操作不受影响。
	 */
	private async collectPageStates(pages: Page[]): Promise<PageState[]> {
		const now = Date.now();

		return Promise.all(
			pages.map(async (page) => {
				let title = '';
				try {
					title = await Promise.race([
						page.title(),
						new Promise<string>((resolve) => setTimeout(() => resolve(''), 1500))
					]);
				} catch {
					title = '';
				}

				/**
				 * 必须先关掉焦点模拟，否则读出来的 focused 全为 true。
				 * 返回值是 CDP 会话（拿不到为 undefined），后面采样失败时用它兜底。
				 */
				const session = await this.disableFocusEmulation(page);

				let visible = false;
				let focused = false;
				let known = false;
				try {
					const state = await Promise.race([
						page.evaluate(() => ({
							v: document.visibilityState,
							f: document.hasFocus()
						})),
						new Promise<{ v: string; f: boolean }>((resolve) => setTimeout(() => resolve({ v: '', f: false }), 900))
					]);
					if (state.v) {
						visible = state.v === 'visible';
						focused = !!state.f;
						known = true;
					}
				} catch {
					// 页面正在跳转/已关闭：记为未知，不参与打分
				}

				/**
				 * CDP 兜底采样。
				 *
				 * 用户随手开的新标签页常常是 chrome://newtab 这类 WebUI 页面，
				 * page.evaluate 拿不到执行上下文（或超时）→ known 永远为 false。
				 * 而唯一能确认「它是前台」的手段就是读这两个状态，不兜底的话
				 * 新标签连候选都进不去，远程会一直停在旧标签上。
				 */
				if (!known && session) {
					try {
						const raw = await Promise.race([
							session.send('Runtime.evaluate', {
								expression: 'document.visibilityState + "|" + (document.hasFocus() ? "1" : "0")',
								returnByValue: true
							}),
							new Promise<any>((resolve) => setTimeout(() => resolve(undefined), 900))
						]);
						const value = raw && raw.result && raw.result.value;
						if (typeof value === 'string' && value.includes('|')) {
							const [v, f] = value.split('|');
							if (v) {
								visible = v === 'visible';
								focused = f === '1';
								known = true;
							}
						}
					} catch {
						// 兜底也拿不到（页面已销毁）：维持未知
					}
				}

				const activity = this.pageActivity.get(page) || { focusedAt: 0, visibleAt: 0 };
				if (known) {
					if (focused) activity.focusedAt = now;
					if (visible) activity.visibleAt = now;
					this.pageActivity.set(page, activity);
				}

				const fresh = !this.seenPages.has(page);
				if (fresh) this.seenPages.add(page);

				return {
					page,
					url: page.url(),
					title,
					visible,
					focused,
					known,
					fresh,
					focusedAt: activity.focusedAt,
					visibleAt: activity.visibleAt
				};
			})
		);
	}

	/** 关掉 Playwright 对单个页面的焦点模拟（幂等，会话缓存复用），返回 CDP 会话供兜底采样用 */
	private async disableFocusEmulation(page: Page): Promise<any | undefined> {
		let session = this.cdpSessions.get(page);
		try {
			if (!session) {
				session = await page.context().newCDPSession(page);
				this.cdpSessions.set(page, session);
			}
			await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
			return session;
		} catch {
			/** 页面已销毁或会话失效：丢掉缓存，下次采样重建 */
			this.cdpSessions.delete(page);
			return undefined;
		}
	}

	/**
	 * 挑出唯一的「当前页」
	 *
	 * 打分：真实焦点 5 > 可见 4 > 「刚出现且采样不到」3 > 采样不到 1 > 不可见 0。
	 *
	 * 三个关键点：
	 * 1. 采样失败（known=false）的页面**不再被直接排除**。原来只给 known 的页面打分，
	 *    而新开的 chrome://newtab 类页面永远读不到状态 → 连候选都进不去；剩下几个
	 *    后台标签全是 0 分打平，靠 lastActivePage 沿用 → 远程永远停在旧标签上。
	 * 2. 新出现的页面给一档加成：用户刚点的标签按定义就在前台，即使读不到状态，
	 *    也该优先于旧的后台标签。
	 * 3. 只有一个标签能真正持有焦点。若同时有多个页面声称 focused，说明焦点模拟
	 *    还没关掉（富余情况下 Playwright 会连 visibilityState 一起伪造），
	 *    这时焦点信号整批不可信，降级只用可见性 + 新页/上次判定。
	 */
	private resolveActivePage(states: PageState[]): Page | undefined {
		if (states.length === 0) return undefined;

		const focusTrusted = states.filter((state) => state.focused).length <= 1;

		/** 只在状态翻转时记一行，便于事后定位「焦点模拟没关掉」的现场 */
		if (!focusTrusted && !this.focusConflictLogged) {
			this.debug(
				'多个页面同时报告持有焦点（焦点模拟未生效），本次降级为可见性判定：',
				states
					.map((state) => `${state.visible ? 'V' : '-'}${state.focused ? 'F' : '-'} ${state.url.slice(0, 60)}`)
					.join(' | ')
			);
			this.focusConflictLogged = true;
		} else if (focusTrusted) {
			this.focusConflictLogged = false;
		}

		const scoreOf = (state: PageState) => {
			if (focusTrusted && state.focused) return 5;
			if (state.visible) return 4;
			if (!state.known) return state.fresh ? 3 : 1;
			return 0;
		};

		const bestScore = Math.max(...states.map(scoreOf));
		const tied = states.filter((state) => scoreOf(state) === bestScore);

		let chosen: PageState;
		if (tied.length === 1) {
			chosen = tied[0];
		} else {
			chosen =
				tied.find((state) => state.fresh) ||
				tied.find((state) => state.page === this.lastActivePage) ||
				tied.reduce((a, b) =>
					b.focusedAt > a.focusedAt || (b.focusedAt === a.focusedAt && b.visibleAt >= a.visibleAt) ? b : a
				);
		}

		this.lastActivePage = chosen.page;
		return chosen.page;
	}

	/**
	 * 读取当前页面的视频播放状态
	 *
	 * 网课一个视频动辄几十分钟，播放期间脚本不会有任何日志输出。
	 * 远程台只看「日志静止」会把正常播放误判成卡住，所以把播放进度也当作活性信号。
	 *
	 * 视频通常在 iframe 里（超星、智慧树都是），必须逐 frame 找；
	 * 只看主文档会永远返回 null，等于没做。取进度最大的那个 video，
	 * 避免页面里同时挂着一个广告/预加载的 0 秒播放器。
	 */
	async getMedia(): Promise<MediaState | null> {
		const page = await this.pickActivePage();
		if (!page) return null;

		let best: MediaState | null = null;

		/** 限制扫描的 frame 数量：每帧最坏 600ms，页面 frame 多时会把这次采集拖过心跳预算 */
		for (const frame of page.frames().slice(0, 10)) {
			try {
				const info = await Promise.race([
					frame.evaluate(() => {
						const videos = Array.from(document.querySelectorAll('video')) as HTMLVideoElement[];
						if (videos.length === 0) return null;

						let pick: HTMLVideoElement | null = null;
						for (const video of videos) {
							if (!pick || (video.currentTime || 0) > (pick.currentTime || 0)) pick = video;
						}
						if (!pick) return null;

						const duration = Number.isFinite(pick.duration) ? pick.duration : 0;

						return {
							playing: !pick.paused && !pick.ended && pick.readyState > 2,
							currentTime: Math.round((pick.currentTime || 0) * 10) / 10,
							duration: Math.round(duration * 10) / 10
						};
					}),
					new Promise<null>((resolve) => setTimeout(() => resolve(null), 600))
				]);

				if (!info) continue;
				/** 找到正在播放的就直接返回，不用再扫其它 frame */
				if (info.playing) return info;
				if (!best) best = info;
			} catch {
				// frame 可能已销毁或正在跳转，跳过
			}
		}

		return best;
	}

	/**
	 * 停止刷课（定时收尾 / 远程「暂停」）
	 *
	 * 为什么不能只 `video.pause()`：扩展里的学习循环在页内自己跑，
	 * 暂停播放只是让它等在那儿，任务是「暂停」了，但页面还挂着、脚本还在轮询，
	 * 用户第二天回来会看到一半的进度条卡住不动。
	 *
	 * 这里做三件事，按「有效程度」递进：
	 *   1. 暂停所有 video/audio —— 立刻停止推进进度；
	 *   2. 退出课程页（导航回导航页 / about:blank）—— 页内脚本随之销毁，
	 *      已学进度由平台服务端保存，下次进入会从断点继续；
	 *   3. 关浏览器交给上层（渲染进程按方案里的「到点动作」决定）。
	 *
	 * `keepTab` 为真时只暂停、不导航（用户可能只是想暂停一下看看）。
	 */
	async stopStudy(options?: { keepTab?: boolean }): Promise<{
		paused: number;
		leftPages: number;
		message: string;
	}> {
		if (!this.browser) throw new Error('浏览器尚未启动');

		const serverPort = this.store?.server?.port || 15319;
		const isNav = (url: string) => isBookmarksPageUrl(url, serverPort);
		const pages = this.browser.pages().filter((item) => !item.isClosed());

		let paused = 0;
		let leftPages = 0;

		for (const page of pages) {
			if (isNav(page.url())) continue;

			/** 只处理「教学平台页」和自动化正在用的那一页，别去动用户自己开着的网页 */
			const isStudy =
				!!detectCoursePlatform(page.url()) ||
				(this.automationPage && !this.automationPage.isClosed() && page === this.automationPage);
			if (!isStudy) continue;

			if (!options || !options.keepTab) {
				for (const frame of page.frames().slice(0, 10)) {
					const count = await frame
						.evaluate(() => {
							let n = 0;
							(Array.from(document.querySelectorAll('video,audio')) as (HTMLVideoElement | HTMLAudioElement)[]).forEach(
								(media) => {
									if (!media.paused) {
										try {
											media.pause();
											n += 1;
										} catch {
											// 某些播放器会拒绝外部 pause，忽略即可
										}
									}
								}
							);
							return n;
						})
						.catch(() => 0);
					paused += count;
				}
			}

			if (options && options.keepTab) continue;

			/**
			 * 退出课程页而不是关掉标签：标签数量保持不变，用户看到的还是那张导航页，
			 * 不会出现「刷完课少了几个标签」的困惑。
			 */
			const target = pages.length > 1 ? `http://localhost:${serverPort}/index.html#/bookmarks` : 'about:blank';
			await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
			leftPages += 1;
		}

		this.automationPage = undefined;
		this.automationPlatformId = '';

		const message = leftPages
			? `已暂停刷课并退出课程页（暂停 ${paused} 个媒体）`
			: pages.length
			? '已暂停播放（没有找到课程页）'
			: '浏览器没有打开的页面';

		this.info(`[自动化] ${message}`);
		return { paused, leftPages, message };
	}

	/**
	 * 当前刷课的进度快照（只读）
	 *
	 * 关键点：**学习页旁边那份章节目录本身就带完成状态**（`.posCatalog_level li`
	 * 里的 `icon_yiwanc` / `icon_Completed` 图标，以及 `input.jobUnfinishCount`
	 * 这类剩余任务点数），直接读它就能知道这门课还剩几节，
	 * 不用切回课程主页去点菜单 —— 那一下会把正在播的视频打断，也不是脚本的推进方式。
	 *
	 * `playing`（有没有媒体在播）、`chapterId`（第几节）、`activeTask`（本节第几个任务点）
	 * 三者任一变化都说明脚本还在动，用来区分「刷完了」和「卡住了」。
	 */
	async studyState(): Promise<{
		playing: number;
		url: string;
		chapterId: string;
		activeTask: string;
		chapters: { total: number; done: number; remaining: number };
		/**
		 * 当前已经在目录最后一节
		 *
		 * 脚本只会往后推进，到这儿就退无可退；前面章节漏掉的任务点它不会回去补，
		 * 只会弹「仍然有任务点未完成，请手动切换至未完成的章节」然后停住。
		 */
		atLastChapter: boolean;
		/**
		 * 扩展脚本自己报了「我停了」（实时同步通道的 `state` 事件，`active: false`）
		 *
		 * 比读页面可靠得多：刷完、手动停、脚本报错都会发这条，
		 * 配合 `chapters.remaining === 0` 才是「真的刷完了」。
		 */
		scriptStopped: boolean;
		/**
		 * 扩展主动上报「本门课任务点已全部完成」（`course-finished` 事件）
		 *
		 * 和 `scriptStopped` 的区别：脚本停下不等于刷完（它可能停在最后一节、
		 * 前面章节还有没做的任务点）。这条是脚本自己确认过 `isFinishedAllChapters()`
		 * 才发的，可以直接判完成；`closeCoursePages` 会清掉，不会串到下一门课。
		 */
		courseFinished: boolean;
		/** 脚本自己弹了「全部任务点已完成！」 */
		finished: boolean;
		/** 脚本自己说卡住了（仍有任务点 / 闯关未通过），空串表示没说 */
		blocked: string;
	}> {
		/**
		 * 同步通道的记录必须最先取，早退之前就要拿到
		 *
		 * 脚本报完「课程已完成」后页面可能被关掉或跳走，这时 DOM 什么也读不到；
		 * 如果按「没有课程页 → 返回空快照」早退，最可靠的那条信号反而丢了。
		 */
		const syncRecord = this.browser ? extSyncRecords.get(this.browser) : undefined;
		const now = Date.now();
		/**
		 * 只让「声称还在跑」的状态过期
		 *
		 * 心跳只给 active 的来源续租：脚本被强杀 / 浏览器崩溃时，那条 active 会一直挂着，
		 * 永远等不到「全部 inactive」。所以 active 超过 60 秒没刷新就丢掉。
		 * 而 inactive 是**结论**（脚本自己说停了），不能设保质期 —— 脚本停了就不再发心跳，
		 * 一过期就等于把「已停」抹掉，白等几分钟安静时长。
		 */
		const syncStates = syncRecord
			? [...syncRecord.states.values()].filter((item) => !item.active || now - item.at < EXT_SYNC_STATE_STALE_MS)
			: [];
		const lastStateAt = syncStates.reduce((max, item) => Math.max(max, item.at), 0);
		/**
		 * 「脚本已停」= 所有还在有效期内的来源都报过 inactive，且最后一条报过 2 秒
		 *
		 * 2 秒是给切章节留的：脚本切页时会短暂断一下心跳，卡在那一下判完成
		 * 会把还没刷完的课记成已完成。
		 */
		const scriptStopped = syncStates.length > 0 && syncStates.every((item) => !item.active) && now - lastStateAt > 2000;
		const courseFinished = !!syncRecord?.courseFinished;

		const empty = {
			playing: 0,
			url: '',
			chapterId: '',
			activeTask: '',
			/** remaining = -1 表示这份目录没读到（非超星 / 结构变了） */
			chapters: { total: 0, done: -1, remaining: -1 },
			atLastChapter: false,
			scriptStopped,
			courseFinished,
			finished: false,
			blocked: ''
		};
		if (!this.browser) return empty;

		const pages = this.browser.pages().filter((item) => !item.isClosed());
		const platformPages = pages.filter((item) => !!detectCoursePlatform(item.url()));
		/**
		 * 真·学习页：超星老版 `/mycourse/studentstudy` 与新版 `/knowledge/cards`、
		 * `/knowledge/studentstudy`；继续教育是 hash 路由 `#/v_video`。
		 */
		const isStudyUrl = (url: string) =>
			/\/mycourse\/studentstudy|\/knowledge\/(cards|studentstudy)|#\/v_video/i.test(url);
		/**
		 * 选页顺序：学习页 → 自动化落地页 → 任意平台页
		 *
		 * 以前只认 `/mycourse/studentstudy`。超星新版学习页是 `/knowledge/cards/...`，
		 * 命中不了就退到 `automationPage`（课程列表/个人空间）—— 那儿一条章节目录都没有，
		 * 于是「明明还有任务点没刷完」的课被读成 total=0，最后判成「没有可刷内容」跳过。
		 */
		const ordered = [
			...platformPages.filter((item) => isStudyUrl(item.url())),
			...(this.automationPage && !this.automationPage.isClosed() ? [this.automationPage] : []),
			...platformPages
		].filter((item, index, arr) => arr.indexOf(item) === index);
		const page = ordered[0];
		if (!page) return empty;

		/** 目录、播放、脚本文案可能落在不同标签/不同帧里：候选页的帧一起看 */
		const frames = ordered.flatMap((item) => [item, ...pageFrames(item)]).slice(0, 16);

		/** 1) 章节目录：哪个 frame 有就读哪个（学习页顶层通常就带着） */
		let chapters = { total: 0, done: -1, remaining: -1 };
		let activeTask = '';
		let chapterId = '';
		/** 当前是不是已经站在目录最后一节：脚本只会往后推，到这儿就退无可退 */
		let atLastChapter = false;
		for (const frame of frames) {
			const detail = await frame
				/**
				 * 注意：这里**不能写 `async`**
				 *
				 * tsc 的 target 是 es2016，`async/await` 会被降级成 `__awaiter` + `__generator`，
				 * 而这两个 helper 只定义在 worker 模块里，序列化到页面后是 `undefined` ——
				 * evaluate 一进去就抛 `__generator is not defined`，被下面的 `catch` 吞掉，
				 * 结果就是「目录恒为 0，完成 -1，剩余 -1」，桌面端永远判不出进度。
				 *
				 * 要异步就返回 Promise 链（`then` 是运行时 API，不会被降级）。
				 */
				.evaluate(() => {
					const norm = (v: any) =>
						String(v === null || v === undefined ? '' : v)
							.replace(/\s+/g, ' ')
							.trim();

					/**
					 * 首选：与脚本 `CXAnalyses.getChapterInfos()` 完全同一套判据
					 *
					 * 那句「全部任务点已完成！」就是它算出来的 —— 条目是
					 * `[onclick^="getTeacherAjax"]`，每条剩余任务点在
					 * `parentElement .jobUnfinishCount` 的 value 里，
					 * `every(unFinishCount === 0)` 为真才算全部完成。
					 * 跟它对齐，我们的结论才不会和弹窗打架。
					 */
					let total = 0;
					let done = 0;
					/** 目录最后一节的 chapterId */
					let lastChapterId = '';
					const nodes = Array.from(document.querySelectorAll('[onclick^="getTeacherAjax"]'));
					for (const el of nodes) {
						const box = (el.parentElement || el) as Element;
						const jobEl = (box.querySelector('.jobUnfinishCount') ||
							el.querySelector('.jobUnfinishCount') ||
							box.querySelector('.knowledgeJobCount')) as HTMLInputElement | null;
						const pending = jobEl ? Number(jobEl.value || 0) : 0;
						total += 1;
						if (pending <= 0) done += 1;

						/** onclick 形如 getTeacherAjax('courseId','clazzId','chapterId')，第三个才是章节 */
						const args = String(el.getAttribute('onclick') || '').match(
							/\(\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'/
						);
						if (args && args[3]) lastChapterId = args[3];
					}

					/** 兜底：非超星，或页面结构变了 —— 退回侧边目录的图标判定 */
					if (!total) {
						for (const el of Array.from(document.querySelectorAll('.posCatalog_level li'))) {
							const name = norm(el.textContent);
							if (!name) continue;
							/** 章名分组（如「1 必修部分」）不是小节，算进分母会让 remaining 永远不为 0 */
							if (!el.querySelector('a[onclick], a[href]') && !/^\d+(\.\d+)+/.test(name)) continue;
							total += 1;
							const icon = el.querySelector('[class*="icon_yiwanc"], [class*="icon_Completed"]');
							const jobEl = el.querySelector(
								'input.jobUnfinishCount, input.knowledgeJobCount'
							) as HTMLInputElement | null;
							const pending = jobEl ? Number(jobEl.value || 0) : 0;
							const cls = String(el.className || '') + (icon ? ' ' + String(icon.className || '') : '');
							if (pending <= 0 && (/icon_yiwanc|icon_Completed/.test(cls) || /已完成/.test(name))) done += 1;
						}
					}
					/**
					 * 继续教育（chinahrt）：目录在 `.video-catalog .catalog-list p`，
					 * 当前节是 `p.active`。它没有超星那种「每条挂剩余任务点」的标记，
					 * 所以按「当前节之前的都算已完成」估算 —— 顺序刷课成立；
					 * 万一用户乱序点播，最终仍以脚本上报的 `course-finished` 为准。
					 */
					if (!total) {
						const nodes = Array.from(document.querySelectorAll('.video-catalog .catalog-list p'));
						if (nodes.length) {
							const activeIndex = nodes.findIndex((el) => el.classList.contains('active'));
							total = nodes.length;
							done = activeIndex > 0 ? activeIndex : 0;
						}
					}

					/**
					 * 继续教育：再用接口把 `done` 换成精确值
					 *
					 * 只靠 `p.active` 的下标估算，最后一节的 done 最多只能到 `total - 1`，
					 * `remaining` 永远不为 0 —— 桌面端就永远判不出「这门课学完了」，
					 * 批量刷课会一直挂在这一门上。
					 *
					 * `courseDetail` 里每节都带 `studyProcess`（0-100），≥100 就是学完了，
					 * 直接数它。数据源和脚本上报 `course-finished` 用的是同一份，不会打架。
					 *
					 * 只在顶层页发：hash 里有 `courseId` 才是顶层 SPA，播放器 iframe
					 * 是另一个域，路径根本不存在，发了也是白费一轮。
					 */
					/** 组装结果：同步分支和异步分支都要用 */
					const collect = () => {
						const active = document.querySelector('#prev_tab li.active, .prev_ul li.active');
						let id = '';
						try {
							id = new URL(location.href).searchParams.get('chapterId') || '';
						} catch (e) {
							id = '';
						}
						/** 继续教育的章节参数在 hash 里（`#/v_video?...&sectionId=xxx`） */
						if (!id) {
							try {
								const hashNow = String(location.hash || '');
								id = new URLSearchParams(hashNow.slice(hashNow.indexOf('?') + 1)).get('sectionId') || '';
							} catch (e) {
								id = '';
							}
						}
						return {
							total,
							done,
							remaining: total - done,
							activeTask: norm(active && active.textContent).slice(0, 20),
							chapterId: id,
							atLastChapter: !!lastChapterId && !!id && id === lastChapterId
						};
					};

					if (!total) return null;

					/**
					 * 继续教育：用接口把 `done` 换成精确值
					 *
					 * 只靠 `p.active` 的下标估算，最后一节的 done 最多只能到 `total - 1`，
					 * `remaining` 永远不为 0 —— 桌面端就永远判不出「这门课学完了」。
					 *
					 * `courseDetail` 里每节都带 `studyProcess`（0-100），≥100 就是学完了，
					 * 直接数它。数据源和脚本上报 `course-finished` 用的是同一份，不会打架。
					 *
					 * 只在顶层页发：hash 里有 `courseId` 才是顶层 SPA，播放器 iframe
					 * 是另一个域，路径根本不存在，发了也是白费一轮。
					 *
					 * 这里必须写 Promise 链而不是 `await`：`async` 会被降级成 helper，
					 * 那些 helper 不在页面里（见函数头部说明）。
					 */
					const hash = String(location.hash || '');
					const qIndex = hash.indexOf('?');
					const hashParams = new URLSearchParams(qIndex >= 0 ? hash.slice(qIndex + 1) : '');
					const courseId = hashParams.get('courseId') || '';
					if (!courseId) return collect();

					const token = sessionStorage.getItem('jwtToken') || '';
					const qs = new URLSearchParams({
						courseId: courseId,
						trainplanId: hashParams.get('trainplanId') || '',
						platformId: hashParams.get('platformId') || sessionStorage.getItem('platformId') || '',
						t: String(Date.now())
					});

					return fetch('/gp6/lms/stu/course/courseDetail?' + qs.toString(), {
						credentials: 'include',
						headers: token ? { hrttoken: token } : {}
					})
						.then((response) => response.json())
						.then((res) => {
							const chapterList = (res && res.data && res.data.course && res.data.course.chapter_list) || [];
							const sections: any[] = [];
							for (const chapter of chapterList) {
								for (const section of chapter.section_list || []) sections.push(section);
							}
							if (sections.length) {
								total = sections.length;
								done = sections.filter((item: any) => Number(item && item.studyProcess) >= 100).length;
							}
							/** 接口不通就保留上面按目录下标估的值 */
							return collect();
						})
						.catch(() => collect());
				})
				.catch(() => null);
			if (!detail) continue;
			chapters = { total: detail.total, done: detail.done, remaining: detail.remaining };
			activeTask = detail.activeTask;
			chapterId = detail.chapterId;
			atLastChapter = !!detail.atLastChapter;
			break;
		}

		if (!chapterId) {
			try {
				chapterId = new URL(page.url()).searchParams.get('chapterId') || '';
			} catch {
				chapterId = '';
			}
		}

		/**
		 * 2) 有没有媒体在播 + 脚本自己有没有撂挑子
		 *
		 * 刷课脚本推到最后一个章节的最后一个任务点时，会自己弹一条
		 * 「全部任务点已完成！」（`$modal.alert` + 系统通知）。
		 *
		 * **但这句文案基本读不到**：脚本的整套 UI 都挂在
		 * `wrapper.attachShadow({ mode: 'closed' })` 里（见 vendor 的 honghu 入口），
		 * shadow DOM 的文本不会出现在 `innerText` / `textContent` 中，closed 模式
		 * 连 `element.shadowRoot` 都拿不到。所以 `finished` 只能当「万一哪天脚本
		 * 改成普通弹层」的兼容信号，**不能作为完成判定的唯一依据** ——
		 * 真正的完成判定靠上面的章节目录（图标 + 剩余任务点数）。
		 */
		let playing = 0;
		let finished = false;
		let blocked = '';
		for (const frame of frames) {
			const snap = await frame
				.evaluate(() => {
					let n = 0;
					(Array.from(document.querySelectorAll('video,audio')) as HTMLMediaElement[]).forEach((media) => {
						if (!media.paused && !media.ended) n += 1;
					});
					const text = (document.body && document.body.innerText) || '';
					return {
						playing: n,
						finished: /全部任务点已完成/.test(text),
						blocked: /仍然有任务点未完成|请手动切换至未完成的章节|闯关模式/.test(text)
					};
				})
				.catch(() => null);
			if (!snap) continue;
			playing += snap.playing;
			if (snap.finished) finished = true;
			if (snap.blocked && !blocked) blocked = '仍有任务点未完成（脚本已停下）';
		}

		/**
		 * `scriptStopped` / `courseFinished` 已在函数开头算好：
		 *
		 * 要求「明确 inactive」并且已经过去 2 秒 —— 切章节时脚本会短暂断一下心跳，
		 * 卡在这 2 秒里判完成会把还没刷完的课记成已完成。
		 */

		return {
			playing,
			url: page.url(),
			chapterId,
			activeTask,
			chapters,
			/** 已经在目录最后一节：脚本只会往后推，到这儿就停住不动了 */
			atLastChapter,
			scriptStopped,
			courseFinished,
			finished,
			blocked
		};
	}

	/**
	 * 关掉当前课程（课程主页 + 它的学习页标签）
	 *
	 * 批量刷课一门刷完就关掉再点下一门，不关的话十几门课会堆出十几个标签，越刷越卡。
	 * **只关「某门课」的页**：`/mycourse/stu` 课程主页与 `studentstudy` / `knowledge/cards` 学习页；
	 * 平台的课程列表（个人主页）和本地导航页都留着 —— 下一门课还得在上面点。
	 */
	async closeCoursePages(): Promise<{ closed: number; kept: number }> {
		if (!this.browser) throw new Error('浏览器尚未启动');

		const serverPort = this.store?.server?.port || 15319;
		const pages = this.browser.pages().filter((item) => !item.isClosed());
		/** 学习页：`studentstudy` 与 `knowledge/cards`，这两类关掉就等于退出这门课 */
		const isStudyTab = (url: string) =>
			!!detectCoursePlatform(url) &&
			(/\/mycourse\/studentstudy/i.test(url) ||
				/\/knowledge\/(cards|studentstudy)/i.test(url) ||
				/** 继续教育：`#/v_video` 就是它的学习页 */
				/#\/v_video/i.test(url));
		const isCourseHome = (url: string) => !!detectCoursePlatform(url) && isCoursePageUrl(url);

		let closed = 0;
		const closedUrls: string[] = [];
		for (const page of pages) {
			const url = page.url();
			if (isBookmarksPageUrl(url, serverPort)) continue;
			if (!isStudyTab(url) && !isCourseHome(url)) continue;
			/** 至少留一张：全关掉浏览器就是空白页，下一门课没地方点 */
			if (pages.length - closed <= 1) {
				/**
				 * 浏览器里只剩这一张了，不能关
				 *
				 * 但也不能就这么留着 —— 留着等于这门课没退出去，下一门会在
				 * 学习页上找课程，必然点不动。这里把它导航回课程列表，
				 * 效果等同于「离开这门课」，列表页还在，下一门点得动。
				 */
				const platform = detectCoursePlatform(url);
				if (platform && platform.listUrl) {
					/**
					 * 继续教育的选课列表地址必须带 `trainplanId`，静态 listUrl 拼不出来 ——
					 * 拿手上这张课程页的 `trainplanId` 现拼一个，否则会被导航回「我的课程」
					 * 计划页，那里没有课程卡片，扩展脚本也接不上。
					 */
					let target = platform.listUrl;
					if (platform.id === 'chinahrt') {
						try {
							const q = new URLSearchParams(String(url).split('?')[1] || '');
							const trainplanId = q.get('trainplanId') || '';
							if (trainplanId) {
								target =
									'https://gp.chinahrt.com/index.html#/v_selected_course?' +
									new URLSearchParams({ trainplanId, platformId: q.get('platformId') || '' }).toString();
							}
						} catch {}
					}
					await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => undefined);
					closedUrls.push(`导航回列表：${url.slice(0, 60)}`);
					closed += 1;
				}
				break;
			}
			console.log(`[自动化] 主动关闭课程标签：${url.slice(0, 110)}`);
			await page.close().catch(() => {});
			closedUrls.push(url.slice(0, 90));
			closed += 1;
		}

		/**
		 * 关完把「个人主页 / 课程列表」记回来
		 *
		 * 下一门课要在它上面找 `data-hh-course` 标记；不记的话 `acquireAutomationPage`
		 * 可能挑到别的普通网页，进课就会报「列表里没有找到这门课」。
		 */
		const home = this.browser
			.pages()
			.filter((item) => !item.isClosed())
			.find((item) => !!detectCoursePlatform(item.url()) && !isStudyTab(item.url()) && !isCourseHome(item.url()));
		this.automationPage = home;
		this.automationPlatformId = '';
		/** 课程页已经关了，引用与地址都必须清掉：留着会让下一门课去重开上一门 */
		this.coursePage = undefined;
		this.courseHomeUrl = '';
		/**
		 * 脚本上报的状态与事件都要清掉
		 *
		 * 不清的话，上一门课刷完时留下的 `active: false` 和 `course-finished`
		 * 会一直生效：下一门课刚进去看到「脚本已停 / 课程已完成」就立刻判完成，
		 * 把没刷的课记成已完成。
		 */
		if (this.browser) extSyncRecords.delete(this.browser);
		if (closed) this.info(`[自动化] 已关闭 ${closed} 个课程标签：${closedUrls.join(' | ')}`);
		/**
		 * 一个都没关也必须留痕
		 *
		 * 课程页在被调用之前就自己跳走了（平台 302、脚本 reload、被导航去首页）时，
		 * 这里什么都匹配不到。以前是静默返回，日志上看起来就像「没人动过页面」，
		 * 实际上调用方的结论是「这门没有可刷内容」。
		 */ else
			this.info(
				`[自动化] 关闭课程页：没有匹配到课程页（当前 ${pages.map((item) => item.url().slice(0, 60)).join(' | ')}）`
			);

		return { closed, kept: pages.length - closed };
	}

	// ------------------------------------------------------------ 远程自动化

	/**
	 * 远程触发一次自动化脚本（登录类）
	 *
	 * 两个关键点：
	 * 1. 这些脚本内部用 `emit('script-error')` 报错，**不抛异常**（cx/zhs 全是这个写法）。
	 *    只 await run() 会把失败当成功，远程端看到「已完成」其实根本没登上，
	 *    所以必须临时挂监听，把错误收集起来转成 reject。
	 * 2. 配置来自手机端手填，需要按脚本声明的 configs 逐项校验（必填、类型），
	 *    不能直接把请求体原样塞进去。
	 */
	async runAutomationScript(options: {
		name: string;
		configs?: Record<string, any>;
	}): Promise<{ name: string; url: string; title: string; duration: number }> {
		if (!this.browser) throw new Error('浏览器尚未启动');

		const name = String((options && options.name) || '').trim();
		if (!name) throw new Error('缺少脚本名称');

		const script = AutomationScripts.find((item) => item.name === name || (item.aliases || []).includes(name));
		if (!script) throw new Error('未知的自动化脚本：' + name);

		const configs = this.buildAutomationConfig(script, (options && options.configs) || {});
		const page = await this.acquireAutomationPage();

		const errors: string[] = [];
		/** 验证码把自动化挡住了（需要人工介入）：结束时不收流光条，改成常显提示 */
		let captchaBlocked = false;
		const onError = (...args: any[]) => {
			const msg = args.map((item) => String(item)).join(' ');
			errors.push(msg);
			/** 验证码过不去时用户必须介入，标记下来让流光条保持常显 */
			if (/验证码/.test(msg)) captchaBlocked = true;
		};
		const onData = (...args: any[]) => this.info(...args);

		script.on('script-data', onData);
		script.on('script-error', onError);

		const startedAt = Date.now();
		/** 远程触发的自动化同样亮起流光，整段常显（中间可能要等验证码） */
		const overlay = getAutomationOverlay(this.browser);
		overlay?.show(`正在自动操作中 · ${name}`, true);
		try {
			this.info(`[远程] 开始执行自动化脚本：${name}（${page.url()}）`);
			/**
			 * AutomationScripts 是各脚本类型组成的联合，`run` 的 configs 被推导成
			 * 具体字面量类型；这里的配置是按脚本声明动态构造的，只能放宽类型。
			 */
			await (script.run as any)(page, configs, {
				ocrApiUrl: `http://localhost:${this.store?.server.port || 15319}/ocr`,
				ocrApiImageKey: 'image',
				detBackgroundKey: 'det_bg',
				detTargetKey: 'det_target'
			});
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			errors.push(msg);
			if (/验证码/.test(msg)) captchaBlocked = true;
		} finally {
			script.off('script-data', onData);
			script.off('script-error', onError);
			/**
			 * 验证码挡住了就不收提示
			 *
			 * 用户此刻必须去页面上手动点，流光条一消失他就不知道要干什么了。
			 * 换成常显并写清动作，直到他操作完（或关掉浏览器）。
			 */
			if (captchaBlocked) {
				overlay?.show('遇到验证码，请手动完成（勾选「下次自动登录」免验证）', true);
			} else {
				overlay?.hide();
			}
		}

		if (errors.length) {
			const message = errors.join('；');
			this.error('[远程] 自动化脚本失败：', message);
			throw new Error(ScriptWorker.getTransformedErrorMessage(message));
		}

		const url = page.url();
		const title = await page.title().catch(() => '');

		/**
		 * 登录脚本经常自己开新标签（滑块验证、扫码、单点登录都要跳），
		 * 结束时得重新认一下「登录后的落点在哪一页」，否则紧接着抽课程
		 * 还会抽旧页面，一门课都读不到。
		 */
		const landed = (this.browser?.pages() || []).find((item) => !item.isClosed() && detectCoursePlatform(item.url()));
		if (landed) this.automationPage = landed;
		const platform = detectCoursePlatform((landed || page).url());
		if (platform) this.automationPlatformId = platform.id;

		this.info(`[远程] 自动化脚本执行完成：${name} → ${title || url}`);
		return { name, url, title, duration: Date.now() - startedAt };
	}

	/**
	 * 读取当前平台课程列表
	 *
	 * `refresh` 为 true 时先打开平台课程页（登录完成后手机端点「刷新课程列表」走这条），
	 * 否则只在当前页面上抽取。抽取到的元素会就地打上 `data-hh-course` 标记，
	 * 之后「进入课程」按标记点击 —— 这样对纯 JS 跳转、没有 href 的卡片也有效。
	 *
	 * 读取过程会滚动列表触发懒加载，耗时且页面在动，所以整段常显流光提示；
	 * 这里用独立来源，避免和「自动程序 / 远程操作」的常显互相顶掉。
	 */
	async listCourses(options?: CourseListOptions): Promise<{
		platform: string;
		pageUrl: string;
		pageTitle: string;
		/** label 是课程类型角标（共享课 / 翻转课 / 公开课…），平台没标就为空 */
		courses: { id: string; name: string; url: string; label?: string }[];
		hint: string;
	}> {
		if (!this.browser) throw new Error('浏览器尚未启动');

		const overlay = getAutomationOverlay(this.browser);
		const source = 'course-read';
		overlay?.setSourceActive(source, '正在读取课程列表，请稍候', true);
		try {
			return await this.readCourseList(options);
		} finally {
			overlay?.setSourceActive(source, '', false);
		}
	}

	/**
	 * 继续教育第一步：读「我的课程」里的培训计划
	 *
	 * 课程挂在计划下面，计划页本身没有课程卡片。必须先让用户选计划，
	 * 才能按 `trainplanId` 去读该计划下的课程（第二步见 `listCourses`）。
	 *
	 * 只在当前页已经是继续教育域名时发接口请求；不是的话也**不导航用户正开着的页面**，
	 * 另开一张标签落到计划列表。正在刷课的页面更是碰都不碰。
	 */
	async listCoursePlans(options?: { refresh?: boolean }): Promise<{
		platform: string;
		plans: { id: string; name: string; platformId: string; finished: boolean }[];
		hint: string;
	}> {
		if (!this.browser) throw new Error('浏览器尚未启动');

		const empty = (platform: string, hint: string) => ({ platform: platform, plans: [], hint: hint });
		const overlay = getAutomationOverlay(this.browser);
		const source = 'course-read';
		overlay?.setSourceActive(source, '正在读取培训计划，请稍候', true);
		try {
			if (!(await this.waitAutomationReady(AUTOMATION_READY_TIMEOUT))) {
				return empty('', '登录脚本还没有执行完，暂时不能读取培训计划。请等登录成功后再试。');
			}

			let page = await this.acquireAutomationPage({ requirePlatform: true });
			page = await this.settlePlatformPage(page);
			const current = safePageUrl(page);
			if (isLoginPageUrl(current)) {
				return empty('chinahrt', '登录还没有完成（页面仍停在登录页），请先完成登录 / 安全验证。');
			}

			const detected = detectCoursePlatform(current) || this.rememberedPlatform() || (await this.platformFromCookies());
			if (detected && detected.id !== 'chinahrt') {
				return empty(detected.id, '当前平台不是继续教育，无需选择培训计划。');
			}

			if (!/(^|\.)chinahrt\.com$/i.test(hostOfUrl(current))) {
				if (!detected) {
					return empty('', '还没有检测到继续教育的登录状态，请先运行登录脚本（或打开继续教育页面）。');
				}
				const opened = await this.browser.newPage().catch(() => null);
				if (!opened) return empty('chinahrt', '无法打开继续教育页面，请稍后重试。');
				page = opened;
				this.automationPage = opened;
				this.info(`[远程] 打开继续教育「我的课程」：${CHINAHRT_PLAN_URL}`);
				await page.goto(CHINAHRT_PLAN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => undefined);
				await page.bringToFront().catch(() => {});
				await new Promise<void>((resolve) => setTimeout(resolve, 2000));
			}

			if (isLoginPageUrl(safePageUrl(page))) {
				return empty('chinahrt', '登录状态已失效，页面跳到了登录页。请重新登录后再选计划。');
			}

			const plans = await page.evaluate(fetchChinahrtPlansInPage).catch(() => []);
			this.info(`[远程] 继续教育计划：读到 ${plans.length} 个`);
			return plans.length
				? { platform: 'chinahrt', plans: plans, hint: '' }
				: empty('chinahrt', '没有读到培训计划。请确认浏览器已登录继续教育平台，或先在桌面端打开「我的课程」后重试。');
		} finally {
			overlay?.setSourceActive(source, '', false);
		}
	}

	private async readCourseList(options?: CourseListOptions): Promise<{
		platform: string;
		pageUrl: string;
		pageTitle: string;
		/** label 是课程类型角标（共享课 / 翻转课 / 公开课…），平台没标就为空 */
		courses: { id: string; name: string; url: string; label?: string }[];
		hint: string;
	}> {
		if (!this.browser) throw new Error('浏览器尚未启动');

		/**
		 * 必须先等启动时的登录脚本跑完再读。
		 *
		 * `launched` 是在登录脚本之前上报的：这时浏览器停在平台首页，页面上是一堆推荐卡片。
		 * 现在抽取会把这些不相干的首页内容当成课程列表展示，还会在登录流程没走完时
		 * 导航课程页，把脚本正在用的页面顶掉 —— 手机远程控制走的是同一个入口，同样需要等。
		 */
		if (!(await this.waitAutomationReady(AUTOMATION_READY_TIMEOUT))) {
			return {
				platform: '',
				pageUrl: '',
				pageTitle: '',
				courses: [],
				hint: '登录脚本还没有执行完，暂时不能读取课程列表。请等它跑完（页面上登录成功）后再读取。'
			};
		}

		const browser = this.browser;
		const wantRefresh = !options || options.refresh !== false;

		/**
		 * 只有导航页、也没有任何平台线索时，别急着开新标签：
		 * 那会留下一个永远读不到课的空白页，用户看到的就是「又莫名多了个空白网页」。
		 * 直接返回提示，让用户先去跑登录脚本。
		 */
		const serverPort = this.store?.server?.port || 15319;
		const hasUsablePage = browser
			.pages()
			.some((item) => !item.isClosed() && !isBookmarksPageUrl(item.url(), serverPort));
		if (!hasUsablePage) {
			const known = this.rememberedPlatform() || (await this.platformFromCookies());
			if (!known) {
				return {
					platform: '',
					pageUrl: '',
					pageTitle: '',
					courses: [],
					hint: '还没有检测到教学平台的登录状态，请先运行登录脚本（或在桌面端浏览器里打开课程列表）。'
				};
			}
		}

		let page = await this.acquireAutomationPage({ requirePlatform: true });

		/**
		 * 登录脚本结束 ≠ 登录完成：脚本把异常都吞成 `script-error`，智慧树登录成功后
		 * 也还要在 login → passport → www 之间跳几轮。自动刷课 / 手机端刚好在这一刻来读，
		 * 落在登录页上只会抽到空列表（还会把正在登录的标签导航走）。
		 * 先给跳转一个有限窗口；窗口用完仍没登录就明确说「登录还没完成」。
		 */
		page = await this.settlePlatformPage(page);
		if (isLoginPageUrl(safePageUrl(page))) {
			const loginPlatform = detectCoursePlatform(safePageUrl(page)) || this.rememberedPlatform();
			this.info(`[远程] 读取课程时页面仍停在登录页，暂不读取：${safePageUrl(page)}`);
			return {
				platform: loginPlatform?.id || '',
				pageUrl: safePageUrl(page),
				pageTitle: '',
				courses: [],
				hint: '登录还没有完成（页面仍停在登录页）。请先在浏览器里完成登录 / 安全验证，再点「刷新课程列表」重试。'
			};
		}

		/**
		 * 平台判定四层兜底：当前页 → 记住的上次平台 → Cookie 域 → 放弃。
		 *
		 * 「识别不到课程」最常见的原因不是没登录，而是拿到了一张空白页；
		 * 登录脚本跑完又常把临时标签关掉（扫码 / 单点登录流程），页面上一点痕迹都不剩。
		 * Cookie 是按 context 持久化的，只要还留着一个平台域名的 Cookie，
		 * 就知道该去哪个平台读课程。
		 */
		let platform =
			detectCoursePlatform(safePageUrl(page)) || this.rememberedPlatform() || (await this.platformFromCookies());

		/**
		 * 超星把「我的课程」整个放在 iframe 里（`i.chaoxing.com/base` 主文档只有导航），
		 * 主文档域名常常认不出平台，得连各 frame 的 URL 一起看。
		 */
		if (!platform) {
			for (const frame of pageFrames(page)) {
				const hit = detectCoursePlatform(safeFrameUrl(frame));
				if (hit) {
					platform = hit;
					break;
				}
			}
		}

		/**
		 * 超星：**每次**读课程前先点一次「课程」菜单
		 *
		 * 不能等到「抽不到」再点 —— 首页的课表 / 推荐位偶尔也能抽出几门假课程，
		 * 一旦抽到就跳过点击，表现就是一直停在首页、一门课都进不去。
		 */
		/**
		 * 判定出的平台和眼前这一页对不上时，先换一张同平台的标签
		 *
		 * 「记住的平台 / Cookie 推断」两道兜底都可能和用户实际开着的页面不一致
		 * （浏览器里留着上一个平台的旧标签，用户其实在新平台上）。后面几步都会
		 * `goto(listUrl)`，不先换页就会把用户正看着的那一页导航到旧平台，
		 * 表现就是「我明明开着新平台课程页，怎么跳到超星登录页了」。
		 */
		if (platform) page = await this.ensurePageOnPlatform(page, platform);

		if (platform && platform.id === 'chaoxing') {
			page = await this.openChaoxingCourseList(page);
			platform = detectCoursePlatform(safePageUrl(page)) || platform;
		}

		/**
		 * 继续教育：课程挂在培训计划下面，必须先选计划再读课程
		 *
		 * 传了 planId（选课弹窗第二步 / 自动刷课记住的计划）就直接按接口分页读全，
		 * 返回课程详情直链；没传时保留旧路径，兜底挑第一个有课的计划。
		 */
		if (platform && platform.id === 'chinahrt') {
			const planId = String((options && options.planId) || '').trim();
			const platformId = String((options && options.platformId) || '').trim();
			if (planId) {
				const byPlan = await this.readChinahrtCoursesByApi(page, planId, platformId);
				if (byPlan) {
					this.automationPage = byPlan.page;
					this.automationPlatformId = 'chinahrt';
					this.info(`[远程] 课程列表（继续教育·计划 ${planId}）：${byPlan.items.length} 门`);
					return {
						platform: 'chinahrt',
						pageUrl: byPlan.pageUrl,
						pageTitle: byPlan.pageTitle,
						courses: byPlan.items,
						hint: byPlan.items.length
							? ''
							: '这个计划下没有读到课程。请确认已经选课，或在浏览器里打开该计划的课程列表后重试。'
					};
				}
			} else {
				page = await this.openChinahrtCourseList(page);
				platform = detectCoursePlatform(safePageUrl(page)) || platform;
			}
		}

		const extract = async (target: Page | Frame) => {
			/** 先把列表滚到底：智慧树的共享课就藏在懒加载的第二批里 */
			await autoScrollForCourses(target);
			return target
				.evaluate(extractCoursesInPage, {
					platform: detectCoursePlatform(targetUrl(target))?.id || platform?.id || ''
				})
				.catch(() => undefined);
		};

		let items: { id: string; name: string; url: string; label?: string }[] = [];
		let pageTitle = '';
		let used: Page | Frame = page;

		/**
		 * 1) 先在已经开着的页面上抽，**不要**一上来就导航
		 *
		 * 登录脚本跑完常常就停在「我的课程」页，课程是全的；以前这里无条件先跳到平台首页，
		 * 等于把现成能用的页面顶掉，反而一门课都读不到。
		 *
		 * 例外是**平台首页**：它上面的推荐卡片会被当成课程（智慧树 www 首页实测 5 门），
		 * 而登录脚本判断「已登录」时正好把页面停在这里 —— 不跳过的话，
		 * 每次已登录启动都会「读到几门不相干的课」，目标课程永远找不到。
		 *
		 * 用户常同时开着课程页和视频页，所以主页面抽不到时再试其他平台标签（最多 4 个）。
		 */
		const pageIsHome = isPlatformHomeUrl(safePageUrl(page));
		const attempts: (Page | Frame)[] = pageIsHome ? [] : [page];
		browser.pages().forEach((item) => {
			if (item === page || item.isClosed() || attempts.length >= 4) return;
			if (!detectCoursePlatform(safePageUrl(item))) return;
			/** 登录页也在平台域名下，但上面没有课程：抽它只会污染页标题、浪费时间 */
			if (isLoginPageUrl(safePageUrl(item))) return;
			/** 首页同理：推荐卡片会冒充课程，交给下面的 listUrl 导航 */
			if (isPlatformHomeUrl(safePageUrl(item))) return;
			attempts.push(item);
		});

		/**
		 * 课程列表可能在 iframe 里（超星「我的课程」就是）：主文档抽不到时，
		 * 把候选页的 frame 也加进来试，顺序排在所有主文档之后（主文档优先，便宜）。
		 */
		const frameTargets: Frame[] = [];
		for (const source of attempts.slice() as Page[]) {
			for (const frame of pageFrames(source)) {
				if (frameTargets.length >= 6) break;
				if (frame === source.mainFrame()) continue;
				if (!detectCoursePlatform(safeFrameUrl(frame))) continue;
				if (isLoginPageUrl(safeFrameUrl(frame))) continue;
				/** 首页的 iframe 里也全是推荐位，不是课程列表 */
				if (isPlatformHomeUrl(safeFrameUrl(frame))) continue;
				frameTargets.push(frame);
			}
		}
		attempts.push(...frameTargets);

		for (const target of attempts) {
			const result = await extract(target);
			if (!result) continue;
			if (result.items.length) {
				items = result.items;
				pageTitle = result.pageTitle || pageTitle;
				used = target;
				break;
			}
			if (!pageTitle) pageTitle = result.pageTitle || '';
		}

		/**
		 * 2) 确实抽不到，才去打开课程列表页重试
		 *
		 * 只在用户主动刷新、或当前页根本不是网页时做；
		 * 静默探测（refresh=false）遇到普通网页就到此为止，不去打扰用户正在看的东西。
		 */
		const onBlankPage = !/^https?:/i.test(safePageUrl(page));
		/** 首页必须导航：停在首页时「抽不到课」是必然的，不能因为 refresh=false 就返回空列表 */
		if (!items.length && platform && (wantRefresh || onBlankPage || pageIsHome)) {
			const target = platform.listUrl;
			if (normalizeUrl(safePageUrl(page)) !== normalizeUrl(target)) {
				this.info(`[远程] 打开课程列表页：${target}`);
				await page
					.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 })
					.catch((e: any) => this.warn('[远程] 打开课程列表页失败：', String(e && e.message ? e.message : e)));
				/** 后台标签的渲染会被 Chromium 节流，抽列表前先顶到前台 */
				await page.bringToFront().catch(() => {});
			}

			platform = detectCoursePlatform(safePageUrl(page)) || platform;
			this.automationPlatformId = platform.id;
			/** 课程列表大多是异步渲染，直接抽取会抽到空列表（这里不依赖页面对象，页面被关也不会抛错） */
			await new Promise<void>((resolve) => setTimeout(resolve, 2500));

			/**
			 * 未登录 / 登录态失效时，课程页会被重定向回登录中心。
			 * 放在渲染等待之后判定：部分跳转是前端路由完成的，落地即查会漏掉。
			 * 这时课程列表一定为空，继续抽取只会得到「没读到课程」的误导提示。
			 */
			if (isLoginPageUrl(safePageUrl(page))) {
				this.info(`[远程] 课程页被跳转到登录页，停止读取：${safePageUrl(page)}`);
				return {
					platform: platform.id,
					pageUrl: safePageUrl(page),
					pageTitle: '',
					courses: [],
					hint: '登录状态已失效，课程页被跳转到了登录页。请在浏览器里重新登录（或运行登录脚本）后再点「刷新课程列表」。'
				};
			}

			/** 导航后 frame 会重建，必须重新收集（超星「我的课程」就在 iframe 里） */
			const collectTargets = (): (Page | Frame)[] => {
				const list: (Page | Frame)[] = [page];
				for (const frame of pageFrames(page)) {
					if (frame === page.mainFrame()) continue;
					if (!detectCoursePlatform(safeFrameUrl(frame))) continue;
					if (isLoginPageUrl(safeFrameUrl(frame))) continue;
					list.push(frame);
				}
				return list;
			};

			const collectFrom = async (targets: (Page | Frame)[]) => {
				for (const target of targets) {
					const result = await extract(target);
					if (!result) continue;
					if (result.items.length) {
						items = result.items;
						pageTitle = result.pageTitle || pageTitle;
						used = target;
						return;
					}
					if (!pageTitle) pageTitle = result.pageTitle || '';
				}
			};

			await collectFrom(collectTargets());

			/**
			 * 课程列表有可能是异步渲染出来的，再给两轮
			 *
			 * 「点课程菜单」已经在上面的 `openChaoxingCourseList` 里做过，
			 * 这里只负责等渲染，不重复点击。
			 */
			for (let attempt = 0; attempt < 2 && !items.length; attempt++) {
				await new Promise<void>((resolve) => setTimeout(resolve, 1500));

				/** 菜单偶尔会开新标签（个别版本），把新出现的平台页接过来 */
				const extra = browser
					.pages()
					.filter((item) => !item.isClosed() && item !== page)
					.filter((item) => !!detectCoursePlatform(safePageUrl(item)))
					.filter((item) => !isLoginPageUrl(safePageUrl(item)))
					.pop();
				if (extra) page = extra;

				await collectFrom(collectTargets());
			}
		}

		const finalPlatform = detectCoursePlatform(targetUrl(used)) || platform;
		if (items.length) {
			/** 抽到课程的那一页就是后续「进入课程」要点击的页面（frame 里抽到的就记它的宿主页） */
			this.automationPage = toPage(used);
			this.automationPlatformId = finalPlatform?.id || '';
		}

		const hint = items.length
			? ''
			: finalPlatform
			? `已识别为${finalPlatform.label}，但没读到课程（当前页面：${pageTitle || targetUrl(used)}）。` +
			  '课程页可能还没加载完，点「刷新课程列表」重试，或在桌面端浏览器里打开「我的课程」后再点刷新。'
			: '没有检测到教学平台的登录状态。请先在桌面端浏览器里完成登录（或运行登录脚本），再点「刷新课程列表」。';

		this.info(`[远程] 课程列表：识别到 ${items.length} 门课程（${finalPlatform?.id || '未知平台'}）`);
		return {
			platform: finalPlatform?.id || '',
			pageUrl: targetUrl(used),
			pageTitle,
			courses: items,
			hint
		};
	}

	/**
	 * 点开超星个人空间的「课程」菜单
	 *
	 * 侧边栏是异步渲染的：刚导航到 `/base` 时可能还没出来，所以分几轮找。
	 * 命中后用 Playwright 的 locator 做一次真实点击 —— SPA 菜单绑的是
	 * pointerdown / mouseup，脚本里的 `el.click()` 常常没反应。
	 * 顶层找不到就进 iframe 找：个别版本把菜单嵌在 frame 里。
	 *
	 * 打标记的逻辑（`markCourseMenuInPage`）只在**侧边栏内部**认「课程」：
	 * 侧边栏里没有这个菜单项就返回 miss、这里返回 false，页面保持原样。
	 * 这样「课程入口在主页正文」的账号不会被多点一下导航走。
	 */
	private async clickCourseEntry(page: Page): Promise<boolean> {
		/**
		 * 目标是个人空间页（`*chaoxing.com/base`），**不一定是 `page`**：
		 * 启动后手上那张自动化页可能是学习页、课程页或别的标签，
		 * 左侧「课程」菜单在另一张页上，只认 `page` 会一直找不到。
		 */
		const homeRx = /^https?:\/\/([^/]*\.)?chaoxing\.com\/base/i;
		const hosts = [page, ...(this.browser ? this.browser.pages() : [])]
			.filter((item, index, arr) => !item.isClosed() && arr.indexOf(item) === index)
			.filter((item) => homeRx.test(safePageUrl(item)));
		if (!hosts.length) {
			this.info('[远程] 没有超星个人空间页，跳过「课程」菜单');
			return false;
		}

		/** 侧边栏可能还在渲染：最多试两轮，别把「读一次列表」拖成一分钟 */
		for (let round = 0; round < 2; round++) {
			if (round) await new Promise<void>((resolve) => setTimeout(resolve, 1000));

			for (const host of hosts) {
				for (const target of [host, ...pageFrames(host)].slice(0, 8)) {
					/** 异常也要落到日志里：被 catch 吞掉的话，外部只能看到「根本没点」 */
					const result = String(
						(await target.evaluate(markCourseMenuInPage).catch((e: any) => 'error:' + String((e && e.message) || e))) ||
							''
					);
					if (!result.startsWith('ok:')) {
						this.info(`[远程] 课程菜单没点到：${result || '（无返回）'}`);
						continue;
					}
					this.info(`[远程] 课程菜单命中：${result}`);

					const locator = target.locator('[data-hh-course-menu="1"]').first();
					const clicked = await locator
						.click({ timeout: 5000 })
						.then(() => true)
						.catch(() => false);
					/** 真实点击被浮层挡住时，退回一次 DOM 事件 */
					if (!clicked) await locator.dispatchEvent('click').catch(() => undefined);

					/** 等 SPA 路由 / 内层 iframe 把课程列表渲染出来 */
					await new Promise<void>((resolve) => setTimeout(resolve, 2000));
					this.info('[远程] 已点击「课程」菜单，等待课程列表渲染');
					return true;
				}
			}
		}
		this.info('[远程] 没找到「课程」菜单入口，保持当前页面');
		return false;
	}

	/**
	 * 让手上这张标签属于判定出的平台，不属于就另开一张
	 *
	 * 「记住的平台 / Cookie 推断」两道兜底都可能和用户眼前这一页对不上：浏览器里
	 * 留着上一个平台的旧标签，用户其实在用新平台。后面的步骤会 `goto(listUrl)`，
	 * 不先换页就会把用户正看着的那一页导航到旧平台。
	 *
	 * 空白页 / 启动页没有内容可丢，仍复用，免得平白多出一个标签。
	 */
	private async ensurePageOnPlatform(page: Page, platform: { label: string; match: RegExp }): Promise<Page> {
		if (!this.browser) return page;

		const url = safePageUrl(page);
		/** 空白页 / 启动页：没有别的内容可丢，直接复用，免得平白多出一个标签 */
		if (!/^https?:/i.test(url)) return page;
		/** 已经在这一页所属平台的域名下：正常复用 */
		if (platform.match.test(hostOfUrl(url))) return page;

		const opened = await this.browser.newPage().catch(() => null);
		if (!opened) return page;

		this.info(`[远程] 当前页不属于${platform.label}，另开标签读取：${url.slice(0, 60)}`);
		this.automationPage = opened;
		return opened;
	}

	/**
	 * 超星：先落到个人空间，再点侧边栏的「课程」菜单
	 *
	 * 1. 已经在课程列表页（`mycourse/studentcourse`）：直接返回，不必再点；
	 * 2. 正在学习页（`studentstudy`）：同样不动 —— 那是正在刷课，导航走会打断；
	 * 3. 其余情况：先落到个人空间首页（`listUrl`），**侧边栏有「课程」菜单时**才点它。
	 *
	 * 用户的原话是「每次读取课程时先点一次旁边的课程」：个人空间首页只有
	 * 课表 / 推荐位，课程列在菜单后面，不点这一下永远是 0 门。
	 * 但有些账号的侧边栏压根没有「课程」，课程入口在主页正文里 —— 那种情况
	 * 保持当前页面直接抽取（`clickCourseEntry` 会返回 false），不能去点正文里
	 * 同名的模块，否则页面被导航走、反而读不到课程。
	 */
	private async openChaoxingCourseList(page: Page): Promise<Page> {
		const url = safePageUrl(page);
		if (/\/mycourse\/studentcourse/i.test(url)) return page;
		if (/\/mycourse\/studentstudy/i.test(url)) return page;

		if (!/\/base/i.test(url)) {
			const base = 'https://i.chaoxing.com/base';
			this.info(`[远程] 打开超星个人空间：${base}`);
			await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => undefined);
			await page.bringToFront().catch(() => undefined);
			await new Promise<void>((resolve) => setTimeout(resolve, 1500));
		}

		await this.clickCourseEntry(page);
		return page;
	}

	/**
	 * 继续教育第二步：按用户选中的计划，分页读该计划下的全部课程
	 *
	 * 课程列表是服务端分页，页面 DOM 只有当前页；所以这里直接走接口逐页拉，
	 * 每门课返回 `v_courseDetails` 直链，进课时不再依赖页面上的临时标记。
	 *
	 * 正在播放 / 课程详情页不改动当前页，只读接口；需要列表页时另开标签，避免打断播放器。
	 * 只读接口不需要改当前页 hash；只有在当前页不是选课列表时才切过去，
	 * 方便用户看到的列表与选课结果一致。
	 */
	private async readChinahrtCoursesByApi(
		page: Page,
		planId: string,
		platformId: string
	): Promise<{
		page: Page;
		pageUrl: string;
		pageTitle: string;
		items: { id: string; name: string; url: string; label?: string }[];
	} | null> {
		if (!this.browser) return null;

		let target = page;
		const current = safePageUrl(page);
		if (!/(^|\.)chinahrt\.com$/i.test(hostOfUrl(current))) {
			const opened = await this.browser.newPage().catch(() => null);
			if (!opened) return null;
			target = opened;
			this.automationPage = opened;
			await target.goto(CHINAHRT_PLAN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => undefined);
			await target.bringToFront().catch(() => {});
			await new Promise<void>((resolve) => setTimeout(resolve, 2000));
		} else if (/#\/v_(video|courseDetails)/i.test(current)) {
			/**
			 * 刷课页不打断，另开一张标签去读列表
			 *
			 * 新标签是 `about:blank`，必须先落到平台上再改 hash ——
			 * 在空白页上改 `location.hash` 等于什么都没做，后面那句
			 * `fetch('/gp6/…')` 也会因为相对地址没有主机而直接失败，
			 * 表现就是「正在播放时刷新课程列表，永远读到 0 门」。
			 */
			const opened = await this.browser.newPage().catch(() => null);
			if (!opened) return null;
			target = opened;
			this.automationPage = opened;
			await target
				.goto(CHINAHRT_PLAN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 })
				.catch(() => undefined);
			await target.bringToFront().catch(() => {});
			await new Promise<void>((resolve) => setTimeout(resolve, 1800));
		}

		if (isLoginPageUrl(safePageUrl(target))) return null;

		const desiredHash =
			'#/v_selected_course?' + new URLSearchParams({ trainplanId: planId, platformId: platformId }).toString();
		const targetUrl = safePageUrl(target);
		let hashNow = '';
		try {
			hashNow = new URL(targetUrl).hash;
		} catch (e) {
			hashNow = '';
		}
		if (hashNow !== desiredHash) {
			await target
				.evaluate((hash: string) => {
					location.hash = hash;
				}, desiredHash)
				.catch(() => undefined);
			await target.bringToFront().catch(() => {});
			/** 前端路由 + 列表接口异步渲染，留一拍 */
			await new Promise<void>((resolve) => setTimeout(resolve, 1800));
		}

		const result = await target
			.evaluate(fetchChinahrtCoursesInPage, { trainplanId: planId, platformId: platformId })
			.catch(() => null);
		if (!result) return null;

		return {
			page: target,
			pageUrl: safePageUrl(target),
			pageTitle: await target.title().catch(() => ''),
			items: result.items
		};
	}

	/**
	 * 确保手上这张标签停在继续教育的选课列表
	 *
	 * 真实点击卡片必须有一张列表页。优先复用浏览器里已经开着的列表标签；
	 * 当前页在播放 / 详情页时另开一张，绝不能把正在播的视频顶掉。
	 */
	private async ensureChinahrtListPage(page: Page, suppliedUrl: string): Promise<Page> {
		if (/#\/v_selected_course/i.test(safePageUrl(page))) return page;

		if (this.browser) {
			const existing = this.browser
				.pages()
				.find((item) => !item.isClosed() && /#\/v_selected_course/i.test(safePageUrl(item)));
			if (existing) {
				await existing.bringToFront().catch(() => {});
				return existing;
			}
		}

		/** 计划 id 只能从直链里拿：接口读课程时拼的就是这个地址 */
		let listUrl = CHINAHRT_PLAN_URL;
		const hashIndex = suppliedUrl.indexOf('#');
		if (hashIndex >= 0) {
			try {
				const hash = suppliedUrl.slice(hashIndex);
				const q = new URLSearchParams(hash.indexOf('?') >= 0 ? hash.slice(hash.indexOf('?') + 1) : '');
				const trainplanId = q.get('trainplanId') || '';
				const platformId = q.get('platformId') || '';
				if (trainplanId) {
					listUrl =
						'https://gp.chinahrt.com/index.html#/v_selected_course?' +
						new URLSearchParams({ trainplanId, platformId }).toString();
				}
			} catch (e) {}
		}

		let target = page;
		const current = safePageUrl(page);
		if (!/(^|\.)chinahrt\.com$/i.test(hostOfUrl(current)) || /#\/v_(video|courseDetails)/i.test(current)) {
			const opened = await this.browser?.newPage().catch(() => null);
			if (opened) target = opened;
		}

		this.info(`[远程] 打开继续教育选课列表：${listUrl}`);
		await target.goto(listUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => undefined);
		await target.bringToFront().catch(() => {});
		/** 列表是接口异步渲染，留一拍再找卡片 */
		await new Promise<void>((resolve) => setTimeout(resolve, 2500));
		/** 记住这张列表页：下一门进课还从这里点，别再去别处找 */
		this.automationPage = target;
		return target;
	}

	/**
	 * 在选课列表里找到目标课程的卡片，需要时点「下一页」
	 *
	 * 列表服务端分页（每页 20 门），42 门课要翻 3 页；只在当前页找的话，
	 * 第二页之后的课永远点不到。上限 8 页足够覆盖常见计划，也避免死循环。
	 */
	private async findChinahrtCard(page: Page, courseName: string): Promise<ElementHandle | null> {
		for (let round = 0; round < 8; round++) {
			const hit = await page.evaluate(locateChinahrtCardInPage, { name: courseName }).catch(() => null);
			if (hit) {
				const cards = await page.$$('.course-list li').catch(() => [] as ElementHandle[]);
				const card = cards[hit.index];
				if (card) {
					this.info(`[远程] 课程卡片已定位（第 ${round + 1} 页）：${hit.name}`);
					return card;
				}
			}
			const turned = await page.evaluate(clickChinahrtNextPageInPage).catch(() => false);
			if (!turned) break;
			await new Promise<void>((resolve) => setTimeout(resolve, 2000));
		}
		return null;
	}

	/**
	 * 继续教育：让落地的详情 / 学习页「整页加载」一次
	 *
	 * 平台的课程切换全是 hash 路由（`#/v_courseDetails` → `#/v_video`），而扩展的
	 * 脚本引擎只在文档加载时匹配路由。只做 hash 跳转的话，学习脚本不会启动：
	 * 视频能播（平台自己播），但脚本不接管、也不上报运行状态，桌面端的流光就不亮。
	 *
	 * 这里轮询当前地址：
	 *   - 落到 `#/v_video`：重载一次就能让学习脚本启动（实测重载后立刻开始上报）；
	 *   - 停在 `#/v_courseDetails`：先重载让详情脚本跑起来，它会自动切到第一节。
	 */
	private async settleChinahrtStudyPage(page: Page): Promise<boolean> {
		let reloadedDetail = false;
		for (let round = 0; round < 12; round++) {
			if (page.isClosed()) return false;
			const url = safePageUrl(page);

			if (/#\/v_video/i.test(url)) {
				this.info('[远程] 继续教育：学习页整页加载，让学习脚本接管');
				await page
					.reload({ waitUntil: 'domcontentloaded', timeout: 45000 })
					.catch((e: any) => this.warn('[远程] 学习页重载失败：', String(e && e.message ? e.message : e)));
				/** 播放器与目录都是异步渲染，留一拍再交给上层读状态 */
				await new Promise<void>((resolve) => setTimeout(resolve, 3000));
				return true;
			}

			if (/#\/v_courseDetails/i.test(url)) {
				if (!reloadedDetail) {
					reloadedDetail = true;
					this.info('[远程] 继续教育：详情页整页加载，让详情脚本自动进入第一节');
					await page
						.reload({ waitUntil: 'domcontentloaded', timeout: 45000 })
						.catch((e: any) => this.warn('[远程] 详情页重载失败：', String(e && e.message ? e.message : e)));
					await new Promise<void>((resolve) => setTimeout(resolve, 3000));
					continue;
				}
				/** 重载过仍停在详情页：交给上层，不要把时间耗在这里 */
				return /#\/v_courseDetails/i.test(safePageUrl(page));
			}

			await new Promise<void>((resolve) => setTimeout(resolve, 1000));
		}
		return /#\/v_video/i.test(safePageUrl(page));
	}

	/**
	 * 继续教育：进入「培训计划」下的选课列表
	 *
	 * 它的 `listUrl` 只能写「我的课程」（`#/v_trainplan_list`：培训计划列表），
	 * 那一页上没有任何课程卡片；真正的课程列表是
	 * `#/v_selected_course?trainplanId=…&platformId=…`，而 `trainplanId` 是动态 id，
	 * 静态地址拼不出来 —— 只能先取计划再进。
	 *
	 * 走接口而不是点 DOM：计划卡片的入口文案各站不同（立即选课 / 继续学习 /
	 * 查看详情），点错就落到介绍页；接口拿到 id 直接改 hash 最稳。
	 *
	 * 顺带用 `selected_course` 探一下计划里到底有没有课：有些计划只是报了名、
	 * 一门课都没选，进去是空列表，白等一轮渲染。多个计划时取第一个「有课」的。
	 */
	private async openChinahrtCourseList(page: Page): Promise<Page> {
		const currentUrl = safePageUrl(page);
		/** 已经站在选课列表上：什么都不用做，更不要动用户正看着的页面 */
		if (/#\/v_selected_course/i.test(currentUrl)) return page;

		/**
		 * 正在刷课（`#/v_video`）或在课程详情页（`#/v_courseDetails`）：一律不动
		 *
		 * 这里哪怕只改 hash 也会让播放器重新加载，等于把正在播的视频打断。
		 * 交给调用方去抽当前页，抽不到就提示用户回课程列表即可。
		 */
		if (/#\/v_(video|courseDetails)/i.test(currentUrl)) return page;

		const planUrl = 'https://gp.chinahrt.com/index.html#/v_trainplan_list';
		if (!/(^|\.)chinahrt\.com$/i.test(hostOfUrl(safePageUrl(page)))) {
			this.info(`[远程] 打开继续教育「我的课程」：${planUrl}`);
			await page.goto(planUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => undefined);
			await page.bringToFront().catch(() => undefined);
			/** 前端路由 + 计划接口都是异步的，给一拍的渲染时间 */
			await new Promise<void>((resolve) => setTimeout(resolve, 2000));
		}

		/**
		 * 页面内只能用 Promise 链：这里若写 async/await，es2016 会降级出 `__awaiter`，
		 * 页面里没有这个 helper，evaluate 抛错后被 catch 吞掉，最后总是「没找到计划」。
		 */
		const plan = await page
			.evaluate(() => {
				const clean = (value: any) => String(value == null ? '' : value).trim();
				let token = '';
				try {
					token = sessionStorage.getItem('jwtToken') || '';
				} catch (e) {
					token = '';
				}
				const headers: { [key: string]: string } = token ? { hrttoken: token } : {};
				const getJson = (url: string) =>
					fetch(url, { credentials: 'include', headers: headers })
						.then((response) => response.json())
						.catch(() => null);

				return getJson('/gp6/lms/stu/trainplan/list?isFinish=0&t=' + Date.now()).then((res: any) => {
					const plans = (res && res.data && res.data.listData) || [];
					const tryPlan = (index: number): Promise<any> => {
						if (index >= plans.length || index >= 5) return Promise.resolve(null);
						const item = plans[index];
						const trainplanId = clean(item && item.id);
						if (!trainplanId) return tryPlan(index + 1);
						const platformId = clean(item && (item.platform_id || item.platformId));
						const qs = new URLSearchParams({
							trainplanId: trainplanId,
							platformId: platformId,
							curPage: '1',
							pageSize: '100',
							selectCourseClassId: '',
							classType: '',
							learnFinish: '',
							sortField: '1',
							sortType: 'DESC',
							t: String(Date.now())
						});
						return getJson('/gp6/lms/stu/trainplanCourseHandle/selected_course?' + qs.toString()).then(
							(listRes: any) => {
								const list = (listRes && listRes.data && listRes.data.courseStudyList) || [];
								return list.length ? { trainplanId: trainplanId, platformId: platformId } : tryPlan(index + 1);
							}
						);
					};
					return tryPlan(0);
				});
			})
			.catch(() => null);

		if (!plan) {
			this.info('[远程] 继续教育：没有找到已选课的计划，停在「我的课程」');
			return page;
		}

		const hash =
			'#/v_selected_course?' +
			new URLSearchParams({ trainplanId: plan.trainplanId, platformId: plan.platformId }).toString();
		this.info(`[远程] 进入继续教育选课列表：${plan.trainplanId}`);
		/** 只改 hash：同站前端路由，不需要整页刷新，也不会弹新标签 */
		await page
			.evaluate((h: string) => {
				location.hash = h;
			}, hash)
			.catch(() => undefined);
		await page.bringToFront().catch(() => undefined);
		await new Promise<void>((resolve) => setTimeout(resolve, 2500));
		return page;
	}

	/** 进入指定课程（列表项由 listCourses 打标记，这里按标记点击或直接跳转） */
	async enterCourse(options: {
		id: string;
		name?: string;
		/** 课程直链：继续教育按接口分页读课程时拿不到 DOM 标记，只能靠这个地址进课 */
		url?: string;
	}): Promise<{ url: string; title: string; moved: boolean }> {
		if (!this.browser) throw new Error('浏览器尚未启动');
		/**
		 * 换课开始：先清掉上一门课残留的同步记录
		 *
		 * `course-finished` 是「这门课刷完了」的结论，一旦串到下一门，
		 * 下一门刚进去就会被判完成、直接记成已完成。`closeCoursePages` 也会清，
		 * 但远程/定时可以绕过它直接调进课，这里必须再兜一道。
		 */
		extSyncRecords.delete(this.browser);
		/** 进课要点列表、等跳转，属于「正在自动操作」 */
		getAutomationOverlay(this.browser)?.pulse();

		const id = String((options && options.id) || '').trim();
		if (!id) throw new Error('缺少课程标识');

		/**
		 * 和读课程列表同一个门槛：启动时的登录脚本没跑完之前不能进课。
		 *
		 * 手机端可能还拿着上一轮的课程列表来点，这时页面停在首页或登录页，
		 * 直接抽取点击会抢走登录脚本正在用的标签，还会把用户送进不相干的页面。
		 * 这里不做长等待：远程进课只给了 90 秒，等 5 分钟只会先超时。
		 * 立刻返回明确原因，用户等登录完成后再点一次即可。
		 */
		if (!this.automationReady) {
			throw new Error('登录脚本还没有执行完，暂时不能进入课程。请等它跑完（页面上登录成功）后再进入。');
		}

		const wantName = String((options && options.name) || '').trim();
		/** 直链只作兜底：继续教育必须真实点击卡片，靠它记着 trainplanId 找回列表 */
		const suppliedUrl = String((options && options.url) || '').trim();

		/** 优先用读课程列表那一页：上面的 `data-hh-course` 标记就是在这里打的 */
		let page = await this.acquireAutomationPage();

		/**
		 * 同一个登录陷阱：智慧树登录中心也在平台域名下，会被当成课程页。
		 * 登录没完成时进课只会在登录表单上找课程卡片，点也点不动，
		 * 用户看到的却是「点了课程但没跳转」，所以这里直接说清楚原因。
		 */
		if (isLoginPageUrl(safePageUrl(page))) {
			throw new Error('登录还没有完成，暂时不能进入课程。请先在浏览器里完成登录 / 安全验证，再进入。');
		}

		/**
		 * 继续教育：先回到选课列表，按课程名找到卡片
		 *
		 * 这个平台的详情页只能由卡片上的 `goCourseDetail()` 打开：直接拼
		 * `#/v_courseDetails?…` 开新标签会被路由守卫弹回列表，表现就是
		 * 「点了课程却跳到了错误的地方」。所以进课一律走真实点击。
		 *
		 * 列表是服务端分页的，目标课程可能不在当前页：这里先定位，找不到
		 * 就点「下一页」继续翻（最多 8 页）。
		 */
		let chinahrtCard: ElementHandle | null = null;
		const entryPlatform =
			detectCoursePlatform(safePageUrl(page)) ||
			/** 手上是空白页时，直链本身就是最可靠的平台线索 */
			detectCoursePlatform(suppliedUrl) ||
			this.rememberedPlatform();
		if (wantName && entryPlatform && entryPlatform.id === 'chinahrt') {
			page = await this.ensureChinahrtListPage(page, suppliedUrl);
			chinahrtCard = await this.findChinahrtCard(page, wantName);
			if (!chinahrtCard) {
				this.warn('[远程] 继续教育：列表里没有找到课程卡片，退回直链进入（可能被弹回列表）');
			}
		}

		/**
		 * 标记可能打在 iframe 里（超星「我的课程」整个在 mooc2-ans 的 iframe 内），
		 * 主文档 `page.$` 一定找不到，必须逐个 frame 找。
		 */
		const findMarked = async (which: string): Promise<{ handle: ElementHandle | null; frame: Frame | null }> => {
			const direct = await page.$(`[data-hh-course="${which}"]`).catch(() => null);
			if (direct) return { handle: direct, frame: null };
			for (const frame of page.frames()) {
				if (frame === page.mainFrame()) continue;
				const found = await frame.$(`[data-hh-course="${which}"]`).catch(() => null);
				if (found) return { handle: found, frame: frame };
			}
			return { handle: null, frame: null };
		};

		const located = chinahrtCard
			? { handle: chinahrtCard, frame: null as Frame | null }
			: await findMarked(id);
		let handle: ElementHandle | null = located.handle;
		/** 抽到课程的 frame：重定位抽取要在同一个 frame 里做，否则抽到的是另一份 DOM */
		let courseFrame: Frame | null = located.frame;
		/** 已定位到卡片时不要预置直链，否则会跳过真实点击 */
		let directUrl = !chinahrtCard && /^https?:/i.test(suppliedUrl) ? suppliedUrl : '';

		/**
		 * 每轮抽课都会重新编号（c1/c2/…），手机端如果还拿着上一轮的列表来点，
		 * 标记可能已经指到别的课程上。名字对不上就按名字重找，别把用户送进错误的课。
		 */
		if (handle && wantName) {
			/** 新标记自带课程名：精确比对，避免子串误判（多门课名字只差个后缀） */
			const markedName = String((await handle.getAttribute('data-hh-course-name').catch(() => '')) || '').trim();
			if (markedName) {
				if (markedName !== wantName) {
					this.warn(`[远程] 课程标记与名称不一致（标记：${markedName}，期望：${wantName}），按名称重新定位`);
					handle = null;
				}
			} else {
				const marked = ((await handle.textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
				if (marked && marked.indexOf(wantName) === -1 && wantName.indexOf(marked) === -1) {
					this.warn(`[远程] 课程标记与名称不一致（标记：${marked}，期望：${wantName}），按名称重新定位`);
					handle = null;
				}
			}
		}

		if (!handle && !directUrl) {
			/**
			 * 页面在中途刷新/跳转过，之前的标记就没了。
			 * 按课程名重新抽取一次再定位，比直接报「列表过期」体验好得多
			 * （用户刚登录完就点课程时，课程页的异步渲染经常刚好重载一次）。
			 */
			const name = wantName;
			/**
			 * 重新抽取的目标：优先原来那个 frame；没有就主文档 + 各 frame 依次试。
			 */
			const extractTargets: (Page | Frame)[] = courseFrame ? [courseFrame] : [page];
			if (!courseFrame) {
				for (const frame of page.frames()) {
					if (frame === page.mainFrame()) continue;
					if (!detectCoursePlatform(frame.url())) continue;
					extractTargets.push(frame);
				}
			}

			let again: Awaited<ReturnType<typeof extractCoursesInPage>> | undefined;
			let againFrame: Frame | null = courseFrame;
			for (const target of extractTargets) {
				/** 懒加载列表（智慧树共享课）不滚到底抽不到，重定位前同样先滚 */
				await autoScrollForCourses(target);
				const result = await target
					.evaluate(extractCoursesInPage, {
						platform: detectCoursePlatform(target.url())?.id || ''
					})
					.catch(() => undefined);
				if (result && result.items.length) {
					again = result;
					againFrame = target === page ? null : (target as Frame);
					break;
				}
			}
			if (!again) throw new Error('课程列表已过期，请重新刷新课程列表');
			/**
			 * 同一门课会同时挂「AI智课」和「共享课」两个班，课程名完全一样。
			 * 先按原标记的序号取（卡片顺序在同一页面里稳定），名字对得上才用，
			 * 否则才退到「第一个同名」，避免点共享课结果进了 AI 智课。
			 */
			const seq = /^c(\d+)$/.exec(id);
			const sameIndex = seq ? again.items[Number(seq[1]) - 1] : undefined;
			const hit =
				(sameIndex && sameIndex.name === name ? sameIndex : undefined) ||
				(name ? again.items.find((item) => item.name === name) : undefined);
			if (hit) {
				directUrl = hit.url;
				handle = againFrame
					? await againFrame.$(`[data-hh-course="${hit.id}"]`).catch(() => null)
					: await page.$(`[data-hh-course="${hit.id}"]`).catch(() => null);
				if (againFrame) courseFrame = againFrame;
			}
			if (!directUrl && !handle) throw new Error('课程列表已过期，请重新刷新课程列表');
		}

		const before = this.browser.pages().length;
		/** 点击前的地址：点完要拿它比一次，确认页面真的动了 */
		const urlBefore = page.url();
		/**
		 * 进入后的课程页单独记，**不覆盖 `automationPage`**：
		 * 那个字段是「课程列表页」，被课程页顶掉的话，下次读列表会去课程页里找课，一门都找不到。
		 */
		let enteredPage: Page | null = null;
		/** 页面到底有没有动过；false 表示「点了但什么都没发生」，调用方不能当成功 */
		let moved = false;

		/** 有直链就按 URL 进入（超星），没有才能靠点击（智慧树） */
		let linkTarget = directUrl;
		if (!linkTarget) {
			const rawHref = await handle!.getAttribute('href');
			if (rawHref && /^https?:/i.test(rawHref.trim())) linkTarget = new URL(rawHref.trim(), page.url()).href;
		}

		if (linkTarget) {
			this.info(`[远程] 进入课程：${linkTarget}`);
			/**
			 * 继续教育：必须在**列表页里改 hash** 进详情
			 *
			 * 平台详情页是 SPA 内部路由，直接新开标签打开 `#/v_courseDetails?…`
			 * 时路由守卫找不到列表上下文，几秒后会把页面弹回 `#/v_selected_course`
			 * —— 表现就是「点了课程，跳转到了错误的地方（又回到列表）」。
			 * 复用列表标签改 hash 与用户在平台里点卡片的效果一致，详情页才能留住。
			 *
			 * 代价是列表页被顶掉，但读课程走接口、不依赖 DOM，下一门会自动切回列表。
			 */
			const linkPlatform = detectCoursePlatform(linkTarget);
			if (linkPlatform && linkPlatform.id === 'chinahrt') {
				const hashIndex = linkTarget.indexOf('#');
				const hashTarget = hashIndex >= 0 ? linkTarget.slice(hashIndex) : '';
				/** 优先用同站的列表标签，没有就新建一张 */
				const host =
					[page, ...this.browser.pages()]
						.filter((item) => !item.isClosed())
						.find((item) => /(^|\.)chinahrt\.com$/i.test(hostOfUrl(safePageUrl(item)))) || page;
				await host.bringToFront().catch(() => undefined);
				/** 空白页（刚启动 / 刚新开）没有 SPA 可路由，先落到平台上再改 hash */
				if (!/^https:/i.test(safePageUrl(host))) {
					await host
						.goto(CHINAHRT_PLAN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 })
						.catch(() => undefined);
					await new Promise<void>((resolve) => setTimeout(resolve, 1500));
				}
				await host
					.evaluate((hash: string) => {
						location.hash = hash;
					}, hashTarget)
					.catch((e: any) => this.warn('[远程] 继续教育切详情失败：', String(e && e.message ? e.message : e)));
				/** SPA 路由要等详情页接口回来，太早读状态会读到列表页的 DOM */
				await new Promise<void>((resolve) => setTimeout(resolve, 2500));
				enteredPage = host;
				moved = /#\/v_(courseDetails|video)/i.test(safePageUrl(host));
				/** 同样是 hash 跳转：必须整页加载一次，扩展的学习脚本才会启动 */
				if (moved) await this.settleChinahrtStudyPage(host);
			} else {
				/**
				 * 新开标签进入：课程列表页得留着，用户才能接着点下一门
				 * （以前直接 `page.goto` 会把列表页顶掉，想换门课只能手工退回来）。
				 */
				const tab = await page
					.context()
					.newPage()
					.catch(() => null);
				if (tab) {
					await tab
						.goto(linkTarget, { waitUntil: 'domcontentloaded', timeout: 45000 })
						.catch((e: any) => this.warn('[远程] 打开课程页失败：', String(e && e.message ? e.message : e)));
					enteredPage = tab;
				} else {
					await page.goto(linkTarget, { waitUntil: 'domcontentloaded', timeout: 45000 });
					enteredPage = page;
				}
				moved = true;
			}
		} else {
			/** 没有 href 的卡片（Vue/React 站点靠 click 跳转）只能点 */
			this.info('[远程] 课程卡片无直链，改为点击进入');
			/**
			 * 有些站点会在卡片上方盖一层透明 div（智慧树 AI 教学中心就是），
			 * Playwright 的真实鼠标点击会被它拦下并一直重试到超时。
			 * 先探一次是否被遮挡：被遮挡就直接派发 click，省掉几秒空等。
			 */
			/**
			 * 有些站点的卡片整体不可点，入口只在卡片内的一块区域
			 * （继续教育：点中心会落在进度条上，那里没有任何 click 监听）
			 */
			const areaSelector = CARD_CLICK_AREA[detectCoursePlatform(page.url())?.id || ''];
			const area = areaSelector ? await handle!.$(areaSelector).catch(() => null) : null;
			/** 有专属点击区域就点它，否则点卡片本身 */
			const clickTarget = area || handle!;
			const clickPlatformId = detectCoursePlatform(page.url())?.id || '';

			const covered = await clickTarget
				.evaluate((el) => {
					const box = (el as HTMLElement).getBoundingClientRect();
					const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
					return !!top && top !== el && !el.contains(top);
				})
				.catch(() => false);

			/**
			 * 继续教育必须走真实鼠标点击
			 *
			 * 详情页由卡片的 `goCourseDetail()` 打开，脚本派发 click 常常触发不到
			 * Vue 的渲染委托（表现为点了没反应）。所以这里即使探到「被遮挡」也优先
			 * 用 Playwright 的真实点击（`force` 只跳过可操作性检查，事件仍是真鼠标事件）。
			 */
			if (covered && clickPlatformId !== 'chinahrt') {
				this.warn('[远程] 课程卡片被透明层遮挡，改用脚本派发点击');
				await clickTarget.evaluate((el) => (el as HTMLElement).click()).catch(() => {});
			} else {
				await clickTarget
					.click({ timeout: 4000, force: clickPlatformId === 'chinahrt' })
					.catch(() => clickTarget.evaluate((el) => (el as HTMLElement).click()).catch(() => {}));
			}
			await page.waitForTimeout(3000);

			/** 只有「新开了标签」或「当前页地址变了」才算真的进去了 */
			moved = this.browser.pages().length > before || page.url() !== urlBefore;
			if (moved) enteredPage = await this.pickEnteredPage(page, before);

			/**
			 * 继续教育：封面悬浮层 `span.bg` 才是最稳的入口
			 *
			 * 点标题栏没反应时（个别卡片把监听只挂在封面上）再补一次真实点击，
			 * 仍然用 Playwright 的鼠标事件，而不是 `el.click()`。
			 */
			if (!moved && clickPlatformId === 'chinahrt') {
				const cover = await handle!.$('span.bg').catch(() => null);
				if (cover) {
					this.info('[远程] 继续教育：改点封面进入');
					await cover
						.click({ timeout: 4000, force: true })
						.catch(() => cover.evaluate((el) => (el as HTMLElement).click()).catch(() => {}));
					await page.waitForTimeout(3000);
					moved = this.browser.pages().length > before || page.url() !== urlBefore;
					if (moved) enteredPage = await this.pickEnteredPage(page, before);
				}
			}

			/**
			 * 继续教育：进课落地后强制整页加载一次
			 *
			 * 这个平台全是 hash 路由，而扩展的脚本只在**整页加载**时匹配路由：
			 * 点卡片只产生一次 hash 变化，`#/v_video` 的学习脚本永远不会启动 ——
			 * 表现就是「视频照样播、脚本不接管、流光不亮」。
			 * 实测：hash 进入后 0 条状态上报；同一地址整页刷新后立刻开始每 20 秒上报。
			 *
			 * 所以等它落到详情 / 学习页后重载一次，让扩展在新文档上匹配到路由。
			 * 刚进课，重载不会丢掉已看的进度。
			 */
			if (clickPlatformId === 'chinahrt') {
				const settled = await this.settleChinahrtStudyPage(enteredPage || page);
				if (settled) moved = true;
			}

			/**
			 * 卡片本身不跳转的站点（智慧树共享课）：
			 * 真正的入口是卡片里的「继续学习」按钮，再点一次。
			 */
			if (!moved) {
				this.warn('[远程] 点击课程卡片后页面没有变化，改点卡片内的入口按钮');
				const entry = await handle!
					.evaluate(findCourseEntryInPage)
					.catch(() => null as { href: string; text: string } | null);

				if (entry && entry.href) {
					const href = new URL(entry.href, page.url()).href;
					this.info(`[远程] 使用卡片内链接进入：${href}`);
					const tab = await page
						.context()
						.newPage()
						.catch(() => null);
					if (tab) {
						let opened = true;
						try {
							await tab.goto(href, { waitUntil: 'domcontentloaded', timeout: 45000 });
						} catch (e: any) {
							opened = false;
							this.warn('[远程] 打开课程页失败：', String(e && e.message ? e.message : e));
						}
						if (opened) {
							enteredPage = tab;
							moved = true;
						} else {
							/** 打不开就关掉空白标签，别把「假成功」和一张空网页一起留给用户 */
							await tab.close().catch(() => {});
						}
					} else {
						await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 45000 });
						enteredPage = page;
						moved = true;
					}
				} else if (entry) {
					this.info(`[远程] 已点「${entry.text || '进入'}」，等待跳转…`);
					await page.waitForTimeout(3500);
					moved = this.browser.pages().length > before || page.url() !== urlBefore;
					if (moved) enteredPage = await this.pickEnteredPage(page, before);
				}
			}

			if (!moved) this.warn('[远程] 卡片内也没有可点的入口，页面仍未跳转（站点可能改了入口）');
		}

		const active = enteredPage && !enteredPage.isClosed() ? enteredPage : page;
		/** 进入课程后把这一页顶到最前，电脑前的人能直接看到刷课界面 */
		await active.bringToFront().catch(() => {});
		/**
		 * 标题兜底用课程名：分享课/SPA 课程页在 DOMContentLoaded 时 title 还是站点名
		 * （远程端就显示成「已进入课程：智慧树」），空或明显不是课程名时一律用课程名。
		 */
		const rawTitle = await active.title().catch(() => '');
		const title = rawTitle && rawTitle !== '智慧树' && rawTitle !== '超星' ? rawTitle : wantName || rawTitle;

		/** 记住这个课程页：读章节 / 作业 / 考试都要在它上面点菜单 */
		if (active && !active.isClosed()) {
			if (isCoursePageUrl(active.url())) {
				this.coursePage = active;
				this.courseHomeUrl = active.url();
			} else {
				/** 有的平台直接落在学习页：课程主页地址靠 URL 反推，之后被关掉时用它重开 */
				const guessed = this.courseHomeCandidates([active])[0];
				if (guessed) this.courseHomeUrl = guessed;
			}
		}

		return { url: active.url(), title, moved };
	}

	/**
	 * 点击进入后「落在哪一页」
	 *
	 * 新开了标签就用新标签（有些站点把课程开在 popup 里），否则就是当前页。
	 */
	private async pickEnteredPage(page: Page, beforeCount: number): Promise<Page> {
		const pages = this.browser ? this.browser.pages() : [];
		if (pages.length > beforeCount) {
			const popup = pages[pages.length - 1];
			await popup.waitForLoadState('domcontentloaded').catch(() => {});
			return popup;
		}
		return page;
	}

	/**
	 * 读课程内部目录（章节 / 作业 / 考试）
	 *
	 * 只能「点菜单 → 等 iframe → 在 iframe 里抽」：三个目录的 URL 各带一个
	 * 由服务端在点击时算出来的 `enc`，前端拼不出来（拼错就是一张空白页）。
	 */
	async listCourseCatalog(options: { kind: CatalogKind }): Promise<CourseCatalog> {
		if (!this.browser) throw new Error('浏览器尚未启动');

		const kind = options && options.kind;
		const meta = CATALOG_MENUS[kind];
		if (!meta) throw new Error('未知的目录类型：' + String(kind));

		const page = await this.requireCoursePage();
		let frame = await this.openCatalog(page, kind);

		let result = await this.extractCatalog(frame, meta.title, kind);

		/**
		 * 读到 0 条要再等等，不能立刻下结论
		 *
		 * `waitCatalogFrame` 只能确认「iframe 里有文字了」，章节列表本身是异步渲染的：
		 * 页面刚出标题、条目还没出来时抽一次就是 0 条，直接判成
		 * 「目录里一节都没有」会让这门课被秒退，白跳过一门还有内容的课。
		 */
		for (let attempt = 0; attempt < 5 && !result.items.length; attempt++) {
			await new Promise<void>((resolve) => setTimeout(resolve, 1500));
			/** iframe 可能在这一秒里被重建，重新找一次 */
			frame = this.findCatalogFrame(page, kind) || frame;
			const again = await this.extractCatalog(frame, meta.title, kind).catch(() => null);
			if (again) result = again;
		}

		return {
			kind,
			title: meta.title,
			url: result.url || frame.url(),
			items: result.items || [],
			summary: result.summary || '',
			empty: !!result.empty,
			message: result.message || ''
		};
	}

	/** 抽一次目录：统一处理 evaluate 失败时的报错文案 */
	private async extractCatalog(
		frame: Frame,
		title: string,
		kind: CatalogKind
	): Promise<{ url: string; items: CatalogItem[]; summary: string; empty: boolean; message: string }> {
		const result = await frame.evaluate(extractCatalogInPage, { kind }).catch((e: any) => {
			throw new Error('读取「' + title + '」失败：' + String(e && e.message ? e.message : e));
		});

		return {
			url: result.url || '',
			items: result.items || [],
			summary: result.summary || '',
			empty: !!result.empty,
			message: result.message || ''
		};
	}

	/**
	 * 进入目录里的某一条
	 *
	 * 章节跳到 `studentstudy`（刷课脚本接管），作业跳到 `dowork`、考试跳到答题页
	 * （做题脚本接管）。这里只负责「把用户送到那一页」，跑不跑脚本由脚本自身决定。
	 */
	async openCatalogItem(options: { kind: CatalogKind; id: string; title?: string }): Promise<{
		url: string;
		title: string;
		message: string;
	}> {
		if (!this.browser) throw new Error('浏览器尚未启动');

		const kind = options && options.kind;
		const meta = CATALOG_MENUS[kind];
		if (!meta) throw new Error('未知的目录类型：' + String(kind));

		const id = String((options && options.id) || '').trim();
		if (!id) throw new Error('缺少条目标识');

		const page = await this.requireCoursePage();
		const frame = await this.openCatalog(page, kind);

		const before = this.browser.pages().length;
		const clicked: { ok: boolean; reason?: string; title?: string } = await frame
			.evaluate(clickCatalogItemInPage, { kind, id })
			.catch((e: any) => ({ ok: false, reason: String(e && e.message ? e.message : e) }));

		if (!clicked || !clicked.ok) {
			throw new Error(clicked && clicked.reason ? clicked.reason : '没有找到这一条，请刷新目录后重试');
		}

		const landed = await this.waitEnteredItem(page, kind, before, 30000);
		const active = landed && !landed.isClosed() ? landed : page;
		await active.bringToFront().catch(() => {});

		const url = active.url();
		const title = (await active.title().catch(() => '')) || clicked.title || meta.title;
		return { url, title, message: landed ? '' : '已点击，但页面还没有跳转，稍等一下再看看' };
	}

	/**
	 * 进入第一个还没刷完的章节（「自动推进进度」的起点）
	 *
	 * 为什么不自己一节一节循环：学习页和课程页是同一张标签，进课之后课程页就没了，
	 * 中间想再读一次目录就得退出来——那会把正在播放的视频打断。
	 * 超星脚本本来就带「自动跳转下一个未完成章节」（`autoJumpToUnFinishJob`），
	 * 所以这里只负责把起点送到位，后面的推进交给脚本。
	 *
	 * `skipIds` 用于失败重试：某一节怎么也刷不动时，跳过它换下一节，避免死循环。
	 */
	async enterNextChapter(options?: { skipIds?: string[] }): Promise<{
		entered: boolean;
		chapterId: string;
		title: string;
		no: string;
		remaining: number;
		message: string;
		url: string;
		/** 目录里一节都没有（空课程 / 内容还没发布）：要跳过，但不能记成「已刷完」 */
		empty: boolean;
	}> {
		if (this.browser) getAutomationOverlay(this.browser)?.pulse();
		const skip = (options && options.skipIds) || [];
		const catalog = await this.listCourseCatalog({ kind: 'chapter' });

		/** 只挑「已解锁且还有任务点」的：locked 连 onclick 都没有，done 没必要再进 */
		const todo = catalog.items.filter((item) => item.status === 'todo' && item.clickable && item.id);
		const next = pickNextChapter(catalog.items, skip);

		if (!next) {
			const locked = catalog.items.filter((item) => item.status === 'locked').length;
			/**
			 * 目录空 ≠ 刷完了
			 *
			 * 有的课目录里一节都没有（未发布 / 只有资料），这种课以后可能补上内容，
			 * 所以文案要跟「全部完成」分开，调用方据此决定「跳过」还是「记为已完成」。
			 */
			const empty = catalog.items.length === 0;
			return {
				entered: false,
				chapterId: '',
				title: '',
				no: '',
				remaining: 0,
				empty,
				message: empty
					? '这门课的目录里一节都没有（可能还没发布内容）'
					: locked > 0
					? '能进的章节都刷完了，剩下 ' + locked + ' 节要先完成前面的闯关任务点'
					: '这门课的章节已经全部完成',
				url: catalog.url
			};
		}

		const landed = await this.openCatalogItem({ kind: 'chapter', id: next.id, title: next.title });
		return {
			entered: true,
			chapterId: next.id,
			title: next.title,
			no: next.no,
			remaining: todo.length,
			empty: false,
			message: '已进入 ' + (next.no ? next.no + ' ' : '') + next.title,
			url: landed.url
		};
	}

	/**
	 * 当前是否已经站在课程页上
	 *
	 * 界面上那三个目录（章节 / 作业 / 考试）只有课程页里才有入口，没进课时点下去
	 * 必然报「还没有进入课程页」。所以点之前先问一句：不能只在进入课程的瞬间把按钮
	 * 点亮——用户中途退回去、或者换了标签，状态就变了；反过来手工进课时也要能亮。
	 *
	 * 不抛异常：这是一个状态查询，返回 `ready: false` 就够了。
	 */
	async catalogReady(): Promise<{ ready: boolean; url: string }> {
		if (!this.browser) return { ready: false, url: '' };

		const cached = this.coursePage;
		if (cached && !cached.isClosed() && isCoursePageUrl(cached.url())) {
			return { ready: true, url: cached.url() };
		}

		const pages = this.browser.pages().filter((item) => !item.isClosed());
		const hit = pages.find((item) => isCoursePageUrl(item.url()));
		if (hit) {
			/** 顺手补一下缓存：手工进课的情况靠这里把课程页认下来 */
			this.coursePage = hit;
			return { ready: true, url: hit.url() };
		}

		return { ready: false, url: '' };
	}

	/** 取课程页：缓存优先，其次按 URL 在现有标签里找，最后按记下的地址重开 */
	private async requireCoursePage(): Promise<Page> {
		const cached = this.coursePage;
		if (cached && !cached.isClosed() && isCoursePageUrl(cached.url())) return cached;

		const pages = (this.browser ? this.browser.pages() : []).filter((item) => !item.isClosed());
		const hit = pages.find((item) => isCoursePageUrl(item.url()));
		if (hit) {
			this.coursePage = hit;
			this.courseHomeUrl = hit.url();
			return hit;
		}

		/**
		 * 课程主页没了：重开一张
		 *
		 * 批量刷课时，点进某一节之后同一个标签就变成学习页（`studentstudy`），
		 * 手里那个 `coursePage` 引用当场失效。不重开的话 `fetchCatalog` 会一直报
		 * 「还没有进入课程页」——判定不出「任务点已刷完」，也就永远不会切下一门。
		 */
		for (const home of this.courseHomeCandidates(pages)) {
			const reopened = await this.openCourseHome(home, pages);
			if (reopened) return reopened;
		}

		/** 停在平台页上但不带这套菜单（智慧树之类）：说清楚是「不支持」，别让用户以为漏点了什么 */
		const platformHit = pages.find((item) => !!detectCoursePlatform(item.url()));
		if (platformHit) {
			throw new Error('当前这个平台没有「章节 / 作业 / 考试」三栏目录，暂时只支持超星。');
		}

		throw new Error('还没有进入课程页。请先进入一门课程，再读它的章节 / 作业 / 考试。');
	}

	/** 课程主页的候选地址：记下的优先，其次从学习页 URL 反推 */
	private courseHomeCandidates(pages: Page[]): string[] {
		const out: string[] = [];
		if (this.courseHomeUrl) out.push(this.courseHomeUrl);

		for (const page of pages) {
			const url = page.url();
			if (!/chaoxing|xuexitong/i.test(url)) continue;
			if (!/\/mycourse\/studentstudy/i.test(url)) continue;
			try {
				const parsed = new URL(url);
				const courseId = parsed.searchParams.get('courseid') || parsed.searchParams.get('courseId');
				const clazzId = parsed.searchParams.get('clazzid') || parsed.searchParams.get('clazzId');
				if (!courseId || !clazzId) continue;
				/** 超星两套入口都试：mooc2-ans 是常态，mooc1 是旧账号 */
				out.push(`https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=${courseId}&clazzid=${clazzId}`);
				out.push(`https://${parsed.host}/mycourse/stu?courseid=${courseId}&clazzid=${clazzId}`);
			} catch {
				/* 地址解析不出来就跳过 */
			}
		}

		return Array.from(new Set(out.filter(Boolean)));
	}

	/** 打开课程主页：优先复用现有平台标签，避免每读一次目录就多一个标签 */
	private async openCourseHome(url: string, pages: Page[]): Promise<Page | undefined> {
		if (!this.browser || !url) return undefined;

		const serverPort = this.store?.server?.port || 15319;
		let host = '';
		try {
			host = new URL(url).host;
		} catch {
			return undefined;
		}

		const reuse = pages.find(
			(item) =>
				!item.isClosed() &&
				!isBookmarksPageUrl(item.url(), serverPort) &&
				!!detectCoursePlatform(item.url()) &&
				item.url().includes(host)
		);

		const page = reuse || (await this.browser.newPage());
		try {
			await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
		} catch (e: any) {
			if (!reuse) {
				console.log('[自动化] 主动关闭标签：重新打开课程主页失败，清理这次新建的页面');
				await page.close().catch(() => {});
			}
			this.warn('[自动化] 重新打开课程主页失败：' + String((e && e.message) || e));
			return undefined;
		}

		this.coursePage = page;
		this.courseHomeUrl = page.url();
		this.info('[自动化] 已重新打开课程主页：' + this.courseHomeUrl);
		return page;
	}

	/** 点菜单切到指定目录，并等它的 iframe 渲染出内容 */
	private async openCatalog(page: Page, kind: CatalogKind): Promise<Frame> {
		const meta = CATALOG_MENUS[kind];
		await page.bringToFront().catch(() => {});

		const clicked = await this.clickCatalogMenu(page, meta.dataname);
		if (!clicked) {
			/** 旧版课程页可能没有这排菜单，但 iframe 已经停在目标页上 */
			const fallback = this.findCatalogFrame(page, kind);
			if (fallback) return fallback;
			throw new Error('这个课程页上没有「' + meta.title + '」入口');
		}

		const frame = await this.waitCatalogFrame(page, kind, 25000);
		if (!frame) throw new Error('「' + meta.title + '」加载超时，请重试');
		return frame;
	}

	/** 点课程页顶部菜单（`li[dataname=…]`） */
	private async clickCatalogMenu(page: Page, dataname: string): Promise<boolean> {
		const li = await page.$(`li[dataname="${dataname}"]`).catch(() => null);
		if (!li) return false;
		const link = (await li.$('a').catch(() => null)) || li;

		/** 与课程卡片同样的坑：某些皮肤会在菜单上盖透明层，真实点击会被拦下并重试到超时 */
		const covered = await link
			.evaluate((el) => {
				const box = (el as HTMLElement).getBoundingClientRect();
				if (!box.width || !box.height) return true;
				const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
				return !!top && top !== el && !el.contains(top);
			})
			.catch(() => false);

		if (covered) {
			await link.evaluate((el) => (el as HTMLElement).click()).catch(() => {});
		} else {
			await link
				.click({ timeout: 3000 })
				.catch(() => link.evaluate((el) => (el as HTMLElement).click()).catch(() => {}));
		}
		return true;
	}

	private findCatalogFrame(page: Page, kind: CatalogKind): Frame | undefined {
		const part = CATALOG_MENUS[kind].framePart;
		return page.frames().find((item) => item !== page.mainFrame() && item.url().includes(part));
	}

	private async waitCatalogFrame(page: Page, kind: CatalogKind, timeout: number): Promise<Frame | undefined> {
		const deadline = Date.now() + timeout;
		while (Date.now() < deadline) {
			const frame = this.findCatalogFrame(page, kind);
			if (frame) {
				/** iframe 的 src 换掉之后 DOM 还要渲染，空 body 直接抽会拿到 0 条 */
				const ready = await frame
					.evaluate(() => ((document.body && document.body.innerText) || '').replace(/\s+/g, '').length > 8)
					.catch(() => false);
				if (ready) return frame;
			}
			await page.waitForTimeout(400);
		}
		return undefined;
	}

	/** 等条目跳转完成：章节走当前页导航，作业/考试多半开新标签 */
	private async waitEnteredItem(
		page: Page,
		kind: CatalogKind,
		beforeCount: number,
		timeout: number
	): Promise<Page | undefined> {
		const want = CATALOG_MENUS[kind].enterUrlPart;
		const deadline = Date.now() + timeout;

		while (Date.now() < deadline) {
			const pages = (this.browser ? this.browser.pages() : []).filter((item) => !item.isClosed());
			const fresh = pages.length > beforeCount ? pages.slice(beforeCount) : [];
			const hit = [page, ...fresh].find((item) => want.test(item.url()));
			if (hit) {
				await hit.waitForLoadState('domcontentloaded').catch(() => {});
				return hit;
			}
			await page.waitForTimeout(500);
		}
		return undefined;
	}

	/** 校验并填充脚本配置：只接受脚本声明过的字段，必填缺失直接报错 */
	private buildAutomationConfig(
		script: (typeof AutomationScripts)[number],
		input: Record<string, any>
	): Record<string, any> {
		const defs = ((script as any).configs || {}) as Record<string, Config>;
		const configs: Record<string, any> = {};

		/** 第一遍只归一化：showIf 依赖同脚本另一个字段，值得先全部拿到手再判可见性 */
		for (const key of Object.keys(defs)) {
			const def = defs[key] || ({} as Config);
			const hasInput = Object.prototype.hasOwnProperty.call(input || {}, key);
			let value: any = hasInput ? input[key] : def.value;

			if (def.type === 'number') {
				value = value === '' || value === undefined || value === null ? '' : Number(value);
				if (value !== '' && !Number.isFinite(value)) value = '';
			} else if (def.type === 'switch') {
				value = !!value;
			} else {
				/** 下拉留空＝默认分支（远程台没传这一项时也一样） */
				if (def.type === 'select' && (value === '' || value === undefined || value === null)) value = def.value;
				if (typeof value === 'string') value = value.trim();
			}

			configs[key] = value;
		}

		/**
		 * 第二遍校验必填
		 *
		 * 被 showIf 藏起来的分支不算缺项：讯飞登录选「用户名密码」时，
		 * 学校/学号输入框根本不在界面上，不能反过来把它当成必填拦住启动。
		 */
		const missing: string[] = [];
		for (const key of Object.keys(defs)) {
			const def = defs[key] || ({} as Config);
			if (!isFieldVisible(defs, key, configs)) continue;

			const value = configs[key];
			if (def.required && (value === '' || value === undefined || value === null)) {
				missing.push(def.label || key);
			}
		}

		if (missing.length) throw new Error('请填写完整：' + missing.join('、'));
		return configs;
	}

	/** 上一次识别到的平台（登录脚本把页面搞丢时的兜底） */
	private rememberedPlatform(): (typeof COURSE_PLATFORMS)[number] | undefined {
		if (!this.automationPlatformId) return undefined;
		return COURSE_PLATFORMS.find((item) => item.id === this.automationPlatformId);
	}

	/**
	 * 用浏览器 Cookie 推断用户登录过哪个平台
	 *
	 * 浏览器配了「启动后自动运行自动程序」时，登录是脚本自己跑的：
	 * 扫码 / 单点登录常常把临时标签关掉，页面上一点痕迹都留不下，
	 * 但 Cookie 挂在 context 上不会跟着页面消失 —— 这是最后一个可靠的线索。
	 *
	 * 多个平台同时有 Cookie 时按 COURSE_PLATFORMS 的顺序取（zjy 排在 icve 前）。
	 */
	private async platformFromCookies(): Promise<(typeof COURSE_PLATFORMS)[number] | undefined> {
		if (!this.browser) return undefined;

		const cookies = await this.browser.cookies().catch(() => [] as { domain?: string }[]);
		if (!cookies.length) return undefined;

		const ids: { [key: string]: boolean } = {};
		for (const cookie of cookies) {
			/** Cookie 的 domain 是裸域名（`.chaoxing.com`），`detectCoursePlatform` 要完整 URL，这里直接匹正则 */
			const host = String((cookie as { domain?: string }).domain || '').replace(/^\./, '');
			if (!host) continue;
			const platform = COURSE_PLATFORMS.find((item) => item.match.test(host));
			if (platform) ids[platform.id] = true;
		}

		const hit = COURSE_PLATFORMS.find((item) => ids[item.id]);
		if (hit) this.info(`[远程] 依据 Cookie 推断平台：${hit.id}`);
		return hit;
	}

	/**
	 * 取（或复用）自动化页面
	 *
	 * 顺序：缓存页 → 已有教学平台页 → 任意普通网页 → 任意标签 → 最后才新开。
	 * `requirePlatform` 为真时，缓存页不在平台上就不算数，继续往下找。
	 *
	 * 之所以这么绕：浏览器配了「启动后自动运行自动程序」时，登录态和课程页
	 * 早就在某个标签里了；不先找它就 newPage()，拿到的是 about:blank ——
	 * 课程一门也抽不到，还会在电脑上莫名多出一个空白标签。
	 */
	private async acquireAutomationPage(options?: { requirePlatform?: boolean }): Promise<Page> {
		if (!this.browser) throw new Error('浏览器尚未启动');

		const browser = this.browser;
		const serverPort = this.store?.server?.port || 15319;
		/** 导航页要留着显示启动进度：远程读课程一旦把它导航到平台页，用户的导航页就没了 */
		const isNav = (item: Page) => isBookmarksPageUrl(item.url(), serverPort);
		const alive = () => browser.pages().filter((item) => !item.isClosed() && !isNav(item));
		const cached =
			this.automationPage && !this.automationPage.isClosed() && !isNav(this.automationPage)
				? this.automationPage
				: undefined;
		const requirePlatform = !!(options && options.requirePlatform);
		const isPlatform = (item: Page) => !!detectCoursePlatform(item.url());
		/** 登录中心也在平台域名下，但上面没有课程，不能当课程页用 */
		const isLoggedInPlatform = (item: Page) => isPlatform(item) && !isLoginPageUrl(item.url());

		/** 1) 正在用的这一页就合适：直接复用（标记、滚动位置都还在） */
		if (cached && (!requirePlatform || isLoggedInPlatform(cached))) return cached;

		/**
		 * 2) 已有教学平台的页面：自动登录脚本跑完通常就停在这里。
		 *
		 * 必须优先选「非登录页」：智慧树的登录中心（login / passport）也算平台域名，
		 * 登录还没完成时按原顺序会把登录页交出去，调用方随后在登录页上抽课程 ——
		 * 抽到的永远是空列表，还会把正在登录的标签导航走。
		 */
		const platformPages = alive().filter(isPlatform);
		const platformPage = platformPages.find(isLoggedInPlatform);
		if (platformPage) {
			this.automationPage = platformPage;
			return platformPage;
		}

		if (cached) return cached;

		/** 只剩登录页可选时也交出去：调用方据此提示「登录还没完成」，而不是另开一张空白页 */
		const loginPage = platformPages.find((item) => isLoginPageUrl(item.url()));
		if (loginPage) {
			this.automationPage = loginPage;
			return loginPage;
		}

		/** 3) 任意普通网页：优先真正的前台页，其次最新打开的 */
		const webPages = alive().filter((item) => /^https?:/i.test(item.url()));
		if (webPages.length) {
			const active = await this.pickActivePage();
			const page = active && webPages.indexOf(active) >= 0 ? active : webPages[webPages.length - 1];
			this.automationPage = page;
			return page;
		}

		/** 4) 连普通网页都没有（只剩 start-page / about:blank）：复用它，别再多开一个 */
		const rest = alive();
		if (rest.length) {
			const page = rest[rest.length - 1];
			this.automationPage = page;
			return page;
		}

		/** 5) 一个标签都没有，才新开 */
		const page = await browser.newPage();
		this.automationPage = page;
		/** 让电脑前的人也能看到登录过程（用户是远程点的，说明人就在等） */
		await page.bringToFront().catch(() => {});
		return page;
	}

	/** 找一页「已登录」的平台页：域名属于教学平台，且不是登录中心 */
	private findLoggedInPlatformPage(exclude?: Page): Page | undefined {
		if (!this.browser) return undefined;
		const serverPort = this.store?.server?.port || 15319;
		return this.browser
			.pages()
			.filter((item) => item !== exclude && !item.isClosed())
			.filter((item) => !isBookmarksPageUrl(safePageUrl(item), serverPort))
			.find((item) => !!detectCoursePlatform(safePageUrl(item)) && !isLoginPageUrl(safePageUrl(item)));
	}

	/**
	 * 等页面离开登录页
	 *
	 * 登录脚本结束时，智慧树的跳转链（login → passport → www）可能还在走，
	 * 此时读课程必然拿到空列表。这里给一个有界等待：期间既看当前标签自己跳走，
	 * 也看别的标签是否已经登录完成（脚本常自己开新标签）。
	 * 超时后原样返回，调用方据此给出「登录还没完成」的明确提示。
	 */
	private async settlePlatformPage(page: Page, timeout = LOGIN_LANDING_TIMEOUT): Promise<Page> {
		const deadline = Date.now() + timeout;
		for (;;) {
			if (!isLoginPageUrl(safePageUrl(page))) return page;

			const other = this.findLoggedInPlatformPage();
			if (other) {
				this.automationPage = other;
				return other;
			}

			if (Date.now() >= deadline) return page;
			/** 不用 page.waitForTimeout：页面可能在等待期间被关闭，那会直接抛错 */
			await new Promise<void>((resolve) => setTimeout(resolve, 1000));
			if (!this.browser) return page;
			page = await this.acquireAutomationPage({ requirePlatform: true });
		}
	}

	/** 取真正的前台页；判定不出时退回最新页面（与页面列表的选择保持一致） */
	private async pickActivePage(): Promise<Page | undefined> {
		const pages = this.browser?.pages() || [];
		if (pages.length === 0) return undefined;

		/** 和 getPages() 用同一套判定，避免「页面列表里的当前页」与「截哪一页」不一致 */
		const states = await this.collectPageStates(pages);
		return this.resolveActivePage(states);
	}

	/** 跳转到特殊图像共享浏览器窗口 */
	async gotoWebRTCPage() {
		const page = await this.browser?.newPage();
		if (page) {
			const loadingText = ScriptWorker.lang('webrtc_page_loading_notice', `正在获取图像中，请勿操作...`);
			await page
				.evaluate(
					({ uid, text }: { uid: string; text: string }) => {
						document.title = uid;
						document.body.innerHTML = text;
					},
					{ uid: this.uid, text: loadingText }
				)
				.catch(console.error);

			setTimeout(() => {
				send('webrtc-page-loaded');
			}, 200);
		}
	}

	/** 关闭特殊图像共享浏览器窗口 */
	async closeWebRTCPage() {
		try {
			const pages = this.browser?.pages() || [];
			for (const page of pages) {
				const title = await page.title();
				if (title === this.uid) {
					await page.close();
				}
			}
		} catch {}
		setTimeout(() => {
			send('webrtc-page-closed');
		}, 200);
	}

	kill() {
		process.exit();
	}

	debug(...msg: any[]) {
		console.log(bgGray(loggerPrefix()), ...msg);
	}

	warn(...msg: any[]) {
		console.log(bgYellowBright(loggerPrefix()), ...msg);
	}

	info(...msg: any[]) {
		console.log(bgBlueBright(loggerPrefix()), ...msg);
	}

	error(...msg: any[]) {
		console.error(bgRedBright(loggerPrefix()), ...msg);
	}
}

/** 支持「远程选课」的平台：识别域名与各自的课程列表页 */
const COURSE_PLATFORMS = [
	/**
	 * 超星的 `listUrl` 只是个人空间首页（课表 / 推荐位），课程要点左侧「课程」菜单
	 * 才渲染出来 —— 读列表时由 `clickCourseEntry` 补上这一下。
	 * 用 https 与浏览器实际落地的协议保持一致，免得每次都要为协议差异多跳一次。
	 */
	{ id: 'chaoxing', label: '超星学习通', match: /(^|\.)chaoxing\.com$/i, listUrl: 'https://i.chaoxing.com/base' },
	{
		id: 'zhihuishu',
		label: '智慧树',
		/**
		 * polymas.com 是智慧树的 AI 教学中心（hike-teaching-center.polymas.com），
		 * 课程列表和「共享课」体系是同一套账号，不认它就会出现「已登录但识别不到平台」。
		 */
		match: /(^|\.)(zhihuishu|polymas)\.com$/i,
		listUrl: 'https://onlineweb.zhihuishu.com/onlinestuh5'
	},
	{ id: 'zjy', label: '职教云', match: /(^|\.)zjy2\.icve\.com\.cn$/i, listUrl: 'https://zjy2.icve.com.cn/study/index' },
	{ id: 'icve', label: '智慧职教', match: /(^|\.)icve\.com\.cn$/i, listUrl: 'https://mooc.icve.com.cn/cms/' },
	{
		id: 'chinahrt',
		label: '继续教育在线学习平台',
		/**
		 * 各省站点共用 chinahrt.com（宁夏是 gp.chinahrt.com）。
		 *
		 * `listUrl` 只能落到「我的课程」：真正的选课列表地址必须带 `trainplanId`，
		 * 静态地址拼不出来。课程列表的读取因此依赖「当前页就在选课列表」——
		 * 扩展脚本那边会自己从计划页点进选课列表，桌面端的自动化只要认得出平台即可。
		 */
		match: /(^|\.)chinahrt\.com$/i,
		listUrl: 'https://gp.chinahrt.com/index.html#/v_trainplan_list'
	}
];

export function detectCoursePlatform(url: string): (typeof COURSE_PLATFORMS)[number] | undefined {
	try {
		const host = new URL(url).hostname;
		return COURSE_PLATFORMS.find((item) => item.match.test(host));
	} catch {
		return undefined;
	}
}

/** 只比较「协议 + 主机 + 路径」，忽略末尾斜杠与查询串，避免无意义的重复导航 */
function normalizeUrl(url: string): string {
	try {
		const u = new URL(url);
		return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`.toLowerCase();
	} catch {
		return String(url || '').toLowerCase();
	}
}

/** 取页面地址：页面可能正在跳转或已被关闭，读不到时返回空串而不是抛错 */
function safePageUrl(page: Page): string {
	try {
		return page.isClosed() ? '' : page.url();
	} catch {
		return '';
	}
}

/** URL → 主机名（小写）。取不到返回空串，用于「这一页是不是那个平台的」判定 */
function hostOfUrl(url: string): string {
	try {
		return new URL(String(url || '')).hostname.toLowerCase();
	} catch {
		return '';
	}
}

/** 取页面的 frame 列表：页面正在跳转 / 已被关闭时返回空数组，不让读课程整段失败 */
function pageFrames(page: Page): Frame[] {
	try {
		return page.isClosed() ? [] : page.frames();
	} catch {
		return [];
	}
}

/** 取 frame 地址：frame 被销毁时返回空串 */
function safeFrameUrl(frame: Frame): string {
	try {
		return frame.url();
	} catch {
		return '';
	}
}

/** 取抽取目标（页面或 iframe）的地址 */
function targetUrl(target: Page | Frame): string {
	return typeof (target as Frame).page === 'function' ? safeFrameUrl(target as Frame) : safePageUrl(target as Page);
}

/** 登录 / 单点登录中心的 host 前缀：login.zhihuishu.com、passport2.chaoxing.com … */
const LOGIN_HOST_PREFIX = /^(login|passport|sso|cas|signin|auth|account)\d*\./i;
/** 登录路径：www.zhihuishu.com/login、/login.html、passport2 的 /mlogin、…/signin … */
const LOGIN_PATH_SEGMENT = /^\/(m?login|signin|sign-in|passport|sso|cas)(?:\.html?)?(\/|$)/i;

/**
 * 是不是登录页
 *
 * `detectCoursePlatform` 只认域名，而登录中心恰好也在平台域名下
 * （login.zhihuishu.com / passport.zhihuishu.com 都属于智慧树），
 * 于是「找一页来用」时登录页会被当成可用的课程页。
 * 登录页上永远没有课程，在上面抽取只能得到空列表，还会把正在登录的标签导航走，
 * 所以取页与抽取之前都必须先把它排除掉。
 */
export function isLoginPageUrl(url: string): boolean {
	const text = String(url || '');
	if (!/^https?:/i.test(text)) return false;
	try {
		const parsed = new URL(text);
		return LOGIN_HOST_PREFIX.test(parsed.hostname) || LOGIN_PATH_SEGMENT.test(parsed.pathname);
	} catch {
		return false;
	}
}

/**
 * 是不是教学平台的首页（根路径）
 *
 * 首页不是课程列表：智慧树 www 首页的「推荐 / 我的学堂」卡片和真实课程卡长得很像，
 * 抽取器会把它们当成课程（实测 5 门），要刷的那门永远不在里面。
 * 登录脚本判断「已登录」时正好会把页面停在 www 首页，
 * 于是每次启动都变成「明明登录了，却只读到几门不相干的课」。
 * 识别出来后跳过首页，按 `listUrl` 打开真正的课程列表再抽。
 */
/**
 * 卡片整体不可点的站点：真正的入口在卡片内的某一块区域
 *
 * 继续教育的课程卡片是「封面图 + 进度条 + 标题 + 学时」的竖排，进课入口挂在
 * 封面图上的悬浮层（`span.bg`，`@click="goCourseDetail(...)"`）。
 * 卡片高约 280，封面只占上面 147：点卡片中心正好落在进度条上，而进度条和它的
 * 祖先都没有 click 监听 —— 表现就是「点了半天一点反应都没有」。
 */
const CARD_CLICK_AREA: { [platform: string]: string } = {
	chinahrt: 'p.pr'
};

export function isPlatformHomeUrl(url: string): boolean {
	const text = String(url || '');
	if (!/^https?:/i.test(text)) return false;
	try {
		const u = new URL(text);
		const path = u.pathname;
		if (path !== '/' && !/^\/index\.html?$/i.test(path)) return false;
		/**
		 * hash 路由的 SPA 要连 hash 一起看
		 *
		 * 继续教育（`gp.chinahrt.com/index.html#/v_selected_course?…`）所有页面的
		 * pathname 都是 `/index.html`，只看 pathname 会把**课程列表页也当成首页**：
		 * 于是「先抽当前页」这一步被跳过，直接导航去 `listUrl` 再抽 —— 而它的
		 * `listUrl` 只是计划列表，结果永远是「识别到 0 门课程」。
		 *
		 * 只有 hash 里没有具体路由（`#` / `#/`）才算首页。
		 */
		const hashPath = u.hash.replace(/^#/, '').split('?')[0];
		return hashPath === '' || hashPath === '/';
	} catch {
		return false;
	}
}

/**
 * 是不是鸿鹄易学的导航页（浏览器启动时加载的那一页，负责显示启动进度）。
 *
 * 它挂在本地 http 服务上，长得和普通网页一样，因此极容易被「找一页来用」的逻辑征用：
 * 启动脚本把它当登录页导航走、远程读课程把它当课程页导航走，结果导航页消失；
 * 之后启动流程再往它写状态文字时（`document.body.textContent` 兜底），
 * 那张已经变成平台页的标签就被清成孤零零一行「浏览器初始化完成。」。
 * 凡是要挑页面的地方都必须把它排除掉。
 */
export function isBookmarksPageUrl(url: string, serverPort?: number): boolean {
	if (!/^https?:/i.test(String(url || ''))) return false;
	try {
		const u = new URL(url);
		if (u.pathname !== '/index.html') return false;
		if (!u.hash.startsWith('#/bookmarks')) return false;
		if (typeof serverPort === 'number' && serverPort > 0 && u.port && Number(u.port) !== serverPort) return false;
		return true;
	} catch {
		return false;
	}
}

/**
 * 是不是「课程主页」——进入某门课之后那一页，顶部有 章节/作业/考试 一排菜单。
 *
 * 故意排除 `studentstudy`：那是点进某一节之后的学习页，上面没有这排菜单，
 * 拿它去点菜单只会一直找不到元素。
 */
export function isCoursePageUrl(url: string): boolean {
	if (!/^https?:/i.test(String(url || ''))) return false;
	if (/\/mycourse\/studentstudy/i.test(url)) return false;
	/** 继续教育的学习页不算课程主页（它上面没有目录/作业/考试那排菜单） */
	if (/#\/v_video/i.test(url)) return false;
	return /\/mycourse\/(stu|studentcourse)(\?|$)/i.test(url) || /#\/v_courseDetails/i.test(url);
}

/**
 * 三个目录在课程页上的「菜单 dataname / iframe 特征 / 进入后的 URL 特征」
 *
 * dataname 取自超星课程页 `li[dataname]`（zj=章节 zy=作业 ks=考试）；
 * framePart 用来在 page.frames() 里认出这个目录的 iframe；
 * enterUrlPart 用来判断「点了这一条之后确实跳进去了」。
 */
interface CatalogMenu {
	dataname: string;
	title: string;
	framePart: string;
	enterUrlPart: RegExp;
}

const CATALOG_MENUS: Record<CatalogKind, CatalogMenu> = {
	chapter: {
		dataname: 'zj',
		title: '章节',
		framePart: 'studentcourse',
		enterUrlPart: /\/mycourse\/studentstudy/i
	},
	work: {
		dataname: 'zy',
		title: '作业',
		framePart: 'work/list',
		enterUrlPart: /(work\/dowork|doHomeWorkNew|api\/work)/i
	},
	exam: {
		dataname: 'ks',
		title: '考试',
		framePart: 'exam-list',
		enterUrlPart: /(reVersionTestStart|exam-ans\/exam\/|exam\/test)/i
	}
};

/**
 * 页面内抽取课程列表（在浏览器里执行，不能引用外部变量）
 *
 * 踩过的坑写在这里：
 * - 不能只看 `a[href]`：智慧树/职教云的课程卡片是 JS 跳转，没有 href；
 * - **不能把链接文本当课程名**：智慧树课程卡片里「教师名」「学校名」各自也是链接，
 *   它们的文本短、URL 又带 `study`，按链接扫一遍得到的全是作者名。
 *   正确做法是以「卡片」为单位，一张卡片出一门课，再在卡片里挑最像课程名的元素；
 * - 不能只按文本猜：导航栏里「我的课程」「全部课程」会被误判成课程；
 * - 同一门课常同时存在封面链接和标题链接，必须按 URL + 名称去重；
 * - 抽到的元素就地打 `data-hh-course` 标记，供「进入课程」按标记点击。
 */
/** Frame 有 page() 方法，Page 没有——用它区分两种抽取目标 */
function toPage(target: Page | Frame): Page {
	const maybe = target as Frame;
	return typeof maybe.page === 'function' ? maybe.page() : (target as Page);
}

/**
 * 课程列表常常「滚到底才加载下一批」，抽取前先把列表滚到底并等数量稳定。
 *
 * 智慧树 AI 教学中心就是典型：首屏只渲染 16 门 AI 智课，3 门共享课必须把列表滚到底
 * 才会出现在 DOM 里。而且它的滚动发生在内层 `.el-scrollbar__wrap` 上，
 * `window.scrollTo` 完全无效（页面本身高度就等于视口高度），必须找到真正的滚动容器。
 */
export async function autoScrollForCourses(target: Page | Frame, maxRounds = 10): Promise<void> {
	const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
	/**
	 * 变化判定同时看「课程卡片数」和「元素总数」：
	 * 卡片选择器各站不同（智慧树 `.course-card`、超星 `.course`），
	 * 元素总数则是通用的——滚到底加载出新内容，总数一定变。
	 */
	const snapshot = () =>
		target
			.evaluate(() => ({
				cards: document.querySelectorAll('div.course-card, [class*="course-card"], .course').length,
				nodes: document.querySelectorAll('*').length
			}))
			.catch(() => ({ cards: 0, nodes: 0 }));

	const scrollToEnd = () =>
		target
			.evaluate(() => {
				/** 找最像列表的滚动容器：纵向可滚，且可滚动距离最大 */
				const found: { el: HTMLElement; score: number }[] = [];
				const all = document.querySelectorAll('div,main,section,ul');
				for (let i = 0; i < all.length; i++) {
					const el = all[i] as HTMLElement;
					if (el.scrollHeight <= el.clientHeight + 40) continue;
					const style = getComputedStyle(el);
					if (!/(auto|scroll)/.test(style.overflowY)) continue;
					found.push({ el: el, score: el.scrollHeight - el.clientHeight });
				}
				found.sort((a, b) => b.score - a.score);
				if (found.length) {
					found[0].el.scrollTop = found[0].el.scrollHeight;
					return true;
				}
				/** 没有内层容器就退到整页滚动 */
				window.scrollTo(0, document.documentElement.scrollHeight);
				return false;
			})
			.catch(() => false);

	/**
	 * `snapshot` 内部已有 catch，但 frame 被导航/关闭时 `evaluate` 可能同步抛错、
	 * 或者直接给回空值 —— 那会让下面 `last.cards` 直接炸掉整个读取流程
	 * （表现为「登录完成后既没进课程，也没有任何后续动作」）。这里兜一层。
	 */
	const snap = async () => (await snapshot()) || { cards: 0, nodes: 0 };

	let last = await snap();
	/** 页面里一张课程卡片都没有：不是列表页（视频页/空白页），滚也没用 */
	if (!last.cards) {
		await scrollToEnd();
		await sleep(700);
		last = await snap();
		if (!last.cards) return;
	}

	let stable = 0;
	for (let round = 0; round < maxRounds; round++) {
		const hadScroller = await scrollToEnd();
		await sleep(hadScroller ? 700 : 400);
		const now = (await snap()) || last;
		if (now.cards === last.cards && now.nodes === last.nodes) {
			stable++;
			/**
			 * 连续两轮数量不变才认为加载到底：首屏滚到底往往只是「发出请求」，
			 * 数据要几百毫秒才回来，只等一轮容易把共享课这种懒加载批次漏掉。
			 */
			if (stable >= 2) break;
		} else {
			stable = 0;
			last = now;
		}
	}
}

/**
 * 在课程卡片里找「真正的入口」
 *
 * 智慧树这类站点的卡片只是一个容器：卡片本身没绑定跳转，点下去页面纹丝不动，
 * 真正能进课的是卡片里的「继续学习」按钮或内部链接。旧代码点完不校验，
 * 于是会把「什么都没发生」当成「已进入课程」，用户看到的就是「登录完成了却没进课」。
 *
 * 返回候选入口；调用方决定是走直链还是派发点击。
 * 这个函数会被 `evaluate` 序列化到页面里执行，**不能引用外部作用域**。
 */
export function findCourseEntryInPage(card: HTMLElement): { href: string; text: string } | null {
	if (!card) return null;
	const clean = (value: any) =>
		String(value || '')
			.replace(/\s+/g, ' ')
			.trim();

	/**
	 * 标记有可能打在内层节点上（标题/封面），入口在它的父级里。
	 * 往上找两级即可：再往上就会跑到整页的其它卡片上。
	 */
	const scopes: HTMLElement[] = [card];
	let up = card.parentElement;
	for (let i = 0; i < 2 && up; i++) {
		scopes.push(up);
		up = up.parentElement;
	}

	/** 1) 卡片内部的 http(s) 直链最可靠：有就交给调用方按 URL 打开 */
	for (const scope of scopes) {
		const anchors = Array.prototype.slice.call(scope.querySelectorAll('a[href]')) as HTMLAnchorElement[];
		for (const anchor of anchors) {
			const raw = clean(anchor.getAttribute('href'));
			if (!raw || /^(javascript:|#)/i.test(raw)) continue;
			if (!/^https?:/i.test(raw)) continue;
			return { href: raw, text: clean(anchor.textContent).slice(0, 20) };
		}
	}

	/**
	 * 2) 没有直链就找入口按钮
	 *
	 * 范围按「卡片 → 父级 → 祖父级」由近到远：祖先里常包含相邻卡片，
	 * 先点远处会进错课。同一个范围内先只认完整短语，再退回裸「学习」——
	 * 同一张卡里常同时有「学习进度」「学习记录」和「继续学习」，
	 * 让裸词按文档顺序先匹配就会把用户带到学习记录页。
	 */
	const CTA_STRICT = /继续学习|进入课程|开始学习|去学习|进入学习|查看课程|去上课/;
	const CTA_LOOSE = /学习/;
	/** 「学习记录 / 学习进度 / 学习中心」这类是导航，不是进课入口 */
	const CTA_NAV = /学习\s*(记录|进度|中心|统计|排行|计划|报告|档案|空间|小组|工具)/;

	for (const scope of scopes) {
		const nodes = Array.prototype.slice.call(scope.querySelectorAll('button,a,div,span,li')) as HTMLElement[];
		for (const cta of [CTA_STRICT, CTA_LOOSE]) {
			for (const node of nodes) {
				const text = clean(node.textContent);
				if (!text || text.length > 12) continue;
				if (!cta.test(text)) continue;
				if (cta === CTA_LOOSE && CTA_NAV.test(text)) continue;
				/** 只点最内层的那个（外层的容器 textContent 会拼上整张卡片） */
				if (node.children.length > 1) continue;
				const rect = node.getBoundingClientRect();
				if (rect.width < 4 || rect.height < 4) continue;

				/** 这类站点常监听 mousedown/mouseup，光 dispatch('click') 未必触发路由 */
				try {
					const box = {
						bubbles: true,
						cancelable: true,
						clientX: rect.left + rect.width / 2,
						clientY: rect.top + rect.height / 2
					};
					node.dispatchEvent(new MouseEvent('mouseover', box));
					node.dispatchEvent(new MouseEvent('mousedown', box));
					node.dispatchEvent(new MouseEvent('mouseup', box));
					/** 只派发这一个 click：再调 node.click() 会把同一入口点两次（window.open 会开两个标签） */
					node.dispatchEvent(new MouseEvent('click', box));
				} catch {
					return { href: '', text };
				}
				return { href: '', text };
			}
		}
	}

	return null;
}

/**
 * 标出超星个人空间左侧的「课程」菜单（在浏览器里执行）
 *
 * `i.chaoxing.com/base` 只是个人空间首页（课表 / 推荐位），课程列表要点这一下
 * 才会渲染出来 —— 用户看到的「登录完成却停在首页，还得自己点一次课程」就是这里。
 *
 * **只在侧边栏有这个菜单项时才点**：不少账号/版本左侧栏根本没有「课程」，
 * 课程入口放在主页正文的模块里。那种「课程」不是导航菜单，点了只会把页面
 * 导航到别处（读列表反而一门都抽不到），所以识别不到侧边栏课程项时直接 miss，
 * 由调用方保持当前页面。
 *
 * 这里只打标记，真正的点击交给 Playwright 的 locator（真实鼠标事件）：
 * 直接 `el.click()` 对 SPA 菜单并不可靠，Vue 那套绑的是 pointerdown / mouseup。
 */
export function markCourseMenuInPage(): string {
	const norm = (v: any) =>
		String(v === null || v === undefined ? '' : v)
			.replace(/\s+/g, '')
			.trim();
	const visible = (el: HTMLElement) => {
		const rect = el.getBoundingClientRect();
		return rect.width > 0 && rect.height > 0;
	};
	const mark = (el: HTMLElement, why: string) => {
		el.setAttribute('data-hh-course-menu', '1');
		const rect = el.getBoundingClientRect();
		return 'ok:' + why + ':' + el.tagName + '@' + Math.round(rect.left) + ',' + Math.round(rect.top);
	};

	const vw = window.innerWidth || document.documentElement.clientWidth || 0;

	/** 「课程」项：文本 / title / name 都可能写作「课程」（个别版本带序号） */
	const isCourseItem = (el: HTMLElement) => {
		const rx = /^课程\d*$/;
		return (
			rx.test(norm(el.textContent)) ||
			rx.test(norm(el.getAttribute('title') || '')) ||
			rx.test(norm(el.getAttribute('name') || ''))
		);
	};

	/** 文字多半挂在里面的 `<h3>` 上，真正绑点击的是外层菜单项，点外层更稳 */
	const toClickable = (el: HTMLElement) => {
		let node: HTMLElement | null = el;
		for (let i = 0; i < 3 && node; i++) {
			if (node.getAttribute('role') === 'menuitem' || node.classList.contains('label-item')) return node;
			node = node.parentElement;
		}
		return el;
	};

	const sortByPosition = (hits: HTMLElement[]) => {
		/** 取最靠左上的：左侧导航栏里第一项，能把容器镜像 / 正文同名卡片排掉 */
		hits.sort((a, b) => {
			const ra = a.getBoundingClientRect();
			const rb = b.getBoundingClientRect();
			return ra.left - rb.left || ra.top - rb.top;
		});
		return hits;
	};

	const pickIn = (root: ParentNode): HTMLElement | null => {
		/**
		 * 指向课程列表的链接：精确选择器，成本几乎为零，先试它
		 *
		 * 超星个人空间首页的 DOM 有几万个节点，遍历整棵树取 `textContent`
		 * 会让这次 evaluate 直接超时（表现就是「根本没点」），所以顺序很重要。
		 */
		for (const el of Array.from(
			root.querySelectorAll('a[href*="studentcourse"], a[href*="courselist"]')
		) as HTMLElement[]) {
			if (visible(el)) return el;
		}

		/**
		 * 文本「课程」：只扫**叶子**节点
		 *
		 * 叶子节点的 `textContent` 就是它自己那点文字，几乎零成本；
		 * 容器节点要拼整棵子树的文本，几千个容器就会拖成几十秒。
		 * 菜单项通常是 `<span>课程</span>` 或纯文本的 `<a>课程</a>`，都在叶子里。
		 */
		const all = root.querySelectorAll('[role="menuitem"], .label-item, li, a, span, h3, p, div');
		const limit = Math.min(all.length, 8000);
		const leaves: HTMLElement[] = [];
		/** 文本直接挂在带图标的 `<li>` / `<a>` / `.label-item` 上时，子元素只有空图标，也允许 */
		const near: HTMLElement[] = [];
		for (let i = 0; i < limit; i++) {
			const el = all[i] as HTMLElement;
			if (!isCourseItem(el) || !visible(el)) continue;
			if (!el.children.length) {
				leaves.push(el);
				continue;
			}
			const tag = el.tagName.toLowerCase();
			if (tag === 'a' || tag === 'li' || tag === 'div') {
				if (el.children.length <= 3) near.push(el);
			}
		}

		const hits = sortByPosition(leaves.concat(near.filter((el) => leaves.indexOf(el) === -1)));
		return hits.length ? hits[0] : null;
	};

	/**
	 * 1) 先找出「左侧菜单栏」本体
	 *
	 * 超星个人空间的结构是
	 * `.menu-list > ul[role="menubar"].menu-list-ul > li > div[role="menuitem"].label-item`。
	 * 只有先确认这堆菜单，才可能在它里面找到「课程」；正文里的同名容器（横向 tab 条）
	 * 会被「必须在左侧窄栏」这一条排掉。
	 */
	const sidebarRoots: HTMLElement[] = [];
	for (const sel of ['.menu-list-ul', '.menu-list', '[role="menubar"]']) {
		for (const el of Array.from(document.querySelectorAll(sel)) as HTMLElement[]) {
			if (sidebarRoots.indexOf(el) !== -1) continue;
			if (!visible(el)) continue;
			if (vw) {
				const rect = el.getBoundingClientRect();
				if (rect.left > vw * 0.25 || rect.right > vw * 0.45) continue;
			}
			sidebarRoots.push(el);
		}
	}

	if (sidebarRoots.length) {
		for (const root of sidebarRoots) {
			const hit = pickIn(root);
			if (hit) return mark(toClickable(hit), 'sidebar');
		}
		/**
		 * 侧边栏在、但里面没有「课程」：**不点**。
		 * 这种账号的课程入口在主页正文里，点正文的「课程」只会把页面导航走。
		 */
		return 'miss:sidebar-no-course:' + sidebarRoots.length;
	}

	/**
	 * 2) 没识别到菜单栏容器：只在**左侧固定/窄栏**里按文本找
	 *
	 * 正文是流式布局，左侧固定定位的窄容器才可能是侧边栏；
	 * 条件不满足的一律当正文，宁可不点也不乱跳。
	 */
	const all = document.querySelectorAll('a, span, li, dd, p, button, div, h3');
	const limit = Math.min(all.length, 8000);
	for (let i = 0; i < limit; i++) {
		const el = all[i] as HTMLElement;
		if (el.children.length) continue;
		if (!isCourseItem(el) || !visible(el)) continue;
		const rect = el.getBoundingClientRect();
		if (vw && rect.left > vw * 0.22) continue;

		let node: HTMLElement | null = el.parentElement;
		let inLeftRail = false;
		for (let depth = 0; node && depth < 8; depth++, node = node.parentElement) {
			const style = window.getComputedStyle(node);
			const pos = style.position;
			if (pos === 'fixed' || pos === 'sticky' || pos === 'absolute') {
				const r = node.getBoundingClientRect();
				if (!vw || (r.left <= vw * 0.1 && r.width > 0 && r.width <= vw * 0.35)) {
					inLeftRail = true;
					break;
				}
			}
			if (node === document.body) break;
		}
		if (!inLeftRail) continue;
		return mark(toClickable(el), 'left-rail');
	}

	return 'miss:scanned=' + limit + '/' + all.length;
}

export function extractCoursesInPage(arg: { platform: string }): {
	items: { id: string; name: string; url: string; label?: string }[];
	pageTitle: string;
} {
	const platform = (arg && arg.platform) || '';
	const COURSE_RX: { [key: string]: RegExp } = {
		chaoxing: /(chaoxing\.com\/(mycourse|mooc[0-9]?-ans\/mycourse|visit\/interaction)|\/course\/[0-9]+)/i,
		zhihuishu:
			// eslint-disable-next-line max-len
			/(onlinestuh5|studyspace|studyvideoh5|studyplush5|fusioncourseh5|studywisdomh5|smartcoursestudent|ai-smart-course-student-pro|singleCourse)/i,
		zjy: /(zjy2\.icve\.com\.cn\/study)/i,
		icve: /(icve\.com\.cn\/(cms|course)|courseInfo)/i,
		/** 继续教育：hash 路由，课程页 `#/v_courseDetails`、学习页 `#/v_video`、列表 `#/v_selected_course` */
		chinahrt: /#\/v_(video|courseDetails|selected_course)/i
	};

	/** 导航 / 操作类文案，永远不是课程名 */
	const BAD_TEXT =
		// eslint-disable-next-line max-len
		/^(登录|注册|退出|注销|首页|帮助|下载|客户端|客服|更多|设置|消息|通知|购物车|充值|会员|全部课程|我的课程|课程中心|学习中心|返回|上一页|下一页|搜索|去学习|继续学习|开始学习|进入课程|查看详情|详情|分享|退课|删除|已结束|未开始|进行中|学习中|已完成|换一换|查看全部|全部|更多课程|选课|我的学堂|学习进度|查看成绩)$/;

	/** 课程类型角标：智慧树的「共享课 / 翻转课」等，其他平台也一并识别 */
	const TYPE_RX =
		/(AI\s*共享课|共享课|翻转课|公开课|慕课|MOOC|SPOC|微课|直播课|见面课|学位课|通识课|专业课|虚拟仿真|智慧课程|精品课程|在线课程|混合式课程|选修课|必修课)/i;

	/** 学校 / 院系 */
	const SCHOOL_RX = /(大学|学院|学校|中学|职院|职业技术学院|高等专科|研究院|研究所|党校|电大|开放大学|校区)/;

	/** 教师称谓 */
	const TEACHER_RX = /(老师|教授|副教授|讲师|助教|教师|导师|博士|硕士)/;

	const clean = (text: string) =>
		String(text || '')
			.replace(/\s+/g, ' ')
			.trim();

	/** 2~4 个纯汉字、且不含学校/教师/类型词 —— 很像人名（作者名就是这么被误当课程名的） */
	const looksLikePerson = (text: string) => {
		const s = clean(text).replace(/\s+/g, '');
		if (!/^[\u4e00-\u9fa5·]{2,4}$/.test(s)) return false;
		if (SCHOOL_RX.test(s) || TEACHER_RX.test(s) || TYPE_RX.test(s)) return false;
		return true;
	};

	/** 给一段文本打分：越高越像课程名 */
	const scoreText = (el: Element, text: string) => {
		const cls = String((el as HTMLElement).className || '').toLowerCase();
		const tag = el.tagName.toLowerCase();
		let score = 0;

		/** class / 标签名里的信号最强 */
		if (/name|title|tit/.test(cls)) score += 40;
		if (/teacher|author|school|university|person|avatar|cover|pic|img|user|logo/.test(cls)) score -= 55;
		if (/^h[1-4]$/.test(tag)) score += 30;
		if (tag === 'p' || tag === 'span' || tag === 'div') score += 3;

		/** 有 title 属性且与文本一致，说明这个元素就是标题本体 */
		const attrTitle = clean(el.getAttribute('title') || '');
		if (attrTitle && attrTitle === text) score += 15;

		const len = text.length;
		if (len >= 4 && len <= 40) score += 20;
		else if (len === 2 || len === 3) score -= 4;
		else if (len > 40 && len <= 60) score += 4;
		else score -= 30;

		if (TEACHER_RX.test(text)) score -= 45;
		if (SCHOOL_RX.test(text)) score -= 40;
		if (TYPE_RX.test(text)) score -= 30;
		if (looksLikePerson(text)) score -= 15;
		if (/\d{2,4}[-/年]\d{1,2}/.test(text)) score -= 25;
		if (/^[\d\s.:%+-]+$/.test(text)) score -= 50;

		return score;
	};

	const platformRx = COURSE_RX[platform];
	/**
	 * 单页最多认多少门课
	 *
	 * 原来写死 30，课程多的账号根本读不全：列表按时间倒序，往年老课排在最后，
	 * 第 30 门之后直接被截掉 —— 表现就是「这门课明明在列表里，程序却说没有」。
	 * 80 门足够覆盖常见账号，同时还能挡住页面上的杂项。
	 */
	const MAX_COURSE_ITEMS = 80;

	const items: { id: string; name: string; url: string; label?: string }[] = [];
	const seenUrl: { [key: string]: boolean } = {};
	const seenName: { [key: string]: boolean } = {};

	const push = (name: string, url: string, el: Element, label: string) => {
		const title = clean(name);
		if (!title || title.length < 2 || title.length > 60) return;
		if (BAD_TEXT.test(title)) return;
		if (/^[0-9\s.:%+-]+$/.test(title)) return;
		/**
		 * 去重键必须带上类型角标：同一门课会同时挂「AI智课」和「共享课」两个班，
		 * 只按课程名去重会把共享课整条吃掉（真实页 19 张卡片只剩 17 条）。
		 */
		const seenKey = title + '\u0001' + label;
		if (seenName[seenKey]) return;
		if (url && seenUrl[url]) return;

		seenName[seenKey] = true;
		if (url) seenUrl[url] = true;

		const id = 'c' + (items.length + 1);
		(el as HTMLElement).setAttribute('data-hh-course', id);
		/**
		 * 一并记下课程名：卡片文本里还混着学期、教师、类型角标，
		 * 「C语言程序设计」正好是「C语言程序设计A」的子串，只靠文本包含判断会进错课。
		 */
		(el as HTMLElement).setAttribute('data-hh-course-name', title);
		const item: { id: string; name: string; url: string; label?: string } = { id: id, name: title, url: url };
		if (label) item.label = label;
		items.push(item);
	};

	/** 上一轮打的标记先清掉：标记可能落在过期的节点上（比如卡片改版前标记的是学期栏） */
	Array.prototype.slice.call(document.querySelectorAll('[data-hh-course]')).forEach((el) => {
		(el as HTMLElement).removeAttribute('data-hh-course');
	});

	/**
	 * 已知站点的卡片结构（照真实 DOM 写死）
	 *
	 * 启发式打分在结构规整的站点上够用，但智慧树 AI 教学中心里「课程名」和「学期」
	 * 是同一个 class（`div.line1.tool-tip-pro`），只靠文本特征分不出来，必须靠层级。
	 *
	 * `card` 要选**整张卡的根节点**：这类卡片没有 `<a>`，靠 click 打开，
	 * 标记打在根节点上才点得动（打在标题上时，外层常有一层透明 div 挡住真实鼠标点击）。
	 */
	const KNOWN_CARDS: { host: RegExp; card: string; name: string; label: string; url?: string }[] = [
		{
			/**
			 * 智慧树 AI 教学中心：div.course-card > h4 = 课程名。
			 * 类型角标有两套 DOM：AI 智课用 `.type-tag-component`，共享课用 `.course-tag`，
			 * 只认前者会让共享课的 label 永远是空。
			 */
			host: /(^|\.)polymas\.com$/i,
			card: 'div.course-card',
			name: 'h4',
			label: '[class*="type-tag" i], [class*="course-tag" i]'
		},
		{
			/**
			 * 超星「我的课程」：列表在 iframe（`mooc2-ans.chaoxing.com/visit/interaction`）里，
			 * 卡片根 `.course`，课程名 `.course-name`（textContent 为空时看 title 属性），
			 * 标题链接 `.course-info a[href]` 直指 `mooc1.chaoxing.com/visit/stucoursemiddle`。
			 * 超星不标课程类型，label 留空。
			 */
			host: /(^|\.)chaoxing\.com$/i,
			card: '.course',
			name: '.course-name',
			label: '',
			url: '.course-info a[href]'
		},
		{
			/**
			 * 继续教育选课列表：`.course-list > ul > li` 一张卡，课程名是 `h3`。
			 * 卡片上没有 `<a>`，点卡片由 Vue 打开详情页，所以走「点标记节点」那条路。
			 * 学时 / 讲师在 `p.hourbox` 里，别当成课程名。
			 */
			host: /(^|\.)chinahrt\.com$/i,
			card: '.course-list li',
			name: 'h3',
			label: ''
		}
	];

	const knownRule = KNOWN_CARDS.find((rule) => rule.host.test(location.hostname));
	if (knownRule) {
		const knownCards = Array.prototype.slice.call(document.querySelectorAll(knownRule.card)) as HTMLElement[];
		for (const card of knownCards) {
			if (items.length >= MAX_COURSE_ITEMS) break;
			const nameEl = card.querySelector(knownRule.name) as HTMLElement | null;
			let name = clean((nameEl && nameEl.textContent) || '');
			/** 标题被 ellipsis 截断时 textContent 仍是全名，但个别站点只把全名放在 title 属性里 */
			if (!name && nameEl) name = clean(nameEl.getAttribute('title') || '');
			/** 标题节点没渲染出来时退到封面图的 alt（真实站点里两者一致） */
			if (!name) {
				const img = card.querySelector('img') as HTMLImageElement | null;
				name = clean((img && img.alt) || '');
			}
			if (!name) continue;

			const labelEl = knownRule.label ? (card.querySelector(knownRule.label) as HTMLElement | null) : null;
			const label = clean((labelEl && labelEl.textContent) || '').slice(0, 12);

			/** 有直链就用直链（超星），没有就让「进入课程」去点卡片（智慧树） */
			let href = '';
			if (knownRule.url) {
				const link = card.querySelector(knownRule.url) as HTMLAnchorElement | null;
				const raw = clean((link && (link.getAttribute('href') || link.href)) || '');
				if (raw && /^https?:/i.test(raw)) href = raw;
			}
			push(name, href, card, label);
		}
	}

	/**
	 * 在一张卡片里挑出最像课程名的那段文本
	 *
	 * 只取元素的「直接文本节点」，避免把「课程名 + 学校 + 教师」拼成一长串；
	 * 唯一子元素时允许取子文本（覆盖 `<p class="name"><span>高等数学</span></p>` 这种写法）。
	 */
	const pickTitle = (card: HTMLElement): { el: HTMLElement; text: string } | null => {
		let best: { el: HTMLElement; text: string; score: number } | null = null;
		const nodes = ([card] as HTMLElement[]).concat(
			Array.prototype.slice.call(card.querySelectorAll('*')) as HTMLElement[]
		);

		for (const el of nodes.slice(0, 80)) {
			if (el.children.length > 3) continue;

			let own = '';
			for (let i = 0; i < el.childNodes.length; i++) {
				const node = el.childNodes[i];
				if (node.nodeType === 3) own += node.nodeValue || '';
			}

			let text = clean(own);
			if (!text) {
				const attrTitle = clean(el.getAttribute('title') || '');
				if (attrTitle) text = attrTitle;
			}
			if (!text && el.children.length <= 1) text = clean(el.textContent || '');

			if (!text || text.length < 2 || text.length > 60) continue;
			if (BAD_TEXT.test(text)) continue;

			const score = scoreText(el, text);
			if (!best || score > best.score) best = { el: el, text: text, score: score };
		}

		return best && best.score > 0 ? { el: best.el, text: best.text } : null;
	};

	/**
	 * 找「同构重复」的课程卡片
	 *
	 * 课程列表的卡片 class 完全一致，靠这个特征定位比写死选择器稳：
	 * 智慧树改版换 class 也不会失效，只要它还是「重复的一张张卡片」。
	 */
	const findCards = (): HTMLElement[] => {
		const all = Array.prototype.slice.call(
			document.querySelectorAll('[class*="course" i], [class*="kecheng" i], [class*="lesson" i], [class*="subject" i]')
		) as HTMLElement[];

		const groups: { [key: string]: HTMLElement[] } = {};
		for (const el of all.slice(0, 600)) {
			if (el.querySelector('script,style')) continue;
			const cls = String(el.className || '').trim();
			if (!cls) continue;
			const key = el.tagName + '|' + cls;
			if (!groups[key]) groups[key] = [];
			groups[key].push(el);
		}

		const candidates = Object.keys(groups)
			.map((key) => groups[key])
			.filter((list) => list.length >= 2 && list.length <= 60);
		candidates.sort((a, b) => b.length - a.length);

		let best: { list: HTMLElement[]; score: number } | null = null;

		for (const raw of candidates.slice(0, 6)) {
			/** 组内互相嵌套说明抓到的是外层容器，把父节点剔掉 */
			const list = raw.filter((el) => !raw.some((other) => other !== el && el.contains(other)));
			if (list.length < 2) continue;

			const take = Math.min(list.length, 12);
			let good = 0;
			let labels = 0;
			for (const card of list.slice(0, take)) {
				const picked = pickTitle(card);
				if (picked && picked.text.length >= 3 && !looksLikePerson(picked.text)) good++;
				if (TYPE_RX.test(clean(card.textContent || ''))) labels++;
			}

			const ratio = good / take;
			/** 挑出来的东西大多像人名/学校名，说明这组不是课程卡片 */
			if (ratio < 0.5) continue;

			const score = ratio * 100 + Math.min(list.length, 30) + labels * 2;
			if (!best || score > best.score) best = { list: list, score: score };
		}

		return best ? best.list : [];
	};

	/** 卡片里最像「课程入口」的链接 */
	const pickUrl = (card: HTMLElement): string => {
		let fallback = '';

		/** 卡片本身就是个大链接（常见于整卡可点）时，直接用它的地址 */
		const selfHref = String((card as HTMLAnchorElement).href || '');
		if (card.tagName === 'A' && /^https?:/i.test(selfHref)) {
			if (!/\/teacher|\/author|\/user\/|\/school\/|\/personal/i.test(selfHref)) return selfHref;
		}

		const anchors = Array.prototype.slice.call(card.querySelectorAll('a[href]')) as HTMLAnchorElement[];
		for (const anchor of anchors) {
			const raw = anchor.getAttribute('href') || '';
			if (!raw || raw.indexOf('javascript:') === 0 || raw === '#') continue;

			let abs = '';
			try {
				abs = new URL(raw, location.href).href;
			} catch {
				continue;
			}
			if (!/^https?:/i.test(abs)) continue;

			/** 教师 / 学校 / 个人主页也是平台域名，不能当课程入口 */
			const cls = String(anchor.className || '').toLowerCase();
			const absLc = abs.toLowerCase();
			if (/teacher|author|school|person|user|avatar|logo|cover/.test(cls)) continue;
			if (/\/teacher|\/author|\/user\/|\/school\/|\/personal/.test(absLc)) continue;

			if (platformRx && platformRx.test(abs)) return abs;
			if (!fallback && /course|study|kecheng|learn|class/i.test(abs)) fallback = abs;
		}
		return fallback;
	};

	/** 1) 卡片优先：一张卡片一门课，天然把作者名排除在外（已知站点上面已抽到就不再猜） */
	const cards = items.length >= 2 ? [] : findCards();
	for (const card of cards) {
		if (items.length >= MAX_COURSE_ITEMS) break;
		if (card.getAttribute('data-hh-course')) continue;

		const picked = pickTitle(card);
		if (!picked) continue;

		const typeMatch = clean(card.textContent || '').match(TYPE_RX);
		push(picked.text, pickUrl(card), picked.el, typeMatch ? clean(typeMatch[1]) : '');
	}

	/** 2) 卡片没找到时才退回到链接扫描（部分老站点只有链接） */
	if (items.length < 2) {
		const anchors = Array.prototype.slice.call(document.querySelectorAll('a[href]')) as HTMLAnchorElement[];
		for (const anchor of anchors) {
			if (items.length >= MAX_COURSE_ITEMS) break;
			const raw = anchor.getAttribute('href') || '';
			if (!raw || raw.indexOf('javascript:') === 0 || raw === '#') continue;

			let abs = '';
			try {
				abs = new URL(raw, location.href).href;
			} catch {
				continue;
			}
			if (!/^https?:/i.test(abs)) continue;

			const matched = platformRx ? platformRx.test(abs) : false;
			const generic = /course|kecheng|interaction|study/i.test(abs);
			if (!matched && !generic) continue;

			/** 教师 / 学校 / 个人主页的链接不是课程 */
			const cls = String((anchor as HTMLElement).className || '').toLowerCase();
			const hrefLc = abs.toLowerCase();
			if (/teacher|author|school|person|user|avatar|logo/.test(cls)) continue;
			if (/\/teacher|\/author|\/user\/|\/school\/|\/personal/.test(hrefLc)) continue;

			/** 名字优先取链接内部的标题元素，其次 title 属性、图片 alt，最后才用链接文本 */
			let name = '';
			const inner = anchor.querySelector('[class*="name" i], [class*="title" i], h1, h2, h3, h4') as HTMLElement | null;
			if (inner) name = clean(inner.textContent || '');
			if (!name) name = clean(anchor.getAttribute('title') || '');
			if (!name) {
				const img = anchor.querySelector('img') as HTMLImageElement | null;
				if (img) name = clean(img.alt || '');
			}
			if (!name) {
				const raw2 = clean(anchor.textContent || '');
				/** 很长的链接文本多半是整张卡片拼起来的，不要 */
				name = raw2.length <= 40 ? raw2 : '';
			}
			if (!name) continue;

			/** 2~3 字纯汉字又没别旁证，基本就是作者名/学校简称 */
			if (name.length <= 3 && looksLikePerson(name) && !anchor.getAttribute('title')) continue;

			push(name, abs, anchor, '');
		}
	}

	return { items: items, pageTitle: document.title || '' };
}

/**
 * 在章节目录里挑出「下一个该刷的」
 *
 * 三个条件缺一不可：已解锁（有 onclick）、还有任务点（`todo`）、没被跳过。
 * 抽成纯函数是为了能单测——真实页面上点一次菜单要好几秒，测试跑不动。
 *
 * 排序规则：**必修组 → 选修组 → 其它，同组内保持目录顺序**。
 * 以前是直接取目录顺序里第一个，但超星的目录顺序并不保证必修在前
 * （同一门课里「必修部分 / 选修部分」是两个章分组），平台自带的「下一节」
 * 也只认 DOM 顺序 —— 结果就是必修还剩一堆，人却已经在选修里刷了。
 * 同组内不能重排：闯关模式下前一个没做完，后一个本来就点不进去。
 */
export function pickNextChapter(items: CatalogItem[], skipIds?: string[]): CatalogItem | undefined {
	const skip = skipIds || [];
	const candidates = items.filter(
		(item) => item.status === 'todo' && item.clickable && item.id && skip.indexOf(item.id) === -1
	);
	if (!candidates.length) return undefined;

	/**
	 * 用户在目录里手动点了某一节，就从他点的那一节接着刷
	 *
	 * 以前无条件按「必修优先 + 目录顺序」取第一个，等于每次开始刷课都把人拽回第一节，
	 * 手动选的章节根本不起作用。
	 */
	const active = candidates.find((item) => item.active);
	if (active) return active;

	return candidates
		.slice()
		.sort((a, b) => chapterGroupRank(a.group) - chapterGroupRank(b.group) || (a.order ?? 0) - (b.order ?? 0))[0];
}

/** 分组优先级：必修先刷完，再刷选修；没有分组信息的课一律同级，保持目录顺序 */
export function chapterGroupRank(group?: string): number {
	const text = String(group || '');
	if (/必修/.test(text)) return 0;
	if (/选修/.test(text)) return 1;
	return 2;
}

/**
 * 页面内抽取课程目录（在浏览器里执行，不能引用外部变量）
 *
 * 三个目录的 DOM 完全不一样，按 kind 分派。踩过的坑：
 * - 章节的「章名」节点（"1 必修部分"）既没有 id 也没有 onclick，不是可点条目，
 *   但它是分组信息，必须保留，否则前端展示不出层级；
 * - 超星开着「闯关模式」时，后面的章节**连 onclick 都没有**，靠这一点判定 locked；
 * - 章节的「还剩几个任务点」写在隐藏域 `input.knowledgeJobCount` 里，不是文本；
 * - 作业/考试的锁定态写在 `.span_tip[title]`（"完成49%任务点可参加考试"），
 *   条目本身仍有 onclick，点下去只会弹「暂未开放」——必须提前拦下来。
 */
export function extractCatalogInPage(arg: { kind: CatalogKind }): {
	url: string;
	items: CatalogItem[];
	summary: string;
	empty: boolean;
	message: string;
} {
	const norm = (value: any) =>
		String(value === null || value === undefined ? '' : value)
			.replace(/\s+/g, ' ')
			.trim();

	const kind = arg && arg.kind;
	const items: CatalogItem[] = [];
	let summary = '';
	let message = '';

	if (kind === 'chapter') {
		const nodes = Array.prototype.slice.call(document.querySelectorAll('div.chapter_item')) as HTMLElement[];

		for (const el of nodes) {
			const idMatch = /^cur(\d+)$/.exec(el.id || '');
			const onclick = el.getAttribute('onclick') || '';
			const barEl = el.querySelector('.catalog_sbar');
			const no = norm(barEl && barEl.textContent);
			const nameEl = (el.querySelector('.catalog_name') || el) as HTMLElement;
			const title = norm(nameEl.textContent).replace(no, '').trim();
			if (!title) continue;

			const stateEl = el.querySelector('.catalog_state');
			const completedIcon = el.querySelector('[class*="icon_Completed"], [class*="icon_yiwanc"]') as HTMLElement | null;
			/**
			 * 完成态可能写在三个地方：条目自身（新版 `class="chapter_item icon_Completed"`）、
			 * `.catalog_state`（老版 `icon_yiwanc`）、或内部任意子元素。都拼进来一起判。
			 */
			const stateCls = [
				String(el.className || ''),
				stateEl ? String(stateEl.className || '') : '',
				completedIcon ? String(completedIcon.className || '') : ''
			].join(' ');
			/**
			 * 剩余任务点：新版目录写在 `input.knowledgeJobCount`，老版写在 `input.jobUnfinishCount`。
			 * 两个都读不到时 `pending` 为 0，只能靠状态图标判断（下面 status 的 else 分支）。
			 */
			const jobEl = (el.querySelector('input.knowledgeJobCount') ||
				el.querySelector('input.jobUnfinishCount')) as HTMLInputElement | null;
			const pending = jobEl ? Number(jobEl.value || 0) : 0;
			const taskText = norm((el.querySelector('.catalog_task') || el).textContent);

			/**
			 * 所属「章」：新版目录的章容器是 `.chapter_unit`，里面第一个 `.chapter_item` 是章名
			 * （"1 必修部分"），后面的 `ul.chapter_level > li` 才是小节。
			 * 章名本身也是这个查询的命中项，所以它自己的 group 就是它自己，正好一致。
			 */
			const active =
				el.classList.contains('posCatalog_active') ||
				!!el.parentElement?.classList.contains('posCatalog_active') ||
				!!el.closest('.posCatalog_active');

			const unit = el.closest('.chapter_unit');
			const headEl = unit ? (unit.querySelector(':scope > .chapter_item') as HTMLElement | null) : null;
			const group = headEl ? norm(headEl.textContent).slice(0, 40) : '';

			let status: CatalogItem['status'] = 'unknown';
			let state = '';
			let hint = '';

			if (!idMatch && !onclick) {
				/** 纯分组标题，如 "1 必修部分"：不是条目，只用来分段 */
				state = '';
			} else if (!onclick) {
				status = 'locked';
				state = '未解锁';
				hint = taskText || '需先完成前面的闯关任务点';
			} else if (pending > 0) {
				/**
				 * 剩余任务点数优先于完成图标
				 *
				 * 平台会给「视频做完、测验没做」的小节也打 `icon_Completed`，
				 * 但它的剩余任务点仍然是 1。先判图标的话这种小节会被当成已完成、
				 * 自动刷课直接跳过 —— 测验就永远轮不到。
				 */
				status = 'todo';
				state = '待完成';
				hint = pending + ' 个任务点未完成';
			} else if (/icon_yiwanc|icon_Completed/.test(stateCls)) {
				status = 'done';
				state = '已完成';
			} else if (/chuangguan/.test(stateCls)) {
				status = 'locked';
				state = '未解锁';
				hint = taskText;
			} else {
				status = 'todo';
				state = '未开始';
				hint = taskText;
			}

			items.push({
				id: idMatch ? idMatch[1] : '',
				title,
				no,
				depth: no ? no.split('.').length : 1,
				status,
				state,
				hint,
				clickable: !!onclick,
				onclick,
				active,
				group,
				order: items.length
			});
		}

		const bodyText = norm(document.body && document.body.innerText);
		const progress = /已完成任务点[:：]\s*(\d+)\s*\/\s*(\d+)/.exec(bodyText);
		if (progress) summary = progress[1] + '/' + progress[2] + ' 任务点';
	} else if (kind === 'work') {
		const lis = Array.prototype.slice.call(
			document.querySelectorAll('.bottomList ul > li, .work-list ul > li, .has-content ul > li')
		) as HTMLElement[];

		for (const el of lis) {
			const onClickEl = el.querySelector('[onclick]') as HTMLElement | null;
			const onclick = onClickEl ? onClickEl.getAttribute('onclick') || '' : '';
			const titleEl = el.querySelector('.overHidden2, .title, p');
			const title = norm(titleEl && titleEl.textContent) || norm(el.textContent).slice(0, 60);
			if (!title) continue;

			const state = norm((el.querySelector('.status') || {}).textContent);
			const tipEl = el.querySelector('.span_tip');
			const tip = tipEl ? norm(tipEl.getAttribute('title') || tipEl.textContent) : '';
			const time = norm((el.querySelector('.time') || {}).textContent);
			const digits = /(\d{6,})/.exec(onclick);

			let status: CatalogItem['status'] = 'unknown';
			if (!onclick) status = 'locked';
			else if (/已完成|已提交|已批阅/.test(state)) status = 'done';
			else if (tip && /任务点|未开放|无法|不能/.test(tip)) status = 'locked';
			else status = 'todo';

			items.push({
				id: digits ? digits[1] : '',
				title,
				no: '',
				depth: 0,
				status,
				state,
				hint: [tip, time].filter(Boolean).join(' · '),
				clickable: !!onclick,
				onclick
			});
		}

		const bodyText = norm(document.body && document.body.innerText);
		const progress = /\b(\d+)\s*\/\s*(\d+)\b/.exec(bodyText);
		if (progress) summary = progress[1] + '/' + progress[2];
	} else {
		const lis = Array.prototype.slice.call(
			document.querySelectorAll('.bottomList ul > li, .exam-list ul > li')
		) as HTMLElement[];

		for (const el of lis) {
			const onClickEl = el.querySelector('[onclick]') as HTMLElement | null;
			const onclick = onClickEl ? onClickEl.getAttribute('onclick') || '' : '';
			const titleEl = el.querySelector('.right-content p, p');
			const title = norm(titleEl && titleEl.textContent) || norm(el.textContent).slice(0, 60);
			if (!title) continue;

			const state = norm((el.querySelector('p.status, .status') || {}).textContent);
			const tipEl = el.querySelector('.span_tip');
			const tip = tipEl ? norm(tipEl.getAttribute('title') || tipEl.textContent) : '';
			const time = norm((el.querySelector('.time') || {}).textContent);

			/** goTest(courseId, examId, …)，第 2 个参数就是 examId */
			let id = '';
			const go = /goTest\(([^)]*)\)/i.exec(onclick);
			if (go) {
				const parts = go[1].split(',');
				id = String(parts[1] || '').replace(/["'\s]/g, '');
			}

			let status: CatalogItem['status'] = 'unknown';
			if (!onclick) status = 'locked';
			else if (/已完成|已交|已提交/.test(state)) status = 'done';
			else if (tip && /任务点|未开放|未开始|无法|不能/.test(tip)) status = 'locked';
			else status = 'todo';

			items.push({
				id,
				title,
				no: '',
				depth: 0,
				status,
				state,
				hint: [tip, time].filter(Boolean).join(' · '),
				clickable: !!onclick,
				onclick
			});
		}

		const bodyText = norm(document.body && document.body.innerText);
		if (/暂无考试/.test(bodyText)) message = '这门课还没有安排考试';
	}

	const real = items.filter((item) => !!item.id || item.status !== 'unknown');
	if (!real.length && !message) {
		const bodyText = norm(document.body && document.body.innerText);
		message = /暂无作业/.test(bodyText) ? '这门课还没有布置作业' : '没有读到内容，请稍后重试';
	}

	return { url: location.href, items, summary, empty: real.length === 0, message };
}

/**
 * 页面内点击目录里的某一条（在浏览器里执行，不能引用外部变量）
 *
 * 章节按 `#cur<chapterId>` 定位；考试按 `goTest(…, examId, …)` 里的 examId 比对；
 * 其余按 onclick 文本里是否出现 id。点之前统一看一次 `.span_tip`，
 * 锁定态点下去只会弹「暂未开放」，不如直接告诉用户原因。
 */
export function clickCatalogItemInPage(arg: { kind: CatalogKind; id: string }): {
	ok: boolean;
	reason?: string;
	title?: string;
} {
	const norm = (value: any) =>
		String(value === null || value === undefined ? '' : value)
			.replace(/\s+/g, ' ')
			.trim();

	const kind = arg && arg.kind;
	const id = String((arg && arg.id) || '');
	if (!id) return { ok: false, reason: '缺少条目标识' };

	let el: HTMLElement | null = null;

	if (kind === 'chapter') {
		el = document.querySelector('div.chapter_item#cur' + id) as HTMLElement | null;
		if (el && !el.getAttribute('onclick')) {
			return { ok: false, reason: '这一节还没解锁，需要先完成前面的闯关任务点' };
		}
	} else {
		const selector =
			kind === 'exam'
				? '.bottomList li [onclick], .exam-list li [onclick]'
				: '.bottomList li [onclick], .has-content li [onclick]';
		const all = Array.prototype.slice.call(document.querySelectorAll(selector)) as HTMLElement[];

		el =
			all.find((node) => {
				const text = node.getAttribute('onclick') || '';
				if (kind === 'exam') {
					const go = /goTest\(([^)]*)\)/i.exec(text);
					if (!go) return false;
					return String(go[1].split(',')[1] || '').replace(/["'\s]/g, '') === id;
				}
				return text.indexOf(id) !== -1;
			}) || null;
	}

	if (!el) return { ok: false, reason: '页面上找不到这一条，请刷新目录后重试' };

	const card = el.closest('li') || el;
	const tipEl = card.querySelector('.span_tip');
	const tip = tipEl ? norm(tipEl.getAttribute('title') || tipEl.textContent) : '';
	if (tip && /任务点|未开放|无法|不能/.test(tip)) {
		return { ok: false, reason: '这一条还没解锁：' + tip };
	}

	const title = norm(el.textContent).slice(0, 60);
	el.click();
	return { ok: true, title };
}

/** 格式化浏览器拓展启动参数 */
function formatExtensionArguments(extensionPaths: string[]) {
	const paths = extensionPaths.map((p) => p.replace(/\\/g, '/')).join(',');
	return paths.length === 0 ? [] : [`--disable-extensions-except=${paths}`, `--load-extension=${paths}`];
}

function loggerPrefix() {
	return `[鸿鹄易学] ${new Date().toLocaleTimeString()}`;
}

/** 答题 / AI 配置的键（扩展与桌面端两侧都用这几个） */
const ANSWER_CONFIG_KEYS = [
	'common.settings.answererWrappers',
	'common.settings.disabledAnswererWrapperNames',
	'common.ai-settings.aiEndpoint',
	'common.ai-settings.aiApiKey',
	'common.ai-settings.aiModel',
	/** 联网搜索开关（符合 DeepSeek 联网搜索 API 规范的接口生效） */
	'common.ai-settings.aiWebSearch',
	/** 强制联网搜索开关（打开后提示词里明确要求必须先联网搜索查证） */
	'common.ai-settings.aiWebSearchForce',
	'common.ai-settings.referenceDocs'
];

/**
 * 桌面端配置变化 → 实时同步进扩展（下行轮询）
 *
 * 启动时只注入一次，浏览器一直开着时用户在桌面端改了配置就不生效 —— 这里补上实时性。
 *
 * 方向是单向的：**桌面端是唯一编辑源**（扩展面板在开关开启时不提供编辑入口）。
 * 因此这里不需要处理上行，也不会有两边互相覆盖的问题；
 * 如果用户在本浏览器关了「使用桌面端统一配置」，就停止下发，让本地配置独立生效。
 *
 * 5 秒一轮：比 8 秒更跟手，CDP 往返只有几十毫秒，开销可忽略。
 */
function watchDesktopConfigChanges(browser: BrowserContext, serverPort: number) {
	/** 上一次下发的快照，避免每轮都重复写 storage */
	let last = '';
	const timer = setInterval(async () => {
		try {
			const worker = browser.serviceWorkers()[0];
			if (!worker) return;

			/**
			 * 开关判断与心跳保活都已移除
			 *
			 * 现在只有一个一次性标记 `desktopManaged`（见 markDesktopManaged），
			 * 没有会随时间漂移的状态：浏览器开多久、桌面端重启多少次都不影响，
			 * 所以轮询这里只需要盯着配置有没有变、变了就下发。
			 */
			const res = await fetch(`http://127.0.0.1:${serverPort}/api/answer-config?scope=shared`, {
				signal: AbortSignal.timeout(2000)
			}).then((r) => r.json());
			const config = res?.config;
			if (!config || !Object.keys(config).length) return;

			const patch: Record<string, any> = {};
			for (const key of ANSWER_CONFIG_KEYS) {
				if (key in config) patch[key] = config[key];
			}
			if (!Object.keys(patch).length) return;

			const json = JSON.stringify(patch);
			if (json === last) return;
			last = json;

			await worker.evaluate((data: Record<string, any>) => {
				/* @ts-ignore 该回调在扩展的 service worker 上下文里执行 */
				return chrome.storage.local.set(data);
			}, patch);

			const brief = Object.keys(patch)
				.map(
					(k) => `${k.split('.').pop()}=${Array.isArray(patch[k]) ? `[${patch[k].length}]` : patch[k] ? '有值' : '空'}`
				)
				.join(', ');
			console.log(`[配置] 桌面端改动已实时同步到扩展：${brief}`);
		} catch (e) {
			// 扩展没起、页面正在跳转时读不到，忽略这一轮
		}
	}, 5000);
	browser.once('close', () => clearInterval(timer));
}

/**
 * 写下「这台浏览器归桌面端管理」的一次性标记
 *
 * 只写一次：已存在 true 就不再动它，也不提供反向操作。
 * 扩展侧 `isUsingDesktopConfig()` 只看这个值，所以不需要心跳、过期时间之类的兜底。
 */
async function markDesktopManaged(browser: BrowserContext): Promise<void> {
	try {
		let worker = browser.serviceWorkers()[0];
		if (!worker) {
			worker = await browser.waitForEvent('serviceworker', { timeout: 4000 });
		}
		await worker.evaluate(
			({ key, value }) => {
				/**
				 * 这里不能用 async/await
				 *
				 * target 是 es2016，tsc 会把 async 编译成 `__awaiter(...)`，
				 * 而这个回调是序列化到扩展的 service worker 里执行的，那边没有这个 helper ——
				 * 实测报 `ReferenceError: __awaiter is not defined`，标记一次都没写进去。
				 * 所以用 `.then` 链，编译后不依赖任何 helper。
				 */
				/* @ts-ignore 该回调在扩展的 service worker 上下文里执行，主进程的类型环境里没有 chrome */
				const store = chrome.storage.local;
				return store.get([key]).then((cur: Record<string, any>) => {
					/**
					 * 必须用 `!== true`，不能用 `=== undefined`
					 *
					 * 扩展初始化时会把这个字段的 `defaultValue: false` 主动写进 storage，
					 * 所以它从来不是 undefined —— 用 undefined 判断等于永不写入（实测踩过）。
					 */
					if (cur[key] !== true) {
						return store.set({ [key]: value });
					}
				});
			},
			{ key: 'common.settings.desktopManaged', value: true }
		);
	} catch (e: any) {
		console.log('[启动] 写桌面端管理标记失败：' + (e?.message || e));
	}
}

/**
 * 把答题 / AI 配置直接写进扩展的 `chrome.storage.local`（启动时注入一次）
 *
 * 扩展侧原本自己探测桌面端（`GM_xmlhttpRequest` → `localhost:15319`），但那条链在伪 Window
 * 沙箱里换不回来回包：bridge 的定时器、后台的 AbortController、polyfill 的 timeout 全试过，
 * 最后一样卡在「正在检测桌面端…」不动 —— 配置同步从此没成功过，面板只能显示本地默认值。
 *
 * worker 是纯 Node 进程，没有这层限制，所以反过来做：
 *   ① 直接 fetch 桌面端接口拿配置（Node fetch 不受浏览器沙箱限制）；
 *   ② 用 CDP 连上扩展的 service worker，`chrome.storage.local.set` 写进去。
 * 扩展一启动 storage 里就是对的，面板天然显示正确，不依赖它自己去请求。
 *
 * @returns 实际写入的配置（作为上行轮询的初始快照，避免立刻把刚注入的值又推回去）
 */
async function syncAnswerConfigToExtension(browser: BrowserContext, serverPort: number): Promise<Record<string, any>> {
	try {
		/**
		 * 先打标记，再谈配置
		 *
		 * 「这台浏览器归桌面端管」是一个一次性标记，写在扩展 storage 里、此后永不改变。
		 * 扩展只认它来决定面板是否只读 —— 不用心跳、不用有效期，
		 * 浏览器挂多久、客户端哪个版本都不会让状态漂移。
		 *
		 * 必须放在配置判断之前：桌面端还没配任何东西时下面会提前 return，
		 * 而那种情况下浏览器同样归桌面端管，面板照样该是只读的。
		 */
		await markDesktopManaged(browser);

		const res = await fetch(`http://127.0.0.1:${serverPort}/api/answer-config?scope=shared`, {
			signal: AbortSignal.timeout(2500)
		}).then((r) => r.json());
		const config = res?.config;
		if (!config || !Object.keys(config).length) {
			console.log('[启动] 桌面端没有答题配置，跳过注入');
			return {};
		}

		const patch: Record<string, any> = {};
		for (const key of ANSWER_CONFIG_KEYS) {
			if (key in config) patch[key] = config[key];
		}
		if (!Object.keys(patch).length) {
			console.log('[启动] 桌面端答题配置为空，跳过注入');
			return {};
		}

		/** 扩展的 service worker 可能还没起来，等一会儿（最多 4 秒） */
		let worker = browser.serviceWorkers()[0];
		if (!worker) {
			worker = await browser.waitForEvent('serviceworker', { timeout: 4000 });
		}
		await worker.evaluate((data: Record<string, any>) => {
			/* @ts-ignore 该回调在扩展的 service worker 上下文里执行，主进程的类型环境里没有 chrome */
			return chrome.storage.local.set(data);
		}, patch);
		const brief = Object.keys(patch)
			.map(
				(k) => `${k.split('.').pop()}=${Array.isArray(patch[k]) ? `[${patch[k].length}]` : patch[k] ? '有值' : '空'}`
			)
			.join(', ');
		console.log(`[启动] 已注入 ${Object.keys(patch).length} 项答题配置到扩展：${brief}`);
		return patch;
	} catch (e: any) {
		console.log('[启动] 注入答题配置失败：' + (e?.message || e));
		return {};
	}
}

/**
 * 运行脚本
 */
export async function launchBrowser({
	executablePath,
	headless,
	args,
	userDataDir,
	automationScripts,
	closeableExtensionHomepages,
	bookmarksPageUrl,
	serverPort,
	authToken,
	browserInfo,
	uid,
	config,
	getAutoStop,
	autoGlow,
	onLaunch,
	onAutomationDone,
	onAutomationFinish
}: Required<Pick<LaunchOptions, 'executablePath' | 'headless' | 'args'>> & {
	/** 是否显示「正在自动操作中」流光（渲染端设置，默认开启） */
	autoGlow?: boolean;
	/** 用户数据目录 */
	userDataDir: string;
	/** 可关闭的浏览器拓展主页 */
	closeableExtensionHomepages: string[];
	/** 自动化程序 */
	automationScripts: AS[];
	/** 当前定时任务给扩展「定时停止」的覆盖（null=没有定时任务） */
	getAutoStop?: () => AutoStopOverride | null;
	/** 初始导航页地址 */
	bookmarksPageUrl?: string;
	/** 鸿鹄易学服务器端口 */
	serverPort: number;
	/** 软件辅助权限认证 */
	authToken: string;
	/** 浏览器信息 */
	browserInfo?: BrowserInfo;
	uid: string;
	config?: BrowserConfig;
	onLaunch?: (browser: BrowserContext) => void;
	/**
	 * 启动时自动跑的自动化程序结束后的回调
	 *
	 * 把「登录后最终停在哪一页 / 落在哪个平台」交回给 worker：
	 * 远程端随后要点「选课」时，就不用猜去哪儿读课程了。
	 */
	onAutomationDone?: (result: { page?: Page; platformId?: string }) => void;
	/**
	 * 启动时自动跑的自动化程序**全部结束**后的回调（成功、失败、没有脚本都会调用）
	 *
	 * 与 onAutomationDone 的区别：那个只在脚本真正落地时调用，没配脚本时根本不来，
	 * 不能当作「登录已经跑完」的信号。读课程列表必须等这里。
	 */
	onAutomationFinish?: () => void;
}) {
	return new Promise<void>((resolve, reject) => {
		/** 握手耗时参考：全新 profile 约 0.5~2 秒；已有大量会话/扩展的 profile 可达 10~15 秒 */
		const launchStartedAt = Date.now();
		console.log(`[启动] 开始拉起浏览器 exe=${executablePath} userDataDir=${userDataDir} 附加参数=${args.length} 个`);

		chromium
			.launchPersistentContext(userDataDir, {
				headless,
				viewport: null,
				executablePath,
				ignoreHTTPSErrors: true,
				acceptDownloads: true,
				ignoreDefaultArgs: ['--disable-extensions', '--enable-automation'],
				/**
				 * 显式限制握手超时。playwright 默认 180 秒，而渲染端的启动看门狗是 120 秒：
				 * 浏览器窗口已经弹出、但 DevTools 通道没连上时会一直等，
				 * 结果就是「用户看到浏览器起来了、远程端永远显示启动中」，120 秒后又被判成未运行。
				 * 这里收到 60 秒，保证失败原因能在看门狗之前被明确抛出。
				 */
				timeout: 60 * 1000,
				args: [
					'--window-position=0,0',
					'--no-first-run',
					'--no-default-browser-check',
					'--allow-file-access-from-files',
					/**
					 * 上一次异常退出（崩溃 / 被强杀 / 启动超时）后，Edge 与 Chrome 都会在下次启动时
					 * 弹「恢复页面」气泡并尝试恢复整批标签页，恢复期间 DevTools 握手会拖到几十秒，
					 * 表现为「浏览器窗口已经出现了，但状态一直卡在启动中」。
					 * 关掉这个气泡，启动耗时即可回到正常水平。
					 */
					'--hide-crash-restore-bubble',
					// AppImage 下无法可靠保留 chrome-sandbox 的 setuid 位，Linux 关闭沙箱；
					// Windows/macOS 保留沙箱以收紧攻击面。
					...(process.platform === 'linux' ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
					...args
				]
			})
			.then(async (browser) => {
				console.log(`[启动] 握手完成，耗时 ${Date.now() - launchStartedAt}ms，初始页面数 ${browser.pages().length}`);

				// 处理浏览器初始
				handleBrowserInit(browser, { enable_dialog: config?.enable_dialog, userDataDir });

				/**
				 * 把答题/AI 配置写进扩展 storage
				 *
				 * 放在 onLaunch/resolve 之前：扩展一加载页面读的就是这份，
				 * 否则面板会先渲染一次「未配置」。函数内部全程 try/catch + 超时，失败不影响启动。
				 */
				await syncAnswerConfigToExtension(browser, serverPort);
				/**
				 * 下行实时同步：浏览器开着时在桌面端改配置也要能生效
				 *
				 * 单向：桌面端是唯一编辑源。上行轮询（扩展→桌面端）已停用 ——
				 * 扩展面板在开关开启时不提供编辑入口，没有需要上传的改动。
				 */
				watchDesktopConfigChanges(browser, serverPort);

				/**
				 * 自动化脚本清单必须先在这里留痕
				 *
				 * `resolve()` 之后 worker 的 stdout 不再转发到主进程日志 ——
				 * 后面 `runAutomationScripts` 里的日志（包括 `[启动] 自动化脚本：N 个`）
				 * 在日志文件里根本看不到，之前排查「配了却不执行」就被这一点误导了很久。
				 * 所以把最关键的「到底传进来几个脚本」放在 resolve 之前打。
				 */
				console.log(
					`[启动] 自动化脚本：${automationScripts.length} 个${
						automationScripts.length ? '（' + automationScripts.map((s) => s.name).join('、') + '）' : '（未配置）'
					}`
				);

				// 浏览器进程已就绪：立即触发 onLaunch 并 resolve，
				// 否则导航页加载、开发者模式、自动化脚本任何一步抛错/卡住
				// 都会让远程端永远停留在「启动中」且无法截图（浏览器本身却在正常刷课）。
				onLaunch?.(browser);
				resolve();

				// 后续初始化步骤转为后台执行：失败只记日志，不再影响启动状态
				try {
					/** 浏览器启动时自带的那一页：改造成导航页，之后只往它写启动进度 */
					const [blankPage] = browser.pages();
					/** 导航页可能还没挂载完，缺接口只提示一次，避免刷屏 */
					let stepTipWarned = false;

					/**
					 * 显示步骤提示
					 */
					const step = async (tips: string | string[], opts?: { loading?: boolean; warn?: boolean }) => {
						const { loading = true, warn = false } = opts || {};
						/**
						 * 只往「还是导航页」的那一页写状态。
						 *
						 * 页面一旦被登录脚本或用户导航到别的站点，`setBookmarkLoadingState` 就不存在了；
						 * 以前这里会退回 `document.body.textContent = tips`，把一张真实网页清成一行文字 ——
						 * 这正是「登录完成后页面变成一行『浏览器初始化完成。』」的成因。
						 * 现在拿不到接口就什么都不写：宁可少一条提示，也不能毁掉页面内容。
						 */
						if (!blankPage || blankPage.isClosed() || !isBookmarksPageUrl(blankPage.url(), serverPort)) return;
						const applied = await blankPage
							.evaluate(
								(state) => {
									// @ts-ignore 鸿鹄易学导航页自带的方法
									const setState = window.setBookmarkLoadingState;
									if (typeof setState !== 'function') return false;
									setState(state);
									return true;
								},
								{ tips: Array.isArray(tips) ? tips : [tips], loading, warn }
							)
							.catch(() => false);
						if (!applied && !stepTipWarned) {
							stepTipWarned = true;
							console.warn('导航页尚未就绪（缺少 setBookmarkLoadingState），启动提示暂不显示');
						}
					};

					// 加载本地导航页
					await blankPage.goto(bookmarksPageUrl || 'about:blank');
					console.log('浏览器初始化：导航页已加载');

					// 打开开发者模式
					await openExtensionDeveloperMode(browser, executablePath.toLowerCase().includes('edge'));

					// 必须先打开开发者模式，才能关闭额外拓展页，否则打开开发者模式可能会重启插件，导致出现新的额外页面
					// 关闭拓展加载时弹出的首页（内置鸿鹄易学扩展无主页，跳过等待）
					if (closeableExtensionHomepages.length) {
						waitAndCloseExtensionHomepage({ browser, closeableExtensionHomepages }).catch(() => {});
					}

					// 鸿鹄易学扩展随浏览器启动自动加载，不再安装任何用户脚本
					/**
					 * 「正在自动操作中」流光覆盖层。
					 * 扩展通过远程动作操作页面时由 `hh-script-actions` 路由触发（pulse），
					 * 启动时的自动程序（登录/选课）在下面对整段常显。
					 */
					const overlay = attachAutomationOverlay(browser, { enabled: autoGlow !== false });
					// 监听网络请求
					browserNetworkRoute(authToken, browser, getAutoStop, overlay, uid);

					// 运行自动化程序（导航页不参与，脚本自己新开标签）
					/**
					 * 先留痕
					 *
					 * `runAutomationScripts` 在数组为空时是**静默 return** 的，
					 * 出问题时日志里「没配置脚本」和「配了但没执行」长得一模一样，
					 * 之前排查就被这一点卡住。这里明确打出数量和名字。
					 */
					console.log(
						`[启动] 自动化脚本：${automationScripts.length} 个${
							automationScripts.length
								? '（' + automationScripts.map((s) => s.name).join('、') + '）'
								: '（未配置，跳过）'
						}`
					);
					if (automationScripts.length) {
						overlay.show('正在自动操作中 · 自动程序', true);
					}
					try {
						await runAutomationScripts({
							browser,
							automationScripts,
							serverPort,
							step,
							navPage: blankPage,
							onDone: onAutomationDone
						});
					} finally {
						overlay.hide();
					}

					/**
					 * 自动化程序全部结束。
					 *
					 * 必须显式通知渲染进程：自动刷课要等登录脚本跑完才能读课程列表，
					 * 之前只能靠「猜一个延时」，登录慢一点（滑块、短信）就会读到空列表，
					 * 登录快一点又白等半分钟。
					 *
					 * 先置 worker 侧的「可以读了」，再发消息：渲染端收到消息就会立刻来读，
					 * 反过来写会让那次读取又撞上还没解除的门槛。
					 */
					onAutomationFinish?.();
					send('automation-done');

					await step('浏览器初始化完成。', { loading: false });
					console.log('浏览器初始化全部完成');
				} catch (err) {
					console.error('浏览器初始化步骤失败（不影响使用）：', err instanceof Error ? err.message : String(err));
					/** 初始化中途失败也要给个「自动化阶段结束」的信号，否则自动刷课会白等 5 分钟超时 */
					onAutomationFinish?.();
					send('automation-done');
				}
			})
			.catch((err) => {
				console.error(
					`[启动] 握手失败，耗时 ${Date.now() - launchStartedAt}ms：${err instanceof Error ? err.message : String(err)}`
				);
				reject(err);
			});
	});
}

function send(event: string, ...args: any[]) {
	process.send?.({ event, args });
}

/**
 * 将脚本配置转换为可用的对象配置
 * @param configs
 */
function transformScriptConfigToRaw(configs: AS['configs']) {
	const raw = Object.create({});
	for (const key in configs) {
		if (Object.prototype.hasOwnProperty.call(configs, key)) {
			Reflect.set(raw, key, configs[key].value);
		}
	}
	return raw;
}

/**
 * 运行自动化程序
 */
export async function runAutomationScripts(opts: {
	browser: BrowserContext;
	serverPort: number;
	automationScripts: AS[];
	step: (tips: string | string[], opts?: { loading?: boolean; warn?: boolean }) => Promise<void>;
	/** 导航页（启动进度页）：绝不能被脚本占用 */
	navPage?: Page;
	/** 跑完后把「落在哪一页 / 哪个平台」交回 worker，供远程端读课程、选课直接复用 */
	onDone?: (result: { page?: Page; platformId?: string }) => void;
}) {
	const { automationScripts, browser, serverPort, step, navPage, onDone } = opts;

	if (!automationScripts.length) return;

	/**
	 * 挑一张页交给脚本：**一律新开**。
	 *
	 * 曾经为了不「多一个空白页」去复用启动时留下的页面，结果把导航页导航走了：
	 * 用户再也看不到导航页，启动流程收尾时还会往那张已经变成平台页的标签里写状态文字，
	 * 整页被清成一行「浏览器初始化完成。」。导航页必须留着，脚本自己新开一张。
	 * 只有真存在一张闲置的 about:blank 时才顺手复用。
	 */
	const pickScriptPage = async (): Promise<Page> => {
		const alive = browser.pages().filter((item) => !item.isClosed());
		const usable = alive.filter((item) => item !== navPage && !isBookmarksPageUrl(item.url(), serverPort));
		const spare = usable.find((item) => !item.url() || item.url() === 'about:blank');
		return spare || (await browser.newPage());
	};

	for (const ps of automationScripts) {
		await step(`正在执行自动化程序 - ${ps.name} ...`);
		const configs = transformScriptConfigToRaw(ps.configs);

		let matched = false;
		for (const script of AutomationScripts) {
			/** 改过名的脚本：旧条目还叫老名字，靠 aliases 认回来，别让它在启动时被静默跳过 */
			if (script.name !== ps.name && !(script.aliases || []).includes(ps.name)) continue;
			matched = true;

			script.on('script-data', (...msg) => console.log(...msg));
			script.on('script-error', (...msg) =>
				console.error('自动化程序错误：', ...msg.map((m) => ScriptWorker.getTransformedErrorMessage(m)))
			);

			const page = await pickScriptPage();

			try {
				await script.run(page, configs, {
					ocrApiUrl: `http://localhost:${serverPort}/ocr`,
					ocrApiImageKey: 'image',
					detBackgroundKey: 'det_bg',
					detTargetKey: 'det_target'
				});
			} catch (err) {
				console.error(
					'自动化程序错误：',
					ScriptWorker.getTransformedErrorMessage(err instanceof Error ? err.message : String(err))
				);
			}

			/** 登录脚本常自己开新标签（扫码 / 滑块 / 单点登录），落地页未必是传进去那张 */
			const alive = browser.pages().filter((item) => !item.isClosed());
			const landed = alive
				.slice()
				.reverse()
				.find((item) => detectCoursePlatform(item.url()));
			const platformId = detectCoursePlatform(landed?.url() || '')?.id;

			/**
			 * 脚本什么都没干就结束（配置错、直接抛错等）会留下一张纯空白页：
			 * 既没有内容也没有平台信息，关掉比留着干净（仅当还有别的页面可留）。
			 */
			if (!landed && alive.length > 1 && !page.isClosed() && (!page.url() || page.url() === 'about:blank')) {
				console.log('[自动化] 主动关闭标签：自动化脚本没落地，清理空白页');
				await page.close().catch(() => {});
			}

			onDone?.({ page: landed, platformId });
			break;
		}

		if (!matched) {
			console.warn(
				`[启动] 自动化：「${ps.name}」没有匹配到任何脚本（可用脚本：${AutomationScripts.map((s) => s.name).join(
					'、'
				)}）`
			);
		}
	}
}

/**
 * 关闭浏览器拓展主页
 */
async function waitAndCloseExtensionHomepage(opts: { browser: BrowserContext; closeableExtensionHomepages: string[] }) {
	return new Promise<any>((resolve, reject) => {
		const timeout = setTimeout(() => {
			clearInterval(interval);
			reject(new Error('浏览器拓展加载超时，请尝试重启浏览器，或者查看网络情况。'));
		}, 60 * 1000);
		const interval = setInterval(async () => {
			const includes: Page[] = [];
			for (const page of opts.browser.pages()) {
				// 当拓展主页无法访问时，会跳转到chrome-error://chromewebdata/，此时获取的url为chrome-error://chromewebdata/，而不是拓展主页的url，但是title是拓展主页的host
				const title = page.url() === 'chrome-error://chromewebdata/' ? await page.title() : '';
				if (
					opts.closeableExtensionHomepages.some((homepage) =>
						page.url() === 'chrome-error://chromewebdata/' ? homepage.includes(title) : page.url().includes(homepage)
					)
				) {
					includes.push(page);
				}
			}
			if (includes.length) {
				clearInterval(interval);
				clearTimeout(timeout);
				Promise.all(includes.map(async (page) => page.close()))
					.then(resolve)
					.catch(reject);
			}
		}, 1000);
	});
}

/**
 * 扩展 ⇄ 桌面端 实时同步通道的落库（按浏览器实例分开存）
 *
 * 通道名 `hh-ext-sync`，报文按 `event` 区分：
 *   state           运行状态（active/心跳，运行中每 20 秒续租），用于页面流光与「脚本已停」判断
 *   course-finished 一门课的任务点全部完成，带课程名/地址
 *
 * 原来只有一条 `hh-automation-state` 报文，语义被写死成「流光开关」，
 * 业务信息只能靠桌面端轮询 DOM 去猜：光效熄了、脚本明明弹了「全部任务点已完成」，
 * 业务逻辑却还要再等几分钟安静时长。现在业务事件走自己的通道，收到就能立刻收工换课。
 *
 * 旧通道名继续应答（同一套处理逻辑），避免用户手上还是旧扩展时直接哑掉。
 */
interface ExtSyncRecord {
	/**
	 * 运行状态：一个来源（页面标签 + 任务名）一条
	 *
	 * 按来源分开记，是因为同一门课里可能同时跑「课程学习」和「章节测试」：
	 * 只留最后一条的话，章节测试结束时那条 `active: false` 会把还在刷视频的
	 * 课程学习也判成「脚本已停」。空表就表示这一轮还没收到过状态，
	 * 不能拿「空对象 + at:0」代替 —— 否则「没收过状态」会被当成「很久以前就停了」。
	 */
	states: Map<string, { label: string; active: boolean; at: number }>;
	/** 业务事件环形缓冲：只留最近 20 条，给排查用 */
	events: { event: string; data: Record<string, unknown>; at: number }[];
	/** 最近一次「课程任务点全部完成」事件（换课时会被清掉，不会串到下一门） */
	courseFinished?: { at: number; course: string; url: string };
}

/** 状态报文多久没刷新就视为失效（心跳 20 秒，留 3 倍余量） */
const EXT_SYNC_STATE_STALE_MS = 60 * 1000;

const extSyncRecords = new WeakMap<BrowserContext, ExtSyncRecord>();

function getExtSyncRecord(browser: BrowserContext): ExtSyncRecord {
	let record = extSyncRecords.get(browser);
	if (!record) {
		record = { states: new Map(), events: [] };
		extSyncRecords.set(browser, record);
	}
	return record;
}

function browserNetworkRoute(
	authToken: string,
	browser: BrowserContext,
	getAutoStop?: () => AutoStopOverride | null,
	overlay?: AutomationOverlay,
	browserUid?: string
) {
	browser.route(/hh-environment/, async (route) => {
		await route.fulfill({
			status: 200,
			body: JSON.stringify({
				environment: 'playwright',
				/**
				 * 浏览器实例标识。
				 *
				 * 扩展侧用它区分「共用全局答题配置」还是「本浏览器单独一份」：
				 * 扩展拿不到桌面端的 browser uid（只在导航页 URL 与 user-data-dir 里），
				 * 所以借这条每条请求都会被拦截的桥接接口下发。
				 */
				browserUid: browserUid || ''
			})
		});
	});
	/**
	 * 定时任务期间扩展「定时停止」的时间来源
	 *
	 * 扩展每次进入学习页（以及运行中定期）请求这里：有定时任务时按桌面方案的截止时间
	 * 倒计时；`autoStop` 为 null 时扩展回退到自己保存的 `stopTimeMinutes`。
	 * 路由注册在浏览器实例上，所以每台浏览器拿到的是它自己的方案。
	 */
	browser.route(/hh-autostop/, async (route) => {
		await route.fulfill({
			status: 200,
			contentType: 'application/json',
			/** 扩展每 20 秒来问一次，任何缓存都会让它按旧时间倒计时 */
			headers: { 'Cache-Control': 'no-store' },
			body: JSON.stringify({
				environment: 'playwright',
				autoStop: getAutoStop ? getAutoStop() : null,
				now: Date.now()
			})
		});
	});
	/**
	 * 扩展 ⇄ 桌面端 实时同步通道。
	 *
	 * 脚本的自动任务直接在页面 DOM 上跑，不经过 hh-script-actions，只能自己上报。
	 * 报文只有一个入口，按 `event` 分发，方便以后继续加类型：
	 *   { event: 'state', source, label, active }              运行状态（流光 + 脚本是否已停）
	 *   { event: 'course-finished', source, data: { course, url } }  本门课任务点全部完成
	 * 请求不执行任何页面动作，因此不需要动作密钥；路由不会把请求发往平台。
	 */
	const onExtSync = async (route: Route) => {
		const req = route.request();
		let status = 200;
		try {
			if (req.method().toUpperCase() !== 'POST') {
				status = 405;
			} else {
				const data = (req.postDataJSON() || {}) as {
					event?: unknown;
					source?: unknown;
					label?: unknown;
					active?: unknown;
					data?: unknown;
				};
				const source = typeof data.source === 'string' ? data.source.slice(0, 160) : '';
				const event = typeof data.event === 'string' ? data.event.trim().slice(0, 40) : '';

				if (!source) {
					status = 400;
				} else {
					const record = getExtSyncRecord(browser);
					/** 旧通道（hh-automation-state）的报文没有 event 字段，按运行状态处理 */
					const isState = event === 'state' || (!event && 'active' in data);
					if (isState) {
						const label = typeof data.label === 'string' ? data.label.trim().slice(0, 40) : '';
						const active = data.active === true;
						/**
						 * 顺手清掉「声称在跑但早就不发心跳」的来源，长会话里每次开页面
						 * 都换一个 source，不清会一直堆；inactive 的结论不清（见 studyState 注释）。
						 */
						const now = Date.now();
						for (const [key, item] of record.states) {
							if (item.active && now - item.at > EXT_SYNC_STATE_STALE_MS) record.states.delete(key);
						}
						record.states.set(source, { label, active, at: now });
						if (!active) console.log(`[自动化] 扩展脚本上报停止：${label || source}`);
						overlay?.setSourceActive(`extension:${source}`, `正在自动操作中 · ${label || '扩展自动任务'}`, active);
					} else if (!event) {
						/** 既不是状态、也没带事件名：报文无效，别记成一条空事件 */
						status = 400;
					} else {
						const payload = (data.data && typeof data.data === 'object' ? data.data : {}) as Record<string, unknown>;
						const at = Date.now();
						record.events.push({ event, data: payload, at });
						if (record.events.length > 20) record.events.shift();

						if (event === 'course-finished') {
							record.courseFinished = {
								at,
								course: typeof payload.course === 'string' ? payload.course.slice(0, 120) : '',
								url: typeof payload.url === 'string' ? payload.url.slice(0, 300) : ''
							};
							console.log(`[自动化] 扩展上报「课程已完成」：${record.courseFinished.course || '(未命名)'}`);
						} else {
							console.log(`[自动化] 扩展同步事件：${event}`);
						}
					}
				}
			}
		} catch {
			status = 400;
		}
		await route.fulfill({
			status,
			contentType: 'application/json',
			headers: { 'Cache-Control': 'no-store' },
			body: JSON.stringify({ environment: 'playwright' })
		});
	};
	browser.route(/hh-ext-sync/, onExtSync);
	/** 兼容旧扩展：老通道名继续接（内部同一套逻辑），升级扩展后自然切到 hh-ext-sync */
	browser.route(/hh-automation-state/, onExtSync);
	browser.route(/hh-script-actions/, async (route) => {
		const req = route.request();
		if (req.method().toLocaleUpperCase() !== 'POST') {
			return;
		}
		const headerValue = await req.headerValue('auth-token');

		if (headerValue !== authToken) {
			return;
		}

		const { page: targetPageUrl, property, args }: { page: string; property: string; args: any[] } = req.postDataJSON();

		/**
		 * 页面真的被操作了（点击 / 输入 / 翻页 …）就亮起流光边框。
		 * 只读动作（waitForResponse / screenshot / 探针）不算，否则答题时满屏都是提示。
		 */
		if (isOperatingAction(property)) {
			overlay?.pulse();
		}

		/**
		 * 环境探针：扩展用它判断「当前页面是否真的在这个受控浏览器里」。
		 *
		 * 只凭 localhost:15319/get-actions-key 能拿到 key 是不够的 —— 桌面端常驻时，
		 * 用户自己浏览器里的纯扩展版也能拿到 key。探针必须由**这里**应答，
		 * 才对得上「动作只能在本浏览器内执行」的事实。
		 */
		if (property === 'hhProbe') {
			await route.fulfill({ status: 200, contentType: 'text/plain', body: 'pong' });
			return;
		}

		try {
			const page = browser?.pages().find((p) => p.url().includes(targetPageUrl));
			if (!page) {
				return;
			}

			const targetFunction: Function = _get(page, property);
			if (typeof targetFunction !== 'function') {
				return;
			}

			if (property === 'waitForResponse' || property === 'waitForRequest') {
				args[0] = new RegExp(args[0]);
			}

			const res = await targetFunction.apply(
				property.split('.').length > 1 ? _get(page, property.split('.')[0]) : page,
				args
			);
			if (typeof res === 'object') {
				if (property === 'screenshot') {
					const buffer: Buffer = res;
					await route.fulfill({
						status: 200,
						body: buffer.toString('base64')
					});
				} else if (property === 'waitForResponse') {
					const response: Response = res;

					await route.fulfill({
						status: 200,
						body: JSON.stringify({
							url: response.url(),
							status: response.status(),
							headers: response.headers(),
							body: await response.body().then((res) => res.toString('utf8'))
						})
					});
				} else if (property === 'waitForRequest') {
					const request: Request = res;
					await route.fulfill({
						status: 200,
						body: JSON.stringify({
							url: request.url(),
							method: request.method(),
							headers: request.headers(),
							postData: request.postData()
						})
					});
				} else {
					await route.fulfill({ status: 200, body: JSON.stringify(res) });
				}
			} else {
				await route.fulfill({ status: 200, body: res ?? 'OK' });
			}
		} catch (err) {
			await route.continue();
			console.error(
				'脚本软件辅助失败：',
				ScriptWorker.getTransformedErrorMessage(err instanceof Error ? err.message : String(err), {
					url: targetPageUrl,
					property:
						property === 'click' ? '点击' : property === 'fill' ? '填写' : property === 'check' ? '选中' : property,
					args: JSON.stringify(args)
				})
			);
		}
	});
}

function handleBrowserInit(browser: BrowserContext, config: { enable_dialog?: boolean; userDataDir: string }) {
	/**
	 * 防检测：`navigator.webdriver`
	 *
	 * 启动参数里已经移除了 `--enable-automation`（见 ignoreDefaultArgs），原生值本来就是 false，
	 * 所以这里**默认什么都不做**。
	 *
	 * 以前是无条件 `Object.defineProperty(navigator, 'webdriver', { get: () => false })`：
	 * 会在 navigator **实例**上留一个自有属性，反作弊平台一句
	 * `Object.getOwnPropertyDescriptor(navigator, 'webdriver')` 就能看出是伪造的
	 * ——原生 getter 在 `Navigator.prototype` 上、toString 是 `[native code]`，
	 * 而伪造的是 `() => false`。等于自己把「异常脚本」的标签贴上去。
	 *
	 * 万一某个浏览器版本真把值置成 true，也只改原型、不碰实例：
	 * Proxy 包住原生 getter（`Function.prototype.toString` 对 Proxy 固定返回 `[native code]`），
	 * 描述符形状（enumerable/configurable/name/length）全部沿用原生的。
	 */
	browser.addInitScript({
		content: `(() => {
	try {
		if (navigator.webdriver !== true) return;
		const proto = Object.getPrototypeOf(navigator);
		const desc = proto && Object.getOwnPropertyDescriptor(proto, 'webdriver');
		if (!desc || typeof desc.get !== 'function') return;
		const getter = new Proxy(desc.get, { apply: () => false });
		Object.defineProperty(proto, 'webdriver', {
			get: getter,
			set: desc.set,
			enumerable: desc.enumerable,
			configurable: true
		});
	} catch (e) {}
})();`
	});

	/**
	 * 空页面巡检：连续 1 秒都没有任何页面才判定浏览器已被关闭。
	 *
	 * 原来是 100ms 单次判空就 close —— 启动瞬间（标签页还没挂完、或首屏正在被替换）
	 * 极易误判成「用户关掉了浏览器」，直接把刚起来的浏览器整个关掉，
	 * 表现就是「浏览器窗口一闪就没了，远程一直显示启动中/未运行」。
	 */
	let emptyTicks = 0;
	const interval = setInterval(async () => {
		if (browser.pages().length > 0) {
			emptyTicks = 0;
			return;
		}
		emptyTicks += 1;
		if (emptyTicks < 10) return;

		clearInterval(interval);
		console.warn('[启动] 连续 1 秒没有任何页面，判定浏览器已关闭，主动回收实例');
		await browser.close({ reason: 'no pages' }).catch(() => {});
	}, 100);

	browser.once('close', () => {
		clearInterval(interval);
		send('browser-closed');
		process.exit();
	});

	const pageHandle = (page: Page) => {
		// 按照文档的说法，如果不进行任何处理，则动作会和原版浏览器一致
		// 如果不进行监听 page.on('dialog') playwright 会自动处理弹窗
		page.on('dialog', async (dialog) => {
			if (config?.enable_dialog) {
				// 不进行任何处理
			} else {
				await dialog.accept(dialog.defaultValue());
			}
		});

		// 修改下载逻辑
		page.on('download', async (download) => {
			// 不处理脚本安装
			if (download.url().endsWith('.user.js')) {
				return;
			}

			download.cancel();
			// 调用电脑本地浏览器进行文件下载
			openUrl(download.url());
			await page.evaluate(() => alert('自动化浏览器无法下载文件，已使用本地浏览器进行下载任务。'));
		});
	};
	for (const page of browser.pages()) {
		pageHandle(page);
	}
	browser.on('page', pageHandle);
}

function openUrl(url: string) {
	let cmd = 'start';
	if (process.platform === 'darwin') {
		cmd = 'open';
	} else if (process.platform === 'linux') {
		cmd = 'xdg-open';
	}
	child_process.exec(`${cmd} ${url}`);
}

/**
 * 打开浏览器拓展开发者模式（由于 MV3 的限制，运行脚本需要打开开发者模式）
 */
async function openExtensionDeveloperMode(browser: BrowserContext, edge: boolean = false) {
	const page = await browser.newPage();
	await page.goto('chrome://extensions/');

	try {
		await page.bringToFront();
		await page.waitForTimeout(200);
		if (edge) {
			// Edge 新 UI 使用 fluent-switch#dev-switch；旧 UI 使用 #developer-mode。
			// 开启开发者模式后必须点“重新加载”，否则已加载的扩展不会读取磁盘上的新版本。
			const handled = await page.evaluate(() => {
				const walk = (root: Document | ShadowRoot, fn: (el: Element) => void) => {
					(root.querySelectorAll ? root.querySelectorAll('*') : []).forEach((el) => {
						fn(el);
						if (el.shadowRoot) walk(el.shadowRoot, fn);
					});
				};
				let devSwitch: any;
				walk(document, (el) => {
					if (!devSwitch && (el.id === 'dev-switch' || el.getAttribute('aria-label') === '开发人员模式')) {
						devSwitch = el;
					}
				});
				if (!devSwitch) return false;
				const checked =
					devSwitch.checked === true ||
					(devSwitch.hasAttribute('checked') && devSwitch.getAttribute('checked') !== 'false');
				if (!checked) devSwitch.click();
				return true;
			});
			if (!handled) {
				// 旧版 Edge 页面
				const els = await page.$$('[aria-label="扩展 菜单"]');
				await els[1]?.click();
				const element = await page.waitForSelector('#developer-mode', {
					timeout: 1000
				});
				if (await element.evaluate<boolean, HTMLInputElement>((el) => el.checked === false)) {
					await element.click();
				}
			}
			await page.waitForTimeout(500);
			// 让所有已加载的扩展重新读取磁盘文件
			await page.evaluate(() => {
				const walk = (root: Document | ShadowRoot) => {
					(root.querySelectorAll ? root.querySelectorAll('*') : []).forEach((el) => {
						const text = (el.textContent || '').trim();
						if (
							el.tagName &&
							el.tagName.toLowerCase() === 'fluent-button' &&
							(text === '重新加载' || text === 'Reload')
						) {
							(el as HTMLElement).click();
						}
						if (el.shadowRoot) walk(el.shadowRoot);
					});
				};
				walk(document);
			});
		} else {
			const element = await page.waitForSelector('#devMode', {
				timeout: 1000
			});
			// 如果没有开启开发者模式
			if (
				await element.evaluate<boolean, HTMLDivElement>((el) => el.getAttribute('aria-pressed')?.toString() === 'false')
			) {
				await element.click();
				// 重新加载拓展，否则需要重启浏览器才能使用
				const extensions = await page.$$('[id="dev-reload-button"]');
				for (const ext of extensions) {
					await ext.click();
					await page.waitForTimeout(200);
				}
			}
		}
	} catch {}
	await page.waitForTimeout(500);
	console.log('开发者模式已打开');
	await page.close();
}
function getExtensionName(filepath: string) {
	return filepath.toLocaleLowerCase().includes('tampermonkey')
		? '油猴'
		: filepath.toLocaleLowerCase().includes('scriptcat')
		? '脚本猫'
		: path.basename(filepath);
}
