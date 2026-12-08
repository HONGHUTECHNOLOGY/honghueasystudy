<template>
	<a-card class="plan-card">
		<template #title>
			<div class="d-flex align-items-center gap-2">
				<Icon
					type="smart_toy"
					:size="18"
				/>
				<span>自动刷课</span>
				<a-tag
					v-if="plan.study.courses.length > 1"
					size="small"
					color="green"
				>
					批量 · {{ plan.study.courses.length }} 门
				</a-tag>
				<a-tag
					v-if="plan.schedule.enabled"
					size="small"
					color="arcoblue"
				>
					定时中
				</a-tag>
			</div>
		</template>

		<template #extra>
			<a-tooltip
				content="自动刷课会在每次启动浏览器（含定时启动）后，等登录脚本跑完，自动进入下面记住的课程；进课后按「进课后」那一项打开章节 / 作业 / 考试。真正的学习与作答由扩展里的脚本接管。"
				position="left"
			>
				<Icon
					type="help"
					class="text-secondary"
				/>
			</a-tooltip>
		</template>

		<!-- ① 自动进入课程 -->
		<div class="row">
			<div class="row-label">
				<span>进课后自动学习</span>
				<a-switch
					v-model="plan.study.enabled"
					size="small"
					:disabled="!plan.study.courses.length"
				/>
			</div>
			<div class="row-body">
				<template v-if="plan.study.courses.length">
					<div class="course">
						<a-tag
							v-if="plan.study.courses.length === 1 && plan.study.courses[0].label"
							size="small"
							color="arcoblue"
						>
							{{ plan.study.courses[0].label }}
						</a-tag>
						<span
							class="course-name"
							:title="selectedNames"
						>
							{{
								plan.study.courses.length > 1
									? `${plan.study.courses[0].name} 等 ${plan.study.courses.length} 门`
									: plan.study.courses[0].name
							}}
						</span>
						<a-tag
							v-if="plan.study.courses.length > 1"
							size="small"
							color="gray"
						>
							已刷完 {{ doneCount }} 门
						</a-tag>
						<a-button
							size="mini"
							type="text"
							@click="clearCourse"
						>
							清除
						</a-button>
					</div>
				</template>
				<div
					v-else
					class="text-secondary"
					style="font-size: 12px"
				>
					还没有选择课程。浏览器登录后点下面的按钮选课（可多选，默认全选），之后每次启动都会按顺序自动刷。
				</div>

				<a-space class="mt-2">
					<a-button
						size="mini"
						type="outline"
						:loading="picking || launching"
						@click="openPicker"
					>
						<template #icon><icon-book /></template>
						{{ plan.study.courses.length ? '重新选择课程' : '选择要刷的课程（可多选）' }}
					</a-button>
					<a-button
						size="mini"
						:disabled="!plan.study.courses.length || busy"
						:loading="busy"
						@click="runNow"
					>
						<template #icon><icon-play-arrow /></template>
						立即执行一次
					</a-button>
					<a-button
						size="mini"
						status="warning"
						:disabled="!running || busy"
						@click="pause"
					>
						<template #icon><icon-pause /></template>
						暂停
					</a-button>
					<a-button
						v-if="plan.study.done.length"
						size="mini"
						type="text"
						status="danger"
						@click="clearDone"
					>
						清除刷课记录（{{ plan.study.done.length }}）
					</a-button>
				</a-space>

				<!-- 进课后做什么：只有超星有章节/作业/考试三套目录 -->
				<div
					v-if="catalogVisible"
					class="d-flex align-items-center gap-2 mt-2"
				>
					<span style="font-size: 12px">进课后</span>
					<a-select
						v-model="plan.study.target"
						size="small"
						style="width: 210px"
						:disabled="!plan.study.courses.length"
					>
						<a-option value="none">只进课程</a-option>
						<a-option value="chapter">章节：自动往下刷</a-option>
						<a-option value="work">作业：打开第一份待做</a-option>
						<a-option value="exam">考试：打开第一场可考</a-option>
					</a-select>
				</div>
			</div>
		</div>

		<!-- ② 每日定时 -->
		<a-divider class="mt-3 mb-2" />

		<div class="row">
			<div class="row-label">
				<span>每日定时</span>
				<a-switch
					v-model="plan.schedule.enabled"
					size="small"
				/>
			</div>
			<div class="row-body">
				<div class="d-flex align-items-center gap-2 flex-wrap">
					<span style="font-size: 12px">每天</span>
					<a-time-picker
						v-model="plan.schedule.startTime"
						size="small"
						format="HH:mm"
						:allow-clear="false"
						style="width: 96px"
					/>
					<span
						class="text-secondary"
						style="font-size: 11px"
					>
						启动
					</span>
				</div>

				<div class="mt-2">
					<a-checkbox-group
						:model-value="plan.schedule.days"
						size="small"
						@change="(value) => (plan.schedule.days = (value as number[]).slice().sort((a, b) => a - b))"
					>
						<a-checkbox
							v-for="(label, index) of WEEK_LABELS"
							:key="index"
							:value="index"
						>
							{{ label }}
						</a-checkbox>
					</a-checkbox-group>
					<div
						class="text-secondary mt-1"
						style="font-size: 11px"
					>
						不勾选=每天
					</div>
				</div>

				<div class="d-flex align-items-center gap-2 mt-2 flex-wrap">
					<span style="font-size: 12px">结束后</span>
					<a-select
						v-model="plan.schedule.endAction"
						size="small"
						style="width: 148px"
					>
						<a-option value="pause">暂停刷课</a-option>
						<a-option value="pause-close">暂停并关闭浏览器</a-option>
						<a-option value="close">直接关闭浏览器</a-option>
						<a-option value="none">不处理</a-option>
					</a-select>

					<span style="font-size: 12px">单次最多</span>
					<a-input-number
						v-model="plan.schedule.maxMinutes"
						size="small"
						:min="0"
						:max="1440"
						:step="10"
						style="width: 100px"
					/>
					<span class="text-secondary">分钟（0=不限；进课后开始计时）</span>
				</div>

				<!-- 错过了开始时间还跑不跑：默认不跑，避免中午打开软件时突然开始刷课 -->
				<div class="d-flex align-items-center gap-1 mt-2">
					<a-checkbox
						v-model="plan.schedule.catchUp"
						size="small"
					>
						错过开始时间也补执行
					</a-checkbox>
					<a-tooltip
						:content="`关闭（默认）：只在开始时间后 ${SCHEDULE_GRACE_MINUTES} 分钟内启动；再晚就跳过当天，等下一次定时。开启：只要还在当天窗口内，任何时候打开软件都会补执行。同一平台的多门课会排队依次跑，不会同时启动。`"
						position="top"
					>
						<Icon
							type="help"
							class="text-secondary"
							:size="13"
						/>
					</a-tooltip>
				</div>

				<div
					class="text-secondary mt-2"
					style="font-size: 11px; line-height: 1.6"
				>
					{{ scheduleSummary(plan.schedule) }}
					<template v-if="plan.schedule.enabled">
						<br />
						下次自动启动：{{ nextText }}
					</template>
				</div>
			</div>
		</div>

		<!-- ③ 课程内容（只有超星有这套三栏目录） -->
		<template v-if="catalogVisible">
			<div class="d-flex align-items-center justify-content-between mt-3 mb-2">
				<span class="d-flex align-items-center gap-2">
					课程内容
					<a-tag
						v-if="!courseReady"
						size="small"
						color="gray"
					>
						未进入课程
					</a-tag>
				</span>
				<a-button
					size="mini"
					:disabled="!courseReady"
					:loading="catalogLoading"
					@click="reloadCatalog"
				>
					读取
				</a-button>
			</div>

			<a-radio-group
				v-model="catalogKind"
				type="button"
				size="mini"
				:disabled="!courseReady"
				@change="onKindChange"
			>
				<a-radio value="chapter"> 章节 </a-radio>
				<a-radio value="work"> 作业 </a-radio>
				<a-radio value="exam"> 考试 </a-radio>
			</a-radio-group>

			<!-- 没进课程页：三个目录在课程页里才有入口，先置灰并说清怎么放开 -->
			<p
				v-if="!courseReady"
				class="text-secondary"
				style="font-size: 12px; margin: 8px 0 0"
			>
				{{ catalogLockedText }}
			</p>

			<!-- 章节的主操作：往下刷，而不是挑某一节 -->
			<a-button
				v-if="catalogKind === 'chapter' && courseReady"
				long
				type="primary"
				size="small"
				style="margin-top: 8px"
				:loading="advancing"
				@click="doAdvance"
			>
				从当前进度继续刷
			</a-button>

			<p
				v-if="courseReady && catalogSummary"
				class="text-secondary"
				style="font-size: 12px; margin: 8px 0 0"
			>
				{{ catalogSummary }}
			</p>

			<div
				v-if="courseReady && catalogRows.length"
				class="catalog"
			>
				<div
					v-for="row in catalogRows"
					:key="row.key"
					class="catalog-row"
					:class="[row.status, { group: row.status === 'group' }]"
					:style="{ paddingLeft: 8 + Math.max(0, row.depth - 1) * 12 + 'px' }"
					:title="row.hint"
				>
					<span class="catalog-no">{{ row.no }}</span>
					<span class="catalog-title">{{ row.title }}</span>
					<a-tag
						v-if="row.badge"
						size="small"
						:color="row.tagColor"
					>
						{{ row.badge }}
					</a-tag>
					<a-button
						v-if="row.openable"
						size="mini"
						type="text"
						:loading="opening === row.id"
						@click="openItem(row)"
					>
						{{ row.action }}
					</a-button>
				</div>
			</div>
			<p
				v-else-if="courseReady"
				class="text-secondary"
				style="font-size: 12px; margin: 8px 0 0"
			>
				{{ catalogNote }}
			</p>
			<!-- 推进成功后课程页已被学习页顶掉，这时再点「读取」必然报错，所以直说 -->
			<p
				v-if="advanceNote && !catalog"
				class="text-secondary"
				style="font-size: 12px; margin: 4px 0 0"
			>
				刷课脚本正在接着往下推。想看最新进度，先在浏览器里回到课程页，再点「读取」。
			</p>
		</template>

		<!-- ④ 状态 -->
		<div
			v-if="status.message"
			class="status"
			:class="status.state"
		>
			{{ status.message }}
		</div>
	</a-card>

	<!-- 选课弹窗 -->
	<a-modal
		v-model:visible="state.showPicker"
		:footer="false"
		:width="520"
		unmount-on-close
	>
		<template #title> 选择要自动学习的课程（可多选） </template>

		<div style="max-height: 60vh; overflow: overlay">
			<a-spin
				v-if="picking"
				style="width: 100%"
				:tip="pickerTip"
			/>
			<template v-else>
				<!-- 继续教育：第一步先选培训计划，课程都挂在计划下面 -->
				<template v-if="plans.length">
					<div class="picker-head">① 选择培训计划</div>
					<div
						v-for="item in plans"
						:key="item.id"
						class="pick-item"
						:class="{ picked: selectedPlanId === item.id }"
						@click="selectPlan(item)"
					>
						<span class="course-name">{{ item.name }}</span>
						<a-tag
							v-if="item.id === plan.study.planId"
							size="small"
							color="arcoblue"
						>
							上次使用
						</a-tag>
						<a-tag
							v-if="item.finished"
							size="small"
							color="gray"
						>
							已结束
						</a-tag>
					</div>
				</template>

				<p
					v-if="plans.length && !selectedPlanId"
					class="text-secondary"
					style="font-size: 13px"
				>
					{{ pickerError || '请先选择上面的培训计划，再选课程。课程列表会按分页读完整。' }}
				</p>

				<template v-if="!plans.length || selectedPlanId">
					<div
						v-if="plans.length"
						class="picker-head mt-2"
					>
						② 选择课程（已读完整分页，可多选）
					</div>
					<p
						v-if="!courses.length"
						class="text-secondary"
						style="font-size: 13px"
					>
						{{ pickerError || '没有读到课程。请确认浏览器已登录，然后重试。' }}
					</p>
					<template v-else>
						<div class="picker-head">
							<a-checkbox
								:model-value="allSelected"
								:indeterminate="someSelected"
								@change="toggleAll"
							>
								全选（{{ courses.length }} 门）
							</a-checkbox>
							<span
								class="text-secondary"
								style="font-size: 12px"
							>
								已选 {{ selectedKeys.length }} 门 · 已刷完 {{ pickerDoneCount }} 门
							</span>
						</div>
						<div
							v-for="course in courses"
							:key="pickKey(course)"
							class="pick-item"
							:class="{ picked: selectedKeys.includes(pickKey(course)) }"
							@click="togglePick(course)"
						>
							<a-checkbox
								:model-value="selectedKeys.includes(pickKey(course))"
								@click.stop
								@change="togglePick(course)"
							/>
							<a-tag
								v-if="course.label"
								size="small"
								color="arcoblue"
							>
								{{ course.label }}
							</a-tag>
							<span class="course-name">{{ course.name }}</span>
							<a-tag
								v-if="isPickedDone(course)"
								size="small"
								color="green"
							>
								已刷完
							</a-tag>
						</div>
					</template>
				</template>
			</template>
		</div>

		<div class="d-flex justify-content-end gap-2 mt-3">
			<a-button
				size="small"
				:loading="picking"
				@click="reloadPicker"
			>
				重新读取
			</a-button>
			<a-button
				size="small"
				@click="state.showPicker = false"
			>
				取消
			</a-button>
			<a-button
				size="small"
				type="primary"
				:disabled="!selectedKeys.length || picking || (!!plans.length && !selectedPlanId)"
				@click="confirmPick"
			>
				确定（{{ selectedKeys.length }}）
			</a-button>
		</div>
	</a-modal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { Message } from '@arco-design/web-vue';
