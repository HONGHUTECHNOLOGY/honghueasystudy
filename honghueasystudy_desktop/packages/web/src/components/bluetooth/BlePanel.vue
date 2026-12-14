<template>
	<div class="ble-wrap">
		<!-- 环境与运行状态 -->
		<a-card title="广播状态">
			<a-descriptions
				:column="2"
				size="small"
				bordered
			>
				<a-descriptions-item label="运行平台">{{ platformLabel }}</a-descriptions-item>
				<a-descriptions-item label="广播方式">{{ support?.backend || '-' }}</a-descriptions-item>
				<a-descriptions-item label="当前状态">
					<a-tag :color="statusColor">{{ statusLabel }}</a-tag>
				</a-descriptions-item>
				<a-descriptions-item label="当前预设">{{ activeProfileName }}</a-descriptions-item>
				<a-descriptions-item label="已广播">{{ elapsedText }}</a-descriptions-item>
			</a-descriptions>

			<a-alert
				v-if="support && !support.supported"
				class="ble-mt"
				type="warning"
				:content="support.reason || '当前系统不支持蓝牙广播'"
			/>
			<a-alert
				v-else-if="support?.note"
				class="ble-mt"
				type="info"
				:content="support.note"
			/>

			<a-space class="ble-mt">
				<a-button @click="refresh()">刷新状态</a-button>
				<!-- 兜底：正在广播的配置不是任何已保存预设时，才给一个停止入口 -->
				<a-button
					v-if="isActive && !activeProfileId"
					status="danger"
					:loading="busy"
					@click="stop()"
				>
					停止当前广播
				</a-button>
			</a-space>

			<a-alert
				v-if="state?.error"
				class="ble-mt"
				type="error"
				:content="state.error"
			/>
		</a-card>

		<!-- 广播内容 -->
		<a-card
			class="ble-card"
			title="广播内容"
		>
			<a-radio-group
				v-model="form.template"
				type="button"
			>
				<a-radio
					v-for="item in BLE_TEMPLATES"
					:key="item.value"
					:value="item.value"
				>
					{{ item.label }}
				</a-radio>
			</a-radio-group>
			<div class="ble-tip">{{ templateTip }}</div>

			<a-form
				layout="vertical"
				class="ble-mt"
			>
				<!-- 广播名称：Windows 的发布者不支持 -->
				<a-form-item label="设备名称（可选）">
					<a-input
						v-model="form.localName"
						:disabled="!support?.localName"
						placeholder="留空则不广播名称"
						allow-clear
					/>
					<template #extra>
						<span class="ble-extra">{{ localNameHint }}</span>
					</template>
				</a-form-item>

				<!-- iBeacon -->
				<template v-if="form.template === 'ibeacon'">
					<a-form-item label="UUID">
						<a-input
							v-model="form.uuid"
							placeholder="e2c56db5-dffb-48d2-b060-d0f5a71096e0"
							allow-clear
						/>
						<template #extra>
							<span class="ble-extra">16 字节，带不带连字符都可以</span>
						</template>
					</a-form-item>

					<div class="ble-grid">
						<a-form-item label="Major">
							<a-input-number
								v-model="form.major"
								:min="0"
								:max="65535"
								:precision="0"
							/>
						</a-form-item>
						<a-form-item label="Minor">
							<a-input-number
								v-model="form.minor"
								:min="0"
								:max="65535"
								:precision="0"
							/>
						</a-form-item>
						<a-form-item label="发射功率(dBm)">
							<a-input-number
								v-model="form.txPower"
								:min="-100"
								:max="20"
								:precision="0"
							/>
						</a-form-item>
					</div>
				</template>

				<!-- Eddystone-UID -->
				<template v-else-if="form.template === 'eddystone-uid'">
					<a-form-item label="Namespace">
						<a-input
							v-model="form.namespace"
							placeholder="10 字节，20 位十六进制"
							allow-clear
						/>
					</a-form-item>
					<a-form-item label="Instance">
						<a-input
							v-model="form.instance"
							placeholder="6 字节，12 位十六进制"
							allow-clear
						/>
					</a-form-item>
				</template>

				<!-- Eddystone-URL -->
				<template v-else-if="form.template === 'eddystone-url'">
					<a-form-item label="URL">
						<a-input
							v-model="form.url"
							placeholder="https://www.example.com"
							allow-clear
						/>
						<template #extra>
							<span class="ble-extra">支持 http/https 前缀，只接受可打印 ASCII 字符</span>
						</template>
					</a-form-item>
					<a-form-item label="发射功率(dBm)">
						<a-input-number
							v-model="form.txPower"
							:min="-100"
							:max="20"
							:precision="0"
						/>
					</a-form-item>
				</template>

				<!-- AltBeacon -->
				<template v-else-if="form.template === 'altbeacon'">
					<a-form-item label="Beacon ID">
						<a-input
							v-model="form.altId"
							placeholder="20 字节，40 位十六进制（16B UUID + 2B Major + 2B Minor）"
							allow-clear
						/>
					</a-form-item>
					<div class="ble-grid">
						<a-form-item label="参考 RSSI(dBm)">
							<a-input-number
								v-model="form.altRefRssi"
								:min="-100"
								:max="0"
								:precision="0"
							/>
						</a-form-item>
						<a-form-item label="厂商 ID">
							<a-input
								v-model="form.altMfgId"
								placeholder="1801"
								allow-clear
							/>
						</a-form-item>
					</div>
				</template>

				<!-- 自定义 -->
				<template v-else>
					<a-form-item label="AD 数据段">
						<div class="ble-sections">
							<div
								v-for="(section, index) in form.customSections"
								:key="index"
								class="ble-section-row"
							>
								<a-input
									v-model="section.type"
									class="ble-section-row__type"
									placeholder="ff"
								/>
								<a-input
									v-model="section.hex"
									placeholder="十六进制数据，如 4c000215..."
								/>
								<a-button
									size="mini"
									status="danger"
									@click="removeSection(index)"
								>
									删除
								</a-button>
							</div>
							<a-button
								size="mini"
								long
								@click="addSection"
							>
								添加数据段
							</a-button>
						</div>
						<template #extra>
							<span class="ble-extra">
								类型 1 字节（ff 厂商数据 / 16 服务数据），长度按「1 + 1 + 数据」计入总长
							</span>
						</template>
					</a-form-item>

					<a-form-item label="服务 UUID（可选，一行一个）">
						<a-textarea
							v-model="serviceUuidsText"
							:auto-size="{ minRows: 2, maxRows: 5 }"
							placeholder="0000feaa-0000-1000-8000-00805f9b34fb"
						/>
					</a-form-item>
				</template>

				<!-- 高级 -->
				<div
					v-if="support?.extended"
					class="ble-advanced"
				>
					<a-switch v-model="form.extended" />
					<span>使用扩展广播（负载超过 {{ support.maxBytes }} 字节时）</span>
				</div>
			</a-form>

			<!-- 字节预算 -->
			<div class="ble-bytes">
				<span>
					已用
					<b>{{ preview?.totalBytes ?? 0 }}</b>
					/ {{ preview?.maxBytes ?? 31 }} 字节
				</span>
				<a-progress
					class="ble-bytes__bar"
					size="small"
					:percent="bytePercent"
					:show-text="false"
					:color="byteColor"
				/>
			</div>

			<pre
				v-if="preview?.preview"
				class="ble-hex"
			>{{ preview.preview }}</pre>

			<a-alert
				v-for="(error, index) in preview?.errors || []"
				:key="'err' + index"
				class="ble-mt"
				type="error"
				:content="error"
			/>
			<a-alert
				v-for="(warning, index) in preview?.warnings || []"
				:key="'warn' + index"
				class="ble-mt"
				type="warning"
				:content="warning"
			/>

			<!-- 保存 -->
			<div class="ble-save">
				<a-input
					v-model="formName"
					class="ble-save__name"
					placeholder="给这份配置起个名字，如「公司门口」"
					allow-clear
				/>
				<a-button
					type="primary"
					:disabled="!formName.trim()"
					@click="saveCurrent()"
				>
					{{ editingId ? '保存修改' : '保存为预设' }}
				</a-button>
				<a-button @click="resetForm()">
					{{ editingId ? '取消编辑' : '重置表单' }}
				</a-button>
			</div>
			<div class="ble-tip">保存后到下面的「预设」列表打开开关即可开始广播。</div>
		</a-card>

		<!-- 预设：这里的开关就是广播开关 -->
		<a-card
			class="ble-card"
			title="预设"
		>
			<template #extra>
				<a-space>
					<a-button
						size="small"
						:loading="importing"
						@click="importProfiles"
					>
						导入配置
					</a-button>
					<a-button
						size="small"
						@click="exportProfiles"
					>
						导出配置
					</a-button>
				</a-space>
			</template>
			<div class="ble-tip">同一时间只能广播一个预设，打开其中一个会自动关掉正在广播的那个。支持与校园跑插件互导 JSON 配置。</div>

			<a-empty
				v-if="profiles.length === 0"
				class="ble-mt"
				description="还没有预设，先在上面填好参数再保存"
			/>
			<div
				v-else
				class="ble-profiles"
			>
				<div
					v-for="item in profiles"
					:key="item.id"
					class="ble-profile"
					:class="{ 'is-active': item.id === activeProfileId }"
				>
					<div class="ble-profile__main">
						<div class="ble-profile__name">{{ item.name }}</div>
						<div class="ble-profile__meta">
							{{ templateLabel(item.config.template) }}
							<span v-if="item.id === activeProfileId"> · 广播中</span>
						</div>
					</div>
					<a-space>
						<a-switch
							:model-value="item.id === activeProfileId"
							:loading="switchingId === item.id"
							:disabled="!support?.supported || (!!switchingId && switchingId !== item.id)"
							@change="toggleProfile(item, $event)"
						/>
						<a-button
							size="mini"
							@click="editProfile(item)"
						>
							编辑
						</a-button>
						<a-button
							size="mini"
							status="danger"
							@click="removeProfile(item)"
						>
							删除
						</a-button>
					</a-space>
				</div>
			</div>
		</a-card>

		<!-- 日志 -->
		<a-card
			class="ble-card"
			title="运行日志"
		>
			<a-empty
				v-if="logs.length === 0"
				description="暂无日志"
			/>
			<div
				v-else
				class="ble-logs"
			>
				<div
					v-for="(item, index) in logs"
					:key="index"
					class="ble-log"
					:class="'is-' + item.type"
				>
					<span class="ble-log__time">{{ item.time }}</span>
					<span>{{ item.text }}</span>
				</div>
			</div>
		</a-card>
	</div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { Message } from '@arco-design/web-vue';
