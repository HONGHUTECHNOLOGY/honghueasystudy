/**
 * macOS 后端：CoreBluetooth 的 CBPeripheralManager。
 *
 * 需要构建期用 xcrun swiftc 编译出的 hhble-mac（见 scripts/ble-helper.js）。
 *
 * 两条发射通道（都在 HhBle.swift 里）：
 * 1. iBeacon —— 识别负载里的标准 iBeacon 厂商数据段后，改用 CLBeaconRegion 的
 *    peripheralData(withMeasuredPower:) 生成广播字典。这是 Apple 给「Mac 当信标」
 *    留的公开入口；单纯往 startAdvertising 的字典里塞 0x004C 厂商数据是不行的。
 * 2. 其它格式 —— 仍然尽力塞厂商数据/服务数据，但 CoreBluetooth 对这两个 key
 *    的支持没有保证，可能被系统忽略（Eddystone 类负载以实测为准）。
 */

import { bleHelper } from '../helper';
import { LineDriver } from './line-driver';
import type { BleCapabilities, BleDriver } from '../types';
import type { BleStateListener } from './win';

export const MAC_CAPABILITIES: BleCapabilities = {
	platform: 'mac',
	backend: 'corebluetooth',
	supported: true,
	maxBytes: 31,
	extended: false,
	extendedMaxBytes: 31,
	localName: true,
	note: 'iBeacon 走 CLBeaconRegion 通道（该模式下名称与服务 UUID 不参与广播）；Eddystone 等自定义负载受 CoreBluetooth 限制，能否发出以实测为准。'
};

export function createMacDriver(onState: BleStateListener): BleDriver | null {
	const exe = bleHelper('mac');
	if (!exe) return null;

	return new LineDriver({
		capabilities: MAC_CAPABILITIES,
		exe,
		label: 'macOS 广播辅助程序',
		includeLocalName: true,
		onState
	});
}
