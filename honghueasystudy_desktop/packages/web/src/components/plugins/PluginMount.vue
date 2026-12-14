<template>
	<div class="plugin-mount">
		<a-alert
			v-if="error"
			type="error"
			:title="`插件 ${plugin.name} 加载失败`"
		>
			{{ error }}
		</a-alert>
		<div
			v-show="!error"
			ref="host"
			class="plugin-mount__host"
		/>
		<div
			v-if="loading"
			class="plugin-mount__loading"
		>
			<a-spin />
		</div>
	</div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { PluginView } from '@honghu-desktop/app';
import { remote } from '../../utils/remote';
import { electron } from '../../utils/node';
import { ensurePluginStyle, loadPluginUi } from '../../plugins/ui-loader';

const props = withDefaults(defineProps<{ plugin: PluginView; active?: boolean }>(), { active: true });
const { ipcRenderer } = electron;

const host = ref<HTMLElement>();
const error = ref('');
const loading = ref(true);

let instance: { unmount?: () => void; setActive?: (active: boolean) => void } | null = null;
let mountedKey = '';

function pluginKey(): string {
	return `${props.plugin.id}@${props.plugin.version}`;
}

function unwrapError(e: unknown): string {
	if (typeof e === 'string') return e;
	const message = (e as any)?.message;
	return message ? String(message) : String(e);
}

function createApi() {
	const plugin = props.plugin;
	return {
		id: plugin.id,
		plugin,
		methodNames: plugin.methodNames,
		call: (method: string, ...args: any[]) => remote.methods.call('pluginsCall', plugin.id, method, ...args),
		hostCall: (method: string, ...args: any[]) =>
			remote.methods.call('pluginsHostCall', plugin.id, method, ...args),
		configGet: () => remote.methods.callSync('pluginsConfigGet', plugin.id) || {},
		configSet: (patch: Record<string, any>) => remote.methods.call('pluginsConfigSet', plugin.id, patch),
		on: (event: string, listener: (event: unknown, payload: any) => void) => {
			const channel = `plugin:${plugin.id}:${event}`;
			const wrapped = (_event: unknown, payload: any) => listener(_event, payload);
			ipcRenderer.on(channel, wrapped as any);
			return () => {
				try {
					(ipcRenderer as any).removeListener(channel, wrapped);
				} catch {}
			};
		},
		resourceUrl: (relative: string) => `hhplugin://${plugin.id}/${String(relative).replace(/^\/+/, '')}`,
		isActive: () => props.active !== false
	};
}

async function mountPlugin() {
	const key = pluginKey();
	if (mountedKey === key) return;
	unmountPlugin();
	mountedKey = key;
	error.value = '';
	loading.value = true;

	try {
		ensurePluginStyle(props.plugin);
		const factory = await loadPluginUi(props.plugin);
		if (!host.value) return;
		host.value.innerHTML = '';
		instance = factory.mount(host.value, createApi()) || null;
		instance?.setActive?.(props.active !== false);
	} catch (e) {
		error.value = unwrapError(e);
		console.error(`插件 ${props.plugin.id} UI 加载失败`, e);
	} finally {
		loading.value = false;
	}
}

function unmountPlugin() {
	try {
		instance?.unmount?.();
	} catch (e) {
		console.error('卸载插件 UI 失败', e);
	}
	instance = null;
	mountedKey = '';
	if (host.value) host.value.innerHTML = '';
}

watch(
	() => pluginKey(),
	() => {
		if (host.value) mountPlugin();
	}
);

watch(
	() => props.active,
	(value) => instance?.setActive?.(value !== false)
);

onMounted(mountPlugin);
onBeforeUnmount(unmountPlugin);
</script>

<style scoped>
.plugin-mount {
	position: relative;
	width: 100%;
}

.plugin-mount__host {
	width: 100%;
}

.plugin-mount__loading {
	position: absolute;
	inset: 0;
	display: flex;
	align-items: center;
	justify-content: center;
	min-height: 120px;
	pointer-events: none;
}
</style>