import type { BleAdvertConfig, BleCapabilities, BlePreviewResult, BleState } from '@honghu-desktop/app';
import { remote } from '../../utils/remote';
import { store, type BleProfile } from '../../store';
import {
	BLE_TEMPLATES,
	createDefaultBleConfig,
	formatDuration,
	parseBleBeaconConfigs,
	plainBleConfig,
	serializeBleBeaconConfigs
} from '../../utils/bluetooth';

type BleSupport = BleCapabilities & { state: BleState };

type LogItem = { time: string; text: string; type: 'info' | 'success' | 'error' };

const support = ref<BleSupport | null>(null);
const state = ref<BleState | null>(null);
const preview = ref<BlePreviewResult | null>(null);
const busy = ref(false);
const importing = ref(false);
const formName = ref('');
/** 正在编辑的预设 id（null 表示在编辑一份新配置） */
const editingId = ref<string | null>(null);
/** 正在广播的预设 id：由主进程回报的 config 反推，列表开关的状态就来自它 */
const activeProfileId = ref<string | null>(null);
/** 正在切换开关的预设 id，避免连点 */
const switchingId = ref<string | null>(null);
const logs = ref<LogItem[]>([]);
/** 用于刷新「已广播」时长 */
const now = ref(Date.now());

const form = reactive<BleAdvertConfig>(createDefaultBleConfig());

