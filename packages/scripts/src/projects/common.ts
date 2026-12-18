import debounce from 'lodash/debounce';
import {
	defaultAnswerWrapperHandler,
	AnswerWrapperParser,
	request,
	SimplifyWorkResult,
	$,
	WorkUploadType,
	AnswerWrapperHandlerConfig,
	setPayloadRetryHandler,
	setQuestionImageResolver,
	stripQuestionImages,
	setAnswerProgressListener,
	setAnswerWebSearchListener
} from '@honghu/core';
import { $message, h, $gm, $store, Project, Script, $modal, StoreListenerType, $ui, cors } from 'easy-us';
import type { AnswererWrapper, SearchInformation } from '@honghu/core';
import { CXProject, ICourseProject, IcveMoocProject, YKTProject, ZHSProject, ZJYProject } from '../index';
import { markdown } from '../utils/markdown';
import { enableCopy, $console } from '../utils';
import { SearchInfosElement } from '../elements/search.infos';
import { RenderScript } from '../render';
import { dropdownStyle } from '../utils/configs';
import { trustedClick } from '../utils/safe-click';
import { OFFICIAL_SITE, GITHUB_REPO, GITCODE_REPO, GITHUB_ISSUES, GITCODE_ISSUES } from '../utils/links';

const TAB_WORK_RESULTS_KEY = 'common.work-results.results';

/** 整卷重做时「提交给 AI 的卷面」：tab 级存储，关标签页/重启浏览器就没了 */
const TAB_WORK_AI_PAPER_KEY = 'common.work-results.ai-paper';

interface AiPaperSnapshot {
	/** 第几轮重做 */
	round: number;
	/** 这次发给 AI 的题目数 */
	count: number;
	/** 随请求附带的图片张数 */
	images: number;
	/** 真正发给模型的整段提示词 */
	text: string;
	at: number;
}

/**
 * AI 的默认接口与模型
 *
 * 必须和「AI 答题配置」输入框的占位符一致，且是当前官方模型名：
 * `deepseek-chat` / `deepseek-reasoner` 已于 2026-07-24 停用，
 * 现行模型是 `deepseek-flash`（DeepSeek-V4.1-Flash）。
 *
 * 留空时一律回退到这两个值 —— 桌面端统一配置只下发它自己保存过的键，
 * 用户没填模型时下发的是空串，不兜底就会「配置看着填了、却答不了题」。
 */
const DEFAULT_AI_ENDPOINT = 'https://api.deepseek.com';
const DEFAULT_AI_MODEL = 'deepseek-flash';

/**
 * 答题请求的实时进度（显示在结果面板底部）
 *
 * AI 答题一次要等几十秒，面板上原本只有「已搜题 x/y」，看起来像卡死。
 *
 * 关键：脚本是 `all_frames: true` 注入的 —— 超星的题目在 iframe 里答题，
 * 面板通常画在顶层 frame，两个 frame 各有一份模块实例，模块级变量不互通。
 * 所以状态除了本地更新，还要经 `$store`（GM 跨 frame 共享存储）广播；
 * 面板所在 frame 监听同一个 key，才能把「AI 思考中」显示出来。
 */
const ANSWER_PROGRESS_KEY = 'common.answer-progress';
/** 超过这个时间没更新就当失效：答题 frame 被销毁时不会发 end，会留下僵尸状态 */
const ANSWER_PROGRESS_TTL = 5 * 60 * 1000;

let answerProgressActive = 0;
let answerProgressLabel = '';
let answerProgressStartedAt = 0;
let answerProgressTimer: any;

/**
 * 每个结果面板各持有一份进度行
 *
 * 面板不止一个：通用「结果」tab 与超星/智慧树的刷课面板都会 `replaceChildren`
 * 清空自己的容器。用单例会互相抢节点（最后挂载的那个才显示），所以按宿主分开；
 * 节点被 re-render 摘掉后，下一次刷状态再挂回去。
 */
const answerProgressRows: { host: HTMLElement; el: HTMLElement }[] = [];

function progressRowFor(host: HTMLElement): HTMLElement {
	let row = answerProgressRows.find((item) => item.host === host);
	if (!row) {
		const el = h('div', '');
		el.style.color = '#a1a1a1';
		el.style.fontWeight = '600';
		el.style.textAlign = 'center';
		el.style.fontSize = '12px';
		el.style.marginTop = '4px';
		row = { host, el: el as HTMLElement };
		answerProgressRows.push(row);
	}
	if (!row.el.isConnected && host.isConnected) host.append(row.el);
	return row.el;
}

function paintAnswerProgress() {
	const active = answerProgressActive > 0;
	const seconds = Math.max(0, Math.round((Date.now() - answerProgressStartedAt) / 1000));
	const text = active ? `${answerProgressLabel} ${seconds}s` : '';

	for (let i = answerProgressRows.length - 1; i >= 0; i--) {
		const row = answerProgressRows[i];
		/** 宿主与节点都脱离 DOM，说明这个面板已经销毁 */
		if (!row.host.isConnected && !row.el.isConnected) {
			answerProgressRows.splice(i, 1);
			continue;
		}
		if (!row.el.isConnected && row.host.isConnected) row.host.append(row.el);
		if (active) {
			row.el.textContent = text;
			row.el.style.color = '#ff9f0a';
		} else {
			row.el.textContent = 'AI 状态：空闲';
			row.el.style.color = '#a1a1a1';
		}
	}

	if (!active && answerProgressTimer) {
		clearInterval(answerProgressTimer);
		answerProgressTimer = undefined;
	}
}

/** 应用一份进度状态（本地事件与跨 frame 广播共用） */
function applyProgressState(state: any) {
	if (!state || typeof state !== 'object') return;
	let active = Math.max(0, Number(state.active) || 0);
	const at = Number(state.at) || 0;
	if (active > 0 && at > 0 && Date.now() - at > ANSWER_PROGRESS_TTL) {
		/** 答题页面被关掉/跳走时不会有 end，过期的「思考中」必须自己清掉 */
		active = 0;
	}
	answerProgressActive = active;
	answerProgressLabel = active > 0 ? String(state.label || '') : '';
	answerProgressStartedAt = active > 0 ? Number(state.startedAt) || Date.now() : 0;
	if (active > 0 && !answerProgressTimer && typeof setInterval === 'function') {
		answerProgressTimer = setInterval(paintAnswerProgress, 1000);
	}
	paintAnswerProgress();
}

/**
 * 展开「结果」面板
 *
 * 答题可能发生在题目 iframe 里，而 pin 依赖 setTab（当前标签页存储），
 * 必须由顶层 frame 执行 —— 所以用 defineTopFunction 跨 frame 调用。
 * 第一题一开始「思考」就展开，不能等答案回来才弹面板。
 */
const pinWorkResultsPanel = cors.defineTopFunction(() => {
	CommonProject.scripts.render.methods.pin(CommonProject.scripts.workResults);
});

setAnswerProgressListener((event) => {
	if (event.phase === 'start') {
		answerProgressActive += 1;
		/** AI 答题固定叫「AI答题」；其它题库显示名字，方便判断卡在哪个源 */
		answerProgressLabel = /AI/i.test(event.name || '') ? 'AI 思考中…' : `正在查询 ${event.name}…`;
		if (!answerProgressStartedAt) answerProgressStartedAt = Date.now();
		/** 从空闲进入答题的第一刻就展开结果面板（后面几题不再重复打扰） */
		if (answerProgressActive === 1) {
			pinWorkResultsPanel()?.catch?.(() => {});
		}
	} else {
		answerProgressActive = Math.max(0, answerProgressActive - 1);
		if (answerProgressActive === 0) {
			answerProgressLabel = '';
			answerProgressStartedAt = 0;
		}
	}

	const state = {
		active: answerProgressActive,
		label: answerProgressLabel,
		startedAt: answerProgressStartedAt,
		at: Date.now()
	};
	/** 本 frame 立即生效，不用等存储回流 */
	applyProgressState(state);
	/** 广播到其它 frame：面板在顶层、答题在题目 iframe 的常见情形 */
	try {
		$store.set(ANSWER_PROGRESS_KEY, state);
	} catch (err) {
		console.log('答题进度广播失败', err);
	}
});

/** 接收其它 frame 的进度广播（含自己写的那次，值相同，无副作用） */
$store.addChangeListener(ANSWER_PROGRESS_KEY, (curr: any) => applyProgressState(curr));

/**
 * 联网搜索日志
 *
 * 搜索与抓网页都在 DeepSeek 服务端完成，页面里看不到任何中间过程：
 * 结果面板只说明「搜了几次、参考了什么」，日志里再补一条完整记录（含检索词与来源域名），
 * 排查「为什么这题答错了 / 到底有没有联网」时能直接对照。
 */
setAnswerWebSearchListener((event) => {
	const { count, failed, errors, queries, sources } = event.webSearch;
	/** 来源只记域名：完整 URL 又长又带跟踪参数，日志面板放不下 */
	const hosts = Array.from(
		new Set(
			sources.map((source) => {
				try {
					return new URL(source.url).hostname || source.url;
				} catch {
					return source.url;
				}
			})
		)
	);
	const parts = [`联网搜索 ${count} 次`];
	if (failed > 0) parts.push(`失败 ${failed} 次${errors.length > 0 ? `（${errors.join('、')}）` : ''}`);
	if (queries.length > 0) parts.push(`检索词：${queries.join('、')}`);
	if (sources.length > 0) parts.push(`参考 ${sources.length} 个来源：${hosts.join('、')}`);
	$console.log(`[${event.name}] ` + parts.join('；'));
});

/**
 * 顶部提示区用的紧凑 Issue 链接片段。
 * 悬浮窗 container-element 只有 min-width:300px，宽度随内容自适应，
 * 所以这里必须保持单行短文案，不能放长仓库路径，否则整个面板会被撑宽。
 */
function issueLinks(prefix: string) {
	const link = (label: string, href: string) =>
		h(
			'a',
			{
				href,
				target: '_blank',
				rel: 'noopener noreferrer',
				style: { color: '#007aff', textDecoration: 'none' }
			},
			label
		);
	return h('span', [prefix, link('GitHub', GITHUB_ISSUES), ' / ', link('GitCode', GITCODE_ISSUES), ' 提 Issue']);
}

/**
 * 两个等宽的 Issue 入口，用 flex 锁死一行。
 * 不能用 inline-block：它会跟着前面的标题文字挤在同一行，
 * 宽度不够时第二个按钮就掉到下一行，排版会乱。
 */
function issueButtons() {
	const link = (label: string, href: string) =>
		h(
			'a',
			{
				href,
				target: '_blank',
				rel: 'noopener noreferrer',
				className: 'base-style-button-secondary',
				style: {
					flex: '1',
					minWidth: '0',
					margin: '0',
					padding: '2px 8px',
					fontSize: '12px',
					lineHeight: '18px',
					textAlign: 'center',
					whiteSpace: 'nowrap',
					textDecoration: 'none'
				}
			},
			label
		);
	return h('div', { style: { display: 'flex', gap: '8px', marginTop: '6px' } }, [
		link('GitHub 提 Issue', GITHUB_ISSUES),
		link('GitCode 提 Issue', GITCODE_ISSUES)
	]);
}

const state = {
	workResult: {
		/**
		 * 题目位置同步处理器
		 */
		questionPositionSyncHandler: {
			cx: (index: number) => {
				const el = document.querySelectorAll<HTMLElement>('[id*="sigleQuestionDiv"], .questionLi')?.item(index);
				if (el) {
					window.scrollTo({
						top: el.getBoundingClientRect().top + window.pageYOffset - 50,
						behavior: 'smooth'
					});
				}
			},
			'zhs-gxk': (index: number) => {
				trustedClick(document.querySelectorAll<HTMLElement>('.answerCard_list ul li').item(index));
			},
			'zhs-xnk': (index: number) => {
				trustedClick(document.querySelectorAll<HTMLElement>('.jobclassallnumber-div li[questionid]').item(index));
			},
			'zhs-smart': (index: number) => {
				trustedClick(document.querySelectorAll<HTMLElement>('[role="treeitem"] .font-sec-style-node').item(index));
			},
			'zhs-fusion': (index: number) => {
				trustedClick(document.querySelectorAll<HTMLElement>('.right-box .list .item').item(index));
			},
			'zhs-hike': (index: number) => {
				trustedClick(document.querySelectorAll<HTMLElement>('.q_main_right .card_ul .card_li').item(index));
			},
			icve: (index: number) => {
				trustedClick(document.querySelectorAll<HTMLElement>(`.sheet_nums [id*="sheetSeq"]`).item(index));
			},
			zjy: (index: number) => {
				document
					.querySelectorAll<HTMLElement>('.subjectDet')
					.item(index)
					?.scrollIntoView({ behavior: 'smooth', block: 'center' });
			},
			icourse: (index: number) => {
				document
					.querySelectorAll<HTMLElement>('.u-questionItem,[class*=questionBody]')
					.item(index)
					?.scrollIntoView({ behavior: 'smooth', block: 'center' });
			},
			yuketang_exam: (index: number) => {
				const subjectItems = document.querySelectorAll<HTMLElement>('.exam-main--content .subject-item');
				const list = subjectItems.length
					? subjectItems
					: document.querySelectorAll<HTMLElement>('.exercise-item');
				list.item(index)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
			}
		}
	},
	setting: {
		listenerIds: {
			aw: 0 as StoreListenerType,
			/** AI 配置三个输入框：配置被外部（桌面端同步 / 其它标签页）改动后需要回填 */
			aiEndpoint: 0 as StoreListenerType,
			aiApiKey: 0 as StoreListenerType,
			aiModel: 0 as StoreListenerType
		}
	}
};

/**
 * 题库缓存类型
 */
type QuestionCache = { title: string; answer: string; from: string; homepage: string; ai?: boolean };

