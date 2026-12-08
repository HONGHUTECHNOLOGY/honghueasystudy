/**
 * 蓝牙打卡（BLE 广播模拟）主进程入口。
 *
 * 结构：本文件只管状态机与平台分发，负载拼装在 payload.ts，平台能力在 backends/*。
 * 渲染端通过 remote.methods.call('bleStart' | 'bleStop' | 'blePreview' | 'bleGetSupport') 调用，
 * 状态变化通过 webContents.send('ble-state') 推送。
 *
 * 为什么不用 noble / bleno：noble 只能扫描；bleno 依赖 Linux/macOS 的 HCI 直连，Windows 需要
 * 替换驱动（Zadig/WinUSB），都会把「能不能用」变成用户环境问题。这里三个平台都用系统自带接口。
 */

import { getCurrentWebContents } from '../utils';
import { bleHelper, bleHelperHint, bleResource } from './helper';
import { previewAdvert } from './payload';
import { createLinuxDriver, LINUX_CAPABILITIES } from './backends/linux';
import { createMacDriver, MAC_CAPABILITIES } from './backends/mac';
import { createWindowsDriver, WINDOWS_CAPABILITIES } from './backends/win';
import type { BleAdvertConfig, BleCapabilities, BleDriver, BlePlatform, BleState } from './types';

/** 轮询间隔：WinRT 的事件在桌面投影下订阅不了，只能读同步属性 */
const POLL_INTERVAL_MS = 800;

const PLATFORM: BlePlatform =
	process.platform === 'win32'
		? 'win'
		: process.platform === 'darwin'
			? 'mac'
			: process.platform === 'linux'
				? 'linux'
				: 'none';

let driver: BleDriver | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let capabilities: BleCapabilities | null = null;

let state: BleState = {
	status: 'idle',
	platform: PLATFORM,
	backend: 'none'
};

/** 上一次推给渲染端的状态签名，避免轮询把同一份状态每 800ms 推一次 */
let lastSignature = '';

function emit(): void {
	const snapshot = getState();
	const signature = `${snapshot.status}|${snapshot.detail || ''}|${snapshot.error || ''}`;
	if (signature === lastSignature) return;
	lastSignature = signature;

	try {
		const contents = getCurrentWebContents();
		if (contents && !contents.isDestroyed()) {
			contents.send('ble-state', snapshot);
		}
	} catch {
		// 窗口已关闭（退出流程里还会用到状态，不抛）
	}
}

export function getState(): BleState {
	return JSON.parse(JSON.stringify(state));
}

/** dbus-next 只在 Linux 用到，这里只做存在性判断，避免在 Windows 上 require 它 */
function hasDbus(): boolean {
	try {
		require.resolve('dbus-next');
		return true;
	} catch {
		return false;
	}
}

/**
 * 平台能力探测。
 *
 * 注意：这里不启动任何进程，只判断「资源是否就位」，因此可以随时调用。
 */
export function getCapabilities(): BleCapabilities {
	if (capabilities) return capabilities;

	if (PLATFORM === 'win') {
		const hasHelper = !!bleHelper('win');
		const hasScript = (() => {
			try {
				return require('fs').existsSync(bleResource('win', 'advertise.ps1'));
			} catch {
				return false;
			}
		})();

		capabilities = hasHelper || hasScript ? WINDOWS_CAPABILITIES : {
			...WINDOWS_CAPABILITIES,
			supported: false,
			reason: `缺少广播辅助程序。${bleHelperHint('win')}`
		};
		return capabilities;
	}

	if (PLATFORM === 'mac') {
		capabilities = bleHelper('mac')
			? MAC_CAPABILITIES
			: { ...MAC_CAPABILITIES, supported: false, reason: `缺少广播辅助程序。${bleHelperHint('mac')}` };
		return capabilities;
	}

	if (PLATFORM === 'linux') {
		capabilities = hasDbus()
			? LINUX_CAPABILITIES
			: {
					...LINUX_CAPABILITIES,
					supported: false,
					reason: '缺少 dbus-next 依赖（pnpm install 后可恢复）'
				};
		return capabilities;
	}

	capabilities = {
		platform: 'none',
		backend: 'none',
		supported: false,
		reason: `当前系统（${process.platform}）没有可用的 BLE 广播接口`,
		maxBytes: 31,
		extended: false,
		extendedMaxBytes: 31,
		localName: false
	};
	return capabilities;
}

