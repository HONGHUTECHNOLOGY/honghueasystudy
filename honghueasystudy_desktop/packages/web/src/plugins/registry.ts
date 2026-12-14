import { computed, reactive } from 'vue';
import type { PluginView } from '@honghu-desktop/app';

/** 已安装且已加载的插件；渲染端只依赖这份快照决定菜单/页签 */
export const pluginRegistry = reactive({
	plugins: [] as PluginView[]
});

export function setPlugins(list: PluginView[]): void {
	pluginRegistry.plugins = Array.isArray(list) ? list : [];
}

export function pluginById(id: string): PluginView | undefined {
	return pluginRegistry.plugins.find((plugin) => plugin.id === id);
}

/** 只有加载成功且声明了 menu 的插件才出现在专业模式侧栏 */
export const pluginMenuItems = computed(() =>
	pluginRegistry.plugins
		.filter((plugin) => !plugin.error && plugin.ui && plugin.contributes?.menu)
		.map((plugin) => ({
			name: `plugin-${plugin.id}`,
			path: `/plugin/${plugin.id}`,
			pluginId: plugin.id,
			meta: {
				icon: plugin.contributes!.menu!.icon,
				title: plugin.contributes!.menu!.title
			}
		}))
);

/** 简洁模式页签：与专业模式菜单独立，插件可以只贡献其中一个 */
export const pluginSimpleTabs = computed(() =>
	pluginRegistry.plugins
		.filter((plugin) => !plugin.error && plugin.ui && plugin.contributes?.simpleTab)
		.map((plugin) => ({
			key: `plugin:${plugin.id}`,
			pluginId: plugin.id,
			label: plugin.contributes!.simpleTab!.title,
			icon: plugin.contributes!.simpleTab!.icon,
			badge: ''
		}))
);
