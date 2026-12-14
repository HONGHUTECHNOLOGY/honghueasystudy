/**
 * 外部扩展插件管理器。
 *
 * 设计约束：
 * - 插件只从 userData/plugins 加载，安装包与更新包不会覆盖用户插件；
 * - 插件主进程入口是 CommonJS，激活后通过 pluginsCall 暴露方法，不污染宿主 remote 方法表；
 * - 渲染端 UI 由 hhplugin:// 协议提供，独立 IIFE 挂载，菜单/页签完全由 plugin.json 驱动。
 */

import { app, BrowserWindow, dialog, OpenDialogOptions, protocol, shell } from 'electron';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import AdmZip from 'adm-zip';
import semver from 'semver';
import { Logger } from '../logger';
import { store } from '../store';
import { PluginActivation, PluginManifest, PluginView } from './types';

const logger = Logger('plugins');

const PLUGIN_API_VERSION = 1;
const MAX_PLUGIN_BYTES = 600 * 1024 * 1024;
const MAX_PLUGIN_ENTRIES = 5000;
const ACTIVATE_TIMEOUT_MS = 15000;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
const GLOBAL_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** 不允许插件透传调用的宿主方法；即使 plugin.json 声明了也拒绝 */
const HOST_METHOD_DENY_PREFIX = 'plugins';
const HOST_METHOD_DENY = new Set(['saveStore', 'download', 'unzip', 'openFolder', 'getRawScripts']);

interface LoadedPlugin {
	id: string;
	dir: string;
	manifest?: PluginManifest;
	view: PluginView;
	methods: Record<string, (...args: any[]) => any>;
	dispose?: () => void;
}

const loaded = new Map<string, LoadedPlugin>();
let mainWindow: BrowserWindow | null = null;
let hostMethods: Record<string, (...args: any[]) => any> = {};
let protocolReady = false;

/** 插件安装根目录 */
function pluginsFolder(): string {
	return path.join(app.getPath('userData'), 'plugins');
}

/** 插件数据根目录（与代码分开，卸载时可单独清理） */
function pluginDataFolder(): string {
	return path.join(app.getPath('userData'), 'plugin-data');
}

function ensureDir(dir: string): void {
	fs.mkdirSync(dir, { recursive: true });
}

/** 读取插件数据；损坏时按空对象处理，避免一个坏文件让插件管理器整体不可用 */
function readData(id: string): Record<string, any> {
	try {
		const text = fs.readFileSync(path.join(pluginDataFolder(), `${id}.json`), 'utf-8');
		const data = JSON.parse(text);
		return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
	} catch {
		return {};
	}
}

