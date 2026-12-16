import { $, $elements, Project, Script, $message, $modal, h, cors, $ui } from 'easy-us';
import {
	HonghuWorker,
	StringUtils,
	createDefaultQuestionResolver,
	defaultAnswerWrapperHandler,
	resolveJudgement,
	AnswererWrapper,
	WorkResult
} from '@honghu/core';
import { trustedDispatch, OrigEvent } from '../utils/safe-click';
import { $msg, playMedia, CommonWorkOptions } from '../utils';
import { restudy, volume, workNotes } from '../utils/configs';
import { waitForElement } from '../utils/study';
import {
	commonWork,
	dynamicWorkTips,
	removeRedundantWords,
	simplifyWorkResult,
	simplifyWorkResultItem,
	updateDynamicResult
} from '../utils/work';
import { FontDecryptor, findFontUrls, listFontFaces, watchElements } from '../utils/font-decrypt';
import type { WatchController } from '../utils/font-decrypt';
import { CommonProject } from './common';
import { $console, BackgroundProject } from './background';

/**
 * 雨课堂作业/考试字体解密用的参考特征表（FRB2 位打包格式，wght 250 字重特征）。
 * 与平台加密方式无关，无需随平台改字体而更新。
 */
const YKT_EXAM_REF_TABLE_URL = 'https://cdn.ocsjs.com/resources/font/font_ref_yuketang.bin';

/** 雨课堂内嵌答题任务点类型：作业（iframe-exercise）/ 自测（iframe-self-test） */
type YktTaskType = 'work' | 'selfTest';

const state = {
	study: {
		currentMedia: undefined as HTMLMediaElement | undefined,
		is_ai_watch_mode: false
	}
};

type Leaf = {
	id: number;
	chapter_id: number;
	name: string;
	/**
	 * 0-普通章节
	 * 4-讨论
	 * 5-期末考试
	 * 6-作业
	 * 8-PPT
	 */
	leaf_type: 0 | 5;
	leaf_list?: Leaf[];
};
type ChapterList = {
	fold: boolean;
	id: number;
	name: string;
	section_leaf_list: Leaf[];
};

const changeCurrentLeafJobName = cors.defineTopFunction((name) => {
	$elements.currentScriptPanel?.body.replaceChildren(
		h('div', { className: 'card', style: { marginTop: '12px' } }, ['当前正在学习：' + name])
	);
});

function qs(root: ParentNode, selector: string): HTMLElement | null {
	return root.querySelector<HTMLElement>(selector);
}

function qsa(root: ParentNode, selector: string): HTMLElement[] {
	return Array.from(root.querySelectorAll<HTMLElement>(selector));
}

function dispatchYktInput(el: HTMLElement) {
	const win = el.ownerDocument?.defaultView ?? window;
	try {
		const EventCtor = (win as any).Event || Event;
		el.dispatchEvent(new EventCtor('input', { bubbles: true, composed: true }));
	} catch {
		el.dispatchEvent(new Event('input', { bubbles: true }));
	}
}