import Icon from '../Icon.vue';
import { Browser } from '../../fs/browser';
import { Process } from '../../utils/process';
import {
	catalogSupport,
	clearDoneCourses,
	courseReady as courseReadyMap,
	enterNextChapter,
	fetchCatalog,
	fetchCourseList,
	fetchCoursePlans,
	openCatalog,
	pauseStudy,
	readPlan,
	refreshCourseReady,
	rememberCourses,
	runStudyNow,
	studyStatus,
	writePlan,
	type CatalogItem,
	type CatalogKind,
	type CourseCatalog
} from '../../utils/automationPlan';
import { WEEK_LABELS, SCHEDULE_GRACE_MINUTES, nextRunAt, scheduleSummary } from '@honghu-desktop/app/src/scripts/plan';

const props = defineProps<{
	browser: Browser;
}>();

/** 本地镜像：直接改这里，deep watch 写回实体（写回会触发存档持久化） */
const plan = reactive(readPlan(props.browser));

watch(
	plan,
	() => {
		writePlan(props.browser, plan);
	},
	{ deep: true }
);

/** 浏览器被切换/重新加载时同步一次（侧边栏会复用组件实例） */
watch(
	() => props.browser.uid,
	() => Object.assign(plan, readPlan(props.browser))
);

/**
 * 课程页就绪探测
 *
 * 用户在浏览器里随时可能进退课程页，三个目录的灰/亮要跟着变。
 * 只在面板打开期间问，关掉就不打扰子进程。
 */
