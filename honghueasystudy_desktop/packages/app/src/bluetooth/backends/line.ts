/**
 * 行协议辅助进程的通用封装。
 *
 * Windows / macOS 的辅助程序是同一个协议：stdin 收命令（每行一条），
 * stdout 回 JSON（每行一个对象）。这样两个平台只差「可执行文件 + 参数」。
 */

import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import readline from 'readline';

export type HelperEvent =
	| { type: 'ready' }
	| { type: 'status'; status: string; error?: string }
	| { type: 'error'; message: string }
	| { type: 'exit'; code: number | null };

export interface HelperOptions {
	exe: string;
	args?: string[];
	/** 出错时展示给用户的名字，如「Windows 广播辅助程序」 */
	label: string;
	timeoutMs?: number;
	onEvent: (event: HelperEvent) => void;
}

export class LineHelper {
	private proc: ChildProcessWithoutNullStreams | null = null;
	private ready: Promise<boolean> | null = null;
	private disposed = false;
	private readonly options: HelperOptions;

	constructor(options: HelperOptions) {
		this.options = options;
	}

	/** 启动并等待 ready 握手；进程已在运行则复用 */
	ensureReady(): Promise<boolean> {
		if (this.disposed) return Promise.resolve(false);
		if (this.proc && this.ready) return this.ready;

		this.ready = new Promise<boolean>((resolve) => {
			let settled = false;

			const finish = (ok: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(ok);
			};

			let proc: ChildProcessWithoutNullStreams;
			try {
				proc = spawn(this.options.exe, this.options.args || [], {
					windowsHide: true,
					stdio: ['pipe', 'pipe', 'pipe']
				});
			} catch (error) {
				this.options.onEvent({ type: 'error', message: (error as Error).message });
				this.ready = null;
				finish(false);
				return;
			}

			this.proc = proc;

			// finish 用到了 timer，这里先声明；回调只会在事件循环里触发，此时 timer 已初始化
			const timer = setTimeout(() => {
				this.options.onEvent({ type: 'error', message: `${this.options.label}启动超时` });
				finish(false);
			}, this.options.timeoutMs || 10000);

			const reader = readline.createInterface({ input: proc.stdout });
			reader.on('line', (line) => {
				const text = line.trim();
				if (!text) return;

				let payload: any;
				try {
					payload = JSON.parse(text);
				} catch {
					// 非 JSON 输出（编译告警等）忽略，避免污染状态机
					return;
				}

				if (payload.event === 'ready') {
					finish(true);
					return;
				}
				if (payload.event === 'status') {
					this.options.onEvent({
						type: 'status',
						status: String(payload.status || ''),
						error: payload.error ? String(payload.error) : undefined
					});
					return;
				}
				if (payload.event === 'error') {
					this.options.onEvent({ type: 'error', message: String(payload.message || '未知错误') });
				}
			});

			// stderr 只在诊断时需要，直接透传到主进程日志
			proc.stderr.on('data', (chunk: Buffer) => {
				const text = chunk.toString().trim();
				if (text) this.options.onEvent({ type: 'error', message: text });
			});

			proc.on('error', (error) => {
				this.options.onEvent({ type: 'error', message: error.message });
				this.ready = null;
				finish(false);
			});

			proc.on('exit', (code) => {
				reader.close();
				this.proc = null;
				this.ready = null;
				this.options.onEvent({ type: 'exit', code });
				finish(false);
			});
		});

		return this.ready;
	}

	/** 写一行命令；进程不在时返回 false */
	write(command: string): boolean {
		const proc = this.proc;
		if (!proc || !proc.stdin || proc.stdin.destroyed) return false;

		try {
			proc.stdin.write(command + '\n');
			return true;
		} catch {
			return false;
		}
	}

	stop(): void {
		this.write('STOP');
	}

	dispose(force?: boolean): void {
		this.disposed = true;
		const proc = this.proc;
		this.proc = null;
		this.ready = null;
		if (!proc) return;

		// 进程退出钩子里不能依赖定时器（exit 之后不会再跑），直接杀
		if (force) {
			try {
				proc.kill();
			} catch {
				// 已经结束
			}
			return;
		}

		try {
			proc.stdin.write('QUIT\n');
		} catch {
			// 进程已退出
		}

		// 给辅助程序一点时间自己退出，超时强杀，避免残留进程抓住蓝牙适配器
		const timer = setTimeout(() => {
			try {
				proc.kill();
			} catch {
				// 已经结束
			}
		}, 1000);

		proc.once('exit', () => clearTimeout(timer));
	}
}