export const YKTProject = Project.create({
	name: '雨课堂',
	domains: [
		'yuketang.cn',
		// 雨课堂考试域名
		'xuetangx.com',
		'gdufemooc.cn'
	],
	scripts: {
		guide: new Script({
			name: '使用提示',
			matches: [
				['雨课堂课程列表', '/v2/web/index'],
				['学习内容界面', '/v2/web/studentLog'],
				['长江雨课堂手机版主页', '/m/v2/course/normalcourse/logs'],
				['课堂界面', '/v2/web/student-lesson-report']
			],
			namespace: 'yuketang.study.guide',
			configs: {
				notes: {
					defaultValue: '请点击课程里面任意章节，进入学习。'
				}
			},
			oncomplete(...args) {
				// 手机版，点击视频自动检测并跳转电脑版学习
				if (location.href.includes('/m/v2/course/normalcourse/logs')) {
					$message.info('请点击任意视频，进行自动学习。');
				}
				if (location.href.includes('/v2/web/student-lesson-report')) {
					$message.info('课堂任务不支持学习，请切换到视频、作业等任务。');
				}
			}
		}),
		global: new Script({
			name: '全局脚本',
			matches: [['全部界面', /.*/]],
			hideInPanel: true,
			onstart(...args) {
				// 雨课堂反混淆，雨课堂修改了 attachShadow 方法
				// 这里重写removeChild方法，防止删除wrapper元素
				const _removeChild = Element.prototype.removeChild;
				Element.prototype.removeChild = function (e) {
					if (e.nodeName === 'DIV') {
						if ($elements.wrapper && e === ($elements.wrapper as Node)) {
							($elements.wrapper as HTMLElement).removeAttribute('style');
							return e;
						}
					}
					_removeChild.call(this, e);
					return e;
				};
			}
		}),
		upsupportNote: new Script({
			name: '不支持提示',
			matches: [['课堂界面', '/v2/web/student-lesson-report']],
			hideInPanel: true,
			oncomplete() {}
		}),
		ppt: new Script({
			name: '📚 PPT自动阅读',
			matches: [['PPT界面', /v2\/web\/studentCards\/.*\/ppt/]],
			hideInPanel: true,
			async oncomplete() {
				$message.info('正在学习PPT中，请耐心等待...');
				for (const item of qsa(document, '.swiper-container .container').filter((el) => !!el.querySelector('.noRead'))) {
					await $.sleep(1000);
					item.click();
				}
				$message.info({ content: 'PPT阅读完毕，请手动切换到下一个任务', duration: 0 });
			}
		}),
		v2_study: new Script({
			name: '课程学习',
			matches: [
				['课程学习界面', '/v2/web/studentLog'],
				['课程列表', /pro\/lms\/.*\/.*\/studycontent/],
				['视频界面', 'v2/web/xcloud/video-student'],
				['视频讨论界面', /v2\/web\/lms\/.*\/forum/]
			],
			namespace: 'yuketang.study.v2',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'请点击任意小节，脚本会自动运行，并自动下一节。',
						'修改音量、倍速后请刷新页面使设置生效。',
						'手动搜题可使用官方题库的在线搜题功能： tk.enncy.cn '
					]).outerHTML
				},
				currentLeafIndex: {
					defaultValue: -1
				},
				currentStudyUrl: {
					defaultValue: ''
				},
				goNext: {
					defaultValue: false
				},
				auto: {
					label: '自动学习',
					attrs: { type: 'checkbox', title: '自动寻找未完成章节、或者自动下一节学习' },
					defaultValue: false
				},
				restudy: restudy,
				volume: volume,
				playbackRate: {
					label: '视频倍速',
					tag: 'select',
					defaultValue: 1,
					options: [
						['1', '1 x'],
						['1.25', '1.25 x'],
						['1.5', '1.5 x'],
						['2', '2.0 x']
					]
				},
				discussMode: {
					label: '讨论任务模式',
					tag: 'select',
					defaultValue: 'random' as 'random' | 'first' | 'none',
					options: [
						['random', '随机评论'],
						['first', '截取第一条评论'],
						['none', '不进行评论']
					]
				}
			},
			onhistorychange(type, ...args) {
				if (type === 'push') {
					this.oncomplete?.();
				}
			},
			async oncomplete() {
				CommonProject.scripts.render.methods.pin(this);

				if (document.location.pathname.includes('/v2/web/studentLog')) {
					const tab = await waitForElement('#tab-content');
					tab?.click();
					return;
				}

				if (document.location.pathname.includes('v2/web/xcloud/video-student')) {
					try {
						await waitForElement(
							[
								// 正常视频
								'#video-box',
								// AI学伴视频（会生成一个数字人物口型解说在视频旁）
								'.digital-human-video-element-selector'
							].join(',')
						);
						await $.sleep(2000);
						await v2_watch({
							volume: this.cfg.volume,
							playbackRate: this.cfg.playbackRate
						});
						this.cfg.goNext = true;
						$message.info('视频学习完成，即将自动进入下一节');
						setTimeout(() => {
							location.href = this.cfg.currentStudyUrl;
						}, 3000);
					} catch (e) {
						$msg.error({ content: String(e), duration: 0 });
					}
					return;
				}

				if (/v2\/web\/lms\/.*\/forum/.test(document.location.pathname)) {
					const new_discuss_list = await waitForElement('.new_discuss_list');
					const textarea = (await waitForElement('textarea.el-textarea__inner')) as HTMLTextAreaElement;
					if (!new_discuss_list || !textarea) {
						$message.error('讨论区元素加载失败，请刷新界面重试。');
						return;
					}

					const discusses = Array.from(new_discuss_list.querySelectorAll('.cont_detail'))
						.map((el) => el.textContent || '')
						.filter((text) => text.trim() !== '');

					console.log(discusses);

					if (this.cfg.discussMode === 'random') {
						const random_discuss = discusses[Math.floor(Math.random() * discusses.length)];
						textarea.value = random_discuss;
					} else if (this.cfg.discussMode === 'first') {
						textarea.value = discusses[0] || '';
					} else {
						$message.info('已设置为不进行评论，跳过评论步骤。');
						return;
					}

					// 触发输入事件
					trustedDispatch(textarea, new OrigEvent('input', { bubbles: true, composed: true }));

					const submit_btn = await waitForElement('button.submitComment');
					submit_btn?.click();
					this.cfg.goNext = true;
					$message.success('评论提交成功，即将自动进入下一节');
					setTimeout(() => {
						location.href = this.cfg.currentStudyUrl;
					}, 3000);
					return;
				}

				const chapterListEl = await waitForElement('.chapter-list');
				if (!chapterListEl) {
					return;
				}
				await $.sleep(2000);

				const vue_data = document.querySelector<any>('.study-content__container').__vue__;
				const chapter_list: ChapterList[] = JSON.parse(JSON.stringify(vue_data.chapter_list || []));
				const leaf_schedules: Record<string, number> = vue_data.leaf_schedules || [];

				const leaf_list: Leaf[] = [];

				// 扁平化章节列表
				while (chapter_list.length > 0) {
					const chapter = chapter_list.shift();
					if (!chapter) break;
					while (chapter.section_leaf_list.length > 0) {
						const leaf = chapter.section_leaf_list.shift();
						if (!leaf) break;

						if (leaf.leaf_list) {
							leaf_list.push(...leaf.leaf_list);
						} else {
							leaf_list.push(leaf);
						}
					}
				}

				const getJobName = (leaf: HTMLElement) => leaf.querySelector('.leaf-title')?.textContent || '未知章节';

				const leafs = Array.from(document.querySelectorAll<HTMLElement>('.leaf-detail'));
				for (let index = 0; index < leafs.length; index++) {
					const leaf = leafs[index];
					leaf.addEventListener('click', () => {
						this.cfg.goNext = false;
						this.cfg.currentLeafIndex = index;
						this.cfg.currentStudyUrl = top?.document.location.href || '';
						const name = getJobName(leaf);
						changeCurrentLeafJobName(name);
						$console.log('正在学习：' + name);
					});
				}

				// 定位到当前小节
				const currentLeaf = leafs[this.cfg.currentLeafIndex];
				if (currentLeaf) {
					currentLeaf.scrollIntoView({ behavior: 'smooth', block: 'center' });
					changeCurrentLeafJobName(getJobName(currentLeaf));
				}

				const isLeafFinished = (leaf_index: number) => {
					const leaf_id = leaf_list[leaf_index]?.id;
					if (!leaf_id) return false;
					const schedule = leaf_schedules[leaf_id];
					return schedule === 1;
				};

				const getNext = () => {
					let index = this.cfg.currentLeafIndex;
					while (index + 1 < leafs.length) {
						index++;
						if (
							['shipin', 'taolun1'].some((name) => leafs[index]?.querySelector(`.iconfont.icon--${name}`)) &&
							!isLeafFinished(index)
						) {
							break;
						}
					}
					return leafs[index];
				};

				if (this.cfg.auto) {
					const next = getNext();
					if (!next) {
						return $modal.alert({
							content: '检测到当前课程全部完成，如果还有未完成的视频请刷新重试，或者打开复习模式。'
						});
					}
					if (this.cfg.goNext) {
						const timeout = setTimeout(() => {
							next.click();
							modal?.remove();
						}, 5000);
						const modal = $modal.confirm({
							content: '5秒后即将自动继续学习：' + getJobName(next),
							cancelButtonText: '取消自动学习',
							duration: 5,
							onCancel() {
								clearTimeout(timeout);
								$message.warn({ content: '已取消自动进入下一节，后续请手动操作进入。', duration: 0 });
							}
						});
					}
				}
			}
		}),
		/**
		 * 新版课程学习（ai-workspace / lms-graph）
		 */
		ai: new Script({
			name: '🖥️ 课程学习',
			matches: [
				['AI学伴课程界面', '/ai-workspace/lms-graph'],
				['AI学伴课程界面手机版', '/ai-workspace/lms-graph-mobile']
			],
			namespace: 'yuketang.study.ai',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'请点击任意小节，脚本会自动运行，并自动下一节。',
						'课件/PPT 等任务请手动进入触发自动阅读',
						['遇到作业任务点时可自动搜题作答', '（需在 通用-全局设置 中配置题库或 AI 答题）。']
					]).outerHTML
				},
				restudy: restudy,
				problemWork: {
					label: '作业答题',
					attrs: { type: 'checkbox', title: '遇到作业任务点时自动搜题作答并按设置提交（需配置题库）' },
					defaultValue: true
				},
				selfTestWork: {
					label: '自测答题',
					attrs: { type: 'checkbox', title: '自测一般无需答题，不计入课程学习中，可按需开启。' },
					defaultValue: true
				},
				discussMode: {
					label: '讨论任务模式',
					tag: 'select',
					defaultValue: 'random' as 'random' | 'first' | 'none',
					options: [
						['random', '随机采用他人评论'],
						['first', '采用第一条评论'],
						['none', '不评论']
					]
				},
				reloadWhenError: {
					label: '黑屏自动刷新',
					attrs: { title: '视频黑屏或者检测不到视频时自动刷新页面', type: 'checkbox' },
					defaultValue: true
				},
				volume: volume,
				playbackRate: {
					label: '视频倍速',
					tag: 'select',
					defaultValue: 1,
					options: [
						['1', '1 x'],
						['1.25', '1.25 x'],
						['1.5', '1.5 x'],
						['2.0', '2.0 x']
					]
				}
			},
			async oncomplete() {
				if (location.href.includes('ai-workspace/lms-graph-mobile')) {
					$message.warn('即将切换到电脑版AI课程...');
					await $.sleep(3000);
					location.href = location.href.replace('lms-graph-mobile', 'lms-graph');
					return;
				}

				await $.sleep(1000);
				CommonProject.scripts.render.methods.pin(this);

				// 监听音量
				this.onConfigChange('volume', (val) => {
					if (state.study.is_ai_watch_mode) {
						if (state.study.currentMedia) state.study.currentMedia.volume = val;
					} else {
						$message.info('音量设置已修改，刷新页面后生效');
					}
				});

				// 监听速度
				this.onConfigChange('playbackRate', (val) => {
					if (state.study.is_ai_watch_mode) {
						if (state.study.currentMedia) state.study.currentMedia.playbackRate = Number(val);
					} else {
						$message.info('倍速设置已修改，刷新页面后生效');
					}
				});

				this.onConfigChange('selfTestWork', (val) => {
					if (val) {
						$modal.alert({ content: '提示：目前自测任务一般不需要答题，不计入课程成绩中。', duration: 5 });
					}
				});

				const getJobs = () => qsa(document, 'div.leaf-item');
				const getJobName = () =>
					document.querySelector('.leaf-item.is-active .leaf-item-title')?.textContent || '未知任务点';
				const getJobTag = (el: HTMLElement) => (el.querySelector('.leaf-item-tag')?.textContent || '').trim();

				const getNextJob = () => {
					const jobs = getJobs();
					const active_index = jobs.findIndex((job) => job.classList.contains('is-active'));
					return jobs.find((job, i) => {
						const tag_text = getJobTag(job);
						const support = ['视频', '作业', '讨论', '图文', '自测'].includes(tag_text.trim());
						const finished = job.querySelector('[class*=yuanquangou]');
						return i > active_index && support && (this.cfg.restudy || !finished);
					});
				};

				try {
					$msg.info('等待任务加载中...');
					const detail = await waitForElement('.detail-container', { timeout_seconds: 10 });
					if (!detail) {
						$message.error('元素加载失败，请刷新界面重试。');
						return;
					}
					await $.sleep(3000);
				} catch (e) {
					$message.error('元素加载失败，请刷新界面重试。' + e);
					return;
				}

				// 展开章节，确保所有任务点都被展开
				const max_level = 5;
				for (let i = 0; i < max_level; i++) {
					document
						.querySelectorAll<HTMLElement>(
							'.expand-icon:not(.is-expanded, .icon-jiantoudan-xiangshang)'
						)
						.forEach((el) => el.click());
					await $.sleep(500);
				}

				// 作业/自测任务点共用：题目在 iframe 内（与主页面同源，可通过 contentDocument 访问）
				const runIframeWork = async (iframe: HTMLIFrameElement, taskType: YktTaskType) => {
					if (!iframe.contentDocument) {
						$msg.warn('任务点 iframe 无法访问（可能跨域），跳过自动答题。');
						return;
					}
					$message.info('等待题目页面加载...');
						const questionRoot = await waitForElement(
							() =>
								iframe.contentDocument
									? qs(iframe.contentDocument, selectors[taskType].questionContainer) ?? undefined
									: undefined,
							{ timeout_seconds: 20, check_period_ms: 200 }
						);
					if (!questionRoot) {
						$msg.warn('题目页面加载超时，跳过自动答题。');
						return;
					}
					// 题库检查/开始倒计时/控制面板由 commonWork 统一处理
					await new Promise<void>((resolve) => {
						commonWork(this, {
							workerProvider: (opts) => {
								return createYktEmbeddedWorkLoop(opts, iframe.contentDocument!, () => resolve(), taskType);
							}
						});
					});
					$message.success('答题完成。');
				};

				const study = async (): Promise<void> => {
					try {
						const wait_cfg = { timeout_seconds: 10 };
						let article: HTMLElement | undefined;
						let video: HTMLElement | undefined;
						let forum: HTMLElement | undefined;
						let exerciseIframe: HTMLIFrameElement | undefined;
						let selfTestIframe: HTMLIFrameElement | undefined;
						await Promise.race([
							waitForElement('.detail-container .lms-graph-article', wait_cfg).then(
								(j) => (article = j ?? undefined)
							),
							waitForElement('.detail-container video', wait_cfg).then(
								(j) => (video = j ?? undefined)
							),
							waitForElement('.detail-container .lms-graph-forum', wait_cfg).then(
								(j) => (forum = j ?? undefined)
							),
							// 作业任务点（iframe-exercise）
							waitForElement('.detail-container iframe#iframeExerciseId', wait_cfg).then(
								(j) => (exerciseIframe = (j ?? undefined) as HTMLIFrameElement | undefined)
							),
							// 自测任务点（iframe-self-test）
							waitForElement('.detail-container iframe#iframeSelfTestId', wait_cfg).then(
								(j) => (selfTestIframe = (j ?? undefined) as HTMLIFrameElement | undefined)
							)
						]).catch(() => undefined);

						if (article) {
							// 图文无需学习
							$msg.info(getJobName() + ' 图文已完成，即将跳过');
							await $.sleep(3000);
						} else if (video) {
							$msg.info('即将开始视频学习：' + getJobName());
							// AI数字人视频（自动阅读）
							if (document.querySelector('.digital-human-video-element-selector')) {
								await ai_watch({
									volume: this.cfg.volume,
									playbackRate: this.cfg.playbackRate
								});
							} else {
								await watch({
									volume: this.cfg.volume,
									playbackRate: this.cfg.playbackRate
								});
							}
							await $.sleep(3000);
						} else if (forum) {
							$msg.info('即将开始自动讨论：' + getJobName());
							await autoCommentYktForum(forum, this.cfg.discussMode);
							$msg.success('自动讨论完成');
							await $.sleep(3000);
						} else if (exerciseIframe) {
							// 作业任务点：题目在 iframe（#iframeExerciseId -> /v2/web/iframe-exercise）内
							if (this.cfg.problemWork) {
								$msg.info('即将开始作业答题：' + getJobName());
								await runIframeWork(exerciseIframe, 'work');
							} else {
								$msg.info('作业自动答题已关闭，即将跳过');
							}
							await $.sleep(3000);
						} else if (selfTestIframe) {
							// 自测任务点：题目在 iframe（#iframeSelfTestId -> /v2/web/iframe-self-test）内
							if (this.cfg.selfTestWork) {
								$msg.info('即将开始自测答题：' + getJobName());
								await runIframeWork(selfTestIframe, 'selfTest');
							} else {
								$msg.info('自测自动答题已关闭，即将跳过');
							}
							await $.sleep(3000);
						}
					} catch (e) {
						$msg.error(`当前任务点无法完成，即将跳转下一节（${String(e)}）`);
					}
					const next = getNextJob();
					if (!next) {
						$modal.alert({
							content:
								'检测到当前视频全部播放完毕，如果还有未完成的视频请刷新重试，或者打开复习模式。'
						});
						return;
					}
					next.click();
					await $.sleep(200);
					next.scrollIntoView({ behavior: 'smooth', block: 'center' });
					await $.sleep(3000);
					study();
				};
				study();
			}
		}),
		exam: new Script({
			name: '自动考试',
			matches: [
				['考试界面', 'examination.xuetangx.com/exam/'],
				['长江雨课堂考试界面', 'changjiang-exam.yuketang.cn/exam']
			],
			namespace: 'yuketang.study.exam',
			configs: {
				notes: workNotes
			},
			async onhistorychanged(type) {
				if (type !== 'pushed') return;
				await waitForElement(selectors.exam.question);
				try {
					await ensureYktFontDecrypt(document);
				} catch (err) {
					$console.error('字体解密初始化失败：', String(err));
				}
				commonWork(this, {
					workerProvider: (opts) => examination(opts)
				});
			},
			async oncomplete() {
				await this.onhistorychanged?.('pushed');
			}
		}),
		'font-decrypt': new Script({
			name: '字体解密',
			matches: [
				['AI伴学自测界面', '/v2/web/iframe-self-test'],
				['V2学习内容-作业界面', '/v2/web/cloud/student/exercise'],
				['作业任务点', '/v2/web/iframe-exercise'],
				['考试界面', 'examination.xuetangx.com/exam/'],
				['长江雨课堂考试界面', 'changjiang-exam.yuketang.cn/exam']
			],
			async oncomplete() {
				try {
					await ensureYktFontDecrypt(document);
					await decryptYktNow(document);
				} catch (err) {
					$console.error('[font-decrypt] 初始化失败：', String(err));
				}
			}
		})
	}
});

