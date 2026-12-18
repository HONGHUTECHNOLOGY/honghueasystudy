import { SimplifyWorkResult, WorkerEvents, WorkResult } from '@honghu/core';
import { $ui, $message, MessageElement, Script, h, CommonEventEmitter, cors, $elements } from 'easy-us';
import { CommonProject, aiQuestionCardEnabled, buildQuestionCardImage } from '../projects/common';
import { CommonWorkOptions, workPreCheckMessage } from '.';
import { setExtensionAutomation } from './automation-state';

export let globalControlPanel: HTMLElement | null = null;

/**
 * 通用作业考试工具方法
 */
export function commonWork(
	script: Script,
	options: {
		start_delay_seconds?: number;
		enable_control_panel?: boolean;
		/** 没有题库配置也照常开始（平台自带内置题库时用） */
		allowEmptyAnswerer?: boolean;
		workerProvider: (opts: CommonWorkOptions) => CommonEventEmitter<WorkerEvents> | undefined;
		beforeRunning?: () => void | Promise<void>;
		onRestart?: () => void | Promise<void>;
		onWorkerCreated?: (worker: CommonEventEmitter<WorkerEvents>) => void | Promise<void>;
	}
) {
	// 置顶当前脚本
	CommonProject.scripts.render.methods.pin(script);
	let worker: CommonEventEmitter<WorkerEvents> | undefined;

	/**
	 * 是否已经按下了开始按钮
	 */
	let startBtnPressed = false;
	/**
	 * 是否检查失败
	 */
	let checkFailed = false;

	/**
	 * 是否正在运行
	 */
	let running = false;

	/**
	 * 当前运行的序号。
	 *
	 * 「重新答题」会先让旧 worker 停止再创建新 worker，旧 worker 迟到的 done 事件
	 * 不能把新任务刚点亮的流光关掉，所以只有最后一次运行结束才熄灭。
	 */
	let runSeq = 0;

	/** 显示答题控制按钮 */
	const createWorkControlPanel = () => {
		const { controlBtn, restartBtn, startBtn } = createWorkerControl({
			workerProvider: () => worker,
			onStart: async () => {
				startBtnPressed = true;
				if (checkMessage instanceof MessageElement) {
					checkMessage.remove();
				}
				await closeAnswerWrapperEmptyWarning();
				start();
			},
			onRestart: async () => {
				worker?.emit('close');
				await options.onRestart?.();
				start();
			}
		});

		startBtn.style.flex = '1';
		startBtn.style.padding = '4px';
		restartBtn.style.flex = '1';
		restartBtn.style.padding = '4px';
		controlBtn.style.flex = '1';
		controlBtn.style.padding = '4px';

		const container = h(
			'div',
			{ style: { marginTop: '12px', display: 'flex' } },
			running ? [controlBtn, restartBtn] : [startBtn]
		);

		globalControlPanel = container;

		return { container, startBtn, restartBtn, controlBtn };
	};
	const workResultPanel = () => CommonProject.scripts.workResults.methods.createWorkResultsPanel();

	const sync_script = [script];
	if (options.enable_control_panel) {
		sync_script.push(CommonProject.scripts.workResults);
	}

	for (const script of sync_script) {
		script.on('render', () => {
			let gotoSettingsBtnContainer: string | HTMLElement = '';
			if (checkFailed) {
				const gotoSettingsBtn = $ui.button('前往设置题库配置', {
					className: 'base-style-button',
					style: { flex: '1', padding: '4px' }
				});
				gotoSettingsBtn.style.flex = '1';
				gotoSettingsBtn.style.padding = '4px';
				gotoSettingsBtn.onclick = () => {
					CommonProject.scripts.render.methods.pin(CommonProject.scripts.settings);
				};
				gotoSettingsBtnContainer = h('div', { style: { display: 'flex' } }, [gotoSettingsBtn]);
			}

			script.panel?.body?.replaceChildren(
				h('div', { style: { marginTop: '12px' } }, [
					gotoSettingsBtnContainer,
					...(options.enable_control_panel ? [globalControlPanel || createWorkControlPanel().container] : []),
					workResultPanel()
				])
			);
		});
	}

	const workOptions = CommonProject.scripts.settings.methods.getWorkOptions();

	/**
	 * 检查题库是否配置，并询问是否开始答题
	 */
	let checkMessage = workPreCheckMessage({
		allowEmptyAnswerer: options.allowEmptyAnswerer,
		onrun: () => startBtnPressed === false && start(),
		onclose: (_, closedMsg) => (checkMessage = closedMsg),
		onNoAnswererWrappers: () => {
			checkFailed = true;
		},
		...workOptions,
		start_delay_seconds: options.start_delay_seconds
	});

	const start = async () => {
		await options.beforeRunning?.();
		running = true;
		const seq = ++runSeq;
		setExtensionAutomation(true, script.fullName());
		try {
			worker = options.workerProvider(workOptions);
		} catch (e) {
			// 创建 worker 就抛错时不会有 done 事件，必须立刻熄灭，否则光效会一直挂着
			setExtensionAutomation(false, script.fullName());
			throw e;
		}

		if (worker) {
			options.onWorkerCreated?.(worker);
		} else {
			setExtensionAutomation(false, script.fullName());
		}

		const { container, controlBtn } = createWorkControlPanel();
		// 更新状态
		script.panel?.body?.replaceChildren(container, workResultPanel());

		worker?.once('done', () => {
			running = false;
			globalControlPanel = null;
			controlBtn.disabled = true;
			/*
			 * 答题结束必须主动熄灭流光。
			 *
			 * 桌面端按「扩展上报的心跳租约」常显（每 20 秒续租一次），只要脚本不报
			 * active=false，光效就会一直亮着 —— 此前作业/考试答完后脚本已停，边框却还在。
			 */
			if (seq === runSeq) setExtensionAutomation(false, script.fullName());
		});
	};
}