export const CommonProject = Project.create({
	name: '通用',
	domains: [],
	scripts: {
		guide: new Script({
			name: '使用教程',
			matches: [['所有页面', /.*/]],
			namespace: 'common.guide',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'打开任意网课平台，进入视频、作业页面等待脚本运行，',
						'禁止与其他脚本一起使用（不兼容），也不能开多个相同脚本',
						'禁止最小化浏览器、切屏，否则可能导致脚本无法运行！',
						issueLinks('遇到问题？')
					]).outerHTML
				}
			},
			onrender({ panel }) {
				const render = () => panel.body.replaceChildren(createGuide());
				render();
				/**
				 * 桌面端配置可能比页面渲染晚到：到了就重画，
				 * 否则首页会一直停在「AI 答题尚未配置 / 去配置」
				 */
				registerPanelRefresh(
					panel,
					render,
					() => `${isUsingDesktopConfig()}|${aiConfigReady()}|${enabledBankCount()}`
				);
			}
		}),
		feedback: new Script({
			name: '问题反馈',
			matches: [['所有页面', /.*/]],
			namespace: 'common.feedback',
			configs: {
				notes: {
					defaultValue: $ui.notes(['欢迎提 Issue，附上「日志」报错能更快定位。']).outerHTML
				}
			},
			onrender({ panel }) {
				panel.body.replaceChildren(createFeedback());
			}
		}),
		settings: new Script({
			name: '全局设置',
			matches: [['所有页面', /.*/]],
			namespace: 'common.settings',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'鼠标移动到按钮或者输入框，可以看到提示！',
						'想要自动答题必须设置 “题库配置” ',
						'设置后进入章节测试，作业，考试页面即可自动答题。',
						issueLinks('脚本异常？')
					]).outerHTML
				},
				answererWrappers: {
					separator: '自动答题设置',
					defaultValue: [] as AnswererWrapper[],
					/** 走 answer-config-sync 的双向通道，不再参与桌面端的全量配置同步，避免两条通道互相覆盖 */
					extra: { appConfigSync: false }
				},
				/**
				 * 每次提问附带的题目图片上限
				 *
				 * 公式/图表题不发图，模型只能看文字瞎猜；但张数太多会撑爆请求体
				 * （网关常见 1MB 上限，超了直接 413）。30 张压缩后约 200KB 出头，
				 * 主流多模态模型都吃得下，所以默认给到 30，觉得慢可以往下调。
				 */
				answerImagesLimit: {
					label: '每次提问附带的题目图片上限（张）',
					defaultValue: 30,
					attrs: {
						type: 'number',
						min: 1,
						step: 1,
						max: 100,
						title: '单题提问和整卷重做时，随请求附带的题目图片张数上限。发得越多覆盖的题目越全，但请求体也越大。默认 30'
					}
				},
				/**
				 * 禁用的题库
				 */
				disabledAnswererWrapperNames: {
					defaultValue: [] as string[],
					extra: { appConfigSync: false }
				},
				answererWrappersButton: {
					label: '题库配置',
					defaultValue: '点击配置',
					attrs: {
						type: 'button'
					},
					onload() {
						/** 统一配置模式：只给提示和跳转，不给编辑入口 */
						if (isUsingDesktopConfig()) {
							this.value = '已开启同步桌面端统一配置';
							this.onclick = () => openDesktopSettings();
							return;
						}
						const aws: any[] = CommonProject.scripts.settings.cfg.answererWrappers || [];
						this.value = aws.length ? aws.length + ' 个可用题库（点击进入配置）' : '点击进入配置';

						this.onclick = () => {
							const aw: any[] = CommonProject.scripts.settings.cfg.answererWrappers || [];
							const copy = $ui.copy('复制题库配置', JSON.stringify(aw, null, 4));

							const list = h('div', [
								h('div', { style: { marginTop: '8px' } }, aw.length ? ['以下是已经解析过的题库配置：', copy] : ''),
								...createAnswererWrapperList(aw)
							]);
							const textarea = h(
								'textarea',
								{
									className: 'modal-input',
									style: { minHeight: '250px', width: 'calc(100% - 20px)', maxWidth: '100%' },
									placeholder: aw.length ? '重新输入题库配置' : '输入你的题库配置...，不会请看上方填写教程'
								},
								aw.length === 0 ? '' : JSON.stringify(aw, null, 4)
							);

							const select = $ui.tooltip(
								h(
									'select',
									{
										className: 'base-style-active-form-control',
										style: { backgroundColor: '#eef2f7', borderRadius: '2px', padding: '2px 8px' }
									},
									[
										h('option', '默认'),
										h(
											'option',
											{
												title:
													'大学生网课题库接口适配器: 将不同的题库整合为一个API接口。详细查看 https://github.com/DokiDoki1103/tikuAdapter'
											},
											'TikuAdapter'
										),
										h(
											'option',
											{
												title:
													'使用 AI 大模型答题，填写 JSON 配置：{ "endpoint": "https://api.openai.com/v1/chat/completions", "apiKey": "sk-xxx", "model": "gpt-4o" }'
											},
											'AI答题'
										)
									]
								)
							);

							const modal = $modal.prompt({
								width: 600,
								maskCloseable: false,
								content: $ui.notes([
									[h('div', { style: { fontSize: '16px', marginBottom: '8px' } }, [h('b', '题库配置填写教程：')])],
									[
										h(
											'div',
											{
												className: 'secondary'
											},
											[
												'如果无法粘贴，请点->：',
												h('button', '读取剪贴板', (btn) => {
													btn.classList.add('base-style-button');
													btn.onclick = () => {
														navigator.clipboard.readText().then((result) => {
															textarea.value = result;
														});
													};
												}),
												'，并同意浏览器上方的剪贴板读取申请。'
											]
										)
									],
									[
										h(
											'div',
											{ className: 'secondary' },
											'如果想添加多个不同的题库配置，请在每个配置之间使用三个井号隔开: ###。'
										)
									],
									[h('div', { className: 'secondary' }, '配置第三方题库出现网页弹窗的，点击永久允许连接。')],
									...(aw.length ? [list] : [])
								]),
								footer: h('div', { style: { width: '100%' } }, [
									h('div', { className: 'separator secondary' }, '题库配置填写/修改区'),
									textarea,
									h('div', { style: { display: 'flex', flexWrap: 'wrap', marginTop: '12px', fontSize: '12px' } }, [
										h('div', ['解析器：', select], (div) => {
											div.style.marginRight = '12px';
											div.style.flex = '1';
										}),
										h('div', { style: { flex: '1', display: 'flex', flexWrap: 'wrap', justifyContent: 'end' } }, [
											h('button', '清空题库配置', (btn) => {
												btn.className = 'modal-cancel-button';
												btn.style.marginRight = '48px';
												btn.onclick = () => {
													$modal.confirm({
														content: '确定要清空题库配置吗？',
														onConfirm: () => {
															$message.success({ content: '已清空，在答题前请记得重新配置。' });
															modal?.remove();
															CommonProject.scripts.settings.cfg.answererWrappers = [];
															this.value = '点击配置';
														}
													});
												};
											}),
											h('button', '关闭', (btn) => {
												btn.className = 'modal-cancel-button';
												btn.style.marginRight = '12px';
												btn.onclick = () => modal?.remove();
											}),
											h('button', '保存配置', (btn) => {
												btn.className = 'modal-confirm-button';
												btn.onclick = async () => {
													const connects: string[] = $gm.getMetadataFromScriptHead('connect');

													const value = textarea.value;

													if (!value) {
														$modal.alert({
															content: h('div', '不能为空！')
														});
														return;
													}
													if (value.includes('adapter-service/search') && (select.value === 'TikuAdapter') === false) {
														$modal.alert({
															content: h('div', [
																'检测到您可能正在使用 ',
																h(
																	'a',
																	{ href: 'https://github.com/DokiDoki1103/tikuAdapter#readme' },
																	'TikuAdapter 题库'
																),
																'，但是您选择的解析器不是 TikuAdapter，请选择 TikuAdapter 解析器，并填写接口地址即可，例如：http://localhost:8060/adapter-service/search，或者忽略此警告。'
															]),
															confirmButtonText: '切换至 TikuAdapter 解析器，并识别接口地址',
															onConfirm() {
																const origin =
																	textarea.value.match(/http:\/\/(.+)\/adapter-service\/search/)?.[1] || '';
																textarea.value = `http://${origin}/adapter-service/search`;
																select.value = 'TikuAdapter';
															}
														});
														return;
													}

													try {
														let awsResult: AnswererWrapper[] = [];
														if (select.value === 'AI答题') {
															let aiConfig: { endpoint: string; apiKey: string; model: string };
															try {
																aiConfig = JSON.parse(value);
															} catch {
																$modal.alert({
																	content:
																		'AI 配置格式错误，请输入 JSON，例如：{ "endpoint": "https://api.openai.com/v1/chat/completions", "apiKey": "sk-xxx", "model": "gpt-4o" }'
																});
																return;
															}
															if (!aiConfig.endpoint || !aiConfig.apiKey || !aiConfig.model) {
																$modal.alert({ content: 'AI 配置缺少 endpoint / apiKey / model 字段' });
																return;
															}
															select.value = '默认';
															awsResult.push({
																name: 'AI答题',
																url: aiConfig.endpoint,
																homepage: 'AI 大模型答题',
																method: 'post',
																type: 'GM_xmlhttpRequest',
																contentType: 'json',
																headers: {
																	'Content-Type': 'application/json',
																	Authorization: 'Bearer ' + aiConfig.apiKey
																},
																data: {
																	model: aiConfig.model,
																	messages: [
																		{
																			role: 'system',
																			content:
																				'你是一个考试答题助手。根据题目、选项和题型选出正确答案。规则：单选题(single)只输出一个选项字母如 A；多选题(multiple)输出多个字母用 # 分隔如 A#B#C；判断题(judgement)输出"正确"或"错误"；填空题(completion)直接输出答案。只输出答案，不要解释。' +
																					aiWebSearchForcePrompt()
																		},
																		{
																			role: 'user',
																			content: '题目：${title}\n选项：${options}\n题型：${type}'
																		}
																	],
																	temperature: 0,
																	...aiThinkingPayload(aiConfig.endpoint),
																	...aiWebSearchPayload(aiConfig.endpoint)
																},
																handler:
																	'return (res)=>{ var c = res && res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content; return [undefined, c ? String(c).trim() : undefined] }'
															});
														} else if (select.value === 'TikuAdapter') {
															if (value.startsWith('http') === false) {
																$modal.alert({
																	content: h('div', [
																		'格式错误，TikuAdapter解析器只能解析 url 链接，请重新输入！或者查看：',
																		h(
																			'a',
																			{ href: 'https://github.com/DokiDoki1103/tikuAdapter#readme' },
																			'https://github.com/DokiDoki1103/tikuAdapter#readme'
																		)
																	])
																});
																return;
															}
															select.value = '默认';
															awsResult.push({
																name: 'TikuAdapter题库',
																url: value,
																homepage: 'https://github.com/DokiDoki1103/tikuAdapter',
																method: 'post',
																type: 'GM_xmlhttpRequest',
																contentType: 'json',
																headers: {},
																data: {
																	// eslint-disable-next-line no-template-curly-in-string
																	question: '${title}',
																	options: {
																		handler: "return (env)=>env.options?.split('\\n')"
																	},
																	type: {
																		handler:
																			" return (env)=> env.type === 'single' ? 0 : env.type === 'multiple' ? 1 : env.type === 'completion' ? 3 : env.type === 'judgement' ? 4 : undefined"
																	}
																},
																handler: "return (res)=>res.answer.allAnswer.map(i=>([res.question,i.join('#')]))"
															});
														} else {
															const contents = value
																.split('###')
																.map((i) => i.trim())
																.filter(Boolean);
															for (const content of contents) {
																awsResult.push(...(await AnswerWrapperParser.from(content)));
															}
														}

														// 为空判断
														if (awsResult.length === 0) {
															$modal.alert({ content: '题库配置不能为空，请重新配置。' });
															return;
														}

														// 唯一化处理
														const result_set: AnswererWrapper[] = [];
														for (const res of awsResult) {
															if (result_set.find((i) => JSON.stringify(i) === JSON.stringify(res))) {
																continue;
															}
															result_set.push(res);
														}
														awsResult = result_set;

														// 判断新旧是否一致，如果一致则提示
														if (
															JSON.stringify(CommonProject.scripts.settings.cfg.answererWrappers) ===
															JSON.stringify(awsResult)
														) {
															$modal.alert({ content: h('div', ['题库配置没有变化，请重新配置！']) });
															return;
														}

														// 判断题库是否超过限制（10个），如果超过则提示
														if (awsResult.length > 10) {
															$modal.alert({
																content: h('div', [
																	'题库配置过多可能会导致答题效率降低，建议不超过10个题库，目前解析到' +
																		awsResult.length +
																		'个题库，请删除一些不必要的题库后重新配置！'
																])
															});
															return;
														}

														CommonProject.scripts.settings.cfg.answererWrappers = awsResult;
														this.value = '当前有' + awsResult.length + '个可用题库';
														$modal.confirm({
															width: 600,
															content: h('div', [
																h('div', [
																	'配置成功，',
																	h('b', ' 刷新网页后 '),
																	'重新进入',
																	h('b', ' 答题页面 '),
																	'即可。',
																	'解析到的题库如下所示:'
																]),
																...createAnswererWrapperList(awsResult)
															]),
															onConfirm: () => {
																if ($gm.isInGMContext()) {
																	top?.document.location.reload();
																}
															},
															...($gm.isInGMContext()
																? {
																		confirmButtonText: '立即刷新',
																		cancelButtonText: '稍后刷新'
																  }
																: {})
														});

														// 格式化文本
														textarea.value = JSON.stringify(awsResult, null, 4);

														// 检测 connects.length 是因为 如果在软件的软件设置全局配置中，上下文的 GM_info 会变成空
														if (connects.length) {
															// 检测是否有域名白名单
															const notAllowed: string[] = [];

															// 如果是通用版本，则不检测
															if (connects.includes('*')) {
																return;
															}

															for (const aw of awsResult) {
																if (connects.some((connect) => new URL(aw.url).hostname.includes(connect)) === false) {
																	notAllowed.push(aw.url);
																}
															}
															if (notAllowed.length) {
																$modal.alert({
																	width: 600,
																	maskCloseable: false,
																	title: '警告',
																	content: h('div', [
																		h('div', [
																			'配置成功，但检测到以下 域名/ip 不在脚本的白名单中，请安装 : ',
																			'鸿鹄易学全域名通用版本',
																			'，或者手动添加 @connect ，否则无法进行请求。',
																			h(
																				'ul',
																				notAllowed.map((url) => h('li', new URL(url).hostname))
																			)
																		])
																	])
																});
															}
														}
													} catch (e: any) {
														$modal.alert({
															content: h('div', [h('div', '解析失败，原因如下 :'), h('div', e.message)])
														});
													}
												};
											})
										])
									])
								])
							});
						};
					}
				},
				/**
				 * 题库 + AI 配置是否使用桌面端的统一配置
				 *
				 * 打开（默认）：扩展面板不提供编辑入口，配置统一在桌面端「题库与 AI 配置」页维护。
				 *   客户端启动浏览器时注入一次；浏览器运行期间桌面端有改动，5 秒内下发到扩展。
				 * 关闭：本浏览器单独配置，不与桌面端同步，桌面端也不再下发。
				 * 开关本身是「这台浏览器怎么用」的本地决定，所以不参与全量同步。
				 */
				/**
				 * 由桌面端管理（一次性标记）
				 *
				 * 桌面端第一次往扩展注入配置时把它置 true，之后**永不改变**。
				 * 扩展只认这一个标记决定面板是不是只读：
				 * - 从没装过桌面端 → 没有这个键 → 面板可正常编辑
				 * - 装过桌面端 → true → 只读，题库/AI 统一在桌面端维护
				 *
				 * 相比原来的「开关 + 心跳时间戳 + 7 天有效期」，少了两层会失效的东西：
				 * 浏览器挂着不关、卸载了桌面端、客户端版本没更新，都不会让状态漂移。
				 */
				desktopManaged: {
					defaultValue: false,
					extra: { appConfigSync: false },
					/** 纯内部标记，不渲染（`showIf` 指向不存在的键） */
					showIf: 'common.settings.zzInternalOnlyNeverRendered'
				},
				/**
				 * 使用桌面端统一配置
				 *
				 * 只在「由桌面端管理的浏览器」上出现：`showIf` 依赖 `desktopManaged`，
				 * 那个标记只有桌面端注入时才为 true。纯扩展用户（从没装过桌面端）看不到这一项，
				 * 面板就是普通的本地配置，不会被一个用不上的开关占位。
				 *
				 * 桌面端浏览器里它是可见的、默认勾选；用户主动取消即可回到本浏览器独立配置。
				 */
				useDesktopAnswerConfig: {
					label: '使用桌面端统一配置',
					defaultValue: true,
					extra: { appConfigSync: false },
					attrs: {
						type: 'checkbox',
						title:
							'开启后题库与 AI 统一在桌面端「题库与 AI 配置」页维护，自动下发到本浏览器；关闭则本浏览器单独配置，不与桌面端同步。'
					},
					showIf: 'common.settings.desktopManaged'
				},
				upload: {
					label: '答题完成后',
					tag: 'select',
					defaultValue: 80 as WorkUploadType,
					options: [
						['save', '自动保存', '完成后自动保存答案, 注意如果你开启了随机作答, 有可能分辨不出答案是否正确。'],
						['nomove', '不保存也不提交', '等待时间过后将会自动下一节, 适合在测试脚本时使用。'],
						...([10, 20, 30, 40, 50, 60, 70, 80, 90].map((rate) => [
							rate,
							`搜到${rate}%的题目则自动提交`,
							`例如: 100题中查询到 ${rate} 题的答案,（答案不一定正确）, 则会自动提交。`
						]) as [any, string, string][]),
						['100', '每个题目都查到答案才自动提交', '答案不一定正确'],
						['force', '强制自动提交', '不管答案是否正确直接强制自动提交，如需开启，请配合随机作答谨慎使用。']
					],
					attrs: {
						title:
							'自动答题完成后的设置，目前仅在 超星学习通的章节测试 中生效, 鼠标悬浮在选项上可以查看每个选项的具体解释。'
					}
				},
				thread: {
					label: '线程数量（个）',
					attrs: {
						type: 'number',
						min: 1,
						step: 1,
						max: 3,
						title:
							'同一时间内答题线程工作的数量（例子：三个线程则代表一秒内同时搜索三道题），过多可能导致题库服务器压力过大，请适当调低。'
					},
					defaultValue: 1
				},
				'work-when-no-job': {
					defaultValue: false,
					label: '(仅超星)强制答题',
					attrs: {
						type: 'checkbox',
						title:
							'当章节测试左上角并没有黄色任务点的时候依然进行答题（没有任务点说明此作业可能不计入总成绩，如果老师要求则可以开启）'
					}
				},
				'randomWork-choice': {
					defaultValue: false,
					label: '(仅超星)随机选择',
					attrs: { type: 'checkbox', title: '题库搜索不到答案时，随机选择任意一个选项，仅支持超星章节测试' }
				},
				'randomWork-complete': {
					defaultValue: false,
					label: '(仅超星)随机填空',
					attrs: { type: 'checkbox', title: '题库搜索不到答案时，随机填写以下任意一个文案，仅支持超星章节测试' }
				},
				'randomWork-completeTexts-textarea': {
					defaultValue: ['不会', '不知道', '不清楚', '不懂', '不会写'].join('\n'),
					label: '(仅超星)随机填空文案',
					tag: 'textarea',
					showIf: 'common.settings.randomWork-complete',
					attrs: { title: '每行一个，随机填入', style: { minWidth: '200px', minHeight: '50px' } },
					onload(el) {
						el.addEventListener('change', () => {
							if (String(el.value).trim() === '') {
								el.value = el.defaultValue;
							}
						});
					}
				},
				advancedSettings: {
					...dropdownStyle,
					defaultValue: false,
					label: '高级设置',
					attrs: { type: 'checkbox', title: '请谨慎使用高级设置，可能会影响答题效果，小白在未理解的情况下谨慎调整。' }
				},
				answerWrapperHandlerTimeout: {
					showIf: 'common.settings.advancedSettings',
					elementClassName: 'config-details',
					label: '搜题最大耗时（秒）',
					attrs: {
						type: 'number',
						min: 10,
						step: 1,
						max: 3 * 60,
						title: '搜题超时时间，单位为秒，超过这个时间直接放弃，进行下一题搜索。'
					},
					defaultValue: 120
				},
				stopSecondWhenFinish: {
					showIf: 'common.settings.advancedSettings',
					elementClassName: 'config-details',
					label: '答题结束后暂停（秒）',
					attrs: {
						type: 'number',
						min: 3,
						step: 1,
						max: 9999,
						title: '自动答题脚本结束后暂停的时间（方便查看和检查）。'
					},
					defaultValue: 3
				},
				period: {
					showIf: 'common.settings.advancedSettings',
					elementClassName: 'config-details',
					label: '搜题间隔（秒）',
					attrs: {
						type: 'number',
						min: 1,
						step: 1,
						max: 60,
						title: '每道题的搜题间隔时间，不建议太低，避免增加服务器压力。'
					},
					defaultValue: 3
				},
				answerSeparators: {
					showIf: 'common.settings.advancedSettings',
					elementClassName: 'config-details',
					label: '答案分隔符',
					attrs: {
						title: "分隔答案的符号，例如：答案1#答案2#答案3，分隔符为 #， 使用英文逗号进行隔开 : ',' "
					},
					defaultValue: ['===', '#', '---', '###', '|', ';', '；'].join(','),
					onload(el) {
						el.addEventListener('change', () => {
							if (String(el.value).trim() === '') {
								el.value = el.defaultValue;
							}
						});
					}
				},
				redundanceWordsText: {
					showIf: 'common.settings.advancedSettings',
					elementClassName: 'config-details',
					defaultValue: [
						'单选题(必考)',
						'填空题(必考)',
						'多选题(必考)',
						'(单选题)',
						'(多选题)',
						'(判断题)',
						'(填空题)',
						'【单选题】',
						'【多选题】',
						'【填空题】',
						'【判断题】',
						'【單選题】',
						'【多選题】',
						'【判斷题】',
						'【Single Choice】',
						'【Multiple Choice】',
						'【single choice】',
						'【multiple choice】',
						'【True or False】'
					].join('\n'),
					label: '题目冗余字段自动删除',
					tag: 'textarea',
					attrs: {
						title: '在搜题的时候自动删除多余的文字，以便提高搜题的准确度，每行一个。',
						style: { minWidth: '200px', minHeight: '50px' }
					},
					onload(el) {
						el.addEventListener('change', () => {
							if (String(el.value).trim() === '') {
								el.value = el.defaultValue;
							}
						});
					}
				},
				notification: {
					separator: '其他设置',
					label: '系统通知',
					attrs: {
						title:
							'允许脚本发送系统通知，只有重要事情发生时会发送系统通知，尽量避免用户受到骚扰（在电脑屏幕右侧显示通知弹窗，例如脚本执行完毕，图形验证码，版本更新等通知）。'
					},
					tag: 'select',
					defaultValue: 'only-notify' as 'only-notify' | 'notify-and-voice' | 'all' | 'no-notify',
					options: [
						['only-notify', '只显示右下角通知'],
						['notify-and-voice', '通知以及提示音（叮的一声）'],
						['all', '通知，提示音，以及任务栏闪烁提示'],
						['no-notify', '关闭系统通知']
					]
				},
				notificationWebhooks: {
					label: '通知回调',
					attrs: {
						title:
							// eslint-disable-next-line no-template-curly-in-string
							'发送系统通知时发送回调请求，用于专业开发人员对接其他通知系统。（每行填写一个URL，顺序发送GET请求，${message} 为消息占位符，可用于消息变量替换）'
					},
					tag: 'textarea',
					defaultValue: ''
				},
				enableQuestionCaches: {
					label: '题库缓存功能',
					defaultValue: true,
					attrs: { type: 'checkbox', title: '详情请前往 通用-其他应用-题库拓展查看。' }
				}
			},
			methods() {
				return {
					/**
					 * 获取自动答题配置，包括题库配置
					 */
					getWorkOptions: () => {
						// 使用 json 深拷贝，防止修改原始配置
						const workOptions: typeof this.cfg = JSON.parse(JSON.stringify(this.cfg));

						const disabled = this.cfg.disabledAnswererWrapperNames || [];
						/** 用户是否显式停用了 AI（题库列表里的「禁用」） */
						const aiDisabled = disabled.includes('AI答题');

						/**
						 * 过滤掉被禁用的题库
						 */
						workOptions.answererWrappers = (workOptions.answererWrappers || []).filter(
							(aw) => !disabled.includes(aw.name)
						);

						/**
						 * 桌面端统一配置模式下补一份 `AI答题`
						 *
						 * 这种模式下扩展面板的 AI 卡片被提示卡替代（没有「启用」按钮），
						 * 桌面端保存时也只保留已有的 AI 条目、从不创建 —— 不补的话
						 * 所有平台都会误报「你还没设置题库」，用户在扩展里也没有自救入口。
						 *
						 * 纯扩展端不自动补：那里有「启用」按钮，保持「填配置 ≠ 启用」的语义，
						 * 免得用户只是试填了 key 就被每题都调用 AI。
						 */
						if (!aiDisabled && isUsingDesktopConfig()) {
							ensureAiAnswererWrapper(workOptions.answererWrappers);
						}

						// AI 题库的提示词/模型在「启用」时就被写死进配置了，这里按当前代码刷新副本
						refreshAiAnswererWrapper(workOptions.answererWrappers);

						return workOptions;
					},
					/**
					 * 根据全局设置的配置，发起通知
					 * @param content
					 * @param opts
					 */
					notificationBySetting: (
						content: string,
						opts?: {
							extraTitle?: string;
							/** 显示时间，单位为秒，默认为 30 秒， 0 则表示一直存在 */
							duration?: number;
							/** 通知点击时 */
							onclick?: () => void;
							/** 通知关闭时 */
							ondone?: () => void;
						}
					) => {
						if (this.cfg.notification !== 'no-notify') {
							$gm.notification(content, {
								extraTitle: opts?.extraTitle,
								duration: opts?.duration ?? 30,
								important: this.cfg.notification === 'all',
								silent: this.cfg.notification === 'only-notify'
							});

							const message = (opts?.extraTitle ? opts?.extraTitle + '：' : '') + content;

							const webhooks = this.cfg.notificationWebhooks
								.split('\n')
								.map((i) => i.trim())
								.filter(Boolean);

							for (const webhook of webhooks) {
								let resolved_webhook = webhook;
								// eslint-disable-next-line no-template-curly-in-string
								resolved_webhook = webhook.replace('${message}', encodeURIComponent(message));
								request(resolved_webhook, {
									method: 'get',
									type: 'GM_xmlhttpRequest'
								})
									.then((result) => {
										console.debug('通知回调成功', { webhook: resolved_webhook, result });
									})
									.catch((err) => {
										console.debug('通知回调失败', { webhook: resolved_webhook, err });
									});
							}
						}
					}
				};
			},
			// 实时更新内部设置
			oncomplete() {
				AnswerWrapperHandlerConfig.timeout_seconds = this.cfg.answerWrapperHandlerTimeout;
				this.onConfigChange('answerWrapperHandlerTimeout', (sec) => {
					AnswerWrapperHandlerConfig.timeout_seconds = sec;
				});
			},
			onrender({ panel }) {
				// 因为需要用到 GM_xhr 所以判断是否处于用户脚本环境
				if ($gm.isInGMContext()) {
					panel.body.replaceChildren(...(this.cfg.answererWrappers.length ? [h('hr')] : []));
					const testNotification = h(
						'button',
						{ className: 'base-style-button', disabled: this.cfg.answererWrappers.length === 0 },
						'测试系统通知'
					);
					testNotification.onclick = () => {
						this.methods.notificationBySetting('这是一条测试通知');
					};
					const refresh = h(
						'button',
						{ className: 'base-style-button', disabled: this.cfg.answererWrappers.length === 0 },
						'刷新题库状态'
					);

					refresh.onclick = () => {
						updateState();
					};
					const tableContainer = h('div');
					refresh.style.display = 'none';
					tableContainer.style.display = 'none';
					panel.body.append(h('div', { style: { display: 'flex' } }, [testNotification, refresh]), tableContainer);

					// 更新题库状态
					const updateState = async () => {
						// 清空元素
						tableContainer.replaceChildren();

						let loadedCount = 0;

						if (this.cfg.answererWrappers.length) {
							refresh.style.display = 'block';
							tableContainer.style.display = 'block';
							refresh.textContent = '正在加载题库状态...';
							refresh.setAttribute('disabled', 'true');

							const table = h('table');
							table.style.width = '100%';
							this.cfg.answererWrappers.forEach(async (item) => {
								if (item.name === 'AI答题') {
									const aiBody = h('tbody');
									aiBody.append(h('td', item.name));
									aiBody.append(
										h('td', [
											$ui.tooltip(
												h('span', { title: 'AI 答题无需题库健康检查，请在「AI 答题配置」面板测试连接' }, 'AI 答题')
											)
										])
									);
									aiBody.append(h('td', '—'));
									table.append(aiBody);
									loadedCount++;
									if (loadedCount === this.cfg.answererWrappers.length) {
										setTimeout(() => {
											refresh.textContent = '刷新题库状态';
											refresh.removeAttribute('disabled');
										}, 2000);
									}
									return;
								}
								const t = Date.now();
								let success = false;
								let error;
								const isDisabled = this.cfg.disabledAnswererWrapperNames.find((name) => name === item.name);

								const res = isDisabled
									? false
									: await Promise.race([
											(async () => {
												try {
													return await request(new URL(item.url).origin + '/?t=' + t, {
														type: 'GM_xmlhttpRequest',
														method: 'head',
														responseType: 'text'
													});
												} catch (err) {
													error = err;
													return false;
												}
											})(),
											(async () => {
												await $.sleep(10 * 1000);
												return false;
											})()
									  ]);
								if (typeof res === 'string') {
									success = true;
								} else {
									success = false;
								}

								const body = h('tbody');
								body.append(h('td', item.name));
								body.append(
									h('td', [
										$ui.tooltip(
											h(
												'span',
												{ title: isDisabled ? '题目已经被停用，请在上方题库配置中点击开启。' : '' },
												success ? '连接成功' : isDisabled ? '已停用' : error ? '连接失败' : '连接超时'
											)
										)
									])
								);
								body.append(h('td', `延迟 : ${success ? Date.now() - t : '---'}/ms`));
								table.append(body);
								loadedCount++;

								if (loadedCount === this.cfg.answererWrappers.length) {
									setTimeout(() => {
										refresh.textContent = '刷新题库状态';
										refresh.removeAttribute('disabled');
									}, 2000);
								}
							});
							tableContainer.append(table);
						} else {
							refresh.style.display = 'none';
							tableContainer.style.display = 'none';
						}
					};

					updateState();

					this.offConfigChange(state.setting.listenerIds.aw);
					state.setting.listenerIds.aw = this.onConfigChange('answererWrappers', (_, __, remote) => {
						if (remote === false) {
							updateState();
						}
					});
				}
			}
		}),
		aiSettings: new Script({
			name: 'AI 答题配置',
			matches: [['所有页面', /.*/]],
			namespace: 'common.ai-settings',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'填写 AI API 信息后，点击「启用 AI 答题」，将自动替代题库进行答题。',
						'兼容 OpenAI 接口格式（OpenAI / DeepSeek / 智谱 GLM / Kimi / 硅基流动等）。',
						'API 地址可只填域名（如 https://api.deepseek.com），将自动补全 /v1/chat/completions；若已含完整路径则保持不变。',
						'思考模式默认开启（正确率更高）；关掉能让每题快十几秒，但多选题、判断题更容易出错。',
						'「允许 AI 联网搜索」在符合 DeepSeek 联网搜索 API 规范、支持 deepseek_web_search 服务端工具的接口生效：模型判断需要时先联网检索再作答，搜索本身不计费，但每题会多等几秒；接口不支持时会自动去掉工具重试。',
						'「强制联网搜索」打开后会在提示词里明确要求「必须进行联网搜索查证」后再作答，不再由模型自行决定要不要搜；它依赖「允许 AI 联网搜索」，接口不支持联网搜索工具时仍会自动回退为不联网作答。',
						'API Key 仅保存在本地，不会上传到任何第三方服务器。'
					]).outerHTML
				},
				aiEndpoint: {
					defaultValue: DEFAULT_AI_ENDPOINT,
					extra: { appConfigSync: false }
				},
				aiApiKey: {
					defaultValue: '',
					extra: { appConfigSync: false }
				},
				aiModel: {
					defaultValue: DEFAULT_AI_MODEL,
					extra: { appConfigSync: false }
				},
				/** 思考模式：默认开（DeepSeek 官方默认也是开），关掉能快十几秒但正确率下降 */
				aiThinking: {
					defaultValue: true,
					extra: { appConfigSync: false }
				},
				/**
				 * 联网搜索：符合 DeepSeek 联网搜索 API 规范（支持 deepseek_web_search）的接口均可使用
				 *
				 * 官方把「联网搜索」做成了服务端工具（`deepseek_web_search`），
				 * 模型自己判断要不要搜，搜索和抓取都在服务端完成、不计费；
				 * 代价是每题多等几秒（开思考时是深度思考搜索，更久）。
				 * 接口不认这个工具时由载荷重试自动去掉 tools 再发，并记住该接口。
				 */
				aiWebSearch: {
					defaultValue: true,
					extra: { appConfigSync: false }
				},
				/**
				 * 强制联网搜索（默认关）
				 *
				 * 打开后在系统提示词里明确要求「必须进行联网搜索查证」，而不是交给模型自行判断
				 * 要不要搜；仍然走同一个 `deepseek_web_search` 服务端工具，接口不支持工具时
				 * 照常由载荷重试去掉 tools 回退。依赖「允许 AI 联网搜索」，关掉联网搜索时本项一并失效。
				 */
				aiWebSearchForce: {
					defaultValue: false,
					extra: { appConfigSync: false }
				},
				/**
				 * 多图题合并成一张题目卡片
				 *
				 * 一题带好几张图（公式 + 图表 + 每个选项一张）时，分开发图模型容易把图和选项配错；
				 * 合成一张「题干文字 + 图片 + 选项」的卡片后只有一张图、顺序和卷面一致。
				 * 单图题不合成（原图更清晰），所以默认开没有代价。
				 */
				aiQuestionCard: {
					defaultValue: true,
					extra: { appConfigSync: false }
				},
				referenceDocs: {
					defaultValue: [] as ReferenceDoc[],
					extra: { appConfigSync: false }
				}
			},
			onrender({ panel }) {
				const render = () => panel.body.replaceChildren(createAiConfigCard());
				render();
				/** 同上：统一配置模式下这张卡片的形态完全取决于桌面端有没有下发成功 */
				registerPanelRefresh(panel, render, () => {
					const cfg: any = CommonProject.scripts.aiSettings.cfg;
					return [
						isUsingDesktopConfig(),
						cfg.aiEndpoint || '',
						cfg.aiApiKey ? 'k' : '',
						cfg.aiModel || '',
						cfg.aiThinking,
						cfg.aiWebSearch,
						cfg.aiWebSearchForce,
						cfg.aiQuestionCard,
						(cfg.referenceDocs || []).length
					].join('|');
				});
			},
			/**
			 * 把 AI 配置写进「AI答题」wrapper
			 *
			 * 答题时实际用的是 `answererWrappers` 里 `AI答题` 那一项的 `url` /
			 * `headers.Authorization` / `data.messages`，不是 `aiApiKey` 这些配置项。
			 * 原来只在 AI 配置卡片渲染时（`updateBtns()`）才同步一次 ——
			 * 但统一配置模式下那张卡片被提示卡替代，不再渲染，
			 * 结果就是「桌面端改了 key、扩展里 wrapper 还挂着旧 key」，答题一直失败。
			 *
			 * 现在改成配置项一变就同步，和面板是否渲染无关。
			 */
			onstart() {
				const syncWrapper = () => {
					const aws: any[] = CommonProject.scripts.settings.cfg.answererWrappers || [];
					const idx = aws.findIndex((w: any) => w && w.name === 'AI答题');
					/** 没有 AI wrapper 说明用户没启用 AI 答题，不主动创建 */
					if (idx === -1) return;
					/**
					 * Key 为空时**什么都不改**
					 *
					 * 配置可能在别处被清空（面板里清掉输入框、桌面端保存了空白表单），
					 * 以前这里会无条件写回 `Bearer ` + 空串和 normalize('') 得到的
					 * 相对地址 `/v1/chat/completions` —— 一个原本能用的 wrapper 被就地写坏，
					 * 而 refreshAiAnswererWrapper 因为「配置不完整」又不会修它，只能靠用户重填。
					 */
					const ai = resolveAiConfig();
					if (!ai) return;
					const next = [...aws];
					const wrapper: any = {
						...next[idx],
						url: normalizeAiEndpoint(ai.endpoint),
						headers: {
							...(next[idx].headers || {}),
							'Content-Type': 'application/json',
							Authorization: 'Bearer ' + ai.apiKey
						},
						data: {
							...applyAiExtras(next[idx].data, ai.endpoint),
							model: ai.model,
							messages: buildAiMessages(buildAiReferenceDocs())
						},
						inlineImages: true
					};
					/** 联网搜索开关/接口地址变了，超时预算和 tools 字段都要跟着变 */
					applyAiTimeout(wrapper, ai.endpoint);
					next[idx] = wrapper;
					CommonProject.scripts.settings.cfg.answererWrappers = next;
				};

				syncWrapper();
				this.onConfigChange('aiApiKey', syncWrapper);
				this.onConfigChange('aiEndpoint', syncWrapper);
				this.onConfigChange('aiModel', syncWrapper);
				this.onConfigChange('aiThinking', syncWrapper);
				this.onConfigChange('aiWebSearch', syncWrapper);
				this.onConfigChange('aiWebSearchForce', syncWrapper);
				this.onConfigChange('referenceDocs', syncWrapper);
			}
		}),
		workResults: new Script({
			name: '搜索结果',
			matches: [['所有页面', /.*/]],
			namespace: 'common.work-results',
			configs: {
				notes: {
					defaultValue: $ui.notes(['点击题目序号，查看搜索结果', '如果没有搜到，可能是题库没有收录该题目答案'])
						.outerHTML
				},
				/**
				 * 显示类型
				 * list: 显示为题目列表
				 * numbers: 显示为序号列表
				 */
				type: {
					label: '显示类型',
					tag: 'select',
					options: [
						['numbers', '序号列表'],
						['questions', '题目列表']
					],
					attrs: {
						title: '使用题目列表可能会造成页面卡顿。'
					},
					defaultValue: 'numbers' as 'questions' | 'numbers'
				},
				totalQuestionCount: {
					defaultValue: 0
				},
				requestedCount: {
					defaultValue: 0
				},
				resolvedCount: {
					defaultValue: 0
				},
				currentResultIndex: {
					defaultValue: 0
				},
				/**
				 * 是否为动态答题器（题目动态加载，结果逐题累积，例如超星非整卷预览、智慧树/智慧职教逐题作答），
				 * 动态答题器不会自动清空搜索结果，因此需要显示手动清空按钮
				 */
				dynamicResults: {
					defaultValue: false
				},
				questionPositionSyncHandlerType: {
					defaultValue: undefined as keyof typeof state.workResult.questionPositionSyncHandler | undefined
				}
			},
			methods() {
				return {
					/**
					 * 从搜索结果中计算状态，并更新
					 */
					updateWorkStateByResults: (results: { requested: boolean; resolved: boolean }[]) => {
						this.cfg.totalQuestionCount = results.length;
						this.cfg.requestedCount = results.filter((result) => result.requested).length;
						this.cfg.resolvedCount = results.filter((result) => result.resolved).length;
					},
					/**
					 * 更新状态
					 */
					updateWorkState: (state: { totalQuestionCount: number; requestedCount: number; resolvedCount: number }) => {
						this.cfg.totalQuestionCount = state.totalQuestionCount;
						this.cfg.requestedCount = state.requestedCount;
						this.cfg.resolvedCount = state.resolvedCount;
					},
					/**
					 * 刷新状态
					 */
					refreshState: () => {
						this.cfg.totalQuestionCount = 0;
						this.cfg.requestedCount = 0;
						this.cfg.resolvedCount = 0;
					},
					/**
					 * 清空搜索结果
					 */
					clearResults: () => {
						return $store.setTab(TAB_WORK_RESULTS_KEY, []);
					},
					getResults(): Promise<SimplifyWorkResult[]> | undefined {
						return $store.getTab(TAB_WORK_RESULTS_KEY) || undefined;
					},
					setResults(results: SimplifyWorkResult[]) {
						return $store.setTab(TAB_WORK_RESULTS_KEY, results);
					},
					async appendResults(results: SimplifyWorkResult[]) {
						const data = (await $store.getTab(TAB_WORK_RESULTS_KEY)) || [];
						data.push(...results);
						return $store.setTab(TAB_WORK_RESULTS_KEY, data);
					},
					/**
					 * 【全量模式】更新指定序号的结果（仅更新该序号，不触碰其他结果）。
					 * 用于整卷答题：onResultsUpdate(current, index, res) 时逐项推进，
					 * 数组长度不足时以空占位结果补齐中间空位（多线程答题结果可能乱序到达）。
					 */
					update: async (index: number, result: SimplifyWorkResult): Promise<void> => {
						const data = (await $store.getTab(TAB_WORK_RESULTS_KEY)) || [];
						const placeholder = {
							question: '',
							searchInfos: [],
							requested: false,
							resolved: false,
							type: undefined
						} as unknown as SimplifyWorkResult;
						while (data.length < index) {
							data.push(placeholder);
						}
						data[index] = result;
						await $store.setTab(TAB_WORK_RESULTS_KEY, data);
						CommonProject.scripts.workResults.methods.updateWorkStateByResults(data);
					},
					/**
					 * 【全量模式】填充全部题目：
					 * 整卷答题时于 onResultsInit 调用，使结果面板立即显示全部题目（等待处理中），
					 * 随后由 update 逐项推进状态（等待搜索中→等待答题中→已答题/失败）。
					 */
					fillAll: async (results: SimplifyWorkResult[]): Promise<void> => {
						await $store.setTab(TAB_WORK_RESULTS_KEY, results);
						CommonProject.scripts.workResults.methods.updateWorkStateByResults(results);
					},
					/**
					 * 动态答题器结果 upsert：检测到题目即在结果面板占位（等待搜索中），
					 * 随后每次状态推进（等待答题中→已答题/失败）原地更新。
					 * 按题干匹配已有结果，空题目文本不参与匹配（防止多个空标题占位互相覆盖）。
					 */
					append: async (result: SimplifyWorkResult): Promise<void> => {
						CommonProject.scripts.workResults.cfg.dynamicResults = true;
						const data = (await $store.getTab(TAB_WORK_RESULTS_KEY)) || [];
						const index = result.question
							? data.findIndex((r: SimplifyWorkResult) => r.question === result.question)
							: -1;
						if (index >= 0) {
							data[index] = result;
						} else {
							data.push(result);
						}
						await $store.setTab(TAB_WORK_RESULTS_KEY, data);
						CommonProject.scripts.workResults.methods.updateWorkStateByResults(data);
					},
					/**
					 * 记下「这一轮提交给 AI 的整卷」
					 *
					 * 结果面板上会多一个「AI 卷面」入口，点开能看到模型实际收到的题干、
					 * 选项、上次答案和图片编号 —— 排查「AI 为什么把对的改错了」全靠它。
					 * 只写 tab 级存储：这是本次答题现场，关标签页/重启浏览器就该清掉。
					 */
					setAiPaper(paper: AiPaperSnapshot | null) {
						return $store.setTab(TAB_WORK_AI_PAPER_KEY, paper);
					},
					getAiPaper(): Promise<AiPaperSnapshot | null> {
						return $store.getTab(TAB_WORK_AI_PAPER_KEY);
					},
					clearAiPaper() {
						return $store.setTab(TAB_WORK_AI_PAPER_KEY, null);
					},
					/**
					 * 刷新搜索结果状态，清空搜索结果，置顶搜索结果面板
					 */
					init(opts?: {
						questionPositionSyncHandlerType?: keyof typeof state.workResult.questionPositionSyncHandler;
						dynamic?: boolean;
					}) {
						CommonProject.scripts.workResults.cfg.questionPositionSyncHandlerType =
							opts?.questionPositionSyncHandlerType;
						CommonProject.scripts.workResults.cfg.dynamicResults = opts?.dynamic ?? false;
						// 刷新搜索结果状态
						CommonProject.scripts.workResults.methods.refreshState();
						// 清空搜索结果
						CommonProject.scripts.workResults.methods.clearResults();
						// 上一份「AI 卷面」也一起清掉，别把上一张卷子的内容带到这次
						CommonProject.scripts.workResults.methods.clearAiPaper();
					},
					/**
					 * 创建搜索结果面板
					 * @param mount 挂载点
					 */
					createWorkResultsPanel: (mount?: HTMLElement) => {
						const container = mount || h('div');
						container.style.width = '400px';
						/** 进度行常驻：面板一渲染就能显示「AI 思考中」，不必等第一题结果回来 */
						container.append(progressRowFor(container));
						/** 记录滚动高度 */
						let scrollPercent = 0;

						/** 列表 */
						const list = h('div', { className: 'work-result-list' });

						/** 是否悬浮在题目上 */
						let mouseoverIndex = -1;

						list.onscroll = () => {
							scrollPercent = list.scrollTop / list.scrollHeight;
						};

						/**
						 * 「AI 卷面」入口：重做过一轮之后才有
						 *
						 * 把真正发给模型的整段提示词摆出来（题干、选项、上次答案、图片编号），
						 * 是只读查看，弹窗里可以直接全选复制，方便对照「AI 到底看到了什么」。
						 */
						const createAiPaperLink = (paper: AiPaperSnapshot | null) => {
							if (!paper) return null;
							const link = h('a', `AI 卷面（第${paper.round}轮）`, (btn) => {
								btn.style.cursor = 'pointer';
								btn.onclick = () => {
									$modal.prompt({
										width: 820,
										content: `第 ${paper.round} 轮提交给 AI 的整卷（${paper.count} 题，随请求附图 ${paper.images} 张），可直接全选复制：`,
										modalInputType: 'textarea',
										inputDefaultValue: paper.text,
										onConfirm: () => {}
									});
								};
							});
							link.title = '查看这一轮真正发给 AI 的题干、选项、上次答案和图片编号';
							return link;
						};

						/** 给序号设置样式 */
						const setNumStyle = (result: SimplifyWorkResult, num: HTMLElement, index: number) => {
							if (result.requested) {
								num.classList.add('requested');
							}

							if (index === this.cfg.currentResultIndex) {
								num.classList.add('active');
							}

							if (result.finish) {
								num.classList.add('finish');
							} else {
								if (
									result.requested &&
									result.resolved &&
									(result.error?.trim().length !== 0 || result.searchInfos.length === 0 || result.finish === false)
								) {
									num.classList.add('error');
								}
							}
						};

						/** 渲染结果面板 */
						const render = debounce(async () => {
							const results: SimplifyWorkResult[] | undefined =
								await CommonProject.scripts.workResults.methods.getResults();
							/** 有整卷重做的卷面才给「AI 卷面」入口 */
							const aiPaper = (await CommonProject.scripts.workResults.methods.getAiPaper()) || null;

							if (results?.length) {
								// 如果序号指向的结果为空，则代表已经被清空，则重新让index变成0
								if (results[this.cfg.currentResultIndex] === undefined) {
									this.cfg.currentResultIndex = 0;
								}

								// 渲染序号或者题目列表
								if (this.cfg.type === 'numbers') {
									const resultContainer = h('div', { className: 'work-result-container' });

									list.style.marginBottom = '12px';
									list.style.overflow = 'auto';
									list.style.maxHeight = '300px';

									/** 渲染序号 */
									const nums = results.map((result, index) => {
										return h('span', { className: 'search-infos-num', innerText: (index + 1).toString() }, (num) => {
											setNumStyle(result, num, index);

											num.onclick = () => {
												for (const n of nums) {
													n.classList.remove('active');
												}
												num.classList.add('active');
												// 更新显示序号
												this.cfg.currentResultIndex = index;
												// 重新渲染结果列表
												resultContainer.replaceChildren(createResult(result));
												// 触发页面题目元素同步器
												if (this.cfg.questionPositionSyncHandlerType) {
													state.workResult.questionPositionSyncHandler[this.cfg.questionPositionSyncHandlerType]?.(
														index
													);
												}
											};
										});
									});

									list.replaceChildren(...nums);
									// 初始显示指定序号的结果
									resultContainer.replaceChildren(createResult(results[this.cfg.currentResultIndex]));

									container.replaceChildren(list, resultContainer);
								} else {
									/** 左侧题目列表 */

									list.style.overflow = 'auto';
									list.style.maxHeight = window.innerHeight / 2 + 'px';

									/** 右侧结果 */
									const resultContainer = h('div', { className: 'work-result-question-container' });
									const nums: HTMLSpanElement[] = [];
									/** 左侧渲染题目列表 */
									const questions = results.map((result, index) => {
										/** 左侧序号 */
										const num = h(
											'span',
											{
												className: 'search-infos-num',
												innerHTML: (index + 1).toString()
											},
											(num) => {
												num.style.marginRight = '12px';
												num.style.display = 'inline-block';
												setNumStyle(result, num, index);
											}
										);

										nums.push(num);

										return h(
											'div',

											[num, result.question],
											(question) => {
												question.onmouseover = () => {
													mouseoverIndex = index;
													// 重新渲染结果列表
													resultContainer.replaceChildren(createResult(result));
												};

												question.onmouseleave = () => {
													mouseoverIndex = -1;
													// 重新显示指定序号的结果
													resultContainer.replaceChildren(createResult(results[this.cfg.currentResultIndex]));
												};

												question.onclick = () => {
													for (const n of nums) {
														n.classList.remove('active');
													}
													for (const q of questions) {
														q.classList.remove('active');
													}
													nums[index].classList.add('active');
													question.classList.add('active');
													// 更新显示序号
													this.cfg.currentResultIndex = index;
													// 重新渲染结果列表
													resultContainer.replaceChildren(createResult(result));
													// 触发页面题目元素同步器
													if (this.cfg.questionPositionSyncHandlerType) {
														state.workResult.questionPositionSyncHandler[this.cfg.questionPositionSyncHandlerType]?.(
															index
														);
													}
												};
											}
										);
									});

									list.replaceChildren(...questions);
									// 初始显示指定序号的结果
									if (mouseoverIndex === -1) {
										resultContainer.replaceChildren(createResult(results[this.cfg.currentResultIndex]));
									} else {
										resultContainer.replaceChildren(createResult(results[mouseoverIndex]));
									}

									container.replaceChildren(
										h('div', [list, h('div', {}, [resultContainer])], (div) => {
											div.style.display = 'flex';
										})
									);
								}
							} else {
								container.replaceChildren(
									h('div', { className: 'alert-info-wrapper' }, [
										h('div', '暂无任何搜索结果~', (div) => {
											div.style.marginTop = '12px';
											div.className = 'result-info no-answer';
										})
									])
								);
							}

							/** 恢复高度 */
							list.scrollTo({
								top: scrollPercent * list.scrollHeight,
								behavior: 'auto'
							});

							const tip = h('div', [
								h('div', { className: 'search-infos-num' }, '1'),
								' 表示等待处理中',
								h('br'),
								h('div', { className: 'search-infos-num requested' }, '1'),
								' 表示已完成搜索 ',
								h('br'),
								h('div', { className: 'search-infos-num finish' }, '1'),
								' 表示已搜索已答题 '
							]);

							/**
							 * 实时进度节点
							 *
							 * 用常驻节点，不新建：答题刚开始时 render 可能还没被触发，
							 * 节点必须早就在面板里，状态一到就能直接改文本。
							 */
							const progress = progressRowFor(container);
							paintAnswerProgress();

							/** 添加信息 */
							container.prepend(
								h('hr'),
								h(
									'div',
									[
										$ui.space(
											[
												h('span', `已搜题: ${this.cfg.requestedCount}/${this.cfg.totalQuestionCount}`),
												h('span', `已答题: ${this.cfg.resolvedCount}/${this.cfg.totalQuestionCount}`),
												...(aiPaper ? [createAiPaperLink(aiPaper)!] : []),
												h('a', '提示', (btn) => {
													btn.style.cursor = 'pointer';
													btn.onclick = () => {
														$modal.confirm({ content: tip, footer: undefined });
													};
												}),
												$ui.tooltip(
													h('a', '清空结果', (btn) => {
														btn.title = '仅用于不会自动清空搜索结果的场景，例如超星非整卷预览模式';
														btn.style.cursor = 'pointer';
														btn.onclick = () => {
															this.methods.clearResults();
															const { panel, header } = CXProject.scripts.work;
															if (panel && header) {
																CXProject.scripts.work.onrender?.({ panel, header });
																CommonProject.scripts.workResults.onrender?.({ panel, header });
															}
														};
													})
												)
											],
											{ separator: '|' }
										),
										progress
									],
									(div) => {
										div.style.textAlign = 'center';
										div.style.fontSize = '12px';
									}
								)
							);
						}, 100);

						/** 渲染结果列表 */
						const createResult = (result: SimplifyWorkResult | undefined) => {
							if (result) {
								return h('div', [
									createSearchResultAlertElement(result),
									h(SearchInfosElement, {
										infos: result.searchInfos,
										question: result.question,
										type: result.type
									})
								]);
							} else {
								return h('div', 'undefined');
							}
						};

						render();
						this.onConfigChange('type', render);
						this.onConfigChange('requestedCount', render);
						this.onConfigChange('resolvedCount', render);
						$store.addChangeListener(TAB_WORK_RESULTS_KEY, render);
						/** 卷面一写进来就重渲染，入口立刻出现，不用等下一次结果更新 */
						$store.addChangeListener(TAB_WORK_AI_PAPER_KEY, render);

						return container;
					}
				};
			},
			onrender({ panel }) {
				panel.body.replaceChildren(this.methods.createWorkResultsPanel());
			}
		}),
		onlineSearch: new Script({
			name: '在线搜题',
			matches: [['所有页面', /.*/]],
			namespace: 'common.online-search',
			configs: {
				notes: {
					defaultValue: '查题前请在 “通用-全局设置” 中设置题库配置，才能进行在线搜题。'
				},

				selectSearch: {
					label: '划词搜索',
					defaultValue: true,
					attrs: { type: 'checkbox', title: '使用鼠标滑动选择页面中的题目进行搜索。' }
				},
				searchValue: {
					sync: true,
					label: '搜索题目',
					tag: 'textarea',
					attrs: {
						placeholder: '输入题目，请尽量保证题目完整，不要漏字',
						style: {
							minWidth: '300px',
							minHeight: '64px'
						}
					},
					defaultValue: ''
				}
			},
			oncomplete() {
				document.addEventListener(
					'selectionchange',
					debounce(() => {
						if (this.cfg.selectSearch) {
							const val = document.getSelection()?.toString() || '';
							if (val) {
								this.cfg.searchValue = val;
							}
						}
					}, 500)
				);
			},
			onrender({ panel }) {
				const content = h('div', '', (content) => {
					content.style.marginBottom = '12px';
				});

				const search = async (value: string) => {
					/** 用工作配置：里面已按 AI 配置补齐 `AI答题`，也过滤了被禁用的题库 */
					const workOptions = CommonProject.scripts.settings.methods.getWorkOptions();
					if (workOptions.answererWrappers.length === 0) {
						$modal.alert({ content: '请先在 通用-全局设置 配置题库，或到 AI 页填写并启用 AI 答题。' });
						return;
					}

					content.replaceChildren(h('span', '搜索中...'));

					if (value) {
						const t = Date.now();
						const infos = await defaultAnswerWrapperHandler(workOptions.answererWrappers, {
							title: value
						});
						// 耗时计算
						const resume = ((Date.now() - t) / 1000).toFixed(2);

						content.replaceChildren(
							h(
								'div',
								[
									h('hr'),
									h(
										'div',
										{ style: { color: '#a1a1a1' } },
										`搜索到 ${infos.map((i) => i.results).flat().length} 个结果，共耗时 ${resume} 秒`
									),
									h(SearchInfosElement, {
										infos: infos.map((info) => ({
											results: info.results.map(
												(res) => [res.question, res.answer, res.extra_data] as [string, string, object]
											),
											homepage: info.homepage,
											name: info.name,
											error: info.error
										})),
										question: value
									})
								],
								(div) => {
									div.classList.add('card');
									div.style.width = '480px';
								}
							)
						);
					} else {
						content.replaceChildren(h('span', '题目不能为空！'));
					}
				};

				const button = h('button', '搜索', (button) => {
					button.className = 'base-style-button';
					button.style.width = '120px';
					button.onclick = () => {
						search(this.cfg.searchValue);
					};
				});
				const searchContainer = h('div', { style: { textAlign: 'end' } }, [button]);

				panel.body.append(h('div', [content, searchContainer]));
			}
		}),
		/** 渲染脚本，窗口渲染主要脚本 */
		render: RenderScript,
		hack: new Script({
			name: '页面复制粘贴限制解除',
			matches: [['所有页面', /.*/]],
			hideInPanel: true,
			onactive() {
				enableCopy([document, document.body]);
			},
			oncomplete() {
				enableCopy([document, document.body]);
				insertCopyableStyle();
				setTimeout(() => {
					enableCopy([document, document.body]);
					insertCopyableStyle();
				}, 3000);
			}
		}),
		disableDialog: new Script({
			name: '禁止弹窗',
			matches: [['所有页面', /.*/]],
			hideInPanel: true,
			priority: 1,
			onstart() {
				function disableDialog(msg: string) {
					$modal.alert({
						profile: '弹窗来自：' + location.origin,
						content: msg
					});
				}

				try {
					$gm.unsafeWindow.alert = disableDialog;
					window.alert = disableDialog;
				} catch (e) {
					console.error(e);
				}
			}
		}),
		apps: new Script({
			name: '拓展应用',
			matches: [['', /.*/]],
			namespace: 'common.apps',
			configs: {
				notes: {
					defaultValue: '这里是一些其他的应用或者拓展功能。'
				},
				/**
				 * 题库缓存
				 */
				localQuestionCaches: {
					defaultValue: [] as QuestionCache[],
					extra: {
						appConfigSync: false
					}
				}
			},
			methods() {
				return {
					/**
					 * 添加题库缓存
					 */
					addQuestionCache: async (...questionCacheItems: QuestionCache[]) => {
						const questionCaches: QuestionCache[] = this.cfg.localQuestionCaches;
						for (const item of questionCacheItems) {
							// 去重
							if (questionCaches.find((c) => c.title === item.title && c.answer === item.answer) === undefined) {
								questionCaches.unshift(item);
							}
						}

						// 限制数量
						questionCaches.splice(200);
						this.cfg.localQuestionCaches = questionCaches;
					},
					/**
					 * 从题库缓存里删掉指定题目
					 *
					 * 判分后知道答错的题，缓存里存的往往就是那条错答案 —— 留着会让下一轮
					 * 继续命中同一条错答案，必须删掉才会重新搜题/AI 作答。
					 * 题干按「去掉所有空白」比较，避免换行、缩进差异导致删不掉。
					 */
					removeQuestionCaches: async (...titles: string[]) => {
						const norm = (t: string) => (t || '').replace(/\s+/g, '');
						const keys = titles.map(norm).filter(Boolean);
						if (keys.length === 0) return 0;
						const questionCaches: QuestionCache[] = this.cfg.localQuestionCaches || [];
						const next = questionCaches.filter((c) => !keys.includes(norm(c.title)));
						const removed = questionCaches.length - next.length;
						if (removed > 0) {
							this.cfg.localQuestionCaches = next;
						}
						return removed;
					},
					addQuestionCacheFromWorkResult(swr: SimplifyWorkResult[]) {
						CommonProject.scripts.apps.methods.addQuestionCache(
							...swr
								.map((r) =>
									r.searchInfos
										.map((i) =>
											i.results
												.filter((res) => res[1])
												.map((res) => ({
													title: r.question,
													answer: res[1],
													from: i.name.replace(/【题库缓存】/g, ''),
													homepage: i.homepage || ''
												}))
												.flat()
										)
										.flat()
								)
								.flat()
						);
					},
					/**
					 * 将题库缓存作为题库并进行题目搜索
					 * @param title 题目
					 * @param whenSearchEmpty 当搜索结果为空，或者题库缓存功能被关闭时执行的函数
					 */
					searchAnswerInCaches: async (
						title: string,
						whenSearchEmpty: () => SearchInformation[] | Promise<SearchInformation[]>
					): Promise<SearchInformation[]> => {
						if (CommonProject.scripts.settings.cfg.enableQuestionCaches === false) {
							return await whenSearchEmpty();
						}

						let results: SearchInformation[] = [];
						const caches = this.cfg.localQuestionCaches;
						for (const cache of caches) {
							if (cache.title.trim() === title.trim()) {
								results.push({
									name: cache.from,
									homepage: cache.homepage,
									results: [{ answer: cache.answer, question: cache.title, extra_data: { ai: cache.ai, cache: true } }]
								});
							}
						}
						if (results.length === 0) {
							results = await whenSearchEmpty();
						}
						return results;
					},
					/**
					 * 查看更新日志
					 */
					async showChangelog() {
						$modal.simple({
							width: 600,
							content: h('div', { className: 'notes card' }, '暂无更新日志。')
						});
					}
				};
			},
			onrender({ panel }) {
				const btnStyle: Partial<CSSStyleDeclaration> = {
					padding: '6px 12px',
					margin: '4px',
					marginBottom: '8px',
					boxShadow: '0px 0px 4px #bebebe',
					borderRadius: '8px',
					cursor: 'pointer'
				};

				const cachesBtn = h('div', { innerText: '题库缓存', style: btnStyle }, (btn) => {
					btn.onclick = () => {
						const questionCaches = this.cfg.localQuestionCaches;

						const list = questionCaches.map((c) =>
							h(
								'div',
								{
									className: 'question-cache',
									style: {
										margin: '8px',
										border: '1px solid lightgray',
										borderRadius: '4px',
										padding: '8px'
									}
								},
								[
									h('div', { className: 'title' }, [
										$ui.tooltip(
											h(
												'span',
												{
													title: `来自：${c.from || '未知题库'}\n主页：${c.homepage || '未知主页'}`,
													style: { fontWeight: 'bold' }
												},
												c.title
											)
										)
									]),
									h('div', { className: 'answer', style: { marginTop: '6px' } }, c.answer)
								]
							)
						);

						const countEl = h('span', ['当前缓存数量：' + questionCaches.length]);

						$modal.simple({
							width: 800,
							content: h('div', [
								h('div', { className: 'notes card' }, [
									$ui.notes([
										'题库缓存是将题库的题目和答案保存在内存，在重复使用时可以直接从内存获取，不需要再次请求题库。',
										'以下是当前存储的题库，默认存储200题，当前页面关闭后会自动清除。'
									])
								]),
								h('div', { className: 'card' }, [
									$ui.space(
										[
											countEl,
											$ui.button('清空题库缓存', {}, (btn) => {
												btn.onclick = () => {
													this.cfg.localQuestionCaches = [];
													countEl.innerText = '当前缓存数量：0';
													list.forEach((el) => el.remove());
												};
											})
										],
										{ separator: '|' }
									)
								]),

								h(
									'div',
									questionCaches.length === 0 ? [h('div', { style: { textAlign: 'center' } }, '暂无题库缓存')] : list
								)
							])
						});
					};
				});

				/** 面板上的「清理题库缓存」：一键清掉本地题库缓存，方便让错题重新走 AI / 题库 */
				const cleanCachesBtn = $ui.tooltip(
					h(
						'div',
						{
							innerText: '清理题库缓存',
							style: btnStyle,
							title: '清空本地题库缓存（题目+答案）。答错过的题若被缓存成错误答案，清掉后重做才会重新搜题/AI 作答。'
						},
						(btn) => {
							btn.onclick = () => {
								const count = this.cfg.localQuestionCaches.length;
								if (count === 0) {
									$message.info({ content: '题库缓存已经是空的' });
									return;
								}
								$modal.confirm({
									content: `确定要清理题库缓存吗？当前共 ${count} 条，清理后不可恢复。`,
									onConfirm: () => {
										this.cfg.localQuestionCaches = [];
										$message.success({ content: `已清理 ${count} 条题库缓存` });
									}
								});
							};
						}
					)
				);

				const exportSetting = $ui.tooltip(
					h(
						'div',
						{
							innerText: '导出全部设置',
							style: btnStyle,
							title: '导出全部页面的设置，包括全局设置，题库配置，学习设置等等。（文件后缀名为：.hhsetting）'
						},
						(btn) => {
							btn.onclick = () => {
								const setting = Object.create({});
								for (const key of $store.list()) {
									const val = $store.get(key);
									if (val) {
										Reflect.set(setting, key, val);
									}
								}
								const blob = new Blob([JSON.stringify(setting, null, 2)], { type: 'text/plain' });
								const url = URL.createObjectURL(blob);
								const a = h('a', { href: url, download: 'hh-setting-export.hhsetting' });
								a.click();
								URL.revokeObjectURL(url);
							};
						}
					)
				);

				const importSetting = $ui.tooltip(
					h(
						'div',
						{
							innerText: '导入全部设置',
							style: btnStyle,
							title: '导入并且覆盖当前的全部设置。（文件后缀名为：.hhsetting）'
						},
						(btn) => {
							btn.onclick = () => {
								const input = h('input', { type: 'file', accept: '.hhsetting' });
								input.onchange = async () => {
									const file = input.files?.[0];
									if (file) {
										const setting = await file.text();
										const obj = JSON.parse(setting);
										for (const key of Object.keys(obj)) {
											$store.set(key, obj[key]);
										}
										$message.success({ content: '设置导入成功，页面即将刷新。', duration: 3 });
										setTimeout(() => {
											location.reload();
										}, 3000);
									}
								};
								input.click();
							};
						}
					)
				);

				[cachesBtn, cleanCachesBtn, exportSetting, importSetting].forEach((btn) => {
					btn.onmouseover = () => {
						btn.style.boxShadow = '0px 0px 4px #0099ff9c';
					};
					btn.onmouseout = () => {
						btn.style.boxShadow = '0px 0px 4px #bebebe';
					};
				});

				const sep = (text: string) => h('div', { className: 'separator', style: { padding: '4px 0px' } }, text);

				panel.body.replaceChildren(
					h('div', [
						sep('题库拓展'),
						cachesBtn,
						cleanCachesBtn,
						sep('其他功能'),
						exportSetting,
						importSetting
					])
				);
			}
		})
	}
});