/** 面板一次性拿全：能力 + 预览默认配置 + 当前状态 */
export function getSupport() {
	const caps = getCapabilities();
	return {
		...caps,
		backend: driver ? driver.backend : caps.backend,
		state: getState()
	};
}

export function preview(config: BleAdvertConfig) {
	return previewAdvert(config, getCapabilities());
}

function stopPolling(): void {
	if (pollTimer) {
		clearInterval(pollTimer);
		pollTimer = null;
	}
}

function startPolling(): void {
	stopPolling();
	pollTimer = setInterval(() => {
		if (!driver) {
			stopPolling();
			return;
		}
		try {
			driver.poll().catch(() => stopPolling());
		} catch {
			stopPolling();
		}
	}, POLL_INTERVAL_MS);
}

/** 后端状态回调 → 统一状态机 */
function applyBackendState(update: { detail?: string; error?: string }): void {
	if (update.error) state.error = update.error;

	if (update.detail) {
		state.detail = update.detail;
		const detail = update.detail.toLowerCase();

		if (detail === 'started') {
			state.status = 'advertising';
			state.error = undefined;
		} else if (detail === 'waiting' || detail === 'created' || detail === 'stopping') {
			if (state.status !== 'advertising') state.status = 'starting';
		} else if (detail === 'aborted') {
			state.status = 'error';
			state.error =
				state.error || '广播被系统中止：请确认蓝牙已开启、未被其它广播工具占用，且负载未超过长度上限';
			stopPolling();
		} else if (detail === 'stopped') {
			if (state.status !== 'error') state.status = 'idle';
			stopPolling();
		}
	} else if (update.error && state.status === 'starting') {
		state.status = 'error';
	}

	emit();
}

function buildDriver(): BleDriver {
	if (driver) return driver;

	if (PLATFORM === 'win') driver = createWindowsDriver(applyBackendState);
	else if (PLATFORM === 'mac') driver = createMacDriver(applyBackendState);
	else if (PLATFORM === 'linux') driver = createLinuxDriver(applyBackendState);

	if (!driver) {
		throw new Error(getCapabilities().reason || '当前系统不支持蓝牙广播');
	}

	state.backend = driver.backend;
	return driver;
}

export async function startAdvertising(config: BleAdvertConfig) {
	const caps = getCapabilities();
	if (!caps.supported) throw new Error(caps.reason || '当前系统不支持蓝牙广播');

	const payload = previewAdvert(config, caps);
	if (payload.errors.length > 0) throw new Error(payload.errors[0]);

	// 已经有一条在播：先停，避免两套广播互相抢适配器
	if (state.status === 'advertising' || state.status === 'starting') {
		await stopAdvertising();
	}

	const active = buildDriver();

	state = {
		status: 'starting',
		detail: 'Starting',
		platform: PLATFORM,
		backend: active.backend,
		startedAt: Date.now(),
		config
	};
	emit();

	try {
		await active.start(config, payload);
	} catch (error) {
		state.status = 'error';
		state.error = (error as Error).message;
		state.startedAt = undefined;
		stopPolling();
		emit();
		throw error;
	}

	startPolling();
	return { state: getState(), payload };
}

export async function stopAdvertising() {
	stopPolling();

	const active = driver;
	state.status = 'idle';
	state.detail = 'Stopped';
	state.error = undefined;
	state.startedAt = undefined;
	emit();

	if (active) {
		try {
			await active.stop();
		} catch {
			// 停止失败不影响界面回到空闲态
		}
	}

	return getState();
}

/**
 * 退出清理。
 *
 * 放在 process 的 exit 事件里（与 remoteControl 一致）：before-quit 可能被渲染端取消，
 * 提前停掉广播会导致「取消退出后广播没了」。
 */
export function dispose(force = false): void {
	stopPolling();
	const active = driver;
	driver = null;

	if (!active) return;
	try {
		active.dispose(force);
	} catch {
		// 进程都已经不在了
	}
}