/** 上次的状态，用来只在真正变化时写日志 */
let lastStatus = '';
let previewTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let polling = false;

const platformLabel = computed(() => {
	const platform = support.value?.platform;
	if (platform === 'win') return 'Windows';
	if (platform === 'mac') return 'macOS';
	if (platform === 'linux') return 'Linux';
	return platform || '-';
});

const statusLabel = computed(() => {
	const status = state.value?.status;
	if (status === 'advertising') return '广播中';
	if (status === 'starting') return '启动中';
	if (status === 'error') return '异常';
	return '未广播';
});

const statusColor = computed(() => {
	const status = state.value?.status;
	if (status === 'advertising') return 'green';
	if (status === 'starting') return 'arcoblue';
	if (status === 'error') return 'red';
	return 'gray';
});

const isActive = computed(() => {
	const status = state.value?.status;
	return status === 'advertising' || status === 'starting';
});

const elapsedText = computed(() => {
	const startedAt = state.value?.startedAt;
	if (!startedAt || !isActive.value) return '--';
	return formatDuration(now.value - startedAt);
});

const templateTip = computed(() => {
	const item = BLE_TEMPLATES.find((entry) => entry.value === form.template);
	return item ? item.tip : '';
});

/** 名称输入框的说明：能力不支持、或 macOS 的 iBeacon 通道不带名称时要说清楚 */
const localNameHint = computed(() => {
	if (!support.value?.localName) return '当前系统的广播接口不允许自定义名称，已禁用';
	if (support.value.platform === 'mac' && form.template === 'ibeacon') {
		return 'macOS 的 iBeacon 通道由 CLBeaconRegion 生成，不携带设备名称，这里填了也不会广播';
	}
	return '会占用 2 + 名称字节数 的广播空间；iBeacon 等格式通常不需要名称';
});