function insertCopyableStyle() {
	const style = document.createElement('style');
	style.innerHTML = `
		html * {
		  -webkit-user-select: text !important;
		  -khtml-user-select: text !important;
		  -moz-user-select: text !important;
		  -ms-user-select: text !important;
		  user-select: text !important;
		}`;

	document.head.append(style);
}

function createAnswererWrapperList(aw: AnswererWrapper[]) {
	return aw.map((item) =>
		h(
			'details',
			[
				h('summary', [
					$ui.space([
						(() => {
							let isDisabled = CommonProject.scripts.settings.cfg.disabledAnswererWrapperNames.includes(item.name);

							const checkbox = h('input', { type: 'checkbox', checked: !isDisabled, className: 'base-style-switch' });

							checkbox.onclick = () => {
								isDisabled = !isDisabled;
								if (isDisabled) {
									CommonProject.scripts.settings.cfg.disabledAnswererWrapperNames = [
										...CommonProject.scripts.settings.cfg.disabledAnswererWrapperNames,
										item.name
									];
									$message.warn({
										content: '题库：' + item.name + ' 已被停用，如需开启请在：通用-全局设置-题库配置中开启。',
										duration: 30
									});
								} else {
									CommonProject.scripts.settings.cfg.disabledAnswererWrapperNames =
										CommonProject.scripts.settings.cfg.disabledAnswererWrapperNames.filter(
											(name) => name !== item.name
										);
									$message.success({
										content: '题库：' + item.name + ' 已启用。',
										duration: 3
									});
								}
							};

							checkbox.title = '点击停用或者启用题库，停用题库后将无法在自动答题中查询题目';

							return $ui.tooltip(checkbox);
						})(),
						h('span', item.name)
					])
				]),
				h('ul', [
					h('li', ['名字\t', item.name]),
					h('li', { innerHTML: `官网\t<a target="_blank" href=${item.homepage}>${item.homepage || '无'}</a>` }),
					h('li', ['接口\t', item.url]),
					h('li', ['请求方法\t', item.method]),
					h('li', ['请求类型\t', item.type]),
					h('li', ['请求头\t', JSON.stringify(item.headers, null, 4) || '无']),
					h('li', ['请求体\t', JSON.stringify(item.data, null, 4) || '无'])
				])
			],
			(details) => {
				details.style.paddingLeft = '12px';
			}
		)
	);
}

