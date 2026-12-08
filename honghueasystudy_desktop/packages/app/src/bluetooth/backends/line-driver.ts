/**
 * 行协议后端的公共实现：Windows 与 macOS 的辅助程序共用同一套命令格式。
 */

import { LineHelper, HelperEvent } from './line';
import type { BleAdvertConfig, BleCapabilities, BleDriver, BlePreviewResult } from '../types';

export interface LineDriverOptions {
	capabilities: BleCapabilities;
	/** 可执行文件绝对路径 */
	exe: string;
	args?: string[];
	/** 出错提示里用的名字 */
	label: string;
	/** 是否把广播名称写进负载（Windows 发布者不接受该字段） */
	includeLocalName: boolean;
	/** 后端状态回调 */
	onState: (update: { detail?: string; error?: string }) => void;
}

/**
 * 拼命令：`START;E=<0|1>;N=<b64>;S=<type>:<hex>|<...>;U=<guid>|<...>`
 *
 * 名称用 base64 传，避免中文与控制字符在命令行里被二次转义。
 */
export function buildCommand(config: BleAdvertConfig, payload: BlePreviewResult, includeLocalName: boolean): string {
	const parts = ['START', `E=${config.extended ? 1 : 0}`];

	const name = String(config.localName || '').trim();
	if (includeLocalName && name) {
		parts.push(`N=${Buffer.from(name, 'utf8').toString('base64')}`);
	}

	const sections = payload.sections.map((item) => `${item.type}:${item.hex}`).join('|');
	if (sections) parts.push(`S=${sections}`);

	if (payload.serviceUuids.length > 0) {
		parts.push(`U=${payload.serviceUuids.join('|')}`);
	}

	return parts.join(';');
}

export class LineDriver implements BleDriver {
	readonly backend: string;
	readonly capabilities: BleCapabilities;

	private readonly helper: LineHelper;

	constructor(private readonly options: LineDriverOptions) {
		this.capabilities = options.capabilities;
		this.backend = options.capabilities.backend;
		this.helper = new LineHelper({
			exe: options.exe,
			args: options.args,
			label: options.label,
			onEvent: (event) => this.handleEvent(event)
		});
	}

	private handleEvent(event: HelperEvent): void {
		if (event.type === 'status') {
			this.options.onState({ detail: event.status, error: event.error });
			return;
		}
		if (event.type === 'error') {
			this.options.onState({ error: event.message });
			return;
		}
		if (event.type === 'exit') {
			this.options.onState({ detail: 'Stopped' });
		}
	}

	async start(config: BleAdvertConfig, payload: BlePreviewResult): Promise<void> {
		const ready = await this.helper.ensureReady();
		if (!ready) throw new Error(`${this.options.label}启动失败`);

		const written = this.helper.write(buildCommand(config, payload, this.options.includeLocalName));
		if (!written) throw new Error(`${this.options.label}已退出，请重试`);
	}

	async stop(): Promise<void> {
		this.helper.stop();
	}

	async poll(): Promise<void> {
		this.helper.write('STATE');
	}

	dispose(force?: boolean): void {
		this.helper.dispose(force);
	}
}