const bytePercent = computed(() => {
	const total = preview.value?.totalBytes || 0;
	const max = preview.value?.maxBytes || 31;
	return Math.min(100, Math.round((total / max) * 100));
});

const byteColor = computed(() => {
	if ((preview.value?.errors || []).length > 0) return '#f53f3f';
	return bytePercent.value > 90 ? '#ff7d00' : '#00b42a';
});

/** 服务 UUID 用多行文本编辑，提交前拆成数组 */
const serviceUuidsText = ref((form.serviceUuids || []).join('\n'));
watch(serviceUuidsText, (value) => {
	form.serviceUuids = value
		.split('\n')
		.map((item) => item.trim())
		.filter(Boolean);
});

/** 配置存储（老存档里可能没有这个键） */
function bleStore() {
	const setting = store.render.setting as any;
	if (!setting.bluetooth) setting.bluetooth = { profiles: [], lastConfig: null };
	return setting.bluetooth as { profiles: BleProfile[]; lastConfig: BleAdvertConfig | null };
}

const profiles = computed(() => bleStore().profiles || []);

/**
 * 配置指纹。
 *
 * createDefaultBleConfig 会把字段顺序规整回默认结构，所以同一份配置无论来自
 * 主进程回报还是存档，序列化结果都一致，可以直接拿来比对「现在播的是哪个预设」。
 */
function configSignature(config: BleAdvertConfig): string {
	return JSON.stringify(createDefaultBleConfig(config));
}

/** 面板重新挂载时（广播可能还在跑），把开关状态对齐到主进程回报的配置 */
function syncActiveProfile() {
	const config = state.value?.config;
	if (!isActive.value || !config) {
		activeProfileId.value = null;
		return;
	}

	const signature = configSignature(config);
	const match = profiles.value.find((entry) => configSignature(entry.config) === signature);
	activeProfileId.value = match ? match.id : null;
}

const activeProfileName = computed(() => {
	if (!isActive.value) return '--';
	const item = profiles.value.find((entry) => entry.id === activeProfileId.value);
	return item ? item.name : '未保存的配置';
});

/**
 * 记住当前表单。
 *
 * 不在 watch 里落盘：`store.render` 是整份加密存档（含浏览器列表、脚本、日志），
 * 每敲一个字符就写一次盘代价太大。改为「保存预设 / 离开面板」时记一次。
 */
function rememberConfig() {
	bleStore().lastConfig = plainBleConfig(form);
}

function templateLabel(value: string) {
	const item = BLE_TEMPLATES.find((entry) => entry.value === value);
	return item ? item.label : value;
}

