import { $message, $ui, Project, Script } from 'easy-us';
import { CommonProject } from './common';
import { $console } from './background';
import { emitExtensionEvent, EXT_SYNC_EVENTS } from '../utils/ext-sync';
import { setExtensionAutomation } from '../utils/automation-state';

/**
 * 继续教育在线学习平台（chinahrt.com，中国人事人才培训网各省站点）
 *
 * 与超星/职教最大的不同：播放器在**跨域 iframe** 里
 * （`videoadmin.chinahrt.com/videoPlay/playEncrypt?param=...`），进度由播放器自己
 * 每隔约 28 秒 POST 一次 `/videoPlay/takeRecordByToken`，请求体是加密串 ——
 * 也就是说进度无法伪造，只能让播放器老老实实播完。
 *
 * 平台还会检测快进：把 playbackRate 调大或拖动进度条，播放器会直接跳到
 * `error.html?m=请勿通过插件快进`，所以这个平台**只能 1 倍速、不能 seek**。
 *
 * 因此脚本只做三件事：
 *   1. 自动进入未学完的章节（课程详情页）
 *   2. 让播放器持续播放（自动播放 / 意外暂停后恢复 / 静音）
 *   3. 遇到人脸识别或播放器风控时暂停并提示用户手动处理
 * 换节由平台自己完成：播放器播完会 postMessage `{data:{code:'end'}}`，
 * 学习页收到后调 `getNextSection` 自动切下一节，脚本不插手，避免重复跳节。
 */

/** 我的课程（培训计划列表） */
const PLAN_URL = /chinahrt\.com\/.*#\/v_trainplan_list/;
/** 选课列表（计划下的课程） */
const COURSE_LIST_URL = /chinahrt\.com\/.*#\/v_selected_course/;
/** 课程详情（章节列表） */
const DETAIL_URL = /chinahrt\.com\/.*#\/v_courseDetails/;
/** 视频学习页 */
const STUDY_URL = /chinahrt\.com\/.*#\/v_video/;
/** 跨域播放器 iframe */
const PLAYER_URL = /^https?:\/\/videoadmin\.chinahrt\.com\/videoPlay/;
/** 播放器异常页（快进/风控拦截） */
const PLAYER_ERROR_URL = /^https?:\/\/videoadmin\.chinahrt\.com\/error\.html/;

/** 父子页面之间的私有消息，前缀避开平台的 snap / end */
const MSG_CONFIG = 'hh-config';
const MSG_HOLD = 'hh-hold';
const MSG_ERROR = 'hh-error';
const MSG_ENDED = 'hh-ended';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 当前 hash 路由上的查询参数（平台把参数全放在 # 后面） */
function hashQuery(): URLSearchParams {
	const i = location.hash.indexOf('?');
	return new URLSearchParams(i >= 0 ? location.hash.slice(i + 1) : '');
}

interface ChinahrtSection {
	id: string;
	name: string;
	studyProcess?: number | string;
	study_status?: string;
	total_time?: number;
	study_time?: number;
}

/**
 * 拉课程目录。
 *
 * 页面上只渲染章节标题，sectionId 只存在于接口响应里；而进入学习页必须带 sectionId，
 * 所以这里直接调 `courseDetail`（同源、带 cookie，`hrttoken` 从 sessionStorage 取）。
 * 走接口而不是点 DOM 还有一个好处：章节点击在真实浏览器里是 `window.open` 开新标签，
 * 脚本主动点会被弹窗拦截；直接改 hash 在同一标签内跳转，稳定得多。
 */
async function fetchSections(courseId: string, trainplanId: string, platformId: string): Promise<ChinahrtSection[]> {
	const token = sessionStorage.getItem('jwtToken') || '';
	const qs = new URLSearchParams({
		courseId,
		trainplanId,
		platformId: platformId || sessionStorage.getItem('platformId') || '',
		t: String(Date.now())
	});
	const res = await fetch('/gp6/lms/stu/course/courseDetail?' + qs.toString(), {
		headers: token ? { hrttoken: token } : {},
		credentials: 'include'
	}).then((r) => r.json());
	const chapters: any[] = res?.data?.course?.chapter_list || [];
	const list: ChinahrtSection[] = [];
	for (const chapter of chapters) {
		for (const section of chapter.section_list || []) list.push(section);
	}
	return list;
}