interface ReferenceDoc {
	id: string;
	name: string;
	type: 'text' | 'image' | 'prompt';
	content: string;
	enabled: boolean;
}

const AI_SYSTEM_PROMPT =
	'你是一个答题助手。请严格依据给出的「题目」和「选项」作答，只能从给定选项里选，禁止编造选项，也不允许给出选项之外的内容。\n' +
	'题目或选项里出现「［图片N］」时，表示该处是一张随消息附上的题目图片，［图片1］即第一张题目图片（参考资料里的图片不计入编号）；必须结合图片里的公式、图表、符号作答。\n' +
	'输出要求（必须严格遵守；只输出答案本身，不要解释、不要理由、不要标点、不要引号、不要重复题干）：\n' +
	'1. 单选题(single)：只输出所选项的字母，例如 A；不要输出选项文字。\n' +
	'2. 多选题(multiple)：只输出所有正确选项的字母，用 # 分隔，例如 A#B#C。\n' +
	'3. 判断题(judgement)：只输出所选项的文字，不要输出字母。选项写作「A.对」「B.错」时就输出「对」或「错」；写作「A.正确」「B.错误」时就输出「正确」或「错误」；必须与所选项的文字完全一致。\n' +
	'4. 填空题(completion)：直接输出要填的内容，多个空用 # 分隔。\n' +
	'禁止输出「正确答案是」「答案是」「因为」等任何前缀或解析，禁止输出多个选项。\n' +
	'必须给出答案：无论题目是否完整、公式是否看得清、你是否确定，都必须输出一个最可能的答案。' +
	'绝对禁止留空，禁止只输出「无法确定」「不知道」「看不清」「略」「无」这类说明，禁止输出空行。';
/**
 * AI 用户提示词模板
 *
 * `${reanswerHint}` 是「订正提示」占位符：只有掌握度重做等场景会通过 env 传进来
 * （比如「这题上次选 B 是错的，要重做」），其它场景解析时替换为空串，不影响原有提示词。
 */
const AI_USER_PROMPT =
	'题目：${title}\n选项：\n${options}\n题型：${type}\n${reanswerHint}请只输出答案（必须作答，禁止留空）：';

/**
 * 「强制联网搜索」追加到系统提示词里的要求
 *
 * DeepSeek 的联网搜索是服务端工具，不能用 `tool_choice` 强制模型一定去搜；
 * 打开这个开关就把要求写死在提示词里 —— 必须联网搜索查证之后再作答。
 */
const AI_FORCE_WEB_SEARCH_PROMPT =
	'【强制联网搜索】每题都必须进行联网搜索查证：在给出答案之前，必须先调用联网搜索工具检索并核对题目涉及的知识点与事实，' +
	'确认后再作答；不得跳过联网搜索，不得只凭记忆或推测直接作答。';

/** 开启「强制联网搜索」时返回要追加到系统提示词末尾的要求（未开启返回空串） */
export function aiWebSearchForcePrompt(): string {
	return aiWebSearchForceEnabled() ? '\n' + AI_FORCE_WEB_SEARCH_PROMPT : '';
}

/**
 * 取出「实际生效」的 AI 配置
 *
 * API Key 是唯一必须项：接口地址、模型留空时回退到默认值。
 *
 * 为什么不能三个都要求非空：桌面端统一配置是「按保存过的键下发」的，
 * 用户只在桌面端填了 Key（模型框留空，占位符写着 deepseek-flash 很容易被忽略），
 * 下发的就是空串，三个都校验的结果是**整条链路静默失效** ——
 * 面板报「还没设置题库」，而统一配置模式下扩展里没有自救入口。
 *
 * @returns null 表示没有可用的 AI 配置（连 Key 都没有）
 */
function resolveAiConfig(): { endpoint: string; apiKey: string; model: string } | null {
	let aiCfg: any;
	try {
		aiCfg = CommonProject.scripts.aiSettings.cfg;
	} catch {
		return null;
	}
	const apiKey = String(aiCfg?.aiApiKey || '').trim();
	if (!apiKey) return null;
	return {
		endpoint: String(aiCfg?.aiEndpoint || '').trim() || DEFAULT_AI_ENDPOINT,
		apiKey,
		model: String(aiCfg?.aiModel || '').trim() || DEFAULT_AI_MODEL
	};
}

