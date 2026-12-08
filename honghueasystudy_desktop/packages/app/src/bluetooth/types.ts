/**
 * 蓝牙广播（BLE Advertising）相关类型。
 *
 * 术语：一个「广播包」由若干 AD 结构（length + type + data）拼成，
 * 传统广播上限 31 字节；扩展广播可以更长但仍然很小。
 * 这里只做 BLE 广播，经典蓝牙（BR/EDR）的设备名/Class 三个系统都没有公开改写接口。
 */

export const BLE_TEMPLATES = ['ibeacon', 'eddystone-uid', 'eddystone-url', 'altbeacon', 'custom'] as const;

export type BleTemplate = typeof BLE_TEMPLATES[number];

export type BlePlatform = 'win' | 'mac' | 'linux' | 'none';

/** 一个 AD 结构：type 是 1 字节十六进制（如 ff / 16），hex 是数据区 */
export interface BleSection {
	type: string;
	hex: string;
}

export interface BleAdvertConfig {
	template: BleTemplate;
	/** 广播名称：Windows 的发布者拒绝该字段，面板会按能力矩阵隐藏 */
	localName: string;
	/** iBeacon */
	uuid: string;
	major: number;
	minor: number;
	/** iBeacon / Eddystone-URL 的发射功率（dBm，可负） */
	txPower: number;
	/** Eddystone-UID */
	namespace: string;
	instance: string;
	/** Eddystone-URL */
	url: string;
	/** AltBeacon：20 字节 beacon id（40 位十六进制） */
	altId: string;
	altRefRssi: number;
	/** 厂商 ID，小端十六进制（Radius Networks 0x0118 写作 18 01） */
	altMfgId: string;
	/** 自定义数据段 */
	customSections: BleSection[];
	/** 服务 UUID（GUID 形式，走各平台的服务 UUID 字段） */
	serviceUuids: string[];
	/** 是否使用扩展广播（>31 字节），仅 Windows 支持 */
	extended: boolean;
}

export interface BleCapabilities {
	platform: BlePlatform;
	backend: string;
	/** 当前平台能否发广播 */
	supported: boolean;
	/** 不支持时的原因（面板直接展示） */
	reason?: string;
	/** 传统广播上限（字节） */
	maxBytes: number;
	/** 是否支持扩展广播 */
	extended: boolean;
	extendedMaxBytes: number;
	/** 是否支持广播名称 */
	localName: boolean;
	/** 允许的 AD 类型（不填表示不限） */
	allowedSectionTypes?: string[];
	/** 附加说明（实验性、系统限制等） */
	note?: string;
}

/** 广播预览 / 校验结果 */
export interface BlePreviewResult {
	/** 拼好的 AD 结构（已通过基础校验） */
	sections: BleSection[];
	/** 服务 UUID */
	serviceUuids: string[];
	/** 计入总长的字节数 */
	totalBytes: number;
	maxBytes: number;
	/** 预览文本：每行一个 `type:hex` */
	preview: string;
	errors: string[];
	warnings: string[];
}

export type BleStatus = 'idle' | 'starting' | 'advertising' | 'error';

export interface BleState {
	status: BleStatus;
	/** 后端的原始状态（WinRT 的 Created/Waiting/Started/Aborted 等） */
	detail?: string;
	error?: string;
	platform: BlePlatform;
	backend: string;
	/** 开始广播的时间戳，用于面板显示已广播时长 */
	startedAt?: number;
	config?: BleAdvertConfig;
}

/**
 * 各平台的广播后端。
 *
 * `poll()` 由主进程定时调用（1 秒），因为 WinRT 的事件在桌面投影下无法订阅，
 * 只能读同步属性；另外两个平台共用同一套行协议，也顺带走轮询。
 */
export interface BleDriver {
	readonly backend: string;
	readonly capabilities: BleCapabilities;
	start(config: BleAdvertConfig, payload: BlePreviewResult): Promise<void>;
	stop(): Promise<void>;
	poll(): Promise<void>;
	/** force 用于进程退出钩子：只发 QUIT 已经来不及了，直接杀掉 */
	dispose(force?: boolean): void;
}