let readyTimer: ReturnType<typeof setInterval> | undefined;

onMounted(() => {
	refreshCourseReady(props.browser.uid).catch(() => {});
	readyTimer = setInterval(() => {
		if (!running.value) return;
		refreshCourseReady(props.browser.uid).catch(() => {});
	}, 5000);
});

onBeforeUnmount(() => {
	if (readyTimer) {
		clearInterval(readyTimer);
		readyTimer = undefined;
	}
});

const state = reactive({
	showPicker: false
});

interface CoursePlan {
	id: string;
	name: string;
	platformId: string;
	finished: boolean;
}

const courses = reactive<{ id: string; name: string; url: string; label?: string }[]>([]);
/** 继续教育第一步读到的培训计划；其它平台为空，保持原来的一步选课 */
const plans = reactive<CoursePlan[]>([]);
const selectedPlanId = ref('');
const busyState = reactive({ picking: false, launching: false, running: false });
const pickerError = ref('');
/** 课程列表来自哪个平台（选课时写进方案） */
const coursePlatform = ref('');

const picking = computed(() => busyState.picking);
const launching = computed(() => busyState.launching);
const pickerTip = computed(() =>
	plans.length && !selectedPlanId.value
		? '正在读取培训计划（若登录脚本还在跑，会等它跑完）…'
		: '正在读取课程列表（若登录脚本还在跑，会等它跑完）…'
);