/** 学完与否：接口给的是 0-100 的百分比 */
const isSectionDone = (s: ChinahrtSection) => Number(s.studyProcess || 0) >= 100;

const LAST_SECTION_KEY = 'chinahrt.lastSection';
const LAST_COURSE_KEY = 'chinahrt.lastCourse';

function readLast(key: string): { id: string; at: number } | null {
	try {
		const raw = sessionStorage.getItem(key);
		return raw ? JSON.parse(raw) : null;
	} catch {
		return null;
	}
}

function writeLast(key: string, id: string) {
	try {
		sessionStorage.setItem(key, JSON.stringify({ id, at: Date.now() }));
	} catch {}
}

/**
 * 防死循环：刚进入过的节/课程，短时间内不再自动进入。
 *
 * 平台的进度不是实时回写的（28 秒一次上报 + 接口有缓存），「刚学完」的节在
 * 目录接口里可能还显示 49%，如果无脑挑第一个未完成项，就会在同一节上反复重播。
 * 所以按「最近进入过」做一次排除；全被排除时宁可停下提示，也不空转。
 */
const isRecent = (last: { id: string; at: number } | null, id: string, ms: number) =>
	!!last && last.id === id && Date.now() - last.at < ms;

/**
 * 找到 v_video 页面的 Vue 组件实例。
 *
 * 脚本运行在页面的主世界（`world: 'MAIN'`），所以能摸到 Vue 2 挂在 DOM 上的
 * `__vue__`。这条链子是**唯一**能拿到「真正在播哪一节」的地方：
 * 平台换节走的是组件方法 `openVideoBySectionId(id)` → `this.sectionId = id; this.loadPage()`，
 * 全程**不 push 路由**，`location.hash` 会一直停在进入课程时的那一节。
 */
function findSectionVm(): any {
	let root: any = null;
	try {
		root = (document.querySelector('#app') as any)?.__vue__ || null;
	} catch {
		root = null;
	}
	if (!root) return null;

	const seen = new Set<any>();
	const stack: any[] = [root];
	while (stack.length) {
		const vm = stack.pop();
		if (!vm || seen.has(vm)) continue;
		seen.add(vm);
		const data = vm.$data;
		if (data && typeof data.sectionId === 'string' && data.sectionId) return vm;
		for (const child of vm.$children || []) stack.push(child);
	}
	return null;
}

/**
 * 当前真正在播的 sectionId。
 *
 * 只读 hash 会拿到「进入这门课时的第一节」：平台自动换到第三节之后 hash 还是第一节，
 * 于是「平台到底动没动」永远判成没动，脚本就会拿第一节去要下一节（→ 第二节），
 * 把已经播到第三节的课程又拽回第二节，形成死循环。
 */
function currentSectionId(): string {
	try {
		const live = findSectionVm()?.$data?.sectionId;
		if (typeof live === 'string' && live) return live;
	} catch {}
	return hashQuery().get('sectionId') || '';
}

/**
 * 让平台换到指定章节。
 *
 * 优先调组件自己的 `openVideoBySectionId`（和平台自动换节、用户点目录完全同一条路），
 * 播放器会正确重建、进度也按新节上报。
 *
 * 兜底才改 hash 再整页刷新：因为组件没有 `$route` 监听，光改 hash 播放器**不会**动，
 * 不刷新等于什么都没做。
 */
function applySection(nextId: string): 'vm' | 'reload' {
	const vm = findSectionVm();
	if (vm && typeof vm.openVideoBySectionId === 'function') {
		try {
			vm.openVideoBySectionId(nextId);
			return 'vm';
		} catch (e) {
			$console.warn('调用平台换节接口失败，退回整页刷新：' + (e as Error)?.message);
		}
	}

	const q = hashQuery();
	q.set('sectionId', nextId);
	location.hash = '#/v_video?' + q.toString();
	location.reload();
	return 'reload';
}

/** 课程名：学习页在目录顶部，详情页在标题区，都读不到才退回页面标题 */
function currentCourseName() {
	const selectors = ['.video-catalog .catalog .ul > a', '.course-name', '.course-detail h2', '.course-detail h3'];
	for (const selector of selectors) {
		const text = (document.querySelector<HTMLElement>(selector)?.innerText || '').replace(/\s+/g, ' ').trim();
		if (text.length >= 4 && text.length <= 60) return text;
	}
	return (document.title || '').trim().slice(0, 120);
}