/**
 * AI学伴讨论任务点自动评论。
 */
async function autoCommentYktForum(forum: HTMLElement, discussMode: 'random' | 'first' | 'none') {
	const speakStatus = forum.querySelector('.learning-space-control-unit .control-right .f12')?.textContent?.trim();
	if (speakStatus?.includes('已发言')) {
		$message.info('当前讨论已发言，跳过评论步骤。');
		return;
	}

	if (discussMode === 'none') {
		$message.info('已设置为不进行评论，跳过评论步骤。');
		return;
	}

	const textarea = (await waitForElement(
		() => forum.querySelector<HTMLTextAreaElement>('.forum-publish textarea.el-textarea__inner') ?? undefined,
		{ timeout_seconds: 20, check_period_ms: 500 }
	)) as HTMLTextAreaElement | null | undefined;
	if (!textarea) {
		throw new Error('讨论区输入框加载超时。');
	}

	const discusses = Array.from(forum.querySelectorAll('.forum-content .forum-item .comment-text'))
		.map((el) => (el.textContent || '').trim())
		.filter(Boolean);

	if (discusses.length === 0) {
		throw new Error('讨论区暂无评论可参考，无法自动评论。');
	}

	const content = discussMode === 'first' ? discusses[0] : discusses[Math.floor(Math.random() * discusses.length)];

	textarea.value = content;
	textarea.dispatchEvent(new Event('input', { bubbles: true }));

	const send_btn = await waitForElement(
		() => forum.querySelector<HTMLElement>('.prompt-send-btn:not(.disabled)') ?? undefined,
		{ timeout_seconds: 10, check_period_ms: 500 }
	);
	if (!send_btn) {
		throw new Error('讨论区发送按钮未解除禁用，评论提交失败。');
	}
	send_btn.click();
	await $.sleep(1000);
}

/**
 * 雨课堂作业/自测/考试页面选择器汇总。
 */