const status = computed(
	() =>
		studyStatus[props.browser.uid] || {
			state: 'idle' as const,
			message: '',
			courseName: '',
			updatedAt: 0,
			enteredAt: 0
		}
);

const running = computed(() => {
	const proc = Process.from(props.browser.uid);
	return !!proc && proc.status === 'launched';
});

const busy = computed(() => status.value.state === 'waiting' || status.value.state === 'running');

// ---------------------------------------------------------------- 课程内容（章节 / 作业 / 考试）

interface CatalogRow {
	key: string;
	id: string;
	title: string;
	no: string;
	depth: number;
	badge: string;
	tagColor: string;
	status: string;
	openable: boolean;
	action: string;
	hint: string;
}

/** 章节行的按钮只是「跳到这一节」，往前推进靠上面的主按钮 */
const CATALOG_ACTION: Record<CatalogKind, string> = { chapter: '跳转', work: '做题', exam: '开考' };

const catalogKind = ref<CatalogKind>('chapter');
const catalog = ref<CourseCatalog | null>(null);
const catalogBusy = reactive({ loading: false });
const catalogError = ref('');
/**
 * 上一次「继续刷」的结果
 *
 * 推进成功后章节缓存会被清空（状态已变），但课程页这时已被学习页顶掉，
 * 再点「读取」只会报「还没有进入课程页」。所以把结果留作空态文案。
 */
