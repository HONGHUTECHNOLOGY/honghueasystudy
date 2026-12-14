import type { PluginView } from '@honghu-desktop/app';

/**
 * 插件 UI 产物加载器。
 *
 * 主进程用 hhplugin:// 协议提供文件；这里优先 fetch + Blob script：
 * - Blob 脚本在宿主页面同源执行，IIFE 的顶层 var 会挂到 window；
 * - fetch 失败时退回普通 <script src>，兼容不同 Chromium 对自定义协议的处理。
 */

const loadedVersion = new Map<string, string>();
const loadedGlobal = new Map<string, string>();

export function forgetPluginUi(id: string): void {
	loadedVersion.delete(id);
	const globalName = loadedGlobal.get(id);
	loadedGlobal.delete(id);
	if (globalName) {
		try {
			delete (window as any)[globalName];
		} catch {}
	}
}

function appendScript(src: string, pluginId: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const script = document.createElement('script');
		script.src = src;
		script.async = true;
		script.dataset.hhPlugin = pluginId;
		script.onload = () => resolve();
		script.onerror = () => reject(new Error(`插件脚本加载失败：${src}`));
		document.head.appendChild(script);
	});
}

/** 把 CSS 里的相对资源改写成 hhplugin:// 绝对地址，避免注入 <style> 后按宿主页面解析 */
function rewriteCssUrls(css: string, styleUrl: string): string {
	const base = new URL('.', styleUrl).toString();
	return css.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g, (raw, _quote, value: string) => {
		const target = String(value || '').trim();
		if (!target || target.startsWith('#') || /^(data:|https?:|blob:|hhplugin:)/i.test(target)) return raw;
		try {
			return `url("${new URL(target, base).toString()}")`;
		} catch {
			return raw;
		}
	});
}

async function injectStyleFallback(plugin: PluginView): Promise<void> {
	if (!plugin.styleUrl) return;
	const css = await fetch(plugin.styleUrl).then((response) => {
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return response.text();
	});
	const style = document.createElement('style');
	style.dataset.hhPlugin = plugin.id;
	style.id = `hh-plugin-style-${plugin.id}`;
	style.textContent = rewriteCssUrls(css, plugin.styleUrl);
	document.head.appendChild(style);
}

/** 样式只注入一次；link 失败时抓取 CSS 文本并改写资源地址 */
export function ensurePluginStyle(plugin: PluginView): void {
	if (!plugin.styleUrl) return;
	if (document.getElementById(`hh-plugin-style-${plugin.id}`)) return;
	const link = document.createElement('link');
	link.id = `hh-plugin-style-${plugin.id}`;
	link.rel = 'stylesheet';
	link.href = plugin.styleUrl;
	link.dataset.hhPlugin = plugin.id;
	link.onerror = () => {
		link.remove();
		injectStyleFallback(plugin).catch((e) => console.error(`插件样式加载失败：${plugin.id}`, e));
	};
	document.head.appendChild(link);
}

/** 确保插件 IIFE 已执行，并返回它暴露的全局对象 */
export async function loadPluginUi(plugin: PluginView): Promise<any> {
	if (!plugin.ui?.global || !plugin.uiUrl) throw new Error('插件没有可用的 UI 入口');
	const globalName = plugin.ui.global;
	if (loadedVersion.get(plugin.id) === plugin.version && (window as any)[globalName]) {
		return (window as any)[globalName];
	}

	try {
		const response = await fetch(plugin.uiUrl);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const code = await response.text();
		const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
		try {
			await appendScript(blobUrl, plugin.id);
		} finally {
			URL.revokeObjectURL(blobUrl);
		}
	} catch (e) {
		// 自定义协议 fetch 被拦截时退回普通脚本；普通脚本成功与否由 onerror 判断
		await appendScript(plugin.uiUrl, plugin.id);
	}

	const mod = (window as any)[globalName];
	if (!mod || typeof mod.mount !== 'function') {
		throw new Error(`插件 UI 未导出 ${globalName}.mount`);
	}
	loadedVersion.set(plugin.id, plugin.version);
	loadedGlobal.set(plugin.id, globalName);
	return mod;
}