const selectors = {
	/** 字体解密相关 */
	font: {
		encrypted: '.xuetangx-com-encrypted-font',
		decrypting: '.xuetangx-com-font-decrypting',
		decrypted: '.xuetangx-com-font-decrypted',
		decryptFailed: '.xuetangx-com-font-decrypt-failed'
	},
	/** 作业任务点（iframe-exercise） */
	work: {
		navItem: '.problems-aside .subject-item.J_order',
		navOrderAttr: 'data-order',
		questionContainer: '.container-problem .subject-item',
		body: '.container-problem .problem-body',
		submitButton:
			'.problem-fixedbar button.el-button--primary, .problem-box .student-problem-footer__action .rain-btn.student-action-button',
		statusIcon: '.icon-status',
		statusText: '.text-status'
	},
	/** 自测任务点（iframe-self-test） */
	selfTest: {
		navItem: '.exam-aside .subject-item',
		navOrderAttr: 'examasideclosesubjectitem',
		questionContainer: '.container-problem .subject-item',
		body: '.container-problem .problem-body',
		submitButton: '.problem-fixedbar button.el-button--primary',
		statusIcon: '.dot.dot-success, .dot.dot-danger',
		statusText: '.text-status'
	},
	/** 题目通用元素（作业/自测一致） */
	question: {
		type: '.item-type',
		titleBody: '.problem-body',
		titleBodyFallback: '.item-body > div',
		optionLabel: 'ul[class*="list-unstyled"] li label',
		optionText: '.radioText, .checkboxText',
		checkedClass: 'is-checked',
		checkIcon: '.el-icon-check',
		blank: 'input.blank-item-dynamic, input[placeholder="输入答案"]',
		ueditor: 'iframe[id^="ueditor_"]',
		textarea: 'textarea'
	},
	/** 考试页（整卷渲染） */
	exam: {
		question: '.exam-main--content .subject-item',
		title: ['h3', 'h4', 'h5', 'h6'].map((h) => `${h}.clearfix.exam-font`).join(','),
		option: 'ul.list-unstyled li, ul.list-inline.list-unstyled-radio li, ul.list-unstyled.list-unstyled-checkbox li'
	},
	/** 平台风控验证码 */
	captcha: '#homework-automation-risk-challenge',
	/** 作业确认弹窗（切题未保存提示） */
	confirmDialog: '.homework-problem-change-guard-dialog,.homework-problem-batch-submit-dialog'
} as const;

/** 取题号序号：按任务类型读对应属性 */
function getYktNavOrder(el: HTMLElement, taskType: YktTaskType): string {
	return el.getAttribute(selectors[taskType].navOrderAttr) ?? '';
}

/** 各字体解密器实例（以字体源 URL 为 key，SPA 切换新字体文件时重新创建） */
const fontDecryptors = new Map<string, FontDecryptor>();
/** 页面动态内容监听器 */
let fontWatchController: WatchController | undefined;
/** 当前文档的解密处理器 */
let activeDecryptHandler: ((els: HTMLElement[]) => Promise<void>) | undefined;
/** 解密调用串行队列 */
let decryptChain: Promise<void> = Promise.resolve();
let fontDecryptSetupPromise: Promise<void> | undefined;
/** 当前监听器绑定的 document（iframe 切换后 contentDocument 会变，需重新安装） */
let fontDecryptSetupDoc: Document | undefined;

/**
 * 雨课堂作业/考试界面加密字体动态解密。
 */