/**
 * AI 配置齐全、但 `answererWrappers` 里还没有 `AI答题` 条目时补一份
 *
 * 为什么必须补：桌面端「使用桌面端统一配置」模式下，扩展面板的 AI 卡片被
 * `createDesktopConfigTip()` 替代（**没有「启用」按钮**），桌面端的 AI 配置区
 * 也只存 aiEndpoint / aiApiKey / aiModel 三个键，保存时只「保留」已存在的
 * AI wrapper、从不创建 —— 于是用户明明填好了 AI，`answererWrappers` 仍是空数组，
 * 所有平台都报「你还没设置题库」，而且在扩展里没有自救入口。
 *
 * 只改传入的副本、不写存储：真正的「停用 AI」由题库列表的「禁用」表达，
 * 调用方会在补之前先看禁用列表。
 */
function ensureAiAnswererWrapper(wrappers: any[]) {
	if (!Array.isArray(wrappers)) return;
	if (wrappers.some((aw) => aw && aw.name === 'AI答题')) return;

	const ai = resolveAiConfig();
	if (!ai) return;

	const wrapper: any = {
		name: 'AI答题',
		url: normalizeAiEndpoint(ai.endpoint),
		homepage: 'AI 大模型答题',
		method: 'post',
		type: 'GM_xmlhttpRequest',
		contentType: 'json',
		headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ai.apiKey },
		data: {
			model: ai.model,
			messages: buildAiMessages(buildAiReferenceDocs()),
			temperature: 0,
			...aiThinkingPayload(ai.endpoint),
			...aiWebSearchPayload(ai.endpoint)
		},
		handler:
			'return (res)=>{ var c = res && res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content; return [undefined, c ? String(c).trim() : undefined] }',
		inlineImages: true
	};
	applyAiTimeout(wrapper, ai.endpoint);
	wrappers.push(wrapper);
}

/**
 * 按当前代码刷新「AI答题」题库条目的地址、鉴权与提示词
 *
 * 这些内容在点「启用」的瞬间就被固化进 answererWrappers 里了，
 * 之后升级代码（改提示词、换模型字段）对老配置完全无效 ——
 * 所以在取工作配置时刷新一份副本：既能让新提示词对已配置用户立即生效，也不写存储。
 */
function refreshAiAnswererWrapper(wrappers: AnswererWrapper[] | undefined) {
	if (!wrappers || wrappers.length === 0) return;
	const wrapper: any = wrappers.find((aw) => aw && aw.name === 'AI答题');
	if (!wrapper) return;

	const ai = resolveAiConfig();
	if (!ai) return;

	wrapper.url = normalizeAiEndpoint(ai.endpoint);
	wrapper.headers = {
		...((wrapper.headers as any) || {}),
		'Content-Type': 'application/json',
		Authorization: 'Bearer ' + ai.apiKey
	};
	wrapper.data = {
		...applyAiExtras((wrapper as any).data, ai.endpoint),
		model: ai.model,
		messages: buildAiMessages(buildAiReferenceDocs()),
		temperature: 0
	};
	/** 联网搜索启用时要放宽超时（深度思考搜索单题几十秒） */
	applyAiTimeout(wrapper, ai.endpoint);
	/** 题目里带图（公式/图表）时转成 base64 一起发给模型 */
	wrapper.inlineImages = true;
}

/** 参考资料：读配置失败时按「没有参考资料」处理，不能因此让 AI 不可用 */
function buildAiReferenceDocs(): ReferenceDoc[] {
	try {
		return ((CommonProject.scripts.aiSettings.cfg as any).referenceDocs as ReferenceDoc[]) || [];
	} catch {
		return [];
	}
}

function buildAiMessages(referenceDocs: ReferenceDoc[]) {
	const enabled = (referenceDocs || []).filter((r) => r.enabled && r.content);
	const textRefs = enabled.filter((r) => r.type === 'text');
	const imageRefs = enabled.filter((r) => r.type === 'image');
	/** 自定义提示词：追加到系统提示词末尾，只加指令、不改题目与输出格式规则 */
	const promptRefs = enabled.filter((r) => r.type === 'prompt');
	let systemPrompt = AI_SYSTEM_PROMPT + aiWebSearchForcePrompt();
	if (promptRefs.length > 0) {
		systemPrompt += '\n【用户自定义要求】\n' + promptRefs.map((r) => r.content).join('\n\n');
	}

	if (imageRefs.length > 0) {
		const textPart =
			(textRefs.length > 0 ? '【参考资料】\n' + textRefs.map((r) => r.content).join('\n\n') + '\n\n' : '') +
			AI_USER_PROMPT;
		const userContent: any[] = [{ type: 'text', text: textPart }];
		for (const img of imageRefs) {
			userContent.push({ type: 'image_url', image_url: { url: img.content } });
		}
		return [
			{ role: 'system', content: systemPrompt },
			{ role: 'user', content: userContent }
		];
	} else if (textRefs.length > 0) {
		return [
			{ role: 'system', content: systemPrompt },
			{
				role: 'user',
				content: '【参考资料】\n' + textRefs.map((r) => r.content).join('\n\n') + '\n\n' + AI_USER_PROMPT
			}
		];
	} else {
		return [
			{ role: 'system', content: systemPrompt },
			{ role: 'user', content: AI_USER_PROMPT }
		];
	}
}

function compressDataUrl(dataUrl: string, maxSize = 2 * 1024 * 1024, maxDim = 1920): Promise<string> {
	return new Promise((resolve) => {
		const img = new Image();
		img.onload = () => {
			const nw = img.naturalWidth;
			const nh = img.naturalHeight;
			let w = nw;
			let h = nh;
			if (w > maxDim || h > maxDim) {
				const ratio = Math.min(maxDim / w, maxDim / h);
				w = Math.round(w * ratio);
				h = Math.round(h * ratio);
			}
			const canvas = document.createElement('canvas');
			canvas.width = w;
			canvas.height = h;
			const ctx = canvas.getContext('2d');
			if (!ctx) {
				resolve(dataUrl);
				return;
			}
			/** 转 JPEG 时透明区域会变黑（公式图常见），先铺白底 */
			ctx.fillStyle = '#ffffff';
			ctx.fillRect(0, 0, w, h);
			ctx.drawImage(img, 0, 0, w, h);
			/**
			 * 公式/线条图先用 PNG：JPEG 的振铃会让下标、分数线糊成一团，
			 * 视觉模型和 OCR 都容易认错；线条图 PNG 的体积通常也不比 JPEG 大。
			 * 体积超预算（照片类）再退回 JPEG 逐级降质。
			 */
			const png = canvas.toDataURL('image/png');
			if (png.length <= maxSize * 1.37) {
				resolve(png);
				return;
			}
			let quality = 0.85;
			let result = canvas.toDataURL('image/jpeg', quality);
			while (result.length > maxSize * 1.37 && quality > 0.3) {
				quality -= 0.1;
				result = canvas.toDataURL('image/jpeg', quality);
			}
			resolve(result);
		};
		img.onerror = () => resolve(dataUrl);
		img.src = dataUrl;
	});
}

/** 题干里内联的 base64 图片 */
const INLINE_IMAGE_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;

async function compressMessagesForRetry(messages: any[]): Promise<any[] | undefined> {
	let compressed = false;
	const shrink = async (text: string) => {
		const matches = text.match(INLINE_IMAGE_RE);
		if (!matches || !matches.length) return text;
		let out = text;
		for (const dataUrl of matches) {
			const smaller = await compressDataUrl(dataUrl, 24 * 1024, 640);
			if (smaller.length < dataUrl.length) {
				compressed = true;
				out = out.split(dataUrl).join(smaller);
			}
		}
		return out;
	};
	const newMessages: any[] = [];
	for (const msg of messages) {
		if (typeof msg?.content === 'string') {
			newMessages.push({ ...msg, content: await shrink(msg.content) });
		} else if (Array.isArray(msg?.content)) {
			const newContent: any[] = [];
			for (const part of msg.content) {
				if (part && part.type === 'text' && typeof part.text === 'string') {
					newContent.push({ ...part, text: await shrink(part.text) });
				} else {
					newContent.push(part);
				}
			}
			newMessages.push({ ...msg, content: newContent });
		} else {
			newMessages.push(msg);
		}
	}
	return compressed ? newMessages : undefined;
}

/** 视觉能力提示只弹一次，别每题都糊用户一脸 */
let visionUnsupportedWarned = false;

function warnVisionUnsupportedOnce() {
	if (visionUnsupportedWarned) return;
	visionUnsupportedWarned = true;
	$message.warn({
		content:
			'当前 AI 模型不支持图片输入，公式/图片题已改为纯文字作答（基本靠猜）。建议在「AI 配置」里换成支持图片输入的模型（如 deepseek v4.1 flash、kimi 3.0 等）。',
		duration: 20
	});
}

/**
 * 载荷重试：体积超限 / 模型不支持多模态 / 不认联网搜索工具时改写请求数据
 *
 * 纯文本模型（默认的 DeepSeek）收到 `image_url` 段会直接 400，此时必须把图片段
 * 摘掉再发一次，否则「带公式的题」整道题都是空的 —— 这正是用户反馈的现象。
 */
setPayloadRetryHandler(async (_error: any, data: any) => {
	if (!data || !Array.isArray(data.messages)) return undefined;
	let changed = false;

	/** 1) 模型不吃多模态：去掉 image_url 段，题干里的「［图片N］」占位保留 */
	const removed = stripQuestionImages(data.messages);
	if (removed > 0) {
		changed = true;
		console.log(`模型不支持图片输入，已去掉 ${removed} 张题目图片后重试`);
		warnVisionUnsupportedOnce();
	}

	/** 2) 体积超限：把内联的 base64 再压小一号 */
	const shrunk = await compressMessagesForRetry(data.messages);
	if (shrunk) {
		data.messages = shrunk;
		changed = true;
	}

	/**
	 * 3) 接口不认联网搜索工具：去掉 tools 再发
	 *
	 * `deepseek_web_search` 需要接口支持/转发 DeepSeek 服务端工具；官方接口之外的
	 * 普通第三方网关、或官方改了字段时会 400。少联网总比整题答不了强。
	 * 各家接口的报错文案差异很大，不能只靠关键字：只要请求带着 tools 且不是
	 * 明确的图片/体积报错，就统一去掉 tools 兜底。
	 */
	const errMsg = typeof _error === 'string' ? _error : (_error as any)?.message || String(_error || '');
	const toolError =
		/deepseek_web_search|deepseek_read_url|server_tool|\btools?\b|tool_choice|unknown\s+(?:parameter|field|argument)|unrecognized|extra\s+(?:field|input|parameter)|not\s+support|unsupported/i.test(
			errMsg
		);
	const imageOrSizeError =
		/image_url|image[\s_-]?url|not support.*image|image.*not.*support|vision|multimodal|invalid type: sequence|expected a string|413|too large|too long|payload|entity|size.*limit|max.*size|request.*large|body.*limit/i.test(
			errMsg
		);
	if (Array.isArray(data.tools) && (toolError || !imageOrSizeError)) {
		delete data.tools;
		changed = true;
		console.log('接口不接受联网搜索工具，已去掉 tools 后重试');
	}

	return changed ? data : undefined;
});

/** 题目图片 → data URL 的缓存，避免同一张图（同一节里的重复公式）反复下载压缩 */
const aiImageCache = new Map<string, string>();

/**
 * 下载图片并转成 data URL
 *
 * 走后台 `fetch` 而不是页面里的 `GM_xmlhttpRequest`：桥接通道只回文本，
 * 二进制会被 `res.text()` 弄坏；后台是扩展上下文，拥有全部站点的 host 权限，
 * 还能带上 cookie 取超星那种防盗链的图。
 * 脚本管理器环境（没有 chrome.runtime）退回原生 GM 的 arraybuffer。
 */
function fetchImageAsDataUrl(url: string): Promise<string> {
	const runtime = (globalThis as any).chrome?.runtime;
	if (runtime?.sendMessage) {
		return new Promise((resolve, reject) => {
			try {
				runtime.sendMessage({ __HH__: 'fetchImage', payload: { url } }, (resp: any) => {
					const err = runtime.lastError;
					if (err) {
						reject(new Error(err.message));
						return;
					}
					if (resp && resp.dataUrl) resolve(String(resp.dataUrl));
					else reject(new Error((resp && resp.error) || '图片下载失败'));
				});
			} catch (e) {
				reject(e);
			}
		});
	}

	return new Promise((resolve, reject) => {
		try {
			// eslint-disable-next-line no-undef
			GM_xmlhttpRequest({
				url,
				method: 'GET',
				responseType: 'arraybuffer',
				onload: (resp: any) => {
					if (resp.status !== 200 || !resp.response) {
						reject(new Error('HTTP ' + resp.status));
						return;
					}
					try {
						const blob = new Blob([resp.response]);
						const reader = new FileReader();
						reader.onload = () => resolve(String(reader.result || ''));
						reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
						reader.readAsDataURL(blob);
					} catch (e) {
						reject(e);
					}
				},
				onerror: (err: any) => reject(new Error(String((err && err.error) || err || '图片下载失败')))
			});
		} catch (e) {
			reject(e);
		}
	});
}

/* ------------------------------------------------------------------ *
 * 多图题合并成一张「题目卡片」
 *
 * 一题带好几张图（题干一张 + 每个选项各一张）时，分开发图模型经常把图和
 * 选项配错；合成一张「题干文字 + 图片 + 四个选项」的卡片后只有一张图，
 * 顺序和卷面完全一致。单图题不合成 —— 原图更清晰。
 * ------------------------------------------------------------------ */

/** 已生成的卡片 data URL：解析器见到它就原样发送，不再按张数降档压缩 */
const questionCardDataUrls = new Set<string>();

/** 卡片缓存：重做会反复问同一题，别重复绘制 */
const questionCardCache = new Map<string, string>();

/** 「多图题合并成一张图」开关（默认开） */
export function aiQuestionCardEnabled(): boolean {
	try {
		return (CommonProject.scripts.aiSettings.cfg as any).aiQuestionCard !== false;
	} catch {
		return true;
	}
}

const CARD_WIDTH = 1100;
const CARD_PAD = 30;
const CARD_LINE_HEIGHT = 34;
const CARD_FONT = '22px -apple-system,"PingFang SC","Microsoft YaHei","Heiti SC",sans-serif';
const CARD_HEAD_FONT = 'bold 24px -apple-system,"PingFang SC","Microsoft YaHei","Heiti SC",sans-serif';
const CARD_NOTE_FONT = '17px -apple-system,"PingFang SC","Microsoft YaHei","Heiti SC",sans-serif';
/** 长图会被模型降采样到长边 1568，排到 5000 以上等于白排 */
const CARD_MAX_HEIGHT = 5200;
const CARD_MAX_IMAGE_HEIGHT = 900;
/** 单张卡片默认体积预算：一张就够，不用跟别的图分额度 */
const CARD_DEFAULT_MAX_BYTES = 160 * 1024;

type CardOp =
	| { kind: 'head'; lines: string[] }
	| { kind: 'text'; lines: string[]; indent: number; note?: boolean }
	| { kind: 'image'; img: HTMLImageElement; w: number; h: number }
	| { kind: 'space'; h: number };

function escapeRegExp(text: string): string {
	return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 按像素宽换行；英文尽量在空格处断开，中文按字断 */
function wrapCardText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
	const out: string[] = [];
	for (const paragraph of String(text || '').split('\n')) {
		if (!paragraph) {
			out.push('');
			continue;
		}
		let line = '';
		for (const ch of paragraph) {
			const next = line + ch;
			if (line && ctx.measureText(next).width > maxWidth) {
				/** 行末是英文单词时回到最近的空格，避免把单词劈成两半 */
				const cut = line.lastIndexOf(' ');
				if (cut > line.length * 0.6) {
					out.push(line.slice(0, cut));
					line = line.slice(cut + 1) + ch;
				} else {
					out.push(line);
					line = ch;
				}
			} else {
				line = next;
			}
		}
		out.push(line);
	}
	return out;
}

function loadCardImage(dataUrl: string): Promise<HTMLImageElement | undefined> {
	return new Promise((resolve) => {
		try {
			const img = new Image();
			const timer = setTimeout(() => resolve(undefined), 8000);
			img.onload = () => {
				clearTimeout(timer);
				resolve(img.naturalWidth > 0 ? img : undefined);
			};
			img.onerror = () => {
				clearTimeout(timer);
				resolve(undefined);
			};
			img.src = dataUrl;
		} catch {
			resolve(undefined);
		}
	});
}

/** data URL 的字节数粗估（base64 膨胀 4/3） */
function estimateDataUrlBytes(dataUrl: string): number {
	const comma = dataUrl.indexOf(',');
	return Math.round((dataUrl.length - comma - 1) * 0.75);
}

/**
 * 把一道题排成一张卡片图
 *
 * 文字和图片按**原文顺序**交替绘制 —— 题干里的图片地址本来就是内联在文字里的
 * （`optimizationElementWithImage` 在每个 img 后插了一段隐藏的地址文本），
 * 所以只要按地址切分原文，就能在不碰 DOM 的情况下还原「图在哪句话后面」。
 *
 * 任何一步失败都返回 undefined，调用方退回「文字 + 分散图片」的老路径。
 */
