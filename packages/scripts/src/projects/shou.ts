import md5 from 'md5';
import { CommonEventEmitter, Project, Script, $, $message, $ui } from 'easy-us';
import {
	createDefaultQuestionResolver,
	defaultAnswerWrapperHandler,
	SearchInformation,
	WorkerEvents,
	WorkResult
} from '@honghu/core';
import { CommonProject } from './common';
import { $console } from './background';
import { CommonWorkOptions } from '../utils';
import { commonWork, simplifyWorkResult } from '../utils/work';
import { waitFor } from '../utils/study';
import SHOU_BANK from './shou-bank.json';
import { pickAnswerTexts, YoocBankEntry } from './yooc-bank-match';

/**
 * 高校思政课在线练习/考试系统（222.73.57.153:6571）
 *
 * 上海海洋大学马院课程（中国近现代史纲要等）的在线练习与考试页面。
 * 页面结构（practiceSubject.html / exam.html 共用）：
 * - 整卷题目一次性渲染在同一个页面，分单选、多选、判断、填空四个区域；
 * - 试卷数据挂在页面全局变量 `data` 上，题目项字段含 id、title、options、standardAnswer；
 * - 练习页 standardAnswer 为明文答案，考试页 standardAnswer 为
 *   `md5(encodeURIComponent(answer))`，单选/多选/判断可在本地穷举还原；
 * - 选项是 label 内的原生 input，父级 div 的 onclick 会读取选中状态并回写 `data.*.answer`；
 *   填空 input 的 oninput 会把输入回写到 `data.tiankong.children[].answer`；
 * - 练习页「查看解析」和考试页「提交答卷」都会先弹 confirm，再走各自的提交逻辑。
 */

type ShouSectionKey = 'danxuan' | 'duoxuan' | 'panduan' | 'tiankong';
type ShouResolverType = 'single' | 'multiple' | 'judgement' | 'completion';

type ShouQuestion = {
	id: string;
	sequenceNo: string;
	title: string;
	score: string;
	options?: string;
	answer?: string;
	standardAnswer?: string;
	answerList?: Array<{ id: string; title: string }>;
	children?: Array<{ sequenceNo: string; title: string; id?: string }>;
};

type ShouSection = {
	type: string;
	number: string;
	score: string;
	children: ShouQuestion[];
};

type ShouPaper = {
	paperName?: string;
	danxuan?: ShouSection;
	duoxuan?: ShouSection;
	panduan?: ShouSection;
	tiankong?: ShouSection;
	[key: string]: unknown;
};

const SECTION_KEYS: ShouSectionKey[] = ['danxuan', 'duoxuan', 'panduan', 'tiankong'];

const SECTION_TITLES: Record<ShouSectionKey, string> = {
	danxuan: '单选题',
	duoxuan: '多选题',
	panduan: '判断题',
	tiankong: '填空题'
};

const SECTION_CONTAINERS: Record<ShouSectionKey, string> = {
	danxuan: '#danxuan_content',
	duoxuan: '#duoxuan_content',
	panduan: '#panduan_content',
	tiankong: '#tiankong_content'
};

const MD5_RE = /^[a-f0-9]{32}$/i;

