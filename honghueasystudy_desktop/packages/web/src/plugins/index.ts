import { markRaw } from 'vue';
import type { PluginView } from '@honghu-desktop/app';
import { router } from '../route';
import { remote } from '../utils/remote';
import PluginPage from '../pages/plugin/index.vue';
import { forgetPluginUi } from './ui-loader';
import { pluginRegistry, setPlugins } from './registry';

/** 已注册的动态路由名，卸载/升级时按名移除 */
const dynamicRouteNames = new Set<string>();

function routeName(id: string): string {
	return `plugin-${id}`;
}

function needsMenuRoute(plugin: PluginView): boolean {
	return !plugin.error && !!plugin.ui && !!plugin.contributes?.menu;
}

/** 删除插件注入的 script/style，并忘掉已加载版本，下一次挂载会重新取代码 */
export function cleanupPluginAssets(id: string): void {
	forgetPluginUi(id);
	document.querySelectorAll(`[data-hh-plugin="${id}"]`).forEach((node) => node.remove());
}

/**
 * 把插件快照同步到路由与菜单。
 *
 * 先记录旧状态，再更新快照；当前正停在被卸载/升级的插件页时先回管理页，
 * 避免路由记录被移除后停留在未匹配状态。
 */
function applyPlugins(list: PluginView[]): void {
	const currentPluginId = router.currentRoute.value.meta?.pluginId as string | undefined;
	const before = new Map(pluginRegistry.plugins.map((plugin) => [plugin.id, plugin.version]));
	const next = new Map(list.map((plugin) => [plugin.id, plugin]));

	const removed = [...before.keys()].filter((id) => !next.has(id));
	const changed = [...before.entries()]
		.filter(([id, version]) => next.has(id) && next.get(id)!.version !== version)
		.map(([id]) => id);

	setPlugins(list);

	const currentGone =
		!!currentPluginId &&
		(!next.has(currentPluginId) ||
			changed.includes(currentPluginId) ||
			!needsMenuRoute(next.get(currentPluginId)!));

	if (currentGone && router.currentRoute.value.matched.length) {
		router.replace('/plugins').catch(() => {});
	}

	for (const id of [...removed, ...changed]) {
		const name = routeName(id);
		if (router.hasRoute(name)) router.removeRoute(name);
		dynamicRouteNames.delete(name);
		cleanupPluginAssets(id);
	}

	for (const plugin of list) {
		if (!needsMenuRoute(plugin)) {
			const name = routeName(plugin.id);
			if (router.hasRoute(name)) router.removeRoute(name);
			dynamicRouteNames.delete(name);
			continue;
		}
		const name = routeName(plugin.id);
		if (router.hasRoute(name)) continue;
		router.addRoute('index', {
			name,
			path: `plugin/${plugin.id}`,
			component: markRaw(PluginPage),
			meta: {
				icon: plugin.contributes!.menu!.icon,
				title: plugin.contributes!.menu!.title,
				pluginId: plugin.id
			}
		});
		dynamicRouteNames.add(name);
	}
}

/** 启动时同步：必须赶在首个页面渲染前完成，菜单才不会闪一下才出现 */
export function syncPluginRoutes(): void {
	try {
		const list = remote.methods.callSync('pluginsList') as PluginView[];
		applyPlugins(Array.isArray(list) ? list : []);
	} catch (e) {
		console.error('读取扩展插件列表失败', e);
	}
}

/** 安装/卸载/升级后由主进程 plugins-changed 事件触发 */
export async function refreshPluginRoutes(): Promise<void> {
	try {
		const list = (await remote.methods.call('pluginsList')) as PluginView[];
		applyPlugins(Array.isArray(list) ? list : []);
	} catch (e) {
		console.error('刷新扩展插件列表失败', e);
	}
}