export async function buildQuestionCardImage(params: {
	title: string;
	options?: string[];
	imageUrls: string[];
	index?: number;
	typeLabel?: string;
	maxBytes?: number;
}): Promise<string | undefined> {
	if (!aiQuestionCardEnabled()) return undefined;
	if (typeof document === 'undefined') return undefined;
	const urls = Array.from(new Set((params.imageUrls || []).filter((url) => typeof url === 'string' && url)));
	if (urls.length < 2) return undefined;

	const title = String(params.title || '');
	const options = (params.options || []).map((option) => String(option || ''));
	const budget = Math.max(
		60 * 1024,
		Math.min(Number(params.maxBytes) || CARD_DEFAULT_MAX_BYTES, CARD_DEFAULT_MAX_BYTES)
	);
	const cacheKey = `${budget}|${title}|${options.join('\u0001')}|${urls.join('\u0001')}`;
	const cached = questionCardCache.get(cacheKey);
	if (cached) return cached;

	try {
		const dataUrls = await Promise.all(
			urls.map(async (url) => {
				if (/^data:image\//i.test(url)) return url;
				try {
					const dataUrl = await fetchImageAsDataUrl(url);
					/** 防盗链常回 200 + 一张 HTML 提示页，前缀不对就别往下传 */
					return /^data:image\//i.test(dataUrl) ? dataUrl : undefined;
				} catch {
					return undefined;
				}
			})
		);
		const loaded = await Promise.all(dataUrls.map((dataUrl) => (dataUrl ? loadCardImage(dataUrl) : undefined)));
		/**
		 * 拿到的图不足两张就别合成
		 *
		 * 卡片底部会写「本题已合并为一张图片，图文顺序与卷面一致」，图缺了一半还照发，
		 * 等于给模型一份不存在的卷面；退回分图，缺的图各自缺席，至少不会误导。
		 * （图片地址本身还在题干文字里，`pushRich` 会把缺失的那处画成「［图片］」。）
		 */
		const usableImages = loaded.filter((img): img is HTMLImageElement => !!img);
		if (usableImages.length < 2) {
			console.log(`题目卡片只取到 ${usableImages.length}/${urls.length} 张图，改回分图发送`);
			return undefined;
		}
		const urlSet = new Set(urls);
		const imageByUrl = new Map<string, HTMLImageElement>();
		urls.forEach((url, i) => {
			const img = loaded[i];
			if (img) imageByUrl.set(url, img);
		});

		const canvas = document.createElement('canvas');
		const measure = canvas.getContext('2d');
		if (!measure) return undefined;

		const contentWidth = CARD_WIDTH - CARD_PAD * 2;
		const ops: CardOp[] = [];
		const head = `【第 ${params.index ?? 1} 题】${params.typeLabel ? `[${params.typeLabel}]` : ''}`;
		measure.font = CARD_HEAD_FONT;
		ops.push({ kind: 'head', lines: wrapCardText(measure, head, contentWidth) });
		ops.push({ kind: 'space', h: 10 });

		const pushRich = (text: string, indent: number, note?: boolean) => {
			const parts = String(text || '').split(new RegExp(`(${urls.map(escapeRegExp).join('|')})`, 'g'));
			measure.font = note ? CARD_NOTE_FONT : CARD_FONT;
			for (const part of parts) {
				if (!part) continue;
				if (urlSet.has(part)) {
					const img = imageByUrl.get(part);
					if (!img) {
						ops.push({ kind: 'text', lines: ['［图片］'], indent, note });
						continue;
					}
					const naturalW = img.naturalWidth || contentWidth;
					const naturalH = img.naturalHeight || Math.round(contentWidth * 0.6);
					let w = Math.min(contentWidth - indent, naturalW);
					let h = naturalH * (w / naturalW);
					if (h > CARD_MAX_IMAGE_HEIGHT) {
						w = w * (CARD_MAX_IMAGE_HEIGHT / h);
						h = CARD_MAX_IMAGE_HEIGHT;
					}
					if (w > 0 && h > 0) ops.push({ kind: 'image', img, w, h });
				} else {
					for (const line of wrapCardText(measure, part, contentWidth - indent)) {
						ops.push({ kind: 'text', lines: [line], indent, note });
					}
				}
			}
		};

		pushRich(title, 0);
		ops.push({ kind: 'space', h: 8 });
		options.forEach((option, i) => {
			pushRich(`${String.fromCharCode(65 + i)}. ${option}`, 18);
			ops.push({ kind: 'space', h: 4 });
		});
		measure.font = CARD_NOTE_FONT;
		ops.push({ kind: 'space', h: 8 });
		ops.push({
			kind: 'text',
			lines: wrapCardText(measure, '（本题已合并为一张图片，图文顺序与卷面一致）', contentWidth),
			indent: 0,
			note: true
		});

		let totalHeight = CARD_PAD * 2;
		for (const op of ops) {
			if (op.kind === 'space') totalHeight += op.h;
			else if (op.kind === 'image') totalHeight += op.h + 10;
			else totalHeight += op.lines.length * CARD_LINE_HEIGHT + (op.kind === 'head' ? 4 : 0);
		}
		const scale = totalHeight > CARD_MAX_HEIGHT ? CARD_MAX_HEIGHT / totalHeight : 1;

		canvas.width = CARD_WIDTH;
		canvas.height = Math.max(140, Math.ceil(totalHeight * scale));
		const ctx = canvas.getContext('2d');
		if (!ctx) return undefined;
		ctx.fillStyle = '#ffffff';
		ctx.fillRect(0, 0, canvas.width, canvas.height);
		ctx.scale(scale, scale);
		ctx.textBaseline = 'top';

		let y = CARD_PAD;
		for (const op of ops) {
			if (op.kind === 'space') {
				y += op.h;
				continue;
			}
			if (op.kind === 'image') {
				ctx.drawImage(op.img, CARD_PAD, y, op.w, op.h);
				y += op.h + 10;
				continue;
			}
			if (op.kind === 'head') ctx.font = CARD_HEAD_FONT;
			else ctx.font = op.note ? CARD_NOTE_FONT : CARD_FONT;
			ctx.fillStyle = op.kind === 'head' ? '#101010' : op.note ? '#6e6e73' : '#1d1d1f';
			const x = CARD_PAD + (op.kind === 'text' ? op.indent : 0);
			op.lines.forEach((line, i) => ctx.fillText(line, x, y + i * CARD_LINE_HEIGHT));
			y += op.lines.length * CARD_LINE_HEIGHT + (op.kind === 'head' ? 4 : 0);
		}

		/** 体积控制：先降质量，仍超出预算就放弃合成，别把请求体撑爆 */
		let out = canvas.toDataURL('image/jpeg', 0.86);
		for (const quality of [0.72, 0.6]) {
			if (estimateDataUrlBytes(out) <= budget) break;
			out = canvas.toDataURL('image/jpeg', quality);
		}
		if (estimateDataUrlBytes(out) > budget * 1.6) {
			console.log(`题目卡片压不到预算内（${Math.round(estimateDataUrlBytes(out) / 1024)}KB），改回分图发送`);
			return undefined;
		}

		questionCardDataUrls.add(out);
		if (questionCardCache.size > 24) questionCardCache.clear();
		questionCardCache.set(cacheKey, out);
		return out;
	} catch (err) {
		console.log('题目卡片生成失败，按原方式发图', err);
		return undefined;
	}
}

/**
 * 把题目里的图片整理成 data URL
 *
 * 超星这类平台的公式图地址往往要带 cookie / UA 白名单，模型侧去下载大概率 403，
 * 所以先在本地取回，再压到 800px / 48KB 以内。
 *
 * 这里压缩不是为了「限制输入长度」而是为了能发得出去：原图动辄一两百 KB，
 * 6 张放进一个请求体就是 1MB+，很多网关直接 413。压到 48KB 后单张约 6~10KB。
 *
 * 返回值与入参**等长**：失败的位置留 `undefined`，这样核心层才能把「［图片N］」
 * 编号和题干位置对齐（旧实现只返回成功项，一张失败后面全部错位）。
 * 任何一张失败都只是少一张图，不能让整道题失败。
 */
async function resolveQuestionImagesInline(urls: string[]): Promise<(string | undefined)[]> {
	const out: (string | undefined)[] = [];
	/**
	 * 按张数自适应降档
	 *
	 * 公式图是黑白线条图，600px 宽依然看得清分数线、上下标；
	 * 但张数一多就得让每张更小一点，否则整卷 20 张按 800px/48KB 压缩会到 1MB+，网关直接 413。
	 * 档位同时作为缓存 key 的一部分：同一张图在单题模式（大图）和整卷模式（小图）下各存一份，
	 * 否则整卷命中单题的缓存会拿到大图，反而被总量上限丢掉。
	 */
	const tier =
		urls.length > 12
			? { perImage: 20 * 1024, maxDim: 620 }
			: urls.length > 6
			? { perImage: 32 * 1024, maxDim: 720 }
			: { perImage: 48 * 1024, maxDim: 800 };
	/** 所有图片 base64 字符数之和的上限：给足每张的满额，多出来的（下载失败等）自然靠张数控制 */
	const TOTAL_LIMIT = Math.max(320 * 1024, urls.length * tier.perImage);
	let total = 0;
	for (const url of urls) {
		try {
			/**
			 * 已经合成好的题目卡片：按原尺寸原样发送
			 *
			 * 卡片是按可读性排版的（1100px 宽），再按张数降到 620px 字就糊了；
			 * 体积在合并时已经按张数分过预算，这里不能再套用「每张 20KB」的档位。
			 */
			if (questionCardDataUrls.has(url)) {
				out.push(url);
				continue;
			}
			const cacheKey = `${tier.maxDim}|${url}`;
			let dataUrl = aiImageCache.get(cacheKey);
			if (!dataUrl) {
				dataUrl = url.startsWith('data:') ? url : await fetchImageAsDataUrl(url);
				/** `perImage` 是 dataUrl 字符预算，压缩器按「原始字节」衡量，除回 base64 的 4/3 膨胀 */
				dataUrl = await compressDataUrl(dataUrl, Math.round(tier.perImage / 1.37), tier.maxDim);
				if (aiImageCache.size > 120) aiImageCache.clear();
				aiImageCache.set(cacheKey, dataUrl);
			}
			if (!dataUrl || !/^data:image\//i.test(dataUrl)) {
				out.push(undefined);
				continue;
			}
			if (total + dataUrl.length > TOTAL_LIMIT) {
				console.log('题目图片总量过大，剩余图片不再发送：' + url);
				out.push(undefined);
				continue;
			}
			total += dataUrl.length;
			out.push(dataUrl);
		} catch (e) {
			console.log('题目图片读取失败，已跳过：' + url, e);
			out.push(undefined);
		}
	}
	if (urls.length > 6) {
		console.log(
			`题目图片 ${urls.length} 张，按 ${tier.maxDim}px / ${Math.round(tier.perImage / 1024)}KB 档压缩，` +
				`合计 ${Math.round(total / 1024)}KB`
		);
	}
	return out;
}

setQuestionImageResolver(resolveQuestionImagesInline);

function buildAiTestMessages(customText: string, referenceDocs: ReferenceDoc[]) {
	const enabled = (referenceDocs || []).filter((r) => r.enabled && r.content);
	const textRefs = enabled.filter((r) => r.type === 'text');
	const imageRefs = enabled.filter((r) => r.type === 'image');
	const promptRefs = enabled.filter((r) => r.type === 'prompt');
	const refPrefix = textRefs.length > 0 ? '【参考资料】\n' + textRefs.map((r) => r.content).join('\n\n') + '\n\n' : '';
	/** 测试时也带上自定义提示词，否则试出来的效果和实际答题不一致 */
	const testSystemPrompt =
		'你是一个考试答题助手。请根据提供的参考资料和用户问题进行回答。' +
		(promptRefs.length > 0 ? '\n【用户自定义要求】\n' + promptRefs.map((r) => r.content).join('\n\n') : '');

	if (imageRefs.length > 0) {
		const userContent: any[] = [{ type: 'text', text: refPrefix + customText }];
		for (const img of imageRefs) {
			userContent.push({ type: 'image_url', image_url: { url: img.content } });
		}
		return [
			{ role: 'system', content: testSystemPrompt },
			{ role: 'user', content: userContent }
		];
	} else {
		return [
			{ role: 'system', content: testSystemPrompt },
			{ role: 'user', content: refPrefix + customText }
		];
	}
}

function aiSendTestMessageRaw(
	endpoint: string,
	apiKey: string,
	model: string,
	messages: any[],
	withWebSearch = true
): Promise<string> {
	const fullEndpoint = normalizeAiEndpoint(endpoint);
	return new Promise((resolve, reject) => {
		try {
			// eslint-disable-next-line no-undef
			GM_xmlhttpRequest({
				url: fullEndpoint,
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
				data: JSON.stringify({
					model,
					messages,
					temperature: 0,
					...aiThinkingPayload(endpoint),
					...(withWebSearch ? aiWebSearchPayload(endpoint) : {})
				}),
				responseType: 'json',
				onload: (resp: any) => {
					if (resp.status === 200) {
						let body = resp.response;
						if (body == null && resp.responseText) {
							try {
								body = JSON.parse(resp.responseText);
							} catch (e) {
								body = resp.responseText;
							}
						}
						/** 联网搜索中途失败也是 HTTP 200，错误只在响应体 error 里 */
						if (body && body.error && !body.choices) {
							const detail = typeof body.error === 'string' ? body.error : body.error.message || body.error.msg;
							reject(new Error('接口返回错误：' + String(detail || JSON.stringify(body.error)).slice(0, 300)));
							return;
						}
						const content =
							body && body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
						resolve(content ? String(content).trim() : '(AI 未返回内容)');
					} else {
						reject(new Error('HTTP ' + resp.status + '：' + String(resp.responseText || '').slice(0, 300)));
					}
				},
				onerror: (err: any) => reject(new Error(String((err && err.error) || err || '请求失败')))
			});
		} catch (e) {
			reject(e);
		}
	});
}

async function aiSendTestMessage(endpoint: string, apiKey: string, model: string, messages: any[]): Promise<string> {
	try {
		return await aiSendTestMessageRaw(endpoint, apiKey, model, messages);
	} catch (error) {
		let lastError = error;
		let errStr = typeof error === 'string' ? error : (error as any)?.message || String(error);
		let retryMessages = messages;
		if (/413|too large|too long|payload|entity|size.*limit|max.*size|request.*large|body.*limit/i.test(errStr)) {
			const compressed = await compressMessagesForRetry(messages);
			if (compressed) {
				retryMessages = compressed;
				try {
					return await aiSendTestMessageRaw(endpoint, apiKey, model, compressed);
				} catch (retryError) {
					lastError = retryError;
					errStr = typeof retryError === 'string' ? retryError : (retryError as any)?.message || String(retryError);
				}
			}
		}
		/**
		 * 接口不认联网搜索工具：去掉 tools 重试一次
		 *
		 * 与答题载荷重试保持同一兜底：不支持该工具的接口报错文案不固定，
		 * 这里只要是带 tools 的请求失败且不是超时/断网就先去掉重试。
		 */
		if (
			aiWebSearchActive(endpoint) &&
			!/题库请求超时|请求超时|timeout|network|failed to fetch|networkerror|load failed/i.test(errStr)
		) {
			return await aiSendTestMessageRaw(endpoint, apiKey, model, retryMessages, false);
		}
		throw lastError;
	}
}

function createReferenceArea(onChange: () => void) {
	const aiCfg = CommonProject.scripts.aiSettings.cfg;
	const areaCss = `.ai-ref-area{margin-top:16px;border-top:1px dashed rgba(0,0,0,.1);padding-top:14px;}
.ai-ref-title{font-size:15px;font-weight:600;margin-bottom:4px;color:#1d1d1f;}
.ai-ref-desc{color:#6e6e73;font-size:12px;margin-bottom:10px;line-height:1.5;}
.ai-ref-btn-row{display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap;}
.ai-ref-btn{padding:6px 14px;border:1px dashed rgba(0,122,255,.4);border-radius:8px;font-size:13px;font-weight:500;cursor:pointer;background:rgba(0,122,255,.06);color:#007aff;transition:background .2s ease;}
.ai-ref-btn:hover{background:rgba(0,122,255,.12);}
.ai-ref-list{display:flex;flex-direction:column;gap:8px;}
.ai-ref-item{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border:1px solid rgba(0,0,0,.08);border-radius:8px;background:#fafafa;}
.ai-ref-item-info{flex:1;min-width:0;overflow:hidden;}
.ai-ref-item-name{font-size:13px;font-weight:500;color:#1d1d1f;word-break:break-all;}
.ai-ref-item-meta{font-size:11px;color:#8e8e93;margin-top:2px;}
.ai-ref-item-thumb{max-width:60px;max-height:60px;border-radius:4px;margin-top:4px;display:block;}
.ai-ref-item-del{padding:4px 8px;border:none;border-radius:6px;font-size:12px;cursor:pointer;background:#ff3b30;color:#fff;flex-shrink:0;}
.ai-ref-item-del:hover{background:#d8302a;}
.ai-ref-empty{color:#8e8e93;font-size:12px;padding:8px 0;}
.ai-ref-edit{border:1px solid #007aff;border-radius:8px;padding:10px;margin-bottom:8px;background:#fff;}
.ai-ref-edit-input{width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid rgba(0,0,0,.1);border-radius:6px;font-size:13px;margin-bottom:6px;outline:none;}
.ai-ref-edit-input:focus{border-color:#007aff;}
.ai-ref-edit-textarea{width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid rgba(0,0,0,.1);border-radius:6px;font-size:13px;resize:vertical;min-height:80px;font-family:inherit;outline:none;}
.ai-ref-edit-textarea:focus{border-color:#007aff;}
.ai-ref-edit-row{display:flex;gap:6px;margin-top:6px;}
.ai-ref-edit-btn{padding:5px 12px;border:none;border-radius:6px;font-size:12px;cursor:pointer;color:#fff;}
.ai-ref-edit-save{background:#34c759;}
.ai-ref-edit-cancel{background:#8e8e93;}
.ai-ref-test-area{margin-top:12px;border:1px dashed rgba(0,122,255,.3);border-radius:8px;padding:10px;background:rgba(0,122,255,.03);}
.ai-ref-test-textarea{width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid rgba(0,0,0,.1);border-radius:6px;font-size:13px;resize:vertical;min-height:60px;font-family:inherit;outline:none;margin-bottom:6px;}
.ai-ref-test-textarea:focus{border-color:#007aff;}
.ai-ref-test-result{margin-top:8px;padding:8px 10px;border-radius:6px;font-size:13px;background:#fff;border:1px solid rgba(0,0,0,.06);white-space:pre-wrap;word-break:break-word;max-height:200px;overflow-y:auto;line-height:1.5;}
.ai-ref-test-result.err{background:#fff5f5;border-color:#ff3b30;color:#d8302a;}
.ai-ref-test-result.loading{color:#8e8e93;}
.ai-ref-test-send{background:#007aff;}`;

	const listEl = h('div', { className: 'ai-ref-list' });

	const getDocs = () => ((aiCfg.referenceDocs as any) || []) as ReferenceDoc[];
	const saveDocs = (docs: ReferenceDoc[]) => {
		aiCfg.referenceDocs = docs as any;
		onChange();
	};

	const renderList = () => {
		const docs = getDocs();
		listEl.replaceChildren();
		if (docs.length === 0) {
			listEl.appendChild(h('div', { className: 'ai-ref-empty' }, '暂无参考资料，答题时仅发送题目本身。'));
			return;
		}
		for (const doc of docs) {
			const checkbox = h('input', { type: 'checkbox' }) as HTMLInputElement;
			checkbox.checked = doc.enabled;
			checkbox.style.marginTop = '4px';
			checkbox.onchange = () => {
				const next = getDocs().map((d) => (d.id === doc.id ? { ...d, enabled: checkbox.checked } : d));
				saveDocs(next);
			};

			const delBtn = h('button', { className: 'ai-ref-item-del' }, '删除');
			delBtn.onclick = () => {
				saveDocs(getDocs().filter((d) => d.id !== doc.id));
				renderList();
			};

			const infoChildren: any[] = [
				h('div', { className: 'ai-ref-item-name' }, doc.name || '(未命名)'),
				h(
					'div',
					{ className: 'ai-ref-item-meta' },
					doc.type === 'text' ? '文字资料' : doc.type === 'image' ? '图片资料' : '自定义提示词（追加到系统提示词）'
				)
			];
			if (doc.type === 'image') {
				const thumb = h('img', { className: 'ai-ref-item-thumb' }) as HTMLImageElement;
				thumb.src = doc.content;
				infoChildren.push(thumb);
			}
			if (doc.type === 'prompt') {
				const preview = doc.content.replace(/\s+/g, ' ').trim();
				infoChildren.push(
					h('div', { className: 'ai-ref-item-meta' }, preview.length > 60 ? preview.slice(0, 60) + '…' : preview)
				);
			}

			listEl.appendChild(
				h('div', { className: 'ai-ref-item' }, [
					checkbox,
					h('div', { className: 'ai-ref-item-info' }, infoChildren),
					delBtn
				])
			);
		}
	};

	const editArea = h('div');

	const addTextBtn = h('button', { className: 'ai-ref-btn' }, '+ 添加文字');
	addTextBtn.onclick = () => {
		const nameInput = h('input', {
			className: 'ai-ref-edit-input',
			placeholder: '资料名称（如：教材第三章知识点）'
		}) as HTMLInputElement;
		const contentInput = h('textarea', {
			className: 'ai-ref-edit-textarea',
			placeholder: '粘贴或输入参考资料内容...'
		}) as HTMLTextAreaElement;
		const saveBtn = h('button', { className: 'ai-ref-edit-btn ai-ref-edit-save' }, '保存');
		const cancelBtn = h('button', { className: 'ai-ref-edit-btn ai-ref-edit-cancel' }, '取消');

		saveBtn.onclick = () => {
			const name = nameInput.value.trim();
			const content = contentInput.value.trim();
			if (!content) {
				$message.error({ content: '内容不能为空' });
				return;
			}
			saveDocs([
				...getDocs(),
				{
					id: 'ref_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
					name: name || '文字资料',
					type: 'text',
					content,
					enabled: true
				}
			]);
			renderList();
			editArea.replaceChildren();
		};
		cancelBtn.onclick = () => editArea.replaceChildren();

		editArea.replaceChildren(
			h('div', { className: 'ai-ref-edit' }, [
				nameInput,
				contentInput,
				h('div', { className: 'ai-ref-edit-row' }, [saveBtn, cancelBtn])
			])
		);
		nameInput.focus();
	};

	const addPromptBtn = h('button', { className: 'ai-ref-btn' }, '+ 添加提示词');
	addPromptBtn.onclick = () => {
		const nameInput = h('input', {
			className: 'ai-ref-edit-input',
			placeholder: '提示词名称（如：按教材口径作答）'
		}) as HTMLInputElement;
		const contentInput = h('textarea', {
			className: 'ai-ref-edit-textarea',
			placeholder:
				'输入要追加给 AI 的要求，例如：\n- 本课程以《马克思主义基本原理》教材为准\n- 判断题遇到「绝对化表述」优先判错\n- 计算题必须先算再选最接近的选项'
		}) as HTMLTextAreaElement;
		const saveBtn = h('button', { className: 'ai-ref-edit-btn ai-ref-edit-save' }, '保存');
		const cancelBtn = h('button', { className: 'ai-ref-edit-btn ai-ref-edit-cancel' }, '取消');

		saveBtn.onclick = () => {
			const name = nameInput.value.trim();
			const content = contentInput.value.trim();
			if (!content) {
				$message.error({ content: '提示词内容不能为空' });
				return;
			}
			saveDocs([
				...getDocs(),
				{
					id: 'ref_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
					name: name || '自定义提示词',
					type: 'prompt',
					content,
					enabled: true
				}
			]);
			renderList();
			editArea.replaceChildren();
		};
		cancelBtn.onclick = () => editArea.replaceChildren();

		editArea.replaceChildren(
			h('div', { className: 'ai-ref-edit' }, [
				nameInput,
				contentInput,
				h(
					'div',
					{ className: 'ai-ref-item-meta', style: { marginTop: '6px', lineHeight: '1.6' } },
					'提示词会追加到系统提示词末尾（不改题目和输出格式），勾选后才生效；多条按列表顺序拼接。'
				),
				h('div', { className: 'ai-ref-edit-row' }, [saveBtn, cancelBtn])
			])
		);
		nameInput.focus();
	};

	const addImageBtn = h('button', { className: 'ai-ref-btn' }, '+ 添加图片');
	const fileInput = h('input', { type: 'file', accept: 'image/*', multiple: true }) as HTMLInputElement;
	fileInput.style.display = 'none';
	addImageBtn.onclick = () => fileInput.click();
	fileInput.onchange = async () => {
		const files = fileInput.files;
		if (!files || files.length === 0) return;
		const newDocs: ReferenceDoc[] = [];
		for (let i = 0; i < files.length; i++) {
			const file = files[i];
			const dataUrl = await new Promise<string>((resolve, reject) => {
				const reader = new FileReader();
				reader.onload = () => resolve(reader.result as string);
				reader.onerror = () => reject(new Error('读取失败'));
				reader.readAsDataURL(file);
			}).catch(() => '');
			if (dataUrl) {
				newDocs.push({
					id: 'ref_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
					name: file.name,
					type: 'image',
					content: dataUrl,
					enabled: true
				});
			} else {
				$message.error({ content: '图片「' + file.name + '」读取失败' });
			}
		}
		if (newDocs.length > 0) {
			saveDocs([...getDocs(), ...newDocs]);
			renderList();
			$message.success({
				content:
					'已添加 ' +
					newDocs.length +
					' 张图片' +
					(newDocs.length < files.length ? '（' + (files.length - newDocs.length) + ' 张失败）' : '')
			});
		}
		fileInput.value = '';
	};

	const testBtn = h('button', { className: 'ai-ref-btn' }, '测试资料');
	const testArea = h('div');
	testBtn.onclick = () => {
		const testInput = h('textarea', {
			className: 'ai-ref-test-textarea',
			placeholder: '输入测试文字，如：请根据参考资料回答：1+1=?'
		}) as HTMLTextAreaElement;
		const sendBtn = h('button', { className: 'ai-ref-edit-btn ai-ref-test-send' }, '发送给 AI');
		const resultEl = h(
			'div',
			{ className: 'ai-ref-test-result' },
			'点击「发送给 AI」，将把上方文字连同已启用的参考资料一并发送给 AI。'
		);

		sendBtn.onclick = async () => {
			const text = testInput.value.trim();
			if (!text) {
				$message.error({ content: '请输入测试文字' });
				return;
			}
			const { aiEndpoint, aiApiKey, aiModel } = aiCfg;
			if (!aiEndpoint || !aiApiKey || !aiModel) {
				$message.error({ content: '请先填写完整的 AI API 地址、Key、模型' });
				return;
			}
			sendBtn.textContent = '发送中...';
			sendBtn.setAttribute('disabled', 'true');
			resultEl.className = 'ai-ref-test-result loading';
			resultEl.textContent = '正在等待 AI 回复...';
			try {
				const messages = buildAiTestMessages(text, getDocs());
				const reply = await aiSendTestMessage(aiEndpoint, aiApiKey, aiModel, messages);
				resultEl.className = 'ai-ref-test-result';
				resultEl.textContent = reply;
			} catch (e) {
				resultEl.className = 'ai-ref-test-result err';
				resultEl.textContent = '发送失败：' + ((e as any)?.message || String(e));
			} finally {
				sendBtn.textContent = '发送给 AI';
				sendBtn.removeAttribute('disabled');
			}
		};

		testArea.replaceChildren(
			h('div', { className: 'ai-ref-test-area' }, [
				testInput,
				h('div', { className: 'ai-ref-edit-row' }, [sendBtn]),
				resultEl
			])
		);
		testInput.focus();
	};

	renderList();

	return h('div', { className: 'ai-ref-area' }, [
		h('style', areaCss),
		h('div', { className: 'ai-ref-title' }, '参考资料与提示词'),
		h('div', { className: 'ai-ref-desc' }, [
			'答题时会把勾选的内容一并发给 AI。文字/图片作为参考资料放进题目消息（图片需 AI 模型支持视觉，如 deepseek-v4.1-flash/kimi-k3）；',
			'提示词则追加到系统提示词末尾，用来约束作答口径、学科背景或解题习惯。',
			h('br'),
			'勾选资料前的复选框可控制是否发送；全部不勾选时仅发送题目本身。大图会自动压缩。'
		]),
		h('div', { className: 'ai-ref-btn-row' }, [addTextBtn, addPromptBtn, addImageBtn, testBtn]),
		editArea,
		listEl,
		testArea,
		fileInput
	]);
}

function normalizeAiEndpoint(raw: string) {
	let ep = (raw || '').trim().replace(/\/+$/, '');
	if (!/\/chat\/completions$/i.test(ep)) {
		if (/\/v\d+$/i.test(ep)) {
			ep = ep + '/chat/completions';
		} else {
			ep = ep + '/v1/chat/completions';
		}
	}
	return ep;
}

/**
 * 「思考模式」开关是否开启
 *
 * 官方文档写明 `deepseek-flash` 默认 thinking 开启，**这里也默认跟随官方行为（开）**：
 * 思考过程能明显提升多选/判断题的正确率，代价只是每题多等十几秒。
 * 读不到配置（脚本还没初始化）时同样按「开」处理，绝不能让默认值变成关。
 */
function aiThinkingEnabled(): boolean {
	try {
		return (CommonProject.scripts.aiSettings.cfg as any).aiThinking !== false;
	} catch {
		return true;
	}
}

/**
 * DeepSeek 官方接口的「思考模式」参数
 *
 * 开启时**什么都不下发**，走接口默认（即开启）—— 这样对任何模型名都安全；
 * 只有用户主动关掉时才下发 `thinking: {type:'disabled'}`。
 *
 * ⚠️ 只对 DeepSeek 官方域名下发：`thinking` 是 DeepSeek 私有字段，
 * 第三方 OpenAI 兼容网关（硅基流动、Azure、OneAPI 等）遇到不认识的字段
 * 可能直接 400，那才是真正的「配好了也答不了」。
 */
function aiThinkingPayload(endpoint: string): Record<string, any> {
	if (aiThinkingEnabled()) return {};
	return isDeepSeekOfficialEndpoint(endpoint) ? { thinking: { type: 'disabled' } } : {};
}

/**
 * 是否走 DeepSeek 官方接口
 *
 * 用于判断官方私有字段（`thinking`）能否直接下发：第三方 OpenAI 兼容网关
 * 遇到不认识的字段可能直接 400。联网搜索工具不再按域名限制 ——
 * 符合 DeepSeek 联网搜索 API 规范的接口都能用，不支持的接口由载荷重试自动去掉 tools 兜底。
 */
function isDeepSeekOfficialEndpoint(endpoint: string): boolean {
	return /api\.deepseek\.com/i.test(String(endpoint || ''));
}

/**
 * 「允许 AI 联网搜索」开关
 *
 * 读不到配置时按「开」处理（和思考模式一致）：官方联网搜索不计费、
 * 只在模型判断题目需要查证时才触发，默认开着不会每题都去搜。
 */
function aiWebSearchEnabled(): boolean {
	try {
		return (CommonProject.scripts.aiSettings.cfg as any).aiWebSearch !== false;
	} catch {
		return true;
	}
}

/**
 * 「强制联网搜索」开关（默认关）
 *
 * 打开后在提示词里明确要求必须进行联网搜索查证（见 {@link aiWebSearchForcePrompt}）；
 * 它依赖「允许 AI 联网搜索」，关掉联网搜索时本项一并失效。
 */
export function aiWebSearchForceEnabled(): boolean {
	try {
		return (CommonProject.scripts.aiSettings.cfg as any).aiWebSearchForce === true && aiWebSearchEnabled();
	} catch {
		return false;
	}
}

/** 联网搜索是否启用：只看开关（强制联网搜索打开时同样算开），不再限制域名（符合 DeepSeek 联网搜索 API 规范的接口均可使用） */
function aiWebSearchActive(_endpoint: string): boolean {
	return aiWebSearchEnabled() || aiWebSearchForceEnabled();
}

/**
 * DeepSeek 官方「联网搜索」服务端工具的请求字段
 *
 * 官方把联网搜索做成了**服务端工具**：声明 `tools:[{type:'deepseek_web_search'}]`
 * 后由模型判断是否联网，搜索与抓取都在服务端完成，客户端不需要执行任何工具调用，
 * 响应仍是普通的 `choices[0].message.content`（引用放在 `annotations` 里，不影响取答案）。
 *
 * 几条硬约束（违反直接 400）：
 * - 接口需要符合 DeepSeek 联网搜索 API 规范（支持服务端工具 deepseek_web_search）；不支持的
 *   接口会由载荷重试自动去掉 tools 再发，并记住该接口不再重试；
 * - 不能和其它工具混用、不能再传 `web_search_options`；
 * - 不能用 `tool_choice` 强制，是否联网由模型决定。
 */
export function aiWebSearchPayload(endpoint: string): Record<string, any> {
	if (!aiWebSearchActive(endpoint)) return {};
	return { tools: [{ type: 'deepseek_web_search' }] };
}

/**
 * 联网搜索的单题超时预算（秒）
 *
 * 开启思考时官方走的是「深度思考搜索」（多步检索 + 抓网页，最多约 20 次调用），
 * 单题几十秒很正常；沿用默认 60s 会把还在检索的请求掐掉，表现成「题库请求超时」。
 */
const AI_WEB_SEARCH_TIMEOUT = 180;

/**
 * 把思考模式 / 联网搜索写进**已存在**的 `wrapper.data`
 *
 * 不能只用 `...payload()` 展开：开关关闭时它返回空对象，
 * 上一版固化进去的 `thinking:{type:'disabled'}`、`tools:[...]` 会原样留着 ——
 * 用户明明关了联网搜索，请求里还挂着工具。所以先删再设。
 */
function applyAiExtras(data: any, endpoint: string): any {
	const next = { ...(data || {}) };
	delete next.thinking;
	delete next.tools;
	return Object.assign(next, aiThinkingPayload(endpoint), aiWebSearchPayload(endpoint));
}

/**
 * wrapper 级别的超时预算
 *
 * 联网搜索生效时要放宽，其余情况必须删掉残留值 —— 否则用户关掉联网搜索后
 * 还挂着 180s，一次卡住的请求会让答题停三分钟。
 */
function applyAiTimeout(wrapper: any, endpoint: string) {
	if (!wrapper) return;
	delete wrapper.timeout_seconds;
	if (aiWebSearchActive(endpoint)) wrapper.timeout_seconds = AI_WEB_SEARCH_TIMEOUT;
}

function aiTestConnection(endpoint: string, apiKey: string, model: string) {
	return new Promise<{ ok: boolean; status: number; body: any; error?: string }>((resolve) => {
		try {
			// eslint-disable-next-line no-undef
			GM_xmlhttpRequest({
				url: endpoint,
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
				data: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }),
				responseType: 'json',
				onload: (resp: any) => {
					let body: any = resp.response;
					if (body == null && resp.responseText) {
						try {
							body = JSON.parse(resp.responseText);
						} catch (e) {
							body = resp.responseText;
						}
					}
					resolve({ ok: resp.status === 200 && !!(body && body.choices), status: resp.status, body });
				},
				onerror: (err: any) => {
					resolve({ ok: false, status: 0, body: undefined, error: String((err && err.error) || err || '请求失败') });
				}
			});
		} catch (e) {
			resolve({ ok: false, status: 0, body: undefined, error: String(e) });
		}
	});
}