function log(text: string, type: LogItem['type'] = 'info') {
	const date = new Date();
	const pad = (value: number) => (value < 10 ? '0' + value : String(value));
	logs.value.unshift({
		time: `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
		text,
		type
	});
	if (logs.value.length > 100) logs.value.length = 100;
}

/** 合并主进程状态，并在状态切换时记一条日志 */
function applyState(next: BleState | null) {
	if (!next) return;

	const signature = `${next.status}|${next.detail || ''}|${next.error || ''}`;
	if (signature !== lastStatus) {
		const previous = lastStatus;
		lastStatus = signature;

		if (next.status === 'advertising') log('广播已开始', 'success');
		else if (next.status === 'error') log(next.error || '广播异常', 'error');
		else if (next.status === 'idle' && previous.indexOf('advertising') === 0) log('广播已停止');
	}

	state.value = next;
	now.value = Date.now();

	// 广播停了（或被系统中止）就别再让某个开关显示为开启
	if (!isActive.value) activeProfileId.value = null;
}

async function doPreview() {
	try {
		preview.value = await remote.methods.call('blePreview', plainBleConfig(form));
	} catch {
		preview.value = null;
	}
}

function schedulePreview() {
	if (previewTimer) clearTimeout(previewTimer);
	previewTimer = setTimeout(() => doPreview(), 200);
}

async function refresh() {
	try {
		support.value = (await remote.methods.call('bleGetSupport')) as BleSupport;
		applyState(support.value.state || null);
		syncActiveProfile();
		await doPreview();
	} catch (error: any) {
		log('读取蓝牙状态失败：' + (error?.message || error), 'error');
	}
}

/** 拉起一条广播；profileId 为 null 表示播的是未保存的临时配置 */
async function startConfig(config: BleAdvertConfig, profileId: string | null) {
	busy.value = true;
	try {
		const result = await remote.methods.call('bleStart', config);
		applyState(result?.state || null);
		activeProfileId.value = profileId;
		log(profileId ? '已开始广播预设' : '已开始广播', 'success');
	} catch (error: any) {
		activeProfileId.value = null;
		log('启动广播失败：' + (error?.message || error), 'error');
		Message.error('启动广播失败：' + (error?.message || error));
	} finally {
		busy.value = false;
	}
}

async function stop() {
	busy.value = true;
	try {
		applyState(await remote.methods.call('bleStop'));
		activeProfileId.value = null;
	} catch (error: any) {
		log('停止广播失败：' + (error?.message || error), 'error');
	} finally {
		busy.value = false;
	}
}

// ---------------------------------------------------------------- 预设

/** 保存当前表单：编辑中则覆盖原预设，否则新建一条 */
function saveCurrent() {
	const name = formName.value.trim();
	if (!name) {
		Message.warning('请先给这份配置起个名字');
		return;
	}

	const errors = preview.value?.errors || [];
	if (errors.length > 0) {
		Message.warning(errors[0]);
		return;
	}

	const config = plainBleConfig(form);
	const target = bleStore();
	target.lastConfig = config;

	const editing = editingId.value;
	const index = editing ? (target.profiles || []).findIndex((entry) => entry.id === editing) : -1;

	if (index >= 0) {
		target.profiles[index] = { ...target.profiles[index], name, config };

		// 正在广播的正好是这一条：参数不会热更新，得重新打开开关
		if (editing === activeProfileId.value) {
			Message.info('已保存，重新打开开关后新参数才生效');
		} else {
			Message.success('预设已更新');
		}
	} else {
		// 新配置，或正在编辑的那条已经被删了：都按新建处理，别让这次保存白丢
		target.profiles = [{ id: 'ble-' + Date.now(), name, config }, ...(target.profiles || [])];
		Message.success('预设已保存');
	}

	editingId.value = null;
	formName.value = '';
}

/** 把预设填回表单继续修改 */
function editProfile(item: BleProfile) {
	Object.assign(form, createDefaultBleConfig(item.config));
	serviceUuidsText.value = (form.serviceUuids || []).join('\n');
	editingId.value = item.id;
	formName.value = item.name;
	schedulePreview();
	Message.success(`正在编辑「${item.name}」`);
}

/** 清空表单，回到新建状态 */
function resetForm() {
	Object.assign(form, createDefaultBleConfig());
	serviceUuidsText.value = (form.serviceUuids || []).join('\n');
	editingId.value = null;
	formName.value = '';
	schedulePreview();
}

/** 列表开关：打开就广播这条预设，关闭就停止 */
async function toggleProfile(item: BleProfile, value: string | number | boolean) {
	if (switchingId.value) return;

	switchingId.value = item.id;
	try {
		if (value) {
			// 主进程内部会先停掉上一条，这里不需要再单独 stop
			await startConfig(createDefaultBleConfig(item.config), item.id);
		} else {
			await stop();
		}
	} finally {
		switchingId.value = null;
	}
}

async function removeProfile(item: BleProfile) {
	// 删掉正在广播的那条，先停掉，别留下无主的广播
	if (item.id === activeProfileId.value) await stop();

	const target = bleStore();
	target.profiles = (target.profiles || []).filter((entry) => entry.id !== item.id);

	if (editingId.value === item.id) {
		editingId.value = null;
		formName.value = '';
	}
}

function fileStamp(): string {
	const date = new Date();
	const pad = (value: number) => (value < 10 ? '0' + value : String(value));
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/** 导出全部已保存预设；没有预设时导出当前表单，便于分享/备份 */
async function exportProfiles() {
	const list = profiles.value.length
		? profiles.value.map((item) => ({ name: item.name, config: createDefaultBleConfig(item.config) }))
		: [{ name: formName.value.trim() || '当前配置', config: plainBleConfig(form) }];
	const content = serializeBleBeaconConfigs(list);
	try {
		const picked = await remote.dialog.call('showSaveDialog', {
			title: '导出蓝牙信标配置',
			defaultPath: `蓝牙打卡配置-${fileStamp()}.json`,
			filters: [{ name: '蓝牙信标配置', extensions: ['json'] }]
		});
		if (!picked || picked.canceled || !picked.filePath) return;
		await remote.fs.call('writeFileSync', picked.filePath, content, 'utf8');
		Message.success(`已导出 ${list.length} 个蓝牙信标配置`);
	} catch (error: any) {
		Message.error('导出失败：' + (error?.message || error));
	}
}

/** 导入蓝牙信标 JSON：与校园跑插件/其他电脑导出的格式互通；同名预设覆盖，其余追加 */
async function importProfiles() {
	if (importing.value) return;
	importing.value = true;
	try {
		const picked = await remote.dialog.call('showOpenDialog', {
			title: '导入蓝牙信标配置',
			properties: ['openFile'],
			filters: [{ name: '蓝牙信标配置', extensions: ['json'] }]
		});
		if (!picked || picked.canceled || !picked.filePaths || !picked.filePaths.length) return;
		let text = '';
		try {
			text = String(await remote.fs.call('readFileSync', picked.filePaths[0], { encoding: 'utf8' }));
		} catch (error: any) {
			Message.error('读取配置文件失败：' + (error?.message || error));
			return;
		}
		let entries;
		try {
			entries = parseBleBeaconConfigs(text);
		} catch (error: any) {
			Message.error(error?.message || '配置文件格式不正确');
			return;
		}

		const target = bleStore();
		const next = [...(target.profiles || [])];
		let added = 0;
		let updated = 0;
		let invalid = 0;
		let firstError = '';
		for (let index = 0; index < entries.length; index++) {
			const config = plainBleConfig(createDefaultBleConfig(entries[index].config));
			let result: BlePreviewResult | null = null;
			try {
				result = await remote.methods.call('blePreview', config);
			} catch (error: any) {
				invalid += 1;
				firstError = firstError || `第 ${index + 1} 个：${error?.message || error}`;
				continue;
			}
			if (result?.errors?.length) {
				invalid += 1;
				firstError = firstError || `第 ${index + 1} 个：${result.errors[0]}`;
				continue;
			}
			const name = entries[index].name || `导入信标 ${index + 1}`;
			const existing = next.findIndex((item) => item.name === name);
			if (existing >= 0) {
				next[existing] = { ...next[existing], name, config };
				updated += 1;
			} else {
				next.push({
					id: `ble-${Date.now()}-${index}`,
					name,
					config
				});
				added += 1;
			}
		}
		if (added + updated === 0) {
			Message.error('没有可导入的信标配置' + (firstError ? `：${firstError}` : ''));
			return;
		}
		target.profiles = next;
		const notes: string[] = [];
		if (added) notes.push(`新增 ${added} 个`);
		if (updated) notes.push(`更新 ${updated} 个`);
		if (invalid) notes.push(`${invalid} 个校验失败${firstError ? `（${firstError}）` : ''}`);
		Message.success(`已导入 ${added + updated} 个信标配置${notes.length ? '：' + notes.join('，') : ''}`);
	} catch (error: any) {
		Message.error('导入失败：' + (error?.message || error));
	} finally {
		importing.value = false;
	}
}

// ---------------------------------------------------------------- 自定义数据段

function addSection() {
	form.customSections.push({ type: 'ff', hex: '' });
}

function removeSection(index: number) {
	form.customSections.splice(index, 1);
}

// ---------------------------------------------------------------- 生命周期

/** 主进程只推状态变化，这里再兜一层轮询：面板长时间留着也能看到异常 */
async function pollState() {
	if (polling) return;
	polling = true;
	try {
		applyState(await remote.methods.call('bleGetState'));
	} catch {
		// 主进程正在重启/退出，下一轮再试
	} finally {
		polling = false;
	}
}

onMounted(async () => {
	const saved = bleStore().lastConfig;
	if (saved) {
		Object.assign(form, createDefaultBleConfig(saved));
		serviceUuidsText.value = (form.serviceUuids || []).join('\n');
	}

	await refresh();
	pollTimer = setInterval(() => pollState(), 1200);
});

onUnmounted(() => {
	if (pollTimer) clearInterval(pollTimer);
	if (previewTimer) clearTimeout(previewTimer);
	// 离开面板时把当前表单记下来，下次进来能回填
	rememberConfig();
});

/** 表单变化只需要重算预览（防抖），不落盘 */
watch(
	form,
	() => {
		schedulePreview();
	},
	{ deep: true }
);
</script>

<style scoped lang="less">
.ble-card {
	margin-top: 16px;
}

.ble-mt {
	margin-top: 12px;
}

.ble-tip {
	margin-top: 10px;
	color: var(--color-text-3);
	font-size: 13px;
	line-height: 1.7;
}

.ble-extra {
	color: var(--color-text-3);
	font-size: 12px;
}

.ble-grid {
	display: grid;
	grid-template-columns: repeat(3, minmax(0, 1fr));
	gap: 0 16px;
}

.ble-sections {
	display: flex;
	flex-direction: column;
	gap: 8px;
}

.ble-section-row {
	display: flex;
	gap: 8px;
	align-items: center;
}

.ble-section-row__type {
	width: 96px;
	flex: none;
}

.ble-advanced {
	display: flex;
	align-items: center;
	gap: 8px;
	color: var(--color-text-2);
	font-size: 13px;
}

.ble-bytes {
	display: flex;
	align-items: center;
	gap: 12px;
	margin-top: 16px;
	color: var(--color-text-2);
	font-size: 13px;
}

.ble-bytes__bar {
	flex: 1;
	min-width: 120px;
}

.ble-hex {
	margin: 12px 0 0;
	padding: 10px 12px;
	border-radius: 6px;
	background: var(--color-fill-2);
	color: var(--color-text-2);
	font-size: 12px;
	line-height: 1.6;
	word-break: break-all;
	white-space: pre-wrap;
}

.ble-save {
	display: flex;
	align-items: center;
	gap: 8px;
	margin-top: 16px;
	flex-wrap: wrap;
}

.ble-save__name {
	width: 260px;
}

.ble-profiles {
	margin-top: 12px;
	display: flex;
	flex-direction: column;
	gap: 8px;
}

.ble-profile {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	padding: 10px 12px;
	border: 1px solid var(--color-border-2);
	border-radius: 6px;
}

.ble-profile.is-active {
	border-color: rgb(var(--green-6));
	background: var(--color-fill-1);
}

.ble-profile__main {
	min-width: 0;
}

.ble-profile__name {
	font-size: 13px;
	color: var(--color-text-1);
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.ble-profile__meta {
	font-size: 12px;
	color: var(--color-text-3);
}

.ble-logs {
	display: flex;
	flex-direction: column;
	gap: 6px;
	max-height: 240px;
	overflow: auto;
}

.ble-log {
	display: flex;
	gap: 10px;
	font-size: 12px;
	line-height: 1.6;
	color: var(--color-text-2);
}

.ble-log__time {
	color: var(--color-text-3);
	font-variant-numeric: tabular-nums;
}

.ble-log.is-success {
	color: rgb(var(--green-6));
}

.ble-log.is-error {
	color: rgb(var(--red-6));
}
</style>
