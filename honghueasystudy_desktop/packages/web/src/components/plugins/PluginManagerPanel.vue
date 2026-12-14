<template>
	<div
		class="plugins-panel"
		@dragover.prevent
		@drop.prevent="onDrop"
	>
		<div class="plugins-head">
			<div>
				<h2 class="plugins-title">扩展插件</h2>
				<p class="plugins-desc">
					插件独立于安装包分发，安装后才会出现在侧栏与简洁模式；卸载后入口立即消失。
				</p>
			</div>
			<div class="plugins-actions">
				<a-button @click="openFolder">打开插件目录</a-button>
				<a-button
					type="primary"
					:loading="installing"
					@click="install"
				>
					安装插件
				</a-button>
			</div>
		</div>

		<a-alert
			class="plugins-warning"
			type="warning"
		>
			插件与桌面端运行在同一进程，拥有读取文件、启动程序等能力。请只安装可信来源的
			.hhplugin 文件。
		</a-alert>

		<div
			v-if="loading"
			class="plugins-loading"
		>
			<a-spin />
		</div>

		<a-empty
			v-else-if="plugins.length === 0"
			description="还没有安装扩展插件"
		>
			<a-button
				type="primary"
				@click="install"
			>
				选择 .hhplugin 安装
			</a-button>
		</a-empty>

		<div
			v-else
			class="plugins-grid"
		>
			<a-card
				v-for="plugin in plugins"
				:key="plugin.id"
				class="plugin-card"
			>
				<div class="plugin-card__head">
					<Icon
						class="plugin-card__icon"
						:type="plugin.contributes?.menu?.icon || plugin.contributes?.simpleTab?.icon || 'extension'"
					/>
					<div class="plugin-card__title">{{ plugin.name }}</div>
					<a-tag size="small">v{{ plugin.version }}</a-tag>
					<a-tag
						v-if="plugin.error"
						size="small"
						color="red"
					>
						加载失败
					</a-tag>
					<a-tag
						v-else
						size="small"
						color="green"
					>
						已启用
					</a-tag>
				</div>
				<div class="plugin-card__desc">{{ plugin.description || '未提供说明' }}</div>
				<div
					v-if="plugin.error"
					class="plugin-card__error"
				>
					{{ plugin.error }}
				</div>
				<div class="plugin-card__meta">
					<span>ID：{{ plugin.id }}</span>
					<span v-if="plugin.contributes?.menu">侧栏入口：{{ plugin.contributes.menu.title }}</span>
					<span v-if="plugin.contributes?.simpleTab">简洁页签：{{ plugin.contributes.simpleTab.title }}</span>
				</div>
				<div class="plugin-card__actions">
					<a-button
						v-if="!plugin.error && (plugin.contributes?.menu || plugin.contributes?.simpleTab)"
						size="small"
						@click="openPlugin(plugin)"
					>
						打开
					</a-button>
					<a-popconfirm
						content="卸载后插件数据也会删除，确定继续？"
						@ok="uninstall(plugin)"
					>
						<a-button
							size="small"
							status="danger"
						>
							卸载
						</a-button>
					</a-popconfirm>
				</div>
			</a-card>
		</div>

		<div class="plugins-drop-hint">也可以把 .hhplugin 文件直接拖到这里安装</div>
	</div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Message } from '@arco-design/web-vue';
import type { PluginView } from '@honghu-desktop/app';
import Icon from '../Icon.vue';
import { remote } from '../../utils/remote';
import { electron } from '../../utils/node';
import { simpleActiveTab } from '../../store';
import { refreshPluginRoutes } from '../../plugins';

const { ipcRenderer } = electron;
const router = useRouter();
const route = useRoute();
const inSimpleMode = computed(() => route.path.startsWith('/simple'));

const plugins = ref<PluginView[]>([]);
const loading = ref(true);
const installing = ref(false);

function errorText(e: unknown): string {
	if (typeof e === 'string') return e;
	const message = (e as any)?.message;
	return message ? String(message) : String(e);
}

async function load(): Promise<void> {
	loading.value = true;
	try {
		plugins.value = (await remote.methods.call('pluginsList')) as PluginView[];
	} catch (e) {
		Message.error(`读取插件列表失败：${errorText(e)}`);
	} finally {
		loading.value = false;
	}
}

async function install(): Promise<void> {
	if (installing.value) return;
	installing.value = true;
	try {
		const plugin = (await remote.methods.call('pluginsInstall')) as PluginView | null;
		if (plugin) {
			Message.success(`已安装「${plugin.name}」`);
			await refreshPluginRoutes();
			await load();
		}
	} catch (e) {
		Message.error(`安装插件失败：${errorText(e)}`);
	} finally {
		installing.value = false;
	}
}