function writeData(id: string, data: Record<string, any>): void {
	ensureDir(pluginDataFolder());
	fs.writeFileSync(path.join(pluginDataFolder(), `${id}.json`), JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * 插件主进程使用的存储。
 *
 * 只暴露 get/set/all，不把宿主 electron-store 整个交出去：
 * 插件的数据与宿主配置分开落盘，卸载时可一并清理。
 *
 * 每次读写都重新读文件：插件 UI 与主进程共用同一份 plugin-data，
 * 若在内存里缓存一份，主进程写自己的存储键时会把 UI 刚保存的配置覆盖掉。
 */
function createStorage(id: string) {
	return {
		all: () => readData(id),
		get: (key: string) => readData(id)[key],
		set: (key: string, value: any) => {
			writeData(id, { ...readData(id), [key]: value });
		}
	};
}

/**
 * 把相对路径解析到插件目录内。
 *
 * 同时拒绝绝对路径、盘符、反斜杠和 `..`，防止 zip 里的 main/ui 逃逸到用户目录之外。
 */
function resolveInside(root: string, relative: string): string {
	if (typeof relative !== 'string' || !relative.trim()) throw new Error('插件路径为空');
	if (relative.includes('\0') || relative.includes('\\')) throw new Error(`插件路径不合法：${relative}`);
	if (path.isAbsolute(relative) || /^[A-Za-z]:/.test(relative)) throw new Error(`插件路径不能是绝对路径：${relative}`);
	const parts = relative.split('/');
	if (parts.some((part) => part === '..' || part === '.' || part === '')) {
		throw new Error(`插件路径不能包含相对跳转：${relative}`);
	}
	const full = path.resolve(root, relative);
	const normalizedRoot = path.resolve(root);
	if (full !== normalizedRoot && !full.startsWith(normalizedRoot + path.sep)) {
		throw new Error(`插件路径越界：${relative}`);
	}
	return full;
}

function isSafeRelative(relative: unknown): boolean {
	if (typeof relative !== 'string' || !relative.trim()) return false;
	if (relative.includes('\0') || relative.includes('\\')) return false;
	if (path.isAbsolute(relative) || /^[A-Za-z]:/.test(relative)) return false;
	return !relative.split('/').some((part) => part === '..' || part === '.' || part === '');
}

function assertFile(root: string, relative: string, label: string): string {
	const full = resolveInside(root, relative);
	if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
		throw new Error(`${label} 不存在：${relative}`);
	}
	return full;
}

function validateManifest(input: any): PluginManifest {
	if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('plugin.json 必须是对象');
	const manifest = input as PluginManifest;

	if (!ID_PATTERN.test(String(manifest.id || ''))) {
		throw new Error('插件 id 只能是小写字母、数字和连字符（2–64 位）');
	}
	if (!String(manifest.name || '').trim()) throw new Error('插件 name 不能为空');
	if (!semver.valid(String(manifest.version || ''))) throw new Error(`插件版本号不合法：${manifest.version}`);
	if (Number(manifest.apiVersion) !== PLUGIN_API_VERSION) {
		throw new Error(`插件 API 版本不支持：${manifest.apiVersion}（当前 ${PLUGIN_API_VERSION}）`);
	}
	if (manifest.minHostVersion && !semver.validRange(String(manifest.minHostVersion))) {
		throw new Error(`最低宿主版本不合法：${manifest.minHostVersion}`);
	}
	if (!isSafeRelative(manifest.main)) throw new Error('插件 main 必须是插件目录内的相对路径');

	if (manifest.ui) {
		if (!isSafeRelative(manifest.ui.entry)) throw new Error('插件 ui.entry 必须是插件目录内的相对路径');
		if (manifest.ui.style && !isSafeRelative(manifest.ui.style)) {
			throw new Error('插件 ui.style 必须是插件目录内的相对路径');
		}
		if (!GLOBAL_PATTERN.test(String(manifest.ui.global || ''))) {
			throw new Error('插件 ui.global 必须是合法的 JavaScript 变量名');
		}
	}

	for (const key of ['menu', 'simpleTab'] as const) {
		const item = manifest.contributes?.[key];
		if (!item) continue;
		if (!String(item.title || '').trim()) throw new Error(`插件 contributes.${key}.title 不能为空`);
		if (!/^[a-z0-9_]+$/.test(String(item.icon || ''))) {
			throw new Error(`插件 contributes.${key}.icon 必须是 Material Icons 名称`);
		}
	}

	if (manifest.permissions?.hostMethods !== undefined) {
		if (!Array.isArray(manifest.permissions.hostMethods)) throw new Error('permissions.hostMethods 必须是数组');
		for (const method of manifest.permissions.hostMethods) {
			if (typeof method !== 'string' || !method.trim()) throw new Error('permissions.hostMethods 含非法方法名');
		}
	}

	return manifest;
}

function errorView(id: string, description: string, error: string): PluginView {
	return {
		id,
		name: id,
		version: '0.0.0',
		description,
		apiVersion: PLUGIN_API_VERSION,
		methodNames: [],
		error
	};
}

/** 组装渲染端可见信息；uiUrl 带版本号，插件升级后不会被浏览器缓存卡住 */
function buildView(dir: string, manifest: PluginManifest, methodNames: string[], error?: string): PluginView {
	const view: PluginView = {
		id: manifest.id,
		name: manifest.name,
		version: manifest.version,
		description: manifest.description || '',
		apiVersion: manifest.apiVersion,
		ui: manifest.ui,
		contributes: manifest.contributes,
		methodNames,
		error
	};

	if (manifest.ui && !error) {
		const version = encodeURIComponent(manifest.version);
		view.uiUrl = `hhplugin://${manifest.id}/${manifest.ui.entry}?v=${version}`;
		if (manifest.ui.style) {
			view.styleUrl = `hhplugin://${manifest.id}/${manifest.ui.style}?v=${version}`;
		}
	}

	return view;
}

function clearRequireCache(dir: string): void {
	const prefix = path.resolve(dir) + path.sep;
	for (const key of Object.keys(require.cache)) {
		if (key === path.resolve(dir) || key.startsWith(prefix)) {
			delete require.cache[key];
		}
	}
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			}
		);
	});
}

