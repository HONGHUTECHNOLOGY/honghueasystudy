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
