/**
 * Windows 后端：WinRT BluetoothLEAdvertisementPublisher。
 *
 * 首选构建期编译出来的 hhble.exe（零启动开销）；
 * 没有 exe 时退回 PowerShell + Add-Type 现场编译同一份 HhBle.cs（慢 1~2 秒，但不用装任何东西）。
 *
 * 实测限制（决定了能力矩阵）：
 * - 发布者拒绝 LocalName / Flags 字段（Start 抛 E_INVALIDARG）；
 * - 数据段里的 0x01/0x03/0x07/0x09 会被系统拒绝（E_ACCESSDENIED），只放行 0x16 / 0xFF；
 * - 31 字节 Started、32 字节 Aborted；开启扩展广播后 40 字节也能 Started。
 */

import { existsSync } from 'fs';
import { powershellPath } from '../../utils/update-window';
import { bleHelper, bleResource } from '../helper';
import { LineDriver } from './line-driver';
import type { BleCapabilities, BleDriver } from '../types';

export const WINDOWS_CAPABILITIES: BleCapabilities = {
	platform: 'win',
	backend: 'winrt',
	supported: true,
	maxBytes: 31,
	extended: true,
	extendedMaxBytes: 200,
	localName: false,
	allowedSectionTypes: ['16', 'ff'],
	note: 'Windows 的广播发布者不接受名称与 flags；数据段只放行厂商数据(0xFF)与服务数据(0x16)。'
};

export type BleStateListener = (update: { detail?: string; error?: string }) => void;

export function createWindowsDriver(onState: BleStateListener): BleDriver | null {
	const exe = bleHelper('win');
	if (exe) {
		return new LineDriver({
			capabilities: WINDOWS_CAPABILITIES,
			exe,
			label: 'Windows 广播辅助程序',
			includeLocalName: false,
			onState
		});
	}

	// 回退：PowerShell 现场 Add-Type 编译 HhBle.cs，协议与 exe 完全一致
	const powershell = powershellPath();
	const script = bleResource('win', 'advertise.ps1');
	if (!powershell || !existsSync(script)) return null;

	return new LineDriver({
		capabilities: WINDOWS_CAPABILITIES,
		exe: powershell,
		args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
		label: 'PowerShell 广播脚本',
		includeLocalName: false,
		onState
	});
}