const advanceNote = ref('');
const opening = ref('');
const advancing = ref(false);

/**
 * 课程内容区块要不要显示
 *
 * 只有超星有「章节 / 作业 / 考试」三栏，其它平台课程页结构完全不同。
 * 优先用本次运行进入课程时实测的结果，其次看记住的课程平台；
 * 都没有（还没进过课）就先显示，内容区会提示先进入课程。
 */
const catalogVisible = computed(() => {
	const measured = catalogSupport[props.browser.uid];
	if (measured !== undefined) return measured;
	const platform = plan.study.course && plan.study.course.platform;
	if (platform) return platform === 'chaoxing';
	return true;
});

const catalogLoading = computed(() => catalogBusy.loading);
const catalogSummary = computed(() => (catalog.value ? catalog.value.summary : ''));

/**
 * 三个目录能不能点
 *
 * 只有课程页里才有这套菜单：没进课时把它们点亮，用户点下去只会收到一句
 * 「还没有进入课程页」。所以由 `refreshCourseReady` 去问子进程，问到才放开。
 */
const courseReady = computed(() => !!courseReadyMap[props.browser.uid]);

/** 置灰时给一句「怎么才能放开」，比单纯的灰色按钮有用 */
const catalogLockedText = computed(() => {
	if (!running.value) return '浏览器没运行。先启动浏览器并进入课程，这里才能读章节 / 作业 / 考试。';
	if (!plan.study.course) return '还没选课。先点「选择要刷的课程」，进去之后这三个目录才会放开。';
	return '课程页没开着。可以点「立即执行一次」进课，或在浏览器里回到课程页，这里会自动放开。';
});

/** 摊平成界面行：分组行不给按钮，状态归一成三种徽标 */
const catalogRows = computed<CatalogRow[]>(() => {
	const data = catalog.value;
	if (!data || !Array.isArray(data.items)) return [];

	const action = CATALOG_ACTION[catalogKind.value];
	return data.items.map((item: CatalogItem, index: number) => {
		const isGroup = !item.id && item.status === 'unknown';
		let badge = '';
		let tagColor = 'orange';
		if (!isGroup) {
			badge = item.status === 'done' ? '已完成' : item.status === 'locked' ? '未解锁' : item.state || '待完成';
			tagColor = item.status === 'done' ? 'green' : item.status === 'locked' ? 'gray' : 'orange';
		}
		return {
			key: (item.id || 'g' + index) + '-' + index,
			id: item.id,
			title: item.title,
			no: item.no,
			depth: item.depth,
			badge,
			tagColor,
			status: isGroup ? 'group' : item.status,
			openable: !isGroup && item.clickable && item.status !== 'locked',
			action,
			hint: item.hint
		};
	});
});

const catalogNote = computed(() => {
	if (catalogError.value) return catalogError.value;
	if (catalogBusy.loading) return '正在读取…';
	if (catalog.value) return catalog.value.message || '这个目录是空的';
	if (advanceNote.value) return advanceNote.value;
	return '点「读取」加载章节 / 作业 / 考试。需要先进入课程。';
});

async function loadCatalogNow(): Promise<void> {
	if (catalogBusy.loading) return;
	catalogBusy.loading = true;
	catalogError.value = '';
	/** 重新读目录了，上一次「继续刷」的结果让位给真实数据 */
	advanceNote.value = '';
	try {
		catalog.value = await fetchCatalog(props.browser.uid, catalogKind.value);
	} catch (e) {
		catalog.value = null;
		catalogError.value = e instanceof Error ? e.message : String(e);
	} finally {
		catalogBusy.loading = false;
	}
}

