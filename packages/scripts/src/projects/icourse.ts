import { $, HonghuWorker, RemotePage, defaultAnswerWrapperHandler } from '@honghu/core';
import { $message, Project, Script, $ui, $store } from 'easy-us';
import { CommonWorkOptions, playMedia } from '../utils';
import { CommonProject } from './common';
import {
	buildAnswererEnv,
	commonWork,
	extractTextWithImages,
	removeRedundantWords,
	simplifyWorkResult
} from '../utils/work';
import { $console, BackgroundProject } from './background';
import { $playwright } from '../utils/app';
import { waitForElement, waitForMedia, waitFor } from '../utils/study';
import { playbackRate, volume } from '../utils/configs';
import { $render } from '../utils/render';

const $msg_and_log = (type: 'info' | 'warn' | 'error', msg: string) => {
	$message[type](msg);
	$console[type](msg);
};

const state = {
	currentMedia: undefined as HTMLMediaElement | undefined,
	currentUrlHash: '',
	currentRunningScriptName: '',
	current_job_id: '',
	/** 新版学习页正在处理的小节面板，用来防止同一个小节被重复启动两轮流程 */
	studyV2Section: undefined as Element | undefined
};

/**
 * 学习类脚本共用配置。
 *
 * 「学习设置」「学习脚本」「智慧慕课学习脚本」三个脚本使用同一个 namespace，
 * 配置只在这里声明一次：用户在「学习设置」里改一次，新旧版页面都生效，
 * 不需要在每个脚本里各写一份（写法同 ocjs 的 icourseStudyCenterConfigs）。
 */
const studySharedConfigs = {
	playbackRate: playbackRate,
	volume: volume,
	readSpeed: {
		label: 'PPT翻阅速度（秒）',
		attrs: { type: 'number', step: '1', min: '1', max: '10' },
		defaultValue: 1
	},
	discussionStrategy: {
		label: '讨论自动回复方式',
		tag: 'select' as const,
		defaultValue: 'not-reply' as 'not-reply' | 'max-show-up' | 'max-fav' | 'use-newest',
		options: [
			['not-reply', '不讨论回复'],
			['max-show-up', '获取出现最多的评论进行回复'],
			['max-fav', '获取最多点赞的评论进行回复'],
			['use-newest', '获取最新的评论进行回复']
		] as [string, string][]
	},
	enableChapterTest: {
		label: '随堂测验自动答题',
		attrs: {
			type: 'checkbox',
			title: '是否开启随堂测验自动答题，默认关闭，测试时只需点击即可完成测验，但这里保留选项防止需要开启。'
		},
		defaultValue: false
	}
};