async function setupYuketangFontDecrypt(doc: Document = document) {
	fontWatchController?.stop();
	fontWatchController = undefined;
	const dec_msg = $message.info({ content: '字体解密中...', duration: 0 });

	const waitStart = Date.now();
	let noCipherStable = 0;
	while (!doc.querySelector(selectors.font.encrypted) && Date.now() - waitStart < 3000) {
		const bodyRendered = !!doc.querySelector(
			`${selectors.work.body}, ${selectors.selfTest.body}, .exam-body, .subject-item`
		);
		noCipherStable = bodyRendered ? noCipherStable + 1 : 0;
		if (noCipherStable >= 3) {
			$console.log('题目已渲染且未检测到加密文字，跳过初始解密等待。');
			break;
		}
		await $.sleep(200);
	}
	if (!doc.querySelector(selectors.font.encrypted)) {
		$console.log('暂未检测到加密文字，将持续监听页面变化。');
		dec_msg?.remove();
	}

	let firstDecrypt = true;
	const decryptEls = async (els: HTMLElement[]) => {
		els = els.filter((el) => el.classList.contains(selectors.font.encrypted.replace('.', '')));
		if (els.length === 0) {
			return;
		}
		for (const el of els) {
			el.classList.remove(selectors.font.encrypted.replace('.', ''));
			el.classList.add(selectors.font.decrypting.replace('.', ''));
		}

		const markFailed = (groupEls: HTMLElement[]) => {
			for (const el of groupEls) {
				el.classList.remove(selectors.font.decrypting.replace('.', ''));
				el.classList.add(selectors.font.decryptFailed.replace('.', ''));
			}
		};

		const findExamFontUrl = (): string | undefined => {
			const faces = listFontFaces(doc);
			const face = faces.find((f) => /exam|decrypt/i.test(f.family) || /exam_font|fe_font/.test(f.src));
			if (face) {
				return face.src;
			}
			return findFontUrls(doc).find((u) => /exam_font|fe_font/.test(u));
		};

		let examFontUrl = findExamFontUrl();
		const fontWaitStart = Date.now();
		while (!examFontUrl && Date.now() - fontWaitStart < 10_000) {
			await $.sleep(300);
			examFontUrl = findExamFontUrl();
		}
		if (!examFontUrl) {
			$console.warn(
				`[font-decrypt] 等待考试字体超时（@font-face=[${listFontFaces(doc)
					.map((f) => f.family)
					.join(', ')}], 字体文件=[${findFontUrls(doc).join(', ')}]），跳过解密。`
			);
			markFailed(els);
			return;
		}

		const resolveFontSource = (family: string) => {
			const faces = listFontFaces(doc);
			return faces.find((f) => family.includes(f.family) || f.family.includes(family))?.src ?? examFontUrl;
		};

		const groups = new Map<string, HTMLElement[]>();
		for (const el of els) {
			const view = el.ownerDocument.defaultView ?? window;
			const family = (view.getComputedStyle(el).fontFamily || '').split(',')[0].replace(/["']/g, '').trim();
			const group = groups.get(family) ?? [];
			group.push(el);
			groups.set(family, group);
		}
		for (const [family, groupEls] of groups) {
			const fontSource = resolveFontSource(family);
			if (!fontSource) {
				$console.warn(`[font-decrypt] 未找到字体 ${family} 对应的字体文件，跳过解密。`);
				markFailed(groupEls);
				continue;
			}
			try {
				let decryptor = fontDecryptors.get(fontSource);
				if (!decryptor) {
					decryptor = await FontDecryptor.create(fontSource, {
						refTableUrl: YKT_EXAM_REF_TABLE_URL,
						fontWeight: '250'
					});
					fontDecryptors.set(fontSource, decryptor);
				}
				await decryptor.decrypt(groupEls);
				for (const el of groupEls) {
					el.classList.remove(selectors.font.decrypting.replace('.', ''));
					el.classList.add(selectors.font.decrypted.replace('.', ''));
				}
				if (firstDecrypt) {
					firstDecrypt = false;
					if (dec_msg) dec_msg.textContent = '字体解密完成，切换题目时将自动解密新内容。';
				}
			} catch (err) {
				$console.error(`[font-decrypt] 字体 ${family} 解密失败：`, String(err));
				markFailed(groupEls);
			}
		}
		setTimeout(() => {
			dec_msg?.remove();
		}, 3000);
	};

	activeDecryptHandler = decryptEls;
	fontWatchController = watchElements(doc, selectors.font.encrypted, (found) => enqueueYktDecrypt(found));
	$console.log('字体动态解密已启动。');
}

function enqueueYktDecrypt(els: HTMLElement[]): Promise<void> {
	const run = decryptChain.then(() => activeDecryptHandler?.(els));
	decryptChain = run.then(
		() => undefined,
		() => undefined
	);
	return run;
}

/** 立即解密 doc 中所有当前密文元素并等待完成，答题程序读题前调用 */
async function decryptYktNow(doc: Document): Promise<void> {
	await ensureYktFontDecrypt(doc);
	const els = Array.from(doc.querySelectorAll<HTMLElement>(selectors.font.encrypted));
	if (els.length) {
		await enqueueYktDecrypt(els);
	}
	await decryptChain;
}

/** 确保字体动态解密已启动（按 document 幂等） */
function ensureYktFontDecrypt(doc: Document = document): Promise<void> {
	if (!fontDecryptSetupPromise || fontDecryptSetupDoc !== doc) {
		fontDecryptSetupDoc = doc;
		fontDecryptSetupPromise = setupYuketangFontDecrypt(doc).catch((err) => {
			fontDecryptSetupPromise = undefined;
			fontDecryptSetupDoc = undefined;
			throw err;
		});
	}
	return fontDecryptSetupPromise;
}

/** 从 .item-type 文本解析题型（如 "4.单选题(1分)"） */
function parseYktQuestionType(typeText: string): 'single' | 'multiple' | 'judgement' | 'completion' | undefined {
	if (typeText.includes('单选')) {
		return 'single';
	}
	if (typeText.includes('多选')) {
		return 'multiple';
	}
	if (typeText.includes('判断')) {
		return 'judgement';
	}
	if (
		typeText.includes('填空') ||
		typeText.includes('简答') ||
		typeText.includes('问答') ||
		typeText.includes('主观')
	) {
		return 'completion';
	}
	return undefined;
}

/** 当前激活题目的标识（题号+题型），用于检测切题与防死循环 */
function currentYktQuestionMarker(doc: Document, taskType: YktTaskType): string {
	return (
		doc
			.querySelector(`${selectors[taskType].questionContainer} ${selectors.question.type}`)
			?.textContent?.replace(/\s+/g, '') ?? ''
	);
}

/**
 * 提取文本与图片：用结构化遍历替代 innerText，图片地址既写入文本也收集到 images。
 */
function extractYktTextWithImages(root: HTMLElement): { text: string; images: string[] } {
	const images: string[] = [];
	const parts: string[] = [];
	const walk = (node: Node) => {
		if (node.nodeType === Node.TEXT_NODE) {
			parts.push((node.textContent || '').replace(/\s+/g, ' '));
			return;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) return;
		const el = node as HTMLElement;
		if (el.tagName === 'IMG') {
			const img = el as HTMLImageElement;
			const url = img.src || img.currentSrc || img.getAttribute('data-src') || '';
			if (url) {
				parts.push(` ${url} `);
				images.push(url);
			}
			return;
		}
		if (el.tagName === 'BR') {
			parts.push('\n');
			return;
		}
		let display = el.style?.display ?? '';
		try {
			const view = el.ownerDocument?.defaultView;
			if (view && el.isConnected) display = view.getComputedStyle(el).display;
		} catch {
			// 忽略
		}
		if (display === 'none') return;
		const block = /^(DIV|P|LI|UL|OL|H[1-6]|SECTION|ARTICLE|TABLE|TR|BLOCKQUOTE|PRE)$/.test(el.tagName);
		if (block) parts.push('\n');
		Array.from(el.childNodes).forEach(walk);
		if (block) parts.push('\n');
	};
	walk(root);
	const text = parts
		.join('')
		.replace(/[^\S\n]+/g, ' ')
		.replace(/ *\n */g, '\n')
		.replace(/\n{2,}/g, '\n')
		.trim();
	return { text, images };
}

/**
 * 克隆题目元素用于文本提取，并把新版公式图片（img.kfformula）还原为 LaTeX 文本。
 */
function cloneYktForTextExtract(el: HTMLElement): HTMLElement {
	const clone = el.cloneNode(true) as HTMLElement;
	for (const img of Array.from(clone.querySelectorAll('img.kfformula'))) {
		const latex =
			img.getAttribute('data-latex') || (img.getAttribute('data-slatex') || '').replace(/\\\\/g, '\\');
		img.replaceWith(latex.trim() ? ` $${latex}$ ` : ' [公式] ');
	}
	return clone;
}

/**
 * 提取题干文本与图片：横线填空题的答案输入框替换为 ____ 文本再提取。
 */
function extractYktTitle(el: HTMLElement): { text: string; images: string[] } {
	const clone = cloneYktForTextExtract(el);
	for (const input of Array.from(clone.querySelectorAll(selectors.question.blank))) {
		input.replaceWith('____');
	}
	return extractYktTextWithImages(clone);
}

/**
 * 判断题选项文本提取：
 * 优先读 input value（true/false），其次读选项可见文本（√/×/✓/✗/对/错 等），
 * 文本为空时再按内容区图标兜底，避免无文本的 √ 选项被提取成空串而无法匹配。
 */
function extractYktJudgementOptionText(option: HTMLElement): string {
	const input = option.querySelector('input') as HTMLInputElement | null;
	const value = (input?.value || input?.getAttribute('value') || '').trim().toLowerCase();
	if (value === 'true') return '对';
	if (value === 'false') return '错';
	const text = extractYktTextWithImages(cloneYktForTextExtract(option)).text.trim();
	if (text) return text;
	// 文本为空时读取选项/输入框上的辅助属性（部分图标选项把含义放在 aria-label/title 等）
	const attrs = [
		input?.getAttribute('aria-label'),
		input?.getAttribute('title'),
		option.getAttribute('aria-label'),
		option.getAttribute('title'),
		option.getAttribute('data-value'),
		option.querySelector('label')?.getAttribute('aria-label'),
		option.querySelector('label')?.getAttribute('title')
	]
		.filter(Boolean)
		.join(' ')
		.trim();
	if (attrs) {
		const normalized = attrs.toLowerCase();
		if (normalized === 'true' || normalized === '1') return '对';
		if (normalized === 'false' || normalized === '0') return '错';
		return attrs;
	}
	// 仅当选项内容区（.radioText/.checkboxText）自带勾叉图标时兜底，避免把考试页选中图标当成选项含义
	const contentEl = option.querySelector<HTMLElement>(selectors.question.optionText);
	if (contentEl) {
		const html = contentEl.innerHTML || '';
		if (/el-icon-check|icon-(?:dui|right|correct)/i.test(html)) return '对';
		if (/el-icon-close|icon-(?:cuo|wrong|error)/i.test(html)) return '错';
	}
	return '';
}

function yktAnswerImagesLimit(): number {
	try {
		const raw = Number((CommonProject.scripts.settings.cfg as any)?.answerImagesLimit);
		if (Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
	} catch {
		// 忽略
	}
	return 30;
}

type YktTextResult = { text: string; images: string[] };

/** 创建雨课堂通用搜题器（题库缓存 + 图片题多模态 + 占位符还原） */
function createYktAnswerer(options: {
	answererWrappers: AnswererWrapper[];
	period: number;
	titleTransform: (elements: any, ctx: any) => YktTextResult;
	optionsTransform?: (elements: any, ctx: any) => YktTextResult;
}) {
	return async (elements: any, ctx: any) => {
		const titleResult = options.titleTransform(elements, ctx);
		const title = titleResult.text;
		if (!title) {
			throw new Error('题目为空，请查看题目是否为空，或者忽略此题');
		}
		const optResult: YktTextResult = options.optionsTransform
			? options.optionsTransform(elements, ctx)
			: {
					text: (ctx.elements.options ?? [])
						.filter(Boolean)
						.map((o: HTMLElement) => o.innerText)
						.join('\n'),
					images: []
				};
		const images = Array.from(new Set([...(titleResult.images || []), ...(optResult.images || [])]));
		const search = async () => {
			await $.sleep((options.period ?? 3) * 1000);
			const searchInfos = await defaultAnswerWrapperHandler(options.answererWrappers, {
				type: ctx.type || 'unknown',
				title,
				options: optResult.text,
				images,
				imagesLimit: yktAnswerImagesLimit()
			});
			// 将 AI 答案中的 [图片N] / ［图片N］ 占位符还原为对应图片 URL，便于选项匹配
			if (images.length) {
				for (const info of searchInfos) {
					for (const res of info.results) {
						if (res.answer && /图片\d+/.test(res.answer)) {
							res.answer = res.answer.replace(
								/[\[［]图片(\d+)[\]］]/g,
								(m, n) => images[Number(n) - 1] ?? m
							);
						}
					}
				}
			}
			return searchInfos;
		};
		return await CommonProject.scripts.apps.methods.searchAnswerInCaches(title, search);
	};
}

/**
 * 填充主观题的 UEditor 富文本编辑器。
 */
function fillYktUEditor(iframe: HTMLIFrameElement, answer: string) {
	const html =
		'<p>' +
		answer
			.trim()
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/\n+/g, '</p><p>') +
		'</p>';
	const containerId = iframe.closest('[id^="ueditor-"]')?.id;
	const ue = (iframe.ownerDocument.defaultView as any)?.UE;
	if (containerId && ue) {
		try {
			const editor = ue.getEditor(containerId);
			editor.ready(() => editor.setContent(html));
			return;
		} catch (err) {
			$console.warn('[answer] UEditor API 填充失败，尝试直接写入：', String(err));
		}
	}
	const body = iframe.contentDocument?.body;
	if (body) {
		body.innerHTML = html;
		dispatchYktInput(body);
	}
}

/** 填充填空题 input / 简答题 textarea / 主观题 UEditor */
function fillYktCompletionInput(option: HTMLElement | undefined, answer: string) {
	if (!option) return;
	if (option.tagName === 'IFRAME') {
		fillYktUEditor(option as unknown as HTMLIFrameElement, answer);
		return;
	}
	const input =
		option.tagName === 'TEXTAREA' || option.tagName === 'INPUT'
			? (option as unknown as HTMLInputElement | HTMLTextAreaElement)
			: (option.querySelector('textarea,input') as HTMLInputElement | HTMLTextAreaElement | null);
	if (input) {
		input.value = answer;
		dispatchYktInput(input);
	}
}

function createYktAnswerWorker(opts: CommonWorkOptions) {
	const { answererWrappers, period, thread, redundanceWordsText, answerSeparators } = opts;
	const redundanceWords = redundanceWordsText.split('\n').filter(Boolean);

	const titleTransformWithImages = (titles: (HTMLElement | null | undefined)[]) => {
		const results = titles
			.filter((t): t is HTMLElement => !!t && (!!t.textContent?.trim() || !!t.querySelector('img')))
			.map((t) => {
				const extracted = extractYktTitle(t);
				return {
					text: removeRedundantWords(
						StringUtils.of(extracted.text).nowrap(' ').nospace().toString().trim(),
						redundanceWords
					),
					images: extracted.images
				};
			});
		return { text: results.map((r) => r.text).join(','), images: results.flatMap((r) => r.images) };
	};
	const titleTransform = (titles: (HTMLElement | null | undefined)[]) => titleTransformWithImages(titles).text;

	const optionExtract = (option: HTMLElement): YktTextResult => {
		// 判断题选项为 √/× 图标（无文本，input value="true/false"），用 value 合成文本
		const input = option.querySelector('input') as HTMLInputElement | null;
		const inputValue = (input?.value || input?.getAttribute('value') || '').trim().toLowerCase();
		if (inputValue === 'true') {
			return { text: '对', images: [] };
		}
		if (inputValue === 'false') {
			return { text: '错', images: [] };
		}
		const textEl = option.querySelector<HTMLElement>(selectors.question.optionText);
		const extracted = extractYktTextWithImages(cloneYktForTextExtract(textEl ?? option));
		if (extracted.text.trim()) {
			return extracted;
		}
		// 文本为空时按图标/属性兜底识别判断题选项
		const judgementText = extractYktJudgementOptionText(option);
		return judgementText ? { text: judgementText, images: [] } : extracted;
	};
	const optionText = (option: HTMLElement) => optionExtract(option).text;

	// 当前激活题目的容器（每次作答前从目标 document 实时刷新）
	const questionRootRef: HTMLElement[] = [];

	const worker = new HonghuWorker({
		root: questionRootRef,
		elements: {
			title: (root: HTMLElement | Document) => {
				const pb = qsa(root, selectors.question.titleBody);
				return pb.length ? pb : qsa(root, selectors.question.titleBodyFallback).slice(0, 1);
			},
			type: selectors.question.type,
			options: (root: HTMLElement | Document) => {
				const labels = qsa(root, selectors.question.optionLabel);
				if (labels.length) {
					return labels;
				}
				const editors = qsa(root, selectors.question.ueditor);
				if (editors.length) {
					return editors;
				}
				const blanks = qsa(root, selectors.question.blank);
				return blanks.length ? blanks : qsa(root, selectors.question.textarea);
			}
		},
		thread: thread ?? 1,
		answerSeparators: answerSeparators.split(',').map((s) => s.trim()),
		answerer: createYktAnswerer({
			answererWrappers,
			period,
			titleTransform: (elements) => titleTransformWithImages(elements.title ?? []),
			optionsTransform: (elements, ctx) => {
				// 顺带解析题型写入上下文
				ctx.type = parseYktQuestionType(elements.type?.[0]?.textContent ?? '');
				if (ctx.type === 'completion') {
					return { text: '', images: [] };
				}
				const results: YktTextResult[] = (elements.options ?? []).map((o: HTMLElement) => optionExtract(o));
				return { text: results.map((r) => r.text).join('\n'), images: results.flatMap((r) => r.images) };
			}
		}),
		work: async (ctx) => {
			const type: 'single' | 'multiple' | 'completion' | 'judgement' =
				ctx.type ?? defaultYktWorkType(ctx) ?? 'single';
			const resolver = createDefaultQuestionResolver(ctx as any, (o: HTMLElement) => optionText(o))[type];
			if (!resolver) {
				return { finish: false };
			}
			return await resolver(ctx.searchInfos, (ctx.elements.options ?? []) as HTMLElement[], async (t, answer, option) => {
				if (t === 'judgement' || t === 'single' || t === 'multiple') {
					if (
						option &&
						!option.classList.contains(selectors.question.checkedClass) &&
						(option.querySelector('input') as HTMLInputElement | null)?.checked !== true
					) {
						option.click();
						await $.sleep(300);
					}
				} else if (t === 'completion' && answer.trim()) {
					fillYktCompletionInput(option, answer);
					await $.sleep(option?.tagName === 'IFRAME' ? 300 : 200);
				}
			});
		},
		onQuestionDetected(current) {
			updateDynamicResult(current, titleTransform);
		},
		async onResultsUpdate(curr) {
			await updateDynamicResult(curr, titleTransform);
			if (curr.result?.finish) {
				CommonProject.scripts.apps.methods.addQuestionCacheFromWorkResult(
					simplifyWorkResult([curr], titleTransform)
				);
			}
		}
	});

	return { worker, questionRootRef, titleTransform };
}

/** 默认题型解析（作业/自测兜底） */
function defaultYktWorkType(
	ctx: any
): 'single' | 'multiple' | 'completion' | 'judgement' | undefined {
	const options = (ctx.elements.options ?? []) as HTMLElement[];
	const radioCount = options.filter((o) => o.querySelector('[type="radio"]')).length;
	if (radioCount === 2) return 'judgement';
	if (radioCount > 2) return 'single';
	if (options.some((o) => o.querySelector('[type="checkbox"]'))) return 'multiple';
	if (options.some((o) => o.tagName === 'TEXTAREA' || o.tagName === 'IFRAME' || o.querySelector('textarea,input'))) {
		return 'completion';
	}
	return undefined;
}

/**
 * 提交当前题目的答案。雨课堂平台切换题目不会自动保存答案，必须每题作答后立即提交。
 */
async function submitYktCurrentQuestion(doc: Document, order: string, taskType: YktTaskType): Promise<boolean> {
	const hasStatusMark = () => {
		const item = Array.from(doc.querySelectorAll<HTMLElement>(selectors[taskType].navItem)).find(
			(el) => getYktNavOrder(el, taskType) === order
		);
		return (
			!!item?.querySelector(selectors[taskType].statusIcon) ||
			!!item?.querySelector(selectors[taskType].statusText)?.textContent?.includes('未批改')
		);
	};
	for (let attempt = 0; attempt < 2; attempt++) {
		const submitBtn = Array.from(doc.querySelectorAll<HTMLElement>(selectors[taskType].submitButton)).find((b) => {
			const disabled =
				Boolean((b as HTMLButtonElement).disabled) ||
				b.classList.contains('is-disabled') ||
				b.classList.contains('disabled') ||
				b.getAttribute('aria-disabled') === 'true';
			return b.textContent?.trim().includes('提交') && !disabled;
		});
		if (!submitBtn) {
			return attempt > 0 ? hasStatusMark() : false;
		}
		submitBtn.click();
		await $.sleep(1000);
		const waitStart = Date.now();
		while (Date.now() - waitStart < 10_000) {
			if (hasStatusMark()) {
				return true;
			}
			await $.sleep(300);
		}
	}
	$console.error('未检测到完成状态。');
	return false;
}

/**
 * 等待当前题目"可用"（题目标识变化、正文有内容、无残留密文，连续两次满足）。
 */
async function waitYktQuestionReady(prevMarker: string | null, doc: Document, taskType: YktTaskType, timeoutMs = 15000) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const marker = currentYktQuestionMarker(doc, taskType);
		if (marker && marker !== prevMarker) {
			break;
		}
		await $.sleep(200);
	}
	const scope = '.container-problem';
	let stable = 0;
	while (Date.now() - start < timeoutMs) {
		await decryptYktNow(doc);
		const body = doc.querySelector(selectors[taskType].body);
		const hasContent = !!body?.textContent?.trim() || !!body?.querySelector('img');
		const hasCipher = !!doc.querySelector(
			`${scope} ${selectors.font.encrypted}, ${scope} ${selectors.font.decrypting}`
		);
		if (hasContent && !hasCipher) {
			stable++;
			if (stable >= 2) {
				return;
			}
		} else {
			stable = 0;
		}
		await $.sleep(200);
	}
	$console.warn(`[answer] 等待题目就绪超时（${timeoutMs}ms），将就绪状态降级继续。`);
}