/**
 * 是否使用「桌面端统一配置」
 *
 * 只看一个一次性标记 `desktopManaged`：桌面端第一次注入配置时置 true，之后再不改变。
 * 开启时题库 / AI 一律在桌面端维护，由客户端启动浏览器时单向注入扩展 storage。
 *
 * 为什么不用「开关 + 心跳 + 有效期」：那套东西有三处会漂 ——
 * 浏览器长期不关会让心跳过期、客户端版本没更新会不写心跳、卸载桌面端后标记还在但心跳停了。
 * 一次性标记没有这些问题，代价只是「装过桌面端的机器，卸了也保持只读」。
 */
function isUsingDesktopConfig() {
	/** 桌面端管理标记：只有它存在（桌面端注入过）时才谈得上统一配置 */
	if (CommonProject.scripts.settings.cfg.desktopManaged !== true) return false;
	/** 用户在面板上主动取消勾选 → 回到本浏览器独立配置 */
	return CommonProject.scripts.settings.cfg.useDesktopAnswerConfig !== false;
}

/** AI 三件套是否齐了（地址 / Key / 模型缺一不可） */
function aiConfigReady() {
	const cfg: any = CommonProject.scripts.aiSettings.cfg;
	return !!(cfg.aiEndpoint && cfg.aiApiKey && cfg.aiModel);
}

/** 已启用的非 AI 题库数量（首页引导卡只在「连普通题库都没有」时出现） */
function enabledBankCount() {
	const cfg: any = CommonProject.scripts.settings.cfg;
	return (cfg.answererWrappers || []).filter(
		(w: any) => w && w.name !== 'AI答题' && !(cfg.disabledAnswererWrapperNames || []).includes(w.name)
	).length;
}

/**
 * 已经渲染过的面板 → 重画函数
 *
 * 见 {@link registerPanelRefresh} 的说明：桌面端配置可能晚于面板渲染才到。
 */
const panelConfigRefreshers = new Map<any, { render: () => void; signature: () => string; rendered: string }>();
let panelConfigWatchBound = false;

/** 内容签名变了才重画，避免桌面端推一次配置就把所有面板全部重建 */
function refreshPanelIfStale(panel: any) {
	const item = panelConfigRefreshers.get(panel);
	if (!item) return;
	if (panel && panel.isConnected === false) {
		panelConfigRefreshers.delete(panel);
		return;
	}
	let next = '';
	try {
		next = item.signature();
	} catch {
		return;
	}
	if (next === item.rendered) return;
	item.rendered = next;
	try {
		item.render();
	} catch (e: any) {
		$console.warn('配置到达后重画面板失败：' + ((e && e.message) || String(e)));
	}
}

/**
 * 面板「未配置」状态自愈
 *
 * 根因是**时序**而不是没注入：桌面端启动浏览器后，CDP 要等扩展的 service worker
 * 起来（或页面本身要先加载完）才能把配置写进 storage，而恢复的标签页（例如上次
 * 的超星课程页）往往已经先渲染出面板了。面板在那一瞬间读到的是空配置，就一直停在
 * 「AI 答题尚未配置 / 去配置」，刷新页面才好 —— 这就是用户反馈的偶发不同步。
 *
 * 两条兜底：
 *  ① storage 之后的变更会被 gm-polyfill 镜像进页面并触发 `onConfigChange(remote=true)`，
 *     远端配置一到就按签名比对重画；
 *  ② 首次全量快照有时会晚于渲染到达、且不产生变更事件，所以再补两次延时复查。
 *
 * 只处理 `remote` 变更：本地面板自己改配置时已经即时刷新过，重画反而会打断正在输入的表单。
 */
function registerPanelRefresh(panel: any, render: () => void, signature: () => string) {
	if (!panel || !panel.body || typeof panel.body.replaceChildren !== 'function') return;
	panelConfigRefreshers.set(panel, { render, signature, rendered: signature() });
	if (!panelConfigWatchBound) {
		panelConfigWatchBound = true;
		const onChange = (curr: any, pre: any, remote?: boolean) => {
			if (!remote) return;
			Array.from(panelConfigRefreshers.keys()).forEach((p) => refreshPanelIfStale(p));
		};
		['aiApiKey', 'aiEndpoint', 'aiModel', 'aiThinking', 'aiWebSearch', 'aiWebSearchForce', 'aiQuestionCard'].forEach(
			(key) => (CommonProject.scripts.aiSettings as any).onConfigChange(key, onChange)
		);
		['answererWrappers', 'disabledAnswererWrapperNames', 'desktopManaged'].forEach((key) =>
			(CommonProject.scripts.settings as any).onConfigChange(key, onChange)
		);
	}
	/**
	 * 首屏兜底：配置镜像还没就绪时每 300ms 复查一次（最多约 12 秒），
	 * 就绪后按签名重画一次；已就绪则这次调用会因为签名一致而空转。
	 */
	let tries = 40;
	const waitConfigReady = () => {
		if (!panel.isConnected) return;
		if (!isLocalConfigLoaded() && tries-- > 0) {
			setTimeout(waitConfigReady, 300);
			return;
		}
		refreshPanelIfStale(panel);
	};
	setTimeout(waitConfigReady, 300);
}

/**
 * 页面里的配置镜像是否已经就绪
 *
 * `GM_getValue` 在首个全量快照（storageInit）返回前对所有键都返回 undefined，
 * 这时候渲染出来的面板只能看到默认值 —— 正是「偶发显示未配置」的初始状态。
 * `desktopManaged` 是扩展初始化时一定会写进 storage 的键，用它当就绪哨兵。
 */
function isLocalConfigLoaded() {
	try {
		return (CommonProject.scripts.settings.cfg as any).desktopManaged !== undefined;
	} catch {
		return true;
	}
}

/**
 * 唤起桌面端「软件设置」
 *
 * 用 `new Image().src` 发请求：img 不受 CORS / Private Network Access 限制，
 * 也不需要读返回值 —— 这正是绕开沙箱里 `fetch` 不 settle 的办法。
 */
function openDesktopSettings() {
	try {
		const img = new Image();
		img.src = `http://localhost:15319/api/open-settings?_=${Date.now()}`;
	} catch (e) {
		/* 桌面端没启动时静默失败，下面的提示仍然会给出去设置页的路径 */
	}
	$message.info({ content: '已切换到桌面端「软件设置」，请在其中配置题库与 AI' });
}

/** 开启统一配置时，替换掉题库 / AI 的编辑区 */
function createDesktopConfigTip() {
	/**
	 * 把「桌面端到底有没有下发 AI」说清楚
	 *
	 * 统一配置模式下这里没有编辑入口，用户看到「未设置题库」时无从判断是
	 * 桌面端没填、还是下发了但没启用 —— 直接把当前状态摆出来。
	 */
	let statusText = '';
	try {
		const aiCfg: any = CommonProject.scripts.aiSettings.cfg;
		const wrappers: any[] = CommonProject.scripts.settings.cfg.answererWrappers || [];
		const hasAiWrapper = wrappers.some((w) => w && w.name === 'AI答题');
		const aiFilled = !!(aiCfg.aiEndpoint && aiCfg.aiApiKey && aiCfg.aiModel);
		/** 联网搜索对任意接口都会尝试（接口符合 DeepSeek 联网搜索 API 规范即可），不支持时自动回退 */
		const webTag = aiWebSearchForceEnabled()
			? '，联网搜索开（强制）'
			: aiWebSearchEnabled()
			? '，联网搜索开'
			: '，联网搜索关';
		if (hasAiWrapper) {
			statusText = `当前 AI：已启用（模型 ${aiCfg.aiModel || '?'}${webTag}）`;
		} else if (aiFilled) {
			statusText = `当前 AI：配置已下发，答题时会自动启用（模型 ${aiCfg.aiModel || '?'}${webTag}）`;
		} else {
			statusText = '当前 AI：桌面端还没有填写 API 配置，答题会提示「未设置题库」';
		}
	} catch {
		statusText = '';
	}

	return h('div', {}, [
		h(
			'div',
			{ className: 'secondary', style: { marginBottom: '10px', lineHeight: '1.7' } },
			'已开启「使用桌面端统一配置」。题库与 AI 在桌面端统一维护，浏览器启动时自动同步，这里不再单独编辑。'
		),
		statusText
			? h(
					'div',
					{ className: 'secondary', style: { marginBottom: '10px', fontSize: '12px', lineHeight: '1.6' } },
					statusText
			  )
			: '',
		h('button', '前往桌面端配置', (btn: HTMLButtonElement) => {
			btn.classList.add('base-style-button');
			btn.onclick = () => openDesktopSettings();
		}),
		h(
			'div',
			{ className: 'secondary', style: { marginTop: '10px', fontSize: '12px', lineHeight: '1.6' } },
			'想在本浏览器单独配置？到「全局设置」取消勾选「使用桌面端统一配置」，再打开这个面板。'
		)
	]);
}