export const ICourseProject = Project.create({
	name: '中国大学MOOC',
	domains: ['icourse163.org'],
	scripts: {
		dispatcher: new Script({
			name: '调度器',
			hideInPanel: true,
			matches: [['所有页面', 'icourse163.org']],
			oncomplete() {
				/**
				 * 新版智慧慕课（/mooc/learn）改成了 history 路由，URL 里没有 hash，
				 * 下面这套按 hash 轮询的调度永远匹配不到它。
				 * 新版页面由 study_v2 自己监听路由（onhistorychange / oncomplete）驱动。
				 */
				if (location.pathname.startsWith('/mooc/learn')) {
					return;
				}

				setInterval(() => {
					const hash = new URL(window.location.href).hash;
					if (state.currentUrlHash !== hash) {
						state.currentRunningScriptName = '';
					}
					state.currentUrlHash = hash;

					for (const key in ICourseProject.scripts) {
						if (Object.prototype.hasOwnProperty.call(ICourseProject.scripts, key)) {
							const script = (ICourseProject.scripts as any)[key] as Script<{
								runAtHash: { defaultValue: string | string[] };
							}>;
							/**
							 * 只调度实现了 main 的脚本。
							 * 「学习设置」与「学习脚本」共用命名空间，会读到 study 存的 runAtHash，
							 * 不排除的话它会把调度机会抢走，导致真正的学习脚本永远不启动。
							 */
							if (typeof script.methods?.main !== 'function') {
								continue;
							}
							const runAtHash = Array.isArray(script.cfg.runAtHash) ? script.cfg.runAtHash : [script.cfg.runAtHash];
							if (runAtHash.length && runAtHash.some((h) => state.currentUrlHash.includes(h))) {
								if (state.currentRunningScriptName !== script.name) {
									state.currentRunningScriptName = script.name;
									state.current_job_id = Math.random().toString(16).slice(2);
									script.methods?.main?.({
										canRun: () => {
											return state.currentUrlHash && runAtHash.some((h) => state.currentUrlHash.includes(h));
										},
										job_id: state.current_job_id
									});
								}
								break;
							}
						}
					}
				}, 1000);
			}
		}),
		guide: new Script({
			name: '使用提示',
			matches: [['', 'icourse163.org']],
			// 添加版本号是因为只有 notes 会强制更新，其他配置项不会，如果需要修改 runAtHash ，需要更新版本号
			namespace: 'icourse.guide-v1',
			configs: {
				notes: {
					defaultValue: $ui.notes(['手动进入任意课程里的课件/作业，即可开始自动学习']).outerHTML
				},
				runAtHash: {
					// 在没有进入学习页面前，都显示提示
					defaultValue: ['/home/course']
				}
			},
			methods() {
				return {
					main: async () => {
						console.log(state, this.cfg.runAtHash);

						CommonProject.scripts.render.methods.pin(this);
					}
				};
			}
		}),
		study: new Script({
			name: '学习脚本',
			// 面板入口统一由「学习设置」提供，旧版/新版两个学习脚本不再各占一个菜单
			hideInPanel: true,
			// 添加版本号是因为只有 notes 会强制更新，其他配置项不会，如果需要修改 runAtHash ，需要更新版本号
			namespace: 'icourse.study-v1',
			matches: [
				['MOOC作业页面', 'icourse163.org/learn'],
				['SPOC作业页面', 'icourse163.org/spoc/learn']
			],
			configs: {
				// runAtHash 留在这个旧版脚本里，老用户已保存的配置不用迁移
				runAtHash: {
					defaultValue: '/learn/content?type=detail'
				},
				...studySharedConfigs
			},
			oncomplete() {
				this.onConfigChange('playbackRate', (playbackRate) => {
					state.currentMedia && (state.currentMedia.playbackRate = parseFloat(playbackRate.toString()));
				});
				this.onConfigChange('volume', (v) => state.currentMedia && (state.currentMedia.volume = v));
			},
			methods() {
				return {
					main: async ({ canRun, job_id }: { canRun: () => boolean; job_id: string }) => {
						CommonProject.scripts.render.methods.pin(this);

						const remotePage = await BackgroundProject.scripts.dev.methods.getRemotePlaywrightCurrentPage();
						// 检查是否为软件环境
						if (!remotePage) {
							return $playwright.showError();
						}

						// 移动窗口到边缘
						$render.moveToEdge();

						/**
						 * 处理视频弹窗题目
						 */
						const handleVideoTest = async () => {
							if (!canRun() || job_id !== state.current_job_id) return;
							setTimeout(async () => {
								const question = document.querySelector('.u-questionItem');
								const media = document.querySelector('video,audio');
								if (question && media) {
									$msg_and_log('info', '检测到视频弹窗测验，开始答题');
									await new Promise<void>((resolve) => {
										ICourseProject.scripts.work.methods.start('chapter-test', canRun, (worker) => {
											console.log('worker', worker);
											worker.once('done', resolve);
											worker.once('close', resolve);
											worker.once('stop', resolve);
										});
									});
									await $.sleep(1000);
									// 点击继续学习
									await remotePage.click('.j-unitctBox .u-btn-default.j-continue');
									$msg_and_log('info', '测验完成');
								}
								handleVideoTest();
							}, 3000);
						};
						handleVideoTest();

						const study = async () => {
							const lessonName = document.querySelector('.j-lesson .j-up')?.textContent;
							const currentUnitItem = document.querySelector('.j-unitslist  li.current');
							const unitName = currentUnitItem?.querySelector('.unit-name')?.textContent;

							$msg_and_log('info', `正在学习：${lessonName || ''} - ${unitName || ''}`);

							const isJob = (iconName: string) => currentUnitItem?.querySelector(`[class*=${iconName}]`);

							let hasJob = true;

							if (isJob('u-icon-video')) {
								await waitForElement('video, audio');
								await watchMedia(this.cfg.playbackRate, this.cfg.volume);
								$msg_and_log('info', '视频学习完成');
							} else if (isJob('u-icon-doc')) {
								await waitForElement('.ux-pdf-reader');
								await readPPT(remotePage, this.cfg.readSpeed);
								$msg_and_log('info', 'PPT完成');
							} else if (isJob('u-icon-discuss')) {
								await waitForElement('.j-reply-all');
								await discussion(remotePage, this.cfg.discussionStrategy);
								$msg_and_log('info', '讨论完成');
							} else if (isJob('u-icon-test')) {
								const replay = await waitForElement('.j-replay');
								if (replay?.style.display === 'none') {
									if (this.cfg.enableChapterTest) {
										await new Promise<void>((resolve) => {
											ICourseProject.scripts.work.methods.start('chapter-test', canRun, (worker) => {
												console.log('worker', worker);

												worker.once('done', resolve);
												worker.once('close', resolve);
												worker.once('stop', resolve);
											});
										});

										$msg_and_log('info', '测验完成');
									} else {
										$msg_and_log(
											'warn',
											'随堂测验自动答题功能已关闭（上方菜单栏-中国大学MOOC-学习脚本中开启），即将跳过。'
										);
									}
								} else {
									$msg_and_log('info', '随堂测验已完成，即将跳过。');
								}
							} else if (isJob('u-icon-text')) {
								const key = 'text-job-reload';
								if ((await $store.getTab(key)) === '1') {
									$store.setTab(key, '0');
									$msg_and_log('info', '文档已完成，即将跳过。');
								} else {
									// 需要刷新才能完成富文本文档任务点
									$store.setTab(key, '1');
									// 文档无需处理
									$msg_and_log('info', '文档无需处理，将在刷新完成后跳过。');
									await $.sleep(3000);
									window.location.reload();
									return;
								}
							} else {
								hasJob = false;
							}

							await $.sleep(3000);

							// 跳转下一章，然后通过URL变化，调度器会重新执行此 main 函数
							if (canRun()) {
								if (hasJob) {
									$msg_and_log('info', '准备跳转下一章');
								} else {
									$msg_and_log('warn', '未找到学习内容，或者此章节不支持自动学习！即将跳过本章节');
								}
								await gotoNextJob();
							}
						};

						study();

						async function gotoNextJob() {
							const list = await next();
							for (const item of list) {
								const el = typeof item === 'function' ? item() : item;
								if (el) {
									await remotePage?.click(el);
								}
							}
							if (list.length === 0) {
								$message.success({ content: '所有章节学习完成！', duration: 0 });
								$console.info('所有章节学习完成！');
								CommonProject.scripts.settings.methods.notificationBySetting('所有章节学习完成！', {
									duration: 0,
									extraTitle: '中国大学MOOC学习脚本'
								});
							}
						}

						async function next() {
							const nextEl = document.querySelector('.unitslist .current')?.nextElementSibling;
							// 判断小节
							if (nextEl) {
								return [nextEl.querySelector('.unit-name')];
							}

							// 判断章节
							const getName = (node?: Node | null) => node?.textContent?.replace(/\s/g, '');
							const lessonName = getName(document.querySelector('.j-lesson .j-up'));
							if (!lessonName) {
								throw Error('无法读取章节名!');
							}

							const lessonList = Array.from(document.querySelectorAll('.j-lesson .j-list .list'));
							let nextLesson = undefined as Element | undefined;
							for (const item of lessonList) {
								const itemName = getName(item);
								if (itemName === lessonName) {
									if (item.nextElementSibling) {
										nextLesson = item.nextElementSibling;
										break;
									}
								}
							}

							if (nextLesson) {
								return [
									// 点击展开章节列表
									document.querySelector('.j-lesson'),
									// 点击章节
									nextLesson
								];
							}

							// 判断单元
							const chapterName = getName(document.querySelector('.j-chapter .j-up'));
							if (!chapterName) {
								throw Error('无法读取单元名!');
							}

							const chapterList = Array.from(document.querySelectorAll('.j-chapter .j-list .list'));
							let nextChapter = undefined as Element | undefined;
							for (const item of chapterList) {
								const itemName = getName(item);
								if (itemName === chapterName) {
									if (item.nextElementSibling) {
										nextChapter = item.nextElementSibling;
										break;
									}
								}
							}

							if (nextChapter) {
								return [
									// 点击展开单元列表
									() => document.querySelector('.j-chapter'),
									// 点击单元
									() => nextChapter,
									// 点击展开章节列表
									() => document.querySelector('.j-lesson'),
									// 点击第一个章节
									() => document.querySelectorAll('.j-lesson .j-list .list')[0]
								];
							} else {
								return [];
							}
						}
					}
				};
			}
		}),
		/**
		 * 学习类脚本的面板入口。
		 * 旧版（study）和新版（study_v2）都 hideInPanel，由它统一展示设置项，
		 * 这样用户不用在菜单里分辨「学习脚本」和「智慧慕课学习脚本」。
		 */
		studyCenter: new Script({
			name: '学习设置',
			matches: [
				['MOOC作业页面', 'icourse163.org/learn'],
				['SPOC作业页面', 'icourse163.org/spoc/learn'],
				['新版智慧慕课', 'icourse163.org/mooc/learn']
			],
			namespace: 'icourse.study-v1',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'请勿在使用过程中最小化浏览器',
						'自动讨论默认关闭，如需开启请在下方设置中设置',
						'作业请完成课程后手动进入'
					]).outerHTML
				},
				...studySharedConfigs
			},
			oncomplete() {
				CommonProject.scripts.render.methods.pin(this);
			}
		}),
		/**
		 * 新版（智慧慕课）学习脚本。
		 *
		 * 新版把学习页改成了客户端渲染的 history 路由（/mooc/learn/...），
		 * 既没有 hash，DOM 也整套换了，旧 study 的 hash 轮询和选择器都失效，
		 * 所以这里单开一个脚本，按新版结构实现，路由变化由 onhistorychange 驱动。
		 */
		study_v2: new Script({
			name: '智慧慕课学习脚本',
			hideInPanel: true,
			namespace: 'icourse.study-v1',
			matches: [['新版智慧慕课', 'icourse163.org/mooc/learn']],
			configs: {
				...studySharedConfigs
			},
			async oncomplete() {
				this.onConfigChange('playbackRate', (playbackRate) => {
					state.currentMedia && (state.currentMedia.playbackRate = parseFloat(playbackRate.toString()));
				});
				this.onConfigChange('volume', (v) => state.currentMedia && (state.currentMedia.volume = v));

				// 等待界面加载完成
				await this.methods.waitForPageLoaded();

				// 课件首页（只是目录，没有具体小节）
				if (document.querySelector('[class="course-content-card"]')) {
					return $message.info({ content: '请手动进入视频、作业页面，脚本会自动运行。', duration: 10 });
				}

				if (document.querySelector('.learn-courseware-panel')) {
					return this.methods.main();
				}
			},
			async onhistorychange(type) {
				// 只在用户主动切换小节时重新开始，避免浏览器前进后退反复触发
				if (type !== 'push') {
					return;
				}
				await this.methods.waitForPageLoaded();

				if (document.querySelector('[class="course-content-card"]')) {
					return $message.info({ content: '请手动进入视频、作业页面，脚本会自动运行。', duration: 10 });
				}
				if (document.querySelector('.learn-courseware-panel')) {
					return this.methods.main();
				}
			},
			methods() {
				return {
					/** 新版是客户端渲染，等 data-page-state 变成 loaded 再动 DOM，否则抓到的是骨架屏 */
					waitForPageLoaded: () =>
						waitForElement('[data-page-state="loaded"]', { timeout_seconds: 30, check_period_ms: 500 }),
					main: async () => {
						const remotePage = await BackgroundProject.scripts.dev.methods.getRemotePlaywrightCurrentPage();
						// 检查是否为软件环境
						if (!remotePage) {
							return $playwright.showError();
						}

						const section = await waitForElement('.learn-courseware-panel', { timeout_seconds: 20 });
						if (!section) {
							return;
						}
						/**
						 * 课件面板就是「当前小节」的标记：用户切走后旧面板会和 DOM 断开，
						 * 用它判断这一轮流程还该不该继续，避免切换后多个流程同时操作页面。
						 */
						const canRun = () => !!section?.isConnected;
						/**
						 * 首屏的 oncomplete 和后续的 onhistorychange 可能先后触发 main，
						 * 同一个小节只跑一轮；切到别的小节后是新面板元素，才允许新一轮。
						 */
						if (state.studyV2Section === section) {
							return;
						}
						state.studyV2Section = section;

						// 移动窗口到边缘
						$render.moveToEdge();
						CommonProject.scripts.render.methods.pin(ICourseProject.scripts.studyCenter);

						/** 顶部面包屑：第一个按钮是单元，第二个是章节 */
						const getCurrentChapter = () =>
							document.querySelectorAll<HTMLElement>(
								'header > div.flex.flex-wrap.items-center.gap-3 button.rounded-\\[8px\\]'
							)[0];
						const getCurrentLesson = () =>
							document.querySelectorAll<HTMLElement>(
								'header > div.flex.flex-wrap.items-center.gap-3 button.rounded-\\[8px\\]'
							)[1];
						/** 横向小节列表里高亮的那个就是当前小节 */
						const getCurrentUnit = () =>
							document.querySelector<HTMLElement>('.learn-unit-tabs-scroll button[class*=rgba]');

						const study = async () => {
							await $.sleep(2000);
							if (!canRun()) {
								return;
							}

							const currentUnitItem = getCurrentUnit();
							const lessonName = getCurrentLesson()?.textContent?.trim();
							const unitName = currentUnitItem?.textContent?.trim();

							const isJob = (iconName: string) =>
								!!currentUnitItem?.querySelector(`[data-lesson-type-icon="${iconName}"]`);
							const isJobFinish = () => !!currentUnitItem?.querySelector('.lucide-circle-check');

							$msg_and_log('info', `正在学习：${lessonName || ''} - ${unitName || ''}`);

							if (isJobFinish()) {
								$msg_and_log('info', '当前任务已完成，即将跳转');
							} else if (isJob('video')) {
								await waitForElement('video, audio', { timeout_seconds: 60 });
								await watchMedia(this.cfg.playbackRate, this.cfg.volume);
								$msg_and_log('info', '视频学习完成');
							} else if (isJob('pdf')) {
								await waitForElement('.pdf-unit-reader', { timeout_seconds: 60 });
								await readPPT_v2(remotePage, this.cfg.readSpeed);
								$msg_and_log('info', 'PPT完成');
							} else if (isJob('discussion')) {
								await waitForElement('#forum-reply-form', { timeout_seconds: 60 });
								await discussion_v2(remotePage, this.cfg.discussionStrategy);
								$msg_and_log('info', '讨论完成');
							} else if (isJob('quiz')) {
								await waitForElement('.lesson-quiz-question-rich-text', { timeout_seconds: 60 });
								if (this.cfg.enableChapterTest) {
									$msg_and_log('info', '开始答题');
									await new Promise<void>((resolve) => {
										commonWork(this, {
											start_delay_seconds: 3,
											workerProvider: (opts) => {
												const worker = chapter_v2(remotePage, opts);
												worker.once('done', resolve);
												worker.once('close', resolve);
												worker.once('stop', resolve);
												return worker;
											}
										});
									});
									$msg_and_log('info', '测验完成');
								} else {
									$msg_and_log(
										'warn',
										'随堂测验自动答题功能已关闭（上方菜单栏-中国大学MOOC-学习设置中开启），即将跳过。'
									);
								}
							} else {
								$msg_and_log('warn', '未找到学习内容，或者此章节不支持自动学习！即将跳过本章节');
							}

							await $.sleep(2000);

							// 跳转下一节，URL 变化后 onhistorychange 会重新执行 main
							if (canRun()) {
								await gotoNextJob();
							}
						};

						async function gotoNextJob() {
							const list = await next();
							for (const item of list) {
								const el = typeof item === 'function' ? item() : item;
								if (el) {
									await remotePage?.click(el);
									await $.sleep(500);
								}
							}
							if (list.length === 0) {
								$message.success({ content: '所有章节学习完成！', duration: 0 });
								$console.info('所有章节学习完成！');
								CommonProject.scripts.settings.methods.notificationBySetting('所有章节学习完成！', {
									duration: 0,
									extraTitle: '中国大学MOOC学习脚本'
								});
							}
						}

						async function next() {
							// 先判断横向小节列表里还有没有下一个小节
							const nextEl = getCurrentUnit()?.nextElementSibling;
							if (nextEl) {
								return [() => nextEl];
							}

							// 小节走完了，展开章节列表找下一章
							const currentLesson = getCurrentLesson();
							if (currentLesson) {
								await remotePage?.click(currentLesson);
								await $.sleep(500);
								const nextLesson = currentLesson.nextElementSibling?.querySelector('button.text-primary-700')
									?.nextElementSibling;
								if (nextLesson) {
									return [() => nextLesson];
								}
							}

							const currentChapter = getCurrentChapter();
							if (!currentChapter) {
								return [];
							}
							await remotePage?.click(currentChapter);
							await $.sleep(500);
							const nextChapter = currentChapter.nextElementSibling?.querySelector('button.text-primary-700')
								?.nextElementSibling;

							if (nextChapter) {
								return [
									// 点击单元
									() => nextChapter,
									// 点击展开章节列表
									() => getCurrentLesson(),
									// 点击第一章的第一节
									() => getCurrentLesson()?.nextElementSibling?.querySelectorAll('button')[0]
								];
							}

							return [];
						}

						study();
					}
				};
			}
		}),
		work: new Script({
			name: '作业考试脚本',
			// 添加版本号是因为只有 notes 会强制更新，其他配置项不会，如果需要修改 runAtHash ，需要更新版本号
			namespace: 'icourse.work-v2',
			matches: [
				['MOOC作业页面', 'icourse163.org/learn'],
				['SPOC作业页面', 'icourse163.org/spoc/learn'],
				['考试页面', 'icourse163.org/mooc/main/newExam']
			],
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'自动答题前请在 “通用-全局设置” 中设置题库配置。',
						'禁止同时开多个作业/考试页面。',
						[
							'由于MOOC限制、答题速度和搜题速度将默认调慢',
							' 防止出现网络并发，导致无法选上选项的问题。',
							' 答题和搜题过慢是正常情况。'
						]
					]).outerHTML
				},
				runAtHash: {
					defaultValue: ['/learn/quiz', '/learn/examObject']
				}
			},
			methods() {
				const start = async (
					type: 'chapter-test' | 'work' | 'exam',
					canRun: () => boolean,
					onWorkerCreated?: (worker: any) => void
				) => {
					// 检查是否为软件环境
					const remotePage = await BackgroundProject.scripts.dev.methods.getRemotePlaywrightCurrentPage();
					// 检查是否为软件环境
					if (!remotePage) {
						return $playwright.showError();
					}

					// 等待加载题目
					await waitForQuestion();

					CommonProject.scripts.render.methods.pin(this);
					CommonProject.scripts.render.methods.normal();

					$msg_and_log('info', '开始答题');
					CommonProject.scripts.render.methods.pin(this);
					commonWork(this, {
						workerProvider: (opts) => {
							const worker = workAndExam(remotePage, type, opts);
							worker.once('close', () => {
								clearInterval(interval);
							});
							const interval = setInterval(() => {
								if (canRun() === false) {
									$msg_and_log('warn', '检测到页面切换，无法继续答题，将关闭自动答题。');
									clearInterval(interval);
									worker.emit('close');
								}
							}, 1000);
							return worker;
						},
						onWorkerCreated: onWorkerCreated,
						enable_control_panel: true,
						start_delay_seconds: 3
					});
				};
				return {
					main: async ({ canRun }: { canRun: () => boolean; job_id: string }) => {
						if (location.hash.includes('learn/quizscore')) {
							$message.success('当前作业已完成，自动答题关闭。');
							return;
						}
						return start('work', canRun);
					},
					start: start
				};
			},
			// 考试是新开一个界面所以会直接触发
			oncomplete() {
				if (
					(location.href.includes('/learn/examObject') &&
						// 考试成绩解析页面
						!location.href.includes('learn/examObjectScore')) ||
					// 新版考试界面
					location.href.includes('/mooc/main/newExam')
				) {
					this.methods.start('exam', () => true);
				}
			}
		}),
		passportRedirect: new Script({
			name: '登录重定向修复',
			matches: [['登录重定向', 'passport/logingate/changeCookie.htm']],
			configs: {
				notes: {
					defaultValue: $ui.notes(['检测到页面重定向到空白页面', '程序将会自动修复']).outerHTML
				}
			},
			hideInPanel: true,
			oncomplete(...args) {
				CommonProject.scripts.render.methods.pin(this);
				$message.info('检测到中国大学MOOC空白页面，即将重定向修复...');
				setTimeout(() => {
					location.href = 'https://www.icourse163.org/';
				}, 3000);
			}
		})
	}
});