async function reloadCatalog(): Promise<void> {
	await loadCatalogNow();
}

async function onKindChange(): Promise<void> {
	/** 换目录要先清掉上一份，否则会短暂显示「章节」的条目配着「作业」的标题 */
	catalog.value = null;
	await loadCatalogNow();
}

async function openItem(row: CatalogRow): Promise<void> {
	if (!row.openable || opening.value) return;
	opening.value = row.id;
	try {
		const result = await openCatalog(props.browser.uid, catalogKind.value, row.id);
		Message.success(result.message || '已进入：' + (result.title || row.title));
		/** 进去之后当前页就不是课程页了，问一次让三个目录如实变灰 */
		refreshCourseReady(props.browser.uid).catch(() => {});
	} catch (e) {
		Message.error(e instanceof Error ? e.message : String(e));
	} finally {
		opening.value = '';
	}
}

/**
 * 从当前进度继续刷
 *
 * 找第一个「已解锁且还有任务点」的章节并进入，之后的章节交给刷课脚本按顺序推。
 * 这才是主要用法——用户不该一节一节挑。
 */
async function doAdvance(): Promise<void> {
	if (advancing.value) return;
	advancing.value = true;
	catalogError.value = '';
	advanceNote.value = '';
	try {
		const result = await enterNextChapter(props.browser.uid);
		advanceNote.value = result.message || (result.entered ? '已进入下一节' : '没有可以继续的章节了');
		if (result.entered) {
			Message.success(result.message || '已进入下一节');
			/** 进去了，章节状态就变了：下次打开重新读 */
			catalog.value = null;
		} else {
			Message.info(result.message || '没有待完成的章节');
		}
		/** 推进成功就跳到学习页了，课程页被顶掉，置灰状态要跟着更新 */
		refreshCourseReady(props.browser.uid).catch(() => {});
	} catch (e) {
		const text = e instanceof Error ? e.message : String(e);
		catalogError.value = text;
		Message.error(text);
	} finally {
		advancing.value = false;
	}
}

const nextText = computed(() => {
	const at = nextRunAt(plan.schedule, new Date());
	if (!at) return '—';
	const date = new Date(at);
	const today = new Date();
	const sameDay = date.toDateString() === today.toDateString();
	const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
	return sameDay ? `今天 ${time}` : `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${time}`;
});

/** 多选状态下「已还剩下的 / 待刷的」数量，直接读方案里的记录 */
const doneCount = computed(() => {
	const names = new Set((plan.study.courses || []).map((item) => item.name));
	return (plan.study.done || []).filter((item) => names.has(item.name)).length;
});

const selectedNames = computed(() => (plan.study.courses || []).map((item) => item.name).join('、'));

/** 选课弹窗里的已选项（用课程名当键：列表编号每轮都会重排） */
const selectedKeys = ref<string[]>([]);
const allSelected = computed(() => courses.length > 0 && selectedKeys.value.length === courses.length);
const someSelected = computed(() => selectedKeys.value.length > 0 && selectedKeys.value.length < courses.length);
const pickerDoneCount = computed(() => courses.filter((course) => isPickedDone(course)).length);

function pickKey(course: { id: string; name: string }): string {
	return course.name || course.id;
}

function isPickedDone(course: { name: string }): boolean {
	return (plan.study.done || []).some((item) => item.name === course.name);
}

function togglePick(course: { id: string; name: string }): void {
	const key = pickKey(course);
	const index = selectedKeys.value.indexOf(key);
	if (index === -1) selectedKeys.value.push(key);
	else selectedKeys.value.splice(index, 1);
}

function toggleAll(): void {
	selectedKeys.value = allSelected.value ? [] : courses.map((course) => pickKey(course));
}

function clearCourse(): void {
	/** 连「已刷完」记录一起清：这门课都被移出列表了，记录留着只会在重新加回来时莫名跳过 */
	plan.study.courses.splice(0, plan.study.courses.length);
	plan.study.course = null;
	plan.study.done.splice(0, plan.study.done.length);
	plan.study.enabled = false;
}

function clearDone(): void {
	clearDoneCourses(props.browser);
	Object.assign(plan, readPlan(props.browser));
	Message.success('已清除刷课记录，这些课会重新排队');
}