/** 等待平台风控验证码完成（存在则挂起直到用户手动完成） */
async function waitYktCaptcha(doc: Document): Promise<void> {
	const getCaptcha = () => doc.querySelector(selectors.captcha) || (doc !== document ? document.querySelector(selectors.captcha) : null);
	if (!getCaptcha()) {
		return;
	}
	$msg.warn('[answer] 检测到平台风控验证码，等待手动完成...');
	const message = $message.warn({
		content: '检测到平台风控验证码，请手动完成验证，完成后将自动继续答题。',
		duration: 0
	});
	CommonProject.scripts.settings.methods.notificationBySetting(
		'雨课堂脚本：检测到平台风控验证码，请手动完成验证，完成后将自动继续答题。',
		{ duration: 0 }
	);
	await new Promise<void>((resolve) => {
		const interval = setInterval(() => {
			if (!getCaptcha()) {
				clearInterval(interval);
				resolve();
			}
		}, 1000);
	});
	message?.remove();
	$message.success('验证码已完成，继续自动答题。');
}

/** 等待切换序号确认 / 未保存答案确认弹窗 */
async function waitYktWorkConfirmDialog(doc: Document): Promise<void> {
	const getDialog = () => {
		const els = Array.from(doc.querySelectorAll<HTMLElement>(selectors.confirmDialog));
		return els.some((e) => {
			const parent = e?.parentElement;
			return (
				!!parent &&
				parent.classList.contains('el-dialog__wrapper') &&
				parent.style.display !== 'none'
			);
		});
	};
	if (!getDialog()) {
		return;
	}
	$msg.warn('[answer] 检测到作业存在未保存答案，等待手动确认...');
	const message = $message.warn({
		content: '检测到作业存在未保存答案，请手动确认 。',
		duration: 0
	});
	CommonProject.scripts.settings.methods.notificationBySetting(
		'雨课堂脚本：检测到作业存在未保存答案，请手动确认 。',
		{ duration: 0 }
	);
	await new Promise<void>((resolve) => {
		const interval = setInterval(() => {
			if (!getDialog()) {
				clearInterval(interval);
				resolve();
			}
		}, 1000);
	});
	message?.remove();
}