async function installFromPath(file: string): Promise<void> {
	if (installing.value) return;
	installing.value = true;
	try {
		const plugin = (await remote.methods.call('pluginsInstallFromPath', file)) as PluginView;
		if (plugin?.error) {
			Message.warning(`已安装，但插件加载失败：${plugin.error}`);
		} else {
			Message.success(`已安装「${plugin?.name || file}」`);
		}
		await refreshPluginRoutes();
		await load();
	} catch (e) {
		Message.error(`安装插件失败：${errorText(e)}`);
	} finally {
		installing.value = false;
	}
}

async function uninstall(plugin: PluginView): Promise<void> {
	try {
		await remote.methods.call('pluginsUninstall', plugin.id);
		Message.success(`已卸载「${plugin.name}」`);
		await refreshPluginRoutes();
		await load();
	} catch (e) {
		Message.error(`卸载插件失败：${errorText(e)}`);
	}
}

function openPlugin(plugin: PluginView): void {
	// 在简洁模式管理插件时，优先留在简洁模式；没有简洁页签的插件才切到专业页
	if (inSimpleMode.value && plugin.contributes?.simpleTab) {
		simpleActiveTab.value = `plugin:${plugin.id}`;
		return;
	}
	if (plugin.contributes?.menu) {
		router.push({ name: `plugin-${plugin.id}` });
		return;
	}
	if (plugin.contributes?.simpleTab) {
		simpleActiveTab.value = `plugin:${plugin.id}`;
		router.push('/simple');
	}
}

async function openFolder(): Promise<void> {
	try {
		await remote.methods.call('pluginsOpenFolder');
	} catch (e) {
		Message.error(`打开插件目录失败：${errorText(e)}`);
	}
}

function filePath(file: File): string {
	try {
		const webUtils = (electron as any).webUtils;
		if (webUtils?.getPathForFile) return webUtils.getPathForFile(file);
	} catch {}
	return (file as any).path || '';
}

function onDrop(event: DragEvent): void {
	const file = event.dataTransfer?.files?.[0];
	if (!file) return;
	const target = filePath(file);
	if (!target) {
		Message.warning('无法读取拖入文件的路径，请用「安装插件」选择文件');
		return;
	}
	if (!/\.(hhplugin|zip)$/i.test(target)) {
		Message.warning('只支持 .hhplugin 或 .zip 插件包');
		return;
	}
	installFromPath(target);
}

const handlePluginsChanged = () => {
	load();
};

onMounted(() => {
	load();
	ipcRenderer.on('plugins-changed', handlePluginsChanged);
});

onUnmounted(() => {
	(ipcRenderer as any).removeListener('plugins-changed', handlePluginsChanged);
});
</script>

<style scoped lang="less">
.plugins-panel {
	width: 100%;
}

.plugins-head {
	display: flex;
	align-items: flex-start;
	justify-content: space-between;
	gap: 20px;
	margin-bottom: 16px;
}

.plugins-title {
	margin: 0;
	font-size: 20px;
	font-weight: 600;
	color: var(--text-primary);
}

.plugins-desc {
	margin: 6px 0 0;
	font-size: 13px;
	line-height: 1.6;
	color: var(--text-tertiary);
}

.plugins-actions {
	display: flex;
	flex: 0 0 auto;
	gap: 8px;
}

.plugins-warning {
	margin-bottom: 18px;
}

.plugins-loading {
	display: flex;
	justify-content: center;
	padding: 80px 0;
}

.plugins-grid {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: 14px;
}

@media (max-width: 760px) {
	.plugins-grid {
		grid-template-columns: 1fr;
	}
}

.plugin-card__head {
	display: flex;
	align-items: center;
	gap: 8px;
	min-width: 0;
}

.plugin-card__icon {
	flex: 0 0 auto;
	font-size: 20px;
	color: var(--accent);
}

.plugin-card__title {
	flex: 1 1 auto;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: 14px;
	font-weight: 600;
	color: var(--text-primary);
}

.plugin-card__desc {
	margin-top: 10px;
	font-size: 13px;
	line-height: 1.6;
	color: var(--text-secondary);
}

.plugin-card__error {
	margin-top: 10px;
	padding: 8px 10px;
	border-radius: var(--r-sm);
	background: var(--danger-subtle, rgba(245, 63, 63, 0.08));
	color: rgb(var(--danger-6, 245, 63, 63));
	font-size: 12px;
	line-height: 1.5;
	word-break: break-all;
}

.plugin-card__meta {
	display: flex;
	flex-wrap: wrap;
	gap: 8px 16px;
	margin-top: 10px;
	font-size: 12px;
	color: var(--text-tertiary);
}

.plugin-card__actions {
	display: flex;
	gap: 8px;
	margin-top: 14px;
}

.plugins-drop-hint {
	margin-top: 22px;
	text-align: center;
	font-size: 12px;
	color: var(--text-disabled);
}
</style>