function isExamPage() {
	return /\/file\/student\/html\/exam\.html(?:[?#]|$)/.test(location.href);
}

function getMode(): 'practice' | 'exam' {
	return isExamPage() ? 'exam' : 'practice';
}

function toResolverType(key: ShouSectionKey): ShouResolverType {
	switch (key) {
		case 'duoxuan':
			return 'multiple';
		case 'panduan':
			return 'judgement';
		case 'tiankong':
			return 'completion';
		default:
			return 'single';
	}
}

/** 读取页面全局试卷数据（页面脚本以 var data 声明） */
function readPaper(): ShouPaper | undefined {
	const paper = (window as any).data;
	return paper && typeof paper === 'object' ? (paper as ShouPaper) : undefined;
}

function countQuestions(paper: ShouPaper) {
	return SECTION_KEYS.reduce((sum, key) => sum + (paper[key]?.children?.length || 0), 0);
}

function isCommitted() {
	if ((window as any).hasCommit === true) return true;
	return !!document.querySelector(
		'#danxuan_content input[disabled], #duoxuan_content input[disabled], #panduan_content input[disabled], #tiankong_content input[disabled]'
	);
}

function renderedQuestionCount() {
	return SECTION_KEYS.reduce((sum, key) => {
		return sum + document.querySelectorAll(`${SECTION_CONTAINERS[key]} .container_common_content_item`).length;
	}, 0);
}

function readDisplayedScore() {
	const el = document.querySelector<HTMLElement>('.score_content_number, .exam_score_content_number');
	return (el?.innerText || el?.textContent || '').trim();
}

function isExamScoreVisible() {
	const box = document.querySelector<HTMLElement>('.exam_score');
	if (!box) return false;
	const style = window.getComputedStyle(box);
	return style.display !== 'none' && visible(box) && readDisplayedScore() !== '';
}

function visible(el: HTMLElement) {
	return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
}

/** 选项题干归一化（去掉字母前缀、空白与标点） */
function normalizeText(input: string) {
	return String(input)
		.replace(/^[A-Za-z][.、．]\s*/, '')
		.replace(/[\s\u3000]+/g, '')
		.replace(/[，,、；;：:。.？?！!“”"'‘’·…—\-_()（）]/g, '')
		.toLowerCase();
}

function normalizeMultiple(raw: string) {
	return (raw || '')
		.toUpperCase()
		.replace(/[^A-Z]/g, '')
		.split('')
		.sort()
		.join('');
}

function normalizeJudgement(raw: string): '正确' | '错误' | undefined {
	const s = String(raw || '')
		.trim()
		.toLowerCase()
		.replace(/[\s。.!！]/g, '');
	if (['正确', '对', '√', 't', 'true', '是', '1', 'a'].includes(s)) return '正确';
	if (['错误', '错', '×', 'x', 'f', 'false', '否', '0', 'b'].includes(s)) return '错误';
	return undefined;
}

function optionLetters(item: ShouQuestion) {
	const count = (item.options || '').split('|').filter((s) => s !== '').length || 4;
	return Array.from({ length: Math.min(count, 26) }, (_, i) => String.fromCharCode(65 + i));
}

/**
 * 考试页 standardAnswer 是 `md5(encodeURIComponent(answer))`：
 * 单选/多选/判断的候选集合很小，直接在本地穷举还原明文答案。
 */
function bruteForceHash(hash: string, key: ShouSectionKey, item: ShouQuestion): string | undefined {
	const target = hash.toLowerCase();
	const digest = (value: string) => md5(encodeURIComponent(value));

	if (key === 'panduan') {
		for (const cand of ['正确', '错误']) {
			if (digest(cand) === target) return cand;
		}
		return undefined;
	}

	const letters = optionLetters(item);

	if (key === 'danxuan') {
		for (const letter of letters) {
			if (digest(letter) === target) return letter;
		}
		return undefined;
	}

	if (key === 'duoxuan') {
		// 顺序也一起穷举：页面可能按学生点选顺序拼接答案，标准答案未必严格按字母序
		const permute = (prefix: string, remaining: string[]): string | undefined => {
			if (prefix && digest(prefix) === target) return prefix;
			for (let i = 0; i < remaining.length; i++) {
				const found = permute(
					prefix + remaining[i],
					remaining.slice(0, i).concat(remaining.slice(i + 1))
				);
				if (found) return found;
			}
			return undefined;
		};
		return permute('', letters);
	}

	return undefined;
}

/** 从页面试卷数据里取标准答案（明文直接用，考试页哈希则本地穷举） */
function resolveStandardAnswer(key: ShouSectionKey, item: ShouQuestion): string | undefined {
	const raw = String(item.standardAnswer ?? '').trim();
	if (!raw) return undefined;

	if (key === 'tiankong') {
		// 填空题答案任意文本无法穷举，考试页的 MD5 只能交给 AI / 题库接口
		return MD5_RE.test(raw) ? undefined : raw;
	}

	if (MD5_RE.test(raw)) return bruteForceHash(raw, key, item);
	return raw;
}

/** 内置题库条目：来自练习页抽题接口去重采集 */
type ShouBankEntry = {
	stem: string;
	type: ShouSectionKey;
	/** 选择题/判断题：每个版本是一组正确选项文本（与易班题库一致） */
	versions?: string[][];
	/** 填空题答案 */
	answer?: string;
};

const SHOU_BANK_ITEMS: ShouBankEntry[] = ((SHOU_BANK as any).items || []) as ShouBankEntry[];

function normalizeBankStem(input: string) {
	return String(input || '')
		.normalize('NFKC')
		.replace(/[_＿]{2,}/g, '□')
		.replace(/[\s\u3000]+/g, '')
		.replace(/[^\u4e00-\u9fa5a-zA-Z0-9□]/g, '')
		.toLowerCase();
}

let shouBankIndex: Map<string, ShouBankEntry> | undefined;

function getShouBankIndex() {
	if (!shouBankIndex) {
		shouBankIndex = new Map();
		for (const entry of SHOU_BANK_ITEMS) {
			const q = normalizeBankStem(entry.stem);
			if (!q) continue;
			const key = entry.type + '\u0000' + q;
			if (!shouBankIndex.has(key)) shouBankIndex.set(key, entry);
		}
	}
	return shouBankIndex;
}

function findShouBankEntry(key: ShouSectionKey, title: string): ShouBankEntry | undefined {
	const q = normalizeBankStem(title);
	if (!q) return undefined;
	const index = getShouBankIndex();
	const exact = index.get(key + '\u0000' + q);
	if (exact) return exact;

	// 模糊兜底：仅同题型、长度差不超过 8 且存在包含关系，取长度最接近的条目
	let best: ShouBankEntry | undefined;
	let bestDiff = Infinity;
	for (const entry of SHOU_BANK_ITEMS) {
		if (entry.type !== key) continue;
		const k = normalizeBankStem(entry.stem);
		if (!k || Math.abs(k.length - q.length) > 8) continue;
		if (k.includes(q) || q.includes(k)) {
			const diff = Math.abs(k.length - q.length);
			if (diff < bestDiff) {
				best = entry;
				bestDiff = diff;
			}
		}
	}
	return best;
}

function optionTextOf(input: HTMLInputElement) {
	const label = inputLabelText(input);
	const value = input.value.trim();
	// 判断题的 value 与选项文本相同（正确/错误），不能把整段文本当成字母前缀剥掉
	if (value && label.startsWith(value) && label.length > value.length) {
		return label.slice(value.length).replace(/^[.、．:：\s]+/, '');
	}
	return label.replace(/^[A-Za-z][.、．]?\s*/, '');
}

async function applyBankEntry(key: ShouSectionKey, item: ShouQuestion, rootEl: HTMLElement, entry: ShouBankEntry) {
	if (key === 'tiankong') {
		if (!entry.answer) return false;
		return answerCompletion(item, rootEl, entry.answer);
	}

	const selector = key === 'duoxuan' ? 'input[type="checkbox"]' : 'input[type="radio"]';
	const inputs = Array.from(rootEl.querySelectorAll<HTMLInputElement>(selector));
	if (!inputs.length || !entry.versions?.length) return false;

	const domTexts = inputs.map((input) => optionTextOf(input));
	const picked = pickAnswerTexts(entry as unknown as YoocBankEntry, domTexts);
	if (!picked.indices.length) return false;

	if (key === 'duoxuan') {
		const wanted = new Set(picked.indices);
		for (let i = 0; i < inputs.length; i++) {
			if (inputs[i].checked !== wanted.has(i)) await clickOptionInput(inputs[i]);
		}
		const actual = inputs
			.filter((input) => input.checked)
			.map((input) => input.value.trim().toUpperCase())
			.sort()
			.join('');
		const expected = picked.indices
			.map((i) => inputs[i].value.trim().toUpperCase())
			.sort()
			.join('');
		return actual === expected && normalizeMultiple(String(item.answer ?? '')) === expected;
	}

	const target = inputs[picked.indices[0]];
	if (!target.checked) await clickOptionInput(target);
	return target.checked && item.answer === target.value;
}

function findQuestionRoot(key: ShouSectionKey, index: number): HTMLElement | undefined {
	const items = document.querySelectorAll<HTMLElement>(
		`${SECTION_CONTAINERS[key]} .container_common_content_item`
	);
	return items[index];
}

function inputLabelText(input: HTMLInputElement) {
	const option = input.closest<HTMLElement>('.container_common_content_item_options_option');
	return (option?.innerText || input.parentElement?.innerText || '').trim();
}

function isQuestionAnswered(key: ShouSectionKey, item: ShouQuestion, rootEl?: HTMLElement) {
	if (rootEl) {
		if (key === 'tiankong') {
			const inputs = Array.from(rootEl.querySelectorAll<HTMLInputElement>('input[type="text"]'));
			if (inputs.length) return inputs.every((input) => input.value.trim() !== '');
		} else {
			return !!rootEl.querySelector('input:checked');
		}
	}
	return !!String(item.answer ?? '').trim();
}

async function clickOptionInput(input: HTMLInputElement) {
	input.scrollIntoView({ block: 'center', inline: 'nearest' });
	await $.sleep(20);
	input.click();
	await $.sleep(50);
}

async function setBlankInput(input: HTMLInputElement, value: string) {
	input.value = value;
	input.dispatchEvent(new Event('input', { bubbles: true }));
	input.dispatchEvent(new Event('change', { bubbles: true }));
	await $.sleep(30);
}

async function answerSingle(item: ShouQuestion, rootEl: HTMLElement, raw: string) {
	const inputs = Array.from(rootEl.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
	if (!inputs.length) return false;

	const normalized = raw.trim().toUpperCase().replace(/^[A-Z][.、．]\s*/, '');
	let target = inputs.find((input) => input.value.trim().toUpperCase() === normalized);

	if (!target && normalized.length > 1) {
		const wanted = normalizeText(raw);
		target = inputs.find((input) => {
			const label = normalizeText(inputLabelText(input));
			return label === wanted || (wanted.length >= 2 && label.includes(wanted));
		});
	}

	if (!target) return false;
	if (!target.checked) await clickOptionInput(target);
	return target.checked && item.answer === target.value;
}

async function answerMultiple(item: ShouQuestion, rootEl: HTMLElement, raw: string) {
	const inputs = Array.from(rootEl.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
	if (!inputs.length) return false;

	const target = normalizeMultiple(raw);
	if (!target) return false;
	const targetSet = new Set(target.split(''));

	for (const input of inputs) {
		const wanted = targetSet.has(input.value.trim().toUpperCase());
		if (input.checked !== wanted) await clickOptionInput(input);
	}

	const actual = inputs
		.filter((input) => input.checked)
		.map((input) => input.value.trim().toUpperCase())
		.sort()
		.join('');
	return actual === target && normalizeMultiple(String(item.answer ?? '')) === target;
}

async function answerJudgement(item: ShouQuestion, rootEl: HTMLElement, raw: string) {
	const wanted = normalizeJudgement(raw);
	if (!wanted) return false;

	const inputs = Array.from(rootEl.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
	const target =
		inputs.find((input) => input.value.trim() === wanted) ||
		inputs.find((input) => normalizeJudgement(input.value) === wanted);
	if (!target) return false;
	if (!target.checked) await clickOptionInput(target);
	return target.checked && item.answer === target.value;
}

async function answerCompletion(item: ShouQuestion, rootEl: HTMLElement, raw: string) {
	const inputs = Array.from(rootEl.querySelectorAll<HTMLInputElement>('input[type="text"]'));
	if (!inputs.length) return false;

	const parts = raw.split('|');
	if (inputs.length > 1 && parts.length !== inputs.length) return false;
	const values = inputs.length === 1 ? [raw] : parts;

	for (let i = 0; i < inputs.length; i++) {
		if (inputs[i].value !== values[i]) await setBlankInput(inputs[i], values[i]);
	}

	const expected = values.join('|');
	return inputs.every((input) => input.value !== '') && String(item.answer ?? '') === expected;
}

async function applyStandardAnswer(key: ShouSectionKey, item: ShouQuestion, rootEl: HTMLElement, raw: string) {
	switch (key) {
		case 'danxuan':
			return answerSingle(item, rootEl, raw);
		case 'duoxuan':
			return answerMultiple(item, rootEl, raw);
		case 'panduan':
			return answerJudgement(item, rootEl, raw);
		case 'tiankong':
			return answerCompletion(item, rootEl, raw);
	}
}

/** 自动确认页面上的 confirm / 屏蔽 alert，直到提交完成 */
async function clickWithDialogs(btn: HTMLElement, done: () => boolean, timeoutMs = 15000) {
	// 扩展运行在沙箱 window 中，页面内联事件（提交按钮）调用的是真实 window 的 confirm/alert，
	// 必须通过 unsafeWindow 替换真实页面上的弹窗，否则自动提交会被 confirm 阻塞
	const w = ((window as any).unsafeWindow || window) as any;
	const originalConfirm = w.confirm;
	const originalAlert = w.alert;
	w.confirm = () => true;
	w.alert = () => undefined;
	try {
		btn.click();
		return !!(await waitFor(done, { timeout_seconds: timeoutMs / 1000, check_period_ms: 200 }));
	} finally {
		w.confirm = originalConfirm;
		w.alert = originalAlert;
	}
}

class ShouExamWorker extends CommonEventEmitter<WorkerEvents> {
	isClose = false;
	isStop = false;

	constructor(
		private readonly options: CommonWorkOptions & {
			autoSubmit: boolean;
			skipAnswered: boolean;
			useBank: boolean;
			mode: 'practice' | 'exam';
		}
	) {
		super();
		this.once('close', () => (this.isClose = true));
		this.on('stop', () => (this.isStop = true));
		this.on('continuate', () => (this.isStop = false));
	}

	async doWork() {
		try {
			await this.run();
		} catch (e) {
			$console.error(e);
			$message.error({
				content: '思政课自动答题出错：' + (e instanceof Error ? e.message : String(e)),
				duration: 0
			});
		} finally {
			this.emit('done');
		}
	}

	private async waitIfStopped() {
		while (this.isStop && !this.isClose) {
			await $.sleep(300);
		}
	}

	private async waitForPaper(timeoutMs = 60000) {
		const storageKey = this.options.mode === 'exam' ? 'exam_userInfo' : 'practice_userInfo';
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			if (this.isClose) return undefined;
			const paper = readPaper();
			if (paper && countQuestions(paper) > 0) return paper;
			await $.sleep(300);
		}
		if (!localStorage.getItem(storageKey)) {
			throw new Error('尚未登录，请先登录后再运行脚本');
		}
		return undefined;
	}

	private async ensureFreshPractice(paper: ShouPaper) {
		if (this.options.mode !== 'practice' || !isCommitted()) return paper;

		const nextBtn = document.querySelector<HTMLButtonElement>('button.nextBtn');
		if (!nextBtn) return paper;

		$console.log('[思政课] 当前页面已提交，正在点击「继续练习」重新抽题...');
		nextBtn.click();
		const refreshed = await waitFor(
			() => !isCommitted() && !!readPaper() && countQuestions(readPaper() as ShouPaper) > 0,
			{
				timeout_seconds: 30,
				check_period_ms: 300
			}
		);
		if (!refreshed) {
			throw new Error('重新开始练习失败，请手动点击「继续练习」后再运行脚本');
		}
		await $.sleep(500);
		return readPaper() || paper;
	}

	private async waitForRendered(paper: ShouPaper) {
		const total = countQuestions(paper);
		if (renderedQuestionCount() >= total) return;
		await waitFor(() => renderedQuestionCount() >= total, { timeout_seconds: 15, check_period_ms: 200 });
	}

	private async searchByAnswerer(key: ShouSectionKey, item: ShouQuestion, rootEl: HTMLElement, title: string) {
		const wrappers = this.options.answererWrappers || [];
		const type = toResolverType(key);
		if (!wrappers.length) return { searchInfos: [] as SearchInformation[], finish: false };

		const optionEls =
			key === 'tiankong'
				? Array.from(rootEl.querySelectorAll<HTMLElement>('input[type="text"]'))
				: Array.from(rootEl.querySelectorAll<HTMLElement>('.container_common_content_item_options_option'));

		if (!optionEls.length) return { searchInfos: [] as SearchInformation[], finish: false };

		let searchInfos: SearchInformation[] = [];
		try {
			searchInfos = await CommonProject.scripts.apps.methods.searchAnswerInCaches(title, async () => {
				await $.sleep((this.options.period ?? 3) * 1000);
				return defaultAnswerWrapperHandler(wrappers, {
					type,
					title,
					options: type === 'completion' ? '' : optionEls.map((el) => (el.innerText || '').trim()).join('\n')
				});
			});
		} catch (e) {
			$console.warn(`[思政课] 搜题失败：${e instanceof Error ? e.message : String(e)}`);
			return { searchInfos, finish: false };
		}

		if (!searchInfos || !searchInfos.length) return { searchInfos: searchInfos || [], finish: false };

		if (key === 'duoxuan') {
			for (const input of Array.from(rootEl.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))) {
				if (input.checked) await clickOptionInput(input);
			}
		}

		const resolver = createDefaultQuestionResolver({
			root: document.body,
			elements: {},
			searchInfos: [],
			type: 'single',
			answerSeparators: this.options.answerSeparators.split(',').map((s) => s.trim())
		});

		try {
			const handler = resolver[type] || resolver.single;
			const resolved = await handler(searchInfos, optionEls, async (_t, answer, option) => {
				if (!option) return;
				if (key === 'tiankong') {
					await setBlankInput(option as HTMLInputElement, String(answer ?? ''));
				} else {
					const input = (option as HTMLElement).querySelector<HTMLInputElement>('input');
					if (input && !input.checked) await clickOptionInput(input);
				}
			});
			return {
				searchInfos,
				finish: !!resolved.finish && isQuestionAnswered(key, item, rootEl)
			};
		} catch (e) {
			$console.warn(`[思政课] 应用 AI 答案失败：${e instanceof Error ? e.message : String(e)}`);
			return { searchInfos, finish: false };
		}
	}

	private async submit() {
		if (this.options.mode === 'practice') {
			const btn = document.querySelector<HTMLButtonElement>('button.saveBtn');
			if (!btn) {
				$message.warn({ content: '未找到「查看解析」按钮，请手动提交。', duration: 0 });
				return;
			}
			const ok = await clickWithDialogs(btn, () => isCommitted() && readDisplayedScore() !== '', 15000);
			if (ok) {
				$message.success({ content: `已提交，得分：${readDisplayedScore() || '请查看页面'}`, duration: 0 });
			} else {
				$message.warn({ content: '未能确认提交结果，请手动点击「查看解析」。', duration: 0 });
			}
			return;
		}

		const btn = document.querySelector<HTMLElement>('.exam_center_container_left_save');
		if (!btn) {
			$message.warn({ content: '未找到「提交答卷」按钮，请手动交卷。', duration: 0 });
			return;
		}
		const ok = await clickWithDialogs(btn, () => isExamScoreVisible(), 20000);
		if (ok) {
			$message.success({ content: `已自动交卷，得分：${readDisplayedScore() || '请查看页面'}`, duration: 0 });
		} else {
			$message.warn({ content: '自动交卷结果未确认，请手动检查是否已提交。', duration: 0 });
		}
	}

	private async run() {
		$message.info({ content: '正在读取试卷...' });

		let paper = await this.waitForPaper();
		if (!paper) {
			throw new Error('未读取到试卷，请确认试卷已加载完成');
		}

		paper = await this.ensureFreshPractice(paper);
		await this.waitForRendered(paper);

		const total = countQuestions(paper);
		if (!total) throw new Error('试卷中没有题目');

		const hasExternalAnswerer = (this.options.answererWrappers || []).length > 0;
		$console.log(
			`[思政课] 试卷共 ${total} 题，题型：${SECTION_KEYS.map(
				(key) => `${SECTION_TITLES[key]}(${paper?.[key]?.children?.length || 0})`
			).join(' / ')}`
		);
		if (!hasExternalAnswerer) {
			$console.log('[思政课] 未配置 AI/题库接口，使用试卷数据标准答案与内置题库作答');
		}

		const results: WorkResult<any>[] = [];
		const missing: string[] = [];
		let answered = 0;
		let standardHits = 0;
		let bankHits = 0;
		let aiHits = 0;

		for (const key of SECTION_KEYS) {
			const children = paper[key]?.children || [];
			for (let index = 0; index < children.length; index++) {
				if (this.isClose) {
					$console.log('[思政课] 已手动关闭答题');
					return;
				}
				await this.waitIfStopped();
				if (this.isClose) return;

				const item = children[index];
				const rootEl = findQuestionRoot(key, index);
				const title = String(item.title ?? '').trim();
				const type = toResolverType(key);

				const titleElement = document.createElement('div');
				titleElement.innerText = title;
				const record: WorkResult<any> = {
					requested: false,
					resolved: false,
					ctx: {
						root: document.body,
						elements: { title: [titleElement], options: [] },
						searchInfos: [],
						type: type as any
					}
				};
				results.push(record);

				if (!rootEl || !title) {
					missing.push(`${SECTION_TITLES[key]}第 ${index + 1} 题`);
					record.error = '题干或题目节点为空';
					$console.warn(`[思政课] ${SECTION_TITLES[key]}第 ${index + 1} 题题干或节点为空，跳过`);
					continue;
				}

				if (this.options.skipAnswered && isQuestionAnswered(key, item, rootEl)) {
					answered++;
					record.result = { finish: true };
					record.resolved = true;
					record.requested = true;
					$console.log(`[思政课] ${SECTION_TITLES[key]}第 ${index + 1} 题已有答案，跳过`);
					continue;
				}

				$console.log(`[思政课] ${SECTION_TITLES[key]}第 ${index + 1} 题：${title.slice(0, 40)}`);

				const standard = resolveStandardAnswer(key, item);
				let finish = false;
				if (standard !== undefined) {
					finish = await applyStandardAnswer(key, item, rootEl, standard);
					if (finish) {
						standardHits++;
						record.requested = true;
						record.result = { finish: true };
						record.resolved = true;
						answered++;
						$console.log(`[思政课] ${SECTION_TITLES[key]}第 ${index + 1} 题已按标准答案作答：${standard}`);
					} else {
						$console.warn(
							`[思政课] ${SECTION_TITLES[key]}第 ${index + 1} 题标准答案无法应用：${standard}`
						);
					}
				}

				if (!finish && this.options.useBank && SHOU_BANK_ITEMS.length) {
					const entry = findShouBankEntry(key, title);
					if (entry) {
						const bankOk = await applyBankEntry(key, item, rootEl, entry);
						if (bankOk) {
							finish = true;
							bankHits++;
							record.requested = true;
							record.result = { finish: true };
							record.resolved = true;
							answered++;
							$console.log(
								`[思政课] ${SECTION_TITLES[key]}第 ${index + 1} 题已按内置题库作答：${
									entry.answer || entry.versions?.[0]?.join('、') || ''
								}`
							);
						} else {
							$console.warn(`[思政课] ${SECTION_TITLES[key]}第 ${index + 1} 题命中题库但无法应用`);
						}
					}
				}

				if (!finish) {
					const searched = await this.searchByAnswerer(key, item, rootEl, title);
					record.requested = true;
					record.ctx!.searchInfos = searched.searchInfos;
					if (searched.finish) {
						finish = true;
						aiHits++;
						record.result = { finish: true };
						record.resolved = true;
						answered++;
						$console.log(`[思政课] ${SECTION_TITLES[key]}第 ${index + 1} 题已按 AI 答案作答`);
					} else {
						record.result = { finish: false };
						record.resolved = true;
						record.error = '未匹配到答案';
						missing.push(`${SECTION_TITLES[key]}第 ${index + 1} 题`);
						$console.warn(`[思政课] ${SECTION_TITLES[key]}第 ${index + 1} 题未匹配到答案`);
					}
				}

				CommonProject.scripts.workResults.methods.updateWorkStateByResults(results);
			}
		}

		try {
			const handled = results.filter((item) => !!item);
			CommonProject.scripts.workResults.methods.setResults(simplifyWorkResult(handled));
			CommonProject.scripts.workResults.methods.updateWorkStateByResults(handled);
		} catch (e) {
			// 结果面板异常不影响答题
		}

		$console.log(
			`[思政课] 作答结束：共 ${total} 题，已作答 ${answered} 题` +
				`（标准答案 ${standardHits} 题，内置题库 ${bankHits} 题，AI ${aiHits} 题），未答 ${missing.length} 题`
		);

		if (missing.length) {
			$message.warn({
				content: `以下题目未匹配到答案，请手动处理：${missing.slice(0, 20).join('、')}${
					missing.length > 20 ? ' 等' : ''
				}`,
				duration: 0
			});
		}

		if (this.options.autoSubmit) {
			if (missing.length) {
				$message.warn({ content: '存在未作答题目，已跳过自动提交，请手动处理。', duration: 0 });
			} else {
				await this.submit();
			}
		} else {
			const action = this.options.mode === 'exam' ? '提交答卷' : '查看解析';
			$message.info({ content: `答题完成，请核对后手动点击「${action}」。`, duration: 0 });
		}
	}
}

const workNotes = $ui.notes([
	'打开高校思政课在线练习系统答题页（practiceSubject.html）或考试页（exam.html）后脚本会自动运行。',
	'练习页直接读取试卷数据中的标准答案作答；考试页标准答案为 MD5 哈希，单选/多选/判断会在本地穷举还原。',
	`内置中国近现代史纲要题库 ${SHOU_BANK_ITEMS.length} 题（练习页接口去重采集），考试页可匹配题干直接作答，填空题同样覆盖。`,
	'题库未命中的题目才会回退到 AI / 题库接口；未配置时该题会留空，其余题目不受影响。',
	'「查看解析 / 提交答卷」不会自动点击（除非开启自动提交），自动提交仅在全部题目都已作答时执行。',
	'页面刷新或重新进入会重新开始一次作答。'
]).outerHTML;

export const ShouProject = Project.create({
	name: '高校思政课在线练习系统',
	domains: ['222.73.57.153'],
	scripts: {
		guide: new Script({
			name: '使用提示',
			matches: [['高校思政课在线考试-登录页', /\/file\/student\/html\/examLogin\.html/]],
			namespace: 'shou.exam.guide',
			configs: {
				notes: { defaultValue: workNotes }
			},
			oncomplete() {
				CommonProject.scripts.render.methods.pin(this);
				$message.info({
					content: '请先完成登录并进入答题页面，进入后脚本会自动运行。',
					duration: 0
				});
			}
		}),

		exam: new Script({
			name: '思政课-考试自动答题',
			matches: [
				['高校思政课在线考试-答题页', /\/file\/student\/html\/exam\.html(?:[?#]|$)/],
				['高校思政课在线练习-答题页', /\/file\/student\/html\/practiceSubject\.html(?:[?#]|$)/]
			],
			namespace: 'shou.exam.work',
			configs: {
				notes: { defaultValue: workNotes },
				workDelay: {
					label: '开始答题延迟（秒）',
					defaultValue: 3,
					attrs: { type: 'number', min: 1, step: 1, max: 10 }
				},
				skipAnswered: {
					label: '跳过已作答的题目',
					defaultValue: true,
					attrs: {
						type: 'checkbox',
						title: '开启后不会覆盖页面上已有选择的答案；关闭则全部重新作答'
					}
				},
				autoSubmit: {
					label: '答完自动提交',
					defaultValue: false,
					attrs: {
						type: 'checkbox',
						title: '开启并全部题目作答完成后自动点击「查看解析 / 提交答卷」；考试提交不可撤销'
					}
				},
				useBank: {
					label: '启用内置题库',
					defaultValue: true,
					attrs: {
						type: 'checkbox',
						title: `使用练习页提取的 ${SHOU_BANK_ITEMS.length} 题题库匹配答案，考试页填空题依赖该题库`
					}
				}
			},
			async oncomplete() {
				CommonProject.scripts.render.methods.pin(this);
				CommonProject.scripts.workResults.methods.init();

				commonWork(this, {
					enable_control_panel: true,
					allowEmptyAnswerer: true,
					start_delay_seconds: Number(this.cfg.workDelay ?? 3),
					workerProvider: (opts) => {
						return new ShouExamWorker({
							...opts,
							autoSubmit: !!this.cfg.autoSubmit,
							skipAnswered: this.cfg.skipAnswered !== false,
							useBank: this.cfg.useBank !== false,
							mode: getMode()
						});
					},
					onWorkerCreated: (worker) => {
						(worker as ShouExamWorker).doWork();
					}
				});
			}
		})
	}
});