function createContext(dir: string, manifest: PluginManifest) {
	const id = manifest.id;
	return {
		id,
		manifest,
		pluginDir: dir,
		resourcesDir: path.join(dir, 'resources'),
		app,
		dialog,
		storage: createStorage(id),
		getAppStoreValue: (key: string) => store.get(key as any),
		getWebContents: () => mainWindow?.webContents,
		emit: (event: string, payload?: any) => emitToRenderer(id, event, payload),
		log: (level: 'info' | 'warn' | 'error', ...args: any[]) => logger[level](`[${id}]`, ...args)
	};
}

/** 事件统一加插件前缀，避免不同插件的同名事件串台 */
function emitToRenderer(id: string, event: string, payload?: any): void {
	try {
		const contents = mainWindow?.webContents;
		if (contents && !contents.isDestroyed()) {
			contents.send(`plugin:${id}:${event}`, payload);
		}
	} catch {}
}

/**
 * 加载一个已解压插件目录。
 *
 * 清单/文件校验失败会抛出（安装阶段可回滚）；activate 内部失败只记在 view.error，
 * 插件仍保持已安装状态，用户可以在管理页看到失败原因并卸载重装。
 */
async function loadPluginDir(dir: string): Promise<LoadedPlugin> {
	const manifestPath = path.join(dir, 'plugin.json');
	if (!fs.existsSync(manifestPath)) throw new Error('缺少 plugin.json');
	const manifest = validateManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf-8')));
	if (path.basename(dir) !== manifest.id) {
		throw new Error(`插件目录名必须与 id 一致：${path.basename(dir)} ≠ ${manifest.id}`);
	}

	if (manifest.minHostVersion && !semver.satisfies(app.getVersion(), manifest.minHostVersion)) {
		throw new Error(`需要宿主版本 ${manifest.minHostVersion}，当前 ${app.getVersion()}`);
	}

	const mainPath = assertFile(dir, manifest.main, '插件主入口');
	if (manifest.ui) {
		assertFile(dir, manifest.ui.entry, '插件 UI 入口');
		if (manifest.ui.style) assertFile(dir, manifest.ui.style, '插件 UI 样式');
	}

	clearRequireCache(dir);

	let methods: Record<string, (...args: any[]) => any> = {};
	let dispose: (() => void) | undefined;
	let error: string | undefined;

	try {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const mod = require(mainPath);
		const activate = typeof mod?.activate === 'function' ? mod.activate : mod?.default?.activate;
		if (typeof activate !== 'function') throw new Error('插件主入口未导出 activate(ctx)');

		const activation = (await withTimeout(
			Promise.resolve(activate(createContext(dir, manifest))),
			ACTIVATE_TIMEOUT_MS,
			`插件激活超时（${ACTIVATE_TIMEOUT_MS}ms）`
		)) as PluginActivation | undefined;

		const rawMethods = activation?.methods || mod?.methods || {};
		methods = {};
		for (const name of Object.keys(rawMethods)) {
			if (typeof rawMethods[name] === 'function') methods[name] = rawMethods[name];
		}
		dispose = typeof activation?.dispose === 'function' ? activation.dispose : mod?.dispose;
	} catch (e: any) {
		error = String(e?.message || e);
		methods = {};
		dispose = undefined;
		logger.error(`插件 ${manifest.id} 激活失败`, e);
	}

	const methodNames = Object.keys(methods);
	const view = buildView(dir, manifest, methodNames, error);
	return { id: manifest.id, dir, manifest, view, methods, dispose };
}