/**
 * 答题控制
 */
export function createWorkerControl(options: {
	workerProvider: () => CommonEventEmitter<WorkerEvents> | undefined;
	onStart: () => void;
	onRestart: () => void;
}) {
	let stop = false;
	let stopMessage: MessageElement | undefined;
	const startBtn = $ui.button('开始答题');
	const restartBtn = $ui.button('重新答题');
	const controlBtn = $ui.button('暂停');

	startBtn.onclick = () => {
		startBtn.remove();
		options.onStart();
	};
	restartBtn.onclick = () => {
		// 重新答题时，清除暂停提示
		stopMessage?.remove();
		options.onRestart();
	};
	controlBtn.onclick = () => {
		stop = !stop;
		const worker = options.workerProvider();
		worker?.emit?.(stop ? 'stop' : 'continuate');
		controlBtn.value = stop ? '继续' : '暂停';
		if (stop) {
			stopMessage = $message.warn({ duration: 0, content: '暂停中...' });
		} else {
			stopMessage?.remove();
		}
	};

	return { startBtn, restartBtn, controlBtn };
}

/**
 * 判断图片是否是题目里值得发送的有效图片（过滤 <=32px 的小图标）
 *
 * 没有尺寸信息的图片（公式图常见，可能尚未加载完成）一律保留，
 * 只过滤明确很小的装饰性图标。
 */
export function isMeaningfulQuestionImage(img: HTMLImageElement): boolean {
	const w = img.naturalWidth || img.width || 0;
	const h = img.naturalHeight || img.height || 0;
	return !(w && h && w <= 32 && h <= 32);
}

/**
 * MathJax 特殊符号归一化表（NFKC 不覆盖的数学符号 → ASCII/去除）
 */
const MATH_SYMBOL_MAP: Record<string, string> = {
	'′': "'",
	'″': "''",
	'⁡': '',
	'−': '-',
	'⋅': '*',
	'×': '*',
	'÷': '/'
};
const MATH_SYMBOL_RE = new RegExp(`[${Object.keys(MATH_SYMBOL_MAP).join('')}]`, 'g');

/**
 * 将 MathJax v3 SVG 公式（mjx-container）线性化为纯文本
 *
 * 原理：SVG 输出保留了 MathML 结构镜像（`g[data-mml-node]`），
 * 每个字形为 `path[data-c="Unicode码位hex"]`（部分配置下为 `use[data-c]`）。
 * 产出形如 `H^{'}(x)=f(k(x))-f(h(x))`、`∫_{a}^{x}f(t)dt`，供题库文本模糊匹配。
 * 未知节点退化为子节点顺序拼接（fail-open）。
 */
export function extractMathJaxText(container: Element): string {
	const math = container.querySelector('g[data-mml-node="math"]');
	return math ? mmlNodeText(math) : '';
}

