/**
 * 蓝牙广播负载拼装测试
 *
 * 运行：npx tsx tests/ble-payload.test.ts
 *
 * 只测纯函数（payload.ts），不需要蓝牙硬件 —— 广播发射本身由
 * honghueasystudy_desktop/packages/app/resources/bluetooth/win/HhBle.cs 负责，
 * 需要真机扫描验证。
 */

import { previewAdvert, stripHex } from '../honghueasystudy_desktop/packages/app/src/bluetooth/payload';
import type {
	BleAdvertConfig,
	BleCapabilities
} from '../honghueasystudy_desktop/packages/app/src/bluetooth/types';

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: string) {
	if (!condition) {
		failed++;
		console.error(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
		return;
	}
	passed++;
}

function baseConfig(overrides: Partial<BleAdvertConfig> = {}): BleAdvertConfig {
	return {
		template: 'ibeacon',
		localName: '',
		uuid: 'e2c56db5-dffb-48d2-b060-d0f5a71096e0',
		major: 1,
		minor: 2,
		txPower: -59,
		namespace: '00112233445566778899',
		instance: '001122334455',
		url: 'https://www.example.com',
		altId: 'e2c56db5dffb48d2b060d0f5a71096e000010002',
		altRefRssi: -59,
		altMfgId: '1801',
		customSections: [],
		serviceUuids: [],
		extended: false,
		...overrides
	};
}

/** Windows 能力：31 字节、只放行 0x16/0xFF、不支持名称 */
const WINDOWS: BleCapabilities = {
	platform: 'win',
	backend: 'winrt',
	supported: true,
	maxBytes: 31,
	extended: true,
	extendedMaxBytes: 200,
	localName: false,
	allowedSectionTypes: ['16', 'ff']
};

/** Linux/macOS：允许名称与任意段 */
const LINUX: BleCapabilities = {
	platform: 'linux',
	backend: 'bluez-dbus',
	supported: true,
	maxBytes: 31,
	extended: false,
	extendedMaxBytes: 31,
	localName: true
};

console.log('\n[蓝牙] iBeacon');
{
	const result = previewAdvert(baseConfig(), WINDOWS);
	const section = result.sections[0];

	check('只有一个数据段', result.sections.length === 1);
	check('类型是厂商数据 0xFF', section.type === 'ff');
	check(
		'厂商 ID 与子类型正确（4c00 0215）',
		section.hex.slice(0, 8) === '4c000215',
		section.hex.slice(0, 8)
	);
	check(
		'UUID 去掉了连字符',
		section.hex.slice(8, 40) === 'e2c56db5dffb48d2b060d0f5a71096e0',
		section.hex.slice(8, 40)
	);
	check('Major/Minor 大端', section.hex.slice(40, 48) === '00010002', section.hex.slice(40, 48));
	check('发射功率为负数的补码', section.hex.slice(48, 50) === 'c5', section.hex.slice(48, 50));
	check('总长 27 字节', result.totalBytes === 27, String(result.totalBytes));
	check('没有校验错误', result.errors.length === 0, result.errors.join('; '));
	check('预览文本是 type:hex 形式', result.preview === `ff:${section.hex}`);
}

console.log('\n[蓝牙] 长度边界');
{
	const tooLong = previewAdvert(
		baseConfig({
			customSections: [
				// 1 + 1 + 29 = 31 字节
				{ type: 'ff', hex: '4c' + '00'.repeat(28) }
			],
			template: 'custom'
		}),
		WINDOWS
	);
	check('31 字节可以通过', tooLong.errors.length === 0 && tooLong.totalBytes === 31, tooLong.errors.join('; '));

	const overflow = previewAdvert(
		baseConfig({
			customSections: [{ type: 'ff', hex: '4c' + '00'.repeat(29) }],
			template: 'custom'
		}),
		WINDOWS
	);
	check('32 字节被拒绝', overflow.errors.length > 0, overflow.errors.join('; '));

	const extended = previewAdvert(
		baseConfig({
			customSections: [{ type: 'ff', hex: '4c' + '00'.repeat(29) }],
			template: 'custom',
			extended: true
		}),
		WINDOWS
	);
	check('打开扩展广播后 32 字节通过', extended.errors.length === 0, extended.errors.join('; '));
	check('扩展广播会给出提示', extended.warnings.length > 0);
}

console.log('\n[蓝牙] 平台限制');
{
	const withName = previewAdvert(baseConfig({ localName: 'HH-Test' }), WINDOWS);
	check('Windows 上名称被忽略并提示', withName.warnings.some((item) => item.indexOf('名称') >= 0));
	check('名称不计入 Windows 总长', withName.totalBytes === 27, String(withName.totalBytes));

	const withNameLinux = previewAdvert(baseConfig({ localName: 'HH' }), LINUX);
	check('Linux 上名称计入总长', withNameLinux.totalBytes === 27 + 4, String(withNameLinux.totalBytes));

	const badType = previewAdvert(
		baseConfig({ template: 'custom', customSections: [{ type: '09', hex: '4848' }] }),
		WINDOWS
	);
	check('Windows 拒绝 0x09 数据段', badType.errors.some((item) => item.indexOf('不允许') >= 0));

	const okType = previewAdvert(
		baseConfig({ template: 'custom', customSections: [{ type: '09', hex: '4848' }] }),
		LINUX
	);
	check('Linux 允许 0x09 数据段', okType.errors.length === 0, okType.errors.join('; '));
}

console.log('\n[蓝牙] Eddystone');
{
	const uid = previewAdvert(baseConfig({ template: 'eddystone-uid' }), WINDOWS);
	check('UID 使用服务数据段', uid.sections[0] && uid.sections[0].type === '16');
	check('UID 帧头 feaa00', uid.sections[0] && uid.sections[0].hex.slice(0, 6) === 'feaa00');
	check('UID 总长 21 字节', uid.totalBytes === 21, String(uid.totalBytes));

	const url = previewAdvert(baseConfig({ template: 'eddystone-url', url: 'https://example.com' }), WINDOWS);
	check('URL 帧头 feaa10', url.sections[0] && url.sections[0].hex.slice(0, 6) === 'feaa10');
	check('URL 没有校验错误', url.errors.length === 0, url.errors.join('; '));
	// 结尾 .com 换成压缩码 0x07，省 3 字节
	check('URL 结尾 .com 被压缩', url.sections[0] && url.sections[0].hex.endsWith('07'), url.sections[0]?.hex);

	// 面板默认值就是官网地址，不压缩是 34 字节、压掉 .org 后正好 31，超了就发不出去
	const official = previewAdvert(
		baseConfig({ template: 'eddystone-url', url: 'https://easystudy.honghutech.eu.org' }),
		WINDOWS
	);
	check('官网 URL 压进 31 字节', official.errors.length === 0, official.errors.join('; '));
	check('官网 URL 总长 31 字节', official.totalBytes === 31, String(official.totalBytes));
	check('官网 URL 结尾 .org 被压缩', official.sections[0] && official.sections[0].hex.endsWith('08'), official.sections[0]?.hex);

	const badUrl = previewAdvert(baseConfig({ template: 'eddystone-url', url: 'ftp://example.com' }), WINDOWS);
	check('非 http(s) 的 URL 被拒绝', badUrl.errors.length > 0);
}

console.log('\n[蓝牙] AltBeacon 与字段校验');
{
	const alt = previewAdvert(baseConfig({ template: 'altbeacon' }), WINDOWS);
	check('AltBeacon 是 0xFF 段', alt.sections[0] && alt.sections[0].type === 'ff');
	check('AltBeacon 前缀 1801beac', alt.sections[0] && alt.sections[0].hex.slice(0, 8) === '1801beac');
	check('AltBeacon 总长 28 字节', alt.totalBytes === 28, String(alt.totalBytes));

	const badUuid = previewAdvert(baseConfig({ uuid: 'abcd' }), WINDOWS);
	check('UUID 长度不对时报错', badUuid.errors.length > 0);

	const badHex = previewAdvert(baseConfig({ uuid: 'zzzz' }), WINDOWS);
	check('非十六进制 UUID 报错', badHex.errors.length > 0);

	check('stripHex 去掉分隔符', stripHex('E2:C5-6D B5') === 'e2c56db5');
}

console.log('\n[蓝牙] 服务 UUID');
{
	const withUuid = previewAdvert(
		baseConfig({ template: 'custom', customSections: [{ type: 'ff', hex: '4c00' }], serviceUuids: ['0000feaa-0000-1000-8000-00805f9b34fb'] }),
		WINDOWS
	);
	check('16 位基址 UUID 计 4 字节', withUuid.totalBytes === 4 + 4, String(withUuid.totalBytes));

	const badUuid = previewAdvert(baseConfig({ serviceUuids: ['not-a-uuid'] }), WINDOWS);
	check('非法服务 UUID 报错', badUuid.errors.length > 0);
}

console.log(`\n结果：${passed} 通过，${failed} 失败\n`);
process.exit(failed > 0 ? 1 : 0);
