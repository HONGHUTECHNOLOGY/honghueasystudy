import { $ui, Project, Script, $el, h, $$el, $message, $, $modal, MessageElement, $store, $gm } from 'easy-us';
import {
	RemotePage,
	SimplifyWorkResult,
	HonghuWorker,
	defaultAnswerWrapperHandler,
	AnswerWrapperHandlerConfig,
	request
} from '@honghu/core';
import { CommonProject, aiWebSearchForcePrompt, aiWebSearchPayload } from './common';
import { workNotes, definition, volume, restudy, hikePlaybackRate } from '../utils/configs';
import {
	buildAnswererEnv,
	commonWork,
	extractTextWithImages,
	removeRedundantWords,
	simplifyWorkResult
} from '../utils/work';
import { CommonWorkOptions, playMedia } from '../utils';
import { $console, BackgroundProject } from './background';
import {
	safeClick,
	trustedClick,
	trustedDispatch,
	isChoiceSelected,
	trustedPointerClick,
	OrigEvent,
	OrigMouseEvent
} from '../utils/safe-click';
import { waitForMedia, waitForElement, waitFor } from '../utils/study';
import { $playwright } from '../utils/app';
import { $render } from '../utils/render';
import { answerVideoQuiz, judgeAnswerOf, VideoQuizStrategy } from '../utils/video-quiz';
import { setExtensionAutomation } from '../utils/automation-state';

/**
 * 智慧树题目文本/图片提取的公共封装
 *
 * 统一走结构化遍历（不改造 DOM、跳过隐藏节点、MathJax 公式线性化），
 * 并把题干/选项中的图片随请求一起交给题库/AI（多图题自动合成题目卡片）。
 */
function extractZhsTitles(titles: (HTMLElement | undefined)[]) {
	const results = (titles || [])
		.filter((t): t is HTMLElement => !!t && (!!t.innerText?.trim() || !!t.querySelector('img')))
		.map((t) => extractTextWithImages(t));
	return { text: results.map((r) => r.text).join(','), images: results.flatMap((r) => r.images) };
}

async function buildZhsAnswerEnv(params: {
	answererWrappers: any[];
	ctx: any;
	title: { text: string; images?: string[] };
	optionExtract?: (option: HTMLElement) => { text: string; images: string[] };
	/** 追加到 AI 提示词里的订正提示（如：这题上次选 X 是错的，要重做） */
	reanswerHint?: string;
}) {
	const extract = params.optionExtract || ((option: HTMLElement) => extractTextWithImages(option));
	const optionResults: { text: string; images: string[] }[] = (params.ctx?.elements?.options || [])
		.filter(Boolean)
		.map((option: HTMLElement) => extract(option));
	return buildAnswererEnv({
		answererWrappers: params.answererWrappers,
		type: params.ctx?.type || 'unknown',
		title: params.title.text,
		titleImages: params.title.images || [],
		optionTexts: optionResults.map((r) => r.text),
		optionImages: optionResults.flatMap((r) => r.images),
		reanswerHint: params.reanswerHint
	});
}

const state = {
	study: {
		/**
		 * 学习是否暂停
		 */
		stop: false,
		currentMedia: undefined as HTMLMediaElement | undefined,
		stopInterval: 0 as any,
		stopMessage: undefined as MessageElement | undefined,
		/** 定期向桌面端确认定时任务的计时器（页面级） */
		stopRefreshTimer: 0 as any
	}
};

/**
 * 需要软件辅助的掌握度页面
 */
const remote_not_required_pages = [
	'fusioncourseh5.zhihuishu.com',
	'studywisdomh5.zhihuishu.com',
	'wisdom-mooc.zhihuishu.com'
];

/**
 * 掌握度练习（视频下方「去提升」）的往返标记。
 *
 * learnPage 点「去提升」是 `window.location.href` 整页跳到 studentexamcomh5，
 * 两个域名不同源，localStorage / sessionStorage 都不通，只能借扩展的 tab 级存储传递：
 * `{ url: 学习页地址, at: 跳转时间, skipReplay: 返回后不要重播当前视频 }`。
 */
const ZHS_MASTERY_RETURN_KEY = 'zhs-mastery-return';

/** 掌握度练习次数 `{ [pathname]: count }`，达到配置上限后不再自动进入，避免反复往返 */
const ZHS_MASTERY_TIMES_KEY = 'zhs-mastery-times';

/** 掌握度练习页（学生端试卷页），走 smartWork 答题，允许没有桌面端 remotePage */
const ZHS_POINT_EXAM_HOST = 'studentexamcomh5.zhihuishu.com';
const ZHS_POINT_EXAM_PAGE = ZHS_POINT_EXAM_HOST + '/studentReviewTestOrExam';

/**
 * 知识点学习报告页（掌握度练习的第二层入口）
 *
 * 新形态课程把「去提升」拆成了两步：学习页视频下方按钮 → 本报告页 → 再点一次「去提升」
 * 才 `location.href` 跳到试卷页。报告页是学习页 SPA 的路由 `/masteryHistory/:courseId/:classId/:nodeUid`。
 */
const ZHS_MASTERY_REPORT_PATH = '/masteryHistory/';

/**
 * 知识点练习结果页（提交后平台自己整页跳到这里）
 * 路由 `/point/:courseId/:examPaperId/:examTestId/:nodeUid/:classId`
 */
const ZHS_POINT_RESULT_PATH = '/point/';

/**
 * 知识点解析页（结果页点「查看作答记录与解析」进来的）
 * 路由 `/examPreview/:courseId/:examPaperId/:examTestId/:knowledeId/:classId`
 */
const ZHS_EXAM_PREVIEW_PATH = '/examPreview/';

/**
 * 新智慧课（wisdom-mooc）的熟练度 / 掌握度提升练习（「去提升」→ 测试题目）
 *
 * 和上面的新形态课程是两套完全不同的页面：
 * - 入口在学习页右侧 AI 学伴「恭喜完成本节视频学习」消息里的 `.node-item-btn`（去提升）；
 * - 点击后是 SPA 路由 `/exam?...`（试卷页仍是 `.exam-item` 结构，由 `smart-work` 的 fusioncourseWork 作答）；
 * - 提交后整页跳到 `/pointOfMastery/...` 结果页（掌握度百分比 / 总题数 / 已答对）；
 * - 结果页点「查看作答记录与解析」是 SPA 路由 `/examAnalysis?...`，解析页右上角「重新答题」再回 `/exam`。
 */
const ZHS_WISDOM_HOST = 'wisdom-mooc.zhihuishu.com';
/** 新智慧课试卷页（测试题目页） */
const ZHS_WISDOM_EXAM_PAGE = ZHS_WISDOM_HOST + '/exam';
/** 新智慧课知识点练习结果页（提交后平台自己整页跳过来） */
const ZHS_WISDOM_POINT_RESULT_PATH = '/pointOfMastery/';
/** 新智慧课作答记录与解析页 */
const ZHS_WISDOM_EXAM_ANALYSIS_PATH = '/examAnalysis';

/**
 * 新智慧课掌握度结果页 / 解析页流程的防重入锁
 *
 * 结果页是整页加载（oncomplete 触发），解析页是 SPA push（onhistorychanged 触发），
 * 两条路径可能同时进来；结果页点击「查看作答记录与解析」后自己还会接着跑解析页逻辑。
 */
let wisdomMasteryFlowRunning = false;
let wisdomAnalysisFlowRunning = false;
/** 学习页「去提升」入口的防重入锁 */
let wisdomEnteringMastery = false;

/** 判断当前页是不是新智慧课的试卷页（不能用 includes：/examAnalysis 也包含 /exam） */
function isWisdomExamLocation() {
	return (
		location.hostname === ZHS_WISDOM_HOST &&
		(location.pathname === '/exam' || location.pathname.startsWith('/exam/'))
	);
}

/**
 * 从解析页抄下来的正确答案
 *
 * 提交后平台会立刻整页跳到结果页，本页脚本当场销毁，
 * 所以「提交 → 看结果 → 抄答案 → 重做」这条链只能在结果页/解析页重新接管着走。
 * 存全局（GM_setValue）而不是 tab 级：重做可能换 tab 打开，且题库本来就该跨页面复用。
 */
const ZHS_MASTERY_ANSWERS_KEY = 'zhs-mastery-answers';

/**
 * 命中「解析页抄下来的答案」时，答题结果面板里显示的来源名
 *
 * 面板会把它渲染在每道题的来源行，用户一眼能看出这题用的是抄来的答案而不是题库/AI。
 * `onResultsUpdate` 里也靠这个名字把这类结果排除在 `localQuestionCaches` 之外，
 * 否则抄来的答案会被二次写进题库缓存，把用户自己攒的 200 条挤掉。
 */
const MASTERY_ANSWER_SOURCE = '[已记录] 解析页';

/**
 * 未满分重做的轮次 `{ count: number, key: string }`
 *
 * 重做走「结果页 → 解析页 → 重新答题」，不经过学习页，所以不能复用
 * `ZHS_MASTERY_TIMES_KEY`（那个是学习页「去提升」的次数）。
 * 每次从学习页发起新一轮时会清零。
 */
const ZHS_MASTERY_RETRY_KEY = 'zhs-mastery-retry';

/**
 * 「本节刚练完」标记 `{ key, at }`
 *
 * 从结果页回学习页时写入，学习页 `tryEnterMasteryImprove` 读到就跳过本次。
 * 只靠次数上限不够：重做失败退回学习页时会把 `retry.active` 置 true 用重做上限放行，
 * 一路走下来就有概率又开一轮，用户看到的就是「做完卷子回学习页又进去了」。
 */
const ZHS_MASTERY_SETTLED_KEY = 'zhs-mastery-settled';

/** 掌握度练习页 / 作业页 / AI 助教页各用一套提示，别把「请自行保存或提交」贴到自动交卷的页面上 */
function smartWorkNotes(): string[] {
	if (location.href.includes(ZHS_POINT_EXAM_HOST)) {
		// 掌握度练习页由脚本自动交卷，不需要用户手动保存
		return ['答完会自动提交试卷，提交后自动返回课程继续学习。'];
	}
	if (remote_not_required_pages.some((domain) => location.href.includes(domain))) {
		return [];
	}
	return ['答题中请勿进行任何操作，如需暂停答题', '请等待全部题目搜索完成并执行自动保存功能后才能操作。'];
}

/** 结果页 / 解析页的接管防重入（oncomplete 与 SPA 的 onhistorychange 会同时触发） */
let pointExamRunning = false;

/**
 * 解析页抄答案的去重锁
 *
 * 有两条进入路径：结果页流程里点完链接直接接着抄（SPA 不重载），
 * 以及页面重载后由 `collectPreviewAnswers` 方法接管。
 * 两条同时进来会重复点「重新答题」，用这个独立锁挡一下
 * —— 不能复用 `pointExamRunning`：结果页流程持有它的时候，
 * 解析页那次接管会被自己挡掉，然后两边都不干活，就卡在解析页了。
 */
let previewCollectRunning = false;

/**
 * 报告页接管只跑一次
 *
 * 走到 `/masteryHistory/` 时 `oncomplete`（整页跳转）和 `onhistorychange`（SPA 路由 push）
 * 可能同时触发，重复点「去提升」会连开两张试卷。
 */
let masteryReportRunning = false;

const gxk_read_notes = [
	'如果未开始答题，请尝试刷新页面。',
	'禁止同时打开多个作业/考试页面。',
	['答题中请勿进行任何操作，如需暂停答题', '请等待全部题目搜索完成并执行自动保存功能后才能操作。'],
	['暂停后手动操作请确保每个题目都点击下一题', '进行答案保存（不然不会保存，提交没分）']
];

/**
 * 章节/视频项「已完成」的文本兜底判定
 *
 * 各页面原本靠不同类名标记完成态（time_icofinish / finish-icon / label.success / i.select），
 * 平台改版换掉类名后判定会整体失效 —— 此时 getNext 会认为「所有任务都未完成」，
 * 于是每次都从列表头部开始，表现为反复播放第一个已经看完的视频。
 * 页面上「已完成」这几个字是稳定的，用文案兜底可以在类名失效时仍正确跳过已完成项。
 */
function textSaysFinished(el: HTMLElement | null | undefined): boolean {
	if (!el) return false;
	const text = (el.textContent || '').replace(/\s+/g, '');
	// 注意不要匹配「未完成」，“未完成”不包含子串“已完成”
	return /已完成|已学完|已看完/.test(text);
}

/** 元素纯文本（innerText 在隐藏节点上为空，兜底 textContent） */
function normalizedText(el: HTMLElement | null | undefined): string {
	if (!el) return '';
	return String(el.innerText || el.textContent || '').replace(/\s+/g, '');
}

/** 元素是否可见（离线/惰性渲染的节点不能被点） */
function isElementVisible(el: HTMLElement): boolean {
	const rect = el.getBoundingClientRect();
	if (rect.width <= 0 || rect.height <= 0) return false;
	const style = getComputedStyle(el);
	return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
}

/**
 * 取页面上的「去提升」入口
 *
 * 新形态课程的掌握度入口是两层的，两层的 DOM 完全不同：
 *
 * 1. 学习页视频下方 `SimplifiedMasteryLevel` 组件：
 *    `<button class="simplified-mastery__action"><span>去提升</span></button>`
 *    —— 点它进的是知识点学习报告页（SPA 路由 `/masteryHistory/...`），**不是**试卷；
 * 2. 报告页里再一个 `div.to-improve`，文案「去提升 →」
 *    —— 这个才真正 `location.href` 跳到 studentexamcomh5 的试卷页。
 *
 * 另外免考知识点是「去练习」、无题目时是「建设中」、课程结束时按钮 disabled，
 * 这几种都不能点（点了也进不去试卷），所以只认「去提升」且未禁用。
 */
function getMasteryImproveButton(): HTMLElement | undefined {
	/** 文案是「去提升」或「去提升 →」，忽略末尾箭头 */
	const isImproveText = (el: HTMLElement) =>
		/^去提升[→>»›）)]{0,2}$/.test((el.textContent || '').replace(/\s+/g, ''));

	const isUsable = (el: HTMLElement) => {
		if ((el as HTMLButtonElement).disabled) return false;
		if (typeof el.className === 'string' && /disabled/i.test(el.className)) return false;
		// 先用 textContent 粗筛（不触发 reflow），命中的才去量尺寸
		if (!isImproveText(el)) return false;
		return isElementVisible(el);
	};

	// 已知的两个组件类名，优先命中
	const known = Array.from(document.querySelectorAll<HTMLElement>('.simplified-mastery__action, .to-improve'));
	const hit = known.find(isUsable);
	if (hit) return hit;

	/**
	 * 类名兜底：报告页的「去提升 →」文本可能挂在普通 div 的文本节点上，
	 * 所以连 div / span 一起扫，命中后返回可点击祖先。
	 * 用 textContent 长度先剪枝，避免对整棵页面容器反复求文本。
	 */
	for (const el of Array.from(
		document.querySelectorAll<HTMLElement>('button, a, div, span, [role="button"]')
	)) {
		if ((el.textContent || '').length > 20) continue;
		if (!isUsable(el)) continue;
		return (
			el.closest<HTMLElement>('button, a, [role="button"], [class*="btn"], [class*="button"], .to-improve') || el
		);
	}
	return undefined;
}

/** 等「去提升」入口渲染出来（报告页是异步组件，接口回包后才有按钮） */
async function waitMasteryImproveButton(timeoutSeconds = 15): Promise<HTMLElement | undefined> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutSeconds * 1000) {
		const btn = getMasteryImproveButton();
		if (btn) return btn;
		await $.sleep(1000);
	}
	return undefined;
}

/**
 * 一路点到试卷页。
 *
 * 每一层既可能是 SPA 路由切换（JS 上下文还活着，可以接着点第二层），
 * 也可能是整页跳转（本脚本当场被销毁）。所以这里按「当前页还有入口就再点一次」推进；
 * 被整页跳转打断时，由脚本在报告页重新启动后接着走（见 resumeMasteryReport）。
 */
async function advanceToPointExam(firstBtn?: HTMLElement, maxLayers = 3): Promise<boolean> {
	const arrived = () => location.href.includes(ZHS_POINT_EXAM_HOST);
	let btn = firstBtn;

	for (let layer = 0; layer < maxLayers; layer++) {
		if (arrived()) return true;

		if (!btn) btn = await waitMasteryImproveButton(15);
		if (!btn) return arrived();

		$message.info({ content: layer === 0 ? '正在进入掌握度练习' : '正在打开掌握度试卷' });
		await safeClick(btn);
		btn = undefined;

		// 等这一层生效：跳走，或者换路由后下一层的入口冒出来
		for (let i = 0; i < 15; i++) {
			await $.sleep(1000);
			if (arrived()) return true;
			if (getMasteryImproveButton()) break;
		}
	}

	return arrived();
}

/** 读结果页里「总题数 / 已答对」这类「标签 + 兄弟数字」结构 */
function readStatNumber(label: string): number | null {
	const nodes = Array.from(document.querySelectorAll<HTMLElement>('div, span, p'));
	for (const el of nodes) {
		if ((el.textContent || '').trim() !== label) continue;
		const next = el.nextElementSibling;
		if (!next) continue;
		const n = parseInt((next.textContent || '').trim(), 10);
		if (Number.isFinite(n)) return n;
	}
	return null;
}

/**
 * 题干归一化：把「解析页抄的答案」和「答题页题干」对齐
 *
 * 两边取文本的路径完全不同（解析页 `.quest-title`，答题页 `.questionName .centent-pre`
 * 还经过 `optimizationElementWithImage` 处理），实测会造成不匹配的差异有：
 * - 图片题：答题页题干里被塞进了图片的 src，解析页没有；
 * - 填空占位符：`（ ）`、`(  )`、`＿＿` 各处写法不一；
 * - 标点、全半角、空白。
 */
function compactQuestion(text: string): string {
	return (text || '')
		// 图片地址先抹掉，否则图片题永远匹配不上（只认 URL 合法字符，别把后面的中文一起吃掉）
		.replace(/https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/g, '')
		.replace(/[\s\u3000]+/g, '')
		// 填空占位符：去空白后就是（）/()，直接删
		.replace(/[（(][)）]/g, '')
		.replace(/[_＿]{2,}/g, '')
		.replace(/[，。！？；：""''、（）【】《》,.\-!?;:'"()[\]<>]/g, '')
		.toLowerCase();
}

interface MasteryAnswerItem {
	title: string;
	answer: string;
	at: number;
}

/** 键序无关的 JSON 序列化：chrome.storage 落盘后对象的键会被按字母重排，直接 stringify 比较会误判 */
function stableJson(value: any): string {
	const normalize = (v: any): any => {
		if (Array.isArray(v)) return v.map(normalize);
		if (v && typeof v === 'object') {
			const out: Record<string, any> = {};
			for (const k of Object.keys(v).sort()) out[k] = normalize(v[k]);
			return out;
		}
		return v;
	};
	return JSON.stringify(normalize(value));
}

/**
 * 写 tab 级存储并确认真的落盘
 *
 * easy-us 的 `$store.setTab` 是「GM_getTab 取快照 → 改字段 → GM_saveTab」，
 * 而且不等保存回执就 resolve：连续写两个 key 时，后一次拿到的可能还是前一次没落盘前的旧快照，
 * 落盘时会把前一次刚写的值原样覆盖回去。
 * 实测未满分重做时 `zhs-mastery-retry` 的 count 永远被覆盖回旧值，重做上限形同虚设、无限循环。
 * 这里写完读回来核对，不一致就重写，保证上一笔落地后再写下一条。
 */
async function setTabVerified(key: string, value: any): Promise<void> {
	const expect = stableJson(value);
	for (let attempt = 0; attempt < 3; attempt++) {
		await $store.setTab(key, value);
		for (let i = 0; i < 12; i++) {
			await $.sleep(100);
			const current = await $store.getTab(key);
			if (stableJson(current) === expect) return;
		}
	}
	$console.warn(`[掌握度] 写入 tab 存储未确认落地：${key}`);
}

/**
 * 写入从解析页抄到的答案。
 *
 * 双写：
 * - **tab 级优先并 await**：`GM_saveTab` 走 background 的 `sendResponse`，能确认真的落地。
 *   抄完答案马上就要 `location.replace` 跳到试卷页，全局存储（`GM_setValue` 只发消息、
 *   不等回执）很可能在页面卸载时丢掉 —— 实测 `chrome.storage.local` 里根本搜不到这个 key，
 *   重做时自然一条都命不中，界面上就显示成 AI 答的。
 * - 全局再补一份做持久化（换 tab / 浏览器重启后还能用）。
 */
async function saveMasteryAnswers(items: { title: string; answer: string }[]) {
	if (items.length === 0) return;
	const now = Date.now();

	const apply = (store: MasteryAnswerItem[]) => {
		const list = store.slice();
		for (const item of items) {
			const key = compactQuestion(item.title);
			if (!key) continue;
			const record: MasteryAnswerItem = { title: item.title, answer: item.answer, at: now };
			const idx = list.findIndex((s) => compactQuestion(s.title) === key);
			if (idx === -1) list.unshift(record);
			else list[idx] = record;
		}
		return list.slice(0, 500);
	};

	const tabStore = (((await $store.getTab(ZHS_MASTERY_ANSWERS_KEY)) || []) as MasteryAnswerItem[]) || [];
	await setTabVerified(ZHS_MASTERY_ANSWERS_KEY, apply(tabStore));

	const globalStore = (($store.get(ZHS_MASTERY_ANSWERS_KEY) as MasteryAnswerItem[]) || []) as MasteryAnswerItem[];
	$store.set(ZHS_MASTERY_ANSWERS_KEY, apply(globalStore));
}

/**
 * 删掉答案表里的某几道题。
 *
 * 解析页对答错的题不公布正确答案，之前记的答案既然没答对就是错的 ——
 * 留着只会在下一轮继续命中同一条错答案，必须删掉，让重做时走 AI 重新作答。
 */
async function removeMasteryAnswers(titles: string[]) {
	if (titles.length === 0) return;
	const keys = titles.map((t) => compactQuestion(t)).filter(Boolean);
	if (keys.length === 0) return;

	const shouldRemove = (s: MasteryAnswerItem) => {
		const key = compactQuestion(s.title);
		if (!key) return false;
		return keys.some((k) => k === key || matchMasteryRecord([s], k) !== undefined);
	};

	const tabStore = (((await $store.getTab(ZHS_MASTERY_ANSWERS_KEY)) || []) as MasteryAnswerItem[]) || [];
	const nextTab = tabStore.filter((s) => !shouldRemove(s));
	if (nextTab.length !== tabStore.length) {
		await setTabVerified(ZHS_MASTERY_ANSWERS_KEY, nextTab);
	}

	const globalStore = (($store.get(ZHS_MASTERY_ANSWERS_KEY) as MasteryAnswerItem[]) || []) as MasteryAnswerItem[];
	const nextGlobal = globalStore.filter((s) => !shouldRemove(s));
	if (nextGlobal.length !== globalStore.length) {
		$store.set(ZHS_MASTERY_ANSWERS_KEY, nextGlobal);
	}
}

/**
 * 在掌握度记录里按题干找一道题。
 *
 * 分三级：精确 → 包含 → 前缀。级别越往下越容易误命中，
 * 所以包含要求长度比 ≥ 0.75，前缀要求前 15 个字完全一致（中文 15 字基本能锁定一道题）。
 * 调用方把 tab 级排在前面 —— 它是最新写入的那份。
 */
function matchMasteryRecord<T extends { title: string }>(store: T[], key: string): T | undefined {
	if (!key || store.length === 0) return undefined;

	// 1) 归一化后完全一致
	const exact = store.find((s) => compactQuestion(s.title) === key);
	if (exact) return exact;

	// 2) 一边包含另一边（应对题号、括号注释、尾部多一句话）
	for (const s of store) {
		const other = compactQuestion(s.title);
		if (!other) continue;
		const shorter = Math.min(other.length, key.length);
		const longer = Math.max(other.length, key.length);
		if (shorter < 8 || shorter / longer < 0.75) continue;
		if (other.includes(key) || key.includes(other)) return s;
	}

	// 3) 前 15 个字一致（应对题干尾部标点/注释差异导致长度比不达标）
	if (key.length >= 15) {
		const head = key.slice(0, 15);
		for (const s of store) {
			const other = compactQuestion(s.title);
			if (other.length >= 15 && other.slice(0, 15) === head) return s;
		}
	}

	return undefined;
}

/** 从抄下来的答案里找这道题（tab 级排在前面 —— 它是最新写入的那份） */
async function lookupMasteryAnswer(title: string): Promise<string | undefined> {
	const key = compactQuestion(title);
	if (!key) return undefined;

	const tabStore = (((await $store.getTab(ZHS_MASTERY_ANSWERS_KEY)) || []) as MasteryAnswerItem[]) || [];
	const globalStore = (($store.get(ZHS_MASTERY_ANSWERS_KEY) as MasteryAnswerItem[]) || []) as MasteryAnswerItem[];
	const found = matchMasteryRecord([...tabStore, ...globalStore], key);
	return found?.answer;
}

/**
 * 新智慧课解析页上答错的题：历次答错时选的选项字母。
 *
 * 解析页对错题不公布正确选项（解析文字也不一定写出字母），但「上次选的是什么、是错的」
 * 是确定已知的 —— 记下来，重做时原样告诉 AI，让它别重复原来的错误答案。
 */
const ZHS_MASTERY_WRONG_KEY = 'zhs-mastery-wrong-answers';

interface MasteryWrongItem {
	title: string;
	/** 历次答错时选中的选项字母（如 ["ABD", "B"]），一次重做一条 */
	wrongs: string[];
	at: number;
}

async function saveMasteryWrongAnswers(items: { title: string; wrong: string }[]) {
	if (items.length === 0) return;
	const now = Date.now();
	const apply = (store: MasteryWrongItem[], others: MasteryWrongItem[]) => {
		const list = store.slice();
		for (const item of items) {
			const key = compactQuestion(item.title);
			if (!key || !item.wrong) continue;
			const idx = list.findIndex((s) => compactQuestion(s.title) === key);
			// 合并：本地这份记录 + 另一份（tab / 全局）+ 本轮，历次错答一个都不丢
			const merged: string[] = [];
			const push = (w: string) => {
				if (w && !merged.includes(w)) merged.push(w);
			};
			if (idx !== -1 && Array.isArray(list[idx].wrongs)) list[idx].wrongs.forEach(push);
			for (const o of others) {
				if (!o || !Array.isArray(o.wrongs)) continue;
				if (compactQuestion(o.title) !== key) continue;
				o.wrongs.forEach(push);
			}
			push(item.wrong);
			const wrongs = merged.slice(-30);
			if (idx === -1) list.unshift({ title: item.title, wrongs, at: now });
			else list[idx] = { ...list[idx], title: item.title, wrongs, at: now };
		}
		return list.slice(0, 500);
	};

	const tabStore = (((await $store.getTab(ZHS_MASTERY_WRONG_KEY)) || []) as MasteryWrongItem[]) || [];
	const globalStore = (($store.get(ZHS_MASTERY_WRONG_KEY) as MasteryWrongItem[]) || []) as MasteryWrongItem[];
	const nextTab = apply(tabStore, globalStore);
	await setTabVerified(ZHS_MASTERY_WRONG_KEY, nextTab);

	const nextGlobal = apply(globalStore, nextTab);
	$store.set(ZHS_MASTERY_WRONG_KEY, nextGlobal);
}

/** 查这道题以前答错时选过什么（tab、全局、前几轮的记录全部合并）；没有记录返回 undefined */
async function lookupMasteryWrongAnswer(title: string): Promise<MasteryWrongItem | undefined> {
	const key = compactQuestion(title);
	if (!key) return undefined;

	const tabStore = (((await $store.getTab(ZHS_MASTERY_WRONG_KEY)) || []) as MasteryWrongItem[]) || [];
	const globalStore = (($store.get(ZHS_MASTERY_WRONG_KEY) as MasteryWrongItem[]) || []) as MasteryWrongItem[];
	const store = [...tabStore, ...globalStore];
	const found = matchMasteryRecord(store, key);
	if (!found) return undefined;

	const foundKey = compactQuestion(found.title);
	const wrongs: string[] = [];
	for (const s of store) {
		if (!s || !Array.isArray(s.wrongs)) continue;
		// 同一道题的各份记录（包括前几轮留下的）都并进来
		if (!matchMasteryRecord([s], foundKey)) continue;
		for (const w of s.wrongs) {
			if (w && !wrongs.includes(w)) wrongs.push(w);
		}
	}
	if (wrongs.length === 0) return undefined;
	return { ...found, wrongs: wrongs.slice(-30) };
}

/**
 * 给 AI 的「订正提示」：这道题之前答错了，原来选的是什么、是错的、必须换答案
 *
 * 通过 AI 用户提示词模板里的 `${reanswerHint}` 占位符注入（没传时替换成空串）；
 * 解析页没写出正确选项的错题就是靠这条提示让 AI 重新思考，而不是沿用原来的错误答案。
 * 前面做过几轮时，每一轮选错的答案都会列出来。
 */
function buildMasteryReanswerHint(wrongItem: MasteryWrongItem, optionEls: HTMLElement[]): string {
	const describe = (letters: string) =>
		letters
			.split('')
			.map((ch) => {
				const el = optionEls[ch.charCodeAt(0) - 65];
				const rawText = el ? extractTextWithImages(el).text.replace(/\s+/g, ' ').trim() : '';
				const text = rawText.replace(/^[A-F][.．、\s]+/i, '').slice(0, 60);
				return text ? `${ch}. ${text}` : ch;
			})
			.join('；');
	const rounds = wrongItem.wrongs.slice(-20);
	const attempts = rounds.map((w, i) => `第 ${i + 1} 次选的是 ${describe(w)}`).join('；');
	return (
		`【订正提示】这道题前面已经做过并答错了 ${rounds.length} 次，历次选过的错误答案是：${attempts}。` +
		`本次是重新作答，请重新独立思考、认真审题后给出正确答案；` +
		`以上列出的错误答案都不能再选，必须给出一个与之前所有错误答案都不同的正确答案。\n`
	);
}

/**
 * 写题库缓存前先排掉「答错过的题」
 *
 * 带掌握度流程的页面（练习页、重做轮）缓存里的答案还没经过判分验证，
 * 而答错过的题缓存的多半就是那条错答案 —— 留着会一直污染后续答题，直接不写。
 */
async function addCacheExcludingWrong(swr: SimplifyWorkResult[]) {
	const filtered: SimplifyWorkResult[] = [];
	for (const r of swr) {
		if (await lookupMasteryWrongAnswer(r.question)) continue;
		filtered.push(r);
	}
	if (filtered.length > 0) {
		CommonProject.scripts.apps.methods.addQuestionCacheFromWorkResult(filtered);
	}
}

/** 本地答案表里一共有多少题（tab 与全局取较大者） */
async function countMasteryAnswers(): Promise<number> {
	const tabStore = ((await $store.getTab(ZHS_MASTERY_ANSWERS_KEY)) || []) as MasteryAnswerItem[];
	const globalStore = (($store.get(ZHS_MASTERY_ANSWERS_KEY) as MasteryAnswerItem[]) || []) as MasteryAnswerItem[];
	return Math.max(tabStore.length || 0, globalStore.length || 0);
}

/**
 * 解析页逐题标注「答案是否已记录」。
 *
 * 让用户一眼看出重做时会用哪些答案 —— 已记录的题在重做轮直接命中本地表，
 * 不会再去 AI 搜题；没记录的才会走题库缓存/搜题。
 */
async function markPreviewAnswerBadges() {
	const items = Array.from(document.querySelectorAll<HTMLElement>('.question-item'));
	for (const item of items) {
		const titleEl = item.querySelector<HTMLElement>('.quest-title');
		const title = (titleEl?.innerText || '').trim();
		if (!titleEl || !title) continue;
		if (item.querySelector('.hh-answer-badge')) continue;

		const recorded = !!(await lookupMasteryAnswer(title));
		const wrong = recorded ? undefined : await lookupMasteryWrongAnswer(title);
		const badge = document.createElement('span');
		badge.className = 'hh-answer-badge';
		badge.textContent = recorded ? '✓ 已记录答案' : wrong ? '错题·AI 重做' : '未记录';
		badge.style.cssText = [
			'display:inline-block',
			'margin-left:8px',
			'padding:1px 8px',
			'border-radius:10px',
			'font-size:12px',
			'line-height:18px',
			'vertical-align:middle',
			'white-space:nowrap',
			recorded
				? 'background:#e8f7ee;color:#1a9e4b;border:1px solid #b6e6c9'
				: wrong
					? 'background:#fff4e6;color:#d97706;border:1px solid #fbd38d'
					: 'background:#f5f5f5;color:#8c8c8f;border:1px solid #e0e0e0'
		].join(';');
		titleEl.appendChild(badge);
	}
}

/** 结果页在「查看作答记录与解析」旁标注答案库规模 */
async function markResultAnswerTip() {
	const link = document.querySelector<HTMLElement>('.line1-count-link');
	if (!link || link.querySelector('.hh-answer-tip')) return;

	const total = await countMasteryAnswers();
	if (total === 0) return;

	const tip = document.createElement('span');
	tip.className = 'hh-answer-tip';
	tip.textContent = `（答案库已记录 ${total} 题）`;
	tip.style.cssText = 'margin-left:8px;font-size:12px;color:#8c8c8f;font-weight:400;';
	link.appendChild(tip);
}

/**
 * 解析页核心：抄答案 → 点「重新答题」重做这套题。
 *
 * 抽成模块级是因为有两条进入路径：
 *
 * 1. 结果页流程里点完「查看作答记录与解析」后直接接着做（SPA 路由，页面不重载，
 *    `onhistorychange` 触发的那次接管会被 `pointExamRunning` 挡掉，必须由结果页自己接上）；
 * 2. 页面重载后由 `collectPreviewAnswers` 方法接管。
 *
 * `back` 可以为空：用户自己在解析页点「抄答案并重做」时没有返回地址，
 * 这时重做失败就原地提示，不往回跳。
 */
async function collectPreviewAnswersCore(back: { url?: string; at?: number } | null): Promise<void> {
	if (previewCollectRunning) return;
	previewCollectRunning = true;
	try {
		// 题目是异步渲染的：等数量稳定（连续两次相同）再抄，避免只抄到一半
		let lastCount = -1;
		for (let i = 0; i < 15; i++) {
			const count = document.querySelectorAll('.question-item').length;
			if (count > 0 && count === lastCount) break;
			lastCount = count;
			await $.sleep(1000);
		}

		const items = Array.from(document.querySelectorAll<HTMLElement>('.question-item'));
		const collected: { title: string; answer: string }[] = [];
		for (const item of items) {
			const title = (item.querySelector<HTMLElement>('.quest-title')?.innerText || '').trim();
			const answerText = (item.querySelector<HTMLElement>('.answer-title')?.innerText || '')
				.replace(/参考答案[:：]/, '')
				.trim();
			if (!title || !answerText) continue;
			collected.push({ title, answer: answerText });
		}

		if (collected.length === 0) {
			// 没抄到答案就重做纯属浪费一次机会，直接回去
			$message.warn({ content: '解析页未解析到题目', duration: 0 });
			$console.warn('[掌握度] 解析页未解析到题目');
			if (back?.url) {
				await $store.setTab(ZHS_MASTERY_RETURN_KEY, { ...back, at: Date.now() });
				await $.sleep(2000);
				location.replace(back.url);
			}
			return;
		}

		// 先 await 保证写进 tab 级存储（有回执），再往下点「重新答题」跳走
		await saveMasteryAnswers(collected);
		// 抄完立刻回标：让用户看到每道题的答案状态（重做轮会直接用这些）
		await markPreviewAnswerBadges();
		/**
		 * 只写本地答案表，不往公共题库缓存里塞：
		 * localQuestionCaches 只有 200 条上限，掌握度题目多的时候
		 * 会把用户自己攒的题库缓存挤掉。
		 */
		$message.success({
			content: `已记录 ${collected.length} 道题的正确答案，正在重做这套题`,
			duration: 5
		});
		$console.log(`[掌握度] 已记录 ${collected.length} 道题的正确答案`);

		/**
		 * 抄完答案直接点「重新答题」重做这套题。
		 *
		 * 它走的就是「去提升」那套 practiceHandle（同一个 examTestId / paperId），
		 * 所以题目和选项顺序都不变，抄下来的字母答案可以直接用；
		 * 比「回学习页 → 再点去提升」少绕两跳，也不会让学习页重播视频。
		 */
		const retry = ((await $store.getTab(ZHS_MASTERY_RETRY_KEY)) || { count: 0 }) as { count?: number };
		await $store.setTab(ZHS_MASTERY_RETRY_KEY, { count: (retry.count || 0) + 1 });
		// 刷新 at：万一重做这条路走不通退回学习页，标记也不会被判过期
		await $store.setTab(
			ZHS_MASTERY_RETURN_KEY,
			back ? { ...back, at: Date.now(), skipReplay: true } : null
		);

		/**
		 * 「重新答题」必须等页面把 `examInfo` 拉回来才点得动。
		 *
		 * 解析页 `mounted` 时才调 `startCreatePagerByKenoledgeId` 拿 `examInfo`
		 *（里面是 examTestId / paperId / questionNum），而题目列表 `.question-item`
		 * 是另一个接口 `getUserAnswer` 渲染的，通常先出来。这时候点按钮，
		 * `practiceHandle` 里的 `this.examInfo.questionNum` 还是 undefined，
		 * `openExam` 拿到空参数直接失败 —— 而且失败是静默的，页面上什么都不显示。
		 * 所以先等几秒再点，点不动就重试几次。
		 */
		await $.sleep(3000);

		// 有桌面端就用 Playwright 真点（最可靠），浏览器独立运行时退回 DOM 点击
		const remotePage = await BackgroundProject.scripts.dev.methods.getRemotePlaywrightCurrentPage();

		for (let attempt = 0; attempt < 3; attempt++) {
			const found = findVisibleClickableByText(/^重新答题$/);
			if (!found) break;
			// 平台把 onClick 绑在 div.submit 上，优先点它本身
			const againBtn = found.closest<HTMLElement>('.submit') || found;

			$message.info({
				content: attempt === 0 ? '正在重做这套题' : `正在重试重做（第 ${attempt + 1} 次）`
			});
			$console.log(
				`[掌握度] 点击「重新答题」第 ${attempt + 1} 次：${againBtn.tagName}.${againBtn.className}（${remotePage ? 'Playwright' : 'DOM'}）`
			);

			await clickElement(remotePage, againBtn);

			// 整页跳回试卷页，脚本上下文到此结束
			for (let i = 0; i < 6; i++) {
				await $.sleep(1000);
				if (location.href.includes(ZHS_POINT_EXAM_HOST)) return;
			}
			$console.log('[掌握度] 未进入试卷页，等待接口就绪后重试');
			await $.sleep(2000);
		}

		/**
		 * 自动点击没生效：答案已经记好了，别白抄 —— 提示用户手动点一下，
		 * 手动点进去照样能命中刚抄的答案。留 30 秒窗口，没动就回学习页继续刷课。
		 */
		$message.warn({
			content: '答案已记录。若没有自动重做，请手动点右上角「重新答题」（30 秒后返回学习页）',
			duration: 0
		});
		$console.warn('[掌握度] 自动点击「重新答题」未生效，等待手动点击');
		for (let i = 0; i < 30; i++) {
			await $.sleep(1000);
			if (location.href.includes(ZHS_POINT_EXAM_HOST)) return;
		}

		// 30 秒还没进去：退回学习页重新点「去提升」
		// 退回学习页：把重做标记置为 active，学习页会用「重做上限」而不是单节练习次数放行
		await $store.setTab(ZHS_MASTERY_RETRY_KEY, { count: (retry.count || 0) + 1, active: true });
		await $store.setTab(
			ZHS_MASTERY_RETURN_KEY,
			back ? { ...back, at: Date.now(), skipReplay: true } : null
		);
		await $.sleep(2000);
		if (back?.url) location.replace(back.url);
	} finally {
		previewCollectRunning = false;
	}
}

/** ===================== 新智慧课（wisdom-mooc）熟练度 / 掌握度提升练习 ===================== */

interface WisdomMasteryItem {
	/** 知识点名称（与 AI 学伴消息里「去提升」旁边显示的标题一致） */
	name: string;
	/** 练习状态文案：未练习 / 掌握度60% / 已掌握 … */
	status: string;
	root: HTMLElement;
	/** 真正绑定点击事件的节点（`.node-item-btn .btn-title`） */
	btn: HTMLElement;
}

/** 读 AI 学伴消息里所有可见的「去提升」知识点项 */
function getWisdomMasteryItems(): WisdomMasteryItem[] {
	const items: WisdomMasteryItem[] = [];
	for (const root of Array.from(document.querySelectorAll<HTMLElement>('.node-item'))) {
		const name = (root.querySelector('.node-item-top')?.textContent || '').replace(/\s+/g, ' ').trim();
		const statusEl = root.querySelector<HTMLElement>('.node-item-bottom > div:first-child');
		const status = (statusEl?.textContent || '').replace(/\s+/g, ' ').trim();
		const btn =
			root.querySelector<HTMLElement>('.node-item-btn .btn-title') ||
			root.querySelector<HTMLElement>('.node-item-btn');
		if (!name || !btn) continue;
		if (!isElementVisible(root) || !isElementVisible(btn)) continue;
		items.push({ name, status, root, btn });
	}
	return items;
}

/** AI 学伴的「恭喜完成本节视频学习」消息是视频结束后异步推送、逐字渲染的，轮询等它出现 */
async function waitWisdomMasteryItems(timeoutSeconds = 15): Promise<WisdomMasteryItem[]> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutSeconds * 1000) {
		const items = getWisdomMasteryItems();
		if (items.length > 0) return items;
		await $.sleep(500);
	}
	return [];
}

/** 计次用的 key：按知识点名称（同一个视频可能推荐多个知识点，不能按页面路径计） */
const wisdomMasteryKey = (name: string) => 'wisdom:' + name;

/** 知识点状态是不是已经练满（掌握度 100%）——满了就不必再「去提升」 */
function isWisdomMasteryFull(status: string) {
	return /100\s*%|已掌握|已精通|已达标/.test(status || '');
}

/** 返回标记里是否记录了新智慧课的掌握度流程（与 smart-study 共用同一个 tab 存储 key，用字段区分） */
interface WisdomMasteryReturn {
	url?: string;
	at?: number;
	skipReplay?: boolean;
	wisdom?: boolean;
	nodeName?: string;
}

async function getWisdomMasteryReturn(maxAgeMs = 2 * 60 * 60 * 1000): Promise<WisdomMasteryReturn | null> {
	const saved = ((await $store.getTab(ZHS_MASTERY_RETURN_KEY)) || null) as WisdomMasteryReturn | null;
	if (!saved?.url || saved.wisdom !== true) return null;
	if (Date.now() - (saved.at || 0) > maxAgeMs) return null;
	return saved;
}

/**
 * 提交新智慧课试卷（「提交」按钮在页头 `.exam .header .right .submit`）
 *
 * 提交成功后平台会自己整页跳到 `/pointOfMastery/...` 结果页，
 * 本函数所在页面会当场卸载，后续收尾由结果页的 `afterWisdomPointExam` 接管。
 */
async function submitWisdomPointExamPaper(): Promise<boolean> {
	const submit =
		Array.from(document.querySelectorAll<HTMLElement>('.exam .header .right .submit')).find(isElementVisible) ||
		findVisibleClickableByText(/^提\s*交$/);
	if (!submit) {
		$message.warn({ content: '未找到「提交」按钮，请手动提交。', duration: 0 });
		return false;
	}

	$message.info({ content: '正在提交试卷' });
	await safeClick(submit);
	await $.sleep(1500);

	// 有些状态会弹确认框（确定 / 确认提交）
	const dialog = Array.from(
		document.querySelectorAll<HTMLElement>('.el-message-box, .el-dialog, .confirm-dialog-component')
	).find(isElementVisible);
	if (dialog) {
		const confirm = findVisibleClickableByText(/^(确定|确认|提交|继续提交)$/, dialog);
		if (confirm) {
			await safeClick(confirm);
			await $.sleep(1500);
		}
	}

	for (let i = 0; i < 15; i++) {
		await $.sleep(1000);
		if (location.pathname.includes(ZHS_WISDOM_POINT_RESULT_PATH)) {
			$message.success({ content: '熟练度练习已提交', duration: 5 });
			return true;
		}
		if (!document.querySelector('.exam .header .right .submit')) {
			$message.success({ content: '熟练度练习已提交', duration: 5 });
			return true;
		}
	}

	$message.warn({ content: '未能确认提交结果，请手动检查后返回学习页', duration: 0 });
	return false;
}

/**
 * 新智慧课试卷页答完收尾：提交试卷 → 平台跳到结果页。
 *
 * 只有从学习页「去提升」进来（tab 存储里有判定为 wisdom 的返回标记）的才自动提交；
 * 用户手动打开的试卷页保持原样，不替用户交卷。
 */
async function finishWisdomPointExamPractice(autoSubmit: boolean) {
	const back = await getWisdomMasteryReturn();
	if (!back) {
		$message.info({ content: '练习已完成，请手动检查后提交。', duration: 0 });
		return;
	}
	if (!autoSubmit) {
		$message.warn({ content: '已关闭自动提交，请手动提交试卷后返回学习页', duration: 0 });
		return;
	}
	await submitWisdomPointExamPaper();
}

/**
 * 新智慧课解析页核心：抄答案 → 点「重新答题」重做。
 *
 * 和新形态课程不同，新智慧课每次「重新答题」都会重新抽一套题（examId 会变）：
 * - 答对的题（`question-result` 不带 error 类）选中的选项就是正确答案，直接抄选项字母；
 * - 答错的题解析页根本不公布正确选项（接口里 isCorrect 是 null、选项全置灰），解析文字只是讲解，
 *   从里面猜字母容易猜错、猜错就一路错下去，所以**不猜**：
 *   只把「原来选了什么、是错的」记下来（`zhs-mastery-wrong-answers`），
 *   并从答案表里删掉这道题（之前记的答案既然没答对就是错的），重做时交给 AI 带着订正提示重答。
 */
async function wisdomCollectAndRedo(back: WisdomMasteryReturn, cfg: { retryMaxTimes?: number }) {
	if (wisdomAnalysisFlowRunning) return;
	wisdomAnalysisFlowRunning = true;
	try {
		// 题目异步渲染，等数量稳定
		let lastCount = -1;
		for (let i = 0; i < 15; i++) {
			const count = document.querySelectorAll('.exam-item').length;
			if (count > 0 && count === lastCount) break;
			lastCount = count;
			await $.sleep(1000);
		}

		const collected: { title: string; answer: string }[] = [];
		const wrongCollected: { title: string; wrong: string }[] = [];
		const wrongTitles: string[] = [];
		for (const item of Array.from(document.querySelectorAll<HTMLElement>('.exam-item'))) {
			const resultEl = item.querySelector<HTMLElement>('.question-result');
			// 没有判分结果的不抄（不是完整的作答记录）
			if (!resultEl) continue;
			const title = (item.querySelector('.quest-title .option-name')?.textContent || '')
				.replace(/\s+/g, ' ')
				.trim();
			if (!title) continue;
			const labels = Array.from(item.querySelectorAll<HTMLElement>('label'));
			const checkedLetters = labels
				.map((label, index) => (label.classList.contains('is-checked') ? String.fromCharCode(65 + index) : ''))
				.join('');

			if (!/\berror\b/.test(resultEl.className)) {
				// 答对了：选中的选项就是正确答案
				if (checkedLetters) collected.push({ title, answer: checkedLetters });
				continue;
			}

			// 答错了：记下「原来选了什么、是错的」，重做时交给 AI 重答
			wrongTitles.push(title);
			if (checkedLetters) wrongCollected.push({ title, wrong: checkedLetters });
		}

		if (wrongCollected.length > 0) {
			await saveMasteryWrongAnswers(wrongCollected);
			$console.log(
				`[新智慧掌握度] 已记录 ${wrongCollected.length} 道错题的原作答（${wrongCollected
					.map((w) => w.wrong)
					.join('、')}），重做时跳过题库缓存、交给 AI 订正`
			);
		}
		// 解析页不公布错题的正确答案：之前记的答案既然没答对就是错的，删掉让 AI 重做
		if (wrongTitles.length > 0) {
			await removeMasteryAnswers(wrongTitles);
			// 题库缓存里同样存着这条错答案，一并清掉
			const removed = await CommonProject.scripts.apps.methods.removeQuestionCaches(...wrongTitles);
			if (removed > 0) {
				$console.log(`[新智慧掌握度] 已从题库缓存中清掉 ${removed} 条错题记录`);
			}
		}

		if (collected.length > 0) {
			await saveMasteryAnswers(collected);
			$message.success({
				content: `已记录 ${collected.length} 道答对题的答案${wrongTitles.length > 0 ? `，${wrongTitles.length} 道错题交给 AI 重做` : ''}，正在重做练习`,
				duration: 5
			});
			$console.log(`[新智慧掌握度] 已记录 ${collected.length} 道答对题的答案，${wrongTitles.length} 道错题待 AI 重做`);
		} else if (wrongTitles.length > 0) {
			$message.info({ content: `本轮 ${wrongTitles.length} 道错题交给 AI 重做，正在重新答题`, duration: 5 });
		} else {
			$message.info({ content: '解析页没有可抄的答案，直接重新答题', duration: 5 });
		}

		const retry = ((await $store.getTab(ZHS_MASTERY_RETRY_KEY)) || { count: 0 }) as { count?: number };
		const nextCount = (retry.count || 0) + 1;
		await setTabVerified(ZHS_MASTERY_RETRY_KEY, { count: nextCount, active: true });
		// 刷新 at：重做轮不经过学习页，返回标记别过期
		await setTabVerified(ZHS_MASTERY_RETURN_KEY, { ...back, at: Date.now(), skipReplay: true });

		// 「重新答题」要等解析页数据就绪才点得动，稍等再点，点不动就重试
		await $.sleep(2000);
		let clicked = false;
		for (let attempt = 0; attempt < 3 && !clicked; attempt++) {
			const againBtn =
				Array.from(document.querySelectorAll<HTMLElement>('.exam-preview .header .right .submit')).find(
					isElementVisible
				) || findVisibleClickableByText(/^重新答题$/);
			if (!againBtn) break;
			$console.log(`[新智慧掌握度] 点击「重新答题」第 ${attempt + 1} 次`);
			await safeClick(againBtn);
			for (let i = 0; i < 5; i++) {
				await $.sleep(500);
				if (isWisdomExamLocation()) {
					clicked = true;
					break;
				}
			}
			if (!clicked) await $.sleep(1500);
		}

		if (clicked || isWisdomExamLocation()) return;

		// 自动重做没成功：答案已记好，退回学习页，学习页会按重做上限放行再次「去提升」
		$message.warn({
			content: '未自动进入重做，请手动点右上角「重新答题」（30 秒后返回学习页）',
			duration: 0
		});
		for (let i = 0; i < 30; i++) {
			await $.sleep(1000);
			if (isWisdomExamLocation()) return;
		}
		await setTabVerified(ZHS_MASTERY_RETRY_KEY, { count: nextCount, active: true });
		await setTabVerified(ZHS_MASTERY_RETURN_KEY, { ...back, at: Date.now(), skipReplay: true });
		await $.sleep(1500);
		if (back.url) location.replace(back.url);
	} finally {
		wisdomAnalysisFlowRunning = false;
	}
}

/** 新智慧课解析页单独加载 / 刷新时的接管入口 */
async function collectWisdomAnalysis(cfg: { retryMaxTimes?: number }, script?: any) {
	// 结果页流程正在接管时由它直接接着抄，这里不重复插手
	if (wisdomMasteryFlowRunning) return;
	const back = await getWisdomMasteryReturn();
	if (!back) return;
	if (script) CommonProject.scripts.render.methods.pin(script);
	await wisdomCollectAndRedo(back, cfg);
}

/**
 * 新智慧课知识点练习结果页收尾（提交后整页跳到 `/pointOfMastery/...`）
 *
 * - 满分（已答对 == 总题数）→ 回学习页继续刷课；
 * - 未满分且开启「未满分自动重做」且未超上限 → 点「查看作答记录与解析」→ 解析页抄答案 → 重做；
 * - 其它情况 → 回学习页，避免无限重刷。
 */
async function afterWisdomPointExam(cfg: { retryWhenNotFull?: boolean; retryMaxTimes?: number }, script?: any) {
	if (wisdomMasteryFlowRunning) return;
	const back = await getWisdomMasteryReturn();
	// 不是从学习页「去提升」进来的（用户自己点开的），不接管
	if (!back) return;

	wisdomMasteryFlowRunning = true;
	try {
		if (script) CommonProject.scripts.render.methods.pin(script);
		const nodeName = (() => {
			try {
				return new URL(location.href).searchParams.get('nodeName') || back.nodeName || '';
			} catch (e) {
				return back.nodeName || '';
			}
		})();
		$message.info({ content: `正在查看熟练度练习结果${nodeName ? '：' + nodeName : ''}` });

		// 掌握度是接口回包的，等「总题数 / 已答对」渲染出来
		let total: number | null = null;
		let correct: number | null = null;
		for (let i = 0; i < 15; i++) {
			total = readStatNumber('总题数');
			correct = readStatNumber('已答对');
			if (total !== null && total > 0 && correct !== null) break;
			await $.sleep(1000);
		}

		const full = total !== null && correct !== null && total > 0 && correct >= total;
		$console.log(
			`[新智慧掌握度] 本次结果：${correct ?? '?'}/${total ?? '?'}${full ? '（已满分）' : ''}`
		);
		await markResultAnswerTip();

		if (total === null || correct === null) {
			$message.warn({ content: '未能读取本次成绩，即将返回学习页', duration: 5 });
		} else if (!full && cfg.retryWhenNotFull) {
			const retry = ((await $store.getTab(ZHS_MASTERY_RETRY_KEY)) || { count: 0 }) as { count?: number };
			const done = retry.count || 0;
			// 含首次：retryMaxTimes=3 表示最多答 3 遍（首答 + 2 次重做）
			const limit = cfg.retryMaxTimes ?? 3;
			if (done + 1 < limit) {
				const link =
					Array.from(document.querySelectorAll<HTMLElement>('.line1-count-link')).find(isElementVisible) ||
					findVisibleClickableByText(/^查看作答记录与解析$/);
				if (link) {
					$message.info({
						content: `未满分（${correct}/${total}），正在查看解析后重做（第 ${done + 2}/${limit} 遍）`
					});
					await safeClick(link);
					// SPA 路由，等页面切到解析页
					for (let i = 0; i < 10; i++) {
						await $.sleep(1000);
						if (location.pathname.includes(ZHS_WISDOM_EXAM_ANALYSIS_PATH)) {
							// pushState 触发的 onhistorychanged 接管会被运行锁挡住，这里必须自己接着做
							await wisdomCollectAndRedo(back, cfg);
							return;
						}
					}
				}
				$message.warn({ content: '未能打开解析页，即将返回学习页', duration: 5 });
			} else {
				$message.warn({
					content: `已答 ${done + 1} 遍仍未满分（上限 ${limit} 遍），即将返回学习页`,
					duration: 5
				});
			}
		}

		// 满分 / 不再重做 → 回学习页继续刷课
		await setTabVerified(ZHS_MASTERY_RETRY_KEY, { count: 0, active: false });
		// 刷新 at 并保留 skipReplay：学习页读到后把视频进度顶到末尾而不是重播
		await setTabVerified(ZHS_MASTERY_RETURN_KEY, { ...back, at: Date.now(), skipReplay: true });
		$message.success({
			content: full ? '熟练度已提升（已满分），即将返回课程继续学习' : '本次练习已完成，即将返回课程继续学习',
			duration: 5
		});
		await $.sleep(2000);
		location.replace(back.url!);
	} finally {
		wisdomMasteryFlowRunning = false;
	}
}

/** 从文本节点往上找真正带点击行为的容器（最多 4 层） */
function findClickableAncestor(el: HTMLElement): HTMLElement {
	let cur: HTMLElement | null = el;
	for (let i = 0; i < 4 && cur; i++) {
		if (isProbablyClickable(cur)) return cur;
		cur = cur.parentElement;
	}
	return el;
}

/** 元素是否像个可点按钮（平台大量用 div + onClick，标签名靠不住） */
function isProbablyClickable(el: HTMLElement): boolean {
	const cls = typeof el.className === 'string' ? el.className : '';
	// 平台用 noNext 表示「已经是最后一题」，容器虽然还带 next-topic 但不能点
	if (/noNext|nopre|no-?next/i.test(cls)) return false;

	const tag = el.tagName;
	if (tag === 'BUTTON' || tag === 'A') return true;
	if (el.getAttribute('role') === 'button') return true;

	if (/btn|button|click|submit|to-improve|next-topic/i.test(cls)) return true;

	try {
		return getComputedStyle(el).cursor === 'pointer';
	} catch {
		return false;
	}
}

/**
 * 元素自身或近亲是否处于「禁用/置灰」态
 *
 * 智慧树的置灰不是原生 disabled：最后一题时把 `.next-topic.next-t` 换成
 * `.next-topic.noNext`（按钮仍是可点的 div，UIA 的 IsEnabled 也还是 true），
 * 所以只能靠类名 + 计算样式判断，否则兜底选择器会一直找到这个灰按钮，死循环。
 */
function isDisabledLike(el: HTMLElement): boolean {
	let cur: HTMLElement | null = el;
	for (let i = 0; i < 4 && cur; i++) {
		if ((cur as HTMLButtonElement).disabled) return true;
		if (cur.getAttribute('aria-disabled') === 'true') return true;

		const cls = typeof cur.className === 'string' ? cur.className : '';
		// next-topic 的置灰态：`.next-topic.noNext` / `.pre-topic.nopre`（CSS 里颜色变成 #9c9c9c）
		if (/(^|[\s_-])(noNext|nopre|no-?next|disabled?|forbid|is-disabled)([\s_-]|$)/i.test(cls)) return true;

		try {
			const style = getComputedStyle(cur);
			if (style.pointerEvents === 'none') return true;
			if (style.cursor === 'not-allowed') return true;
			// 置灰按钮通常压了透明度；阈值取 0.5，正常按钮不会这么低
			const opacity = parseFloat(style.opacity);
			if (Number.isFinite(opacity) && opacity > 0 && opacity < 0.5) return true;
		} catch (e) {
			// 拿不到样式就当没禁用，不阻塞点击
		}

		cur = cur.parentElement;
	}
	return false;
}

/**
 * 按文案找可见、未禁用的可点击元素
 *
 * 智慧树试卷页的「提交作业 / 上一题 / 下一题」都**不是** `<button>`，
 * 而是绑了 onClick 的 div/span（UI Automation 里只会报成 Text），
 * 所以不能只扫 `button / .el-button`；这里连普通容器一起扫，
 * 命中后向上找带 cursor:pointer 或 btn 类名的最近祖先作为点击目标。
 *
 * 用 textContent 而不是 innerText 做匹配：innerText 会触发 reflow，
 * 而这里要把整页扫一遍，代价太大。容器节点的文本很长，用长度剪枝挡掉。
 */
function findVisibleClickableByText(text: RegExp, root: ParentNode = document): HTMLElement | undefined {
	const candidates = Array.from(
		root.querySelectorAll<HTMLElement>('button, a, li, div, span, [role="button"]')
	);

	for (const el of candidates) {
		const raw = (el.textContent || '').replace(/\s+/g, '');
		// 按钮文案都很短，超过 12 个字基本是容器
		if (!raw || raw.length > 12) continue;
		if (!text.test(raw)) continue;
		if ((el as HTMLButtonElement).disabled) continue;
		if (typeof el.className === 'string' && /disabled/i.test(el.className)) continue;
		if (!isElementVisible(el)) continue;

		const target = findClickableAncestor(el);
		// 命中的可能是置灰按钮（如最后一题的「下一题」），必须排除，否则会一直点它
		if (isDisabledLike(target)) continue;
		return target;
	}
	return undefined;
}

/**
 * 等章节列表和「已完成」标记渲染稳定
 *
 * 首次进入（或刷新、脚本重启）学习页时，平台会先把章节列表渲染出来，
 * 「已完成」标记（.time_icofinish 等）要等接口回包后再补样式，
 * 实测两者差 200~300ms。而脚本在列表一出现就去算「下一个该学哪一节」，
 * 那一刻所有项看起来都是「未完成」，于是永远选中列表第一个，
 * 表现为每次重启都回头重播第一个已经看完的视频。
 *
 * 这里连续多次采样（列表数量 + 完成标记数量）都不再变化才认为渲染稳定。
 */
async function waitJobListSettled(timeout = 6000, step = 300): Promise<void> {
	const snapshot = () => {
		const nodes = document.querySelectorAll(
			'.clearfix.video, .child-main, .source-icon, .el-tree-node, .chapter-content-second, .resources-item'
		);
		let finished = 0;
		nodes.forEach((node) => {
			if (
				node.querySelector(
					'.time_icofinish, .finish-icon, .finished-icon, .isFinish, label.success, i.select'
				)
			) {
				finished++;
			}
		});
		return `${nodes.length}:${finished}`;
	};

	const deadline = Date.now() + timeout;
	let last = '';
	let stable = 0;
	while (Date.now() < deadline) {
		await $.sleep(step);
		const now = snapshot();
		// 列表还没渲染出来时（0:0）不算稳定，继续等
		if (now === last && now !== '0:0') {
			stable++;
			if (stable >= 2) return;
		} else {
			stable = 0;
		}
		last = now;
	}
}

/** 远程动作超时哨兵 */
const ACTION_TIMEOUT = Symbol('action-timeout');

/**
 * 给远程（桌面端 Playwright）动作加超时
 *
 * 远程点击是把动作丢给桌面端浏览器执行的，请求一旦没人应答就永远不 resolve。
 * 之前弹题处理链就卡在这一步：日志停在「AI 题库作答成功 / 未匹配」，弹窗一直挂在页面上，
 * 而且整条轮询链从此死掉，后面的弹题都不再处理。加超时后至少能继续走本地兜底点击。
 */
function withTimeout<T>(task: Promise<T> | void, ms: number, label: string): Promise<T | typeof ACTION_TIMEOUT> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<typeof ACTION_TIMEOUT>((resolve) => {
		timer = setTimeout(() => {
			$console.warn(`${label}超过 ${ms}ms 未返回，改用本地点击兜底`);
			resolve(ACTION_TIMEOUT);
		}, ms);
	});
	// 动作正常返回时清掉计时器，否则超时到了还会补打一条「超过 xx ms 未返回」的误报
	const guarded = Promise.resolve(task).then(
		(value) => {
			if (timer !== undefined) clearTimeout(timer);
			return value;
		},
		(error) => {
			if (timer !== undefined) clearTimeout(timer);
			throw error;
		}
	);
	return Promise.race([guarded as Promise<T>, timeout]);
}

/**
 * 弹题选项的候选点击目标（按优先级）
 *
 * 各平台选项的外层容器里往往还有一层真正带点击逻辑的节点
 * （.topic-item / label / 原生 input），只点最外层 li 时事件冒泡不会向下传递，
 * 内部的处理函数收不到，表现就是「点了没反应」。
 *
 * 共享课弹题的真实结构（#playTopic-dialog）：
 *   li.topic-item > span.topic-option-item 「A.」 + div.item-topic 「对」
 * 选中态挂在最内层 div.item-topic 的 active 类上，所以内层节点也要单独试一次。
 */
function quizClickTargets(el: HTMLElement): HTMLElement[] {
	const targets: HTMLElement[] = [];
	const push = (node: Element | null | undefined) => {
		if (node instanceof HTMLElement && targets.indexOf(node) === -1) {
			targets.push(node);
		}
	};
	push(el);
	push(el.querySelector('.topic-item, .option-item, .option-content, label'));
	// 内层选项文字节点：平台把选中态和点击处理都绑在这里
	push(el.querySelector('.item-topic'));
	push(el.querySelector('.topic-option-item'));
	push(el.querySelector('input[type="radio"], input[type="checkbox"]'));
	push(el.parentElement);
	return targets;
}

/** 「读不到选中态」最多提示 3 次：既要能排查，又不能每道题都刷屏 */
let quizSelectStateWarned = 0;

/**
 * 判断小组弹题的题型
 *
 * 共享课的判断题选项就是「A.对 / B.错」：没有 input、容器也没有 checkbox 类名，
 * 只按容器判只能得出 single，于是提示词要求 AI 回字母，白白丢掉一次精确匹配的机会。
 * 这里用选项文字反推判断题，让 AI 按要求直接回选项文字。
 */
function guessDialogQuizType(optionElements: HTMLElement[]): 'single' | 'multiple' | 'judgement' {
	if (optionElements[0]?.closest('.checkbox')) return 'multiple';
	if (optionElements.length === 2) {
		const polarities = optionElements.map((el) => judgeAnswerOf(el.textContent || ''));
		if (polarities.filter(Boolean).length === 2 && polarities[0] !== polarities[1]) return 'judgement';
	}
	return 'single';
}

/**
 * 点击一个弹题选项，并确认它真的被选中
 *
 * 旧实现发一次点击就当成功，于是日志打印「作答成功」但页面毫无变化：
 * 远程页面的元素点击是按元素中心坐标发真实鼠标事件，弹窗刚渲染完 / 被遮罩 /
 * 坐标落在视口外时会静默点空（异常还被吞掉了），从日志上完全看不出来。
 * 这里改成：点击 → 回读选中态 → 换目标重试 → 换手段（合成鼠标序列）重试。
 *
 * @returns 是否确认到选中态
 */
async function clickQuizOption(el: HTMLElement, remotePage?: RemotePage | void): Promise<boolean> {
	if (isChoiceSelected(el)) return true;

	const targets = quizClickTargets(el);

	// 先瞬时滚动到位，避免远程点击内部的平滑滚动尚未结束就取了旧坐标
	try {
		el.scrollIntoView({ block: 'center' });
	} catch {
		// 部分容器不支持，忽略
	}
	await $.sleep(200);

	// 第一轮：真实鼠标点击
	for (const target of targets) {
		let timedOut = false;
		try {
			if (remotePage) {
				timedOut = (await withTimeout(remotePage.click(target), 5000, '弹题选项远程点击')) === ACTION_TIMEOUT;
			} else {
				trustedClick(target);
			}
		} catch (error: any) {
			$console.warn('弹题选项点击异常：' + ((error && error.message) || String(error)));
		}
		await $.sleep(300);
		if (isChoiceSelected(el)) return true;
		// 远程通道已经挂了，再换目标也是白等，直接走合成点击
		if (timedOut) break;
	}

	// 第二轮：合成完整鼠标序列，不依赖坐标，遮挡/滚出视口时同样有效
	for (const target of targets) {
		trustedPointerClick(target);
		await $.sleep(300);
		if (isChoiceSelected(el)) return true;
	}

	if (quizSelectStateWarned < 3) {
		quizSelectStateWarned++;
		const rect = el.getBoundingClientRect();
		const cls = (node: Element) => {
			const name = typeof (node as HTMLElement).className === 'string' ? (node as HTMLElement).className : '';
			return name ? name.trim().replace(/\s+/g, '.') : node.tagName.toLowerCase();
		};
		const inner = Array.from(el.querySelectorAll('*'))
			.slice(0, 4)
			.map(cls)
			.join(' , ');
		$console.warn(
			`弹题选项点击后读不到选中态（${Math.round(rect.width)}x${Math.round(rect.height)}，` +
				`通道：${remotePage ? '远程' : '本地'}，li=「${cls(el)}」，内部=「${inner}」）。` +
				'已继续处理，但平台可能没记录这次作答 —— 请把这条日志反馈过来以便适配页面结构'
		);
	}
	return false;
}

/**
 * 2024 下半年智慧树更新至两个版本，其中一个改进了部分UI，所以这里使用两个处理器 StudyVideoH5,FusionCourseH5 对不同UI进行处理
 */
interface ZHSProcessor {
	remotePage: RemotePage | undefined | void;
	/** 视频内题目（弹题）作答策略 */
	quizStrategy: VideoQuizStrategy;
	init?(): void;
	getCourseName(): string;
	getChapterName(root: HTMLElement): string;
	hasJob(): boolean;
	getNext(opts: { next: boolean; restudy: boolean }): HTMLElement | undefined;
	hideDialog(): void;
	handleTestDialog(remotePage?: RemotePage): void | Promise<void>;
	switchPlaybackRate(rate: number, remotePage?: RemotePage): void | Promise<void>;
	switchLine(definition: 'line1bq' | 'line1gq', remotePage?: RemotePage): void | Promise<void>;
}

class StudyVideoH5 implements ZHSProcessor {
	remotePage: RemotePage | undefined = undefined;
	/** 视频内题目（弹题）作答策略，由脚本配置注入 */
	quizStrategy: VideoQuizStrategy = 'random';

	/**
	 * 按策略作答一组（一道题）选项
	 *
	 * - ai：连接题库（含 AI 答题）自动选择答案，未匹配时随机兜底
	 * - random：随机选择一个选项
	 *
	 * @returns 是否成功点击了选项
	 */
	async answerQuiz(options: {
		root: HTMLElement;
		optionElements: HTMLElement[];
		type?: 'single' | 'multiple' | 'judgement';
		/** 是否通过远程控制页面点击 */
		remotePage?: RemotePage;
	}): Promise<boolean> {
		const { root, optionElements, type, remotePage } = options;
		if (optionElements.length === 0) return false;

		const click = async (el: HTMLElement) => {
			// 点击后回读选中态，未选中会自动换目标/换手段重试；返回值用于判定是否真的选中
			const ok = await clickQuizOption(el, remotePage);
			await $.sleep(200);
			return ok;
		};

		if (this.quizStrategy === 'ai') {
			try {
				// 把题库数量打出来：一次就能分清「没配」「配了但全被禁用」「正常」
				let total = -1;
				let enabled = -1;
				try {
					total = (CommonProject.scripts.settings.cfg.answererWrappers || []).length;
					enabled = (CommonProject.scripts.settings.methods.getWorkOptions().answererWrappers || []).length;
				} catch {
					total = -1;
				}
				$console.log(
					total >= 0
						? `正在使用 AI 题库作答视频内题目（题库 ${total} 个，启用 ${enabled} 个）...`
						: '正在使用 AI 题库作答视频内题目...'
				);
				const ret = await answerVideoQuiz({
					root,
					optionElements,
					type,
					click
				});
				if (ret.ok) {
					$console.log(`AI 题库作答成功：${ret.title} => ${ret.answers.join(' / ')}`);
					return true;
				}
				// 答案已经选出来了，只是点击没落地：这种情况再随机点一次只会把刚选中的覆盖掉
				if (ret.answers.length > 0) {
					$console.warn(
						`AI 题库已选出答案但点击未生效（${ret.error || '未回显选中态'}）：` +
							`${ret.title} => ${ret.answers.join(' / ')}`
					);
					return false;
				}
				$console.warn(`AI 题库未匹配到答案（${ret.error || '未知原因'}），将随机作答：${ret.title}`);
			} catch (error: any) {
				$console.error('AI 题库作答失败：' + ((error && error.message) || String(error)));
			}
		}

		const target = optionElements[Math.floor(Math.random() * optionElements.length)];
		if (target) {
			await click(target);
			return true;
		}
		return false;
	}

	async init() {
		this.remotePage = await BackgroundProject.scripts.dev.methods.getRemotePlaywrightCurrentPage();
		if (!this.remotePage) {
			$playwright.showError();
			await new Promise<void>((resolve) => {
				const check = async () => {
					const page = await BackgroundProject.scripts.dev.methods.getRemotePlaywrightCurrentPage();
					if (page) {
						this.remotePage = page;
						$message.success({ content: '已连接，即将开始学习', duration: 3 });
						resolve();
					} else {
						setTimeout(check, 1000);
					}
				};
				setTimeout(check, 1000);
			});
		}
	}

	getCourseName() {
		return $el('.source-name')?.textContent || '无名称';
	}

	getChapterName(root: HTMLElement): string {
		return root.querySelector('.catalogue_title')?.textContent || '未知章节';
	}

	getNext(opts: { next: boolean; restudy: boolean }) {
		const videoItems = Array.from(document.querySelectorAll<HTMLElement>('.clearfix.video'));
		const isFinished = (el: HTMLElement) => el.querySelector('.time_icofinish') !== null || textSaysFinished(el);

		// 在全量列表中定位当前播放项：当前视频刚播完会立刻带上完成标记，
		// 若先过滤再找 current_play 会找不到而误选列表头部（跳回第一个视频）
		const currentIndex = videoItems.findIndex((el) => el.classList.contains('current_play'));
		if (currentIndex !== -1) {
			for (let i = currentIndex + (opts.next ? 1 : 0); i < videoItems.length; i++) {
				if (opts.restudy || isFinished(videoItems[i]) === false) {
					return videoItems[i];
				}
			}
			return undefined;
		}

		// 页面刚加载没有当前播放标记，回退为第一个未完成的视频
		return opts.restudy ? videoItems[0] : videoItems.find((el) => isFinished(el) === false);
	}

	async switchPlaybackRate(rate: number) {
		const controlsBar = $el('.controlsBar');
		const sl = $el('.speedList');
		if (controlsBar && sl) {
			controlsBar.style.display = 'block';
			sl.style.display = 'block';
			/**
			 * 兼容 1.0 和 1 的两个属性值匹配
			 */
			const rate_parsed = parseFloat(String(rate));
			const selector = `.speedList [rate="${rate_parsed === 1 ? '1.0' : rate}"],.speedList [rate="${
				rate_parsed === 1 ? '1' : rate
			}"]`;
			if (this.remotePage) {
				await this.remotePage.click(selector);
			} else {
				trustedClick(document.querySelector<HTMLElement>(selector));
			}
		}
	}

	async switchLine(definition: 'line1bq' | 'line1gq') {
		const controlsBar = $el('.controlsBar');
		const dl = $el('.definiLines');

		if (controlsBar && dl) {
			controlsBar.style.display = 'block';
			dl.style.display = 'block';
			// :not(.active) ： 如果已经是激活状态则不点击
			const selector = `.definiLines .${definition}:not(.active)`;
			const el = document.querySelector<HTMLElement>(selector);
			if (el) {
				if (this.remotePage) {
					await this.remotePage.click(selector);
				} else {
					await safeClick(el);
				}
			}
		}
	}

	hasJob() {
		return $$el('.clearfix.video')?.length > 0;
	}

	hideDialog() {
		/** 隐藏通知弹窗 */
		$$el('.el-dialog__wrapper').forEach((dialog) => {
			dialog.remove();
		});
	}

	/** 弹题轮询是否已在运行，避免重复调用叠加成多条循环同时点击同一个选项 */
	private quizDialogLoopRunning = false;

	async handleTestDialog() {
		if (this.quizDialogLoopRunning) return;
		this.quizDialogLoopRunning = true;
		try {
			// 原本靠尾部递归自己调自己实现「每 3 秒检测一次」，会无限堆积调用栈，
			// 这里改成普通循环，语义不变但不会泄漏
			while (state.study.stop === false) {
				try {
					await this.answerTestDialogOnce();
				} catch (error: any) {
					// 单次处理失败不能让整条轮询链死掉，否则后面所有弹题都没人管了
					$console.warn('弹题处理异常：' + ((error && error.message) || String(error)));
				}
				await $.sleep(3000);
			}
		} finally {
			this.quizDialogLoopRunning = false;
		}
	}

	/** 处理一次当前弹题弹窗（多页时逐页作答） */
	private async answerTestDialogOnce() {
		const dialog = $el('#playTopic-dialog');
		if (!dialog) return;
		const dialogRect = dialog.getBoundingClientRect();
		if (dialogRect.width <= 0 || dialogRect.height <= 0) return;

		// 单页弹题时 Element UI 往往不渲染分页器，此时按 1 页处理，
		// 否则单页弹题会因为取不到 .el-pager .number 被整题跳过。
		// 既没有分页器又没有题目容器，说明不是弹题对话框，直接放过。
		const pagerItems = $$el('#playTopic-dialog .el-pager .number');
		if (pagerItems.length === 0 && $$el('#playTopic-dialog .topic-item').length === 0) return;
		const pageCount = pagerItems.length === 0 ? 1 : pagerItems.length;

		for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
			// 每页都重新查询：翻页后 el-pager 会重新渲染，之前缓存的节点已脱离文档
			// 单页弹题没有分页器，item 为 undefined，此时不需要翻页直接往下作答
			const item = $$el('#playTopic-dialog .el-pager .number')[pageIndex];
			if (item && item.classList.contains('active') === false) {
				// 翻页同样优先走桌面端真实点击：平台的分页有时要求可信事件，
				// 远程不可用时（超时/未连上）再回退到本地合成点击
				let flipped = false;
				if (this.remotePage) {
					try {
						flipped =
							(await withTimeout(this.remotePage.click(item), 5000, '弹题翻页远程点击')) !== ACTION_TIMEOUT;
					} catch {
						flipped = false;
					}
				}
				if (!flipped) trustedClick(item);
				await $.sleep(500);
				// 翻页没成功就别在这一页上继续点选项了，等下一轮重试
				if (item.classList.contains('active') === false) {
					$console.warn('弹题翻页未生效，等下一轮重试');
					continue;
				}
			}

			// 每一页可能存在多道题，按题目容器分组作答
			const groups: { root: HTMLElement; optionElements: HTMLElement[] }[] = [];
			for (const topicItem of $$el('#playTopic-dialog .topic-item')) {
				// .topic-item 一般是 li 内的内容，点击目标是 li
				const li = (topicItem.closest('li') as HTMLElement) || topicItem;
				const root =
					(li.closest('.topic') as HTMLElement) ||
					(li.closest('.radio, .checkbox') as HTMLElement) ||
					(li.parentElement as HTMLElement);
				if (!root) continue;

				const exist = groups.find((g) => g.root === root);
				if (exist) {
					if (exist.optionElements.indexOf(li) === -1) exist.optionElements.push(li);
				} else {
					groups.push({ root, optionElements: [li] });
				}
			}

			if (groups.length !== 0) {
				await waitForCaptcha();
				// 最小化脚本窗口
				$render.moveToEdge();
				await $.sleep(1000);

				for (const group of groups) {
					// 选项已有选中态 = 这道题上一轮已经答过（弹窗还没关掉，3 秒后又进来一轮）。
					// 此时再调一次 answerQuiz 只会重复打印「作答成功」：clickQuizOption 对已选中的项
					// 直接返回 true、一次点击都不发，于是日志上多出一条完全没有实际动作的成功记录；
					// 随机策略下还会把已经选对的答案覆盖成别的选项。
					if (group.optionElements.some((el) => isChoiceSelected(el))) {
						$console.log('该题已有选中选项，跳过重复作答');
						continue;
					}
					await this.answerQuiz({
						root: group.root,
						optionElements: group.optionElements,
						// 共享课弹题一般为单选；多选容器带 checkbox 类名；两个选项是「对/错」时按判断题
						type: guessDialogQuizType(group.optionElements),
						remotePage: this.remotePage || undefined
					});
					await $.sleep(500);
				}

				await $.sleep(1000);
			}
		}

		await $.sleep(1000);
		await this.closeTestDialog();
	}

	/** 关闭弹题弹窗：优先点「提交/确定」，再退回关闭按钮，并回读是否真的关掉 */
	private async closeTestDialog() {
		const dialogExists = () => {
			const dialog = $el('#playTopic-dialog');
			if (!dialog) return false;
			const rect = dialog.getBoundingClientRect();
			return rect.width > 0 && rect.height > 0;
		};

		const click = async (el: HTMLElement | null | undefined) => {
			if (!el) return;
			let done = false;
			try {
				if (this.remotePage) {
					done = (await withTimeout(this.remotePage.click(el), 4000, '弹题关闭按钮远程点击')) !== ACTION_TIMEOUT;
				}
			} catch {
				done = false;
			}
			// 远程点不到（超时/报错）就本地合成点击：弹窗关不掉比点错更糟
			if (!done) trustedClick(el);
			await $.sleep(800);
		};

		// 弹题一般需要提交后才算作答成功，只点关闭按钮可能被平台丢弃
		const buttons = $$el('#playTopic-dialog button, #playTopic-dialog .btn, #playTopic-dialog .close-btn');
		const submit = buttons.find((el) => /提交|确定|确认|知道了|继续/.test(el.textContent || ''));
		if (submit && dialogExists()) {
			await click(submit);
		}

		// 关闭类按钮按「页脚关闭 → 通用 .btn → 右上角 X」顺序逐个尝试，关掉即停
		const closeSelectors = [
			'#playTopic-dialog .close-btn',
			'#playTopic-dialog .dialog-footer .btn',
			'#playTopic-dialog .btn',
			'#playTopic-dialog .el-dialog__headerbtn'
		];
		for (const selector of closeSelectors) {
			if (!dialogExists()) break;
			await click($el(selector));
		}

		if (dialogExists()) {
			$console.warn('弹题弹窗未能关闭，3 秒后重试');
		} else {
			$console.log('弹题弹窗已关闭');
		}
	}
}

/**
 * AI 助教课程，为智慧课程分类中的新课程
 */
class FusionCourseH5 extends StudyVideoH5 implements ZHSProcessor {
	getCourseName() {
		// 无法读取课程名称
		return '智慧课程-AI';
	}

	getChapterName(root: HTMLElement): string {
		// AI 助教课有两种进度模式，一个是百分百，一个是必学项目进度条
		const is_resource_box_mode = !!document.querySelector('.resource-box');
		if (is_resource_box_mode) {
			// 小节名称
			const card_name = root.querySelector('.file-name');
			if (card_name) {
				return card_name.textContent || '未知章节';
			}
		}
		return super.getChapterName(root);
	}

	getNext(opts: { next: boolean; restudy: boolean }) {
		// AI 助教课有两种进度模式，一个是百分百，一个是必学项目进度条
		const is_resource_box_mode = !!document.querySelector('.resource-box');
		if (is_resource_box_mode) {
			// 检测小节

			const getNextCard = () => {
				const cards = Array.from(document.querySelectorAll('.resources-item'));

				let target_el;
				let start = false;
				for (let index = 0; index < cards.length; index++) {
					const card = cards[index];
					if (start) {
						if (opts.restudy) {
							target_el = card;
							break;
						} else {
							if (card.querySelector('.isFinish')) {
								continue;
							}
							target_el = card;
							break;
						}
					}
					if (card.className.includes('active')) {
						start = true;
					}
				}

				return target_el;
			};

			const next_card = getNextCard();
			if (next_card) {
				return next_card as HTMLElement;
			}
		}

		const videoItems = Array.from(document.querySelectorAll<HTMLElement>('.clearfix.video')).filter((el) => {
			if (is_resource_box_mode) {
				return !!el.querySelector('.resource-box');
			}
			return true;
		});

		console.log(videoItems);

		const isFinished = (el: HTMLElement) => {
			if (is_resource_box_mode) {
				const text = el.querySelector('.resource-text')?.textContent || '';
				const [progress, total] = text
					.replace('必学', '')
					.trim()
					.split('/')
					.map((s) => parseInt(s));
				// 解析失败时 parseInt 得到 NaN，!(NaN < NaN) 会把每一项都误判成已完成，
				// 直接返回会让脚本以为「全部学完」而停下，所以先兜到文本判定
				if (!Number.isFinite(progress) || !Number.isFinite(total)) {
					return textSaysFinished(el);
				}
				return progress >= total;
			}
			const num_el = el.querySelector('.progress-num');
			if (num_el && (num_el.textContent || '').replace(/\s+/g, '') === '100%') {
				return true;
			}
			return textSaysFinished(el);
		};

		// 在全量列表中定位当前播放项：当前视频刚播完会立刻带上完成标记，
		// 若先过滤再找 current_play/activeNode 会找不到而误选列表头部（跳回第一个视频）
		const currentIndex = videoItems.findIndex((el) =>
			el.classList.contains(is_resource_box_mode ? 'activeNode' : 'current_play')
		);
		if (currentIndex !== -1) {
			for (let i = currentIndex + (opts.next ? 1 : 0); i < videoItems.length; i++) {
				if (opts.restudy || isFinished(videoItems[i]) === false) {
					return videoItems[i];
				}
			}
			return undefined;
		}

		// 页面刚加载没有当前播放标记，回退为第一个未完成的视频
		return opts.restudy ? videoItems[0] : videoItems.find((el) => isFinished(el) === false);
	}
}

/**
 * 新共享课页面，为智慧课程分类中的新课程
 */
class StudyPlusH5 extends StudyVideoH5 implements ZHSProcessor {
	getCourseName() {
		return $el('.top-back-box > span:nth-child(2)')?.textContent?.match(/课程名称：(.+)/)?.[1] || '无名称';
	}

	getChapterName(item: HTMLElement): string {
		return item.parentElement?.textContent || '未知章节';
	}

	hasJob() {
		return $$el('.child-main')?.length > 0;
	}

	getNext(opts: { next: boolean; restudy: boolean }) {
		const videoItems = Array.from(document.querySelectorAll<HTMLElement>('.child-main')).filter((el) =>
			el.parentElement?.querySelector('.child-time')
		);
		console.log(videoItems);
		const isFinished = (el: HTMLElement) => !!el.parentElement?.querySelector('.finish-icon') || textSaysFinished(el);

		// 在全量列表中定位当前播放项：当前视频刚播完会立刻带上完成标记，
		// 若先过滤再找 current 会找不到而误选列表头部（跳回第一个视频）
		const currentIndex = videoItems.findIndex((el) => el.classList.contains('current'));
		if (currentIndex !== -1) {
			for (let i = currentIndex + (opts.next ? 1 : 0); i < videoItems.length; i++) {
				if (opts.restudy || isFinished(videoItems[i]) === false) {
					return videoItems[i];
				}
			}
			return undefined;
		}

		// 页面刚加载没有当前播放标记，回退为第一个未完成的视频
		return opts.restudy ? videoItems[0] : videoItems.find((el) => isFinished(el) === false);
	}

	hideDialog() {
		/** 隐藏通知弹窗 */
		$$el('.el-overlay,.el-dialog').forEach((dialog) => {
			dialog.style.display = 'none';
		});
	}

	async handleTestDialog(remotePage?: RemotePage) {
		const question_box = $el('.ai-test-question-wrapper');
		const done = $el('.ai-test-question-wrapper .done');
		if (question_box) {
			$message.info('正在关闭弹窗测验...');
			const close_btn = $el('.close-box', question_box);
			if (done) {
				if (close_btn) {
					if (remotePage) {
						await remotePage.click(close_btn);
					} else {
						await safeClick(close_btn);
					}
				}
			} else {
				const options = $$el('.options .option', question_box);
				if (options.length !== 0) {
					await waitForCaptcha();
					// 最小化脚本窗口
					$render.moveToEdge();
					await $.sleep(1000);

					await this.answerQuiz({
						root: question_box,
						optionElements: options,
						type: question_box.querySelector('.checkbox') ? 'multiple' : 'single',
						remotePage: remotePage || undefined
					});

					await $.sleep(1000);
				}
				await $.sleep(1000);
				const submit_btn = $el('.submit-btn .submits');
				if (submit_btn) {
					if (remotePage) {
						await remotePage.click(submit_btn);
					} else {
						await safeClick(submit_btn);
					}
				}
				await $.sleep(1000);

				if (close_btn) {
					if (remotePage) {
						await remotePage.click(close_btn);
					} else {
						await safeClick(close_btn);
					}
				}
			}
		}

		/**
		 * 每过三秒递归检测是否有弹窗
		 */
		await $.sleep(3000);
		await this.handleTestDialog(remotePage);
	}
}

/**
 * 2025-9月份新智慧学习页面，为智慧课程分类中的新课程
 */
class WishdomH5 extends StudyVideoH5 implements ZHSProcessor {
	getCourseName() {
		return $el('.course-name')?.textContent?.match(/课程名称：(.+)/)?.[1] || '无名称';
	}

	getChapterName(item: HTMLElement): string {
		return item.textContent || '未知章节';
	}

	hasJob() {
		return $$el('.chapter-content .chapter-content-second')?.length > 0;
	}

	getNext(opts: { next: boolean; restudy: boolean }) {
		const jobs = Array.from(document.querySelectorAll<HTMLElement>('.chapter-content .chapter-item'))
			.map((el) => {
				const children = el.querySelectorAll<HTMLElement>('.chapter-content-second');
				if (children.length > 0) {
					return Array.from(children);
				} else {
					return [el];
				}
			})
			.flat();

		console.log(jobs);
		const isFinished = (el: HTMLElement) => !!el.querySelector('.finish-icon') || textSaysFinished(el);

		// 在全量列表中定位当前播放项，从当前位置向后找第一个未完成任务，避免误选列表头部
		const currentIndex = jobs.findIndex((el) => el.classList.contains('current'));
		if (currentIndex !== -1) {
			for (let i = currentIndex + (opts.next ? 1 : 0); i < jobs.length; i++) {
				if (opts.restudy || isFinished(jobs[i]) === false) {
					return jobs[i];
				}
			}
			return undefined;
		}

		return opts.restudy ? jobs[0] : jobs.find((el) => isFinished(el) === false);
	}

	/**
	 * 新智慧课（wisdom-mooc）的播放器是 `window.ablePlayerX('container')`
	 *
	 * 旧页面的倍速、清晰度都是点 `.speedList [rate]` / `.definiLines .line1bq` 这些 DOM，
	 * 新页面里没有对应节点：远程点击会一直等到超时，而 doWork 的 set() 是
	 * `try/catch → reload()`，一次超时就把整页刷掉重来，表现出来就是「同一节反复重播」。
	 */
	private getAblePlayer(): any {
		try {
			const view = document.defaultView as any;
			const player = view?.ablePlayerX?.('container');
			return player?.obj?.player ? player : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * 倍速：优先走播放器实例（和手动点菜单等价，平台会记录 changeRate），
	 * 其次直接改媒体元素的 playbackRate，两者都拿不到才退回旧页面的 DOM 点击
	 */
	async switchPlaybackRate(rate: number) {
		/**
		 * 上限必须卡在 1.8 以下
		 *
		 * 播放器的 `onTime` 里：`playbackRate > 1.8` → 暂停、alert，3 秒后
		 * `location.replace('https://www.zhihuishu.com')`。倍速配高了会把整张学习页踢回首页，
		 * 看起来就像「页面自己没了」。
		 */
		const raw = parseFloat(String(rate)) || 1;
		const value = Math.min(raw, 1.5);
		if (raw > 1.5) $console.warn(`倍速 ${raw} 会触发智慧树的风控跳转，已按 1.5 播放`);
		let applied = false;

		const player = this.getAblePlayer();
		if (player) {
			try {
				player.obj.player.playbackRate(value);
				applied = true;
			} catch (error: any) {
				$console.warn('播放器设置倍速失败：' + ((error && error.message) || String(error)));
			}
		}

		if (state.study.currentMedia) {
			try {
				state.study.currentMedia.playbackRate = value;
				applied = true;
			} catch (error: any) {
				$console.warn('设置视频倍速失败：' + ((error && error.message) || String(error)));
			}
		}

		if (applied) return;
		try {
			await super.switchPlaybackRate(value);
		} catch (error: any) {
			// 旧选择器点空会抛超时，异常冒到 doWork 的 set() 里会触发整页刷新
			$console.warn('切换倍速失败，已跳过：' + ((error && error.message) || String(error)));
		}
	}

	/**
	 * 清晰度：新播放器的清晰度菜单要 hover `.definiBox` 才显示，旧选择器点不到
	 *
	 * 清晰度不影响学习进度，取不到就跳过 —— 这里绝不能让异常冒到 doWork，
	 * 否则会触发 reloadWhenError 整页刷新。
	 */
	async switchLine(definition: 'line1bq' | 'line1gq') {
		try {
			await super.switchLine(definition);
		} catch (error: any) {
			$console.warn('切换清晰度失败，已跳过：' + ((error && error.message) || String(error)));
		}
	}

	hideDialog() {
		/** 隐藏通知弹窗 */
		$$el('.el-overlay,.el-dialog').forEach((dialog) => {
			dialog.style.display = 'none';
		});
	}

	/** 弹窗测验轮询是否已在运行：重复进入会叠加成多条循环同时点同一道题 */
	private wisdomQuizLoopRunning = false;

	async handleTestDialog(remotePage?: RemotePage) {
		if (this.wisdomQuizLoopRunning) return;
		this.wisdomQuizLoopRunning = true;
		try {
			/**
			 * 原来靠尾部递归实现「每 3 秒检测一次」：只要有一次点击超时抛异常，
			 * 整条轮询链就无声无息地断了，后面的弹题再也没人管；调用栈也一直不回收。
			 * 改成普通循环后，单次失败只影响这一轮。
			 */
			while (state.study.stop === false) {
				try {
					await this.answerWisdomQuizOnce(remotePage);
				} catch (error: any) {
					$console.warn('弹窗测验处理异常：' + ((error && error.message) || String(error)));
				}
				await $.sleep(3000);
			}
		} finally {
			this.wisdomQuizLoopRunning = false;
		}
	}

	/** 处理一次当前弹窗测验 */
	private async answerWisdomQuizOnce(remotePage?: RemotePage) {
		const question_box = $el('.ai-class-exercise-dialog');
		if (question_box) {
			$message.info('正在关闭弹窗测验...');

			// 弹窗内可能存在多道题，按题目容器分组作答
			const questions = $$el('.ques-list .item', question_box);
			const groups: { root: HTMLElement; optionElements: HTMLElement[] }[] = [];

			if (questions.length > 1) {
				for (const question of questions) {
					const options = $$el('.option', question);
					if (options.length) {
						groups.push({ root: question, optionElements: options });
					}
				}
			}

			// 兜底：按题目容器分组失败时，按整个弹窗作为一道题处理
			if (groups.length === 0) {
				const options = $$el('.ques-list .item .option', question_box);
				if (options.length) {
					groups.push({ root: questions[0] || question_box, optionElements: options });
				}
			}

			if (groups.length !== 0) {
				await waitForCaptcha();
				// 最小化脚本窗口
				CommonProject.scripts.render.methods.minimize();
				CommonProject.scripts.render.methods.setPosition(100, 200);
				await $.sleep(1000);

				for (const group of groups) {
					await this.answerQuiz({
						root: group.root,
						optionElements: group.optionElements,
						type: group.root.querySelector('.checkbox') ? 'multiple' : 'single',
						remotePage: remotePage || undefined
					});
					await $.sleep(500);
				}

				await $.sleep(1000);
			}
			await $.sleep(1000);

			const submit_btn = $el('.ai-class-exercise-dialog .el-dialog__footer .el-button.btn');
			if (submit_btn) {
				let submitted = false;
				if (remotePage) {
					try {
						await remotePage.hover('.ai-class-exercise-dialog .el-dialog__footer .el-button.btn');
						await remotePage.click('.ai-class-exercise-dialog .el-dialog__footer .el-button.btn');
						submitted = true;
					} catch (error: any) {
						$console.warn('远程提交弹窗测验失败，改用本地点击：' + ((error && error.message) || String(error)));
					}
				}
				if (!submitted) await safeClick(submit_btn);
				/**
				 * 提交成功后站点自己会关掉弹窗：onClose → 父组件 showAiClassExercise=false → v-if 直接把弹窗移出 DOM。
				 * 以前紧接着就去点右上角关闭图标：Playwright 等它出现时弹窗早没了，会卡满默认 30 秒超时，
				 * 日志里留下一行「脚本软件辅助失败」。这里先等站点自己关，没关（比如提交没通过校验）再补点关闭。
				 */
				await this.waitWisdomQuizDialogClosed();
			}

			/**
			 * 只有弹窗还在且可见才需要点关闭
			 *
			 * 隐藏 / 已被移除的弹窗不再按选择器交给 Playwright 空等；还开着时用元素坐标点（remotePage.click(el)
			 * 走 mouse.click，不需要 Playwright 再解析选择器），失败再退回本地点击。
			 */
			const dialog = $el('.ai-class-exercise-dialog') as HTMLElement | undefined;
			const close_btn =
				dialog && isElementVisible(dialog)
					? ($el('.ai-class-exercise-dialog .header-icon', dialog) as HTMLElement | undefined)
					: undefined;
			if (close_btn) {
				let closed = false;
				if (remotePage) {
					try {
						const result = await withTimeout(remotePage.click(close_btn), 5000, '关闭弹窗测验远程点击');
						closed = result !== ACTION_TIMEOUT;
					} catch (error: any) {
						$console.warn('远程关闭弹窗测验失败，改用本地点击：' + ((error && error.message) || String(error)));
					}
				}
				if (!closed) await safeClick(close_btn);
			}

			// 如果无法关闭弹窗，后续版本只能强制删除
			// await $.sleep(1000);
			// document.querySelector('.components-box.has-compoent')?.remove();
			// document.querySelector('.transparent-mask')?.remove();
			$message.info('弹窗测验已关闭');
		}
	}

	/** 等弹窗测验自己消失（提交成功后站点会把“.ai-class-exercise-dialog”从 DOM 移除）；返回是否已消失/不可见 */
	private async waitWisdomQuizDialogClosed(timeoutMs = 4000): Promise<boolean> {
		const closed = () => {
			const dialog = $el('.ai-class-exercise-dialog') as HTMLElement | undefined;
			return !dialog || !isElementVisible(dialog);
		};
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			if (closed()) return true;
			await $.sleep(200);
		}
		return closed();
	}
}

/**
 * 2025-9月份教学空间-AI智慧学习页面，新系统
 */
class Hike extends StudyVideoH5 implements ZHSProcessor {
	getCourseName() {
		return '无名称';
	}

	getChapterName(item: HTMLElement): string {
		return item.textContent || '未知章节';
	}

	hasJob() {
		return document.querySelectorAll('.source-icon')?.length > 0;
	}

	getNext(opts: { next: boolean; restudy: boolean }) {
		let jobs = Array.from(document.querySelectorAll<HTMLElement>('.source-icon')).map(
			(el) => el.parentElement?.parentElement as HTMLElement
		);
		console.log(jobs);
		// 如果不是复习模式，则排除掉已经完成的任务
		if (!opts.restudy) {
			const total = jobs.length;
			jobs = jobs.filter((el) => {
				if (!el) {
					return false;
				}
				// i.select 是完成标记，类名失效时用「已完成」文案兜底
				return !(el.querySelector('i.select') || textSaysFinished(el));
			});
			console.log(`[鸿鹄易学] 章节共 ${total} 个，识别为已完成 ${total - jobs.length} 个，待学习 ${jobs.length} 个`);
		}

		for (let i = 0; i < jobs.length; i++) {
			const item = jobs[i];
			if (item.querySelector('.active-file')) {
				return jobs[i + (opts.next ? 1 : 0)];
			}
		}
		return jobs[0];
	}

	hideDialog() {
		/** 隐藏通知弹窗 */
		$$el('.el-overlay,.el-dialog').forEach((dialog) => {
			dialog.style.display = 'none';
		});
	}
}

class HikeV2 extends StudyVideoH5 implements ZHSProcessor {
	getCourseName() {
		return document.querySelector('.header-title-wrap')?.textContent || '无名称';
	}

	getChapterName(): string {
		return document.querySelector('.el-tree-node.is-current .file-name')?.textContent || '未知章节';
	}

	hasJob() {
		return document.querySelectorAll('.el-tree-node')?.length > 0;
	}

	getNext(opts: { next: boolean; restudy: boolean }) {
		let jobs = Array.from(document.querySelectorAll<HTMLElement>('.el-tree-node')).filter(
			(e) => e.querySelector('.el-tree-node__children')?.children.length === 0
		);
		console.log(jobs);
		// 如果不是复习模式，则排除掉已经完成的任务
		if (!opts.restudy) {
			const total = jobs.length;
			jobs = jobs.filter((el) => {
				// label.success 是完成标记，类名失效时用「已完成」文案兜底；
				// 已完成项若正好是当前项，会被一起过滤掉，下面的循环找不到它，
				// 于是从剩余列表第一个开始 —— 这正是想要的行为
				return !(el.querySelector('label.success') || textSaysFinished(el));
			});
			console.log(`[鸿鹄易学] 章节共 ${total} 个，识别为已完成 ${total - jobs.length} 个，待学习 ${jobs.length} 个`);
		}

		// 这里以前写成 classList.contains('.is-current')，classList 的参数不能带点号，
		// 条件恒为 false，循环永远不命中，于是每次调用都回退到 jobs[0]，
		// 表现为「明明后面还有没看的，却总是从列表第一个开始播」
		const currentIndex = jobs.findIndex((el) => el.classList.contains('is-current'));
		if (currentIndex !== -1) {
			return jobs[currentIndex + (opts.next ? 1 : 0)];
		}
		return jobs[0];
	}

	hideDialog() {
		/** 隐藏通知弹窗 */
		$$el('.el-overlay,.el-dialog').forEach((dialog) => {
			dialog.style.display = 'none';
		});
	}

	getCurrentHandel() {
		return (
			document.querySelector<HTMLElement>('.el-tree-node.is-current .el-tree-node__content') ||
			document.querySelector<HTMLElement>('.el-tree-node.is-current') ||
			undefined
		);
	}
}

/* ==========================================================================
 * 智慧树-课程问答（qah5.zhihuishu.com）自动回答
 *
 * 页面是 SPA（hash 路由），列表页 `#/web/home/...`、问题详情页 `#/web/questionDetail/{courseId}/{questionId}?...`。
 * 整体流程放在同一个标签页里用 location.hash 来回切，不走 window.open（避免被弹窗拦截）：
 *   列表页选一道没处理过的题 -> 跳到详情页 -> 详情页判断是否已回答过 -> AI 生成回答(≤400字) -> 发布 -> 给自己点赞 -> 回列表页继续。
 * 会话状态放 sessionStorage（同一标签页刷新/路由切换不丢，关掉标签页或新开标签页不会自动续跑）。
 * 脚本不自动启动：必须在面板上点「开始自动回答」才会开始。
 * ========================================================================== */

const ZHS_QA_SESSION_KEY = 'zhs.qa.auto.session.v1';
/** 自动回答节奏：页面切换/列表加载后多等一会儿，避免页面还没渲染完就被脚本操作 */
const ZHS_QA_PAGE_SETTLE_MS = 1200;
const ZHS_QA_TAB_SETTLE_MS = 1500;
const ZHS_QA_ACTION_SETTLE_MS = 700;

type ZhsQaSession = {
	active: boolean;
	maxCount: number;
	likeSelf: boolean;
	doneCount: number;
	skipped: number;
	failed: number;
	visited: string[];
	current: { qid: string; title: string } | null;
	homeHash: string;
	/** 当前正在处理的问题列表 tab 下标（0热门 1最新 2精华 3话题讨论，助教可能还有4我的班级） */
	tabIndex: number;
	/** 本次会话里已经翻到底的列表 tab 下标 */
	exhaustedTabs: number[];
	status: string;
};

let zhsQaListRunning = false;
let zhsQaDetailRunning = false;
let zhsQaWatchTimer: any = null;
let zhsQaPanelRefs: { button?: HTMLButtonElement; tip?: HTMLElement } = {};

/**
 * 看门狗：部分情况下（同一标签页 hash 回到列表页、页面路由未触发 onhashchange 等）
 * 路由事件不会回调到脚本，这里在会话运行期间定时驱动一次路由处理，保证流程能继续下一题。
 */
function ensureZhsQaWatchdog() {
	if (zhsQaWatchTimer) return;
	zhsQaWatchTimer = setInterval(() => {
		const session = readZhsQaSession();
		if (!session || !session.active) {
			clearZhsQaWatchdog();
			return;
		}
		handleZhsQaRoute();
	}, 1200);
}

function clearZhsQaWatchdog() {
	if (zhsQaWatchTimer) {
		clearInterval(zhsQaWatchTimer);
		zhsQaWatchTimer = null;
	}
}

function readZhsQaSession(): ZhsQaSession | null {
	try {
		const raw = sessionStorage.getItem(ZHS_QA_SESSION_KEY);
		if (!raw) return null;
		const data = JSON.parse(raw);
		if (!data || typeof data !== 'object') return null;
		return {
			active: !!data.active,
			maxCount: Math.max(1, Math.floor(Number(data.maxCount) || 1)),
			likeSelf: data.likeSelf !== false,
			doneCount: Number(data.doneCount) || 0,
			skipped: Number(data.skipped) || 0,
			failed: Number(data.failed) || 0,
			visited: Array.isArray(data.visited) ? data.visited.map(String) : [],
			current:
				data.current && data.current.qid
					? { qid: String(data.current.qid), title: String(data.current.title || '') }
					: null,
			homeHash: String(data.homeHash || ''),
			tabIndex: Math.max(0, Math.floor(Number(data.tabIndex) || 0)),
			exhaustedTabs: Array.isArray(data.exhaustedTabs)
				? Array.from(
						new Set(
							data.exhaustedTabs
								.map((n: any) => Math.floor(Number(n)))
								.filter((n: number) => Number.isFinite(n) && n >= 0)
						)
					)
				: [],
			status: String(data.status || '')
		};
	} catch {
		return null;
	}
}

function saveZhsQaSession(session: ZhsQaSession) {
	try {
		sessionStorage.setItem(ZHS_QA_SESSION_KEY, JSON.stringify(session));
	} catch (e) {}
}

function updateZhsQaSession(patch: (session: ZhsQaSession) => void): ZhsQaSession | undefined {
	const session = readZhsQaSession();
	if (!session) return undefined;
	patch(session);
	saveZhsQaSession(session);
	return session;
}

function zhsQaRoute(): { kind: 'home' } | { kind: 'detail'; qid: string } | { kind: 'other' } {
	const hash = location.hash || '';
	const detail = hash.match(/#\/web\/questionDetail\/\d+\/(\d+)/);
	if (detail) return { kind: 'detail', qid: detail[1] };
	if (/#\/web\/home\/\d+/.test(hash)) return { kind: 'home' };
	return { kind: 'other' };
}

function zhsQaHomeHashFromDetail(): string {
	const m = (location.hash || '').match(/#\/web\/questionDetail\/(\d+)\/\d+(?:\?(.*))?$/);
	if (!m) return '';
	const qs = new URLSearchParams(m[2] || '');
	const params = new URLSearchParams();
	for (const key of ['role', 'recruitId', 'fromUrl', 'VNK']) {
		const value = qs.get(key);
		if (value) params.set(key, value);
	}
	return '#/web/home/' + m[1] + (params.toString() ? '?' + params.toString() : '');
}

function findZhsQaListVm(): any {
	// 空列表时 .question-list-container（el-scrollbar）可能不渲染，用外层 .qa-list-container 兜底
	const el =
		document.querySelector('.question-list-container') || document.querySelector('.qa-list-container');
	if (!el) return undefined;
	let vm: any = (el as any).__vue__;
	while (vm && vm.$parent && (!vm.$options || vm.$options.name !== 'QaList')) vm = vm.$parent;
	return vm && vm.$options && vm.$options.name === 'QaList' ? vm : undefined;
}

function zhsQaTabList(vm: any): string[] {
	return vm && Array.isArray(vm.tabList) && vm.tabList.length ? vm.tabList.map((x: any) => String(x)) : [];
}

function zhsQaTabCount(vm: any): number {
	return Math.max(4, zhsQaTabList(vm).length || 4);
}

function zhsQaTabName(vm: any, index: number): string {
	const list = zhsQaTabList(vm);
	return list[index] || `列表 ${index + 1}`;
}

/** 当前页面高亮的列表 tab 下标（拿不到 Vue 状态时退回读 DOM） */
function zhsQaCurrentTabIndex(vm?: any): number {
	if (vm && Number.isFinite(Number(vm.selectedIndex))) {
		return Math.max(0, Math.floor(Number(vm.selectedIndex)));
	}
	const tabs = Array.from(document.querySelectorAll<HTMLElement>('.qa-list-container .tab-container .tab-item'));
	for (let i = 0; i < tabs.length; i++) {
		if (tabs[i].classList.contains('active')) return i;
	}
	return 0;
}

function findZhsQaDetailVm(): any {
	const el = document.querySelector('.questionDetail-div');
	if (!el) return undefined;
	const vm: any = (el as any).__vue__;
	return vm && vm.$options ? vm : undefined;
}

function findZhsQaDialogVm(): any {
	const el = document.querySelector('.questionDialog');
	if (!el) return undefined;
	return (el as any).__vue__;
}

function zhsQaShortTitle(title: string, max = 20) {
	const text = String(title || '').replace(/\s+/g, ' ').trim();
	return text.length > max ? text.slice(0, max) + '…' : text;
}

function zhsQaIsAnswered(vm: any): boolean {
	return !!(vm && vm.questionInfo && (vm.questionInfo.isAnswer === true || vm.questionInfo.answer === true));
}

function zhsQaContentMatch(a: any, b: any, fuzzy = false): boolean {
	const norm = (s: any) =>
		String(s || '')
			.replace(/[\u200b\ufeff]/g, '')
			.replace(/\s+/g, '');
	const x = norm(a);
	const y = norm(b);
	if (!x || !y) return false;
	if (x === y) return true;
	if (x.includes(y) || y.includes(x)) return true;
	if (fuzzy && x.length >= 12 && y.length >= 12) {
		return x.slice(0, 12) === y.slice(0, 12) || x.slice(-12) === y.slice(-12);
	}
	return false;
}

function findZhsQaAiWrapper(): any {
	try {
		const workOptions = CommonProject.scripts.settings.methods.getWorkOptions();
		const wrappers = (workOptions.answererWrappers || []) as any[];
		return wrappers.find((w) => w && w.name === 'AI答题');
	} catch (e) {
		return undefined;
	}
}

function collectZhsQaQuestionImages(vm: any): string[] {
	const urls: string[] = [];
	const push = (u: any) => {
		if (typeof u === 'string' && /^(https?:)?\/\//i.test(u) && !urls.includes(u)) urls.push(u);
	};
	document.querySelectorAll<HTMLImageElement>('.question-content img, .question-box img').forEach((img) => {
		push(img.src || img.getAttribute('src'));
	});
	const annex = vm?.questionInfo?.annexList;
	if (Array.isArray(annex)) {
		for (const item of annex) {
			if (typeof item === 'string') push(item);
			else if (item) push(item.url || item.annexUrl || item.imgUrl || item.fileUrl || item.path);
		}
	}
	return urls.slice(0, 9);
}

/** 清洗 AI 返回的回答文本：去代码块/标签/多余空行，并保证 400 字以内 */
function cleanZhsQaAnswer(raw: string): string {
	let text = String(raw || '').trim();
	text = text
		.replace(/^```[a-zA-Z]*\s*/, '')
		.replace(/```\s*$/, '')
		.trim();
	text = text.replace(/^(答|回答|参考答案|参考回答)\s*[:：]\s*/i, '');
	text = text.replace(/\*\*/g, '').replace(/^#+\s*/gm, '');
	text = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
	if (
		(text.startsWith('“') && text.endsWith('”')) ||
		(text.startsWith('"') && text.endsWith('"')) ||
		(text.startsWith('「') && text.endsWith('」'))
	) {
		text = text.slice(1, -1).trim();
	}
	if (text.length > 400) {
		const head = text.slice(0, 400);
		const cut = Math.max(
			head.lastIndexOf('。'),
			head.lastIndexOf('！'),
			head.lastIndexOf('？'),
			head.lastIndexOf('；'),
			head.lastIndexOf('\n')
		);
		text = (cut >= 120 ? head.slice(0, cut + 1) : head.slice(0, 400)).trim();
	}
	return text;
}

/** 用「AI答题」的接口配置 + 课程问答专用提示词生成一段简短回答 */
async function requestZhsQaAnswer(params: {
	title: string;
	courseName?: string;
	chapterName?: string;
	images?: string[];
}): Promise<string> {
	const aiWrapper = findZhsQaAiWrapper();
	if (!aiWrapper) throw new Error('未找到「AI答题」配置，请先在 AI 设置中配置并启用 AI 答题');
	const webSearchPayload = aiWebSearchPayload(aiWrapper.url);
	const systemPrompt =
		'你是一位善于用简洁中文回答课程讨论题的学习助手。用户会发来一道课程问答（讨论题）的题目，可能还会给出课程名、章节名和题目图片。\n' +
		'请直接写出适合发布在课程问答区的一段回答：\n' +
		'1. 紧扣题意，观点明确、条理清楚，可以用「首先/其次/最后」或「一、二、三」等简洁结构，但不要啰嗦。\n' +
		'2. 全文严格控制在 400 字以内（建议 200～300 字）。\n' +
		'3. 只输出回答正文：不要标题、不要「答：」之类的开头、不要解释你在做什么、不要使用 Markdown 标记或代码块。\n' +
		'4. 语言自然平实，像学生认真写的讨论回答，不要照抄题目。\n' +
		(params.images && params.images.length ? '5. 题目附带图片，请结合图片内容作答。\n' : '') +
		aiWebSearchForcePrompt();
	const lines: string[] = [];
	if (params.courseName) lines.push('课程：' + params.courseName);
	if (params.chapterName) lines.push('章节：' + params.chapterName);
	lines.push('题目：' + params.title);
	const userPrompt = lines.join('\n').replace(/\$\{/g, '$ {');
	const wrapper: any = {
		name: 'AI课程问答',
		url: aiWrapper.url,
		method: 'post',
		type: 'GM_xmlhttpRequest',
		contentType: 'json',
		headers: { ...(aiWrapper.headers || {}) },
		inlineImages: true,
		data: {
			model: aiWrapper.data?.model,
			temperature: aiWrapper.data?.temperature ?? 0,
			...((aiWrapper.data as any)?.thinking ? { thinking: (aiWrapper.data as any).thinking } : {}),
			...webSearchPayload,
			messages: [
				{ role: 'system', content: systemPrompt },
				{ role: 'user', content: userPrompt }
			]
		},
		handler:
			'return (res)=>{ var c = res && res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content; return [undefined, c ? String(c).trim() : undefined] }'
	};
	const previousTimeout = AnswerWrapperHandlerConfig.timeout_seconds;
	AnswerWrapperHandlerConfig.timeout_seconds = webSearchPayload.tools ? 240 : 120;
	let infos: any;
	try {
		infos = await defaultAnswerWrapperHandler([wrapper], {
			images: params.images || [],
			imagesLimit: Math.max(1, (params.images || []).length)
		});
	} finally {
		AnswerWrapperHandlerConfig.timeout_seconds = previousTimeout;
	}
	const content = infos?.[0]?.results?.[0]?.answer || '';
	if (!String(content).trim()) {
		throw new Error(String(infos?.[0]?.error || 'AI 没有返回内容'));
	}
	return cleanZhsQaAnswer(String(content));
}

function refreshZhsQaPanel() {
	const refs = zhsQaPanelRefs;
	if (!refs.button || !refs.tip) return;
	const session = readZhsQaSession();
	const active = !!(session && session.active);
	refs.button.textContent = active ? '停止自动回答' : '开始自动回答';
	if (!session) {
		refs.tip.textContent = '未开始（点击上方按钮后才会开始自动回答）';
		return;
	}
	const lines: string[] = [];
	lines.push(session.status || (active ? '运行中…' : '未开始'));
	lines.push(
		`已答 ${session.doneCount} / 上限 ${session.maxCount} · 跳过 ${session.skipped} · 失败 ${session.failed}`
	);
	refs.tip.textContent = lines.join('\n');
}

function finishZhsQaSession(status: string) {
	const session = readZhsQaSession();
	if (session) {
		session.active = false;
		session.current = null;
		session.status = status;
		saveZhsQaSession(session);
	}
	clearZhsQaWatchdog();
	setExtensionAutomation(false, '智慧树课程问答');
	refreshZhsQaPanel();
	$message.info({ content: status, duration: 5 });
}

function startZhsQaSession(script: any) {
	const route = zhsQaRoute();
	let homeHash = '';
	if (route.kind === 'home') homeHash = location.hash;
	else if (route.kind === 'detail') homeHash = zhsQaHomeHashFromDetail();
	if (!homeHash) {
		$message.error({ content: '请在智慧树课程问答首页点击开始（当前页面不是问答列表或问题详情页）', duration: 5 });
		return;
	}
	if (!findZhsQaAiWrapper()) {
		$message.error({ content: '未找到「AI答题」配置，请先在 AI 设置中配置并启用 AI 答题', duration: 6 });
		return;
	}
	const maxCount = Math.max(1, Math.floor(Number(script?.cfg?.maxCount) || 1));
	const likeSelf = script?.cfg?.likeSelf !== false;
	const currentTab = route.kind === 'home' ? zhsQaCurrentTabIndex(findZhsQaListVm()) : 0;
	const session: ZhsQaSession = {
		active: true,
		maxCount,
		likeSelf,
		doneCount: 0,
		skipped: 0,
		failed: 0,
		visited: [],
		current: null,
		homeHash,
		tabIndex: currentTab,
		exhaustedTabs: [],
		status: '准备开始自动回答…'
	};
	saveZhsQaSession(session);
	ensureZhsQaWatchdog();
	setExtensionAutomation(true, '智慧树课程问答');
	refreshZhsQaPanel();
	$message.info({
		content: `开始自动回答：上限 ${maxCount} 题${likeSelf ? '，回答后自动点赞' : ''}`,
		duration: 3
	});
	if (route.kind === 'detail' && location.hash !== homeHash) {
		// 在详情页点开始：先回到列表页，由列表流程挑一道没处理过的题
		location.hash = homeHash;
	} else {
		void runZhsQaHomeFlow();
	}
}

function stopZhsQaSession() {
	const session = readZhsQaSession();
	if (session) {
		session.active = false;
		session.current = null;
		session.status = '已手动停止';
		saveZhsQaSession(session);
	}
	clearZhsQaWatchdog();
	setExtensionAutomation(false, '智慧树课程问答');
	refreshZhsQaPanel();
	$message.warn({ content: '已停止自动回答', duration: 3 });
}

function skipZhsQaQuestion(qid: string, reason: string) {
	const session = updateZhsQaSession((s) => {
		s.skipped++;
		if (!s.visited.includes(qid)) s.visited.push(qid);
		s.current = null;
		s.status = `${reason}（第 ${s.doneCount + 1}/${s.maxCount} 题）`;
	});
	refreshZhsQaPanel();
	$console.info(`[课程问答] ${reason}：${qid}`);
	$message.info({ content: reason, duration: 2 });
	return session;
}

async function backZhsQaHome() {
	if (zhsQaRoute().kind !== 'detail') return;
	const session = readZhsQaSession();
	const homeHash = (session && session.homeHash) || zhsQaHomeHashFromDetail();
	if (!homeHash) return;
	if (location.hash === homeHash) {
		void runZhsQaHomeFlow();
	} else {
		location.hash = homeHash;
	}
}

/** 切换问题列表 tab 并等待该列表加载完成 */
async function zhsQaSwitchToTab(targetIndex: number): Promise<any> {
	const before = findZhsQaListVm();
	if (!before) return undefined;
	const total = zhsQaTabCount(before);
	const idx = Math.min(Math.max(0, Math.floor(targetIndex)), total - 1);
	try {
		if (zhsQaCurrentTabIndex(before) !== idx) {
			if (typeof before.handleTab === 'function') before.handleTab(idx);
			else {
				const tabs = Array.from(
					document.querySelectorAll<HTMLElement>('.qa-list-container .tab-container .tab-item')
				);
				if (tabs[idx]) trustedClick(tabs[idx]);
			}
		} else if (typeof before.reloadDataList === 'function') {
			before.reloadDataList();
		}
	} catch (e) {}
	await $.sleep(400);
	const vm = await waitFor(
		() => {
			const v = findZhsQaListVm();
			if (!v) return undefined;
			if (zhsQaCurrentTabIndex(v) !== idx) return undefined;
			if (v.loading) return undefined;
			if (Array.isArray(v.questionList) && v.questionList.length > 0) return v;
			if (v.isEmpty === true || v.noMore === true) return v;
			return undefined;
		},
		{ timeout_seconds: 25, check_period_ms: 400 }
	);
	if (vm) await $.sleep(ZHS_QA_TAB_SETTLE_MS);
	return vm;
}

/** 标记当前列表已看完，并切换到下一个还没看完的列表 */
async function zhsQaMarkTabExhaustedAndSwitch(
	vm: any,
	currentTab: number
): Promise<'switched' | 'none' | 'failed'> {
	const total = zhsQaTabCount(vm);
	const cur = Math.max(0, Math.min(total - 1, currentTab));
	const curName = zhsQaTabName(vm, cur);
	let nextIdx = -1;
	updateZhsQaSession((s) => {
		if (!s.exhaustedTabs.includes(cur)) s.exhaustedTabs.push(cur);
		for (let off = 1; off <= total; off++) {
			const idx = (cur + off) % total;
			if (!s.exhaustedTabs.includes(idx)) {
				nextIdx = idx;
				break;
			}
		}
		if (nextIdx >= 0) {
			s.tabIndex = nextIdx;
			s.status = `「${curName}」列表已看完，正在切换到「${zhsQaTabName(vm, nextIdx)}」列表…`;
		} else {
			s.status = `所有问题列表都已看完（已答 ${s.doneCount} 题，跳过 ${s.skipped} 题）`;
		}
	});
	refreshZhsQaPanel();
	if (nextIdx < 0) return 'none';
	$console.info(`[课程问答] 切换问题列表：${curName} → ${zhsQaTabName(vm, nextIdx)}`);
	const switched = await zhsQaSwitchToTab(nextIdx);
	return switched ? 'switched' : 'failed';
}

/** 列表页：挑一道没处理过的问题，切到详情页 */
async function runZhsQaHomeFlow() {
	if (zhsQaRoute().kind !== 'home') return;
	const initial = readZhsQaSession();
	if (!initial || !initial.active) {
		refreshZhsQaPanel();
		return;
	}
	if (initial.doneCount >= initial.maxCount) {
		finishZhsQaSession(`已达到回答上限（${initial.doneCount}/${initial.maxCount} 题），自动回答结束`);
		return;
	}
	if (zhsQaListRunning) return;
	zhsQaListRunning = true;
	let loadMoreAttempts = 0;
	let listReloadAttempts = 0;
	try {
		while (true) {
			const session = readZhsQaSession();
			if (!session || !session.active) return;
			if (session.doneCount >= session.maxCount) {
				finishZhsQaSession(`已达到回答上限（${session.doneCount}/${session.maxCount} 题），自动回答结束`);
				return;
			}
			const vm = await waitFor(
				() => {
					const v = findZhsQaListVm();
					if (!v) return undefined;
					if (v.loading) return undefined;
					if (Array.isArray(v.questionList) && v.questionList.length > 0) return v;
					if (v.isEmpty === true || v.noMore === true) return v;
					return undefined;
				},
				{ timeout_seconds: 30, check_period_ms: 400 }
			);
			if (!vm) {
				finishZhsQaSession('问题列表加载超时，已停止自动回答');
				return;
			}
			if (zhsQaRoute().kind !== 'home') return;
			const totalTabs = zhsQaTabCount(vm);
			const currentTab = Math.min(totalTabs - 1, zhsQaCurrentTabIndex(vm));
			const desiredTab = Math.min(totalTabs - 1, Math.max(0, session.tabIndex));
			if (currentTab !== desiredTab) {
				// 从详情返回列表后页面默认回到「热门」，自动切回会话正在处理的列表
				updateZhsQaSession((s) => {
					s.status = `正在切换到「${zhsQaTabName(vm, desiredTab)}」列表…`;
				});
				refreshZhsQaPanel();
				const switched = await zhsQaSwitchToTab(desiredTab);
				if (!switched) {
					finishZhsQaSession('切换问题列表超时，已停止自动回答');
					return;
				}
				loadMoreAttempts = 0;
				listReloadAttempts = 0;
				continue;
			}
			// 列表刚渲染出来再缓一下，避免页面还没完成渲染就点进题目
			await $.sleep(500);
			const list: any[] = Array.isArray(vm.questionList) ? vm.questionList : [];
			if (list.length === 0) {
				// 从详情页返回列表页时，页面自身可能停在「空列表 + 没有更多了」的异常状态，
				// 主动调用列表组件的刷新方法重新拉取一次，而不是直接判定没有可回答的问题。
				if (listReloadAttempts < 2 && typeof vm.reloadDataList === 'function') {
					listReloadAttempts++;
					updateZhsQaSession((s) => {
						s.status = `「${zhsQaTabName(vm, currentTab)}」列表为空，正在刷新问题列表…`;
					});
					refreshZhsQaPanel();
					try {
						vm.reloadDataList();
					} catch (e) {}
					await waitFor(
						() => {
							const v = findZhsQaListVm();
							if (!v) return undefined;
							if (v.loading) return undefined;
							if (Array.isArray(v.questionList) && v.questionList.length > 0) return v;
							if (v.isEmpty === true || v.noMore === true) return true;
							return undefined;
						},
						{ timeout_seconds: 15, check_period_ms: 400 }
					);
					await $.sleep(ZHS_QA_PAGE_SETTLE_MS);
					continue;
				}
				const switched = await zhsQaMarkTabExhaustedAndSwitch(vm, currentTab);
				if (switched === 'switched') {
					loadMoreAttempts = 0;
					listReloadAttempts = 0;
					continue;
				}
				if (switched === 'failed') {
					finishZhsQaSession('切换问题列表超时，已停止自动回答');
					return;
				}
				finishZhsQaSession(
					`所有问题列表都已看完（已答 ${session.doneCount} 题，跳过 ${session.skipped} 题）`
				);
				return;
			}
			const target = list.find(
				(q) => q && q.questionId != null && !session.visited.includes(String(q.questionId))
			);
			if (!target) {
				if (vm.noMore === true) {
					const switched = await zhsQaMarkTabExhaustedAndSwitch(vm, currentTab);
					if (switched === 'switched') {
						loadMoreAttempts = 0;
						listReloadAttempts = 0;
						continue;
					}
					if (switched === 'failed') {
						finishZhsQaSession('切换问题列表超时，已停止自动回答');
						return;
					}
					finishZhsQaSession(
						`所有问题列表都已看完（已答 ${session.doneCount} 题，跳过 ${session.skipped} 题）`
					);
					return;
				}
				if (vm.loading) {
					await $.sleep(1000);
					continue;
				}
				if (loadMoreAttempts >= 5) {
					const switched = await zhsQaMarkTabExhaustedAndSwitch(vm, currentTab);
					if (switched === 'switched') {
						loadMoreAttempts = 0;
						listReloadAttempts = 0;
						continue;
					}
					if (switched === 'failed') {
						finishZhsQaSession('切换问题列表超时，已停止自动回答');
						return;
					}
					finishZhsQaSession('没有找到更多可回答的问题（加载更多失败），已停止');
					return;
				}
				loadMoreAttempts++;
				const before = list.length;
				updateZhsQaSession((s) => {
					s.status = `当前列表已处理完，正在加载更多问题…`;
				});
				refreshZhsQaPanel();
				try {
					await vm.getQaList();
				} catch (e) {}
				await waitFor(
					() => {
						const v = findZhsQaListVm();
						if (!v) return undefined;
						if (v.loading) return undefined;
						if (Array.isArray(v.questionList) && v.questionList.length > before) return true;
						if (v.noMore === true) return true;
						return undefined;
					},
					{ timeout_seconds: 15, check_period_ms: 400 }
				);
				await $.sleep(ZHS_QA_PAGE_SETTLE_MS);
				continue;
			}
			const qid = String(target.questionId);
			const title = String(target.content || '').trim() || '问题 ' + qid;
			const courseId = String(vm.courseId || '');
			const recruitId = String(vm.recruitId || '');
			const role = String(vm.role || '');
			if (!courseId) {
				finishZhsQaSession('无法获取课程信息，已停止自动回答');
				return;
			}
			updateZhsQaSession((s) => {
				s.current = { qid, title };
				s.status = `正在打开第 ${s.doneCount + 1}/${s.maxCount} 题：${zhsQaShortTitle(title)}`;
				if (!s.homeHash) s.homeHash = location.hash;
			});
			refreshZhsQaPanel();
			await $.sleep(ZHS_QA_ACTION_SETTLE_MS);
			// 同标签页内 SPA 跳转，避免 window.open 被弹窗拦截
			location.hash =
				'#/web/questionDetail/' +
				courseId +
				'/' +
				qid +
				'?recruitId=' +
				encodeURIComponent(recruitId) +
				'&role=' +
				encodeURIComponent(role);
			return;
		}
	} finally {
		zhsQaListRunning = false;
	}
}

function zhsQaCaptchaVisible(): boolean {
	const selectors = [
		'#captchaYidunTest iframe',
		'#captchaYidunTest .yidun_popup',
		'.yidun_popup',
		'.yidun_modal',
		'.yidun_panel',
		'.yidun_intellisense'
	];
	for (const sel of selectors) {
		for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
			const rect = el.getBoundingClientRect();
			if (rect.width > 30 && rect.height > 30) return true;
		}
	}
	return false;
}

/** 打开回答框 -> 填写回答 -> 点击「立即发布」并等待结果 */
async function submitZhsQaAnswer(
	vm: any,
	answer: string,
	qid: string
): Promise<{ ok: boolean; fatal?: boolean; message?: string }> {
	const isSameDetail = () => {
		const r = zhsQaRoute();
		return r.kind === 'detail' && r.qid === qid;
	};
	const waitDialog = () =>
		waitFor(
			() => {
				const dlg = document.querySelector<HTMLElement>('.dialog-question');
				const ta = document.querySelector<HTMLTextAreaElement>('.dialog-question textarea');
				if (!dlg || !ta) return undefined;
				if (getComputedStyle(dlg).display === 'none') return undefined;
				return ta;
			},
			{ timeout_seconds: 5, check_period_ms: 200 }
		);
	// 0. 等页面上的「我来回答」按钮/禁言状态渲染出来，避免页面还没加载完就点
	await waitFor(
		() => {
			if (document.querySelector('.my-answer-btn')) return true;
			const v = findZhsQaDetailVm();
			if (v && (v.myAnswerBtnShow === false || v.bannedoVisible)) return true;
			return undefined;
		},
		{ timeout_seconds: 8, check_period_ms: 250 }
	);
	// 1. 打开回答对话框（点「我来回答」按钮；被禁言/异常时平台会拦截）
	const openBtn = document.querySelector<HTMLElement>('.my-answer-btn');
	if (openBtn) trustedClick(openBtn);
	else if (vm.answerPopShow) vm.answerPopShow();
	let ta = await waitDialog();
	if (ta) await $.sleep(350);
	if (!ta && vm.bannedoVisible) {
		return { ok: false, fatal: true, message: '账号当前被限制回答（禁言），已停止自动回答' };
	}
	if (!ta) {
		try {
			vm.answerPopShow && vm.answerPopShow();
		} catch (e) {}
		ta = await waitDialog();
	}
	if (!ta) return { ok: false, message: '未能打开回答对话框' };

	// 2. 填写回答：原生 setter + input 事件，确保 Vue 双向绑定与字数统计生效
	const content = answer.replace(/\r\n/g, '\n');
	ta.focus();
	setNativeValue(ta, content);
	await $.sleep(450);
	let qd = findZhsQaDialogVm();
	if (!qd) return { ok: false, message: '未找到回答对话框组件' };
	if (String(qd.inputContent || '').trim() !== content.trim()) {
		try {
			qd.inputContent = content;
			qd.applyInpt && qd.applyInpt();
		} catch (e) {}
		await $.sleep(500);
	}
	if (String(qd.inputContent || '').trim() !== content.trim()) {
		return { ok: false, message: '回答内容写入失败' };
	}
	if (!qd.showSet) {
		await waitFor(() => qd.showSet === true, { timeout_seconds: 3, check_period_ms: 150 });
	}
	const publishBtn = document.querySelector<HTMLElement>('.dialog-question .up-btn.set-btn');
	if (!publishBtn) return { ok: false, message: '未找到「立即发布」按钮' };

	// 3. 发布并等待结果（常规 90 秒；若出现安全验证则延长到 5 分钟等待手动完成）
	let clickedAt = Date.now();
	let lastClickAt = clickedAt;
	let clickedAgain = false;
	let captchaTipShown = false;
	let captchaSince = 0;
	let deadline = clickedAt + 90 * 1000;
	trustedClick(publishBtn);
	while (Date.now() < deadline) {
		await $.sleep(500);
		if (!isSameDetail()) return { ok: false, message: '已离开当前问题页' };
		const curQd = findZhsQaDialogVm();
		const curVm = findZhsQaDetailVm();
		if (!curQd) return { ok: false, message: '回答对话框组件丢失' };
		if (curQd.abnormalStatus === true) {
			return { ok: false, fatal: true, message: '发布被平台拦截（操作异常），已停止自动回答' };
		}
		const dlgEl = document.querySelector<HTMLElement>('.dialog-question');
		const dialogClosed =
			curQd.dialogShow === false || !dlgEl || getComputedStyle(dlgEl).display === 'none';
		if (dialogClosed) {
			// 发布成功后页面会刷新「是否已回答」和回答列表
			const confirmed = await waitFor(
				() => {
					const v = findZhsQaDetailVm();
					if (!v) return undefined;
					if (zhsQaIsAnswered(v)) return true;
					if (
						Array.isArray(v.replyList) &&
						v.replyList.some((x: any) => x && x.isMyAnswer && zhsQaContentMatch(x.answerContent, content))
					) {
						return true;
					}
					return undefined;
				},
				{ timeout_seconds: 12, check_period_ms: 400 }
			);
			if (confirmed) return { ok: true };
			try {
				curVm && curVm.getQuestionInfo && curVm.getQuestionInfo();
				curVm && curVm.getAnswerInInfoOrderByTime && curVm.getAnswerInInfoOrderByTime(1, 1);
			} catch (e) {}
			const confirmedAgain = await waitFor(
				() => {
					const v = findZhsQaDetailVm();
					if (!v) return undefined;
					if (zhsQaIsAnswered(v)) return true;
					if (
						Array.isArray(v.replyList) &&
						v.replyList.some((x: any) => x && x.isMyAnswer && zhsQaContentMatch(x.answerContent, content))
					) {
						return true;
					}
					return undefined;
				},
				{ timeout_seconds: 8, check_period_ms: 400 }
			);
			return confirmedAgain ? { ok: true } : { ok: false, message: '回答发布后未确认成功' };
		}
		if (zhsQaCaptchaVisible()) {
			if (!captchaTipShown) {
				captchaTipShown = true;
				captchaSince = Date.now();
				deadline = Math.max(deadline, captchaSince + 5 * 60 * 1000);
				$message.warn({
					content: '出现安全验证，请手动完成验证，验证通过后脚本会自动继续',
					duration: 0
				});
				updateZhsQaSession((s) => {
					s.status = '等待手动完成安全验证…';
				});
				refreshZhsQaPanel();
			}
			if (Date.now() - captchaSince > 5 * 60 * 1000) {
				return { ok: false, fatal: true, message: '安全验证超时，已停止自动回答' };
			}
			continue;
		}
		// 请求已结束（repetitionFlag 恢复）但对话框还开着：大概率发布失败，再试一次
		if (
			curQd.repetitionFlag === true &&
			Date.now() - lastClickAt > 4000 &&
			!captchaTipShown &&
			!curQd.yuDuninstance
		) {
			if (clickedAgain) {
				return { ok: false, message: '发布失败（重试后仍未成功）' };
			}
			clickedAgain = true;
			const btn2 = document.querySelector<HTMLElement>('.dialog-question .up-btn.set-btn');
			if (btn2) {
				trustedClick(btn2);
				lastClickAt = Date.now();
			}
		}
	}
	return { ok: false, message: captchaTipShown ? '安全验证超时，已停止自动回答' : '发布请求超时' };
}

/** 给自己的回答点个赞（回答发布成功后调用） */
async function likeZhsQaMyAnswer(answer: string): Promise<boolean> {
	const found = await waitFor(
		() => {
			const v = findZhsQaDetailVm();
			if (!v || !Array.isArray(v.replyList)) return undefined;
			let idx = v.replyList.findIndex(
				(x: any) => x && x.isMyAnswer && zhsQaContentMatch(x.answerContent, answer)
			);
			if (idx < 0) idx = v.replyList.findIndex((x: any) => x && x.isMyAnswer);
			if (idx < 0) return undefined;
			return { idx, item: v.replyList[idx] };
		},
		{ timeout_seconds: 12, check_period_ms: 400 }
	);
	if (!found) return false;
	if (found.item.isLike === true) return true;
	if (found.item.answerContentShowStatus !== 1) return false;
	const answerId = found.item.id;
	for (let attempt = 0; attempt < 3; attempt++) {
		const v = findZhsQaDetailVm();
		if (!v || !Array.isArray(v.replyList)) return false;
		const item =
			v.replyList.find((x: any) => x && x.id === answerId) ||
			v.replyList[found.idx] ||
			v.replyList.find((x: any) => x && x.isMyAnswer);
		if (!item) return false;
		if (item.isLike === true) return true;
		const rows = Array.from(document.querySelectorAll<HTMLElement>('.answer-list li.answer-li'));
		const rowText = (el?: HTMLElement) =>
			(el?.querySelector('.answer-content')?.textContent || '').replace(/\s+/g, '');
		let row: HTMLElement | undefined = rows[found.idx];
		if (!row || !zhsQaContentMatch(rowText(row), answer, true)) {
			row = rows.find((r) => zhsQaContentMatch(rowText(r), answer, true)) || row;
		}
		const likeBtn = row?.querySelector<HTMLElement>('.give-like');
		if (!likeBtn) {
			await $.sleep(800);
			continue;
		}
		if (likeBtn.classList.contains('active')) {
			item.isLike = true;
			return true;
		}
		trustedClick(likeBtn);
		const ok = await waitFor(
			() => {
				const v2 = findZhsQaDetailVm();
				if (v2 && Array.isArray(v2.replyList)) {
					const it =
						v2.replyList.find((x: any) => x && x.id === answerId) || v2.replyList[found.idx];
					if (it && it.isLike === true) return true;
				}
				const curRows = Array.from(
					document.querySelectorAll<HTMLElement>('.answer-list li.answer-li')
				);
				let curRow = curRows[found.idx];
				if (!curRow || !zhsQaContentMatch(rowText(curRow), answer, true)) {
					curRow = curRows.find((r) => zhsQaContentMatch(rowText(r), answer, true)) || curRow;
				}
				const btn = curRow?.querySelector<HTMLElement>('.give-like');
				return btn && btn.classList.contains('active') ? true : undefined;
			},
			{ timeout_seconds: 4, check_period_ms: 300 }
		);
		if (ok) return true;
	}
	return false;
}

/** 问题详情页：判断是否已回答 -> 生成回答 -> 发布 -> 点赞 -> 回列表页 */
async function runZhsQaDetailFlow() {
	const route = zhsQaRoute();
	if (route.kind !== 'detail') return;
	const session = readZhsQaSession();
	if (!session || !session.active) {
		refreshZhsQaPanel();
		return;
	}
	if (!session.current || session.current.qid !== route.qid) return;
	if (session.doneCount >= session.maxCount) {
		finishZhsQaSession(`已达到回答上限（${session.doneCount}/${session.maxCount} 题），自动回答结束`);
		return;
	}
	if (zhsQaDetailRunning) return;
	zhsQaDetailRunning = true;
	const qid = route.qid;
	try {
		const vm = await waitFor(
			() => {
				const v = findZhsQaDetailVm();
				if (!v || !v.questionInfo || !Object.keys(v.questionInfo).length) return undefined;
				if (v.qid && String(v.qid) !== String(qid)) return undefined;
				if (v.loading === true) return undefined;
				return v;
			},
			{ timeout_seconds: 30, check_period_ms: 400 }
		);
		if (!vm) throw new Error('问题详情加载超时');
		if (zhsQaRoute().kind !== 'detail' || zhsQaRoute().qid !== qid) return;
		// 详情组件出现后再等页面内容渲染稳定
		await $.sleep(ZHS_QA_PAGE_SETTLE_MS);
		if (zhsQaRoute().kind !== 'detail' || zhsQaRoute().qid !== qid) return;
		const qi = vm.questionInfo || {};
		const title = String(qi.content || session.current.title || '').trim();

		// 1. 已经回答过 / 自己的提问 / 当前不可回答 → 跳过
		if (zhsQaIsAnswered(vm)) {
			skipZhsQaQuestion(qid, '自己已回答过，跳过');
			await backZhsQaHome();
			return;
		}
		if (vm.questionDetail && vm.questionDetail.isMyQuestion) {
			skipZhsQaQuestion(qid, '自己的提问，跳过');
			await backZhsQaHome();
			return;
		}
		if (vm.myAnswerBtnShow === false) {
			skipZhsQaQuestion(qid, '当前状态不可回答，跳过');
			await backZhsQaHome();
			return;
		}

		// 2. 生成回答（≤400字）
		updateZhsQaSession((s) => {
			s.status = `正在生成回答（第 ${s.doneCount + 1}/${s.maxCount} 题）：${zhsQaShortTitle(title)}`;
		});
		refreshZhsQaPanel();
		const images = collectZhsQaQuestionImages(vm);
		let answer = '';
		let answerErr = '';
		try {
			answer = await requestZhsQaAnswer({
				title,
				courseName: qi.courseName,
				chapterName: qi.chapterName,
				images
			});
		} catch (e: any) {
			answerErr = (e && e.message) || String(e);
		}
		const afterAi = readZhsQaSession();
		if (!afterAi || !afterAi.active) return;
		if (zhsQaRoute().kind !== 'detail' || zhsQaRoute().qid !== qid) return;
		if (!answer || answer.trim().length < 4) {
			const s = readZhsQaSession();
			if (!s) return;
			s.failed++;
			if (!s.visited.includes(qid)) s.visited.push(qid);
			s.current = null;
			s.status = `生成回答失败，跳过：${zhsQaShortTitle(title)}${
				answerErr ? '（' + answerErr.slice(0, 40) + '）' : ''
			}`;
			saveZhsQaSession(s);
			refreshZhsQaPanel();
			$console.warn('[课程问答] AI 未返回有效回答：' + answerErr);
			$message.warn({ content: `AI 未返回有效回答，已跳过：${zhsQaShortTitle(title)}`, duration: 4 });
			await backZhsQaHome();
			return;
		}
		$console.info('[课程问答] AI 回答：' + answer);

		// 3. 发布回答
		updateZhsQaSession((s) => {
			s.status = `正在发布回答（第 ${s.doneCount + 1}/${s.maxCount} 题）：${zhsQaShortTitle(title)}`;
		});
		refreshZhsQaPanel();
		const submitResult = await submitZhsQaAnswer(vm, answer, qid);
		if (!submitResult.ok) {
			const s = readZhsQaSession();
			if (!s) return;
			if (submitResult.fatal) {
				s.failed++;
				if (!s.visited.includes(qid)) s.visited.push(qid);
				s.active = false;
				s.current = null;
				s.status = submitResult.message || '发布失败，已停止自动回答';
				saveZhsQaSession(s);
				setExtensionAutomation(false, '智慧树课程问答');
				refreshZhsQaPanel();
				$message.error({ content: submitResult.message || '发布失败，已停止自动回答', duration: 0 });
				await backZhsQaHome();
				return;
			}
			s.failed++;
			if (!s.visited.includes(qid)) s.visited.push(qid);
			s.current = null;
			s.status = `发布失败，跳过：${zhsQaShortTitle(title)}${
				submitResult.message ? '（' + submitResult.message.slice(0, 30) + '）' : ''
			}`;
			saveZhsQaSession(s);
			refreshZhsQaPanel();
			$console.warn('[课程问答] 发布失败：' + (submitResult.message || ''));
			$message.warn({ content: `发布失败，已跳过：${zhsQaShortTitle(title)}`, duration: 4 });
			await backZhsQaHome();
			return;
		}

		// 4. 记录成功
		const s = readZhsQaSession();
		if (!s) return;
		s.doneCount++;
		if (!s.visited.includes(qid)) s.visited.push(qid);
		s.current = null;
		s.status = `已回答 ${s.doneCount}/${s.maxCount} 题：${zhsQaShortTitle(title)}`;
		saveZhsQaSession(s);
		refreshZhsQaPanel();
		$console.log(`[课程问答] 已发布回答（${s.doneCount}/${s.maxCount}）：${zhsQaShortTitle(title)}`);
		$message.success({ content: `已发布回答（${s.doneCount}/${s.maxCount}）`, duration: 3 });

		// 5. 给自己点赞
		if (s.likeSelf) {
			// 发布成功后回答列表是异步刷新的，稍等一下再点赞
			await $.sleep(1000);
			updateZhsQaSession((x) => {
				x.status = `正在给自己的回答点赞：${zhsQaShortTitle(title)}`;
			});
			refreshZhsQaPanel();
			const liked = await likeZhsQaMyAnswer(answer);
			if (liked) {
				$console.info('[课程问答] 已给自己的回答点赞');
			} else {
				$console.warn('[课程问答] 给自己的回答点赞失败');
				$message.warn({ content: '回答已发布，但自动点赞失败，请手动点赞', duration: 5 });
			}
		}

		const after = readZhsQaSession();
		if (after && after.active && after.doneCount >= after.maxCount) {
			finishZhsQaSession(`已达到回答上限（${after.doneCount}/${after.maxCount} 题），自动回答结束`);
		} else if (after && after.active) {
			updateZhsQaSession((x) => {
				x.status = `已完成 ${after.doneCount}/${after.maxCount} 题，准备下一题…`;
			});
		}
		refreshZhsQaPanel();
		await $.sleep(1200);
		await backZhsQaHome();
	} catch (e: any) {
		const message = (e && e.message) || String(e);
		const s = readZhsQaSession();
		if (s) {
			s.failed++;
			if (!s.visited.includes(qid)) s.visited.push(qid);
			s.current = null;
			s.status = `处理失败，已跳过：${message.slice(0, 50)}`;
			saveZhsQaSession(s);
		}
		$console.error('[课程问答] 处理失败：' + message);
		$message.error({ content: '处理失败，已跳过当前问题：' + message.slice(0, 50), duration: 5 });
		refreshZhsQaPanel();
		await backZhsQaHome();
	} finally {
		zhsQaDetailRunning = false;
	}
}

function handleZhsQaRoute() {
	refreshZhsQaPanel();
	const route = zhsQaRoute();
	if (route.kind === 'detail') {
		void runZhsQaDetailFlow();
	} else if (route.kind === 'home') {
		void runZhsQaHomeFlow();
	}
}

/** 工程导出 */
export const ZHSProject = Project.create({
	name: '知到智慧树',
	domains: [
		'zhihuishu.com',
		// 2025下半学期新系统: AI智慧课程
		'hike-teaching-center.polymas.com',
		'polymas.com'
	],
	scripts: {
		guide: new Script({
			name: '使用提示',
			matches: [
				['学习首页', 'https://onlineweb.zhihuishu.com/onlinestuh5'],
				['首页', 'https://www.zhihuishu.com/']
			],
			namespace: 'zhs.guide',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'请手动进入视频、作业、考试页面，脚本会自动运行。',
						'兴趣课会自动下一个，所以不提供脚本。'
					]).outerHTML
				}
			},
			oncomplete() {
				// 置顶
				CommonProject.scripts.render.methods.pin(this);
			}
		}),
		'gxk-study': new Script({
			name: '共享课-学习脚本',
			matches: [
				['共享课学习页面', 'studyvideoh5.zhihuishu.com'],
				['新共享课学习页面', 'studyplush5.zhihuishu.com'],
				['新版AI课页面', 'fusioncourseh5.zhihuishu.com/stuStudy'],
				['2025-9月新智慧共享课学习页面', 'studywisdomh5.zhihuishu.com/study/index']
			],
			namespace: 'zhs.gxk.study',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'章节测试请大家观看完视频后手动打开。',
						[
							'请大家仔细打开视频上方的”学前必读“，查看成绩分布。',
							'如果 “平时成绩-学习习惯成绩” 占比多的话，就需要规律学习。',
							'每天定时半小时可获得一分习惯分。',
							'如果不想要习惯分可忽略。'
						],
						'请使用时关闭卡巴斯基软件，否则会被检测出异常脚本。',
						'不要最小化浏览器，可能导致脚本暂停。',
						'运行中请将浏览器缩放调整至适合的大小，避免元素遮挡，无法点击',
						'例如：调整缩放到 50%，然后刷新页面即可'
					]).outerHTML
				},
				/** 学习记录 []  */
				studyRecord: {
					defaultValue: [] as {
						/** 学习日期 */
						date: number;
						courses: {
							/** 课程名 */
							name: string;
							/** 学习时间 */
							time: number;
						}[];
					}[],
					extra: {
						appConfigSync: false
					}
				},
				stopTimeMinutes: {
					label: '定时停止（分钟）',
					attrs: {
						type: 'number',
						min: 0,
						step: 1,
						title: '0 表示关闭；例如 30 = 30 分钟，90 = 1 小时 30 分钟；进入学习页面后开始计时',
						placeholder: '0 表示关闭，例如 30 = 30 分钟'
					},
					defaultValue: 0
				},
				restudy: restudy,
				reloadWhenError: {
					label: '黑屏自动刷新',
					attrs: { title: '视频黑屏或者检测不到视频时自动刷新页面', type: 'checkbox' },
					defaultValue: true
				},
				volume: volume,
				definition: definition,
				playbackRate: {
					label: '视频倍速',
					tag: 'select',
					attrs: { title: '目前智慧树倍速最高只能1.5x，超出有封号风险' },
					defaultValue: 1,
					options: [
						['1', '1 x'],
						['1.25', '1.25 x'],
						['1.5', '1.5 x']
					]
				},
				videoQuizStrategy: {
					label: '视频内题目',
					tag: 'select',
					defaultValue: 'random' as VideoQuizStrategy,
					options: [
						['ai', 'AI题库答题', '连接题库（含AI答题）自动选择答案，题库未配置或未匹配时随机作答'],
						['random', '随机答题']
					],
					attrs: {
						title:
							'视频播放过程中弹出的测验题。选择 AI题库答题 后会自动连接题库选择答案（需先在 通用-全局设置 中配置题库或 AI 答题），题库搜不到时回退为随机作答。'
					}
				}
			},
			methods() {
				return {
					/**
					 * 增加学习时间
					 * @param courseName 课程名
					 * @param val 增加的时间
					 */
					increaseStudyTime: (courseName: string, val: number) => {
						const records = this.cfg.studyRecord;
						// 查找是否存在今天的记录
						const record = records.find(
							(r) => new Date(r.date).toLocaleDateString() === new Date().toLocaleDateString()
						);
						let courses: {
							name: string;
							time: number;
						}[] = [];
						if (record) {
							courses = record.courses;
						} else {
							records.push({ date: Date.now(), courses: courses });
						}

						// 查找是否存在课程记录
						const course = courses.find((c) => c.name === courseName);
						if (course) {
							// 存在则累加时间
							course.time = course.time + val;
							// 历史遗留问题，之前的倍速没有转换为数字，导致可能显示为字符串
							if (typeof course.time === 'string') {
								course.time = parseFloat(course.time);
							}
						} else {
							// 不存在则新建
							courses.push({ name: courseName, time: 0 });
						}

						this.cfg.studyRecord = records;
					}
				};
			},
			onrender({ panel }) {
				panel.body.replaceChildren(
					h('hr'),
					$ui.button('检测是否需要规律学习', {}, (btn) => {
						btn.style.marginRight = '12px';
						btn.onclick = () => {
							const href = document.querySelector('[href*=stuLearnReportNew]')?.getAttribute('href') || '';
							if (href) {
								$modal.alert({
									title: '规律学习检测',
									content: `自动检测功能已失效，<a href="${href}"> -> 点击此处 <- </a> 前往成绩分析页面，点击 <b>“学习习惯”</b> 即可查看习惯分详情。`
								});
							} else {
								$modal.alert({
									title: '提示',
									content: '自动检测功能已失效，请自行前往成绩分析页面，点击学习习惯即可查看习惯分详情。'
								});
							}
						};
					}),
					$ui.button('查看学习记录', {}, (btn) => {
						btn.onclick = () => {
							$modal.alert({
								title: '学习记录',
								content: $ui.notes(
									this.cfg.studyRecord.map((r) => {
										const date = new Date(r.date);
										return [
											`${date.getFullYear()}-${(date.getMonth() + 1).toString().padStart(2, '0')}-${date
												.getDate()
												.toString()
												.padStart(2, '0')}`,
											$ui.notes(r.courses.map((course) => `${course.name} - ${optimizeSecond(course.time)}`))
										];
									})
								)
							});
						};
					})
				);
			},
			onactive() {
				if (this.cfg.playbackRate) {
					// 转换为数字
					this.cfg.playbackRate = parseFloat(this.cfg.playbackRate.toString());
				}
			},
			async oncomplete() {
				// 置顶当前脚本
				CommonProject.scripts.render.methods.pin(this);

				const type = location.href.includes('fusioncourseh5')
					? 'AI课程'
					: location.href.includes('studyplush5')
					? '新共享课'
					: location.href.includes('studywisdomh5')
					? '新智慧共享课'
					: '共享课';

				const ProcessorConstructor = location.href.includes('fusioncourseh5')
					? FusionCourseH5
					: location.href.includes('studyplush5') || location.href.includes('studywisdomh5')
					? StudyPlusH5
					: StudyVideoH5;

				const processor = new ProcessorConstructor();
				// 注入视频内题目作答策略
				processor.quizStrategy = (this.cfg.videoQuizStrategy as VideoQuizStrategy) || 'random';
				// 策略改动立即生效：此前只在 oncomplete 读一次，改完配置必须停脚本再运行才生效
				this.onConfigChange('videoQuizStrategy', (curr) => {
					processor.quizStrategy = (curr as VideoQuizStrategy) || 'random';
					$console.log(`视频内题目策略已切换：${processor.quizStrategy === 'ai' ? 'AI题库答题' : '随机答题'}`);
				});

				// 10秒后还没加载出来，则结束
				setTimeout(() => {
					if (processor.hasJob() === false) {
						finishAlert();
					}
				}, 10 * 1000);

				const waitForVideoJob = () => {
					return new Promise<void>((resolve, reject) => {
						if (processor.hasJob()) {
							resolve();
						} else {
							setTimeout(() => {
								resolve(waitForVideoJob());
							}, 200);
						}
					});
				};

				await waitForVideoJob();

				// 初始化处理器
				await processor.init();

				// 监听定时停止（分钟）
				this.onConfigChange('stopTimeMinutes', (minutes) => {
					const value = parseFloat(String(minutes));
					if (!isFinite(value) || value <= 0) {
						$message.info({ content: '定时停止已关闭' });
						applyAutoStop(0);
					} else {
						applyAutoStop(value);
					}
				});

				// 监听音量
				this.onConfigChange('volume', (curr) => {
					state.study.currentMedia && (state.study.currentMedia.volume = curr);
				});

				// 监听速度
				this.onConfigChange('playbackRate', (curr) => {
					if (typeof curr === 'string') {
						this.cfg.playbackRate = parseFloat(curr);
					}
					processor.switchPlaybackRate(curr);
				});

				// 监听清晰度
				this.onConfigChange('definition', (curr) => {
					processor.switchLine(curr);
				});

				// 循环记录学习时间
				const recordStudyTimeLoop = () => {
					this.methods.increaseStudyTime(processor.getCourseName(), this.cfg.playbackRate);
					setTimeout(recordStudyTimeLoop, 1000);
				};

				// 检测是否需要学前必读
				closeDialogRead();
				// 循环记录学习时间
				recordStudyTimeLoop();
				// 自动暂停任务：桌面定时任务期间以桌面方案的时间为准，其余时候用自己的配置
				applyAutoStop(this.cfg.stopTimeMinutes);
				clearInterval(state.study.stopRefreshTimer);
				state.study.stopRefreshTimer = setInterval(() => {
					/** 已经暂停过就不再折腾（否则任务结束后会按自己的设置再暂停一次） */
					if (state.study.stop) return;
					/** 与桌面调度节拍一致：方案改动 / 任务开始结束都在 20 秒内跟上 */
					applyAutoStop(this.cfg.stopTimeMinutes);
				}, 20 * 1000);
				// 自动隐藏弹窗
				processor.hideDialog();
				// 自动过弹窗测验
				processor.handleTestDialog(processor.remotePage);

				setInterval(async () => {
					// 删除遮罩层
					$$el('.v-modal,.mask').forEach((modal) => {
						modal.remove();
					});
					// 定时显示进度条，防止消失
					fixProcessBar();
				}, 3000);

				$message.info({ content: '3秒后开始学习', duration: 3 });

				const remotePage = processor.remotePage;

				/**
				 * 判断某一节是不是「当前播放节」
				 *
				 * 老共享课（studyvideoh5）挂在 current_play，AI 课资源卡挂在 activeNode / active，
				 * 而新共享课、新智慧共享课（studyplush5、studywisdomh5）挂的是 current
				 * （见 StudyPlusH5.getNext / WishdomH5.getNext）。
				 *
				 * 这里必须按页面类型取标记：写死 current_play 会让新页面上每一次切节都判成
				 * 「未生效」，白跑一次本地合成点击 —— 新播放页对非 isTrusted 点击有风控，
				 * 会暂停播放、弹警告，3 秒后把整张学习页踢回智慧树首页。
				 */
				const isCurrentJob = (el: HTMLElement) => {
					if (!el) return false;
					if (type === '新共享课' || type === '新智慧共享课') {
						return el.classList.contains('current');
					}
					if (type === 'AI课程') {
						return (
							el.classList.contains('current_play') ||
							el.classList.contains('activeNode') ||
							el.classList.contains('active')
						);
					}
					return el.classList.contains('current_play');
				};

				/**
				 * 用真实鼠标（桌面端 Playwright）按坐标补点一次目标节
				 *
				 * `remotePage.click(element)` 是「滚动 → 等 500ms → 取 rect」的坐标点击，
				 * 章节列表长、平滑滚动没停时取到的坐标已经过期，点出去会落到别的元素上。
				 * 这里自己滚动并立刻取坐标，专门用于远程点击没生效后的补点。
				 *
				 * @returns 是否真的发出了点击；没有真实鼠标通道（纯扩展）时返回 false
				 */
				const realMouseClick = async (target: HTMLElement) => {
					const remote = remotePage as any;
					if (!remote || typeof remote['mouse.click'] !== 'function') return false;
					for (let attempt = 0; attempt < 3; attempt++) {
						// 目标节可能还在收起的章里，收起时 rect 恒为 0，点出去等于点了视口左上角
						$$el('.el-collapse-item__wrap').forEach((el) => ((el as HTMLElement).style.display = ''));
						target.scrollIntoView({ behavior: 'auto', block: 'center' });
						await $.sleep(150);
						const rect = target.getBoundingClientRect();
						if (rect.width && rect.height) {
							await withTimeout(
								remote['mouse.click'](
									Math.round(rect.left + rect.width / 2),
									Math.round(rect.top + rect.height / 2)
								),
								8000,
								'补点切换章节'
							);
							return true;
						}
					}
					return false;
				};

				const study = async (opts: { next: boolean }) => {
					if (state.study.stop === false) {
						// 首次进入/刷新/重启时，章节列表比「已完成」标记先渲染，
						// 立刻算「下一个该学哪节」会把已完成项全当成未完成、选中列表第一个，
						// 于是每次重启都回头重播第一个视频。先等渲染稳定再决定。
						if (!opts.next) await waitJobListSettled();

						let item = processor.getNext({ next: opts.next, restudy: this.cfg.restudy });
						if (item) {
							const msg = '即将学习：' + processor.getChapterName(item);
							$message.info({ content: msg });
							$console.log(msg);
							await $.sleep(3000);
							// 双保险：点击前再复核一次，渲染仍比预期慢时以复核结果为准
							const recheck = processor.getNext({ next: opts.next, restudy: this.cfg.restudy });
							if (recheck && recheck !== item) {
								item = recheck;
								const recheckMsg = '复核后改为：' + processor.getChapterName(item);
								$message.info({ content: recheckMsg });
								$console.log(recheckMsg);
							}
							// 最小化脚本窗口
							$render.moveToEdge();
							// 点击侧边栏任务
							if (remotePage) {
								if (type === '新共享课') {
									await withTimeout(remotePage.click('.title-box'), 6000, '展开章节列表远程点击');
									await $.sleep(200);
								}
								// 已经是目标节就别再点：进入课程时首节通常本来就是当前节，
								// 重复点同一节会重新拉一次视频源，平台也会把它当成异常操作
								if (isCurrentJob(item)) {
									$console.log('当前已在目标章节，跳过切换点击');
								} else {
									// 远程动作必须带超时：页面没被桌面端接管时请求会被挂住或直接拒绝，
									// 没有超时整条学习链就卡在这里，界面一直停在「即将学习」不动
									await withTimeout(remotePage.click(item), 8000, '切换章节远程点击');
									await $.sleep(1000);
									// 两次点击修复黑屏问题
									await withTimeout(remotePage.click(item), 8000, '切换章节远程点击');
									await $.sleep(1000);
									// 远程没点动（页面未接管/被拦）就补一次，否则永远停在当前视频
									if (!isCurrentJob(item)) {
										const clicked = await realMouseClick(item);
										if (!clicked) {
											/**
											 * 没有真实鼠标通道时，老页面可以本地合成点击兜底；
											 * 新共享课页面只认 isTrusted 事件，合成点击会被风控踢回首页，
											 * 宁可停在这一节并提示，也不要把学习页弄没。
											 */
											if (type === '共享课' || type === 'AI课程') {
												$console.warn('远程点击未生效，改用本地点击切换章节');
												await safeClick(item);
											} else {
												$console.warn('远程点击未生效：新共享课页面只认真实鼠标点击，已跳过本地合成点击');
											}
										}
										await $.sleep(1000);
										if (!isCurrentJob(item)) {
											$console.warn('补点后仍未切到目标章节：' + processor.getChapterName(item));
										}
									}
								}
							} else {
								await safeClick(item);
							}

							// 适配AI助教课程PPT跳过
							if (type === 'AI课程' && document.querySelector('.preview-warp .doc-box,.preview-warp .ppt-box')) {
								$message.info({ content: '检测到PPT资源，即将跳过...' });
								await $.sleep(2000);
								study({ next: true });
								return;
							}

							watch(
								processor,
								{
									reloadWhenError: this.cfg.reloadWhenError,
									volume: this.cfg.volume,
									playbackRate: this.cfg.playbackRate,
									definition: this.cfg.definition
								},
								{
									reload() {
										// 旧共享课页面点击右侧栏就能重新加载
										if (type === '共享课') {
											study({ next: false });
										} else {
											location.reload();
										}
									},
									onended({ next }) {
										study({ next });
									}
								}
							);
						} else {
							finishAlert();
						}
					} else {
						const msg = '检测到当前视频全部播放完毕，如果还有未完成的视频请刷新重试，或者打开复习模式。';
						$message.warn({ content: msg });
						CommonProject.scripts.settings.methods.notificationBySetting(msg, {
							duration: 0,
							extraTitle: '知道智慧树学习脚本'
						});
					}
				};
				// 当页面初始化时无需切换下一个视频，直接播放当前的。
				study({ next: false });
			}
		}),
		'gxk-work': new Script({
			name: '共享课-作业考试脚本',
			matches: [
				['共享课作业页面', 'zhihuishu.com/stuExamWeb.html#/webExamList/dohomework'],
				['共享课考试页面', 'zhihuishu.com/stuExamWeb.html#/webExamList/doexamination'],
				['作业考试列表', 'zhihuishu.com/stuExamWeb.html#/webExamList\\?']
			],
			namespace: 'zhs.gxk.work',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'自动答题前请在 “通用-全局设置” 中设置题库配置。',
						'可以搭配 “通用-在线搜题” 一起使用。',
						...gxk_read_notes
					]).outerHTML
				},
				workDelay: {
					label: '作业答题开始时间延迟（秒）',
					defaultValue: 3,
					attrs: { type: 'number', min: 1, step: 1, max: 10 }
				},
				readNotes: {
					defaultValue: false
				}
			},
			methods() {
				/**
				 * 抓试卷接口的响应
				 *
				 * 这里**必须带超时、必须自己兜住异常**：
				 *
				 * `waitForResponse` 是先注册后匹配的，只能抓到注册之后发生的请求。进入作业页时
				 * 试卷数据在 Vue 挂载的瞬间就发出去了，而脚本这边还要先做一次 hhProbe 探测、
				 * 再往桌面端注册监听，晚一步就永远等不到 —— Playwright 默认要等满 30 秒才抛超时。
				 *
				 * 异常冒出去会被 `onactive` 的 `this.methods.work()` 吞掉（没有 await/catch），
				 * 界面没有任何提示，看起来就是「进了作业但脚本不做」。
				 *
				 * 拿不到就返回 null：下游对 workInfo 全是可选链，按页面 DOM 里的题干照样能答。
				 */
				async function getWorkInfo(remotePage: RemotePage) {
					const isExam = location.href.includes('doexamination');
					const url = isExam
						? '/taurusExam/gateway/t/v1/student/doExam'
						: '/studentExam/gateway/t/v1/student/doHomework';

					const waitMs = 20000;
					let timer: ReturnType<typeof setTimeout> | undefined;
					try {
						const response = await Promise.race([
							remotePage.waitForResponse(url),
							new Promise<undefined>((resolve) => {
								timer = setTimeout(() => resolve(undefined), waitMs);
							})
						]);
						if (!response || !response.body) {
							$console.warn(`等待试卷接口超过 ${waitMs}ms 仍未拿到响应，改为按页面内容答题。`);
							return null;
						}
						return JSON.parse(response.body);
					} catch (error: any) {
						$console.warn(
							'读取试卷接口失败，改为按页面内容答题：' + ((error && error.message) || String(error))
						);
						return null;
					} finally {
						if (timer !== undefined) clearTimeout(timer);
					}
				}

				/**
				 * 同一页面只允许跑起一套答题流程
				 *
				 * 作业页加载过程中经常触发 pushState，`onactive` 与 `historychange` 会各调一次 `work()`。
				 * 两套流程并发时：试卷接口的响应只能被一个等待者消费，另一套必然超时；
				 * 更糟的是两个答题器同时操作同一张卷子，答案会互相覆盖。
				 */
				let workRunning = false;
				/** 已经启动过的页面地址，避免同一页被重复接管 */
				let startedUrl = '';

				return {
					getWorkInfo: getWorkInfo,
					work: async () => {
						// 检查是否为软件环境
						const remotePage = await BackgroundProject.scripts.dev.methods.getRemotePlaywrightCurrentPage();
						// 检查是否为软件环境
						if (!remotePage) {
							return $playwright.showError();
						}

						// 等待试卷加载
						const isExam = location.href.includes('doexamination');
						const isWork = location.href.includes('dohomework');

						if (!isExam && !isWork) {
							$message.info({ content: '请手动进入作业/考试，如果未开始答题，请尝试刷新页面。', duration: 0 });

							CommonProject.scripts.render.methods.pin(this);
							return;
						}

						if (workRunning) {
							$console.log('答题流程已在运行，忽略本次重复进入');
							return;
						}
						if (startedUrl && startedUrl === location.href) {
							$console.log('当前作业页已接管过，忽略重复触发');
							return;
						}

						workRunning = true;
						try {
							const workInfo = await getWorkInfo(remotePage);
							if (!workInfo) {
								$message.warn({
									content: '未能读取试卷接口数据，将按页面上的题目继续答题。',
									duration: 5
								});
							}

							// 移动到边缘
							$render.moveToEdge();
							CommonProject.scripts.render.methods.normal();
							// 固定脚本
							CommonProject.scripts.render.methods.pin(this);

							// 阅读须知
							if (this.cfg.readNotes === false) {
								const notes = $ui.notes(gxk_read_notes).outerHTML;
								const start = await new Promise<boolean>((resolve, reject) => {
									$modal.confirm({
										title: isExam ? '脚本考前须知' : '脚本作业须知',
										content: notes,
										confirmButtonText: '我已知晓，开始自动答题',
										cancelButtonText: '取消答题',
										maskCloseable: false,
										onConfirm: () => {
											this.cfg.readNotes = true;
											resolve(true);
										},
										onCancel() {
											resolve(false);
										}
									});
								});
								if (!start) {
									$message.info({ content: '已取消答题，如需答题请刷新页面重新开始。' });
									return;
								}
							}

							// 须知确认通过后才算接管本页：取消答题不占用地址，historychange 还能再进
							startedUrl = location.href;

							setTimeout(() => {
								$message.info({ content: `开始${isExam ? '考试' : '作业'}` });
								commonWork(this, {
									workerProvider: (opts) => gxkWorkAndExam(workInfo, opts),
									start_delay_seconds: this.cfg.workDelay ?? 3
								});
							}, 1000);
						} catch (error: any) {
							/**
							 * 这里必须自己兜住：`onactive` 调用 `work()` 时没有 await/catch，
							 * 异常冒出去只会变成一条没人看的 unhandled rejection，
							 * 界面上什么都不弹 —— 用户看到的就是「进了作业但脚本不做」。
							 */
							const message = (error && error.message) || String(error);
							$console.error('启动答题失败：' + message);
							$message.error({ content: '启动答题失败：' + message, duration: 0 });
						} finally {
							workRunning = false;
						}
					}
				};
			},
			async onactive() {
				/**
				 * 再挂一层 catch：`work()` 内部已经兜了主要异常，但取远程页面这类前置步骤
				 * 仍可能抛错，一旦变成 unhandled rejection，界面不会给任何提示。
				 */
				const run = () => {
					Promise.resolve(this.methods.work()).catch((error: any) => {
						$console.error('作业脚本启动失败：' + ((error && error.message) || String(error)));
					});
				};
				run();
				/**
				 * 当页面从作业考试列表跳转到作业考试页面时，触发的是onhistorychange事件，而不是oncomplete事件。
				 */
				this.on('historychange', () => {
					run();
				});
			}
		}),
		'smart-study': new Script({
			name: '新形态课程-学习脚本',
			matches: [
				['新形态课程学习页面', 'smartcoursestudent.zhihuishu.com/learnPage'],
				['新形态课程新域名学习页面', 'ai-smart-course-student-pro.zhihuishu.com/learnPage'],
				// 掌握度练习的第二层入口：整页跳转过来后旧脚本被销毁，靠这里重新接管去点「去提升」
				['新形态课程-知识点学习报告页', 'ai-smart-course-student-pro.zhihuishu.com/masteryHistory'],
				['新形态课程-知识点学习报告页旧域名', 'smartcoursestudent.zhihuishu.com/masteryHistory'],
				// 提交后平台自己跳到结果页/解析页，同样得靠这里接管收尾
				['新形态课程-知识点练习结果页', 'ai-smart-course-student-pro.zhihuishu.com/point/'],
				['新形态课程-知识点练习结果页旧域名', 'smartcoursestudent.zhihuishu.com/point/'],
				['新形态课程-知识点解析页', 'ai-smart-course-student-pro.zhihuishu.com/examPreview/'],
				['新形态课程-知识点解析页旧域名', 'smartcoursestudent.zhihuishu.com/examPreview/'],
				['新形态课程首页', 'smartcoursestudent.zhihuishu.com/singleCourse'],
				['新形态课程新域名课程首页', 'ai-smart-course-student-pro.zhihuishu.com/singleCourse']
			],
			namespace: 'zhs.smart.study',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'视频看完会自动点「去提升」做掌握度练习，答完自动提交并返回继续学习（可在设置里关闭）。',
						'掌握度练习次数可在设置中限制，避免掌握度未满时反复往返。',
						'不要最小化浏览器/关闭电脑屏幕，可能导致脚本暂停。',
						'任意选择一个章节，脚本会自动往下学“必学”课程。',
						'运行中请将浏览器缩放调整至适合的大小，避免元素遮挡，无法点击',
						'例如：调整缩放到 50%，然后刷新页面即可'
					]).outerHTML
				},
				switchMode: {
					label: '跳转模式',
					tag: 'select',
					defaultValue: 'job' as 'job' | 'all',
					options: [
						['job', '只跳转必学章节', '章节后面有必学，并且必学数量未完成的章节，如果全部完成将停止学习'],
						['all', '顺序跳转']
					]
				},
				restudy: restudy,
				volume: volume,
				definition: definition,
				playbackRate: {
					label: '视频倍速',
					tag: 'select',
					defaultValue: 1,
					attrs: { title: '目前智慧树倍速最高只能1.5x，超出有封号风险' },
					options: [
						['1', '1 x'],
						['1.25', '1.25 x'],
						['1.5', '1.5 x']
					]
				},
				autoImproveMastery: {
					label: '自动提升掌握度',
					attrs: {
						type: 'checkbox',
						title: '视频看完后，若视频下方出现「去提升」按钮，自动进入知识点练习（掌握度）；答完会自动提交并返回继续学习'
					},
					defaultValue: true
				},
				masteryImproveTimes: {
					label: '每节掌握度练习次数',
					defaultValue: 1,
					attrs: {
						type: 'number',
						min: 0,
						step: 1,
						max: 5,
						title: '同一个小节自动进入掌握度练习的最大次数，0 表示不自动进入。掌握度未到 100% 时会反复出现「去提升」，限制次数可避免来回往返'
					}
				},
				retryWhenNotFull: {
					label: '未满分自动重做',
					attrs: {
						type: 'checkbox',
						title: '答题提交后若没有全对：自动点「查看作答记录与解析」进入解析页，把正确答案记进题库缓存，再返回重做这套题。开启后练习次数上限改由下面一项控制'
					},
					defaultValue: true
				},
				retryMaxTimes: {
					label: '未满分重做上限',
					defaultValue: 3,
					attrs: {
						type: 'number',
						min: 1,
						step: 1,
						max: 10,
						title: '同一小节为了刷满掌握度最多自动重做几次（含第一次）。答完仍不满分就会停在这里，不再无限重刷'
					}
				}
			},
			oncomplete() {
				this.methods.start();
			},
			onhistorychange(type, ...args) {
				if (type === 'push') {
					this.methods.start();
				}
			},
			methods() {
				return {
					/**
					 * 知识点学习报告页接管：把页面上的「去提升」点进试卷页。
					 *
					 * 学习页点完「去提升」后落在 `/masteryHistory/...`，这一层才是真正
					 * `location.href` 跳试卷的入口。整页跳转会把学习页那套流程打断，
					 * 所以由本脚本在新页面重新启动后接着推进（SPA 切换时则直接复用前一段轮询）。
					 */
					resumeMasteryReport: async () => {
						if (masteryReportRunning) return;

						// 只接管从学习页「去提升」跳过来的会话；正常浏览报告页不打扰
						const pending = (await $store.getTab(ZHS_MASTERY_RETURN_KEY)) as
							| { url?: string; at?: number }
							| null;
						if (!pending?.url || Date.now() - (pending.at || 0) > 5 * 60 * 1000) return;

						masteryReportRunning = true;
						try {
							CommonProject.scripts.render.methods.pin(this);
							$message.info({ content: '正在打开掌握度练习试卷' });
							const ok = await advanceToPointExam();
							if (!ok) {
								$message.warn({
									content: '未能自动打开试卷，请手动点击页面上的「去提升」',
									duration: 0
								});
								$console.warn('知识点学习报告页未能进入试卷');
							}
						} finally {
							masteryReportRunning = false;
						}
					},
					/**
					 * 知识点练习结果页收尾。
					 *
					 * 提交后平台会立刻整页跳到 `/point/...`，试卷页那套收尾代码当场被销毁，
					 * 所以「回学习页 / 去解析页抄答案重做」都在这里做：
					 * - 全对 → 直接回学习页接着刷课；
					 * - 没全对且开了「未满分自动重做」且没超次数 → 点「查看作答记录与解析」抄答案；
					 * - 其它情况 → 回学习页，避免无限重刷。
					 */
					afterPointExam: async () => {
						if (pointExamRunning) return;

						const back = (await $store.getTab(ZHS_MASTERY_RETURN_KEY)) as
							| { url?: string; at?: number }
							| null;
						// 不是从学习页「去提升」进来的（用户自己点开的），不接管
						if (!back?.url) return;

						pointExamRunning = true;
						try {
							CommonProject.scripts.render.methods.pin(this);

							// 掌握度是接口回包的，等「总题数 / 已答对」渲染出来
							let total: number | null = null;
							let correct: number | null = null;
							for (let i = 0; i < 15; i++) {
								total = readStatNumber('总题数');
								correct = readStatNumber('已答对');
								if (total !== null && total > 0 && correct !== null) break;
								await $.sleep(1000);
							}

							const full = total !== null && correct !== null && total > 0 && correct >= total;
							$console.log(
								`[掌握度] 本次结果：${correct ?? '?'}/${total ?? '?'}${full ? '（已满分）' : ''}`
							);
							// 在「查看作答记录与解析」旁标出答案库规模，方便判断要不要再抄一遍
							await markResultAnswerTip();

							if (total === null || correct === null) {
								// 读不到成绩就别瞎重做，老老实实回学习页
								$message.warn({ content: '未能读取本次成绩，即将返回学习页', duration: 5 });
							} else if (!full && this.cfg.retryWhenNotFull) {
								const retry = ((await $store.getTab(ZHS_MASTERY_RETRY_KEY)) || { count: 0 }) as {
									count?: number;
								};
								const done = retry.count || 0;
								// 含首次：retryMaxTimes=3 表示这套题最多答 3 遍（首答 + 2 次重做）
								const limit = this.cfg.retryMaxTimes ?? 3;

								if (done + 1 < limit) {
									const link = findVisibleClickableByText(/^查看作答记录与解析$/);
									if (link) {
										$message.info({
											content: `未满分（${correct ?? '?'}/${total ?? '?'}），正在查看解析抄答案后重做（第 ${done + 2}/${limit} 遍）`
										});
										await safeClick(link);
										// SPA 路由，等页面切到解析页
										for (let i = 0; i < 10; i++) {
											await $.sleep(1000);
											if (location.pathname.includes(ZHS_EXAM_PREVIEW_PATH)) {
												/**
												 * 这里必须自己接着抄答案。
												 * SPA 切路由不会重载页面，`onhistorychange` 触发的那次接管
												 * 会被 `pointExamRunning` 挡掉，不接上就卡在解析页了。
												 */
												await collectPreviewAnswersCore(back);
												return;
											}
										}
									}
									$message.warn({ content: '未能打开解析页，即将返回学习页', duration: 5 });
								} else {
									$message.warn({
										content: `已答 ${done + 1} 遍仍未满分（上限 ${limit} 遍），即将返回学习页`,
										duration: 5
									});
								}
							}

							// 满分 / 不再重做 → 回学习页继续刷课
							// 先结束重做状态，否则学习页读到 active 会再开一轮
							await $store.setTab(ZHS_MASTERY_RETRY_KEY, { count: 0, active: false });

							const learnKey = (() => {
								try {
									return new URL(back.url!).pathname;
								} catch (e) {
									return '';
								}
							})();
							if (learnKey) {
								// 明确标记「本节刚练完」：学习页读到就跳过，不再依赖次数计算
								await $store.setTab(ZHS_MASTERY_SETTLED_KEY, { key: learnKey, at: Date.now() });
								// 双保险：把本节计次直接顶到上限，即使标记丢了也不会再进
								const times = ((await $store.getTab(ZHS_MASTERY_TIMES_KEY)) || {}) as Record<
									string,
									number
								>;
								const cap = Math.max(
									this.cfg.retryMaxTimes ?? 3,
									this.cfg.masteryImproveTimes ?? 1
								);
								await $store.setTab(ZHS_MASTERY_TIMES_KEY, {
									...times,
									[learnKey]: Math.max(times[learnKey] || 0, cap)
								});
							}

							// 刷新 at 让学习页知道「刚练完」，把视频进度顶到末尾而不是重播
							await $store.setTab(ZHS_MASTERY_RETURN_KEY, { ...back, at: Date.now() });
							$message.success({ content: '掌握度练习已完成，即将返回课程继续学习', duration: 5 });
							await $.sleep(3000);
							location.replace(back.url!);
						} finally {
							pointExamRunning = false;
						}
					},
					/**
					 * 知识点解析页接管（页面重载进入时走这里）。
					 *
					 * 结果页点完「查看作答记录与解析」是 SPA 路由，页面不重载，
					 * 那条路径由 `afterPointExam` 直接调 `collectPreviewAnswersCore` 接着做；
					 * 这里只负责「解析页被整页加载/用户刷新」的情况。
					 */
					collectPreviewAnswers: async () => {
						// 结果页流程正在接管时由它直接接着抄，这里不重复插手
						if (pointExamRunning) return;

						const back = (await $store.getTab(ZHS_MASTERY_RETURN_KEY)) as
							| { url?: string; at?: number }
							| null;

						if (!back?.url) {
							// 用户自己打开解析页复习：只标一下每题的答案状态，不强制重做
							for (let i = 0; i < 10; i++) {
								if (document.querySelectorAll('.question-item').length > 0) break;
								await $.sleep(1000);
							}
							await markPreviewAnswerBadges();
							$message.info({
								content: '已标注每题的答案状态。要重做请点右上角「重新答题」，答案会自动命中',
								duration: 8
							});
							return;
						}

						CommonProject.scripts.render.methods.pin(this);
						await collectPreviewAnswersCore(back);
					},
					start: async () => {
						// 提交后的解析页 / 结果页：不属于视频学习，单独接管
						if (location.pathname.includes(ZHS_EXAM_PREVIEW_PATH)) {
							await this.methods.collectPreviewAnswers();
							return;
						}
						if (location.pathname.includes(ZHS_POINT_RESULT_PATH)) {
							await this.methods.afterPointExam();
							return;
						}

						// 掌握度练习的第二层：知识点学习报告页，不涉及视频学习
						if (location.pathname.includes(ZHS_MASTERY_REPORT_PATH)) {
							await this.methods.resumeMasteryReport();
							return;
						}

						if (location.href.includes('singleCourse')) {
							$message.info({ content: '请点击任意章节开始进行自动学习', duration: 60 });
							return;
						}
						setExtensionAutomation(true, '智慧树课程学习');
						// 整个学习流程包一层 try/finally：手动停止 / 定时停止 / 全部完成都会熄灭流光。
						const runStudy = async () => {
							// 置顶当前脚本
							CommonProject.scripts.render.methods.pin(this);
							const processor = new StudyVideoH5();

							const getInfos = () => Array.from(document.querySelectorAll<HTMLElement>('.section-item-collapse-info'));
							const getChapterName = () =>
								(document.querySelector('.point-title-text')?.textContent || '未知章节') +
								'-' +
								(document.querySelector('[class*="card-container"].active .video-title')?.textContent || '未知小节');

							// 需点击的任务点，其他是是外部链接或者未知任务点
							const include_jobs = ['video', 'book', /** 一般是PPT */ 'other', /** 一般是文档 */ 'text'];

							const getNextJob = () => {
								const cards = Array.from(document.querySelectorAll('[class*="card-container"]'));

								// 如果没有正在选中的章节，证明第一个就是外链模式，此时默认点击第一个
								if (cards.some((card) => card.classList.contains('active')) === false) {
									return cards[0];
								}

								let target_el;
								const start_index = cards.findIndex((c) => c.classList.contains('active')) || 0;
								for (let index = start_index + 1; index < cards.length; index++) {
									const card = cards[index];

									if (this.cfg.restudy) {
										target_el = card;
										break;
									} else {
										if (card.querySelector('.finished-icon')?.textContent?.includes('已完成')) {
											continue;
										}
										target_el = card;
										break;
									}
								}
								return target_el;
							};
							const getNext = () => {
								const infos = getInfos();

								const works: { info: HTMLElement; progress: number; total: number }[] = [];

								for (let index = 0; index < infos.length; index++) {
									const info = infos[index];
									const text = info.querySelector('.collapse-info-progress .progress-text')?.textContent || '';

									if (this.cfg.switchMode === 'all') {
										works.push({
											info,
											progress: 0,
											total: 1
										});
									} else {
										const [progress, total] = text
											.replace('必学', '')
											.trim()
											.split('/')
											.map((s) => parseInt(s));
										if (progress < total) {
											works.push({ progress, total, info });
										}
									}
								}
								let start = false;
								for (let index = 0; index < works.length; index++) {
									const work = works[index];
									if (start) {
										if (work.progress < work.total) {
											return works[index].info;
										}
									}
									if (work.info.classList.contains('active')) {
										if (this.cfg.switchMode === 'all') {
											return works[index + 1].info;
										} else {
											start = true;
										}
									}
								}
								return works[0]?.info;
							};

							// 监听音量
							this.onConfigChange('volume', (curr) => {
								state.study.currentMedia && (state.study.currentMedia.volume = curr);
							});

							// 监听速度
							this.onConfigChange('playbackRate', (curr) => {
								if (typeof curr === 'string') {
									this.cfg.playbackRate = parseFloat(curr);
								}
								processor.switchPlaybackRate(curr);
							});

							// 监听清晰度
							this.onConfigChange('definition', (curr) => {
								processor.switchLine(curr);
							});

							/** 防止 onended 短时间内多次触发时重复进入掌握度练习 */
							let enteringMastery = false;

							/**
							 * 视频看完后进入掌握度练习（视频下方「去提升」）
							 *
							 * 点「去提升」是 `window.location.href` 整页跳到 studentexamcomh5 的试卷页，
							 * 本页 JS 当场销毁，所以跳转前必须先把返回地址与「返回后跳过重播」标记写进
							 * tab 级存储（跨域 localStorage 不通），由试卷页答完提交后再跳回来。
							 */
							const tryEnterMasteryImprove = async (): Promise<boolean> => {
								if (enteringMastery) return false;
								enteringMastery = true;
								try {
									if (!this.cfg.autoImproveMastery) return false;
									const baseLimit = this.cfg.masteryImproveTimes ?? 1;
									if (baseLimit <= 0) return false;

									/**
									 * 刚练完这一节就别再进了。
									 *
									 * 只靠次数不够：重做失败退回学习页时会把 retry.active 置 true，
									 * 学习页就按重做上限放行，一路走下来有概率又开一轮，
									 * 用户看到的就是「做完卷子回学习页又进去了」。
									 */
									const settledKey = location.pathname;
									const settled = ((await $store.getTab(ZHS_MASTERY_SETTLED_KEY)) || null) as {
										key?: string;
										at?: number;
									} | null;
									if (
										settled?.key === settledKey &&
										Date.now() - (settled.at || 0) < 5 * 60 * 1000
									) {
										await $store.setTab(ZHS_MASTERY_SETTLED_KEY, null);
										$console.log('本节刚练完，跳过掌握度练习，继续下一节');
										return false;
									}

									/**
									 * 「未满分重做」在解析页点不动「重新答题」时会退回学习页，
									 * 并把这个标记置为 active —— 这时按重做上限放行，
									 * 否则单节练习次数（默认 1）已经用完，就再也进不去了。
									 */
									const retryState = ((await $store.getTab(ZHS_MASTERY_RETRY_KEY)) || {}) as {
										count?: number;
										active?: boolean;
									};
									const limit =
										retryState.active && this.cfg.retryWhenNotFull
											? (this.cfg.retryMaxTimes ?? 3)
											: baseLimit;

									// 掌握度是接口回包后才渲染的，视频刚结束（或 PPT 刚打开）时可能还没出现，等它一会儿
									const btn = await waitMasteryImproveButton(12);
									if (!btn) {
										$console.log('未发现「去提升」按钮，继续下一节');
										return false;
									}

									const key = location.pathname;
									const times = ((await $store.getTab(ZHS_MASTERY_TIMES_KEY)) || {}) as Record<
										string,
										number
									>;
									const used = times[key] || 0;
									if (used >= limit) {
										$console.log(`本节已自动进入掌握度练习 ${used} 次（上限 ${limit}），继续下一节`);
										return false;
									}

									$message.info({ content: '检测到「去提升」，正在进入掌握度练习' });
									$console.log('检测到「去提升」，正在进入掌握度练习');

									// 先落盘再点击：跳转是整页的，点完之后就没有机会写了
									await $store.setTab(ZHS_MASTERY_RETURN_KEY, {
										url: location.href,
										at: Date.now(),
										skipReplay: true
									});
									await $store.setTab(ZHS_MASTERY_TIMES_KEY, { ...times, [key]: used + 1 });
									/**
									 * 只有真正的新一轮才把重做轮次清零。
									 * 重做路径（active）必须保留轮次，否则结果页的「还能重做几次」
									 * 永远从 0 算起，会无限重刷。
									 */
									if (!retryState.active) {
										await $store.setTab(ZHS_MASTERY_RETRY_KEY, { count: 0, active: false });
									}

									await $.sleep(500);
									// 学习页 →「知识点学习报告」→ 试卷，两层入口依次点；直接到试卷也认
									const ok = await advanceToPointExam(btn);
									if (ok) return true;

									await $store.setTab(ZHS_MASTERY_RETURN_KEY, null);
									await $store.setTab(ZHS_MASTERY_TIMES_KEY, { ...times, [key]: used });
									$message.warn({ content: '未能进入掌握度练习页面，继续学习', duration: 5 });
									$console.log('未能进入掌握度练习页面，继续学习');
									return false;
								} finally {
									enteringMastery = false;
								}
							};

							const doWork = async () => {
								await $.sleep(5 * 1000);

								const next = async () => {
									const nextJob = getNextJob();

									if (nextJob) {
										const nextJobTitle = nextJob.querySelector('.common-text') as HTMLElement;

										if (include_jobs.some((job) => nextJob.querySelector('.icon-box')?.classList.contains(job))) {
											await safeClick(nextJobTitle);
											await doWork();
										}
										// 链接任务
										else {
											/**
											 * 链接任务点不会自动取消 active 样式，导致无法获取下一个任务点
											 * 这里手动移除 active 样式，避免影响获取下一个任务点
											 */
											document
												.querySelectorAll('[class*="card-container"].active')
												.forEach((el) => el.classList.remove('active'));

											// 链接任务点不会自动附加 active 样式，这里手动添加
											nextJob?.classList.add('active');

											await $.sleep(1000);

											const _open = $gm.unsafeWindow.open;
											$gm.unsafeWindow.open = () => null;
											await safeClick(nextJobTitle);

											const msg = '链接任务完成，即将自动下一节！';
											$message.info(msg);
											setTimeout(async () => {
												$gm.unsafeWindow.open = _open;
												// 直接下一个
												await next();
											}, 3000);
										}
										return;
									}

									const nextEl = getNext();
									if (nextEl) {
										await safeClick(nextEl);
									} else {
										finishAlert();
									}
								};

								try {
									const wrapper = document.querySelector<HTMLElement>('.video-player-wrapper');
									if (!wrapper || wrapper.style.display === 'none') {
										throw new Error('视频加载失败');
									}
									await waitForMedia({
										timeout: 5 * 1000,
										filter: (m) => m.src.length !== 0
									});
								} catch {
									/**
									 * 非视频任务点（PPT / 文档等）没有 <video>，但视频下方那块
									 * 「知识点最高掌握度 + 去提升」照样存在。这里先试一次再跳下一节，
									 * 否则这类小节会被整段跳过，掌握度永远是 0。
									 */
									try {
										if (await tryEnterMasteryImprove()) return;
									} catch (e) {
										$console.warn('非视频任务点进入掌握度练习失败：' + e);
									}

									const msg = '未找到学习视频，即将自动下一节！';
									$message.error(msg);
									$console.error(msg);
									await $.sleep(3000);
									await next();
									return;
								}

								const set = async () => {
									// 上面操作会导致元素刷新，这里重新获取视频
									try {
										// 设置清晰度
										await processor.switchLine(this.cfg.definition || 'line1bq');
										await $.sleep(1000);
										// 设置播放速度
										await processor.switchPlaybackRate(this.cfg.playbackRate);
										await $.sleep(1000);
										const media = await waitForMedia({ timeout: 5 * 1000, filter: (m) => m.src.length !== 0 });
										await $.sleep(1000);
										state.study.currentMedia = media;
										if (media) {
											/**
											 * 刚练完掌握度跳回来：本节视频本来就已经看完，
											 * 再从 1 秒重播一遍纯属浪费（长视频要再等十几分钟），
											 * 直接把进度顶到末尾触发 ended，好接着去下一节。
											 * 标记带 3 分钟有效期，避免历史残留导致正常页面被跳过。
											 */
											const pending = (await $store.getTab(ZHS_MASTERY_RETURN_KEY)) as
												| { url?: string; at?: number; skipReplay?: boolean }
												| null;
											const justReturned =
												!!pending?.skipReplay && Date.now() - (pending.at || 0) < 3 * 60 * 1000;
											if (justReturned) {
												await $store.setTab(ZHS_MASTERY_RETURN_KEY, null);
												// duration 要等元数据加载才有值，拿不到就退回 1 秒（最多把这节重播一遍）
												for (let i = 0; i < 10 && !Number.isFinite(media.duration); i++) {
													await $.sleep(300);
												}
												const duration = Number.isFinite(media.duration) ? media.duration : 0;
												media.currentTime = duration > 2 ? duration - 1 : 1;
											} else {
												// 如果已经播放完了，则重置视频进度
												media.currentTime = 1;
											}
											// 音量
											media.volume = this.cfg.volume;
										}
										return state.study.currentMedia;
									} catch (e) {
										$console.log('视频加载失败，请尝试刷新页面！：' + e);
										$message.error({ content: '视频加载失败，请尝试刷新页面！：' + e, duration: 0 });
									}
								};

								const video = await set();
								if (!video) {
									return;
								}

								playMedia(() => video?.play()).then(() => {
									const cn = getChapterName();
									$message.info({ content: '正在学习：' + cn });
									$console.log('正在学习：' + cn);
								});

								video.onpause = async () => {
									if (!video?.ended && state.study.stop === false) {
										await $.sleep(1000);
										video?.play();
									}
								};

								video.onended = async () => {
									// 视频看完先尝试提升掌握度：进入练习页会整页跳走，本节流程到此为止
									try {
										if (await tryEnterMasteryImprove()) return;
									} catch (e) {
										// 找按钮/写存储出错不能把整条学习流程带死，继续下一节
										$console.warn('进入掌握度练习失败：' + e);
									}

									$message.info({ content: '即将自动跳转下一节' });
									await $.sleep(3000);

									await next();
								};
							};

							doWork();
						};
						try {
							await runStudy();
						} finally {
							// 页面直接关闭时走不到这里，由桌面端心跳租约 60 秒兜底回收。
							setExtensionAutomation(false, '智慧树课程学习');
						}
					}
				};
			}
		}),
		'smart-work': new Script({
			name: '新形态课程-作业/考试/掌握度脚本',
			matches: [
				['新形态课程作业页面', 'smartcourseexam.zhihuishu.com/ReviewExam'],
				['新形态课程-掌握提升页面', 'studentexamcomh5.zhihuishu.com/studentReviewTestOrExam'],
				['新形态课程-AI助教掌握度', 'fusioncourseh5.zhihuishu.com/exam'],
				['新形态课程-新AI助教掌握度', 'studywisdomh5.zhihuishu.com/exam'],
				['新形态课程-新AI学伴掌握度', 'wisdom-mooc.zhihuishu.com/exam']
			],
			// 新智慧课的「作答记录与解析」页（/examAnalysis）不是试卷页，不能被这里的答题流程接管
			excludes: ['wisdom-mooc\\.zhihuishu\\.com/examAnalysis'],
			namespace: 'zhs.smart.work',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'自动答题前请在 “通用-全局设置” 中设置题库配置。',
						'可以搭配 “通用-在线搜题” 一起使用。',
						'如果没开始答题，请尝试刷新页面。',
						'禁止一次性打开多个作业/考试页面。',
						...smartWorkNotes()
					]).outerHTML
				},
				workDelay: {
					label: '作业答题开始时间延迟（秒）',
					defaultValue: 3,
					attrs: { type: 'number', min: 1, step: 1, max: 10 }
				},
				autoSubmitPointExam: {
					label: '掌握度练习自动提交',
					attrs: {
						type: 'checkbox',
						title: '在新形态课程掌握度练习页（studentexamcomh5）和新智慧课测试题目页（wisdom-mooc/exam）生效：答完自动点「提交」，提交后自动返回课程继续学习。提交不可逆，如担心正确率可关闭此项手动提交'
					},
					defaultValue: true
				}
			},
			methods() {
				return {
					start: async () => {
						// 检查是否为软件环境
						CommonProject.scripts.render.methods.pin(this);

						let remotePage: RemotePage | undefined;
						// 掌握度
						const remote_not_required = remote_not_required_pages.some((domain) => location.href.includes(domain));
						// 掌握度练习页（学习页「去提升」跳过来的试卷页），没有桌面端也能靠 DOM 事件点
						const is_point_exam = location.href.includes(ZHS_POINT_EXAM_PAGE);
						// 新智慧课（wisdom-mooc）的测试题目页：由学习页 AI 学伴「去提升」SPA 跳过来
						const is_wisdom_point_exam = isWisdomExamLocation();

						if (is_point_exam) {
							// 从学习页「去提升」过来时可能先落在 AI 复习过渡页，需要点一下主按钮才进试卷
							const ready = await waitPointExamReady(60);
							if (!ready) {
								$message.warn({ content: '未检测到题目，请在页面上点一下「开始答题/继续」', duration: 0 });
								await waitForElement('.questionContent');
							}
						} else {
							remote_not_required ? await waitForElement('.exam-item') : await waitForElement('.questionContent');
						}

						if (remote_not_required) {
							// 这两个页面不需要软件辅助
						} else {
							remotePage = await BackgroundProject.scripts.dev.methods.getRemotePlaywrightCurrentPage();
							// 检查是否为软件环境
							if (!remotePage && !is_point_exam) {
								return $playwright.showError();
							}
							if (remotePage) {
								// 移动到左上角
								$render.moveToEdge();
								$message.warn({ content: '答题完毕之前请勿操作页面！', duration: 0 });
							}
						}

						commonWork(this, {
							workerProvider: (opts) => {
								if (remote_not_required) {
									return fusioncourseWork(remotePage, opts);
								} else {
									return smartWork(remotePage, opts);
								}
							},
							start_delay_seconds: this.cfg.workDelay ?? 3,
							onWorkerCreated: (worker) => {
								if (is_point_exam) {
									// 答完先提交、再跳回学习页，整个「视频 → 去提升 → 练习 → 返回」闭环在这里收口
									worker.once('done', () => {
										finishPointExamPractice(this.cfg.autoSubmitPointExam !== false);
									});
								} else if (is_wisdom_point_exam) {
									// 新智慧课掌握度练习：答完提交 → 平台整页跳到 /pointOfMastery 结果页
									// （未满分重做 / 返回学习页由结果页的 afterWisdomPointExam 接管）
									worker.once('done', () => {
										finishWisdomPointExamPractice(this.cfg.autoSubmitPointExam !== false);
									});
								}
							}
						});
					}
				};
			},
			oncomplete() {
				this.methods.start();
			},
			onhistorychanged(type, ...args) {
				if (type === 'pushed' || type === 'replaced') {
					this.methods.start();
				}
			}
		}),
		'smart-exam': new Script({
			name: '新形态课程-考试脚本',
			matches: [['新形态课程-考试界面', 'examloop.zhihuishu.com/exam']],
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'自动答题前请在 “通用-全局设置” 中设置题库配置。',
						'可以搭配 “通用-在线搜题” 一起使用。',
						'如果没开始答题，请尝试刷新页面。',
						'禁止一次性打开多个作业/考试页面。'
					]).outerHTML
				}
			},
			methods() {
				return {
					start: async () => {
						// 检查是否为软件环境
						CommonProject.scripts.render.methods.pin(this);
						await waitForElement('.question-area-content');

						// 考完后的试卷预览
						if (document.querySelector('[mode="REVIEW_MODE"]')) {
							$message.info('当前试卷状态已完成、脚本将停止运行。');
							return;
						}

						commonWork(this, {
							workerProvider: (opts) => {
								return smartExam(undefined, opts);
							}
						});
					}
				};
			},
			oncomplete() {
				this.methods.start();
			}
		}),
		'xnk-study': new Script({
			name: '校内课（翻转课）-学习脚本',
			matches: [['校内课学习页面', 'zhihuishu.com/aidedteaching/sourceLearning']],
			namespace: 'zhs.xnk.study',
			configs: {
				notes: {
					defaultValue: $ui.notes(['章节测试请大家观看完视频后手动打开。', '此课程不能使用倍速。']).outerHTML
				},
				restudy: restudy,
				volume: volume
			},
			oncomplete() {
				// 置顶当前脚本
				CommonProject.scripts.render.methods.pin(this);

				const finish = () => {
					$modal.alert({
						content: '检测到当前视频全部播放完毕，如果还有未完成的视频请刷新重试，或者打开复习模式。'
					});
					CommonProject.scripts.settings.methods.notificationBySetting(
						'检测到当前视频全部播放完毕，如果还有未完成的视频请刷新重试，或者打开复习模式。',
						{ duration: 0, extraTitle: '知道智慧树学习脚本' }
					);
				};

				// 监听音量
				this.onConfigChange('volume', (curr) => {
					state.study.currentMedia && (state.study.currentMedia.volume = curr);
				});

				const nextElement = () => {
					const list = document.querySelectorAll<HTMLElement>('.file-item');

					let passActive = false;
					for (let index = 0; index < list.length; index++) {
						const item = list[index];
						const finish = !!item.querySelector('.icon-finish');
						// 判断是否需要学习
						const needsStudy = !finish || (finish && this.cfg.restudy);

						if (item.classList.contains('active')) {
							if (needsStudy) {
								return list[index + 1];
							} else {
								passActive = true;
							}
						}

						if (passActive && needsStudy) {
							return item;
						}
					}
				};

				const interval = setInterval(async () => {
					/** 查找任务 */
					const next = nextElement();

					if (next) {
						clearInterval(interval);

						if (document.querySelector('#mediaPlayer')) {
							document.querySelector('.file-item.active')?.scrollIntoView();
							const name = next.querySelector('#sourceTit')?.textContent || '未知视频';
							$message.info('正在学习：' + name);
							watchXnk({ volume: this.cfg.volume }, () => {
								$message.info('视频完成播放，正在自动跳转下一节！');
								setTimeout(() => {
									/** 下一章 */
									const next = nextElement();
									if (next) trustedClick(next);
								}, 3000);
							});
						} else {
							setTimeout(() => {
								const msg = '未找到学习视频，即将自动下一节！';
								$message.warn(msg);
								$console.warn(msg);
								/** 下一章 */
								const next = nextElement();
								if (next) trustedClick(next);
							}, 3000);
						}
					}
				}, 1000);

				setTimeout(() => {
					if (!nextElement()) {
						finish();
						clearInterval(interval);
					}
				}, 10 * 1000);
			}
		}),
		'xnk-work': new Script({
			name: '校内课-作业考试脚本',
			matches: [
				['校内课作业页面', 'zhihuishu.com/atHomeworkExam/stu/homeworkQ/exerciseList'],
				['校内课考试页面', 'zhihuishu.com/atHomeworkExam/stu/examQ/examexercise']
			],
			namespace: 'zhs.xnk.work',
			configs: { notes: workNotes },
			onhistorychanged(type) {
				if (type === 'pushed') {
					this.oncomplete?.();
				}
			},
			async oncomplete() {
				commonWork(this, {
					workerProvider: xnkWork
				});
			}
		}),
		'wisdom-study': new Script({
			name: '新智慧学习-学习脚本',
			matches: [
				['2025-12月新智慧学习页面', 'wisdom-mooc.zhihuishu.com/study/index'],
				['学习提示', 'wisdom-mooc.zhihuishu.com/study/analysis'],
				// 掌握度练习提交后平台整页跳到结果页，旧页面脚本被销毁，靠这里接管收尾
				['新智慧-知识点练习结果页', 'wisdom-mooc.zhihuishu.com/pointOfMastery/'],
				// 结果页点「查看作答记录与解析」是 SPA 路由进来，抄答案、点「重新答题」
				['新智慧-作答记录与解析页', 'wisdom-mooc.zhihuishu.com/examAnalysis']
			],
			namespace: 'zhs.wisdom.study',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'视频看完后右侧 AI 学伴会推送知识点「去提升」，开启「自动提升熟练度」后会自动进入练习、提交并返回继续学习。',
						'练习答完未满分时会自动查看解析并重做，可在设置里关闭或限制次数。',
						'作业、考试等其他内容请手动进入。',
						'不要最小化浏览器/关闭电脑屏幕，可能导致脚本暂停。',
						'请使用时关闭卡巴斯基软件，否则会被检测出异常脚本。',
						'运行中请将浏览器缩放调整至适合的大小，避免元素遮挡，无法点击',
						'例如：调整缩放到 50%，然后刷新页面即可'
					]).outerHTML
				},
				restudy: restudy,
				skipStudyTimeWarnDialog: {
					label: '忽略习惯分弹窗',
					attrs: {
						title: '如果课程有习惯分需要自行控制学习时长，如果忽略习惯分提示，则可能没有习惯分。',
						type: 'checkbox'
					},
					defaultValue: false
				},
				reloadWhenError: {
					label: '视频黑屏时自动刷新',
					attrs: { type: 'checkbox', title: '当视频出现加载失败，或者黑屏等异常时，自动刷新页面3次尝试修复' },
					defaultValue: true
				},
				volume: volume,
				definition: definition,
				playbackRate: {
					label: '视频倍速',
					tag: 'select',
					defaultValue: 1,
					attrs: { title: '目前智慧树倍速最高只能1.5x，超出有封号风险' },
					options: [
						['1', '1 x'],
						['1.25', '1.25 x'],
						['1.5', '1.5 x']
					]
				},
				videoQuizStrategy: {
					label: '视频内题目',
					tag: 'select',
					defaultValue: 'random' as VideoQuizStrategy,
					options: [
						['ai', 'AI题库答题', '连接题库（含AI答题）自动选择答案，题库未配置或未匹配时随机作答'],
						['random', '随机答题']
					],
					attrs: {
						title:
							'视频播放过程中弹出的测验题。选择 AI题库答题 后会自动连接题库选择答案（需先在 通用-全局设置 中配置题库或 AI 答题），题库搜不到时回退为随机作答。'
					}
				},
				autoImproveMastery: {
					label: '自动提升熟练度（掌握度）',
					attrs: {
						type: 'checkbox',
						title: '视频看完后，右侧 AI 学伴消息里出现知识点「去提升」时，自动点击进入熟练度（掌握度）练习；答完自动提交并返回继续学习。关闭后视频看完直接跳下一节'
					},
					defaultValue: true
				},
				masteryImproveTimes: {
					label: '每个知识点练习次数',
					defaultValue: 1,
					attrs: {
						type: 'number',
						min: 0,
						step: 1,
						max: 5,
						title: '同一节视频里每个知识点自动进入「去提升」的最大次数，0 表示不自动进入。视频看完后 AI 学伴会一次推送多个知识点，每次进入其中一个，练完回来接着练下一个'
					}
				},
				retryWhenNotFull: {
					label: '未满分自动重做',
					attrs: {
						type: 'checkbox',
						title: '提交后若没有全对：自动点「查看作答记录与解析」，把答对的题记进答案库，再点「重新答题」重做（重新答题会重新抽一套题，重复题会直接用记下的答案）。开启后练习次数上限改由下面一项控制'
					},
					defaultValue: true
				},
				retryMaxTimes: {
					label: '未满分重做上限',
					defaultValue: 3,
					attrs: {
						type: 'number',
						min: 1,
						step: 1,
						max: 10,
						title: '同一个知识点为了刷满掌握度最多自动答几遍（含第一遍）。答完仍不满分就会返回学习页，不再无限重刷'
					}
				}
			},
			async oncomplete() {
				// 提交后整页跳到结果页 / 解析页：不属于视频学习，单独接管收尾
				if (await this.methods.handleMasteryPage()) return;

				if (location.href.includes('https://wisdom-mooc.zhihuishu.com/study/analysis')) {
					return $message.info({ content: '请手动进入掌握度进行自动答题。', duration: 10 });
				}

				// 置顶当前脚本
				CommonProject.scripts.render.methods.pin(this);
				const processor = new WishdomH5();
				// 注入视频内题目作答策略
				processor.quizStrategy = (this.cfg.videoQuizStrategy as VideoQuizStrategy) || 'random';
				// 策略改动立即生效，无需停止脚本再重新运行
				this.onConfigChange('videoQuizStrategy', (curr) => {
					processor.quizStrategy = (curr as VideoQuizStrategy) || 'random';
					$console.log(`视频内题目策略已切换：${processor.quizStrategy === 'ai' ? 'AI题库答题' : '随机答题'}`);
				});

				// // 点击显示进度条，否则无法进行倍速，清晰度等操作
				// const showControlBar = async () => {
				// 	await processor.remotePage?.hover('.videoArea');
				// 	await processor.remotePage?.click('.videoArea', { button: 'middle' });
				// 	await processor.remotePage?.hover('.speedBox');
				// 	// 需要点击一下屏幕中心，否则视频控制菜单无法正常弹出
				// 	await processor.remotePage?.click('.speedBox', { button: 'middle' });
				// };

				// 监听音量
				this.onConfigChange('volume', (curr) => {
					state.study.currentMedia && (state.study.currentMedia.volume = curr);
				});

				// 监听速度
				this.onConfigChange('playbackRate', async (curr) => {
					if (typeof curr === 'string') {
						this.cfg.playbackRate = parseFloat(curr);
					}
					fixProcessBar();
					processor.switchPlaybackRate(curr);
				});

				// 监听清晰度
				this.onConfigChange('definition', async (curr) => {
					fixProcessBar();
					processor.switchLine(curr);
				});

				/**
				 * 章节的稳定标识：序号 + 名称
				 *
				 * 不能用 textContent —— 章节项里还塞着「学习进度 12%」的 tooltip，
				 * 进度一变文本就变，按文案比对永远对不上。
				 */
				const jobKey = (el?: HTMLElement | null) => {
					if (!el) return '';
					const num = (el.querySelector('.item-num')?.textContent || '').replace(/\s+/g, '');
					const name = (el.querySelector('.item-name')?.textContent || '').replace(/\s+/g, ' ');
					return (num + name).trim() || (el.textContent || '').replace(/\s+/g, ' ').trim();
				};

				/** 当前正在学的章节标识 */
				const currentJobKey = () =>
					jobKey(
						document.querySelector<HTMLElement>('.chapter-content .chapter-content-second.current') ||
							document.querySelector<HTMLElement>('.chapter-content .chapter-item.current')
					);

				/**
				 * 按标识重新查节点
				 *
				 * 章节列表是 Vue 渲染的，滚动/播放状态一变就可能整体重渲染，
				 * 之前缓存的元素会变成脱离文档的孤儿 —— 对着孤儿 el.click() 什么都不会发生。
				 */
				const findJobByKey = (key: string) => {
					const nodes = Array.from(
						document.querySelectorAll<HTMLElement>(
							'.chapter-content .chapter-item, .chapter-content .chapter-content-second'
						)
					);
					return nodes.find((el) => jobKey(el) === key);
				};

				/** 轮询等待 `.current` 变成目标节（切换要走接口换视频源，通常 1~3 秒） */
				const waitForCurrentJob = async (key: string, timeout = 8000) => {
					const start = Date.now();
					while (Date.now() - start < timeout) {
						if (currentJobKey() === key) return true;
						await $.sleep(300);
					}
					return false;
				};

				/**
				 * 用「远程真实鼠标」点章节；没有远程通道就返回 false
				 *
				 * 这套页面**只认 isTrusted 的真实事件**。合成点击（`el.click()` /
				 * 自己派发的 pointer 序列）会走进它的 `ve()`：暂停播放、弹警告，
				 * 3 秒后 `location.replace('https://www.zhihuishu.com')` —— 整张学习页被踢回首页。
				 * 所以这里绝不能像别的平台那样用 el.click() 兜底：既切不动，还会把页面弄没，
				 * 随后又被上层判成「没有可刷内容」跳过。
				 */
				const clickChapter = async (target: HTMLElement) => {
					const remote = processor.remotePage as any;
					if (!remote || typeof remote['mouse.click'] !== 'function') return false;

					/**
					 * 自己先滚到视口中央，再立刻取坐标
					 *
					 * 桌面端那条 `click(element)` 是「滚动 → 等 500ms → 取 rect」：
					 * 章节列表很长、平滑滚动还没停下来时，取到的坐标已经过期，
					 * 点出去就落到别的元素上（既不报错也不切换）。
					 */
					for (let attempt = 0; attempt < 3; attempt++) {
						/**
						 * 目标节可能还在收起的章里（Element Plus 用 inline `display:none` 折叠），
						 * 收起时 `getBoundingClientRect()` 是 0，点出去等于点了页面左上角。
						 */
						document
							.querySelectorAll<HTMLElement>('.el-collapse-item__wrap')
							.forEach((el) => (el.style.display = ''));

						target.scrollIntoView({ behavior: 'auto', block: 'center' });
						await $.sleep(150);

						const rect = target.getBoundingClientRect();
						if (rect.width && rect.height) {
							await remote['mouse.click'](
								Math.round(rect.left + rect.width / 2),
								Math.round(rect.top + rect.height / 2)
							);
							return true;
						}
					}
					return false;
				};

				/**
				 * 切到指定章节并确认真的切过去了
				 *
				 * 旧实现只发一次远程点击就当成功（`remotePage?.click`，没有远程通道时更是什么都不做的空操作），
				 * 然后照样 doWork 重播当前节 —— 表现就是「刷完不切、同一节反复播」。
				 *
				 * 现在每轮都重新查节点（Vue 重渲染会让旧引用失效）、重新取坐标，点完轮询等 `.current` 变成目标。
				 *
				 * @returns 是否确认切换成功
				 */
				const switchToJob = async (job: HTMLElement) => {
					const key = jobKey(job);
					if (!key) return false;

					for (let round = 0; round < 3; round++) {
						const target = findJobByKey(key) || job;
						const clicked = await clickChapter(target);
						if (!clicked) return false;
						if (await waitForCurrentJob(key, 5000)) return true;
					}
					return false;
				};

				const next = async () => {
					const hidden = $el('.chapter-wrapper.hidden');
					if (hidden) {
						if (processor.remotePage) {
							await processor.remotePage.click('.collapse-box');
						} else {
							trustedClick(hidden);
						}
					}

					// 全部章节下拉展开
					document.querySelectorAll<HTMLElement>('.el-collapse-item__wrap').forEach((e) => (e.style.display = ''));
					await $.sleep(200);

					const nextJob = processor.getNext({ next: true, restudy: this.cfg.restudy });
					if (nextJob) {
						if (!this.cfg.skipStudyTimeWarnDialog && hasStudyTimeWarnDialog()) {
							$message.warn({
								content:
									'检测到习惯分弹窗，当天学习时间已满，如需继续学习，请手动关闭后，刷新页面重新运行脚本！（如想强制学习请前往脚本设置忽略弹窗）',
								duration: 0
							});
							return;
						} else {
							await closeStudyTimeWarnDialog();
						}
						await waitForMasteryLevelDialogClose();
						// 展开章节
						const switched = await switchToJob(nextJob);
						if (!switched) {
							/**
							 * 点不动就只有两种可能：没连桌面端，或真实鼠标也没落到目标上。
							 * 两种都不该继续重播当前节，更不该用合成点击「硬试」——
							 * 那会把学习页踢回智慧树首页。
							 */
							const msg =
								'无法自动切到「' +
								jobKey(nextJob) +
								'」：智慧树新智慧课只认真实鼠标点击，纯扩展模式会被平台拦截。请连接桌面端运行，或手动点一下左侧的下一节。';
							$console.error(msg);
							$message.error({ content: msg, duration: 0 });
							return;
						}
						doWork();
					} else {
						finishAlert();
					}
				};

				// 实时检测关闭掌握度页面
				const closeMasteryLevelDialog = () => {
					return new Promise<void>((resolve, reject) => {
						const check = () => {
							if (document.querySelector('.masterylevel-body')) {
								processor.remotePage?.click('.header-box .close-box');
								$message.info('掌握度页面已关闭，即将继续学习！');
							}
							setTimeout(check, 3000);
						};
						check();
					});
				};

				const hasStudyTimeWarnDialog = () => {
					return !!Array.from(document.querySelectorAll('.el-overlay .content')).find((el) =>
						el.textContent?.includes('保持良好的学习习惯')
					);
				};

				const closeStudyTimeWarnDialog = () => {
					return new Promise<void>((resolve, reject) => {
						const interval = setInterval(() => {
							const dialog = Array.from(document.querySelectorAll('.el-overlay')).find((el) =>
								el.textContent?.includes('保持良好的学习习惯')
							);
							if (dialog) {
								const btn = dialog.querySelector('.el-dialog__header img');
								if (btn) processor.remotePage?.click(btn);
								clearInterval(interval);
								resolve();
							}
						}, 1000);

						// 3秒后自动结束
						setTimeout(() => {
							clearInterval(interval);
							resolve();
						}, 3 * 1000);
					});
				};

				const waitForMasteryLevelDialogClose = async () => {
					return new Promise<void>((resolve, reject) => {
						const check = () => {
							if (!document.querySelector('.masterylevel-body')) {
								resolve();
							} else {
								setTimeout(check, 200);
							}
						};
						check();
					});
				};

				const waitForLoad = () => {
					return new Promise<void>((resolve, reject) => {
						const check = () => {
							if (document.querySelector('.video-play')) {
								resolve();
							} else {
								setTimeout(check, 3000);
							}
						};
						check();
					});
				};

				await waitForLoad();

				await $.sleep(3000);
				closeMasteryLevelDialog();
				// 自动隐藏弹窗
				processor.hideDialog();

				// 初始化处理器
				await processor.init();
				// 自动过弹窗测验
				processor.handleTestDialog(processor.remotePage);

				setInterval(() => {
					// 定时显示进度条，防止消失
					fixProcessBar();
				}, 1000);

				$message.success({ content: '即将开始自动学习！' });

				const reload = async (e: any) => {
					$console.error(e);
					if (this.cfg.reloadWhenError) {
						const msg = '视频加载失败，即将刷新页面。';
						const reload_count = await $store.getTab('reload-count');
						if (reload_count && reload_count > 3) {
							const msg = '视频加载失败/黑屏导致重新加载页面次数超过3次，请尝试关闭页面重新打开，或者检查网络连接！';
							await $store.setTab('reload-count', 0);
							$message.error({ content: msg, duration: 0 });
							$console.log(msg);
							CommonProject.scripts.settings.methods.notificationBySetting(msg, {
								duration: 0,
								extraTitle: '知道智慧树学习脚本'
							});
							return;
						}
						await $store.setTab('reload-count', (reload_count ?? 0) + 1);
						$message.error(msg);
						$console.log(msg);
						setTimeout(() => {
							location.reload();
						}, 3000);
					} else {
						const msg = '视频加载失败，即将跳过。';
						$message.error(msg);
						$console.log(msg);
						next();
					}
				};

				/**
				 * 视频看完后进入熟练度（掌握度）练习
				 *
				 * 入口在右侧 AI 学伴「恭喜完成本节视频学习」消息里：每个知识点一个 `.node-item`
				 * （未练习 / 掌握度60% / 免考，可练的才有「去提升」按钮）。
				 * 点击是 SPA 路由到 `/exam`，本页不会销毁，但提交后平台会整页跳到结果页，
				 * 所以跳转前必须先把返回地址、跳过重播、计次等标记写进 tab 级存储。
				 */
				const tryEnterWisdomMasteryImprove = async (): Promise<boolean> => {
					if (wisdomEnteringMastery) return false;
					wisdomEnteringMastery = true;
					try {
						if (!this.cfg.autoImproveMastery) return false;
						const baseLimit = this.cfg.masteryImproveTimes ?? 1;
						if (baseLimit <= 0) return false;

						// AI 学伴消息是视频结束后异步推送、逐字渲染的，等它出现
						const items = await waitWisdomMasteryItems(15);
						if (!items.length) {
							$console.log('未发现「去提升」知识点，继续下一节');
							return false;
						}

						/**
						 * 「未满分重做」在解析页点不动「重新答题」时会退回学习页，
						 * 并把这个标记置为 active —— 这时按重做上限放行，
						 * 否则单知识点练习次数（默认 1）已经用完，就再也进不去了。
						 */
						const retryState = ((await $store.getTab(ZHS_MASTERY_RETRY_KEY)) || {}) as {
							count?: number;
							active?: boolean;
						};
						const limit =
							retryState.active && this.cfg.retryWhenNotFull
								? (this.cfg.retryMaxTimes ?? 3)
								: baseLimit;

						// 同一个视频会推送多个知识点：按「章节 + 知识点名」分别计次
						const chapter = currentJobKey() || location.pathname;
						const times = ((await $store.getTab(ZHS_MASTERY_TIMES_KEY)) || {}) as Record<
							string,
							number
						>;
						const keyOf = (name: string) => chapter + '|' + wisdomMasteryKey(name);
						const candidate = items.find((item) => {
							if (isWisdomMasteryFull(item.status)) return false;
							return (times[keyOf(item.name)] || 0) < limit;
						});
						if (!candidate) {
							$console.log(`本节知识点练习已达上限（${limit} 次）或已掌握，继续下一节`);
							return false;
						}

						const key = keyOf(candidate.name);
						const used = times[key] || 0;
						$message.info({ content: `检测到「去提升」，正在进入熟练度练习：${candidate.name}` });
						$console.log('检测到「去提升」，正在进入熟练度练习：' + candidate.name);

						// 先落盘再点击：后面可能是整页跳转，点完就没有机会写了
						// 三个 key 必须逐个确认落地，否则后写的会把先写的覆盖回旧快照
						await setTabVerified(ZHS_MASTERY_RETURN_KEY, {
							url: location.href,
							at: Date.now(),
							skipReplay: true,
							wisdom: true,
							nodeName: candidate.name
						});
						await setTabVerified(ZHS_MASTERY_TIMES_KEY, { ...times, [key]: used + 1 });
						/**
						 * 只有真正的新一轮才把重做轮次清零。
						 * 重做路径（active）必须保留轮次，否则结果页的「还能重做几次」
						 * 永远从 0 算起，会无限重刷。
						 */
						if (!retryState.active) {
							await setTabVerified(ZHS_MASTERY_RETRY_KEY, { count: 0, active: false });
						}

						await $.sleep(500);
						await safeClick(candidate.btn);

						// 等 SPA 路由切到 /exam
						for (let i = 0; i < 12; i++) {
							await $.sleep(500);
							if (isWisdomExamLocation()) return true;
						}

						// 没跳过去：回滚存储与次数，别把状态卡死
						await $store.setTab(ZHS_MASTERY_RETURN_KEY, null);
						await setTabVerified(ZHS_MASTERY_TIMES_KEY, { ...times, [key]: used });
						$message.warn({ content: '未能进入熟练度练习页面，继续学习', duration: 5 });
						$console.log('未能进入熟练度练习页面，继续学习');
						return false;
					} finally {
						wisdomEnteringMastery = false;
					}
				};

				const doWork = async () => {
					await waitForCaptcha();

					const set = async () => {
						// 上面操作会导致元素刷新，这里重新获取视频
						try {
							await $.sleep(1000);
							// 设置清晰度
							await processor.switchLine(this.cfg.definition || 'line1bq');
							await $.sleep(1000);
							// 设置播放速度
							await processor.switchPlaybackRate(this.cfg.playbackRate);
							await $.sleep(1000);
							const media = await waitForMedia({ timeout: 5 * 1000, filter: (m) => m.src.length !== 0 });
							await $.sleep(1000);
							state.study.currentMedia = media;
							if (media) {
								/**
								 * 刚练完熟练度跳回来：本节视频本来就已经看完，
								 * 再从 1 秒重播一遍纯属浪费（长视频要再等十几分钟），
								 * 直接把进度顶到末尾触发 ended，好接着练下一个知识点 / 下一节。
								 * 标记带 3 分钟有效期，避免历史残留导致正常页面被跳过。
								 */
								const pending = (await $store.getTab(ZHS_MASTERY_RETURN_KEY)) as {
									url?: string;
									at?: number;
									skipReplay?: boolean;
									wisdom?: boolean;
								} | null;
								const justReturned =
									!!pending?.skipReplay &&
									pending.wisdom === true &&
									Date.now() - (pending.at || 0) < 3 * 60 * 1000;
								if (justReturned) {
									await $store.setTab(ZHS_MASTERY_RETURN_KEY, null);
									// duration 要等元数据加载才有值，拿不到就退回 1 秒（最多把这节重播一遍）
									for (let i = 0; i < 10 && !Number.isFinite(media.duration); i++) {
										await $.sleep(300);
									}
									const duration = Number.isFinite(media.duration) ? media.duration : 0;
									media.currentTime = duration > 2 ? duration - 1 : 1;
								} else {
									// 如果已经播放完了，则重置视频进度
									media.currentTime = 1;
								}
								// 音量
								media.volume = this.cfg.volume;
							}
							return state.study.currentMedia;
						} catch (e) {
							reload(e);
						}
					};

					// 部分用户视频加载很慢，这里等待一下
					try {
						const media = await waitForMedia({
							timeout: 10 * 1000,
							filter: (m) => m.src.length !== 0
						});
						media.pause();
						// 固定进度条便于下方点击音量等按钮
						fixProcessBar();
					} catch (e) {
						reload(e);
						return;
					}

					await waitForCaptcha();
					const video = await set();
					if (!video) {
						return;
					}

					// 如果视频元素无法访问，证明已经切换了视频
					const videoCheckInterval = setInterval(async () => {
						if (!video?.isConnected) {
							clearInterval(videoCheckInterval);
							$message.info({ content: '检测到视频切换中...' });
							/**
							 * 元素无法访问证明用户切换视频了
							 * 所以不往下播放视频，而是重新播放用户当前选中的视频
							 */
							doWork();
						}
					}, 3000);

					$message.info('开始播放');
					playMedia(() => video?.play()).then(() => {
						const current = document.querySelector<HTMLElement>(
							'.chapter-item.current , .chapter-content-second.current'
						);
						const cn = current ? processor.getChapterName(current) : '未知章节';
						$message.info({ content: '正在学习：' + cn });
						$console.log('正在学习：' + cn);
					});

					video.onpause = async () => {
						if (!video?.isConnected) return;
						if (!video?.ended && state.study.stop === false) {
							await $.sleep(1000);
							video?.play();
						}
					};

					video.onended = async () => {
						if (!video?.isConnected) return;
						clearInterval(videoCheckInterval);
						// 视频看完先尝试提升熟练度：进入练习是 SPA 跳到 /exam，本节流程到此为止
						try {
							if (await tryEnterWisdomMasteryImprove()) return;
						} catch (e) {
							// 找按钮/写存储出错不能把整条学习流程带死，继续下一节
							$console.warn('进入熟练度练习失败：' + e);
						}
						$message.info('即将自动跳转下一节');
						$console.info('即将自动跳转下一节');
						await $.sleep(3000);
						await next();
					};
				};

				doWork();
				},
				methods() {
					return {
						/**
						 * 新智慧课熟练度（掌握度）结果页 / 解析页接管
						 *
						 * 提交后平台整页跳到 `/pointOfMastery/...` 结果页（本脚本重新加载，走 oncomplete）；
						 * 结果页点「查看作答记录与解析」是 SPA 路由 `/examAnalysis`（走 onhistorychanged）。
						 * 两处都不是视频学习页，统一在这里收口，返回 true 表示已接管。
						 */
						handleMasteryPage: async () => {
							if (location.pathname.includes(ZHS_WISDOM_POINT_RESULT_PATH)) {
								await afterWisdomPointExam(this.cfg, this);
								return true;
							}
							if (location.pathname.includes(ZHS_WISDOM_EXAM_ANALYSIS_PATH)) {
								await collectWisdomAnalysis(this.cfg, this);
								return true;
							}
							return false;
						}
					};
				},
				onhistorychanged(type, ...args) {
					if (type === 'pushed' || type === 'replaced') {
						// 结果页点「查看作答记录与解析」是 SPA 路由，这里接管解析页的抄答案与重做
						this.methods.handleMasteryPage?.();
					}
				}
			}),
			hike: new Script({
				name: '教学空间-AI智慧课程-学习脚本',
			matches: [
				['学习首页', 'hike-teaching-center.polymas.com/stu-hike/agent-course-hike/ai-course-center'],
				['学习页面', 'tools-hike/studentStudyResource']
			],
			namespace: 'zhs.hike.study',
			configs: {
				notes: {
					defaultValue: $ui.notes(['请手动进入视频、作业、考试页面，脚本会自动运行。']).outerHTML
				},
				restudy: restudy,
				reloadWhenError: {
					label: '视频黑屏时自动刷新',
					attrs: { type: 'checkbox', title: '当视频出现加载失败，或者黑屏等异常时，自动刷新页面3次尝试修复' },
					defaultValue: true
				},
				volume: volume,
				definition: definition,
				playbackRate: {
					label: '视频倍速',
					tag: 'select',
					defaultValue: 1,
					attrs: { title: '目前智慧树倍速最高只能1.5x，超出有封号风险' },
					options: [
						['1', '1 x'],
						['1.25', '1.25 x'],
						['1.5', '1.5 x']
					]
				}
			},
			async oncomplete(...args) {
				// 置顶当前脚本
				CommonProject.scripts.render.methods.pin(this);
				if (location.href.includes('stu-hike/agent-course-hike/ai-course-center')) {
					$message.info({ content: '请手动进入视频、作业、考试页面，脚本会自动运行。', duration: 60 });
					return;
				}
				const processor = new Hike();
				// 监听音量
				this.onConfigChange('volume', (curr) => {
					state.study.currentMedia && (state.study.currentMedia.volume = curr);
				});

				// 监听速度
				this.onConfigChange('playbackRate', async (curr) => {
					if (typeof curr === 'string') {
						this.cfg.playbackRate = parseFloat(curr);
					}
					fixProcessBar();
					processor.switchPlaybackRate(curr);
				});

				// 监听清晰度
				this.onConfigChange('definition', async (curr) => {
					fixProcessBar();
					processor.switchLine(curr);
				});

				const getChapterName = () => document.querySelector('.active-file')?.textContent?.trim() || '未知章节';

				const next = async () => {
					const nextJob = processor.getNext({ next: true, restudy: this.cfg.restudy });
					if (nextJob) {
						await safeClick(nextJob);
						await $.sleep(3000);
						doWork();
					} else {
						finishAlert();
					}
				};
				const waitForLoad = () => {
					return new Promise<void>((resolve, reject) => {
						const check = () => {
							if (processor.hasJob()) {
								resolve();
							} else {
								setTimeout(check, 1000);
							}
						};
						check();
					});
				};

				await waitForLoad();

				await $.sleep(3000);

				setInterval(() => {
					// 定时显示进度条，防止消失
					fixProcessBar();
				}, 1000);

				$message.success({ content: '即将开始自动学习！' });

				const reload = async (e: any) => {
					$console.error(e);
					if (this.cfg.reloadWhenError) {
						const msg = '视频加载失败，即将刷新页面。';
						const reload_count = await $store.getTab('reload-count');
						if (reload_count && reload_count > 3) {
							const msg = '视频加载失败/黑屏导致重新加载页面次数超过3次，请尝试关闭页面重新打开，或者检查网络连接！';
							await $store.setTab('reload-count', 0);
							$message.error({ content: msg, duration: 0 });
							$console.log(msg);
							CommonProject.scripts.settings.methods.notificationBySetting(msg, {
								duration: 0,
								extraTitle: '知道智慧树学习脚本'
							});
							return;
						}
						await $store.setTab('reload-count', (reload_count ?? 0) + 1);
						$message.error(msg);
						$console.log(msg);
						setTimeout(() => {
							location.reload();
						}, 3000);
					} else {
						const msg = '视频加载失败，即将跳过。';
						$message.error(msg);
						$console.log(msg);
						next();
					}
				};

				const doWork = async () => {
					await waitForCaptcha();

					if (!document.querySelector('.active-file')?.parentElement?.parentElement?.querySelector('.icon-movie')) {
						$message.warn('当前章节不支持学习，即将跳转下一节');
						await $.sleep(3000);
						await next();
						return;
					}

					const set = async () => {
						// 上面操作会导致元素刷新，这里重新获取视频
						try {
							// 设置清晰度
							await processor.switchLine(this.cfg.definition || 'line1bq');
							await $.sleep(1000);
							// 设置播放速度
							await processor.switchPlaybackRate(this.cfg.playbackRate);
							await $.sleep(1000);
							const media = await waitForMedia({ timeout: 5 * 1000, filter: (m) => m.src.length !== 0 });
							await $.sleep(1000);
							state.study.currentMedia = media;
							if (media) {
								// 如果已经播放完了，则重置视频进度
								media.currentTime = 1;
								// 音量
								media.volume = this.cfg.volume;
							}
							return state.study.currentMedia;
						} catch (e) {
							reload(e);
						}
					};

					$message.info('开始播放');
					// 部分用户视频加载很慢，这里等待一下
					try {
						const media = await waitForMedia({
							timeout: 10 * 1000,
							filter: (m) => m.src.length !== 0
						});
						media.pause();
						// 固定进度条便于下方点击音量等按钮
						fixProcessBar();
					} catch (e) {
						reload(e);
						return;
					}

					await waitForCaptcha();
					const video = await set();
					if (!video) {
						return;
					}

					// 如果视频元素无法访问，证明已经切换了视频
					const videoCheckInterval = setInterval(async () => {
						if (!video?.isConnected) {
							clearInterval(videoCheckInterval);
							$message.info({ content: '检测到视频切换中...' });
							/**
							 * 元素无法访问证明用户切换视频了
							 * 所以不往下播放视频，而是重新播放用户当前选中的视频
							 */
							doWork();
						}
					}, 3000);

					playMedia(() => video?.play()).then(() => {
						const cn = getChapterName();
						$message.info({ content: '正在学习：' + cn });
						$console.log('正在学习：' + cn);
					});

					video.onpause = async () => {
						if (!video?.isConnected) return;
						if (!video?.ended && state.study.stop === false) {
							await $.sleep(1000);
							video?.play();
						}
					};

					video.onended = async () => {
						if (!video?.isConnected) return;
						$message.info('即将自动跳转下一节');
						$console.info('即将自动跳转下一节');
						clearInterval(videoCheckInterval);
						await $.sleep(3000);
						await next();
					};
				};

				doWork();
			}
		}),
		hike_v2: new Script({
			name: '教学空间-AI智慧课程-学习脚本',
			matches: [
				['学习首页', /polymas.com\/stu-hike\/agent-course-full\/.*\/stu\/(course-home|study)/],
				['学习页面', '/stu/study/resource-detail']
			],
			namespace: 'zhs.hike_v2.study',
			configs: {
				notes: {
					defaultValue: $ui.notes(['请手动进入视频、作业、考试页面，脚本会自动运行。']).outerHTML
				},
				hikePlaybackRate,
				restudy: restudy,
				reloadWhenError: {
					label: '视频黑屏时自动刷新',
					attrs: { type: 'checkbox', title: '当视频出现加载失败，或者黑屏等异常时，自动刷新页面3次尝试修复' },
					defaultValue: true
				},
				volume: volume
			},
			oncomplete(...args) {
				this.onhistorychange?.('push', ...args);
			},
			async onhistorychange(type) {
				if (type !== 'push') {
					return;
				}

				// 置顶当前脚本
				if (!location.href.includes('stu/study/resource-detail')) {
					$message.info({ content: '请手动进入视频、作业、考试页面，脚本会自动运行。', duration: 60 });
					return;
				}
				const processor = new HikeV2();
				// 监听音量
				this.onConfigChange('volume', (curr) => {
					state.study.currentMedia && (state.study.currentMedia.volume = curr);
				});

				const next = async () => {
					// 打开章节列表
					document.querySelector('.drawer-panel')?.classList.add('active');

					const nextJob = processor.getNext({ next: true, restudy: this.cfg.restudy });
					if (nextJob) {
						nextJob.scrollIntoView({ behavior: 'smooth', block: 'center' });
						await $.sleep(200);
						await safeClick(nextJob);
						await $.sleep(3000);
						doJob();
					} else {
						finishAlert();
					}
				};
				const waitForLoad = () => {
					return new Promise<void>((resolve, reject) => {
						const check = () => {
							if (processor.hasJob()) {
								resolve();
							} else {
								setTimeout(check, 1000);
							}
						};
						check();
					});
				};

				await waitForLoad();
				await $.sleep(3000);

				$message.success({ content: '即将开始自动学习！' });

				const reload = async (e: any) => {
					$console.error(e);
					if (this.cfg.reloadWhenError) {
						const msg = '视频加载失败，即将刷新页面。';
						const reload_count = await $store.getTab('reload-count');
						if (reload_count && reload_count > 3) {
							const msg = '视频加载失败/黑屏导致重新加载页面次数超过3次，请尝试关闭页面重新打开，或者检查网络连接！';
							await $store.setTab('reload-count', 0);
							$message.error({ content: msg, duration: 0 });
							$console.log(msg);
							CommonProject.scripts.settings.methods.notificationBySetting(msg, {
								duration: 0,
								extraTitle: '知道智慧树学习脚本'
							});
							return;
						}
						await $store.setTab('reload-count', (reload_count ?? 0) + 1);
						$message.error(msg);
						$console.log(msg);
						setTimeout(() => {
							location.reload();
						}, 3000);
					} else {
						const msg = '视频加载失败，即将跳过。';
						$message.error(msg);
						$console.log(msg);
						next();
					}
				};

				const doJob = async () => {
					await waitForCaptcha();

					const [isTopVideoJob, isIframeJob] = [document.querySelector('.video-js'), document.querySelector('#previewIframe')];

					if (!isTopVideoJob && !isIframeJob) {
						$message.warn('当前章节不支持学习，即将跳转下一节');
						await $.sleep(3000);
						await next();
						return;
					}

					if (isIframeJob) {
						const type = await waitFor(() => $store.get('hikev2_polymas_type'), {
							timeout_seconds: 10,
							check_period_ms: 500
						});

						if (type === 'media') {
							try {
								const duration = await waitFor(() => $store.get('hikev2_polymas_video_duration'), {
									timeout_seconds: 10,
									check_period_ms: 500
								});
								if (!duration) {
									$message.warn('等待视频时长信息超时，直接跳转下一节');
								} else {
									// 等待视频完成
									await $.sleep((parseFloat(duration || '3') + 3) * 1000);
									const ended = await waitFor(() => $store.get('hikev2_polymas_video') === 'end', {
										timeout_seconds: 10,
										check_period_ms: 500
									});
									if (!ended) {
										$message.warn('等待视频播放完成超时，直接跳转下一节');
									}
								}
							} catch (e) {
								$message.warn('视频播放状态等待超时，直接跳转下一节（' + String(e) + '）');
							}
							await $.sleep(3000);
							$message.info('即将自动跳转下一节');
							// 再次点击右侧当前小节，更新完整状态，防止下一章被锁无法切换
							(processor as any).getCurrentHandel?.()?.click();
						} else {
							await $.sleep(3000);
							$message.info('当前任务无视频任务、即将自动跳转下一节');
						}

						await $.sleep(3000);
						await next();
						return;
					}

					const set = async () => {
						// 上面操作会导致元素刷新，这里重新获取视频
						try {
							await $.sleep(1000);
							const media = await waitForMedia({ timeout: 5 * 1000, filter: (m) => m.src.length !== 0 });
							await $.sleep(1000);
							state.study.currentMedia = media;
							if (media) {
								// 如果已经播放完了，则重置视频进度
								media.currentTime = 1;
								// 音量
								media.volume = this.cfg.volume;
							}
							return state.study.currentMedia;
						} catch (e) {
							reload(e);
						}
					};

					$message.info('开始播放');
					await waitForCaptcha();
					const video = await set();
					if (!video) {
						return;
					}
					const video_src = video.src;

					// 如果视频元素无法访问，证明已经切换了视频
					const videoCheckInterval = setInterval(async () => {
						if (!video?.isConnected || video.src !== video_src) {
							clearInterval(videoCheckInterval);
							$message.info({ content: '检测到视频切换中...' });
							/**
							 * 元素无法访问证明用户切换视频了
							 * 所以不往下播放视频，而是重新播放用户当前选中的视频
							 */
							doJob();
						}
					}, 3000);

					playMedia(() => video?.play()).then(() => {
						const cn = processor.getChapterName();
						$message.info({ content: '正在学习：' + cn });
						$console.log('正在学习：' + cn);
					});

					video.onpause = async () => {
						if (!video?.isConnected) return;
						if (!video?.ended && state.study.stop === false) {
							await $.sleep(1000);
							video?.play();
						}
					};

					video.onended = async () => {
						if (!video?.isConnected) return;
						$message.info('即将自动跳转下一节');
						$console.info('即将自动跳转下一节');
						clearInterval(videoCheckInterval);
						await $.sleep(3000);
						await next();
					};
				};

				doJob();
			}
		}),
		hike_polymas_video: new Script({
			name: 'AI教学中心视频脚本',
			hideInPanel: true,
			matches: [['AI教学中心视频', '/resource/online/preview']],
			async oncomplete() {
				const jobs = ['.pdf-preview', '.media-preview'];
				await waitForElement(jobs.join(', '));
				const [pdf, mediaPreview] = jobs.map((j) => document.querySelector<HTMLElement>(j));
				$store.set('hikev2_polymas_type', pdf ? 'pdf' : mediaPreview ? 'media' : 'unknown');
				$store.set('hikev2_polymas_video', '');
				$store.set('hikev2_polymas_video_duration', '');

				const changePlaybackRate = async (val: string) => {
					const getRateMenu = () => document.querySelector<HTMLElement>('.media-preview__rate-menu');
					if (getRateMenu() === null) {
						document.querySelector<HTMLElement>('[title="切换倍速"]')?.click();
					}
					await $.sleep(1000);
					if (getRateMenu() === null) {
						$message.warn('当前视频不支持倍速！');
						return;
					}
					const btn = Array.from(
						document.querySelectorAll<HTMLElement>('.media-preview__rate-menu [class="pl-button"]')
					).find((el) => el.textContent?.trim().includes(String(val)));
					btn?.click();
				};

				ZHSProject.scripts.hike_v2.onConfigChange('hikePlaybackRate', async (curr) => {
					await changePlaybackRate(curr);
				});

				if (!mediaPreview) {
					$store.set('hikev2_polymas_video', 'end');
					return;
				}

				waitForMedia()
					.then(async (media) => {
						media.volume = ZHSProject.scripts.hike_v2.cfg.volume;
						state.study.currentMedia = media;
						await changePlaybackRate(ZHSProject.scripts.hike_v2.cfg.hikePlaybackRate);
						$store.set('hikev2_polymas_video_duration', media.duration.toString());
						media.addEventListener('ended', () => {
							$store.set('hikev2_polymas_video', 'end');
							$store.set('hikev2_polymas_video_duration', '');
						});
						media.onpause = async () => {
							if (!media.ended && state.study.stop === false) {
								await $.sleep(1000);
								media?.play();
							}
						};
						playMedia(() => media.play());
					})
					.catch((e) => {
						$message.error('视频加载失败：' + String(e));
						$store.set('hikev2_polymas_video', 'end');
					});
			}
		}),
		'hike-work': new Script({
			matches: [['AI教学中心-作业任务页面', '/stu-hike/stuHomeworkDo']],
			name: '教学空间-AI智慧课程-作业考试脚本',
			namespace: 'zhs.hike.work',
			configs: {
				notes: workNotes,
				workDelay: {
					label: '作业答题开始时间延迟（秒）',
					defaultValue: 3,
					attrs: { type: 'number', min: 1, step: 1, max: 10 }
				}
			},
			async oncomplete() {
				// 检查是否为软件环境
				CommonProject.scripts.render.methods.pin(this);

				await waitForElement('.q_main');

				commonWork(this, {
					workerProvider: (opts) => {
						return hikeWork(undefined, opts);
					},
					start_delay_seconds: this.cfg.workDelay ?? 3
				});
			}
		}),
		'hike-homework': new Script({
			matches: [
				['AI教学中心-题目作业', '/stu/answer-homework'],
				// 考试答题页一般是 exam-details 详情页点「开始考试」后 SPA 路由（pushState）进来的，
				// 提前在详情页匹配并等待 .question-item 出现，避免只依赖路由回调而漏掉启动时机
				['AI教学中心-考试详情', '/stu-exam/exam-details'],
				['AI教学中心-考试答题', '/stu-exam/answer-exam']
			],
			name: '教学空间-AI智慧课程-作业/考试答题脚本',
			namespace: 'zhs.hike.homework',
			configs: {
				notes: workNotes,
				workDelay: {
					label: '作业答题开始时间延迟（秒）',
					defaultValue: 3,
					attrs: { type: 'number', min: 1, step: 1, max: 10 }
				},
				retryTimes: {
					label: '漏题自动重试次数',
					defaultValue: 2,
					attrs: {
						type: 'number',
						min: 0,
						step: 1,
						max: 5,
						title: '答完后仍有题目没选上答案时，只针对这些题目重新搜一遍（填 0 关闭）'
					}
				},
				autoSubmit: {
					label: '考试自动交卷',
					// 交卷不可逆，默认关闭
					defaultValue: false,
					attrs: { type: 'checkbox', title: '仅在考试答题页生效：全部题目作答完成且没有漏题时自动提交试卷' }
				}
			},
			methods() {
				return {
					/**
					 * 进入答题页并启动答题流程。
					 *
					 * 直接打开/刷新答题页时由 oncomplete 触发；
					 * 从考试详情页点「开始考试」是 SPA 路由（pushState/replaceState）跳到答题页的，
					 * 加载时脚本还没匹配上，框架只会对「新匹配到的脚本」回调 onhistorychanged，
					 * 所以这里也要接一下，否则整场考试不会自动答题。
					 */
					startWork: async () => {
						if (hikeHomeworkStarted || hikeHomeworkBootstrapping) return;
						hikeHomeworkBootstrapping = true;

						// 置顶当前脚本
						CommonProject.scripts.render.methods.pin(this);

						/**
						 * 考试详情页点「开始考试」后可能先弹验证码，输入完才真正进入答题页；
						 * 这个过程中不一定触发路由回调，而且详情页本身也可能残留隐藏的 .question-item。
						 * 所以这里自己轮询：必须同时满足「已进入答题页路由」和「题目真实可见」才启动，
						 * 验证码等待多久都不会丢失启动时机，也不需要在进入考试后再手动刷新一次。
						 */
						const deadline = Date.now() + 30 * 60 * 1000;
						let ready = false;
						while (Date.now() < deadline) {
							const onAnswerPage =
								location.pathname.includes('/stu/answer-homework') ||
								location.pathname.includes('/stu-exam/answer-exam');
							if (onAnswerPage && hasVisibleHikeQuestionItem()) {
								ready = true;
								break;
							}
							await $.sleep(500);
						}

						if (!ready) {
							hikeHomeworkBootstrapping = false;
							$message.warn({ content: '等待答题页面加载超时，请刷新页面后重试。', duration: 5 });
							return;
						}

						hikeHomeworkStarted = true;
						hikeHomeworkBootstrapping = false;

						commonWork(this, {
							workerProvider: (opts) => {
								return hikeHomework(undefined, opts, {
									autoSubmit: !!this.cfg.autoSubmit,
									retryTimes: Number(this.cfg.retryTimes ?? 2)
								});
							},
							enable_control_panel: true,
							start_delay_seconds: this.cfg.workDelay ?? 3
						});
					}
				};
			},
			oncomplete() {
				this.methods.startWork();
			},
			onhistorychanged(type) {
				// 离开答题页时复位，便于同一个 SPA 页面里再次进入考试时重新接管
				if (
					!location.pathname.includes('/stu/answer-homework') &&
					!location.pathname.includes('/stu-exam/answer-exam')
				) {
					hikeHomeworkStarted = false;
				}
				if (type === 'pushed' || type === 'replaced') {
					this.methods.startWork?.();
				}
			}
		}),
		'qa-auto-answer': new Script({
			name: '课程问答-自动回答脚本',
			matches: [['智慧树-课程问答页面', 'qah5.zhihuishu.com/qa.html']],
			namespace: 'zhs.qa.auto.answer',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'脚本不会自动运行：设置好回答上限后，点击下方「开始自动回答」才会开始。',
						'流程：逐个进入问题 → 若自己已回答过则跳过 → 否则用 AI 生成 400 字以内的简洁回答并发布 → 发布后给自己的回答点赞 → 回到列表继续下一题。',
						'当前列表（热门/最新/精华/话题讨论等）处理完后会自动切换到其他列表继续找题。',
						'回答数量达到「回答上限数量」后自动停止，可随时点击按钮手动停止。',
						'使用前请先在 AI 设置中配置并启用「AI答题」。'
					]).outerHTML
				},
				maxCount: {
					label: '回答上限数量',
					defaultValue: 5,
					attrs: {
						type: 'number',
						min: 1,
						step: 1,
						title: '本次自动回答最多发布多少条回答（点「开始自动回答」时生效）'
					}
				},
				likeSelf: {
					label: '回答后给自己点赞',
					defaultValue: true,
					attrs: { type: 'checkbox', title: '回答发布成功后，自动给自己的回答点一个赞' }
				}
			},
			onrender({ panel }) {
				const body = panel.body;
				if (!body) return;
				const script = this;
				const btn = h(
					'button',
					{ className: 'base-style-button', style: { width: '100%' } },
					'开始自动回答'
				) as HTMLButtonElement;
				const tip = h(
					'div',
					{
						className: 'secondary',
						style: { marginTop: '8px', textAlign: 'center', whiteSpace: 'pre-line', lineHeight: '1.6' }
					},
					'未开始'
				) as HTMLElement;
				btn.onclick = () => {
					const session = readZhsQaSession();
					if (session && session.active) stopZhsQaSession();
					else startZhsQaSession(script);
				};
				body.replaceChildren(h('div', { className: 'card' }, [btn, tip]));
				zhsQaPanelRefs = { button: btn, tip };
				refreshZhsQaPanel();
				const timer = setInterval(() => {
					if (!tip.isConnected) {
						clearInterval(timer);
						if (zhsQaPanelRefs.tip === tip) zhsQaPanelRefs = {};
						return;
					}
					refreshZhsQaPanel();
				}, 800);
			},
			oncomplete() {
				CommonProject.scripts.render.methods.pin(this);
				const session = readZhsQaSession();
				if (session && session.active) {
					ensureZhsQaWatchdog();
					setExtensionAutomation(true, '智慧树课程问答');
				}
				handleZhsQaRoute();
			},
			onhashchange() {
				handleZhsQaRoute();
			},
			onhistorychanged(type) {
				if (type === 'pushed' || type === 'replaced') {
					handleZhsQaRoute();
				}
			}
		})
	}
});

/**
 * 观看视频
 * @param setting
 * @returns
 */
async function watch(
	processor: ZHSProcessor,
	options: { reloadWhenError: boolean; volume: number; playbackRate: number; definition?: 'line1bq' | 'line1gq' },
	actions: {
		onended: (opts: { next: boolean }) => void;
		reload: () => void;
	}
) {
	const reload = async (e: any) => {
		$console.error(e);
		if (options.reloadWhenError) {
			const msg = '视频加载失败，即将刷新页面。';
			const reload_count = await $store.getTab('reload-count');
			if (reload_count && reload_count > 3) {
				const msg = '视频加载失败导致重新加载页面次数超过3次，请尝试关闭页面重新打开，或者检查网络连接！';
				await $store.setTab('reload-count', 0);
				$message.error({ content: msg, duration: 0 });
				$console.log(msg);
				CommonProject.scripts.settings.methods.notificationBySetting(msg, {
					duration: 0,
					extraTitle: '知道智慧树学习脚本'
				});
				return;
			}
			await $store.setTab('reload-count', (reload_count ?? 0) + 1);
			$message.error(msg);
			$console.log(msg);
			setTimeout(() => {
				actions.reload();
			}, 5000);
		} else {
			const msg = '视频加载失败，即将跳过。';
			$message.error(msg);
			$console.log(msg);
			actions.onended({ next: true });
		}
	};

	const set = async () => {
		// 上面操作会导致元素刷新，这里重新获取视频
		try {
			await $.sleep(1000);
			fixProcessBar();
			// 设置清晰度
			await processor.switchLine(options.definition || 'line1bq');
			await $.sleep(1000);
			fixProcessBar();
			// 设置播放速度
			await processor.switchPlaybackRate(options.playbackRate);
			await $.sleep(1000);
			const media = await waitForMedia({ timeout: 10 * 1000 });
			await $.sleep(1000);
			state.study.currentMedia = media;

			if (media) {
				// 如果已经播放完了，则重置视频进度
				media.currentTime = 1;
				// 音量
				media.volume = options.volume;
			}
			return state.study.currentMedia;
		} catch (e) {
			return await reload(e);
		}
	};

	$message.info('开始播放');

	// 部分用户视频加载很慢，这里等待一下
	try {
		const media = await waitForMedia({ timeout: 10 * 1000 });
		media.volume = options.volume;
		// 如果已经播放完了，则重置视频进度
		media.pause();
		// 固定进度条便于下方点击音量等按钮
		fixProcessBar();
	} catch (e) {
		return await reload(e);
	}
	await $.sleep(1000);

	const video = await set();
	if (!video) {
		return await reload('视频加载失败');
	}

	const videoCheckInterval = setInterval(async () => {
		// 如果视频元素无法访问，证明已经切换了视频
		if (video?.isConnected === false) {
			clearInterval(videoCheckInterval);
			$message.info({ content: '检测到视频切换中...' });
			/**
			 * 元素无法访问证明用户切换视频了
			 * 所以不往下播放视频，而是重新播放用户当前选中的视频
			 */
			actions.onended({ next: false });
		}
	}, 3000);

	playMedia(() => video?.play());

	video.onpause = async () => {
		if (!video?.ended && state.study.stop === false) {
			await waitForCaptcha();
			await $.sleep(1000);
			video?.play();
		}
	};

	video.onended = () => {
		clearInterval(videoCheckInterval);
		// 正常切换下一个视频
		actions.onended({ next: true });
	};
}

/**
 * 观看校内课
 */
async function watchXnk(options: { volume: number }, onended: () => void) {
	// 部分用户视频加载很慢，这里等待一下
	const media = await waitForMedia();
	media.volume = options.volume;
	media.currentTime = 1;
	state.study.currentMedia = media;

	playMedia(() => media?.play());

	media.onpause = async () => {
		if (!media?.ended) {
			await $.sleep(1000);
			media?.play();
		}
	};

	media.onended = () => {
		// 正常切换下一个视频
		onended();
	};
}
/**
 * 检测是否有验证码，并等待验证
 */

function checkForCaptcha(update: (hasCaptcha: boolean) => void) {
	let modal: HTMLDivElement | undefined;
	let notified = false;
	return setInterval(() => {
		if (getPopupCaptcha()) {
			update(true);
			// 如果弹窗不存在，则显示
			if (modal === undefined) {
				modal = $modal.alert({ content: '当前检测到验证码，请输入后方可继续运行。' });
			}
			// 如果没有通知过，则通知
			if (!notified) {
				notified = true;
				CommonProject.scripts.settings.methods.notificationBySetting(
					'智慧树脚本：当前检测到验证码，请输入后方可继续运行。',
					{ duration: 0 }
				);
			}
		} else {
			if (modal) {
				update(false);
				// 关闭弹窗
				modal.remove();
				modal = undefined;
			}
		}
	}, 1000);
}

/**
 * 等待验证码被处理掉
 *
 * 必须带超时：验证码容器有可能因为平台改版、网络中断、或者用户直接把页面放后台而永远不消失，
 * 一旦无限等下去，调用方（比如自动保存题目那一段）就会连带把全屏遮罩永久留在页面上，
 * 整张卷子看起来就像「卡死、题目消失、点什么都没反应」。
 */
function waitForCaptcha(timeoutSeconds = 180): void | Promise<void> {
	const popup = getPopupCaptcha();
	if (popup) {
		const message = $message.warn({ content: '当前检测到验证码，请输入后方可继续运行。', duration: 0 });
		CommonProject.scripts.settings.methods.notificationBySetting(
			'智慧树脚本：当前检测到验证码，请输入后方可继续运行。',
			{ duration: 0 }
		);

		return new Promise<void>((resolve) => {
			const startedAt = Date.now();
			const finish = (reason?: string) => {
				clearInterval(interval);
				message?.remove();
				if (reason) {
					$console.warn(reason);
					$message.warn({ content: reason });
				}
				resolve();
			};
			const interval = setInterval(() => {
				if (!getPopupCaptcha()) {
					finish();
				} else if (Date.now() - startedAt > timeoutSeconds * 1000) {
					finish(`验证码等待超过 ${timeoutSeconds} 秒，已跳过等待，请手动处理后再继续。`);
				}
			}, 1000);
		});
	}
}

function getPopupCaptcha() {
	/**
	 * 只认「真的显示在页面上」的验证码
	 *
	 * 易盾的 `.yidun_popup` 容器会常驻在 DOM 里：滑块验过一次、或者页面初始化时就建好但一直隐藏。
	 * 以前只判断节点存在，于是隐藏节点也算「有验证码」，`waitForCaptcha()` 就再也等不到结束。
	 */
	return Array.from(document.querySelectorAll<HTMLElement>('.yidun_popup')).find((el) => {
		if (!isElementVisible(el)) return false;
		// 再确认里面有验证码面板/滑块之类的内容，避免只剩一个空壳
		return !!el.querySelector('.yidun_panel,.yidun_intelli-tips,.yidun_slider,.yidun_modal');
	});
}

/**
 * 题号越界后的统一提示：到这个状态页面已经不可交互，只能刷新
 */
const BROKEN_EXAM_MESSAGE =
	'页面题目已全部丢失（题号越界），脚本已停止本轮操作。请刷新页面后重新运行，并手动检查最后一题是否已保存。';

/**
 * 判断试卷页是否已经「题号越界」
 *
 * 平台把当前索引顶到题目范围之外后，`switchQuestion` 会抛
 * `Cannot read properties of undefined (reading 'i')`，随后所有题目都被 v-show 隐藏：
 * DOM 里 `.examPaper_subject` 还在，但尺寸全为 0，点任何按钮都没有反应。
 *
 * 这是必须停手让用户刷新的状态，继续点只会重复抛同一个错。
 * 留了 1.5 秒的宽限：切题本身有动画/请求，刚点完的一瞬间还没渲染出来不算坏。
 */
async function isExamQuestionListBroken(waitMs = 1500): Promise<boolean> {
	const allHidden = () => {
		const subjects = Array.from(document.querySelectorAll<HTMLElement>('.examPaper_subject'));
		// 没有题目节点说明是另一种情况（页面还没加载），不能算作越界
		return subjects.length > 0 && subjects.every((el) => !isElementVisible(el));
	};

	if (!allHidden()) return false;

	const startedAt = Date.now();
	while (Date.now() - startedAt < waitMs) {
		await $.sleep(200);
		if (!allHidden()) return false;
	}
	return true;
}

/**
 * 共享课的作业和考试
 */
function gxkWorkAndExam(
	workInfo: any,
	{ answererWrappers, period, thread, stopSecondWhenFinish, redundanceWordsText, answerSeparators }: CommonWorkOptions
) {
	CommonProject.scripts.workResults.methods.init({
		questionPositionSyncHandlerType: 'zhs-gxk'
	});

	/**
	 * workExamParts 是个列表
	 * 里面包括一个题目类型的列表，第一个是单选，第二个是多选，第三个是判断
	 * 所以这里直接扁平化数组方便处理
	 */
	const allExamParts =
		((workInfo?.rt?.examBase?.workExamParts as any[]) || [])?.map((p) => p.questionDtos).flat() || [];

	const titleTransformWithImages = (_: any, index: number) => {
		const div = h('div');

		div.innerHTML = allExamParts[index]?.name || '题目读取失败';
		const extracted = extractTextWithImages(div);
		return {
			text: removeRedundantWords(extracted.text || '', redundanceWordsText.split('\n')),
			images: extracted.images
		};
	};
	const titleTransform = (titles: any, index: number) => titleTransformWithImages(titles, index).text;
	/** zhs 选项按钮也是图片，仅采集 .node_detail 内的图片 */
	const gxkOptionExtract = (option: HTMLElement) =>
		extractTextWithImages(option, {
			imgFilter: (img) => !!img.closest('.node_detail')
		});
	let request_index = 0;
	/** 新建答题器 */
	const worker = new HonghuWorker({
		root: '.examPaper_subject',
		elements: {
			/**
			 * .subject_describe > div: 选择题题目
			 * .smallStem_describe > div:nth-child(2): 阅读理解小题题目
			 */
			title: '.subject_describe > div,.smallStem_describe > div:nth-child(2)',
			// 选项元素：data-src→src 懒加载提升（不改造 DOM 插入隐藏文本）
			options: (root) =>
				$$el('.subject_node .nodeLab', root).map((t) => {
					for (const img of Array.from(t.querySelectorAll<HTMLImageElement>('.node_detail img'))) {
						// zhs选项中如果已显示的图片则不存在 data-src，如果未显示则存在 data-src
						if (img.dataset.src) {
							img.src = img.dataset.src;
						}
					}
					return t;
				})
		},
		thread: thread ?? 1,
		answerSeparators: answerSeparators.split(',').map((s) => s.trim()),
		/** 默认搜题方法构造器 */
		answerer: (elements, ctx) => {
			const index = request_index++;
			// 优先用页面实际题干，避免接口题目顺序与 DOM 顺序不一致导致错题/漏题
			const domResults = (elements.title || []).filter(Boolean).map((t) => extractTextWithImages(t as HTMLElement));
			const domTitle = removeRedundantWords(
				domResults.map((r) => r.text).join(' ').trim(),
				redundanceWordsText.split('\n')
			);
			const titleExtracted = domTitle
				? { text: domTitle, images: domResults.flatMap((r) => r.images) }
				: titleTransformWithImages(undefined, index);
			const title = titleExtracted.text;
			if (title) {
				return CommonProject.scripts.apps.methods.searchAnswerInCaches(title, async () => {
					await $.sleep((period ?? 3) * 1000);
					return defaultAnswerWrapperHandler(
						answererWrappers,
						await buildZhsAnswerEnv({
							answererWrappers,
							ctx,
							title: titleExtracted,
							optionExtract: gxkOptionExtract
						})
					);
				});
			} else {
				throw new Error('题目为空，请查看题目是否为空，或者忽略此题');
			}
		},
		work: {
			optionText: (option: HTMLElement) => gxkOptionExtract(option).text,
			type(ctx) {
				const type = ctx.elements.title[0].parentElement?.parentElement
					?.querySelector('.subject_type')
					?.textContent?.trim();
				if (type?.includes('单选') || type?.includes('单项选择')) {
					return 'single';
				} else if (type?.includes('多选') || type?.includes('不定项') || type?.includes('多项选择')) {
					return 'multiple';
				} else if (type?.includes('判断')) {
					return 'judgement';
				} else if (type?.includes('填空') || type?.includes('问答')) {
					return 'completion';
				}

				// 题型文本缺失/特殊（如“选择题”“不定项”）时，按选项控件兜底
				const hasCheckbox = ctx.elements.options.some((o) =>
					o.querySelector('input[type="checkbox"], .el-checkbox__input')
				);
				if (hasCheckbox) return 'multiple';
				const hasRadio = ctx.elements.options.some((o) => o.querySelector('input[type="radio"], .el-radio__input'));
				if (hasRadio) return 'single';
				return undefined;
			},
			/** 自定义处理器 */
			async handler(type, answer, option) {
				if (type === 'judgement' || type === 'single' || type === 'multiple') {
					const input = option.querySelector<HTMLInputElement>('input');
					if (input && !input.checked) {
						await clickOptionUntilSelected(option, () => {
							const cur = option.querySelector<HTMLInputElement>('input');
							return !!cur && !cur.checked;
						});
					}
				} else if (type === 'completion' && answer.trim()) {
					const text = option.querySelector('textarea');
					if (text) {
						text.value = answer;
						await $.sleep(200);
					}
				}
			}
		},
		/** 完成答题后 */
		onResultsUpdate(curr, index, res) {
			CommonProject.scripts.workResults.methods.setResults(simplifyWorkResult(res, titleTransform));

			if (curr.result?.finish) {
				const title = allExamParts[index]?.name;
				if (title) {
					CommonProject.scripts.apps.methods.addQuestionCacheFromWorkResult(
						simplifyWorkResult([curr], (_: any, __: number) => title)
					);
				}
			}
			CommonProject.scripts.workResults.methods.updateWorkStateByResults(res);
		}
	});

	checkForCaptcha((hasCaptcha) => {
		if (hasCaptcha) {
			worker.emit('stop');
		} else {
			worker.emit('continuate');
		}
	});

	worker
		.doWork()
		.then(async (res) => {
			// 如果被强制关闭，则不进行保存操作
			if (worker.isClose === true) {
				return;
			}
			$message.success({ content: `答题完成，将等待 ${stopSecondWhenFinish} 秒后进行保存或提交。` });
			await $.sleep(stopSecondWhenFinish * 1000);
			// @ts-ignore
			if (worker.isClose === true) {
				return;
			}
			/**
			 * 保存题目，不在选择答案后保存的原因是，如果答题线程大于3会导致题目错乱，因为 resolverIndex 并不是顺序递增的
			 *
			 * 平台是「点【下一题】才把本题答案存下来」，所以这一轮循环靠点答题卡定位、再点【下一题】落盘。
			 * 但最后一题绝不能再点【下一题】：题号会被顶到题目数量之外，平台自己的
			 * `switchQuestion` 读 `questionList[索引].i` 直接抛 `Cannot read properties of undefined`，
			 * 之后所有题目的 v-show 全部失配 —— 整张卷子变成空白、点哪都没反应，只能刷新页面。
			 * 最后一题只定位不推进，交给用户自己检查后提交（不代点【暂存作业】/【提交】）。
			 */
			const totalQuestions = worker.totalQuestionCount;
			const nextBtnSelector = 'div.examPaper_box > div.switch-btn-box > button:nth-child(2)';
			for (let index = 0; index < totalQuestions; index++) {
				// @ts-ignore
				if (worker.isClose === true) {
					return;
				}
				const modal = $modal.alert({
					title: '提示',
					content: `正在自动保存题目中，不然填写的答案将无效，<br>当前进度 ${index + 1}/${totalQuestions}<br>保存完毕前请勿操作...`,
					confirmButton: null,
					maskCloseable: false
				});
				try {
					await waitForCaptcha();
					await $.sleep(2000);
					// 跳转到该题目，防止用户在保存时切换题目
					const card = document.querySelectorAll<HTMLElement>('.answerCard_list ul li').item(index);
					if (card) {
						trustedClick(card);
						await $.sleep(200);
					} else {
						$console.warn(`未找到第 ${index + 1} 题的答题卡，跳过定位。`);
					}

					/**
					 * 题号越界的自检：平台把当前索引顶出题目范围后，
					 * 所有题目都会被 v-show 隐藏 —— 这就是「卷子空白、点什么都没反应」的状态。
					 * 此时再点任何按钮都只会重复抛错，必须停下来让用户刷新。
					 */
					if (await isExamQuestionListBroken()) {
						$console.error(BROKEN_EXAM_MESSAGE);
						$message.error({ content: BROKEN_EXAM_MESSAGE, duration: 0 });
						return;
					}

					if (index < totalQuestions - 1) {
						// 非最后一题：点【下一题】把本题答案存下来
						const next = $el<HTMLElement>(nextBtnSelector);
						if (next) {
							try {
								await safeClick(next);
								await $.sleep(300);
							} catch (error: any) {
								// 平台在切题时抛的错不能把整轮保存带走
								$console.warn('点击【下一题】失败：' + ((error && error.message) || String(error)));
							}
						} else {
							$console.error('未找到下一页按钮。');
						}

						if (await isExamQuestionListBroken()) {
							$console.error(BROKEN_EXAM_MESSAGE);
							$message.error({ content: BROKEN_EXAM_MESSAGE, duration: 0 });
							return;
						}
					}
				} finally {
					// 无论成功、失败还是被暂停，遮罩都必须摘掉，不能把整页锁死
					modal?.remove();
				}
			}

			if (await isExamQuestionListBroken()) {
				$console.error(BROKEN_EXAM_MESSAGE);
				$message.error({ content: BROKEN_EXAM_MESSAGE, duration: 0 });
				return;
			}

			$message.info({ content: '作业/考试完成，请自行检查后保存或提交。', duration: 0 });
			worker.emit('done');
		})
		.catch((err) => {
			$message.error({ content: '答题程序发生错误 : ' + err.message, duration: 0 });
		});

	return worker;
}

/**
 * 校内学分课的作业
 */
function xnkWork({ answererWrappers, period, thread, answerSeparators }: CommonWorkOptions) {
	$message.info({ content: '开始作业' });

	CommonProject.scripts.workResults.methods.init();

	const titleTransformWithImages = (titles: (HTMLElement | undefined)[]) => extractZhsTitles(titles);
	const titleTransform = (titles: (HTMLElement | undefined)[]) => titleTransformWithImages(titles).text;

	const workResults: SimplifyWorkResult[] = [];
	/** 正在作答的题号（1 起），由主循环在 doWork 前刷新，onResultsUpdate 靠它把结果落到对应序号 */
	let currentQuestionNo = 0;

	/** 没被脚本处理的题留个占位，保证面板序号和试卷题号一一对应 */
	const createPendingWorkResult = (questionNo: number): SimplifyWorkResult => ({
		question: `第 ${questionNo} 题（脚本未获取到题目，请手动检查）`,
		type: undefined,
		error: '',
		finish: false,
		requested: false,
		resolved: false,
		searchInfos: []
	});

	/**
	 * 把某题的结果写到「题号 - 1」的位置，中间缺的题补占位
	 *
	 * 不再按作答顺序 push：顺序一旦和试卷题号错开（重复答了一题、或者某题没读到），
	 * 后面所有结果都会整体错一位，面板点「第 25 题」显示的却是第 24 题的内容。
	 */
	const placeWorkResult = (questionNo: number, result: SimplifyWorkResult) => {
		const index = questionNo > 0 ? questionNo - 1 : workResults.length;
		for (let i = workResults.length; i < index; i++) {
			workResults[i] = createPendingWorkResult(i + 1);
		}
		workResults[index] = result;
		CommonProject.scripts.workResults.methods.setResults(workResults);
		CommonProject.scripts.workResults.methods.updateWorkStateByResults(workResults);
	};

	const getTitleText = () =>
		(titleTransform(Array.from(document.querySelectorAll<HTMLElement>('.questionContent'))) || '')
			.replace(/\s+/g, '')
			.slice(0, 120);

	/** 当前题号（1 起）：题干上方的「9.【单选题】 (1分)」最直观，读不到再看答题卡里当前题的位置 */
	const getQuestionNo = () => {
		const fromTit = (document.querySelector('.questionTit')?.textContent || '').match(/(\d+)\s*[.．、]/);
		if (fromTit) return parseInt(fromTit[1], 10);
		const items = Array.from(document.querySelectorAll<HTMLElement>('.jobclassallnumber-div li[questionid]'));
		const cur = items.findIndex((li) => li.classList.contains('greenbordercur'));
		return cur >= 0 ? cur + 1 : 0;
	};

	const getQuestionSignature = () => `${getQuestionNo()}::${getTitleText()}`;

	const getTotalQuestions = () => document.querySelectorAll('.jobclassallnumber-div li[questionid]').length;

	/**
	 * 等题目真正切换完成
	 *
	 * 校内课试卷是一题一页：点「下一题」后平台才现拉 `getDoQuestSingle?questionId=...`，
	 * **请求期间上一题的题干仍然留在 DOM 里**（只盖一层 loading 遮罩）。
	 * 以前固定 `sleep(1000)` 就开始答题，接口慢一点（实测有 1.2s / 1.5s / 1.8s）就会：
	 * 把上一题再答一遍（命中题库缓存 → 面板多一条「题库缓存」）→ 重复的那条把后面所有题的
	 * 序号顶错一位 → 真正的新题被跳过、一个字都没选。
	 *
	 * 所以这里以「题号 + 题干」为签名，签名变了才算翻页成功。
	 * 不直接等 loading 遮罩：整页还有别的常驻遮罩，卡住遮罩会把翻页误判成失败，反而跳题。
	 */
	const waitForQuestionSwitched = async (before: string, timeoutMs = 15000) => {
		const startedAt = Date.now();
		while (Date.now() - startedAt < timeoutMs) {
			await $.sleep(200);
			const title = getTitleText();
			// 题干必须真的渲染出来，避免「旧题刚被清空、新题还没到」的瞬间被误判成已切换
			if (!title || getQuestionSignature() === before) continue;
			// 题干、题号、选项是同一个题目对象渲染出来的，再给一帧时间等选项挂上
			await $.sleep(300);
			return true;
		}
		return false;
	};

	const worker = new HonghuWorker({
		// .questionBox 有两个同样的，这里选择具有直接子元素questionContent的div元素，保证题目唯一
		root: 'div:has(> .questionContent)' /** .questionBox */,
		elements: {
			title: '.questionContent',
			options: '.optionUl label',
			questionTit: '.questionTit'
		},
		thread: thread ?? 1,
		answerSeparators: answerSeparators.split(',').map((s) => s.trim()),
		/** 默认搜题方法构造器 */
		answerer: (elements, ctx) => {
			const titleExtracted = titleTransformWithImages(elements.title);
			const title = titleExtracted.text;
			if (title) {
				return CommonProject.scripts.apps.methods.searchAnswerInCaches(title, async () => {
					await $.sleep((period ?? 3) * 1000);
					return defaultAnswerWrapperHandler(
						answererWrappers,
						await buildZhsAnswerEnv({ answererWrappers, ctx, title: titleExtracted })
					);
				});
			} else {
				throw new Error('题目为空，请查看题目是否为空，或者忽略此题');
			}
		},
		work: {
			optionText: (option: HTMLElement) => extractTextWithImages(option).text,
			/** 自定义处理器 */
			async handler(type, answer, option, ctx) {
				if (type === 'judgement' || type === 'single' || type === 'multiple') {
					const input = option.querySelector<HTMLInputElement>('input');
					if (input && !input.checked) {
						await clickOptionUntilSelected(option, () => {
							const cur = option.querySelector<HTMLInputElement>('input');
							return !!cur && !cur.checked;
						});
					}
				} else if (type === 'completion' && answer.trim()) {
					const text = option.querySelector('textarea');
					if (text) {
						text.value = answer;
						await $.sleep(200);
					}
				}
			}
		},

		/**
		 * 因为校内课的考试和作业都是一题一题做的，不像其他自动答题一样可以获取全部试卷内容。
		 * 所以只能根据自定义的状态进行搜索结果的显示。
		 */
		onResultsUpdate(current) {
			if (current.result) {
				const [result] = simplifyWorkResult([current], titleTransform);
				placeWorkResult(currentQuestionNo, result);

				if (current.result.finish) {
					CommonProject.scripts.apps.methods.addQuestionCacheFromWorkResult([result]);
				}
				return;
			}
			CommonProject.scripts.workResults.methods.updateWorkStateByResults(workResults);
		}
	});

	const getBtn = () => document.querySelector<HTMLElement>('span.Topicswitchingbtn:nth-child(2)');

	(async () => {
		const total = getTotalQuestions();
		/** 上一次答过的题目签名，用来识别「翻页没成功」而不是把同一题再答一遍 */
		let lastSignature = '';
		/** 连续翻页失败次数，连续 3 次就收手，避免空转 */
		let stuck = 0;

		while (worker.isClose === false) {
			const no = getQuestionNo();
			// 已经在最后一题：再点「下一题」也是原地不动，直接结束
			if (total > 0 && no >= total) break;

			const signature = getQuestionSignature();
			/**
			 * 签名没变 = 上一次翻页没生效（点击被吞 / 新题还没回来）。
			 * 这时绝不能直接 doWork：会把同一题再答一遍（题库缓存命中，面板多一条「题库缓存」），
			 * 还会把后面所有题的序号顶错位。正确的做法是重新点「下一题」。
			 */
			if (signature === lastSignature) {
				const retry = getBtn();
				if (!retry) break;
				$console.log(`[校内课] 第 ${no || '?'} 题未切换成功，重新点击下一题`);
				await safeClick(retry);
				if (!(await waitForQuestionSwitched(signature, 10000))) {
					if (++stuck >= 3) {
						// 到这里多半是已经最后一题（题号没解析出来时才会走到），交给下面的完成提示统一说明
						$console.warn('[校内课] 连续多次未能切换到下一题，停止答题');
						break;
					}
				} else {
					stuck = 0;
				}
				continue;
			}

			stuck = 0;
			currentQuestionNo = no;
			try {
				await worker.doWork();
			} catch (err) {
				// 单题出错不能把整个循环带走，否则后面所有题都会漏掉
				const message = (err as any)?.message || String(err);
				$console.warn(`[校内课] 第 ${no || '?'} 题作答出错：${message}`);
				if (no > 0) {
					// 标成「已请求未完成」，面板上会显示成错误项，方便一眼找到漏掉的题
					placeWorkResult(no, {
						...createPendingWorkResult(no),
						requested: true,
						resolved: true,
						error: message
					});
				}
			}
			lastSignature = signature;

			if (total > 0 && no >= total) break;

			const next = getBtn();
			if (!next) break;
			await safeClick(next);
			if (!(await waitForQuestionSwitched(signature))) {
				/**
				 * 点击没生效或加载超时：不在这里重复答题，
				 * 交给下一轮循环按「签名没变」分支重新翻页。
				 */
				if (++stuck >= 3) {
					$console.warn('[校内课] 连续多次未能切换到下一题，停止答题');
					break;
				}
			}
		}

		/**
		 * 只统计「真的答过但没答出来」的题：
		 * `requested === false` 的是补位占位（本轮没读到的题），不算进来免得吓人。
		 */
		const unfinished = workResults.filter((r) => r && r.requested && r.finish !== true).length;
		$message.info({
			content: unfinished
				? `作业/考试完成，有 ${unfinished} 题没有作答成功，请手动检查后保存或提交。`
				: '作业/考试完成，请自行检查后保存或提交。',
			duration: 0
		});
		worker.emit('done');
		// 答题完成后，题库选项点击才会同步题目，否则会导致题目错乱
		CommonProject.scripts.workResults.cfg.questionPositionSyncHandlerType = 'zhs-xnk';
	})();

	return worker;
}

/**
 * 智慧课程的作业
 */
function smartWork(
	remotePage: RemotePage | undefined,
	{ answererWrappers, period, thread, answerSeparators }: CommonWorkOptions
) {
	/** 掌握度练习页由脚本自动交卷，提示文案要跟着换，别再说「自行保存或提交」 */
	const autoSubmitOnThisPage = location.href.includes(ZHS_POINT_EXAM_HOST);

	$message.info({ content: autoSubmitOnThisPage ? '开始答题（答完自动提交）' : '开始作业' });
	$message.warn({
		content: autoSubmitOnThisPage
			? '答题中请勿操作页面，答完会自动提交试卷并返回课程。'
			: '答题中请勿进行任何操作，如需暂停答题，请等待全部题目搜索完成并执行自动保存功能后才能操作。',
		duration: 0,
		closeable: false
	});

	CommonProject.scripts.workResults.methods.init();

	const titleTransformWithImages = (titles: (HTMLElement | undefined)[]) => extractZhsTitles(titles);
	const titleTransform = (titles: (HTMLElement | undefined)[]) => titleTransformWithImages(titles).text;

	const workResults: SimplifyWorkResult[] = [];
	let totalQuestionCount = 0;
	let requestedCount = 0;
	let resolvedCount = 0;

	const worker = new HonghuWorker({
		root: '.questionContent',
		elements: {
			title: '.questionName .centent-pre',
			options: '.radio-view li.clearfix, .checkbox-views label.el-checkbox, .fillAnswer'
		},
		thread: thread ?? 1,
		answerSeparators: answerSeparators.split(',').map((s) => s.trim()),
		/** 默认搜题方法构造器 */
		answerer: async (elements, ctx) => {
			const titleExtracted = titleTransformWithImages(elements.title);
			const title = titleExtracted.text;
			if (title) {
				/**
				 * 优先用解析页抄下来的答案（只有答对过的题才会记）：
				 * 掌握度重做轮用的就是这套题，比重新搜题又快又准。
				 */
				const wrongItem = await lookupMasteryWrongAnswer(title);
				const collected = await lookupMasteryAnswer(title);
				// 记的答案正好是上次答错的那个 —— 这条记录不可信，交给 AI 重做
				const staleAnswer = !!collected && !!wrongItem && wrongItem.wrongs.includes(collected);
				if (collected && !staleAnswer) {
					return [
						{
							// 结果面板会显示这个来源，标明该题用的是「解析页抄下来的答案」
							name: MASTERY_ANSWER_SOURCE,
							homepage: '',
							results: [{ question: title, answer: collected, extra_data: { cache: true } }]
						}
					];
				}

				/**
				 * 掌握度练习页上没命中本地答案，说明题干对不上、或者这道是平台新抽的题。
				 * 记一条方便排查「明明抄过答案却走了 AI」的情况。
				 */
				if (location.href.includes(ZHS_POINT_EXAM_HOST)) {
					const total = await countMasteryAnswers();
					if (total > 0) {
						$console.log(`[掌握度] 未命中本地答案（表内 ${total} 条）：${title.slice(0, 40)}`);
					}
				}
				/**
				 * 这题之前答错过：把「原来选的是什么、是错的」交给 AI 重做，
				 * 并且不走题库缓存（缓存里存的多半就是上次那条错答案）。
				 */
				const search = async () => {
					await $.sleep((period ?? 3) * 1000);
					return defaultAnswerWrapperHandler(
						answererWrappers,
						await buildZhsAnswerEnv({
							answererWrappers,
							ctx,
							title: titleExtracted,
							reanswerHint: wrongItem
								? buildMasteryReanswerHint(wrongItem, (ctx?.elements?.options as HTMLElement[]) || [])
								: undefined
						})
					);
				};
				if (wrongItem) {
					$console.log(
						`[掌握度] 这题之前答错过（原选 ${wrongItem.wrongs.join(' / ')}），跳过题库缓存、交给 AI 订正：${title.slice(0, 30)}`
					);
					return search();
				}
				return CommonProject.scripts.apps.methods.searchAnswerInCaches(title, search);
			} else {
				throw new Error('题目为空，请查看题目是否为空，或者忽略此题');
			}
		},
		work: {
			optionText: (option: HTMLElement) => extractTextWithImages(option).text,
			type(ctx) {
				const type = ctx.elements.title[0]?.parentElement?.querySelector('.letterSortNum')?.textContent;
				if (type?.includes('单选') || type?.includes('单项选择')) {
					return 'single';
				} else if (type?.includes('多选') || type?.includes('不定项') || type?.includes('多项选择')) {
					return 'multiple';
				} else if (type?.includes('判断')) {
					return 'judgement';
				} else if (type?.includes('填空') || type?.includes('问答')) {
					return 'completion';
				} else {
					return undefined;
				}
			},
			/** 自定义处理器 */
			async handler(type, answer, option, ctx) {
				if (type === 'judgement' || type === 'single' || type === 'multiple') {
					const selector = '.el-checkbox__input:not(.is-checked),i.iconfont:not(.checkedIcon)';
					const isNotSelected = () => !!option.querySelector(selector);
					if (isNotSelected()) {
						await clickOptionUntilSelected(option, isNotSelected, async (el) => {
							const target = el.querySelector<HTMLElement>(selector);
							if (!target) return;
							await clickElement(remotePage, target);
						});
					}
				} else if (type === 'completion') {
					const opt = option.querySelector<HTMLInputElement>('input');
					if (opt && answer.trim()) {
						if (remotePage) {
							await remotePage.click(opt);
							opt.value = '';
							await remotePage['keyboard.type'](answer, { delay: Math.floor(Math.random() * 100) });
						} else {
							opt.value = answer;
						}
						await $.sleep(200);
					}
				}
			}
		},
		/**
		 * 作业都是一题一题做的，不像其他自动答题一样可以获取全部试卷内容。
		 * 所以只能根据自定义的状态进行搜索结果的显示。
		 */
		onResultsUpdate(current, _, res) {
			if (current.result) {
				workResults.push(...simplifyWorkResult([current], titleTransform));
				CommonProject.scripts.workResults.methods.setResults(workResults);
				totalQuestionCount++;
				requestedCount++;
				resolvedCount++;
			}

			if (current.result?.finish) {
				const swr = simplifyWorkResult([current], titleTransform);
				/**
				 * 用「解析页抄下来的答案」答对的题不再写进题库缓存：
				 * 它本来就在本地答案表里，重复写只会挤占 localQuestionCaches 的 200 条额度。
				 */
				const cacheable = swr.filter(
					(r) => !r.searchInfos.some((i) => i.name === MASTERY_ANSWER_SOURCE)
				);
				if (cacheable.length) {
					// 答错过的题不写缓存（缓存里就是那条错答案）
					void addCacheExcludingWrong(cacheable);
				}
			}
			CommonProject.scripts.workResults.methods.updateWorkState({
				totalQuestionCount,
				requestedCount,
				resolvedCount
			});
		}
	});

	const getNextBtn = () => {
		const byClass = document.querySelector<HTMLElement>('.next-topic.next-t');
		// 类名命中也要确认不是「提交/交卷」，否则最后一题会把提交按钮当下一题点掉
		if (byClass && !/提交|交卷/.test(byClass.textContent || '')) return byClass;

		/**
		 * 平台到底后的写法：`.next-topic.next-t` 换成 `.next-topic.noNext`（按钮置灰）。
		 * 这是最可靠的「最后一题」信号，直接返回 null 结束循环。
		 */
		const container = document.querySelector<HTMLElement>('.next-topic.next-t, .next-topic.noNext');
		if (container && /noNext/i.test(String(container.className))) return null;

		// 类名被平台改掉时按文案兜底，否则答完第一题就以为做完了
		return findVisibleClickableByText(/^下一题$/) || null;
	};

	/**
	 * 清掉当前题的旧选择
	 *
	 * 掌握度重做用的是同一个 examTestId，平台会把上一轮的作答带回来。
	 * 不清的话，之前选错的选项还亮着，脚本判断「已选中」就跳过，
	 * 这一轮改都改不动，重做等于白做。
	 */
	const clearCurrentQuestionSelections = async () => {
		const root = document.querySelector('.questionContent');
		if (!root) return;
		const checked = Array.from(
			root.querySelectorAll<HTMLElement>(
				'.el-radio__input.is-checked, .el-checkbox__input.is-checked, i.iconfont.checkedIcon'
			)
		);
		if (checked.length === 0) return;
		for (const el of checked) {
			await clickElement(remotePage, el);
			await $.sleep(150);
		}
		await $.sleep(300);
	};

	let next = null as HTMLElement | null;

	(async () => {
		// 从第一题开始
		const first = document.querySelector<HTMLElement>('[role="treeitem"] .font-sec-style-node');
		if (first) {
			if (remotePage) await remotePage.click(first);
			else trustedClick(first);
			await $.sleep(3000);
		}
		let count = 0;
		// 答题卡题数作为循环上限的参考（拿不到就退回固定 100），防止任何未知原因空转
		const cardCount = document.querySelectorAll('[role="treeitem"]').length;
		const maxRounds = cardCount > 0 ? cardCount + 10 : 100;
		while (worker.isClose === false) {
			if (count > maxRounds) {
				$console.log(`答题循环超过 ${maxRounds} 次，强制结束`);
				break;
			}

			await clearCurrentQuestionSelections();
			await worker.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug });
			next = getNextBtn();
			if (!next) {
				break;
			}

			await $.sleep(1000);
			if (remotePage) await remotePage.click(next);
			else trustedClick(next);
			// 等待题目加载
			await $.sleep(1500);
			count++;
		}

		/**
		 * 掌握度练习页是脚本自动交卷的，别再说「请自行检查后保存或提交」误导人。
		 * 其它作业/考试页面保持原提示（那边确实要用户自己提交）。
		 */
		$message.info({
			content: autoSubmitOnThisPage
				? '答题完成，正在自动提交试卷…'
				: '作业/考试完成，请自行检查后保存或提交。',
			duration: autoSubmitOnThisPage
				? 8
				: // 题目过多则不自动关闭
				  count > 10
					? 0
					: 30
		});
		worker.emit('done');
		// 答题完成后，题库选项点击才会同步题目，否则会导致题目错乱
		CommonProject.scripts.workResults.cfg.questionPositionSyncHandlerType = 'zhs-smart';
	})();
	return worker;
}

/**
 * 等掌握度练习页出题。
 *
 * 从学习页「去提升」跳过来时可能先落在「AI 复习过渡页」（pointAIReviewTransitionPage），
 * 要先点一下主按钮才进试卷。这里一边等 `.questionContent`，一边尝试点一次
 * 「开始答题 / 继续 / 进入练习」这类短文案按钮，避免只认题号而卡在过渡页。
 */
async function waitPointExamReady(timeoutSeconds = 60): Promise<boolean> {
	const startedAt = Date.now();
	let triedStart = false;
	while (Date.now() - startedAt < timeoutSeconds * 1000) {
		if (document.querySelector('.questionContent')) return true;

		if (!triedStart) {
			const start = findVisibleClickableByText(/^(开始答题|开始练习|继续答题|进入练习|立即开始|开始作答)$/);
			if (start) {
				triedStart = true;
				$message.info({ content: '正在进入掌握度练习' });
				await safeClick(start);
				await $.sleep(3000);
				continue;
			}
		}

		await $.sleep(1000);
	}
	return !!document.querySelector('.questionContent');
}

/**
 * 提交掌握度练习试卷：先点「提交/交卷」，再处理「你还有 X 道题未作答，是否提交？」的确认弹窗。
 *
 * 平台各版本按钮文案不统一，所以用文案匹配；点击后靠「提交按钮消失」或成功文案判定结果，
 * 不能只 sleep 固定时间 —— 提交接口慢的时候会误判成已经提交，进而白跳回学习页丢掉答案。
 */
async function submitPointExamPaper(): Promise<boolean> {
	await $.sleep(2000);

	// 试卷页的按钮在右上角，文案是「提交作业」（不是「提交试卷」），且只是 div
	const submitText = /^(提交作业|提交试卷|提交答卷|提交答案|提交|交卷)$/;
	const submit = findVisibleClickableByText(submitText);
	if (!submit) {
		$message.warn({ content: '未找到「提交作业」按钮，请手动提交', duration: 0 });
		return false;
	}

	dispatchMouseSequence(submit);
	trustedClick(submit);
	await $.sleep(1500);

	// 有未作答题目时平台会弹确认框，确认按钮可能是「确定」也可能是「继续提交」
	const dialog = document.querySelector<HTMLElement>('.el-message-box, .el-dialog, .confirm-dialog-component');
	const confirm = dialog
		? findVisibleClickableByText(/^(确定|确认|提交作业|提交|继续提交)$/, dialog)
		: undefined;
	if (confirm) {
		dispatchMouseSequence(confirm);
		trustedClick(confirm);
		await $.sleep(1000);
	}

	for (let i = 0; i < 20; i++) {
		await $.sleep(1000);
		// 提交按钮消失，说明已经跳到结果页或试卷变为已提交状态
		if (!findVisibleClickableByText(submitText)) {
			$message.success({ content: '掌握度练习已提交', duration: 5 });
			return true;
		}
		if (/提交成功|交卷成功|试卷已提交|提交完成/.test(document.body?.innerText || '')) {
			$message.success({ content: '掌握度练习已提交', duration: 5 });
			return true;
		}
	}

	$message.warn({ content: '未能确认提交结果，请手动检查后返回学习页', duration: 0 });
	return false;
}

/**
 * 掌握度练习答完后收尾：提交试卷 → 跳回学习页继续。
 *
 * 只有从学习页「去提升」进来（tab 存储里有返回标记）的才跳回去，
 * 用户手动打开试卷页答完保持原样，不会突然把人踢走。
 */
async function finishPointExamPractice(autoSubmit: boolean) {
	const saved = (await $store.getTab(ZHS_MASTERY_RETURN_KEY)) as { url?: string; at?: number } | null;
	// 标记只认 2 小时内的：题目多的时候答上一个小时也正常，太短的窗口会让返回失效
	const back = saved?.url && Date.now() - (saved.at || 0) < 2 * 60 * 60 * 1000 ? saved : null;

	/**
	 * 只有从学习页「去提升」进来的（有返回标记）才自动提交并跳回。
	 * 手动打开的试卷页保持原样 —— 这个域名下也可能有正式考试，不能替用户交卷。
	 */
	if (!back) {
		$message.info({ content: '练习已完成，请手动检查后提交。', duration: 0 });
		return;
	}

	if (!autoSubmit) {
		$message.warn({ content: '已关闭自动提交，请手动提交试卷后返回学习页', duration: 0 });
		return;
	}

	const ok = await submitPointExamPaper();
	// 没提交成功就留在页面上让人工处理，跳走会把这份答案丢掉
	if (!ok) return;

	/**
	 * 提交成功后平台通常会自己整页跳到 `/point/...` 结果页，
	 * 判分、未满分重做都在那边接管（本页 JS 会被销毁，这里写什么都不会执行）。
	 * 所以先等它跳，没跳再自己回学习页 —— 不然会和平台的跳转打架。
	 */
	for (let i = 0; i < 15; i++) {
		await $.sleep(1000);
		if (!location.href.includes(ZHS_POINT_EXAM_HOST)) return;
	}

	/**
	 * 平台没跳：自己回学习页。
	 * 注意这里不能把标记清掉：学习页要靠它判断「刚练完回来」，
	 * 从而把视频进度顶到末尾而不是重播。
	 */
	await $store.setTab(ZHS_MASTERY_RETURN_KEY, { ...back, at: Date.now() });
	$message.success({ content: '掌握度练习已完成，即将返回课程继续学习', duration: 5 });
	await $.sleep(2000);
	location.replace(back.url!);
}

function smartExam(
	remotePage: RemotePage | undefined,
	{ answererWrappers, period, thread, answerSeparators }: CommonWorkOptions
) {
	$message.info({ content: '开始作业' });
	$message.warn({
		content: '答题中请勿进行任何操作，如需暂停答题，请等待全部题目搜索完成并执行自动保存功能后才能操作。',
		duration: 0,
		closeable: false
	});

	CommonProject.scripts.workResults.methods.init();

	const titleTransformWithImages = (titles: (HTMLElement | undefined)[]) => extractZhsTitles(titles);
	const titleTransform = (titles: (HTMLElement | undefined)[]) => titleTransformWithImages(titles).text;

	const workResults: SimplifyWorkResult[] = [];
	let totalQuestionCount = 0;
	let requestedCount = 0;
	let resolvedCount = 0;

	const worker = new HonghuWorker({
		root: '.question-area-content',
		elements: {
			type: 'div.flex.items-center.mb-\\[16px\\]',
			title: 'div.flex-1 .mb-\\[32px\\] .text-mainText.font-medium',
			options: 'label.user-select.group,div.real-editor'
		},
		thread: thread ?? 1,
		answerSeparators: answerSeparators.split(',').map((s) => s.trim()),
		/** 默认搜题方法构造器 */
		answerer: (elements, ctx) => {
			const titleExtracted = titleTransformWithImages(elements.title);
			const title = titleExtracted.text;
			if (title) {
				return CommonProject.scripts.apps.methods.searchAnswerInCaches(title, async () => {
					await $.sleep((period ?? 3) * 1000);
					return defaultAnswerWrapperHandler(
						answererWrappers,
						await buildZhsAnswerEnv({ answererWrappers, ctx, title: titleExtracted })
					);
				});
			} else {
				throw new Error('题目为空，请查看题目是否为空，或者忽略此题');
			}
		},
		work: {
			optionText: (option: HTMLElement) => extractTextWithImages(option).text,
			type(ctx) {
				const type = ctx.elements.type[0].textContent;
				if (type?.includes('单选') || type?.includes('单项选择')) {
					return 'single';
				} else if (type?.includes('多选') || type?.includes('不定项') || type?.includes('多项选择')) {
					return 'multiple';
				} else if (type?.includes('判断')) {
					return 'judgement';
				} else if (type?.includes('填空') || type?.includes('问答')) {
					return 'completion';
				} else {
					return undefined;
				}
			},
			/** 自定义处理器 */
			async handler(type, answer, option, ctx) {
				if (type === 'judgement' || type === 'single' || type === 'multiple') {
					// mainBg 为已经选择的选项的背景色，未选择的选项没有这个类
					const isNotSelected = () => option.querySelector<HTMLElement>('div.bg-mainBg') === null;
					if (isNotSelected()) {
						await clickOptionUntilSelected(option, isNotSelected, (el) => clickElement(remotePage, el));
					}
				} else if (type === 'completion') {
					// 简答
					if (option.classList.contains('real-editor')) {
						// @ts-ignore
						option.ckeditorInstance.data.set(answer);
					} else {
						const input = option.querySelector<HTMLInputElement>('input');
						if (input) {
							input.value = answer;
							Reflect.set(input, 'composition', true);
							trustedDispatch(input, new OrigEvent('input', { bubbles: true, composed: true }));
						}
					}

					await $.sleep(200);
				}
			}
		},
		/**
		 * 作业都是一题一题做的，不像其他自动答题一样可以获取全部试卷内容。
		 * 所以只能根据自定义的状态进行搜索结果的显示。
		 */
		onResultsUpdate(current, _, res) {
			if (current.result) {
				workResults.push(...simplifyWorkResult([current], titleTransform));
				CommonProject.scripts.workResults.methods.setResults(workResults);
				totalQuestionCount++;
				requestedCount++;
				resolvedCount++;
			}

			if (current.result?.finish) {
				// 答错过的题不写缓存（缓存里就是那条错答案）
				void addCacheExcludingWrong(simplifyWorkResult([current], titleTransform));
			}
			CommonProject.scripts.workResults.methods.updateWorkState({
				totalQuestionCount,
				requestedCount,
				resolvedCount
			});
		}
	});

	const getNextBtn = () =>
		Array.from(document.querySelectorAll('button')).find((btn) =>
			btn.textContent?.includes('下一题')
		) as HTMLElement | null;
	let next = null as HTMLElement | null;

	(async () => {
		// 从第一题开始
		const first = document.querySelector<HTMLElement>('.grid.grid-cols-7 > button');
		if (first) {
			if (remotePage) await remotePage.click(first);
			else trustedClick(first);
			await $.sleep(3000);
		}
		let count = 0;
		while (worker.isClose === false) {
			await worker.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug });
			next = getNextBtn();
			if (!next) {
				break;
			}

			await $.sleep(1000);
			if (remotePage) await remotePage.click(next);
			else trustedClick(next);
			// 等待题目加载
			await $.sleep(1000);
			count++;
		}

		$message.info({
			content: '作业/考试完成，请自行检查后保存或提交。',
			duration:
				// 题目过多则不自动关闭
				count > 10 ? 0 : 30
		});
		worker.emit('done');
		// 答题完成后，题库选项点击才会同步题目，否则会导致题目错乱
		CommonProject.scripts.workResults.cfg.questionPositionSyncHandlerType = 'zhs-smart';
	})();
	return worker;
}

function fusioncourseWork(
	remotePage: RemotePage | undefined,
	{ answererWrappers, period, thread, answerSeparators }: CommonWorkOptions
) {
	$message.info({ content: '开始作业' });

	CommonProject.scripts.workResults.methods.init({
		questionPositionSyncHandlerType: 'zhs-fusion'
	});

	const titleTransformWithImages = (titles: (HTMLElement | undefined)[]) => extractZhsTitles(titles);
	const titleTransform = (titles: (HTMLElement | undefined)[]) => titleTransformWithImages(titles).text;

	const worker = new HonghuWorker({
		root: '.exam-item',
		elements: {
			type: '.quest-type',
			title: '.quest-title .option-name',
			options: 'label'
		},
		thread: thread ?? 1,
		answerSeparators: answerSeparators.split(',').map((s) => s.trim()),
		/** 默认搜题方法构造器 */
		answerer: async (elements, ctx) => {
			const titleExtracted = titleTransformWithImages(elements.title);
			const title = titleExtracted.text;
			if (title) {
				/**
				 * 优先用解析页抄下来的答案（只有答对过的题才会记）：新智慧课重做轮
				 * （重新答题会重新抽题）抽到重复题时直接命中，比重新搜题又快又准。
				 */
				const wrongItem = await lookupMasteryWrongAnswer(title);
				const collected = await lookupMasteryAnswer(title);
				// 记的答案正好是上次答错的那个 —— 说明这条记录不可信，交给 AI 重做
				const staleAnswer = !!collected && !!wrongItem && wrongItem.wrongs.includes(collected);
				if (collected && !staleAnswer) {
					return [
						{
							name: MASTERY_ANSWER_SOURCE,
							homepage: '',
							results: [{ question: title, answer: collected, extra_data: { cache: true } }]
						}
					];
				}

				/**
				 * 这道题之前答错过：解析页不公布正确答案，把「原来选的是什么、是错的」
				 * 交给 AI 让它重做；同时不能用题库缓存（里面存的多半就是上次那条错答案）。
				 */
				const search = async () => {
					await $.sleep((period ?? 3) * 1000);
					return defaultAnswerWrapperHandler(
						answererWrappers,
						await buildZhsAnswerEnv({
							answererWrappers,
							ctx,
							title: titleExtracted,
							reanswerHint: wrongItem
								? buildMasteryReanswerHint(wrongItem, (ctx?.elements?.options as HTMLElement[]) || [])
								: undefined
						})
					);
				};
				if (wrongItem) {
					$console.log(
						`[新智慧掌握度] 这题之前答错过（原选 ${wrongItem.wrongs.join(' / ')}），已跳过题库缓存并把订正提示交给 AI：${title.slice(0, 30)}`
					);
					return search();
				}
				return CommonProject.scripts.apps.methods.searchAnswerInCaches(title, search);
			} else {
				throw new Error('题目为空，请查看题目是否为空，或者忽略此题');
			}
		},
		work: {
			optionText: (option: HTMLElement) => extractTextWithImages(option).text,
			type(ctx) {
				const type = ctx.elements.type[0].textContent;
				if (type?.includes('单选') || type?.includes('单项选择')) {
					return 'single';
				} else if (type?.includes('多选') || type?.includes('不定项') || type?.includes('多项选择')) {
					return 'multiple';
				} else if (type?.includes('判断')) {
					return 'judgement';
				} else if (type?.includes('填空') || type?.includes('问答')) {
					return 'completion';
				} else {
					return undefined;
				}
			},
			/** 自定义处理器 */
			async handler(type, answer, option, ctx) {
				if (type === 'judgement' || type === 'single' || type === 'multiple') {
					const selector = '.el-checkbox__input:not(.is-checked),.el-radio__input:not(.is-checked)';
					const isNotSelected = () => !!option.querySelector(selector);
					if (isNotSelected()) {
						await clickOptionUntilSelected(option, isNotSelected, async (el) => {
							const target = el.querySelector<HTMLElement>(selector);
							if (!target) return;
							await clickElement(remotePage, target);
						});
					}
				}
			}
		},

		/**
		 * 作业都是一题一题做的，不像其他自动答题一样可以获取全部试卷内容。
		 * 所以只能根据自定义的状态进行搜索结果的显示。
		 */
		onResultsUpdate(current, _, res) {
			if (current.result) {
				CommonProject.scripts.workResults.methods.setResults(simplifyWorkResult(res, titleTransform));
			}

			if (current.result?.finish) {
				// 答错过的题不写缓存（缓存里就是那条错答案）
				void addCacheExcludingWrong(simplifyWorkResult([current], titleTransform));
			}
			CommonProject.scripts.workResults.methods.updateWorkStateByResults(res);
		}
	});

	worker
		.doWork()
		.then(async (res) => {
			// 如果被强制关闭，则不进行保存操作
			if (worker.isClose === true) {
				return;
			}

			// @ts-ignore
			if (worker.isClose === true) {
				return;
			}

			$message.info({
				content: '作业/考试完成，请自行检查后保存或提交。',
				// 题目过多则不自动关闭
				duration: res.length > 10 ? 0 : 30
			});
			worker.emit('done');
		})
		.catch((err) => {
			$message.error({ content: '答题程序发生错误 : ' + err.message, duration: 0 });
		});

	return worker;
}

function hikeWork(
	remotePage: RemotePage | undefined,
	{ answererWrappers, period, thread, answerSeparators }: CommonWorkOptions
) {
	$message.info({ content: '开始作业' });

	CommonProject.scripts.workResults.methods.init({
		questionPositionSyncHandlerType: 'zhs-hike'
	});

	const titleTransformWithImages = (titles: (HTMLElement | undefined)[]) => extractZhsTitles(titles);
	const titleTransform = (titles: (HTMLElement | undefined)[]) => titleTransformWithImages(titles).text;

	const worker = new HonghuWorker({
		root: '.q_main',
		elements: {
			type: '.question_score',
			title: '.question-topic',
			options: 'label'
		},
		thread: thread ?? 1,
		answerSeparators: answerSeparators.split(',').map((s) => s.trim()),
		/** 默认搜题方法构造器 */
		answerer: (elements, ctx) => {
			const titleExtracted = titleTransformWithImages(elements.title);
			const title = titleExtracted.text;
			if (title) {
				return CommonProject.scripts.apps.methods.searchAnswerInCaches(title, async () => {
					await $.sleep((period ?? 3) * 1000);
					return defaultAnswerWrapperHandler(
						answererWrappers,
						await buildZhsAnswerEnv({ answererWrappers, ctx, title: titleExtracted })
					);
				});
			} else {
				throw new Error('题目为空，请查看题目是否为空，或者忽略此题');
			}
		},
		work: {
			optionText: (option: HTMLElement) => extractTextWithImages(option).text,
			type(ctx) {
				const type = ctx.elements.type[0].textContent;
				if (type?.includes('单选') || type?.includes('单项选择')) {
					return 'single';
				} else if (type?.includes('多选') || type?.includes('不定项') || type?.includes('多项选择')) {
					return 'multiple';
				} else if (type?.includes('判断')) {
					return 'judgement';
				} else if (type?.includes('填空') || type?.includes('问答')) {
					return 'completion';
				} else {
					return undefined;
				}
			},
			/** 自定义处理器 */
			async handler(type, answer, option, ctx) {
				if (type === 'judgement' || type === 'single' || type === 'multiple') {
					const selector = '.el-checkbox__input:not(.is-checked),.el-radio__input:not(.is-checked)';
					const isNotSelected = () => !!option.querySelector(selector);
					if (isNotSelected()) {
						await clickOptionUntilSelected(option, isNotSelected, async (el) => {
							const target = el.querySelector<HTMLElement>(selector);
							if (!target) return;
							await clickElement(remotePage, target);
						});
					}
				}
			}
		},

		/**
		 * 作业都是一题一题做的，不像其他自动答题一样可以获取全部试卷内容。
		 * 所以只能根据自定义的状态进行搜索结果的显示。
		 */
		onResultsUpdate(current, _, res) {
			if (current.result) {
				CommonProject.scripts.workResults.methods.setResults(simplifyWorkResult(res, titleTransform));
			}

			if (current.result?.finish) {
				CommonProject.scripts.apps.methods.addQuestionCacheFromWorkResult(
					simplifyWorkResult([current], titleTransform)
				);
			}
			CommonProject.scripts.workResults.methods.updateWorkStateByResults(res);
		}
	});

	const getNextBtn = () => document.querySelector<HTMLElement>('.check_btn:not(.is-disabled)');
	let next = getNextBtn();
	let count = 0;

	(async () => {
		// 从第一题开始
		const first = document.querySelector<HTMLElement>('.card_ul .card_li');
		if (first) {
			if (remotePage) await remotePage.click(first);
			else trustedClick(first);
			await $.sleep(3000);
		}

		while (next && worker.isClose === false) {
			await worker.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug });
			next = getNextBtn();
			if (next) {
				await $.sleep(1000);
				if (remotePage) await remotePage.click(next);
				else trustedClick(next);
				// 等待题目加载
				await $.sleep(1000);
				count++;
			}
		}

		$message.info({ content: '作业/考试完成，请自行检查后保存或提交。', duration: count > 10 ? 0 : 30 });
		worker.emit('done');
		// 答题完成后，题库选项点击才会同步题目，否则会导致题目错乱
		CommonProject.scripts.workResults.cfg.questionPositionSyncHandlerType = 'zhs-hike';
	})();

	return worker;
}

/** 本页是否已经进入过 hike-homework 答题流程（oncomplete 与 onhistorychanged 可能先后触发，避免重复启动） */
let hikeHomeworkStarted = false;
/** 是否正在等待进入答题页/题目渲染完成（覆盖验证码等待与 SPA 跳转） */
let hikeHomeworkBootstrapping = false;

/** 判断答题题目是否已经真实渲染可见，排除详情页里残留的隐藏节点 */
function hasVisibleHikeQuestionItem() {
	return Array.from(document.querySelectorAll<HTMLElement>('.question-item')).some((el) => {
		if (!el.isConnected) return false;
		const style = window.getComputedStyle(el);
		if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
		const rect = el.getBoundingClientRect();
		return rect.width > 0 && rect.height > 0;
	});
}

function hikeHomework(
	remotePage: RemotePage | undefined,
	{ answererWrappers, period, thread, answerSeparators }: CommonWorkOptions,
	options: { autoSubmit?: boolean; retryTimes?: number } = {}
) {
	/** 智慧树 AI 教学中心的新版考试答题页 */
	const isExam = location.pathname.includes('/stu-exam/answer-exam');

	$message.info({ content: isExam ? '开始考试答题' : '开始作业' });

	// CommonProject.scripts.workResults.methods.init({
	// 	questionPositionSyncHandlerType: 'zhs-hike'
	// });

	const titleTransformWithImages = (titles: (HTMLElement | undefined)[]) => extractZhsTitles(titles);
	const titleTransform = (titles: (HTMLElement | undefined)[]) => titleTransformWithImages(titles).text;

	/** 创建答题器；漏题重试时只把剩下的题目交给它 */
	const createWorker = (cfg: { roots?: HTMLElement[]; silentResults?: boolean } = {}) =>
		new HonghuWorker({
			root: cfg.roots ?? '.question-item',
			elements: {
				type: '.title-box,.combination-title',
				title: '.qeustion-content , .combination-content ',
				options: '.option-item, .vditor-content'
			},
			thread: thread ?? 1,
			answerSeparators: answerSeparators.split(',').map((s) => s.trim()),
			/** 默认搜题方法构造器 */
			answerer: (elements, ctx) => {
				const titleExtracted = titleTransformWithImages(elements.title);
				const title = titleExtracted.text;
				if (title) {
					return CommonProject.scripts.apps.methods.searchAnswerInCaches(title, async () => {
						await $.sleep((period ?? 3) * 1000);
						return defaultAnswerWrapperHandler(
							answererWrappers,
							await buildZhsAnswerEnv({ answererWrappers, ctx, title: titleExtracted })
						);
					});
				} else {
					throw new Error('题目为空，请查看题目是否为空，或者忽略此题');
				}
			},
			work: {
				optionText: (option: HTMLElement) => extractTextWithImages(option).text,
				type(ctx) {
					const type = ctx.elements.type[0].textContent;
					if (type?.includes('单选') || type?.includes('单项选择')) {
						return 'single';
					} else if (type?.includes('多选') || type?.includes('不定项') || type?.includes('多项选择')) {
						return 'multiple';
					} else if (type?.includes('判断')) {
						return 'judgement';
					} else if (type?.includes('填空') || type?.includes('问答')) {
						return 'completion';
					} else {
						return undefined;
					}
				},
				/** 自定义处理器 */
				async handler(type, answer, option, ctx) {
					if (type === 'judgement' || type === 'single' || type === 'multiple') {
						const input = option.querySelector<HTMLInputElement>('input');
						if (input) {
							// 老版作业页：选项里带原生 input，用 checked 判断是否已选
							if (!input.checked) {
								await clickOptionUntilSelected(
									option,
									() => {
										const cur = option.querySelector<HTMLInputElement>('input');
										return !!cur && !cur.checked;
									},
									(el) => clickElement(remotePage, el)
								);
							}
						} else if (!isOptionChosen(option)) {
							/**
							 * 新版考试答题页（polymas exam-hub）：选项里没有 input，
							 * 选中状态写在 class 上（is-choose），且只认真实鼠标事件序列，
							 * 直接 el.click() 选不上。
							 */
							await clickOptionUntilChosen(option, (el) => clickOptionNatively(remotePage, el));
						}
					} else if (type === 'completion') {
						const editor = option.querySelector('.vditor-reset');
						if (editor) {
							editor.innerHTML = `<p data-block="0">${answer.trim()}</p>`;
						} else {
							const field = option.querySelector<HTMLTextAreaElement>(
								'textarea, input[type="text"], .el-textarea__inner'
							);
							if (field) setNativeValue(field, answer.trim());
						}
					}
				}
			},

			/**
			 * 作业都是一题一题做的，不像其他自动答题一样可以获取全部试卷内容。
			 * 所以只能根据自定义的状态进行搜索结果的显示。
			 */
			onResultsUpdate(current, _, res) {
				// 重试时保留首次作答的完整列表，避免结果面板被局部结果覆盖
				if (current.result && !cfg.silentResults) {
					CommonProject.scripts.workResults.methods.setResults(simplifyWorkResult(res, titleTransform));
				}

				if (current.result?.finish) {
					CommonProject.scripts.apps.methods.addQuestionCacheFromWorkResult(
						simplifyWorkResult([current], titleTransform)
					);
				}
				CommonProject.scripts.workResults.methods.updateWorkStateByResults(res);
			}
		});

	const worker = createWorker();

	/**
	 * 漏题自动重试：只把还没选上答案的题目交给一个新的答题器重新搜一遍，
	 * 已答好的题目不会被重复搜索、也不会被改动。
	 */
	const retryMissingQuestions = async (times: number) => {
		let stats = summarizeHikeQuestions();

		for (let round = 1; round <= times && stats.missing.length && !worker.isClose; round++) {
			// 稍等一下，给页面留出把上次选中态渲染完的时间，再重新取节点
			await $.sleep(1500);
			const roots = getUnansweredQuestionRoots();
			if (!roots.length) break;

			$message.warn({ content: `还有 ${roots.length} 题没答上，开始第 ${round}/${times} 次自动重试`, duration: 4 });
			$console.log(`漏题重试 ${round}/${times}：剩余 ${roots.length} 题`);

			const retryWorker = createWorker({ roots, silentResults: true });
			// 面板上的暂停 / 继续 / 关闭 也要作用到重试中的答题器
			const forward = {
				stop: () => retryWorker.emit('stop'),
				continuate: () => retryWorker.emit('continuate'),
				close: () => retryWorker.emit('close')
			};
			worker.on('stop', forward.stop);
			worker.on('continuate', forward.continuate);
			worker.on('close', forward.close);
			try {
				await retryWorker.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug });
			} catch (e) {
				$console.error(e);
			} finally {
				worker.off('stop', forward.stop);
				worker.off('continuate', forward.continuate);
				worker.off('close', forward.close);
			}

			stats = summarizeHikeQuestions();
		}

		return stats;
	};

	worker.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug }).then(async () => {
		const retryTimes = options.retryTimes ?? 0;
		let stats = summarizeHikeQuestions();

		// 有漏题且开启了重试时才多跑一轮
		if (retryTimes > 0 && stats.missing.length) {
			stats = await retryMissingQuestions(retryTimes);
		}

		$console.log(`作答结束：共 ${stats.total} 题，已选中 ${stats.answered} 题`);

		if (stats.missing.length) {
			const retried = retryTimes > 0 ? `自动重试 ${retryTimes} 次后` : '';
			$message.warn({
				content: `第 ${stats.missing.join('、')} 题${retried}仍没选出答案，请手动处理。`,
				duration: 0
			});
		} else if (isExam) {
			$message.info({
				content: '全部题目已作答（每次选择都会自动保存），请核对后点击「提交试卷」。',
				duration: 0
			});
			if (options.autoSubmit) await submitHikeExamPaper();
		} else {
			$message.info({ content: '作业/考试完成，请自行检查后保存或提交。', duration: 0 });
		}

		worker.emit('done');
		// 答题完成后，题库选项点击才会同步题目，否则会导致题目错乱
		CommonProject.scripts.workResults.cfg.questionPositionSyncHandlerType = 'zhs-hike';
	});

	return worker;
}

/** 智慧树考试页的选项选中态 class */
const HIKE_CHOSEN_CLASSES = ['is-choose', 'is-checked', 'is-selected'];

/** 判断考试页选项是否已被选中 */
function isOptionChosen(option: HTMLElement) {
	return HIKE_CHOSEN_CLASSES.some((c) => option.classList.contains(c));
}

/**
 * 派发完整的鼠标事件序列
 * 智慧树新版考试页的选项只认真实事件序列，单独 el.click() 不会触发选中
 */
function dispatchMouseSequence(el: HTMLElement) {
	const rect = el.getBoundingClientRect();
	const init = {
		bubbles: true,
		cancelable: true,
		/** 不能用沙箱里的 `window`（Proxy）当 view，构造事件时会被内核拒收 */
		view: (document.defaultView || window),
		button: 0,
		clientX: rect.left + rect.width / 2,
		clientY: rect.top + rect.height / 2
	};
	for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
		try {
			trustedDispatch(el, new OrigMouseEvent(type, init));
		} catch {
			// 单个事件类型不可用时跳过，不中断整串序列
		}
	}
}

/** 点击选项：软件环境用 Playwright 真实点击，浏览器内用鼠标事件序列 */
async function clickOptionNatively(remotePage: RemotePage | undefined, el: HTMLElement) {
	if (remotePage) {
		await remotePage.click(el);
	} else {
		dispatchMouseSequence(el);
	}
}

/** 点击选项直到它真的变成选中态，失败时再点内部的文字/图标兜底 */
async function clickOptionUntilChosen(option: HTMLElement, click: (el: HTMLElement) => Promise<void> | void) {
	for (let attempt = 0; attempt < 3 && !isOptionChosen(option); attempt++) {
		try {
			option.scrollIntoView({ block: 'center', inline: 'nearest' });
			await $.sleep(120);
			await click(option);
			await $.sleep(350);
		} catch (e) {}
	}

	if (!isOptionChosen(option)) {
		const inner = option.querySelector<HTMLElement>('.option-content, .CharCode, i');
		if (inner) {
			try {
				dispatchMouseSequence(inner);
				await $.sleep(350);
			} catch (e) {}
		}
	}

	if (!isOptionChosen(option)) {
		$console.warn(`选项未能选中：${(option.innerText || '').trim().slice(0, 30)}`);
	}
}

/** 统计作答情况（填空题等非选项题不参与漏题判断） */
function summarizeHikeQuestions() {
	const items = Array.from(document.querySelectorAll<HTMLElement>('.question-item'));
	const missing: number[] = [];
	let answered = 0;
	items.forEach((item, i) => {
		const options = Array.from(item.querySelectorAll<HTMLElement>('.option-item'));
		if (!options.length) return;
		if (options.some(isOptionChosen)) {
			answered++;
		} else {
			missing.push(i + 1);
		}
	});
	return { total: items.length, answered, missing };
}

/** 取出还没选上答案的题目节点，作为重试答题器的 root */
function getUnansweredQuestionRoots() {
	return Array.from(document.querySelectorAll<HTMLElement>('.question-item')).filter((item) => {
		const options = Array.from(item.querySelectorAll<HTMLElement>('.option-item'));
		return options.length > 0 && !options.some(isOptionChosen);
	});
}

/** 按文案找可点击元素 */
function findClickableByText(text: RegExp, root: Document | HTMLElement = document) {
	return Array.from(root.querySelectorAll<HTMLElement>('button, .el-button, [class*="btn"], [class*="button"]')).find(
		(el) => text.test((el.innerText || '').replace(/\s+/g, ' ').trim())
	);
}

/** 提交试卷（先点「提交试卷」，再在确认弹窗里点「提交试卷」） */
async function submitHikeExamPaper() {
	const submit = findClickableByText(/^提\s*交\s*试\s*卷$/);
	if (!submit) {
		$message.warn({ content: '未找到「提交试卷」按钮，请手动提交。', duration: 0 });
		return;
	}
	// 事件序列 + 原生 click 一起给，避免某个组件只认其中一种
	dispatchMouseSequence(submit);
	trustedClick(submit);
	await $.sleep(1200);

	// 确认弹窗里还有一个「提交试卷」主按钮
	const dialog = document.querySelector<HTMLElement>('.confirm-dialog-component, .el-dialog, .el-message-box');
	const confirm = dialog ? findClickableByText(/^提\s*交\s*试\s*卷$/, dialog) : undefined;
	if (confirm) {
		dispatchMouseSequence(confirm);
		trustedClick(confirm);
		$message.success({ content: '已自动提交试卷，请确认成绩页面。', duration: 0 });
	} else {
		$message.warn({ content: '未找到交卷确认按钮，请手动确认提交。', duration: 0 });
	}
}

/** 给 input/textarea 赋值并触发 input/change，保证 Vue 双向绑定能拿到值 */
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
	const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
	if (setter) setter.call(el, value);
	else el.value = value;
	trustedDispatch(el, new OrigEvent('input', { bubbles: true }));
	trustedDispatch(el, new OrigEvent('change', { bubbles: true }));
}

/**
 * 将秒数转换为小时或分钟
 * @param second 秒
 */
function optimizeSecond(second: number) {
	if (second > 3600) {
		return `${Math.floor(second / 3600)}小时${Math.floor((second % 3600) / 60)}分钟`;
	} else if (second > 60) {
		return `${Math.floor(second / 60)}分钟${second % 60}秒`;
	} else {
		return `${second}秒`;
	}
}

/** 点击元素；有 remotePage 时优先用 Playwright，失败则回退 DOM 点击 */
async function clickElement(remotePage: RemotePage | undefined, el: HTMLElement | null | undefined) {
	if (!el) return;
	if (remotePage) await remotePage.click(el);
	else await safeClick(el);
}

/**
 * 点击选项并确认真的选中。页面重渲染、元素被遮挡或点击被吞掉时自动重试，
 * 避免智慧树答题出现中间某一题选项没选上的情况。
 */
async function clickOptionUntilSelected(
	option: HTMLElement,
	isNotSelected: () => boolean,
	click: (el: HTMLElement) => Promise<void> | void = safeClick
) {
	for (let attempt = 0; attempt < 3 && isNotSelected(); attempt++) {
		try {
			option.scrollIntoView({ block: 'center', inline: 'nearest' });
			await $.sleep(120);
			await click(option);
			await $.sleep(250);
		} catch (e) {}
	}
	if (isNotSelected()) {
		const input = option.querySelector<HTMLInputElement>('input');
		if (input && !input.checked) {
			try {
				input.click();
			} catch (e) {}
			await $.sleep(200);
		}
	}
}

/** 把分钟数格式化为“X小时Y分钟” */
function formatStopDuration(minutes: number) {
	const totalSeconds = Math.round(minutes * 60);
	const h = Math.floor(totalSeconds / 3600);
	const m = Math.floor((totalSeconds % 3600) / 60);
	const s = totalSeconds % 60;
	if (h && m) return `${h}小时${m}分钟`;
	if (h) return `${h}小时`;
	if (m && s) return `${m}分钟${s}秒`;
	if (m) return `${m}分钟`;
	return `${s}秒`;
}

/** 桌面端定时任务下发的「定时停止」覆盖 */
type DesktopStopOverride = { active: boolean; pause: boolean; endAt: number };

/** 上一次已生效的设定，避免每分钟的确认把计时器/提示反复重建 */
let appliedStopKey = '';

/**
 * 连续探测失败次数
 *
 * 扩展也会在普通浏览器里单独使用（没有桌面端），那种环境下 `/hh-autostop` 只会被
 * 站点当作不存在的路径。失败几次之后就不再问，免得每个学习页每分钟发一次无效请求。
 * 桌面端自己启动的浏览器上路由一直在，探测会一直成功，计数保持 0。
 */
let desktopProbeFailures = 0;

const DESKTOP_PROBE_MAX_FAILURES = 3;

/**
 * 向桌面端询问：本浏览器此刻有没有正在执行的定时任务
 *
 * 桌面端用 Playwright 路由拦截 `/hh-autostop`，返回的正是这台浏览器的方案；
 * 不是桌面端启动的浏览器、没有定时任务、或请求失败都返回 null，
 * 此时继续用扩展自己保存的 `stopTimeMinutes`。
 */
async function fetchDesktopStopOverride(): Promise<DesktopStopOverride | null> {
	if (desktopProbeFailures >= DESKTOP_PROBE_MAX_FAILURES) return null;
	try {
		const res = await request('/hh-autostop', { type: 'fetch', method: 'get' });
		/** 桌面端的应答一定带 environment 标记；不是它的应答就当作没有桌面端 */
		if (!res || res.environment !== 'playwright') {
			desktopProbeFailures = DESKTOP_PROBE_MAX_FAILURES;
			return null;
		}
		desktopProbeFailures = 0;
		if (!res.autoStop || !res.autoStop.active) return null;

		/** 桌面方案「到点不处理」：任务期间连扩展自己的定时停止也不要用 */
		if (!res.autoStop.pause) return { active: true, pause: false, endAt: 0 };

		const endAt = Number(res.autoStop.endAt) || 0;
		if (endAt <= 0) return null;
		return { active: true, pause: true, endAt };
	} catch {
		/** 普通脚本环境（没有桌面端）请求会失败；下次再试，连续失败就停手 */
		desktopProbeFailures++;
		return null;
	}
}

/**
 * 应用「定时停止」
 *
 * - 桌面定时任务期间：按桌面方案的截止时间倒计时（方案要求「到点不处理」时完全不计时）；
 * - 其余时候：按扩展自己保存的 `stopTimeMinutes`。
 *
 * 每 20 秒重新确认一次（与桌面调度节拍一致）：任务开始、方案在运行中被加长/缩短/关闭
 * 都能在同样的时间内跟上，不会出现「桌面已经改成不处理、扩展还按旧时间暂停」。
 */
async function applyAutoStop(configMinutes: number): Promise<void> {
	try {
		const minutes = parseFloat(String(configMinutes));
		const override = await fetchDesktopStopOverride();

		const key =
			override && override.active
				? override.pause
					? `desktop:${override.endAt}`
					: 'desktop:none'
				: `config:${isFinite(minutes) && minutes > 0 ? minutes : 0}`;
		if (key === appliedStopKey) return;

		if (!override || !override.active) {
			/** 回到扩展自己的设置；0 会清掉正在走的计时 */
			autoStop(minutes);
		} else if (!override.pause) {
			autoStop(0);
			state.study.stopMessage = $message.info({
				duration: 0,
				content: '桌面定时任务进行中：方案设置了到点不处理，本页的定时停止已关闭'
			});
		} else {
			/** 用剩余的分钟数交给原来的倒计时：到点与桌面方案一致，不会提前暂停 */
			const remainMinutes = (override.endAt - Date.now()) / 60000;
			autoStop(remainMinutes > 0 ? remainMinutes : 0, { desktop: true });
		}

		/** 真正生效之后才记账：中途出错下次还能重试 */
		appliedStopKey = key;
	} catch {
		/** 定时停止只是辅助，出错不能影响刷课主流程 */
	}
}

function autoStop(stopTime: string | number, opts?: { desktop?: boolean }) {
	clearInterval(state.study.stopInterval);
	state.study.stopMessage?.remove();
	const minutes = parseFloat(String(stopTime));
	if (!isFinite(minutes) || minutes <= 0) return;

	let stopCount = Math.round(minutes * 60);
	state.study.stopInterval = setInterval(() => {
		if (stopCount > 0) {
			// 如果有弹窗验证码则暂停自动停止的计时
			if (getPopupCaptcha() === null) {
				stopCount--;
			}
		} else {
			clearInterval(state.study.stopInterval);
			state.study.stop = true;
			$el<HTMLVideoElement>('video')?.pause();
			$modal.alert({ content: '脚本暂停，已获得今日平时分，如需继续观看，请刷新页面。' });
		}
	}, 1000);

	const date = new Date();
	date.setSeconds(date.getSeconds() + Math.round(minutes * 60));
	state.study.stopMessage = $message.info({
		duration: 0,
		content: opts?.desktop
			? `桌面定时任务将在 ${date.toLocaleTimeString()} 暂停（${formatStopDuration(minutes)}后）`
			: `在 ${date.toLocaleTimeString()} 脚本将自动暂停（${formatStopDuration(minutes)}后）`
	});
}
/** 固定视频进度 */
function fixProcessBar() {
	const bar = document.querySelector<HTMLElement>('.controlsBar');
	if (bar) {
		bar.style.display = 'block';
		// 适配 wisdomh5
		bar.style.zIndex = '2';
		bar.style.overflow = '';
	}
}

function closeDialogRead() {
	const div = document.querySelector<HTMLElement>('.dialog-read');
	if (div) {
		div.style.display = 'none';
	}
}

function finishAlert() {
	$modal.alert({
		content: '检测到当前视频全部播放完毕，如果还有未完成的视频请刷新重试，或者打开复习模式。'
	});
}