/** 扫描已安装目录；损坏的插件也保留一条错误记录，便于用户在管理页卸载 */
async function scanInstalled(): Promise<void> {
	ensureDir(pluginsFolder());
	const entries = fs.readdirSync(pluginsFolder(), { withFileTypes: true }).filter((entry) => entry.isDirectory());
	for (const entry of entries) {
		const dir = path.join(pluginsFolder(), entry.name);
		if (entry.name.startsWith('.')) continue;
		try {
			const plugin = await loadPluginDir(dir);
			loaded.set(plugin.id, plugin);
		} catch (e: any) {
			const id = ID_PATTERN.test(entry.name) ? entry.name : entry.name.toLowerCase();
			loaded.set(id, {
				id,
				dir,
				view: errorView(id, '', String(e?.message || e)),
				methods: {}
			});
			logger.error(`插件目录 ${entry.name} 加载失败`, e);
		}
	}
}

function listViews(): PluginView[] {
	return [...loaded.values()]
		.map((plugin) => plugin.view)
		.sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
}

function notifyChanged(): void {
	try {
		const contents = mainWindow?.webContents;
		if (contents && !contents.isDestroyed()) contents.send('plugins-changed');
	} catch {}
}

/** 校验 zip 条目，拒绝路径穿越、符号链接、超大包与条目爆炸 */
function inspectZip(zip: AdmZip): { prefix: string; totalBytes: number } {
	const entries = zip.getEntries();
	if (entries.length > MAX_PLUGIN_ENTRIES) throw new Error(`插件包条目过多：${entries.length}`);

	let totalBytes = 0;
	for (const entry of entries) {
		const name = entry.entryName;
		if (!name || name.includes('\0') || name.includes('\\')) throw new Error(`插件包路径不合法：${name}`);
		if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw new Error(`插件包不能包含绝对路径：${name}`);
		if (name.split('/').some((part) => part === '..')) throw new Error(`插件包不能包含 ..：${name}`);
		// 符号链接：unix 模式下高 16 位是文件类型
		const mode = (entry.attr >>> 16) & 0o170000;
		if (mode === 0o120000) throw new Error(`插件包不能包含符号链接：${name}`);
		totalBytes += Number(entry.header.size) || 0;
		if (totalBytes > MAX_PLUGIN_BYTES) throw new Error('插件解压后体积超过 600MB');
	}

	let prefix = '';
	if (!zip.getEntry('plugin.json')) {
		const candidates = entries
			.filter((entry) => /^[^/]+\/plugin\.json$/.test(entry.entryName))
			.map((entry) => entry.entryName.slice(0, entry.entryName.indexOf('/')));
		const unique = [...new Set(candidates)];
		if (unique.length !== 1) throw new Error('插件包根目录必须包含 plugin.json（或只有一个顶层目录）');
		prefix = unique[0] + '/';
	}

	for (const entry of entries) {
		if (entry.entryName === prefix.slice(0, -1)) continue;
		if (!entry.entryName.startsWith(prefix)) throw new Error(`插件包只能有一个顶层目录：${entry.entryName}`);
	}

	return { prefix, totalBytes };
}

function removeDirSafe(dir: string): void {
	try {
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
	} catch (e) {
		logger.warn(`删除插件目录失败：${dir}`, e);
		throw e;
	}
}

function deactivatePlugin(id: string): void {
	const plugin = loaded.get(id);
	if (!plugin) return;
	try {
		plugin.dispose?.();
	} catch (e) {
		logger.error(`插件 ${id} dispose 失败`, e);
	}
	clearRequireCache(plugin.dir);
	loaded.delete(id);
}

/**
 * 从 .hhplugin 安装/覆盖插件。
 *
 * 先解压到 plugins/.staging-*，校验清单与文件，再替换目标目录；失败时只留下旧版本。
 */