/**
 * 通知桌面端「这门课学完了」。
 *
 * 走的是桌面端与扩展约定的 `hh-ext-sync` 通道（和超星同一套）：桌面端收到
 * `course-finished` 就能直接判完成、关掉课程标签、进下一门，不用再靠
 * 「目录全绿 + 安静几分钟」去猜。失败只影响这一次通知，不能影响刷课本身。
 */
function reportCourseFinished() {
	try {
		emitExtensionEvent(EXT_SYNC_EVENTS.COURSE_FINISHED, {
			course: currentCourseName(),
			url: location.href
		});
	} catch (e) {
		$console.warn('上报课程完成事件失败：' + ((e as Error)?.message || e));
	}
}

/** 同标签跳到学习页（不需要 popup，也不会被拦截） */
function enterSection(courseId: string, trainplanId: string, platformId: string, section: ChinahrtSection) {
	const qs = new URLSearchParams({
		courseId,
		trainplanId,
		platformId: platformId || sessionStorage.getItem('platformId') || '',
		sectionId: section.id,
		sectionName: section.name
	});
	location.hash = '#/v_video?' + qs.toString();
}

/**
 * 主动切下一节（兜底）。
 *
 * 正常情况平台自己会切：播放器播完给父页面发 `{data:{code:'end'}}`，学习页收到后
 * 调 getNextSection 换节。但这条链路依赖播放器那条 postMessage —— 一旦它没发出来
 * （切清晰度重建 video、播放器内部异常、页面被切后台），画面就停在最后一帧不动了。
 * 所以脚本自己再兜一层：收到 ended 后先等 8 秒，平台没动才主动调接口换节。
 *
 * 接口：GET /gp6/lms/stu/course/getNextSection?courseId&trainplanId&curSectionId&platformId
 * 返回 { nextSectionId, needAppraise, naireId }；最后一节 nextSectionId 为空或 -1。
 */
async function goNextSection(): Promise<'switched' | 'finished' | 'failed'> {
	const q = hashQuery();
	const courseId = q.get('courseId') || '';
	const trainplanId = q.get('trainplanId') || '';
	const platformId = q.get('platformId') || sessionStorage.getItem('platformId') || '';
	/** 必须取组件里的实时值：hash 里的 sectionId 从进入课程起就不再更新 */
	const curSectionId = currentSectionId();
	if (!courseId || !trainplanId || !curSectionId) return 'failed';

	const token = sessionStorage.getItem('jwtToken') || '';
	let data: any = null;
	try {
		const res = await fetch(
			'/gp6/lms/stu/course/getNextSection?' +
				new URLSearchParams({ courseId, trainplanId, platformId, curSectionId, t: String(Date.now()) }),
			{ headers: token ? { hrttoken: token } : {}, credentials: 'include' }
		).then((r) => r.json());
		data = res?.data;
	} catch (e) {
		$console.warn('获取下一节失败：' + (e as Error)?.message);
		return 'failed';
	}
	if (!data) return 'failed';

	const nextId = String(data.nextSectionId || '');
	if (!nextId || nextId === '-1' || nextId === curSectionId) {
		/*
		 * 没有下一节了。但「最后一节」不等于「整门课学完」：用户可能乱序点播过。
		 * 所以按目录核一遍 —— 当前节排除在外，它刚播完，进度要等 28 秒那轮上报才回写，
		 * 拿它当判据会永远不满足。
		 */
		const needManual = !!(data.needAppraise || data.naireId);
		let allOthersDone = false;
		try {
			const sections = await fetchSections(courseId, trainplanId, platformId);
			const others = sections.filter((s) => s.id !== curSectionId);
			allOthersDone = others.length > 0 && others.every(isSectionDone);
		} catch {}

		if (needManual) {
			$message.warn('本课程已学完，还需完成课程评估/问卷（做完可手动返回课程列表）');
			$console.log('课程已学完，等待用户完成评估/问卷');
			return 'finished';
		}

		if (!allOthersDone) {
			$message.warn('已到最后一节，但目录里仍有未完成的章节，请检查目录');
			return 'finished';
		}

		reportCourseFinished();
		$message.success('本课程已学完，3 秒后返回课程列表');
		$console.log('本课程已学完：' + currentCourseName());
		setTimeout(() => {
			location.hash = '#/v_selected_course?' + new URLSearchParams({ trainplanId, platformId }).toString();
		}, 3000);
		return 'finished';
	}

	const sections = await fetchSections(courseId, trainplanId, platformId).catch(() => []);
	const next = sections.find((s) => s.id === nextId);
	$console.log('平台没有自动换节，脚本接管：' + (next?.name || nextId));
	applySection(nextId);
	return 'switched';
}