function waitForQuestion() {
	return new Promise<void>((resolve, reject) => {
		const interval = setInterval(() => {
			if (document.querySelector('.u-questionItem,[class*=questionBody]')) {
				clearInterval(interval);
				resolve();
			}
		}, 1000);
	});
}

function workAndExam(
	rp: RemotePage,
	type: 'chapter-test' | 'work' | 'exam',
	{ answererWrappers, redundanceWordsText, upload, stopSecondWhenFinish, answerSeparators }: CommonWorkOptions
) {
	CommonProject.scripts.workResults.methods.init({
		questionPositionSyncHandlerType: 'icourse'
	});

	const titleTransformWithImages = (titles: (HTMLElement | undefined)[]) => {
		const images: string[] = [];
		const text = removeRedundantWords(
			titles
				.filter((t) => !!t && (!!t.innerHTML || !!t.querySelector('img')))
				.map((t) => {
					if (t) {
						const extracted = extractTextWithImages(t);
						images.push(...extracted.images);
						return extracted.text.replace(/\s+/g, ' ').trim() || '';
					}
					return '';
				})
				.filter((t) => t.trim() !== '')
				.join(',')
				// /\u200B/g 排除不可见的空格
				.replace(/[\u200A-\u200F]/g, ''),
			redundanceWordsText.split('\n')
		);
		return { text, images };
	};
	const titleTransform = (titles: (HTMLElement | undefined)[]) => titleTransformWithImages(titles).text;
	const work_type = type;

	/** 新建答题器 */
	const worker = new HonghuWorker({
		root: type === 'exam' ? '[class*=questionBody]' : '.u-questionItem',
		elements: {
			title: type === 'exam' ? '[class*=questionInfo]' : '.j-title .j-richTxt',
			options: type === 'exam' ? '[class*=index-module__optionBody]' : '.choices li,.inputArea'
		},
		thread: 1,
		answerSeparators: answerSeparators.split(',').map((s) => s.trim()),
		/** 默认搜题方法构造器 */
		answerer: (elements, ctx) => {
			const titleExtracted = titleTransformWithImages(elements.title);
			const title = titleExtracted.text;
			if (title) {
				return CommonProject.scripts.apps.methods.searchAnswerInCaches(title, async () => {
					await $.sleep(5 * 1000);
					const optionExtracts = ctx.elements.options.map((o) => extractTextWithImages(o));
					return defaultAnswerWrapperHandler(
						answererWrappers,
						await buildAnswererEnv({
							answererWrappers,
							type: ctx.type || 'unknown',
							title,
							titleImages: titleExtracted.images,
							optionTexts: optionExtracts.map((r) => r.text),
							optionImages: optionExtracts.flatMap((r) => r.images)
						})
					);
				});
			} else {
				throw new Error('题目为空，请查看题目是否为空，或者忽略此题');
			}
		},
		work: {
			optionText: (option: HTMLElement) => extractTextWithImages(option).text,
			/** 自定义处理器 */
			async handler(type, answer, option) {
				if (type === 'judgement' || type === 'single' || type === 'multiple') {
					if (work_type === 'exam') {
						const input = option.querySelector('input');
						if (input && !input?.checked) {
							return await networkIdleRequire(rp, async () => {
								await $.sleep(1000);
								return input.click();
							});
						}
					}
					const text = option.querySelector('.f-richEditorText');
					const input = option.querySelector('input');
					if (input && !input?.checked && text) {
						await networkIdleRequire(rp, async () => {
							await $.sleep(1000);
							await rp.click(text);
						});
					}
				} else if (type === 'completion' && answer.trim()) {
					const textarea = option.querySelector('textarea');
					const id = textarea?.getAttribute('id')?.toString() || '';
					if (id && textarea?.value.trim() !== answer.trim()) {
						await networkIdleRequire(rp, async () => {
							await $.sleep(1000);
							await rp.click('#' + id);
							await rp.fill('#' + id, answer.trim());
						});
					}
				}
			}
		},
		onElementSearched(elements, root) {
			elements.options.forEach((el) => {
				const correct = el.querySelector<HTMLElement>('.u-icon-correct');
				const wrong = el.querySelector<HTMLElement>('.u-icon-wrong');
				if (correct) {
					correct.replaceWith('对');
				}
				if (wrong) {
					wrong.replaceWith('错');
				}
			});
		},
		/** 完成答题后 */
		onResultsUpdate(curr, _, res) {
			CommonProject.scripts.workResults.methods.setResults(simplifyWorkResult(res, titleTransform));

			if (curr.result?.finish) {
				CommonProject.scripts.apps.methods.addQuestionCacheFromWorkResult(simplifyWorkResult([curr], titleTransform));
			}
			CommonProject.scripts.workResults.methods.updateWorkStateByResults(res);
		}
	});

	worker
		.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug })
		.then(async (results) => {
			if (worker.isClose) {
				return;
			}
			if (type === 'chapter-test') {
				$msg_and_log('info', `答题完成，将等待 ${stopSecondWhenFinish} 秒后进行保存或提交。`);
				await $.sleep(stopSecondWhenFinish * 1000);
				if (worker.isClose) {
					return;
				}
				// 处理提交
				await worker.uploadHandler({
					type: upload,
					results,
					async callback(finishedRate, uploadable) {
						const content = `完成率 ${finishedRate.toFixed(2)}% :  ${
							uploadable ? '3秒后将自动提交' : '3秒后将自动跳过（没保存按钮）'
						} `;
						$console.info(content);
						$message.success({ content: content, duration: type === 'chapter-test' ? 10 : 0 });

						await $.sleep(3000);
						if (worker.isClose) {
							return;
						}
						if (uploadable) {
							// 先收起面板防止阻挡，元素无法通过移动脚本面板去点击
							CommonProject.scripts.render.methods.minimize();
							CommonProject.scripts.render.methods.setPosition(100, 200);

							const sumbit = document.querySelector('.j-submit');
							if (sumbit) {
								await rp.click(sumbit);
							} else {
								$msg_and_log('warn', '没有找到提交按钮，将跳过提交。');
							}
						}
					}
				});
			} else {
				$message.success({ content: '作业/考试完成，请自行检查后保存或提交。', duration: 0 });
			}

			worker.emit('done');
		})
		.catch((err) => {
			$message.error({ content: '答题程序发生错误 : ' + err.message, duration: 0 });
		});

	return worker;
}