/**
 * 逐题作答循环：作答当前题 -> 立即提交本题 -> 点击下一题 -> 等待切换与解密 -> 继续。
 */
async function runYktAnswerLoop(
	worker: HonghuWorker<any>,
	questionRootRef: HTMLElement[],
	doc: Document,
	taskType: YktTaskType,
	allResults: WorkResult<any>[]
): Promise<{ results: WorkResult<any>[]; completedAll: boolean }> {
	try {
		await ensureYktFontDecrypt(doc);
	} catch (err) {
		$console.error('字体解密初始化失败：', String(err));
	}

	const getUnfinishedNavItems = () =>
		Array.from(doc.querySelectorAll<HTMLElement>(selectors[taskType].navItem)).filter((el) => {
			if (el.querySelector(selectors[taskType].statusIcon)) {
				return false;
			}
			if (el.querySelector(selectors[taskType].statusText)?.textContent?.includes('未批改')) {
				return false;
			}
			return true;
		});

	const processedOrders = new Set<string>();
	const processedMarkers = new Set<string>();
	let prevMarker: string | null = null;
	let completedAll = false;
	while (worker.isClose === false) {
		await waitYktCaptcha(doc);
		if (worker.isClose) {
			break;
		}
		const unfinished = getUnfinishedNavItems().filter(
			(el) => !processedOrders.has(getYktNavOrder(el, taskType))
		);
		if (unfinished.length === 0) {
			completedAll = true;
			break;
		}
		let target = unfinished.find((n) => n.classList.contains('active'));
		if (!target) {
			target = unfinished[0];
			prevMarker = currentYktQuestionMarker(doc, taskType);
			target.click();
			await $.sleep(1000);
			await waitYktWorkConfirmDialog(doc);
		}
		await waitYktQuestionReady(prevMarker, doc, taskType);
		const marker = currentYktQuestionMarker(doc, taskType);
		if (marker && processedMarkers.has(marker)) {
			$console.warn(`[answer] 题目 "${marker}" 重复出现（切换失败或状态未刷新），终止作答以防死循环。`);
			break;
		}
		if (marker) {
			processedMarkers.add(marker);
			// 记住当前题目标识，下一题等待 marker 变化，避免切换时序读到旧题
			prevMarker = marker;
		}
		const order = getYktNavOrder(target, taskType);
		processedOrders.add(order);
		questionRootRef.splice(
			0,
			questionRootRef.length,
			...Array.from(doc.querySelectorAll<HTMLElement>(selectors[taskType].questionContainer))
		);
		if (questionRootRef.length === 0) {
			break;
		}
		try {
			const results = await worker.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug });
			allResults.push(...results);
			const finished = !!results[0]?.result?.finish;
			if (finished) {
				const submitted = await submitYktCurrentQuestion(doc, order, taskType);
				if (!submitted) {
					$console.warn(`[answer] 本题提交失败: ${marker}`);
				}
			}
			await $.sleep(1000);
			await waitYktWorkConfirmDialog(doc);
		} catch (err) {
			$msg.error('[answer] 答题异常，终止作答：' + String(err));
			break;
		}
	}
	return { results: allResults, completedAll };
}

/**
 * 创建作业答题 Worker 并驱动"逐题作答 -> 逐题提交 -> 下一题"主循环
 */
function createYktEmbeddedWorkLoop(
	opts: CommonWorkOptions,
	doc: Document,
	onDone: () => void,
	taskType: YktTaskType
) {
	CommonProject.scripts.workResults.methods.init();

	const allResults: WorkResult<any>[] = [];
	const { worker, questionRootRef, titleTransform } = createYktAnswerWorker(opts);
	dynamicWorkTips(worker);
	(async () => {
		try {
			const { results, completedAll } = await runYktAnswerLoop(
				worker,
				questionRootRef,
				doc,
				taskType,
				allResults
			);
			CommonProject.scripts.workResults.methods.setResults(simplifyWorkResult(results, titleTransform));
			CommonProject.scripts.workResults.methods.updateWorkStateByResults(results);

			const finishCount = results.filter((r) => r.result?.finish).length;
			if (!completedAll) {
				$msg.warn(
					`题目未全部完成（已作答提交 ${finishCount}/${results.length} 题），请手动检查剩余题目。`
				);
			} else {
				$msg.success(`作业完成，全部 ${finishCount} 题已作答并逐题提交。`);
			}
		} catch (err) {
			$msg.error('[answer] 答题异常：' + String(err));
		} finally {
			worker.emit('done');
			onDone();
		}
	})();
	return worker;
}

/**
 * 观看视频（普通视频）
 */
async function watch(options: { volume: number; playbackRate: number }) {
	const set = async () => {
		await $.sleep(1000);

		// 这里无法通过直接修改数值来修改倍速和音量，需要调用播放器的接口来修改
		const video_vue_data = document.querySelector<any>('.xtplayer')?.__vue__;
		if (video_vue_data?.player?.options) {
			video_vue_data.player.options.speed.value = parseFloat(options.playbackRate.toString());
			video_vue_data.player.options.volume.value = options.volume;
			video_vue_data.player.init();
		}

		const media = await waitForElement('video', {
			timeout_seconds: 10
		});
		console.log('media', media);
		await $.sleep(1000);
		if (media) {
			state.study.currentMedia = media as HTMLMediaElement;
			state.study.is_ai_watch_mode = false;
			const rate = Number(options.playbackRate);
			if ((media as HTMLMediaElement).playbackRate !== rate) {
				(media as HTMLMediaElement).playbackRate = rate;
			}
			(media as HTMLMediaElement).currentTime = 1;
		}
		return media as HTMLMediaElement | undefined;
	};
	$message.info('开始播放');

	return new Promise<void>((resolve, reject) => {
		let currentVideo: HTMLMediaElement | undefined;
		let videoCheckInterval: ReturnType<typeof setInterval> | undefined;
		let failCount = 0;

		const clearCheckInterval = () => {
			if (videoCheckInterval !== undefined) {
				clearInterval(videoCheckInterval);
				videoCheckInterval = undefined;
			}
		};

		const bindEvents = (video: HTMLMediaElement) => {
			video.onpause = async () => {
				if (!video.ended) {
					await $.sleep(1000);
					video.play();
				}
			};
			video.onended = () => {
				clearCheckInterval();
				$msg.success('视频学习完成');
				resolve();
			};
		};

		const watchLoop = async () => {
			try {
				const media = await set();

				if (!media) {
					failCount++;
					if (failCount >= 5) {
						reject(new Error('video not found!'));
						return;
					}
					$message.info({ content: '未检测到视频，稍后重试...' });
					setTimeout(watchLoop, 3000);
					return;
				}

				failCount = 0;
				currentVideo = media;
				bindEvents(media);
				playMedia(() => media.play());

				clearCheckInterval();
				videoCheckInterval = setInterval(() => {
					if (currentVideo?.isConnected === false) {
						clearCheckInterval();
						$message.info({ content: '检测到视频切换...' });
						resolve();
					}
				}, 3000);
			} catch (e) {
				clearCheckInterval();
				reject(e);
			}
		};

		watchLoop();
	});
}

/**
 * 观看视频（AI 数字人视频）
 */