const isChinahrtOrigin = (origin: string) => {
	try {
		return /(^|\.)chinahrt\.com$/i.test(new URL(origin).hostname);
	} catch {
		return false;
	}
};

/** 等待 iframe 内的 video（懒加载的播放器可能几百毫秒后才出现） */
function waitVideo(timeout = 30000): Promise<HTMLVideoElement> {
	return new Promise((resolve, reject) => {
		const start = Date.now();
		const timer = setInterval(() => {
			const video = document.querySelector('video');
			if (video && video.readyState >= 1) {
				clearInterval(timer);
				resolve(video);
			} else if (Date.now() - start > timeout) {
				clearInterval(timer);
				reject(new Error('播放器加载超时'));
			}
		}, 500);
	});
}

/**
 * 播放器 iframe 内的守护。
 *
 * 每 3 秒重新取一次 `video`：切线路/切清晰度时 DPlayer 会把 video 元素重建，
 * 抓着旧引用会导致「看起来在守护、其实没管到」。
 * 只做静音与续播，绝不改 playbackRate、绝不 seek —— 平台会判定为「插件快进」。
 */
function startPlayerGuard() {
	let holdUntil = 0;
	const config = { mute: true, autoPlay: true };
	let ready = false;

	window.addEventListener('message', (e) => {
		if (!isChinahrtOrigin(e.origin)) return;
		const data: any = e.data || {};
		if (data.code === MSG_CONFIG) {
			if (typeof data.mute === 'boolean') config.mute = data.mute;
			if (typeof data.autoPlay === 'boolean') config.autoPlay = data.autoPlay;
		} else if (data.code === MSG_HOLD) {
			// 人脸识别/风控期间交给用户手动操作，守护先停手
			holdUntil = Date.now() + (Number(data.ms) || 60000);
		}
	});

	/** iframe 内没有主页面面板，日志只写控制台；用 try 兜一下更保险 */
	const log = (msg: string) => {
		try {
			$console.log(msg);
		} catch {
			console.log('[鸿鹄易学] ' + msg);
		}
	};

	waitVideo(60000)
		.then(() => {
			ready = true;
			log('播放器已就绪，开始守护（1 倍速、自动续播）');
		})
		.catch(() => {
			log('播放器迟迟没有出现，继续等待…');
		});

	/** 给每个 video 只绑一次 ended：切清晰度会把元素重建，需要重新绑 */
	const endedBound = new WeakSet<HTMLVideoElement>();

	setInterval(() => {
		const video = document.querySelector('video');
		if (!video) return;
		if (video.muted !== config.mute) video.muted = config.mute;

		if (!endedBound.has(video)) {
			endedBound.add(video);
			video.addEventListener('ended', () => {
				// 先把「播完了」告诉学习页，由它判断要不要兜底换节
				window.parent.postMessage({ code: MSG_ENDED }, '*');
			});
		}

		if (Date.now() < holdUntil) return;
		if (config.autoPlay && video.paused && !video.ended) {
			video.play().catch(() => {
				// 没有用户手势时会被自动播放策略拦截，等用户点一下页面即可
			});
		}
		if (!ready && video.readyState >= 1) {
			ready = true;
			log('播放器已就绪，开始守护（1 倍速、自动续播）');
		}
	}, 3000);
}