async function installFromFile(file: string): Promise<PluginView> {
	if (typeof file !== 'string' || !file.trim()) throw new Error('插件路径为空');
	const ext = path.extname(file).toLowerCase();
	if (ext !== '.hhplugin' && ext !== '.zip') throw new Error('只支持 .hhplugin 或 .zip 插件包');
	if (!fs.existsSync(file)) throw new Error(`插件包不存在：${file}`);

	ensureDir(pluginsFolder());
	const staging = path.join(pluginsFolder(), `.staging-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
	ensureDir(staging);

	try {
		const zip = new AdmZip(file);
		const { prefix } = inspectZip(zip);
		zip.extractAllTo(staging, true);

		const root = prefix ? path.join(staging, prefix.slice(0, -1)) : staging;
		const manifestPath = path.join(root, 'plugin.json');
		if (!fs.existsSync(manifestPath)) throw new Error('插件包缺少 plugin.json');
		const manifest = validateManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf-8')));
		assertFile(root, manifest.main, '插件主入口');
		if (manifest.ui) {
			assertFile(root, manifest.ui.entry, '插件 UI 入口');
			if (manifest.ui.style) assertFile(root, manifest.ui.style, '插件 UI 样式');
		}

		const dest = path.join(pluginsFolder(), manifest.id);
		deactivatePlugin(manifest.id);
		if (fs.existsSync(dest)) removeDirSafe(dest);

		// 同一磁盘分区内 rename 是原子替换；跨分区时退化为复制
		try {
			fs.renameSync(root, dest);
		} catch (e) {
			logger.warn('插件目录 rename 失败，改为复制', e);
			fs.cpSync(root, dest, { recursive: true });
			removeDirSafe(root);
		}
		if (staging !== root) removeDirSafe(staging);

		const plugin = await loadPluginDir(dest);
		loaded.set(plugin.id, plugin);
		notifyChanged();
		return plugin.view;
	} catch (e) {
		removeDirSafe(staging);
		throw e;
	}
}

async function installInteractive(): Promise<PluginView | null> {
	const options: OpenDialogOptions = {
		title: '安装扩展插件',
		properties: ['openFile'],
		filters: [{ name: '鸿鹄扩展插件', extensions: ['hhplugin', 'zip'] }]
	};
	const result = mainWindow
		? await dialog.showOpenDialog(mainWindow, options)
		: await dialog.showOpenDialog(options);
	if (result.canceled || !result.filePaths.length) return null;
	return installFromFile(result.filePaths[0]);
}

async function uninstall(id: string): Promise<PluginView[]> {
	if (!ID_PATTERN.test(String(id || ''))) throw new Error(`插件 id 不合法：${id}`);
	deactivatePlugin(id);
	const dir = path.join(pluginsFolder(), id);
	if (fs.existsSync(dir)) removeDirSafe(dir);
	const dataFile = path.join(pluginDataFolder(), `${id}.json`);
	if (fs.existsSync(dataFile)) fs.rmSync(dataFile, { force: true });
	notifyChanged();
	return listViews();
}

/** 插件自身方法：只允许调用激活时返回的 methods */
async function callPlugin(id: string, method: string, args: any[]): Promise<any> {
	const plugin = loaded.get(id);
	if (!plugin) throw new Error(`插件未安装或未加载：${id}`);
	if (plugin.view.error) throw new Error(`插件加载失败：${plugin.view.error}`);
	if (!Object.prototype.hasOwnProperty.call(plugin.methods, method)) {
		throw new Error(`插件 ${id} 没有方法：${method}`);
	}
	return await plugin.methods[method](...args);
}

/** 插件 UI 透传调用宿主方法：必须显式声明在白名单里，敏感方法永远拒绝 */
async function callHost(id: string, method: string, args: any[]): Promise<any> {
	const plugin = loaded.get(id);
	if (!plugin?.manifest) throw new Error(`插件未安装或未加载：${id}`);
	if (method.startsWith(HOST_METHOD_DENY_PREFIX) || HOST_METHOD_DENY.has(method)) {
		throw new Error(`宿主方法不允许插件调用：${method}`);
	}
	const allowed = plugin.manifest.permissions?.hostMethods || [];
	if (!allowed.includes(method)) throw new Error(`插件 ${id} 未声明宿主方法权限：${method}`);
	const fn = hostMethods[method];
	if (typeof fn !== 'function') throw new Error(`宿主方法不存在：${method}`);
	return await fn(...args);
}

async function openFolder(id?: string): Promise<void> {
	const target = id ? path.join(pluginsFolder(), id) : pluginsFolder();
	ensureDir(target);
	await shell.openPath(target);
}

/**
 * 注册 hhplugin:// 协议。
 *
 * 必须在 app ready 之前调用 registerSchemesAsPrivileged；handle 在 ready 后注册。
 * 返回的 JS/CSS 允许跨源读取（宿主页面是 file:// 或 localhost），并禁止缓存旧版本。
 */
protocol.registerSchemesAsPrivileged([
	{
		scheme: 'hhplugin',
		privileges: {
			standard: true,
			secure: true,
			supportFetchAPI: true,
			corsEnabled: true,
			bypassCSP: true
		}
	}
]);

const MIME_TYPES: Record<string, string> = {
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.html': 'text/html; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.ttf': 'font/ttf',
	'.map': 'application/json; charset=utf-8'
};

function registerProtocol(): void {
	if (protocolReady) return;
	protocolReady = true;
	protocol.handle('hhplugin', async (request) => {
		try {
			const url = new URL(request.url);
			const id = url.hostname;
			const plugin = loaded.get(id);
			if (!plugin) return new Response('Not Found', { status: 404 });
			const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
			if (!relative) return new Response('Not Found', { status: 404 });
			const file = resolveInside(plugin.dir, relative);
			if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
				return new Response('Not Found', { status: 404 });
			}
			const body = fs.readFileSync(file);
			const headers = new Headers({
				'Content-Type': MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
				'Access-Control-Allow-Origin': '*',
				'Cache-Control': 'no-cache'
			});
			return new Response(new Uint8Array(body), { status: 200, headers });
		} catch (e) {
			logger.warn('hhplugin 请求失败', e);
			return new Response('Bad Request', { status: 400 });
		}
	});
}

/** 启动时加载全部已安装插件；单个插件失败不影响其他插件与宿主启动 */
export async function activatePlugins(window: BrowserWindow): Promise<void> {
	mainWindow = window;
	registerProtocol();
	loaded.clear();
	await scanInstalled();
	logger.info(`已加载 ${loaded.size} 个扩展插件`);
}

/** 退出时清理插件定时器/子进程；不删除插件文件 */
export function disposePlugins(): void {
	for (const id of [...loaded.keys()]) {
		try {
			deactivatePlugin(id);
		} catch (e) {
			logger.error(`清理插件 ${id} 失败`, e);
		}
	}
	loaded.clear();
}

/** remote.register 在方法表建好后注入，供 pluginsHostCall 做白名单转发 */
export function setHostMethods(methods: Record<string, (...args: any[]) => any>): void {
	hostMethods = methods;
}

/** 暴露给 remote.register 的扁平方法表 */
export const pluginRemoteMethods = {
	pluginsList: () => listViews(),
	pluginsInstall: () => installInteractive(),
	pluginsInstallFromPath: (file: string) => installFromFile(file),
	pluginsUninstall: (id: string) => uninstall(id),
	pluginsCall: (id: string, method: string, ...args: any[]) => callPlugin(id, method, args),
	pluginsHostCall: (id: string, method: string, ...args: any[]) => callHost(id, method, args),
	pluginsConfigGet: (id: string) => readData(id),
	pluginsConfigSet: (id: string, patch: Record<string, any>) => {
		// 卸载时渲染端会晚一步卸载插件 UI，onUnmounted 里的保存不能把已删除的数据文件重新写回来
		if (!loaded.has(id)) throw new Error(`插件未安装或已卸载：${id}`);
		if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('插件配置必须是对象');
		writeData(id, { ...readData(id), ...patch });
	},
	pluginsOpenFolder: (id?: string) => openFolder(id)
};