/** 选课要有真实页面，浏览器没起来就先拉起来 */
async function ensurePickerBrowser(): Promise<void> {
	if (Process.from(props.browser.uid)) return;
	busyState.launching = true;
	try {
		await props.browser.launch();
		await waitLaunched(2 * 60 * 1000);
	} finally {
		busyState.launching = false;
	}
}

/** 真正读课程：有 planId 时 worker 会按计划分页读完整列表 */
async function readCourses(planId: string, platformId: string): Promise<void> {
	pickerError.value = '';
	/** 子进程会等登录脚本跑完再读，这里不用自己猜时间 */
	const result = await fetchCourseList(props.browser.uid, { refresh: true, planId, platformId });
	courses.splice(0, courses.length, ...(result.courses || []));
	coursePlatform.value = result.platform || '';
	if (!courses.length) pickerError.value = result.hint || '没有读到课程，请确认账号已登录。';

	/**
	 * 预选：已有选择就沿用，否则默认全选
	 *
	 * 点开弹窗通常就是想「按顺序全刷一遍」，默认全选能少点一次；
	 * 已经有勾选时沿用，避免每次重开都把用户的手动选择冲掉。
	 */
	const chosen = new Set((plan.study.courses || []).map((item) => item.name));
	const preset = courses.filter((course) => chosen.has(course.name)).map((course) => pickKey(course));
	selectedKeys.value = preset.length ? preset : courses.map((course) => pickKey(course));
}

async function openPicker(): Promise<void> {
	state.showPicker = true;
	await loadPlans();
}

/**
 * 第一步：读培训计划
 *
 * 继续教育必须在计划层停下让用户选，不能替用户挑第一个有课的计划；
 * 其它平台 worker 会返回空计划列表，这里就直接走原来的单步选课。
 */
async function loadPlans(): Promise<void> {
	if (busyState.picking) return;
	busyState.picking = true;
	pickerError.value = '';
	try {
		await ensurePickerBrowser();
		const result = await fetchCoursePlans(props.browser.uid, { refresh: true });
		plans.splice(0, plans.length, ...(result.plans || []));
		selectedPlanId.value = '';
		courses.splice(0, courses.length);
		selectedKeys.value = [];
		if (plans.length) {
			if (result.hint) pickerError.value = result.hint;
			return;
		}
		await readCourses('', '');
	} catch (e) {
		pickerError.value = e instanceof Error ? e.message : String(e);
	} finally {
		busyState.picking = false;
		busyState.launching = false;
	}
}

/** 第二步：选中计划后才读该计划下的课程 */
async function selectPlan(item: CoursePlan): Promise<void> {
	if (busyState.picking) return;
	selectedPlanId.value = item.id;
	courses.splice(0, courses.length);
	selectedKeys.value = [];
	await loadCourses();
}

async function loadCourses(): Promise<void> {
	if (busyState.picking || (plans.length && !selectedPlanId.value)) return;
	busyState.picking = true;
	try {
		const picked = plans.find((item) => item.id === selectedPlanId.value);
		await readCourses(selectedPlanId.value, picked ? picked.platformId : '');
	} catch (e) {
		pickerError.value = e instanceof Error ? e.message : String(e);
	} finally {
		busyState.picking = false;
		busyState.launching = false;
	}
}

/** 「重新读取」：还没选计划时重读计划，已选计划时重读该计划的课程 */
async function reloadPicker(): Promise<void> {
	if (plans.length && !selectedPlanId.value) await loadPlans();
	else await loadCourses();
}

function confirmPick(): void {
	const picked = courses.filter((course) => selectedKeys.value.includes(pickKey(course)));
	if (!picked.length) {
		Message.warning('至少选一门课');
		return;
	}
	if (plans.length && !selectedPlanId.value) {
		Message.warning('请先选择培训计划');
		return;
	}

	/** 带上平台：之后按平台决定「课程内容」这一块显示不显示 */
	const ordered = picked.map((course) => ({
		id: course.id,
		name: course.name,
		url: course.url,
		label: course.label || '',
		platform: coursePlatform.value
	}));
	const studyPlan = plans.length
		? (() => {
				const current = plans.find((item) => item.id === selectedPlanId.value);
				return {
					id: selectedPlanId.value,
					name: current ? current.name : '',
					platformId: current ? current.platformId : ''
				};
		  })()
		: undefined;
	rememberCourses(props.browser, ordered, studyPlan);
	Object.assign(plan, readPlan(props.browser));
	plan.study.enabled = true;
	state.showPicker = false;
	Message.success(
		ordered.length > 1
			? `已记住 ${ordered.length} 门课程，开始按顺序自动刷`
			: `已记住课程：${ordered[0].name}，开始自动进入`
	);

	/**
	 * 点「确定」就是明确要它现在开始
	 *
	 * 只写方案的话要等调度器下一拍（20 秒）才动，用户看到的是「选完了什么都没发生」。
	 * 这里直接跑一次；已经在跑时 `runStudy` 内部有锁，重复调用会安全返回当前状态。
	 */
	runStudyNow(props.browser.uid).catch((e: unknown) => {
		Message.error(e instanceof Error ? e.message : String(e));
	});
}