async function watchMedia(playbackRate: number, volume: number) {
	return new Promise<void>((resolve, reject) => {
		// 部分用户视频加载很慢，这里等待一下
		waitForMedia()
			.then((video) => {
				video.playbackRate = playbackRate;
				video.volume = volume;

				state.currentMedia = video;

				playMedia(() => video?.play());

				video.onpause = async () => {
					if (!video?.ended) {
						video?.play();
					}
				};

				video.onended = () => {
					resolve();
				};
			})
			.catch(reject);
	});
}

async function readPPT(remotePage: RemotePage, readSpeed: number) {
	const reader = document.querySelector('.ux-pdf-reader');
	if (reader) {
		const total = parseInt(
			document
				.querySelector('.ux-h5pdfreader_container_footer_pages_total')
				?.childNodes[1]?.textContent?.replace(/\s/, '') || '0'
		);
		const start = parseInt(
			document.querySelector<HTMLInputElement>('.ux-h5pdfreader_container_footer_pages_in')?.value || '1'
		);
		for (let index = start; index < total + 1; index++) {
			const next = document.querySelector<HTMLElement>('.ux-h5pdfreader_container_footer_pages_next');
			if (next) {
				await remotePage.click(next);
			} else {
				$msg_and_log('error', '未找到PPT的下一页按钮！');
			}
			await $.sleep(readSpeed * 1000);
		}
	}
}