export const ChinahrtProject = Project.create({
	name: '继续教育在线学习平台',
	domains: ['chinahrt.com'],
	scripts: {
		guide: new Script({
			name: '使用提示',
			matches: [['我的课程', PLAN_URL]],
			namespace: 'chinahrt.guide',
			configs: {
				notes: {
					defaultValue: $ui.notes([
						'点击「继续学习」进入课程，脚本会自动打开第一个未学完的章节',
						'本平台禁止倍速与快进，请保持 1 倍速；脚本不会为你改速度',
						'弹出人脸识别时脚本会暂停，请手动完成验证后继续',
						'学习期间请保持页面在前台，切屏可能被平台判定异常'
					]).outerHTML
				}
			},
			oncomplete() {
				CommonProject.scripts.render.methods.pin(this);
			}
		}),

		/** 选课列表：只在没有桌面端调度时才自己往下进课 */
		courseList: new Script({
			name: '继续教育-课程列表',
			matches: [['选课列表', COURSE_LIST_URL]],
			namespace: 'chinahrt.course.list',
			configs: {
				/**
				 * 默认关：批量刷课统一交给桌面端调度
				 *
				 * 桌面端读课程列表时也停在这一页（`listCourses` 要抽卡片、还要在上面
				 * 打 `data-hh-course` 标记）。脚本要是 2 秒后自己 `location.hash` 跳走，
				 * 列表页就被顶掉，「选择要刷的课程」永远读到 0 门；就算读到了，
				 * 进哪一门也会和桌面端的队列打架。
				 *
				 * 所以这里默认不抢。纯扩展环境没有桌面端调度，想要它自己一门门往下刷
				 * 时再手动勾上 —— 那条通道仍然保留。
				 */
				autoEnterCourse: {
					label: '自动进入未学完课程（无桌面端时可开）',
					attrs: { type: 'checkbox' },
					defaultValue: false
				},
				notes: {
					defaultValue: $ui.notes([
						'默认关闭：批量刷课由桌面端统一调度（选择要刷的课程 / 定时批量）',
						'没有桌面端、只用扩展时，勾上它可以自己一门门往下刷',
						'按接口里的 learnPercent 挑选第一门未学完的课程',
						'直播课（ifLive）会被跳过，直播无法后台播放'
					]).outerHTML
				}
			},
			async oncomplete() {
				CommonProject.scripts.render.methods.pin(this);
				if (!this.cfg.autoEnterCourse) return;

				const q = hashQuery();
				const trainplanId = q.get('trainplanId') || '';
				const platformId = q.get('platformId') || sessionStorage.getItem('platformId') || '';
				if (!trainplanId) return;

				// 给用户留 2 秒看清列表，也顺便等页面自身的接口把课程渲染出来
				await sleep(2000);

				const token = sessionStorage.getItem('jwtToken') || '';
				const qs = new URLSearchParams({
					trainplanId,
					platformId,
					curPage: '1',
					pageSize: '100',
					selectCourseClassId: '',
					classType: '',
					learnFinish: '',
					sortField: '1',
					sortType: 'DESC',
					t: String(Date.now())
				});

				let list: any[] = [];
				for (let i = 0; i < 3 && !list.length; i++) {
					try {
						const res = await fetch('/gp6/lms/stu/trainplanCourseHandle/selected_course?' + qs.toString(), {
							headers: token ? { hrttoken: token } : {},
							credentials: 'include'
						}).then((r) => r.json());
						list = res?.data?.courseStudyList || [];
					} catch (e) {
						$console.warn('读取课程列表失败，重试…');
					}
					if (!list.length) await sleep(1000);
				}

				if (!list.length) {
					$message.warn('没有读到课程列表，请稍后手动进入');
					return;
				}

				const pending = list.filter((c) => Number(c.learnPercent || 0) < 100 && !c.ifLive);
				if (!pending.length) {
					$message.success('该计划下的课程都已学完');
					return;
				}

				const last = readLast(LAST_COURSE_KEY);
				const target = pending.find((c) => !isRecent(last, c.courseId, 5 * 60 * 1000));
				if (!target) {
					$message.warn('刚学完的课程进度还没同步，稍后再试');
					return;
				}

				writeLast(LAST_COURSE_KEY, target.courseId);
				$console.log('自动进入课程：' + target.courseName);
				location.hash =
					'#/v_courseDetails?' +
					new URLSearchParams({
						courseId: target.courseId,
						trainplanId,
						platformId,
						fromPage: 'selected'
					}).toString();
			}
		}),

		/** 课程详情：自动进入第一个未学完的章节 */
		courseDetail: new Script({
			name: '继续教育-课程详情',
			matches: [['课程详情', DETAIL_URL]],
			namespace: 'chinahrt.course.detail',
			configs: {
				autoEnter: {
					label: '自动进入未学章节',
					attrs: { type: 'checkbox' },
					defaultValue: true
				}
			},
			async oncomplete() {
				CommonProject.scripts.render.methods.pin(this);
				if (!this.cfg.autoEnter) return;

				const q = hashQuery();
				const courseId = q.get('courseId') || '';
				const trainplanId = q.get('trainplanId') || '';
				const platformId = q.get('platformId') || sessionStorage.getItem('platformId') || '';
				if (!courseId || !trainplanId) return;

				let sections: ChinahrtSection[] = [];
				for (let i = 0; i < 8 && !sections.length; i++) {
					try {
						sections = await fetchSections(courseId, trainplanId, platformId);
					} catch (e) {
						$console.warn('读取课程目录失败，重试…');
					}
					if (!sections.length) await sleep(800);
				}

				if (!sections.length) {
					$message.warn('没有读到课程目录，请确认课程已选中');
					return;
				}

				const pending = sections.filter((s) => !isSectionDone(s));
				if (!pending.length) {
					$message.success('本课程已学完，返回课程列表');
					reportCourseFinished();
					// 学完了就回选课列表，交给列表脚本挑下一门
					location.hash =
						'#/v_selected_course?' + new URLSearchParams({ trainplanId, platformId }).toString();
					return;
				}

				const last = readLast(LAST_SECTION_KEY);
				const next = pending.find((s) => !isRecent(last, s.id, 3 * 60 * 1000));
				if (!next) {
					// 只剩刚播过的那一节：大概率进度还没回写，别原地重播
					$message.warn('本节进度尚未同步，等几分钟再继续');
					return;
				}

				writeLast(LAST_SECTION_KEY, next.id);
				$console.log('自动进入章节：' + (next.name || ''));
				enterSection(courseId, trainplanId, platformId, next);
			}
		}),

		/** 视频学习页：下发配置、处理人脸识别与播放器风控 */
		study: new Script({
			name: '继续教育-视频学习',
			matches: [['视频学习页', STUDY_URL]],
			namespace: 'chinahrt.study',
			configs: {
				mute: {
					label: '静音播放',
					attrs: { type: 'checkbox' },
					defaultValue: true
				},
				autoPlay: {
					label: '自动播放（暂停后自动恢复）',
					attrs: { type: 'checkbox' },
					defaultValue: true
				},
				notes: {
					defaultValue: $ui.notes([
						'进度由平台播放器自己上报，脚本只负责让它一直播',
						'平台会检测快进，脚本不会修改倍速或拖动进度',
						'播放器提示「请勿通过插件快进」时说明被风控，请手动重新进入本节',
						'人脸识别弹窗需要你本人完成，脚本会暂停 3 分钟等你'
					]).outerHTML
				}
			},
			oncomplete() {
				CommonProject.scripts.render.methods.pin(this);

				/**
				 * 上报「正在学习」：桌面端的光效靠这条状态常显。
				 *
				 * 只上报 course-finished 的话，覆盖层只在进课那一下亮几秒，
				 * 之后没有常显来源就被清掉了 —— 继续教育播放页看着就是「没有光效」。
				 * 有状态来源后，静默 5 秒会自动转成静态蓝色渐变，和超星 / 智慧树一致。
				 */
				setExtensionAutomation(true, '继续教育课程学习');

				const getIframe = () => document.querySelector<HTMLIFrameElement>('.video-container iframe');

				/** 把开关同步给跨域 iframe 里的播放器脚本 */
				const syncConfig = () => {
					getIframe()?.contentWindow?.postMessage(
						{ code: MSG_CONFIG, mute: !!this.cfg.mute, autoPlay: !!this.cfg.autoPlay },
						'*'
					);
				};
				/** 让播放器守护暂时停手（人脸识别 / 风控） */
				const holdPlayer = (ms: number) => {
					getIframe()?.contentWindow?.postMessage({ code: MSG_HOLD, ms }, '*');
				};

				/**
				 * 播完后的兜底换节。
				 *
				 * 平台自己会切（播放器发 end → 学习页调 getNextSection → 组件换节），这里先让 8 秒，
				 * 再核一次「当前节」变没变 —— 动了就什么都不做，避免两边都切、一次跳过两节。
				 *
				 * 判据必须是 `currentSectionId()`（组件里的实时值），不能用 hash：
				 * 平台换节不 push 路由，hash 永远停在进入课程时的那一节，拿它比对会
				 * 恒等成立，于是每播完一节都把课程拽回第二节，整门课永远学不完。
				 *
				 * 平台那边是异步请求 + 重建播放器，慢的时候 >8 秒，所以再等一轮复查，
				 * 宁可晚一点接管，也不要和平台抢着跳。
				 */
				let endedTimer: any = null;
				/** 路由已经切走（含本脚本自己跳回列表）：之后不要再动播放器 */
				let disposed = false;
				const watchEnded = () => {
					if (endedTimer || disposed) return;
					const sectionId = currentSectionId();
					endedTimer = setTimeout(async () => {
						if (disposed || currentSectionId() !== sectionId) {
							endedTimer = null;
							return;
						}
						await sleep(6000);
						if (disposed || currentSectionId() !== sectionId) {
							endedTimer = null;
							return;
						}
						endedTimer = null;
						try {
							await goNextSection();
						} catch (e) {
							$console.warn('换节失败：' + ((e as Error)?.message || e));
						}
					}, 8000);
				};

				syncConfig();
				this.onConfigChange('mute', syncConfig);
				this.onConfigChange('autoPlay', syncConfig);
				const syncTimer = setInterval(syncConfig, 5000);

				window.addEventListener('message', (e) => {
					if (!isChinahrtOrigin(e.origin)) return;
					const data: any = e.data || {};

					// 脚本自己的告警（来自播放器 iframe）
					if (data.code === MSG_ERROR) {
						holdPlayer(5 * 60 * 1000);
						$message.error('播放器被平台拦截：' + (data.message || '未知原因') + '。请手动重新进入本节。');
						$console.error('播放器风控：' + (data.message || '未知原因'));
						return;
					}

					// 播放器告诉我们「这一节播完了」：先给平台 8 秒自己切，没动就脚本接管
					if (data.code === MSG_ENDED) {
						watchEnded();
						return;
					}

					// 平台的播放器消息：{ data: { code: 'snap' | 'end' } }
					const inner = data.data;
					if (!inner || typeof inner !== 'object') return;
					if (inner.code === 'snap') {
						holdPlayer(3 * 60 * 1000);
						$message.warn('平台要求人脸识别，脚本已暂停，请手动完成验证');
						$console.warn('触发人脸识别，暂停自动播放');
					} else if (inner.code === 'end') {
						$console.log('本节播放完成，等待平台自动切换下一节…');
						/*
						 * 也在这里排一次兜底：`end` 是平台自己认的「播完」信号，
						 * 比 iframe 里 video 的 ended 更可靠 —— 万一播放器在结束瞬间
						 * 就把 video 元素拆了，我们那条 ended 监听收不到。
						 * `watchEnded` 自带去重，两边都触发也只会排一次。
						 */
						watchEnded();
					}
				});

				// 离开页面时停掉定时器，避免路由切换后残留
				this.onbeforeunload = () => {
					disposed = true;
					clearInterval(syncTimer);
					if (endedTimer) clearTimeout(endedTimer);
					/** 路由切走 / 关页：结束状态来源，光效随之熄灭 */
					setExtensionAutomation(false, '继续教育课程学习');
					return undefined;
				};
			}
		}),

		/** 跨域播放器：只负责让视频一直播，不产生任何界面 */
		player: new Script({
			name: '继续教育-播放器',
			hideInPanel: true,
			matches: [
				['播放器', PLAYER_URL],
				['播放器异常', PLAYER_ERROR_URL]
			],
			namespace: 'chinahrt.player',
			onstart() {
				// 异常页（快进/风控）：把平台文案转给学习页提示用户
				if (PLAYER_ERROR_URL.test(location.href)) {
					const message = new URLSearchParams(location.search).get('m') || '播放器加载失败';
					window.parent.postMessage({ code: MSG_ERROR, message }, '*');
					return;
				}
				if (!PLAYER_URL.test(location.href)) return;
				startPlayerGuard();
			}
		})
	}
});