async function ai_watch(options: { volume: number; playbackRate: number }) {
	const set = async () => {
		await $.sleep(1000);
		const media = await waitForElement('.detail-container video', {
			timeout_seconds: 10
		});
		if (!media) {
			throw new Error('AI数字人视频元素加载超时');
		}
		console.log('media', media);
		await $.sleep(1000);
		const video = media as HTMLMediaElement;
		state.study.currentMedia = video;
		state.study.is_ai_watch_mode = true;

		video.currentTime = 1;
		video.volume = options.volume;
		video.playbackRate = options.playbackRate;
		return video;
	};
	$message.info('开始播放');
	const video = await set();

	return new Promise<void>((resolve) => {
		const videoCheckInterval = setInterval(async () => {
			if (video?.isConnected === false) {
				clearInterval(videoCheckInterval);
				$message.info({ content: '检测到视频切换中...' });
				resolve();
			}
		}, 3000);

		playMedia(() => video?.play());

		video.onpause = async () => {
			if (!video?.ended) {
				await $.sleep(1000);
				video?.play();
			}
		};

		video.onended = () => {
			clearInterval(videoCheckInterval);
			resolve();
		};
	});
}

/**
 * 新版随堂练习/考试自动答题（整卷渲染）
 */
function examination(opts: CommonWorkOptions) {
	$message.info('开始考试');
	CommonProject.scripts.workResults.methods.init({
		questionPositionSyncHandlerType: 'yuketang_exam'
	});

	const redundanceWords = opts.redundanceWordsText.split('\n').filter(Boolean);

	const titleTransformWithImages = (titles: (HTMLElement | null | undefined)[]) => {
		const results = titles
			.filter((t): t is HTMLElement => !!t && (!!t.textContent?.trim() || !!t.querySelector('img')))
			.map((t) => {
				const extracted = extractYktTitle(t);
				return {
					text: removeRedundantWords(
						StringUtils.of(extracted.text).nowrap(' ').nospace().toString().trim(),
						redundanceWords
					),
					images: extracted.images
				};
			});
		return { text: results.map((r) => r.text).join(','), images: results.flatMap((r) => r.images) };
	};
	const titleTransform = (titles: (HTMLElement | null | undefined)[]) => titleTransformWithImages(titles).text;

	const optionTransform = (options: HTMLElement[]): YktTextResult => {
		const results = options.map((o) => extractYktTextWithImages(cloneYktForTextExtract(o)));
		return { text: results.map((r) => r.text).join('\n'), images: results.flatMap((r) => r.images) };
	};
	const examOptionText = (option: HTMLElement): string => {
		const text = extractYktTextWithImages(cloneYktForTextExtract(option)).text.trim();
		return text || extractYktJudgementOptionText(option);
	};

	const worker = new HonghuWorker({
		root: selectors.exam.question,
		elements: {
			title: selectors.exam.title,
			options: selectors.exam.option,
			textareas: (root: HTMLElement | Document) => {
				const editors = qsa(root, selectors.question.ueditor);
				if (editors.length) {
					return editors;
				}
				const blanks = qsa(root, selectors.question.blank);
				return blanks.length ? blanks : qsa(root, selectors.question.textarea);
			}
		},
		thread: opts.thread ?? 1,
		answerSeparators: opts.answerSeparators.split(',').map((s) => s.trim()),
		answerer: createYktAnswerer({
			answererWrappers: opts.answererWrappers,
			period: opts.period,
			titleTransform: (elements) => titleTransformWithImages(elements.title ?? []),
			optionsTransform: (elements, ctx) => {
				ctx.type = parseYktQuestionType(
					(ctx.root?.querySelector(selectors.question.type)?.textContent ?? '').trim()
				);
				const options = (elements.options ?? []) as HTMLElement[];
				if (ctx.type === 'judgement') {
					const texts = options.map((o) => examOptionText(o));
					return { text: texts.join('\n'), images: [] };
				}
				return optionTransform(options);
			}
		}),
		onElementSearched: async () => {
			try {
				await decryptYktNow(document);
			} catch {
				// 解密失败按原样继续
			}
		},
		work: async (ctx) => {
			const { elements, searchInfos } = ctx;
			const type = parseYktQuestionType(
				(ctx.root?.querySelector(selectors.question.type)?.textContent ?? '').trim()
			);

			if (type && (type === 'multiple' || type === 'single')) {
				const resolver = createDefaultQuestionResolver(ctx as any, (o: HTMLElement) => examOptionText(o))[type];
				return await resolver(searchInfos, (elements.options ?? []) as HTMLElement[], async (_type, _answer, option) => {
					const label = option.querySelector('label');
					if (
						!label?.classList.contains(selectors.question.checkedClass) &&
						!option.querySelector(selectors.question.checkIcon)
					) {
						label?.click();
						await $.sleep(500);
					}
				});
			} else if (type && type === 'judgement') {
				const options = (elements.options ?? []) as HTMLElement[];
				const answersGroup = searchInfos.map((info) => info.results.map((res) => res.answer));
				// 按页面实际选项文本匹配，兼容选项顺序不固定、图标/√/×/对/错等不同展示
				const optionTexts = options.map((o) => examOptionText(o));
				const result = resolveJudgement(answersGroup, optionTexts);
				if (result.finish && result.option) {
					const index = optionTexts.indexOf(result.option);
					const option = options[index];
					if (option) {
						const label = option.querySelector('label');
						// 与 OCS 一致：判断题直接点击，不因选中图标误判跳过
						(label ?? option).click();
						await $.sleep(500);
					}
					return { finish: true };
				}
				return { finish: false };
			} else if (type === 'completion') {
				const resolver = createDefaultQuestionResolver(
					ctx as any,
					(o: HTMLElement) => extractYktTextWithImages(cloneYktForTextExtract(o)).text
				).completion;
				return await resolver(searchInfos, (elements.textareas ?? []) as HTMLElement[], async (t, answer, option) => {
					if (option?.tagName === 'IFRAME') {
						fillYktUEditor(option as unknown as HTMLIFrameElement, answer);
						await $.sleep(300);
					} else {
						fillYktCompletionInput(option, answer);
						await $.sleep(200);
					}
				});
			}
			return { finish: false };
		},
		async onResultsInit(_curr, _index, res) {
			await CommonProject.scripts.workResults.methods.fillAll(
				res.map((r, i) => simplifyWorkResultItem(r, titleTransform, i))
			);
		},
		async onResultsUpdate(curr, index) {
			if (curr.result?.finish) {
				CommonProject.scripts.apps.methods.addQuestionCacheFromWorkResult(
					simplifyWorkResult([curr], titleTransform)
				);
			}
			await CommonProject.scripts.workResults.methods.update(
				index,
				simplifyWorkResultItem(curr, titleTransform, index)
			);
		}
	});

	dynamicWorkTips(worker);
	worker
		.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug })
		.then(() => {
			$message.info({ content: '随堂练习完成，请自行检查后保存或提交。', duration: 0 });
			worker.emit('done');
		})
		.catch((err) => {
			console.error(err);
			$message.error('答题程序发生错误 : ' + (err?.message || err));
		});

	return worker;
}

/**
 * 观看视频（旧版 v2/web 页面）
 */
async function v2_watch(options: { volume: number; playbackRate: number }) {
	const set = async () => {
		await $.sleep(1000);

		const is_digital_human_video = !!document.querySelector('.digital-human-video-element-selector');

		if (is_digital_human_video) {
			// 成绩单里面进AI学伴会直接变成V2版本的视频，可能是雨课堂自身的BUG
			throw new Error('AI学伴视频请在学习内容中进入，不要在成绩单里进入。');
		} else {
			// 这里无法通过直接修改数值来修改倍速和音量，需要调用播放器的接口来修改
			const video_vue_data = document.querySelector<any>('.xtplayer').__vue__;
			video_vue_data.player.options.speed.value = parseFloat(options.playbackRate.toString());
			video_vue_data.player.options.volume.value = options.volume;
			// 应用更改的音量和倍速设置
			video_vue_data.player.init();
		}

		const media = await waitForElement('video', {
			timeout_seconds: 10
		});
		if (!media) {
			throw new Error('video not found!');
		}
		console.log('media', media);
		await $.sleep(1000);
		const video = media as HTMLMediaElement;
		state.study.currentMedia = video;
		state.study.is_ai_watch_mode = false;
		// 重置视频进度
		video.currentTime = 1;
		return video;
	};
	$message.info('开始播放');
	const video = await set();

	return new Promise<void>((resolve) => {
		playMedia(() => video?.play());
		video.onpause = async () => {
			if (!video?.ended) {
				await $.sleep(1000);
				video?.play();
			}
		};
		video.onended = () => {
			// 正常切换下一个视频
			resolve();
		};
	});
}