function mmlNodeText(node: Element): string {
	const type = node.getAttribute('data-mml-node');
	const kids = Array.from(node.children).filter((c) => c.hasAttribute('data-mml-node'));
	const at = (i: number) => (kids[i] ? mmlNodeText(kids[i]) : '');

	switch (type) {
		case 'mi':
		case 'mo':
		case 'mn':
		case 'mtext': {
			const chars: string[] = [];
			node.querySelectorAll('path[data-c],use[data-c]').forEach((p) => {
				chars.push(String.fromCodePoint(parseInt(p.getAttribute('data-c') || '0', 16)));
			});
			return chars
				.join('')
				.normalize('NFKC')
				.replace(MATH_SYMBOL_RE, (c) => MATH_SYMBOL_MAP[c] ?? c);
		}
		case 'msup':
			return `${at(0)}^{${at(1)}}`;
		case 'msub':
			return `${at(0)}_{${at(1)}}`;
		case 'msubsup':
			return `${at(0)}_{${at(1)}}^{${at(2)}}`;
		case 'mfrac':
			return `(${at(0)})/(${at(1)})`;
		case 'msqrt':
			return `√(${kids.map(mmlNodeText).join('')})`;
		case 'mroot':
			return `√[${at(1)}](${at(0)})`;
		case 'munder':
			return `${at(0)}_{${at(1)}}`;
		case 'mover':
			return `${at(0)}^{${at(1)}}`;
		case 'munderover':
			return `${at(0)}_{${at(1)}}^{${at(2)}}`;
		case 'mspace':
			return ' ';
		default:
			// math / mrow / mstyle / 未知节点：顺序拼接
			return kids.map(mmlNodeText).join('');
	}
}

/** detached 元素无法 getComputedStyle 时的块级标签兜底（对齐 innerText 的块级换行） */
const BLOCK_TAGS = new Set([
	'ADDRESS',
	'ARTICLE',
	'ASIDE',
	'BLOCKQUOTE',
	'DD',
	'DIV',
	'DL',
	'DT',
	'FIELDSET',
	'FIGCAPTION',
	'FIGURE',
	'FOOTER',
	'FORM',
	'H1',
	'H2',
	'H3',
	'H4',
	'H5',
	'H6',
	'HEADER',
	'HR',
	'LI',
	'MAIN',
	'NAV',
	'OL',
	'P',
	'PRE',
	'SECTION',
	'TABLE',
	'TBODY',
	'TD',
	'TFOOT',
	'TH',
	'THEAD',
	'TR',
	'UL'
]);

/** 获取元素 display；detached 元素或异常时返回空字符串 */
function getElementDisplay(el: HTMLElement): string {
	try {
		const view = el.ownerDocument?.defaultView;
		if (view && el.isConnected) return view.getComputedStyle(el).display;
	} catch {
		// 忽略
	}
	return '';
}

/** 文本节点规范化：把源码缩进、Tab、换行折叠为单个空格 */
function normalizeTextNode(text: string): string {
	return text.replace(/\s+/g, ' ');
}

/** 块级元素判断：已挂载元素优先使用 computedStyle，detached 元素回退到标签表 */
function isBlockElement(el: HTMLElement, display: string): boolean {
	if (display) return display !== 'contents' && !display.startsWith('inline');
	return BLOCK_TAGS.has(el.tagName);
}

/** 提取结果收尾格式化：折叠空白、清理语义换行两侧空白、合并连续换行 */
export function formatExtractedText(raw: string): string {
	return raw
		.replace(/[^\S\n]+/g, ' ')
		.replace(/ *\n */g, '\n')
		.replace(/\n{2,}/g, '\n')
		.trim();
}

export interface ExtractTextOptions {
	/** 额外的图片过滤（如 zhs 选项需排除按钮图片）；返回 false 则跳过该图 */
	imgFilter?: (img: HTMLImageElement) => boolean;
}

/**
 * 结构化 DOM 遍历：提取文本与图片 URL
 *
 * 替代旧的 `optimizationElementWithImage(...).innerText` 链路：
 * - 不改造 DOM、不读 innerText、不用正则。
 * - `text` 产出原始 URL 文本（URL 两侧加空格分隔，避免相邻 URL 拼接）。
 * - `images` 额外返回按文档顺序的有效图片 URL 数组（自动过滤 <=32px 小图标）。
 * - 跳过 `display:none` 的元素（模拟 innerText 对非渲染节点的跳过）。
 * - 对 detached 元素（如 zhs 由 JSON HTML 构建的 div）同样适用。
 * - MathJax 公式（mjx-container）线性化为纯文本（见 {@link extractMathJaxText}）。
 */
