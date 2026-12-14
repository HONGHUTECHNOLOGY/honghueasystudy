import type { BleAdvertConfig, BleTemplate } from '@honghu-desktop/app';

/** 模板清单：面板里的单选按钮直接用 */
export const BLE_TEMPLATES: { value: BleTemplate; label: string; tip: string }[] = [
	{
		value: 'ibeacon',
		label: 'iBeacon',
		tip: '苹果 iBeacon 格式，考勤/打卡类 App 最常见的一种'
	},
	{
		value: 'eddystone-uid',
		label: 'Eddystone-UID',
		tip: 'Google Eddystone 信标：Namespace(10B) + Instance(6B)'
	},
	{
		value: 'eddystone-url',
		label: 'Eddystone-URL',
		tip: '广播一个网址，部分扫码类应用会直接打开'
	},
	{
		value: 'altbeacon',
		label: 'AltBeacon',
		tip: '开源信标格式：厂商 ID(1801) + 20 字节 Beacon ID'
	},
	{
		value: 'custom',
		label: '自定义',
		tip: '直接填 AD 数据段，用于上面覆盖不到的格式'
	}
];

/** 新建一份默认配置（也是老存档缺字段时的兜底） */
export function createDefaultBleConfig(overrides?: Partial<BleAdvertConfig>): BleAdvertConfig {
	return {
		template: 'ibeacon',
		localName: '',
		uuid: 'e2c56db5-dffb-48d2-b060-d0f5a71096e0',
		major: 1,
		minor: 1,
		txPower: -59,
		namespace: '00112233445566778899',
		instance: '001122334455',
		url: 'https://easystudy.honghutech.eu.org',
		altId: '0000000000000000000000000000000000000001',
		altRefRssi: -59,
		altMfgId: '1801',
		customSections: [{ type: 'ff', hex: '4c000215e2c56db5dffb48d2b060d0f5a71096e000010001c5' }],
		serviceUuids: [],
		extended: false,
		...overrides
	} as BleAdvertConfig;
}

/** 表单值转成可跨进程传递的纯对象（剥掉 reactive 代理） */
export function plainBleConfig(config: BleAdvertConfig): BleAdvertConfig {
	return JSON.parse(JSON.stringify(config));
}

/** 广播时长：mm:ss，超过一小时显示 h:mm:ss */
export function formatDuration(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	const pad = (value: number) => (value < 10 ? '0' + value : String(value));

	return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

/** 蓝牙信标配置文件格式标识：蓝牙打卡与校园跑插件共用，可互相导入导出 */
export const BLE_BACKUP_FORMAT = 'honghu-ble-beacons';

export interface BleBeaconBackupEntry {
	name: string;
	config: BleAdvertConfig;
}

function toFiniteInt(value: unknown, fallback: number, min: number, max: number): number {
	const num = Number(value);
	if (!Number.isFinite(num)) return fallback;
	return Math.min(max, Math.max(min, Math.round(num)));
}

/** 把外来 JSON 规整成完整、安全的 BleAdvertConfig（缺字段补默认值、数值夹紧到合法范围） */
export function normalizeBleConfig(raw: unknown): BleAdvertConfig {
	const base = createDefaultBleConfig();
	if (!raw || typeof raw !== 'object') return base;
	const source = raw as Record<string, any>;
	const template = BLE_TEMPLATES.some((item) => item.value === source.template) ? source.template : base.template;
	const customSections = Array.isArray(source.customSections)
		? source.customSections
				.filter((item: any) => item && typeof item === 'object')
				.map((item: any) => ({
					type: String(item.type ?? 'ff'),
					hex: String(item.hex ?? '')
				}))
		: base.customSections;
	const serviceUuids = Array.isArray(source.serviceUuids)
		? source.serviceUuids
				.map((item: any) => String(item ?? '').trim())
				.filter(Boolean)
		: [];
	return {
		template,
		localName: String(source.localName ?? ''),
		uuid: String(source.uuid ?? base.uuid),
		major: toFiniteInt(source.major, base.major, 0, 65535),
		minor: toFiniteInt(source.minor, base.minor, 0, 65535),
		txPower: toFiniteInt(source.txPower, base.txPower, -100, 20),
		namespace: String(source.namespace ?? base.namespace),
		instance: String(source.instance ?? base.instance),
		url: String(source.url ?? base.url),
		altId: String(source.altId ?? base.altId),
		altRefRssi: toFiniteInt(source.altRefRssi, base.altRefRssi, -100, 0),
		altMfgId: String(source.altMfgId ?? base.altMfgId),
		customSections,
		serviceUuids,
		extended: source.extended === true
	};
}

/** 生成统一格式的蓝牙信标配置文件内容 */
export function serializeBleBeaconConfigs(entries: { name?: string; config: BleAdvertConfig }[]): string {
	const beacons = entries.map((entry, index) => ({
		name: String(entry.name || '').trim() || `信标 ${index + 1}`,
		config: plainBleConfig(createDefaultBleConfig(entry.config))
	}));
	return (
		JSON.stringify(
			{
				format: BLE_BACKUP_FORMAT,
				version: 1,
				beacons
			},
			null,
			2
		) + '\n'
	);
}

/**
 * 解析蓝牙信标配置文件。
 *
 * 兼容本软件导出的统一格式（beacons/name+config），也兼容:
 * - 直接导出成数组的配置列表
 * - 单个 BleAdvertConfig 对象
 * - 蓝牙打卡旧预设数组（profiles/id+name+config）
 * 无法识别出任何合法信标时抛出带原因的异常。
 */
export function parseBleBeaconConfigs(text: string): BleBeaconBackupEntry[] {
	let raw: any;
	try {
		raw = JSON.parse(String(text || ''));
	} catch {
		throw new Error('配置文件不是有效的 JSON');
	}

	let list: any[] = [];
	if (Array.isArray(raw)) {
		list = raw;
	} else if (raw && typeof raw === 'object') {
		if (Array.isArray(raw.beacons)) list = raw.beacons;
		else if (Array.isArray(raw.configs)) list = raw.configs;
		else if (Array.isArray(raw.profiles)) list = raw.profiles;
		else if (raw.config && typeof raw.config === 'object') list = [raw];
		else if (typeof raw.template === 'string') list = [{ config: raw }];
	}

	const entries: BleBeaconBackupEntry[] = [];
	for (const item of list) {
		if (!item || typeof item !== 'object') continue;
		const candidate = item.config && typeof item.config === 'object' ? item.config : item;
		const template = (candidate as any).template;
		if (!BLE_TEMPLATES.some((entry) => entry.value === template)) continue;
		entries.push({
			name: typeof item.name === 'string' ? item.name.trim() : '',
			config: normalizeBleConfig(candidate)
		});
	}

	if (entries.length === 0) throw new Error('配置文件里没有可导入的蓝牙信标');
	return entries;
}
