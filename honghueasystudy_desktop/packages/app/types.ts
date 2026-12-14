import { OriginalAppStore } from './src/store';
import { ScriptWorker } from './src/worker';

export { RemoteMethods } from './src/tasks/remote.register';
export type AppStore = typeof OriginalAppStore;

/** 超星签到助手类型 */
export type {
	SigninAccountConfig,
	SigninAccountView,
	SigninActivity,
	SigninLog,
	SigninType
} from './src/signin/core/types';
export type { CheckResult } from './src/signin/manager';

/** 蓝牙打卡（BLE 广播模拟）类型 */
export type {
	BleAdvertConfig,
	BleCapabilities,
	BlePlatform,
	BlePreviewResult,
	BleSection,
	BleState,
	BleStatus,
	BleTemplate
} from './src/bluetooth/types';

/** 外部扩展插件类型 */
export type {
	PluginActivation,
	PluginManifest,
	PluginMenuContribution,
	PluginPermissions,
	PluginSimpleTabContribution,
	PluginUiContribution,
	PluginView
} from './src/plugins/types';

export { ScriptWorker };

export interface UserScripts {
	id: number;
	/** 用户脚本链接 */
	url: string;
	/** 启动自动安装脚本 */
	enable: boolean;
	/**
	 * 脚本信息
	 */
	info: any;
	/** 是否为本地脚本 */
	isLocalScript: boolean;
	/** 是否为网络链接加载的脚本 */
	isInternetLinkScript: boolean;
	/** 上次成功安装到浏览器的版本，undefined 表示从未通过鸿鹄易学安装过 */
	lastInstalledVersion?: string;
	/** 脚本信息上次更新时间（最新版本、描述等信息），0 表示从未更新 */
	lastInfoUpdateTime?: number;
}