export function extractTextWithImages(
	root: HTMLElement,
	opts?: ExtractTextOptions
): { text: string; images: string[] } {
	const parts: string[] = [];
	const images: string[] = [];
	const walk = (node: Node) => {
		if (node.nodeType === Node.TEXT_NODE) {
			parts.push(normalizeTextNode(node.textContent || ''));
			return;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) return;
		const el = node as HTMLElement;
		if (el.tagName === 'IMG') {
			const img = el as HTMLImageElement;
			if (!isMeaningfulQuestionImage(img)) return;
			if (opts?.imgFilter && !opts.imgFilter(img)) return;
			const url = img.src || img.currentSrc || img.getAttribute('data-src') || '';
			if (!url) return;
			if (!/^(https?:|data:image)/i.test(url)) return;
			parts.push(` ${url} `);
			if (!images.includes(url)) images.push(url);
			return;
		}
		// MathJax v3 SVG 公式（zhs 等平台公式题的新渲染方式）：线性化为纯文本，不再递归内部 SVG
		if (el.tagName === 'MJX-CONTAINER') {
			const formula = extractMathJaxText(el);
			if (formula) parts.push(` ${formula} `);
			return;
		}
		if (el.tagName === 'BR') {
			parts.push('\n');
			return;
		}

		const display = getElementDisplay(el);
		if (display === 'none') return;

		const block = isBlockElement(el, display);
		if (block) parts.push('\n');
		for (const child of Array.from(el.childNodes)) walk(child);
		if (block) parts.push('\n');
	};
	walk(root);
	return { text: formatExtractedText(parts.join('')), images };
}

/**
 * 图片识别，将图片链接追加到 text 中
 * 返回一个克隆的节点
 *
 * @deprecated 新代码请使用 {@link extractTextWithImages}，不改造 DOM 且支持 MathJax 线性化
 */
export function optimizationElementWithImage(root: HTMLElement, clone_node: boolean = false): HTMLElement {
	const clone = clone_node ? (root.cloneNode(true) as HTMLElement) : root;
	for (const img of Array.from(clone.querySelectorAll('img'))) {
		// 如果已经存在识别结果，则不处理
		if (
			Array.from(img.parentElement!.querySelectorAll('span')).some(
				(e) => e.style.fontSize === '0px' && e.textContent?.includes(img.src)
			)
		) {
			continue;
		}

		const src = document.createElement('span');
		src.innerText = img.src;
		// 隐藏图片，但不影响 innerText 的获取
		src.style.fontSize = '0px';
		img.after(src);
	}
	return clone;
}

/**
 * 收集题目（题干 + 选项）里的图片地址
 *
 * 题干提取走的是 `innerText`，图片在文字里只是一段 URL；那串地址对模型毫无意义。
 * 这里只负责「有哪些图」，下载、压缩、转 base64 交给宿主注册的解析器
 * （见 `setQuestionImageResolver`），最后由核心层以多模态 `image_url` 段附在消息里。
 *
 * 默认收 6 张：题干 1 张 + 四个选项各 1 张才是完整的一题，收 4 张会丢掉最后一个
 * 选项的图，模型等于少一个选项可选。
 *
 * 过滤掉小图标：选项前的对勾、装饰性 png 既占 token 又干扰模型。
 */
export function collectQuestionImages(elements: (HTMLElement | undefined | null)[], limit = 6): string[] {
	const urls: string[] = [];
	for (const el of elements) {
		if (!el) continue;
		for (const img of Array.from(el.querySelectorAll('img'))) {
			/** 和 `optimizationElementWithImage` 注入题干的那段文本保持同一个地址，才能精确删掉 */
			const src = img.src || img.currentSrc || img.getAttribute('data-src') || '';
			if (!src || !/^(https?:|data:image)/i.test(src)) continue;
			/** 没有尺寸信息的图片（公式图常见）一律保留，只过滤明确很小的图标 */
			if (!isMeaningfulQuestionImage(img)) continue;
			if (!urls.includes(src)) urls.push(src);
			if (urls.length >= limit) return urls;
		}
	}
	return urls;
}

/** 单次提问附带题目图片上限的兜底值 */
export const DEFAULT_ANSWER_IMAGES_LIMIT = 30;

