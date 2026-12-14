/**
 * 外部扩展插件契约。
 *
 * 插件是仓库外独立分发的 zip 包（.hhplugin），主进程只依赖这份最小清单，
 * 不关心插件内部实现；渲染端也只用 PluginView 决定是否注入菜单/页签。
 */

/** 插件向侧栏贡献的入口 */
export interface PluginMenuContribution {
	title: string;
	/** Material Icons 名称，与宿主侧栏/页签使用同一套图标 */
	icon: string;
}

/** 插件向简洁模式贡献的页签 */
export interface PluginSimpleTabContribution {
	title: string;
	icon: string;
}

/** 插件 UI 产物；没有 UI 的纯后台插件可以省略 */
export interface PluginUiContribution {
	/** 相对插件根目录的 IIFE 入口 */
	entry: string;
	/** 相对插件根目录的样式文件 */
	style?: string;
	/** IIFE 暴露到 window 的全局变量名 */
	global: string;
}

/** 插件声明的宿主能力白名单 */
export interface PluginPermissions {
	/**
	 * 允许插件 UI 透传调用的宿主 remote 方法。
	 *
	 * 只用于宿主已有能力；插件自身的方法走 pluginsCall。
	 */
	hostMethods?: string[];
}

/** plugin.json 的结构 */
export interface PluginManifest {
	id: string;
	name: string;
	version: string;
	description?: string;
	/** 插件 API 版本，当前只支持 1 */
	apiVersion: number;
	/** 最低宿主版本，可选 */
	minHostVersion?: string;
	/** 相对插件根目录的主进程入口（CommonJS） */
	main: string;
	ui?: PluginUiContribution;
	contributes?: {
		menu?: PluginMenuContribution;
		simpleTab?: PluginSimpleTabContribution;
	};
	permissions?: PluginPermissions;
}

/** 渲染端看到的已安装插件信息 */
export interface PluginView {
	id: string;
	name: string;
	version: string;
	description?: string;
	apiVersion: number;
	ui?: PluginUiContribution;
	contributes?: PluginManifest['contributes'];
	/** 插件主进程注册的方法名；UI 用它判断哪些调用走 pluginsCall */
	methodNames: string[];
	/** 由 hhplugin:// 协议提供的 UI 入口（带版本查询串） */
	uiUrl?: string;
	styleUrl?: string;
	/** 主进程激活失败时的原因；有值时宿主不注入菜单/页签 */
	error?: string;
}

/** 主进程 activate(ctx) 的返回值 */
export interface PluginActivation {
	methods?: Record<string, (...args: any[]) => any>;
	dispose?: () => void;
}