/** 新版（智慧慕课）PPT 阅读：文档渲染器换成了 mooc-docs-reader */
async function readPPT_v2(remotePage: RemotePage, readSpeed: number) {
	const reader = document.querySelector('.pdf-unit-reader, .pdf-unit-renderer');
	if (!reader) {
		return;
	}
	const [start, total] = (
		document.querySelector('.mooc-docs-reader__page-status')?.textContent?.split('/') || []
	).map((s) => parseInt(s.trim()) || 0);

	// 读不到总页数时退化成「一直翻到下一页按钮消失/禁用」，防止新版再改一次就完全不翻页
	const max = total || 200;
	for (let index = start || 1; index <= max; index++) {
		const next = document.querySelector<HTMLButtonElement>('button[aria-label="下一页"]');
		if (!next || next.disabled) {
			if (!total) {
				return;
			}
			$msg_and_log('error', '未找到PPT的下一页按钮！');
			return;
		}
		await remotePage.click(next);
		await $.sleep(readSpeed * 1000);
	}
}

/** 新版（智慧慕课）讨论区自动回复 */
async function discussion_v2(
	remotePage: RemotePage,
	discussionStrategy: typeof ICourseProject.scripts.study.cfg.discussionStrategy
) {
	if (discussionStrategy === 'not-reply') {
		return $msg_and_log('warn', '讨论自动回复功能已关闭（上方菜单栏-中国大学MOOC-学习设置中开启）。');
	}

	let res = '';
	const textList = Array.from(document.querySelectorAll<HTMLElement>('article.soft-shell.p-5 > p'));

	if (discussionStrategy === 'max-show-up') {
		const mapping = new Map<string, number>();
		for (const item of textList) {
			const text = item.textContent || '';
			mapping.set(text, (mapping.get(text) || 0) + 1);
		}
		res = [...mapping.entries()].sort((a, b) => b[1] - a[1])?.[0]?.[0] || '';
		if (!res) {
			$msg_and_log('error', '读取出现最多评论失败！');
		}
	} else if (discussionStrategy === 'max-fav') {
		const list = Array.from(document.querySelectorAll<HTMLElement>('article.soft-shell'));
		let max = 0;
		let maxEl = list[0];
		for (const item of list) {
			const num = parseInt(item.querySelector('button[aria-label="赞同"]')?.textContent || '0');
			if (num > max) {
				max = num;
				maxEl = item;
			}
		}
		res = maxEl?.querySelector('p.whitespace-pre-wrap')?.textContent || '';
		if (!res) {
			$msg_and_log('error', '读取最多点赞评论失败！');
		}
	} else if (discussionStrategy === 'use-newest') {
		res = textList[0]?.textContent || '';
		if (!res) {
			$msg_and_log('error', '读取最新评论失败！');
		}
	}

	const p = document.querySelector<HTMLDivElement>('.ql-editor p');
	const submit = document.querySelector<HTMLElement>('#forum-reply-form button[type="submit"]');
	if (p && submit) {
		p.innerText = res;
		await $.sleep(1000);
		await remotePage.click(submit);
		$message.info('提交回复成功！');
		await $.sleep(2000);
	} else {
		$msg_and_log('error', '获取评论输入框失败！');
	}
}