/** 单次提问附带的题目图片上限（张），由全局设置控制 */
export function answerImagesLimit(): number {
	try {
		const raw = Number((CommonProject.scripts.settings.cfg as any)?.answerImagesLimit);
		if (Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
	} catch {}
	return DEFAULT_ANSWER_IMAGES_LIMIT;
}

/** 题型中文名：题目卡片与提示词共用 */
export const QUESTION_TYPE_LABELS: Record<string, string> = {
	single: '单选题',
	multiple: '多选题',
	judgement: '判断题',
	completion: '填空题',
	reader: '阅读理解',
	fill: '完形填空',
	line: '连线题',
	unknown: '未标注题型'
};

/**
 * 构造题库/AI 请求环境（题干、选项、图片、题目卡片）
 *
 * 统一的带图题入口：
 * - 题干/选项里的图片 URL 原样保留在文本里（与 `extractTextWithImages` 的文本一致），
 *   请求阶段由核心层替换为「［图片N］」并附带多模态图片；
 * - 一题多图 + 已启用 AI 答题时合成一张「题目卡片」，避免模型把图和选项配错；
 * - 图片张数受「每次提问附带的题目图片上限」控制。
 */
export async function buildAnswererEnv(params: {
	answererWrappers?: any[];
	type?: string;
	title: string;
	titleImages?: string[];
	optionTexts?: string[];
	optionImages?: string[];
	imagesLimit?: number;
	typeLabel?: string;
	/** 追加到 AI 提示词里的订正提示（如：这题上次选 X 是错的，要重做） */
	reanswerHint?: string;
}): Promise<{
	type: string;
	title: string;
	options: string;
	images: string[];
	imagesLimit: number;
	questionCard?: string;
	reanswerHint?: string;
}> {
	const limit =
		typeof params.imagesLimit === 'number' && params.imagesLimit >= 1
			? Math.floor(params.imagesLimit)
			: answerImagesLimit();
	const allUrls: string[] = [];
	for (const url of [...(params.titleImages || []), ...(params.optionImages || [])]) {
		if (typeof url === 'string' && url && !allUrls.includes(url)) allUrls.push(url);
	}
	const images = allUrls.slice(0, limit);
	const optionTexts = (params.optionTexts || []).map((text) => String(text ?? ''));
	const type = params.type || 'unknown';
	const hasAiWrapper = (params.answererWrappers || []).some((wrapper) => wrapper && wrapper.name === 'AI答题');
	let questionCard: string | undefined;
	if (images.length >= 2 && hasAiWrapper && aiQuestionCardEnabled()) {
		questionCard = await buildQuestionCardImage({
			title: params.title,
			options: optionTexts,
			imageUrls: images,
			typeLabel: params.typeLabel || QUESTION_TYPE_LABELS[type] || QUESTION_TYPE_LABELS.unknown
		}).catch(() => undefined);
	}
	return {
		type,
		title: params.title,
		options: optionTexts.join('\n'),
		images,
		imagesLimit: limit,
		...(questionCard ? { questionCard } : {}),
		...(params.reanswerHint ? { reanswerHint: params.reanswerHint } : {})
	};
}

/**
 * 创建一个不可见的文本节点，追加到图片后面，便于文本获取
 */
export function createUnVisibleTextOfImage(img: HTMLImageElement) {
	const src = document.createElement('span');
	src.innerText = img.src;
	// 隐藏图片，但不影响 innerText 的获取
	src.style.fontSize = '0px';
	img.after(src);
}

/**
 * 将单个 {@link WorkResult} 转换成 {@link SimplifyWorkResult}
 *
 * @param titleTransform 标题处理方法：在答题时使用相同的处理方法，可以使答题结果显示的题目与搜题的题目保持一致
 * @param index 题目序号（作为 titleTransform 的第二个参数），默认 0
 */
export function simplifyWorkResultItem(
	wr: WorkResult<any>,
	titleTransform?: (title: (HTMLElement | undefined)[], index: number) => string,
	index = 0
): SimplifyWorkResult {
	const question =
		titleTransform?.(wr.ctx?.elements.title || [], index) ||
		wr.ctx?.elements.title
			?.map((e) => e?.innerText.trim())
			.filter(Boolean)
			.join('<br>') ||
		'';
	return {
		requested: wr.requested,
		resolved: wr.resolved,
		error: wr.error,
		type: wr.ctx?.type,
		question,
		finish: wr.result?.finish,
		searchInfos:
			wr.ctx?.searchInfos.map((sr) => ({
				error: sr.error,
				name: sr.name,
				homepage: sr.homepage,
				results: sr.results.map((ans) => [ans.question, ans.answer, ans.extra_data || {}])
			})) || []
	};
}

/** 将 {@link WorkResult} 转换成 {@link SimplifyWorkResult} */
export function simplifyWorkResult(
	results: WorkResult<any>[],
	/**
	 * 标题处理方法
	 * 在答题时使用相同的处理方法，可以使答题结果显示的题目与搜题的题目保持一致
	 */
	titleTransform?: (title: (HTMLElement | undefined)[], index: number) => string
): SimplifyWorkResult[] {
	return results.map((wr, index) => simplifyWorkResultItem(wr, titleTransform, index));
}

/**
 * 动态答题器结果 upsert：检测到题目即在结果面板占位（等待搜索中），
 * 随后每次状态推进（等待答题中→已答题/失败）原地更新。
 * 供动态流程（一题一题加载）的 onQuestionDetected 与 onResultsUpdate 共同调用，
 * 解决全部流程结束后才显示结果、用户对过程无感知的问题。
 */
export function updateDynamicResult(
	current: WorkResult<any>,
	titleTransform?: (title: (HTMLElement | undefined)[], index: number) => string
) {
	return CommonProject.scripts.workResults.methods.append(simplifyWorkResultItem(current, titleTransform));
}

/**
 * 动态答题器提示（一题一题动态作答的作业/考试）：
 * 常驻提示用户在答题过程中不要手动切换题目，防止答题与搜索结果错乱；
 * worker 完成（done）或被关闭（close）时自动移除。
 */
export function dynamicWorkTips(worker: CommonEventEmitter<WorkerEvents>) {
	const msg = $message.warn({
		content: '正在逐题自动答题，过程中请勿手动切换题目，防止答题与搜索结果错乱。',
		duration: 0
	});
	worker.once('done', () => msg?.remove());
	worker.once('close', () => msg?.remove());
}

/**
 * 从题目中移除指定的冗余词
 */
export function removeRedundantWords(str: string, words: string[]) {
	for (const word of words.map((w) => w.trim())) {
		str = str.replace(word, '');
	}
	return str;
}

let answererWrapperUnsetMessage: MessageElement | undefined;

export const answerWrapperEmptyWarning = cors.defineTopFunction((duration: number) => {
	const setting = h('button', { className: 'base-style-button-secondary' }, '通用-全局设置');
	setting.onclick = () => {
		CommonProject.scripts.render.methods.pin(CommonProject.scripts.settings);
		setTimeout(() => {
			$elements.root?.querySelector<HTMLElement>('[value="点击配置"]')?.click();
		}, 500);
	};

	/**
	 * 精准提示
	 *
	 * 「填了 AI 配置」和「启用了 AI」是两件事：只有点过「启用」，AI 才会被写成
	 * `AI答题` 条目进 `answererWrappers`，而所有平台的自动答题只看这个数组。
	 * 原来一律提示「你还没设置题库」，用户明明填好了 AI 却被要求去配题库，根本对不上。
	 */
	let content: any[] = ['你还没设置题库，无法自动答题，请切换到 ', setting, ' 页面进行配置。'];
	try {
		const scripts: any = CommonProject.scripts;
		const aiCfg: any = scripts.aiSettings?.cfg || {};
		const cfg: any = scripts.settings?.cfg || {};
		const wrappers: any[] = cfg.answererWrappers || [];
		const hasAiWrapper = wrappers.some((aw) => aw && aw.name === 'AI答题');
		const aiDisabled = (cfg.disabledAnswererWrapperNames || []).includes('AI答题');
		const aiFilled = !!(aiCfg.aiEndpoint && aiCfg.aiApiKey && aiCfg.aiModel);

		if (aiFilled && !hasAiWrapper) {
			const aiBtn = h('button', { className: 'base-style-button-secondary' }, 'AI 答题配置');
			aiBtn.onclick = () => CommonProject.scripts.render.methods.pin(CommonProject.scripts.aiSettings);
			content = ['AI 配置已经填好，但还没点「启用」，所以无法自动答题。请到 ', aiBtn, ' 页面点击「启用」。'];
		} else if (hasAiWrapper && aiDisabled) {
			content = ['AI 答题被「禁用」了，无法自动答题。请到 ', setting, ' 的题库列表里取消禁用。'];
		}
	} catch (err) {
		// 读配置失败就沿用默认文案，提示本身不能把流程打断
		console.log('生成题库未配置提示失败', err);
	}

	answererWrapperUnsetMessage?.remove();
	answererWrapperUnsetMessage = $message.warn({
		content: h('span', {}, content),
		duration: duration
	});
});

export const closeAnswerWrapperEmptyWarning = cors.defineTopFunction(() => {
	answererWrapperUnsetMessage?.remove();
	answererWrapperUnsetMessage = undefined;
});