function createAiConfigCard() {
	/**
	 * 统一配置模式：AI 的地址/Key/模型仍由桌面端下发，这里不给编辑入口；
	 * 但「参考资料与提示词」是本地附加给 AI 的上下文，桌面端没有这项，
	 * 所以照样挂出来 —— 否则开了统一配置就完全没法给 AI 补充资料/要求。
	 */
	if (isUsingDesktopConfig()) {
		const desktopCardCss = `.ai-cfg-card{background:#fff;border:1px solid rgba(0,0,0,.06);border-radius:12px;padding:16px;margin-top:12px;box-shadow:0 1px 3px rgba(0,0,0,.04);}`;
		return h('div', { className: 'ai-cfg-card' }, [
			h('style', desktopCardCss),
			createDesktopConfigTip(),
			h('div', { style: { marginTop: '14px' } }, [
				createReferenceArea(() => {}),
				h(
					'div',
					{ className: 'ai-ref-item-meta', style: { marginTop: '8px', lineHeight: '1.6' } },
					'参考资料与提示词保存在本浏览器，桌面端不维护这项，开统一配置也不会被覆盖。'
				)
			])
		]);
	}
	const aiCfg = CommonProject.scripts.aiSettings.cfg;
	/**
	 * 空值补默认值
	 *
	 * 桌面端统一配置下发的是空串时会覆盖掉默认值，面板上就变成「地址/模型都是空的」，
	 * 用户只填个 Key 点「启用」还会被校验拦住。这里把默认值回写一次（幂等），
	 * 让「看到的」和「实际生效的」一致。
	 */
	if (!String(aiCfg.aiEndpoint || '').trim()) aiCfg.aiEndpoint = DEFAULT_AI_ENDPOINT;
	if (!String(aiCfg.aiModel || '').trim()) aiCfg.aiModel = DEFAULT_AI_MODEL;
	const aiCss = `.ai-cfg-card{background:#fff;border:1px solid rgba(0,0,0,.06);border-radius:12px;padding:16px;margin-top:12px;box-shadow:0 1px 3px rgba(0,0,0,.04);animation:hh-card-in .45s cubic-bezier(0.16,1,0.3,1) both;}
.ai-cfg-title{font-size:15px;font-weight:600;margin-bottom:4px;color:#1d1d1f;}
.ai-cfg-desc{color:#6e6e73;font-size:12px;margin-bottom:6px;line-height:1.5;}
.ai-cfg-label{display:block;color:#1d1d1f;font-size:12px;font-weight:500;margin:12px 0 5px;}
.ai-cfg-input{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid rgba(0,0,0,.1);border-radius:8px;font-size:13px;background:#fff;transition:border-color .25s cubic-bezier(0.4,0,0.2,1),box-shadow .25s cubic-bezier(0.4,0,0.2,1);outline:none;color:#1d1d1f;}
.ai-cfg-input:focus{border-color:#007aff;box-shadow:0 0 0 3px rgba(0,122,255,.16);}
.ai-cfg-input::placeholder{color:#8e8e93;}
.ai-cfg-btn-row{display:flex;gap:8px;margin-top:16px;flex-wrap:wrap;}
.ai-cfg-btn{padding:7px 16px;border:none;border-radius:8px;font-size:13px;font-weight:500;cursor:pointer;transition:background .2s cubic-bezier(0.4,0,0.2,1),transform .2s cubic-bezier(0.16,1,0.3,1),box-shadow .2s ease;color:#fff;will-change:transform;}
.ai-cfg-btn:hover{transform:translateY(-1px);}
.ai-cfg-btn:active{transform:scale(.95);transition:transform .08s ease;}
.ai-cfg-btn:disabled{opacity:.6;cursor:default;transform:none!important;}
.ai-cfg-btn-enable{background:#34c759;}
.ai-cfg-btn-enable:hover{background:#2aa84a;box-shadow:0 4px 14px rgba(52,199,89,.28);}
.ai-cfg-btn-disable{background:#ff3b30;}
.ai-cfg-btn-disable:hover{background:#d8302a;box-shadow:0 4px 14px rgba(255,59,48,.28);}
.ai-cfg-btn-test{background:#007aff;}
.ai-cfg-btn-test:hover{background:#0066d6;box-shadow:0 4px 14px rgba(0,122,255,.28);}
.ai-cfg-status{margin-top:12px;padding:7px 11px;border-radius:8px;font-size:12px;background:rgba(0,0,0,.05);color:#6e6e73;transition:background .3s ease,color .3s ease;}
.ai-cfg-status.on{background:#e8f8ec;color:#1a7a37;font-weight:500;}
.ai-cfg-check{display:flex;align-items:center;gap:7px;margin-top:14px;font-size:12px;color:#1d1d1f;cursor:pointer;user-select:none;}
.ai-cfg-check input{width:15px;height:15px;margin:0;accent-color:#007aff;cursor:pointer;flex:none;}
.ai-cfg-check-hint{color:#8e8e93;font-size:11px;}`;

	const epInput = h('input', {
		className: 'ai-cfg-input',
		value: aiCfg.aiEndpoint || '',
		placeholder: 'https://api.deepseek.com'
	});
	const keyInput = h('input', {
		className: 'ai-cfg-input',
		type: 'password',
		value: aiCfg.aiApiKey || '',
		placeholder: 'sk-...'
	});
	const modelInput = h('input', {
		className: 'ai-cfg-input',
		value: aiCfg.aiModel || '',
		placeholder: 'deepseek-flash'
	});
	epInput.onchange = () => {
		aiCfg.aiEndpoint = epInput.value;
	};
	keyInput.onchange = () => {
		aiCfg.aiApiKey = keyInput.value;
	};
	modelInput.onchange = () => {
		aiCfg.aiModel = modelInput.value;
	};
	const thinkingInput = h('input', { type: 'checkbox', checked: aiCfg.aiThinking !== false });
	const webSearchInput = h('input', { type: 'checkbox', checked: aiCfg.aiWebSearch !== false });
	/** 强制联网搜索：打开后系统提示词里明确要求先联网搜索查证，依赖「允许 AI 联网搜索」 */
	const forceWebSearchInput = h('input', { type: 'checkbox', checked: aiCfg.aiWebSearchForce === true });
	/** 多图题合并开关：只影响「这一题有几张图」的发送方式，单图题仍是原图 */
	const questionCardInput = h('input', { type: 'checkbox', checked: aiCfg.aiQuestionCard !== false });
	questionCardInput.onchange = () => {
		aiCfg.aiQuestionCard = questionCardInput.checked;
	};
	/**
	 * 开关一变就写进「已启用」的那份 wrapper
	 *
	 * `thinking` / `tools` 都是固化在 `answererWrappers[].data` 里的，只改配置项对正在用的
	 * 那一份没有任何影响 —— 用户会以为「勾了没反应」，非得重新点一次「启用」。
	 * 这里立刻同步一份，且用 `applyAiExtras` / `applyAiTimeout` 先删后设
	 * （关→开、开→关都不能留上一版的残留字段）。
	 * `messages` 也要重建：强制联网搜索的要求写在系统提示词里，不重建就不生效。
	 */
	const syncExtrasToWrapper = () => {
		const aws: any[] = CommonProject.scripts.settings.cfg.answererWrappers || [];
		const idx = aws.findIndex((w: any) => w && w.name === 'AI答题');
		if (idx === -1) return;
		const next = [...aws];
		const wrapper = {
			...next[idx],
			data: {
				...applyAiExtras(next[idx].data, aiCfg.aiEndpoint),
				messages: buildAiMessages((aiCfg.referenceDocs as any) || [])
			}
		};
		applyAiTimeout(wrapper, aiCfg.aiEndpoint);
		next[idx] = wrapper;
		CommonProject.scripts.settings.cfg.answererWrappers = next;
	};
	thinkingInput.onchange = () => {
		aiCfg.aiThinking = thinkingInput.checked;
		syncExtrasToWrapper();
	};
	webSearchInput.onchange = () => {
		aiCfg.aiWebSearch = webSearchInput.checked;
		/** 关掉「允许 AI 联网搜索」时「强制联网搜索」一并取消，避免出现「要强制搜却没给搜索工具」的错位 */
		if (!webSearchInput.checked && aiCfg.aiWebSearchForce === true) {
			aiCfg.aiWebSearchForce = false;
			forceWebSearchInput.checked = false;
		}
		syncExtrasToWrapper();
	};
	forceWebSearchInput.onchange = () => {
		aiCfg.aiWebSearchForce = forceWebSearchInput.checked;
		/** 强制联网搜索以联网搜索为前提：勾上它自动打开「允许 AI 联网搜索」 */
		if (forceWebSearchInput.checked && aiCfg.aiWebSearch === false) {
			aiCfg.aiWebSearch = true;
			webSearchInput.checked = true;
		}
		syncExtrasToWrapper();
	};
	/**
	 * 配置可能被外部改写（桌面端共享配置同步、其它标签页），
	 * 输入框不回填的话用户看到的是旧值，一改动就把刚同步下来的配置覆盖掉。
	 * 正在输入的框跳过，避免打断打字。
	 */
	{
		const aiScript = CommonProject.scripts.aiSettings;
		const refreshInputs = () => {
			if (document.activeElement !== epInput) epInput.value = aiCfg.aiEndpoint || '';
			if (document.activeElement !== keyInput) keyInput.value = aiCfg.aiApiKey || '';
			if (document.activeElement !== modelInput) modelInput.value = aiCfg.aiModel || '';
		};
		const ids = state.setting.listenerIds;
		for (const key of ['aiEndpoint', 'aiApiKey', 'aiModel'] as const) {
			aiScript.offConfigChange(ids[key]);
			ids[key] = aiScript.onConfigChange(key, refreshInputs);
		}
		refreshInputs();
	}

	const enableBtn = h('button', { className: 'ai-cfg-btn ai-cfg-btn-enable' }, '启用');
	const disableBtn = h('button', { className: 'ai-cfg-btn ai-cfg-btn-disable' }, '禁用');
	const testBtn = h('button', { className: 'ai-cfg-btn ai-cfg-btn-test' }, '测试连接');
	const statusEl = h('div', { className: 'ai-cfg-status' }, '');

	const updateBtns = () => {
		const aws: any[] = CommonProject.scripts.settings.cfg.answererWrappers || [];
		const aiIdx = aws.findIndex((w) => w.name === 'AI答题');
		const hasAI = aiIdx !== -1;
		enableBtn.style.display = hasAI ? 'none' : 'block';
		disableBtn.style.display = hasAI ? 'block' : 'none';
		statusEl.textContent = hasAI
			? '● AI 答题已启用（模型 ' + (aiCfg.aiModel || '?') + '）'
			: '○ 未启用 —— 填好上面三项后点右侧「启用」才会开始答题';
		statusEl.classList.toggle('on', hasAI);
		if (hasAI && aiCfg.aiEndpoint && aiCfg.aiApiKey) {
			aws[aiIdx].url = normalizeAiEndpoint(aiCfg.aiEndpoint);
			aws[aiIdx].headers = aws[aiIdx].headers || {};
			aws[aiIdx].headers.Authorization = 'Bearer ' + aiCfg.aiApiKey;
		}
	};

	enableBtn.onclick = () => {
		const { aiEndpoint, aiApiKey, aiModel } = aiCfg;
		if (!aiEndpoint || !aiApiKey || !aiModel) {
			$modal.alert({ content: '请填写完整的 API 地址、API Key、模型名称' });
			return;
		}
		const fullEndpoint = normalizeAiEndpoint(aiEndpoint);
		const wrapper: AnswererWrapper = {
			name: 'AI答题',
			url: fullEndpoint,
			homepage: 'AI 大模型答题',
			method: 'post',
			type: 'GM_xmlhttpRequest',
			contentType: 'json',
			headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + aiApiKey },
			data: {
				model: aiModel,
				messages: buildAiMessages((aiCfg.referenceDocs as any) || []),
				temperature: 0,
				...applyAiExtras(undefined, aiEndpoint)
			},
			handler:
				'return (res)=>{ var c = res && res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content; return [undefined, c ? String(c).trim() : undefined] }',
			inlineImages: true
		};
		/** 联网搜索启用时放宽超时 */
		applyAiTimeout(wrapper, aiEndpoint);
		const aws: any[] = CommonProject.scripts.settings.cfg.answererWrappers || [];
		CommonProject.scripts.settings.cfg.answererWrappers = [...aws.filter((w) => w.name !== 'AI答题'), wrapper];
		$message.success({ content: 'AI 答题已启用，刷新网页后生效' });
		updateBtns();
	};

	disableBtn.onclick = () => {
		CommonProject.scripts.settings.cfg.answererWrappers = (
			CommonProject.scripts.settings.cfg.answererWrappers || []
		).filter((w: any) => w.name !== 'AI答题');
		$message.success({ content: 'AI 答题已禁用' });
		updateBtns();
	};

	testBtn.onclick = async () => {
		const { aiEndpoint, aiApiKey, aiModel } = aiCfg;
		if (!aiEndpoint || !aiApiKey || !aiModel) {
			$modal.alert({ content: '请先填写完整的 API 地址、API Key、模型名称' });
			return;
		}
		const fullEndpoint = normalizeAiEndpoint(aiEndpoint);
		testBtn.textContent = '测试中...';
		testBtn.setAttribute('disabled', 'true');
		try {
			const ret = await aiTestConnection(fullEndpoint, aiApiKey, aiModel);
			if (ret.ok) {
				$message.success({ content: 'AI 连接成功！模型 ' + aiModel });
			} else if (ret.status === 0) {
				$message.error({
					content: 'AI 连接失败：网络错误 / 扩展无权访问该域名（' + fullEndpoint + '）。' + (ret.error || '')
				});
			} else {
				const bodyStr =
					typeof ret.body === 'string' ? ret.body.slice(0, 200) : JSON.stringify(ret.body || {}).slice(0, 200);
				$message.error({ content: 'AI 连接失败 [HTTP ' + ret.status + ']：' + bodyStr });
			}
		} catch (err) {
			$message.error({ content: 'AI 连接失败：' + ((err as any)?.message || String(err)) });
		} finally {
			testBtn.textContent = '测试连接';
			testBtn.removeAttribute('disabled');
		}
	};

	updateBtns();

	const refArea = createReferenceArea(() => {
		const aws: any[] = CommonProject.scripts.settings.cfg.answererWrappers || [];
		const aiIdx = aws.findIndex((w) => w.name === 'AI答题');
		if (aiIdx !== -1) {
			const next = [...aws];
			next[aiIdx] = {
				...next[aiIdx],
				data: { ...(next[aiIdx].data || {}), messages: buildAiMessages((aiCfg.referenceDocs as any) || []) }
			};
			CommonProject.scripts.settings.cfg.answererWrappers = next;
		}
	});

	return h('div', { className: 'ai-cfg-card' }, [
		h('style', aiCss),
		h('div', { className: 'ai-cfg-title' }, 'AI 答题配置'),
		h('div', { className: 'ai-cfg-desc' }, '兼容 OpenAI 接口格式，地址可只填域名（自动补全 /v1/chat/completions）。'),
		h('label', { className: 'ai-cfg-label' }, 'API 地址 (Endpoint)'),
		epInput,
		h('label', { className: 'ai-cfg-label' }, 'API Key'),
		keyInput,
		h('label', { className: 'ai-cfg-label' }, '模型名称 (Model)'),
		modelInput,
		h('label', { className: 'ai-cfg-check' }, [
			thinkingInput,
			h('span', {}, '开启思考模式'),
			h('span', { className: 'ai-cfg-check-hint' }, '（更准确，每题多等十几秒）')
		]),
		h('label', { className: 'ai-cfg-check' }, [
			webSearchInput,
			h('span', {}, '允许 AI 联网搜索'),
			h('span', {
				className: 'ai-cfg-check-hint'
			}, '（符合 DeepSeek 联网搜索 API 规范、支持 deepseek_web_search 服务端工具的接口生效；模型判断题目需要查证时才联网，不计费但每题会多等几秒，接口不支持时自动回退）')
		]),
		h('label', { className: 'ai-cfg-check' }, [
			forceWebSearchInput,
			h('span', {}, '强制联网搜索'),
			h('span', {
				className: 'ai-cfg-check-hint'
			}, '（打开后在提示词里明确要求「必须进行联网搜索查证」再作答，不再由模型自行决定要不要搜；依赖「允许 AI 联网搜索」，接口不支持联网搜索工具时仍会回退为不联网作答）')
		]),
		h('label', { className: 'ai-cfg-check' }, [
			questionCardInput,
			h('span', {}, '多图题合并成一张图'),
			h('span', { className: 'ai-cfg-check-hint' }, '（一题 ≥2 张图时，把题干文字和图片排成一张卡片再发给 AI）')
		]),
		h('div', { className: 'ai-cfg-btn-row' }, [enableBtn, disableBtn, testBtn]),
		statusEl,
		refArea
	]);
}

/**
 * 问题反馈面板：欢迎语 + 一整行两个入口 + 提示。
 * 宽度填满 .script-panel-body，与其他板块（首页各卡片、notes 提示区）保持一致；
 * 不要单独设固定宽度或 maxWidth，否则面板会被容器撑宽时它仍停在窄宽度上。
 */
const createFeedback = () =>
	h('div', { style: { width: '100%', fontSize: '12px', lineHeight: '1.6' } }, [
		h('div', {}, '遇到问题或有建议？欢迎到 GitHub 或 GitCode 提 Issue。'),
		issueButtons(),
		h('div', { className: 'secondary', style: { marginTop: '6px' } }, '附上平台、现象与「日志」报错能更快定位。')
	]);

const createGuide = () => {
	const showProjectDetails = (project: Project) => {
		$modal.simple({
			title: project.name,
			width: 800,
			content: h('div', [
				h('div', [
					'运行域名：',
					...(project.domains || []).map((d) =>
						h(
							'a',
							{ href: d.startsWith('http') ? d : 'https://' + d, target: '_blank', style: { margin: '0px 4px' } },
							d
						)
					)
				]),
				h('div', '脚本列表：'),
				h(
					'ul',
					Object.keys(project.scripts)
						.sort((a, b) => (project.scripts[b].hideInPanel ? -1 : 1))
						.map((key) => {
							const script = project.scripts[key];
							return h(
								'li',
								[
									h('b', script.name),
									$ui.notes([
										h('span', ['操作面板：', script.hideInPanel ? '隐藏' : '显示']),

										[
											'运行页面：',
											h(
												'ul',
												script.matches
													.map((m) => (Array.isArray(m) ? m : (['无描述', m] as [string, string | RegExp])))
													.map((i) =>
														h('li', [
															i[0],
															'：',
															i[1] instanceof RegExp ? i[1].toString().replace(/\\/g, '').slice(1, -1) : h('span', i[1])
														])
													)
											)
										]
									])
								],
								(li) => {
									li.style.marginBottom = '12px';
								}
							);
						}),
					(ul) => {
						ul.style.padding = '12px 24px';
						ul.style.border = '1px solid #e1e1e1';
						ul.style.borderRadius = '4px';
						ul.style.maxHeight = '400px';
						ul.style.overflow = 'auto';
						ul.style.paddingLeft = '42px';
					}
				)
			])
		});
	};

	const cardStyle: Partial<CSSStyleDeclaration> = {
		border: '1px solid #eee',
		borderRadius: '4px',
		padding: '8px',
		paddingTop: '4px'
	};

	/** 首页底部的官网 / 仓库入口，沿用面板里次级按钮的描边样式 */
	const linkChip = (label: string, url: string) =>
		h(
			'a',
			{
				href: url,
				target: '_blank',
				rel: 'noopener noreferrer',
				className: 'base-style-button-secondary',
				style: {
					margin: '4px',
					padding: '2px 8px',
					fontSize: '12px',
					lineHeight: '18px',
					textDecoration: 'none',
					display: 'inline-block'
				}
			},
			label
		);

	const aboutCard = h('div', { style: { ...cardStyle, marginTop: '8px' } }, [
		h('div', { style: { marginBottom: '4px', fontWeight: 'bold' } }, [
			'官网与源码仓库：',
			h(
				'span',
				{ className: 'secondary', style: { fontWeight: 'normal' } },
				'（桌面端下载、更新日志、问题反馈与平台适配建议）'
			)
		]),
		h('div', [
			linkChip('官方网站', OFFICIAL_SITE),
			linkChip('GitHub 仓库', GITHUB_REPO),
			linkChip('GitCode 镜像', GITCODE_REPO)
		])
	]);

	/**
	 * 首页的问题反馈入口：标题 / 说明 / 按钮各占一行。
	 * 按钮行单独成块且与文字分离，避免 inline-block 跟标题挤在一行后折行。
	 * 不设宽度，block 元素会跟平台卡片、aboutCard 一起自动填满 .user-guide。
	 */
	const feedbackCard = h('div', { style: { ...cardStyle, marginTop: '8px' } }, [
		h('div', { style: { marginBottom: '4px', fontWeight: 'bold' } }, '问题反馈'),
		h(
			'div',
			{ className: 'secondary', style: { fontSize: '12px', lineHeight: '1.6' } },
			'脚本不生效、漏题？欢迎到 GitHub 或 GitCode 提 Issue。'
		),
		issueButtons()
	]);

	const aiCfg = CommonProject.scripts.aiSettings.cfg;
	const aiConfigured = !!(aiCfg.aiEndpoint && aiCfg.aiApiKey && aiCfg.aiModel);
	/**
	 * 已经配了普通题库（非 AI）就不用再催「AI 尚未配置」：
	 * 普通题库本身就能答题，AI 只是可选的增强，继续显示引导卡片纯属噪音。
	 * 注意排除「AI答题」这条自动生成的包装，它存在说明走的就是 AI 配置本身。
	 */
	const bankCfg = CommonProject.scripts.settings.cfg;
	const enabledBanks = (bankCfg.answererWrappers || []).filter(
		(w) => w.name !== 'AI答题' && !(bankCfg.disabledAnswererWrapperNames || []).includes(w.name)
	);
	const aiGuideCard =
		!aiConfigured && enabledBanks.length === 0
			? h(
					'div',
					{
						style: {
							...cardStyle,
							marginBottom: '12px',
							background: 'linear-gradient(135deg, #f5f7fa, #eef4ff)',
							border: '1px solid rgba(0, 122, 255, 0.2)'
						}
					},
					[
						h(
							'div',
							{ style: { marginBottom: '6px', fontWeight: '600', fontSize: '14px', color: '#007aff' } },
							'AI 答题尚未配置'
						),
						h('div', { style: { color: '#6e6e73', fontSize: '12px', lineHeight: '1.6', marginBottom: '10px' } }, [
							'配置 AI API 后，插件将自动调用大模型完成答题。请按以下步骤操作：'
						]),
						h(
							'ol',
							{
								style: {
									color: '#1d1d1f',
									fontSize: '12px',
									lineHeight: '1.8',
									paddingLeft: '20px',
									margin: '0 0 12px'
								}
							},
							[
								h('li', [
									'前往 ',
									h('b', 'DeepSeek'),
									'（platform.deepseek.com）或 ',
									h('b', '硅基流动'),
									'（cloud.siliconflow.cn）等 API 提供商网站注册账号，创建 API Key'
								]),
								h('li', '点击下方按钮进入「AI 答题配置」面板'),
								h('li', '填写 API 地址（如 https://api.deepseek.com）'),
								h('li', '填写 API Key（如 sk-...）'),
								h('li', '填写模型名称（如 deepseek-flash）'),
								h('li', '点击「启用」按钮，刷新网页后生效')
							]
						),
						(() => {
							const btn = h('button', { className: 'base-style-button' }, '前往配置 AI 答题');
							btn.onclick = () => CommonProject.scripts.render.methods.pin(CommonProject.scripts.aiSettings);
							return btn;
						})()
					]
			  )
			: null;

	return h('div', { className: 'user-guide' }, [
		...(aiGuideCard ? [aiGuideCard] : []),
		h('div', { style: cardStyle }, [
			h('div', { style: { marginBottom: '4px', fontWeight: 'bold' } }, [
				'兼容的网课平台：',
				h('span', { className: 'secondary', style: { fontWeight: 'normal' } }, '（未适配的平台将无法运行，请等待适配）')
			]),

			h('div', [
				...[CXProject, ZHSProject, ZJYProject, IcveMoocProject, ICourseProject, YKTProject].map((project) => {
					const btn = h('button', { className: 'base-style-button-secondary', style: { margin: '4px' } }, [
						project.name
					]);
					btn.onclick = () => {
						showProjectDetails(project);
					};
					return btn;
				})
			])
		]),
		aboutCard,
		feedbackCard
	]);
};

function createSearchResultAlertElement(result: SimplifyWorkResult) {
	let info: HTMLElement | null = null;
	let err = result.error || result.searchInfos.find((i) => i.error)?.error;
	if (result.requested === false && result.resolved === false) {
		info = h('div', { className: 'result-info unresolved' }, '等待搜索中... ');
	} else if (err) {
		if (err?.includes('is not valid JSON')) {
			err = '题库返回数据错误';
		} else if (err?.includes('题库连接失败')) {
			err = '题库连接失败';
		}
		info = h('div', { className: 'result-info error' }, '' + err);
	} else if (result.searchInfos.length === 0) {
		info = h('div', { className: 'result-info no-answer' }, '题库没搜索到答案');
	} else {
		info = result.finish
			? null
			: result.resolved === false
			? h('div', { className: 'result-info unresolved' }, '等待顺序答题中... ')
			: h('div', { className: 'result-info error' }, '此题未完成, 可能是没有匹配的选项。');
	}

	return h('div', { className: 'alert-info-wrapper' }, [info ?? h('div')]);
}