/** 新版（智慧慕课）随堂测验答题器 */
function chapter_v2(
	rp: RemotePage,
	{ answererWrappers, redundanceWordsText, upload, stopSecondWhenFinish, answerSeparators }: CommonWorkOptions
) {
	CommonProject.scripts.workResults.methods.init({
		questionPositionSyncHandlerType: 'icourse'
	});

	const titleTransformWithImages = (titles: (HTMLElement | undefined)[]) => {
		const images: string[] = [];
		const text = removeRedundantWords(
			titles
				.filter((t) => !!t && (!!t.innerHTML || !!t.querySelector('img')))
				.map((t) => {
					if (t) {
						const extracted = extractTextWithImages(t);
						images.push(...extracted.images);
						return extracted.text.replace(/\s+/g, ' ').trim() || '';
					}
					return '';
				})
				.filter((t) => t.trim() !== '')
				.join(',')
				// /\u200B/g 排除不可见的空格
				.replace(/[\u200A-\u200F]/g, ''),
			redundanceWordsText.split('\n')
		);
		return { text, images };
	};
	const titleTransform = (titles: (HTMLElement | undefined)[]) => titleTransformWithImages(titles).text;

	/** 新建答题器 */
	const worker = new HonghuWorker({
		root: '[data-testid="lesson-quiz-unit"] article',
		elements: {
			title: '.lesson-quiz-question-rich-text',
			options: 'label.cursor-pointer'
		},
		thread: 1,
		answerSeparators: answerSeparators.split(',').map((s) => s.trim()),
		/** 默认搜题方法构造器 */
		answerer: (elements, ctx) => {
			const titleExtracted = titleTransformWithImages(elements.title);
			const title = titleExtracted.text;
			if (title) {
				return CommonProject.scripts.apps.methods.searchAnswerInCaches(title, async () => {
					await $.sleep(5 * 1000);
					const optionExtracts = ctx.elements.options.map((o) => extractTextWithImages(o));
					return defaultAnswerWrapperHandler(
						answererWrappers,
						await buildAnswererEnv({
							answererWrappers,
							type: ctx.type || 'unknown',
							title,
							titleImages: titleExtracted.images,
							optionTexts: optionExtracts.map((r) => r.text),
							optionImages: optionExtracts.flatMap((r) => r.images)
						})
					);
				});
			} else {
				throw new Error('题目为空，请查看题目是否为空，或者忽略此题');
			}
		},
		work: {
			optionText: (option: HTMLElement) => extractTextWithImages(option).text,
			/** 自定义处理器 */
			async handler(type, answer, option) {
				if (type === 'judgement' || type === 'single' || type === 'multiple') {
					const input = option.querySelector('input');
					if (input && !input?.checked) {
						await $.sleep(1000);
						await rp.click(option);
					}
				} else if (type === 'completion' && answer.trim()) {
					const textarea = option.querySelector('textarea');
					const id = textarea?.getAttribute('id')?.toString() || '';
					if (id && textarea?.value.trim() !== answer.trim()) {
						await $.sleep(1000);
						await rp.click('#' + id);
						await rp.fill('#' + id, answer.trim());
					}
				}
			}
		},
		/** 完成答题后 */
		onResultsUpdate(curr, _, res) {
			CommonProject.scripts.workResults.methods.setResults(simplifyWorkResult(res, titleTransform));

			if (curr.result?.finish) {
				CommonProject.scripts.apps.methods.addQuestionCacheFromWorkResult(simplifyWorkResult([curr], titleTransform));
			}
			CommonProject.scripts.workResults.methods.updateWorkStateByResults(res);
		}
	});

	worker
		.doWork({ enable_debug: BackgroundProject.scripts.dev.cfg.enable_answerer_debug })
		.then(async (results) => {
			if (worker.isClose) {
				return;
			}
			$msg_and_log('info', `答题完成，将等待 ${stopSecondWhenFinish} 秒后进行保存或提交。`);
			await $.sleep(stopSecondWhenFinish * 1000);
			if (worker.isClose) {
				return;
			}
			// 处理提交
			await worker.uploadHandler({
				type: upload,
				results,
				async callback(finishedRate, uploadable) {
					const content = `完成率 ${finishedRate.toFixed(2)}% :  ${
						uploadable ? '3秒后将自动提交' : '3秒后将自动跳过（没保存按钮）'
					} `;
					$console.info(content);
					$message.success({ content: content, duration: 10 });

					await $.sleep(3000);
					if (worker.isClose) {
						return;
					}
					if (uploadable) {
						// 先收起面板防止阻挡，元素无法通过移动脚本面板去点击
						CommonProject.scripts.render.methods.minimize();
						CommonProject.scripts.render.methods.setPosition(100, 200);

						const submit = Array.from(document.querySelectorAll<HTMLElement>('button.bg-primary-600')).find(
							(e) => (e.textContent || '').trim() === '提交'
						);
						if (submit) {
							await rp.click(submit);
						} else {
							$msg_and_log('warn', '没有找到提交按钮，将跳过提交。');
						}
					}
				}
			});

			worker.emit('done');
		})
		.catch((err) => {
			$message.error({ content: '答题程序发生错误 : ' + err.message, duration: 0 });
		});

	return worker;
}