async function runNow(): Promise<void> {
	if (busyState.running) return;
	busyState.running = true;
	try {
		await runStudyNow(props.browser.uid);
	} catch (e) {
		Message.error(e instanceof Error ? e.message : String(e));
	} finally {
		busyState.running = false;
	}
}

async function pause(): Promise<void> {
	try {
		const message = await pauseStudy(props.browser.uid);
		Message.info(message);
	} catch (e) {
		Message.error(e instanceof Error ? e.message : String(e));
	}
}

function sleep(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitLaunched(timeout: number): Promise<void> {
	const deadline = Date.now() + timeout;
	while (Date.now() < deadline) {
		const proc = Process.from(props.browser.uid);
		if (proc && proc.status === 'launched') return;
		await sleep(1000);
	}
}
</script>

<style scoped lang="less">
.plan-card {
	margin-bottom: 8px;
}

.row {
	display: flex;
	gap: 10px;
}

.row-label {
	flex: 0 0 96px;
	display: flex;
	flex-direction: column;
	gap: 6px;
	font-size: 12px;
	color: var(--color-text-2);
}

.row-body {
	flex: 1;
	min-width: 0;
}

.course {
	display: flex;
	align-items: center;
	gap: 6px;
	padding: 4px 6px;
	border-radius: var(--r-xs);
	background: var(--color-fill-2);
}

.course-name {
	font-size: 12px;
	line-height: 1.4;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.pick-item {
	display: flex;
	align-items: center;
	gap: 8px;
	padding: 8px;
	border-radius: var(--r-sm);
	cursor: pointer;
	border: 1px solid var(--color-border-2);
	margin-bottom: 6px;

	&:hover {
		border-color: rgb(var(--primary-6));
		background: var(--color-fill-2);
	}

	&.picked {
		border-color: rgb(var(--primary-6));
		background: var(--color-primary-light-1);
	}

	.course-name {
		flex: 1 1 auto;
	}
}

/* 全选 + 统计那一行 */
.picker-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	padding: 2px 2px 8px;
	border-bottom: 1px solid var(--color-border-2);
	margin-bottom: 8px;
}

.status {
	margin-top: 10px;
	font-size: 12px;
	line-height: 1.5;
	color: var(--color-text-3);
	word-break: break-word;

	&.error {
		color: rgb(var(--danger-6));
	}

	&.done {
		color: rgb(var(--success-6));
	}

	&.running,
	&.waiting {
		color: rgb(var(--primary-6));
	}
}

/* ---------------------------------------------------- 课程内容 */

.catalog {
	margin-top: 8px;
	max-height: 320px;
	overflow: auto;
	border: 1px solid var(--color-border-2);
	border-radius: var(--r-sm);
}

.catalog-row {
	display: flex;
	align-items: center;
	gap: 6px;
	min-height: 34px;
	padding: 3px 8px;
	border-top: 1px solid var(--color-border-2);
	font-size: 12px;

	&:first-child {
		border-top: 0;
	}

	/* 分组标题（"1 必修部分"） */
	&.group {
		background: var(--color-fill-2);
		font-weight: 600;
		padding-left: 8px !important;
	}

	&.locked .catalog-title {
		color: var(--color-text-3);
	}
}

.catalog-no {
	flex: none;
	min-width: 32px;
	font-size: 11px;
	color: var(--color-text-3);
	font-variant-numeric: tabular-nums;
}

.catalog-title {
	flex: 1;
	min-width: 0;
	line-height: 1.35;
	word-break: break-word;
	/** 两行封顶：一行放不下时截成「在总体国家安全观指导下全面…」，几节开头一样就分不清了 */
	display: -webkit-box;
	-webkit-line-clamp: 2;
	-webkit-box-orient: vertical;
	overflow: hidden;
}
</style>
