/**
 * 广播负载拼装与校验。
 *
 * 纯函数、不依赖 electron，随时可以脱离主进程单测（见根目录 tests/ble-payload.test.ts）。
 * 所有长度判定都以「AD 结构 = 1 字节长度 + 1 字节类型 + 数据」计算，
 * 31 字节上限与 Windows 发布者的实际行为一致（实测 31 字节 Started、32 字节 Aborted）。
 */

import type { BleAdvertConfig, BleCapabilities, BlePreviewResult, BleSection } from './types';

/** 传统 BLE 广播上限 */
export const LEGACY_MAX_BYTES = 31;

/** 固定头长度：长度字节 + 类型字节 */
const SECTION_HEADER_BYTES = 2;

function hex2(value: number): string {
	const v = value & 0xff;
	return v < 16 ? '0' + v.toString(16) : v.toString(16);
}

function uint16BE(value: number): string {
	const v = value & 0xffff;
	return hex2(v >> 8) + hex2(v);
}

/** 只保留十六进制字符，去掉空格、冒号、连字符 */
export function stripHex(value: string): string {
	return String(value || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
}

export function hexBytes(value: string): number {
	return stripHex(value).length / 2;
}

/**
 * 校验一个定长十六进制字段。
 * @param value 原始输入
 * @param bytes 期望字节数
 */
function requireHex(value: string, bytes: number, label: string, errors: string[]): string | null {
	const hex = stripHex(value || '');
	if (hex.length === 0) {
		errors.push(`${label}不能为空`);
		return null;
	}
	if (hex.length !== bytes * 2) {
		errors.push(`${label}需要 ${bytes} 字节（${bytes * 2} 位十六进制），当前 ${hex.length} 位`);
		return null;
	}
	return hex;
}

const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** 蓝牙基址 UUID：这类 UUID 在广播里用 16 位短格式，占 2 字节数据 */
const BASE_UUID_PATTERN = /^0000[0-9a-f]{4}-0000-1000-8000-00805f9b34fb$/;

/** Eddystone-URL 协议前缀编码 */
const URL_SCHEMES: { prefix: string; code: string }[] = [
	{ prefix: 'https://www.', code: '01' },
	{ prefix: 'http://www.', code: '00' },
	{ prefix: 'https://', code: '03' },
	{ prefix: 'http://', code: '02' }
];

/**
 * Eddystone-URL 的域名后缀压缩码（规范里 0x00~0x06 是带斜杠的版本，这里用不带斜杠的一组）。
 *
 * 只处理结尾处的顶级域：这是最常见的可压缩位置，接收端解压后得到同样的字符串。
 */
const URL_SUFFIXES: { suffix: string; code: string }[] = [
	{ suffix: '.info', code: '0b' },
	{ suffix: '.com', code: '07' },
	{ suffix: '.org', code: '08' },
	{ suffix: '.edu', code: '09' },
	{ suffix: '.net', code: '0a' },
	{ suffix: '.biz', code: '0c' },
	{ suffix: '.gov', code: '0d' }
];

/**
 * Eddystone-URL 编码：协议前缀 + 逐字节 ASCII，结尾的顶级域换成压缩码。
 *
 * 后缀压缩不是可选项而是刚需：官网地址 https://easystudy.honghutech.eu.org
 * 原样编码要 34 字节，超过传统广播 31 字节上限；把结尾 `.org`（4 字节）
 * 换成 0x08（1 字节）正好压到 31 字节。
 */
function encodeEddystoneUrl(url: string, errors: string[]): string | null {
	const input = String(url || '').trim();
	if (!input) {
		errors.push('URL 不能为空');
		return null;
	}

	const scheme = URL_SCHEMES.find((item) => input.slice(0, item.prefix.length).toLowerCase() === item.prefix);
	if (!scheme) {
		errors.push('URL 必须以 http:// 或 https:// 开头');
		return null;
	}

	let rest = input.slice(scheme.prefix.length);

	const lower = rest.toLowerCase();
	const suffix = URL_SUFFIXES.find((item) => lower.length > item.suffix.length && lower.endsWith(item.suffix));
	if (suffix) rest = rest.slice(0, rest.length - suffix.suffix.length);

	let hex = scheme.code;
	for (let i = 0; i < rest.length; i++) {
		const code = rest.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) {
			errors.push(`URL 含不支持的字符「${rest[i]}」，Eddystone 只支持可打印 ASCII`);
			return null;
		}
		hex += hex2(code);
	}
	return suffix ? hex + suffix.code : hex;
}

function buildIBeacon(config: BleAdvertConfig, errors: string[]): BleSection[] {
	const uuid = requireHex(config.uuid, 16, 'UUID', errors);

	const data =
		// 厂商 ID：Apple 0x004C，广播里是小端
		'4c00' +
		// iBeacon 子类型 0x02 + 长度 0x15
		'0215' +
		(uuid || '') +
		uint16BE(Number(config.major) || 0) +
		uint16BE(Number(config.minor) || 0) +
		hex2(Number(config.txPower) || 0);

	return [{ type: 'ff', hex: data }];
}

function buildEddystoneUid(config: BleAdvertConfig, errors: string[]): BleSection[] {
	const namespace = requireHex(config.namespace, 10, 'Namespace', errors);
	const instance = requireHex(config.instance, 6, 'Instance', errors);

	// 服务数据：Eddystone UUID 0xFEAA + 帧类型 0x00（UID）
	return [{ type: '16', hex: 'feaa00' + (namespace || '') + (instance || '') }];
}