async function discussion(
	remotePage: RemotePage,
	discussionStrategy: typeof ICourseProject.scripts.study.cfg.discussionStrategy
) {
	if (discussionStrategy === 'not-reply') {
		return $msg_and_log('warn', '讨论自动回复功能已关闭（上方菜单栏-中国大学MOOC-学习脚本中开启）。');
	}

	let res = '';

	if (discussionStrategy === 'max-show-up') {
		const list = Array.from(document.querySelectorAll('.j-reply-all .f-pr .j-content'));
		const mapping = new Map();
		for (const item of list) {
			mapping.set(item.textContent, (mapping.get(item.textContent) || 0) + 1);
		}
		const content = [...mapping.entries()].sort((a, b) => b[1] - a[1])?.[0]?.[0];
		if (!content) {
			$msg_and_log('error', '读取出现最多评论失败！');
		}
		res = content;
	} else if (discussionStrategy === 'max-fav') {
		const list = Array.from(document.querySelectorAll('.j-reply-all .f-pr'));
		let max = 0;
		let maxEl = undefined as Element | undefined;
		for (const item of list) {
			const num = parseInt(item.querySelector('.bar .num')?.textContent || '0');
			if (num > max) {
				max = num;
				maxEl = item;
			}
		}
		const content = maxEl?.querySelector('.j-content')?.textContent || '';
		if (!content) {
			$msg_and_log('error', '读取最多点赞评论失败！');
		}
		res = content;
	} else if (discussionStrategy === 'use-newest') {
		const content = document.querySelector('.j-reply-all .f-pr .first .j-content')?.textContent || '';
		if (!content) {
			$msg_and_log('error', '读取最新评论失败！');
		}
		res = content;
	}

	const p = document.querySelector<HTMLDivElement>('.j-reply-add div.ql-editor.ql-blank p');
	if (p) {
		p.innerText = res;
		await $.sleep(1000);
		const submit = document.querySelector('.j-reply-add .editbtn');
		if (submit) {
			await remotePage.click(submit);
			$message.info('提交回复成功！');
		} else {
			$msg_and_log('error', '获取提交按钮失败！');
		}
		await $.sleep(2000);
	} else {
		$msg_and_log('error', '获取评论输入框失败！');
	}
}

/**
 * 执行回调，并且检测是否触发并发限制
 * 如果限制，等待一段时间后重新执行回调
 */
async function networkIdleRequire(rp: RemotePage, cb: () => void | Promise<void>) {
	await cb();
	// ux-modal  ux-modal-fadeIn
	const modal = await waitFor(() => document.querySelector('.ux-modal_content_content'), {
		check_period_ms: 200,
		timeout_seconds: 1
	});
	if (modal) {
		const msg = $message.warn('答题速度过快导致并发限制、3秒后再继续答题。');
		await rp.click('.ux-modal-btn');
		await $.sleep(3000);
		await cb();
		msg?.remove();
	}
}