function buildEddystoneUrl(config: BleAdvertConfig, errors: string[]): BleSection[] {
	const url = encodeEddystoneUrl(config.url, errors);
	// 服务数据：Eddystone UUID 0xFEAA + 帧类型 0x10（URL）+ 发射功率 + URL
	return [{ type: '16', hex: 'feaa10' + hex2(Number(config.txPower) || 0) + (url || '') }];
}

function buildAltBeacon(config: BleAdvertConfig, errors: string[]): BleSection[] {
	const beaconId = requireHex(config.altId, 20, 'Beacon ID', errors);
	const mfgId = stripHex(config.altMfgId || '1801');
	if (mfgId.length !== 4) {
		errors.push('厂商 ID 需要 4 位十六进制（如 1801）');
	}

	return [
		{
			type: 'ff',
			hex:
				mfgId +
				// AltBeacon 标记
				'beac' +
				(beaconId || '') +
				hex2(Number(config.altRefRssi) || 0) +
				// 保留位
				'00'
		}
	];
}

function buildCustom(config: BleAdvertConfig, errors: string[]): BleSection[] {
	const sections: BleSection[] = [];

	for (const item of config.customSections || []) {
		const type = stripHex(item.type);
		const data = stripHex(item.hex);

		if (type.length !== 2) {
			errors.push(`数据段类型需要 1 字节（如 ff / 16），当前「${item.type}」`);
			continue;
		}
		if (data.length % 2 !== 0) {
			errors.push(`数据段 ${type} 的数据长度必须为偶数位十六进制`);
			continue;
		}

		sections.push({ type, hex: data });
	}

	if (sections.length === 0) {
		errors.push('至少需要一个数据段');
	}

	return sections;
}

function uuidByteCost(uuid: string): number {
	// 16 位短格式：1 字节长度 + 1 字节类型 + 2 字节数据
	return BASE_UUID_PATTERN.test(uuid) ? 4 : 18;
}

/** 按模板拼装负载（不含长度上限判定） */
export function buildSections(config: BleAdvertConfig): { sections: BleSection[]; errors: string[] } {
	const errors: string[] = [];
	let sections: BleSection[] = [];

	switch (config.template) {
		case 'ibeacon':
			sections = buildIBeacon(config, errors);
			break;
		case 'eddystone-uid':
			sections = buildEddystoneUid(config, errors);
			break;
		case 'eddystone-url':
			sections = buildEddystoneUrl(config, errors);
			break;
		case 'altbeacon':
			sections = buildAltBeacon(config, errors);
			break;
		case 'custom':
			sections = buildCustom(config, errors);
			break;
		default:
			errors.push(`未知的广播模板：${String(config.template)}`);
	}

	return { sections, errors };
}

/**
 * 生成面板预览：拼装 + 按平台能力校验。
 *
 * 校验分三层：
 * 1. 字段级（长度、格式）——由 buildSections 负责；
 * 2. 平台级（允许的 AD 类型、是否支持广播名称）；
 * 3. 总长（传统广播 31 字节，或扩展广播上限）。
 */
export function previewAdvert(config: BleAdvertConfig, caps: BleCapabilities): BlePreviewResult {
	const { sections, errors } = buildSections(config);
	const warnings: string[] = [];

	// ---- 平台允许的 AD 类型
	const allowed = caps.allowedSectionTypes;
	if (allowed && allowed.length > 0) {
		const blocked = sections.filter((item) => allowed.indexOf(item.type) === -1);
		if (blocked.length > 0) {
			errors.push(
				`当前系统不允许用数据段发送类型 ${blocked
					.map((item) => item.type.toUpperCase())
					.join('、')}（只放行 ${allowed.map((item) => item.toUpperCase()).join('、')}）`
			);
		}
	}

	// ---- 服务 UUID
	const serviceUuids: string[] = [];
	for (const raw of config.serviceUuids || []) {
		const uuid = String(raw || '').trim().toLowerCase();
		if (!uuid) continue;
		if (!GUID_PATTERN.test(uuid)) {
			errors.push(`服务 UUID 格式不正确：${raw}`);
			continue;
		}
		serviceUuids.push(uuid);
	}

	// ---- 广播名称
	const localName = String(config.localName || '').trim();
	if (localName && !caps.localName) {
		warnings.push(`当前系统不支持广播名称，已忽略「${localName}」`);
	}

	// ---- 总长
	let totalBytes = sections.reduce((sum, item) => sum + SECTION_HEADER_BYTES + hexBytes(item.hex), 0);
	totalBytes += serviceUuids.reduce((sum, uuid) => sum + uuidByteCost(uuid), 0);
	if (localName && caps.localName) {
		totalBytes += SECTION_HEADER_BYTES + Buffer.byteLength(localName, 'utf8');
	}

	const useExtended = !!config.extended && sections.length > 0 && totalBytes > caps.maxBytes;
	const limit = useExtended ? caps.extendedMaxBytes : caps.maxBytes;

	if (sections.length > 0 && totalBytes > limit) {
		errors.push(
			`广播负载 ${totalBytes} 字节，超过上限 ${limit} 字节` +
				(caps.extended && !config.extended ? '（可勾选「扩展广播」放宽）' : '')
		);
	}

	if (useExtended) {
		warnings.push('已使用扩展广播：部分手机/考勤机只扫描传统广播，可能扫不到');
	}

	const preview = sections.map((item) => `${item.type}:${item.hex}`).join('\n');

	return {
		sections,
		serviceUuids,
		totalBytes,
		maxBytes: limit,
		preview,
		errors,
		warnings
	};
}
