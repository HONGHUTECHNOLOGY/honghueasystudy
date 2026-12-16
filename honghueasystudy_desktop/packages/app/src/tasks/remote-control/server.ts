import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { Logger } from '../../logger';
import { RateLimiter, RemoteAuth, RemoteSession } from './auth';
import { CommandBridge, isClientAction } from './command';
import { RemoteScriptInfo } from './script-catalog';
import { TunnelStatus } from './tunnel';
/** 仅类型引用：import type 会被完全擦除，不会引入循环依赖 */
import type { AutomationJob } from './index';

const logger = Logger('remote-server');

/** 任务进度（渲染进程从脚本日志推断，主进程只做透传） */
export interface TaskProgressInfo {
	startedAt: number;
	lastActivityAt: number;
	currentTask: string;
	completed: number;
	answered: number;
	errors: number;
	finished: boolean;
}

/** 单个浏览器实例的状态快照 */
export interface BrowserSnapshot {
	uid: string;
	name: string;
	notes?: string;
	tags: { name: string; color: string }[];
	status: 'closed' | 'closing' | 'launching' | 'launched';
	pages: { url: string; title: string; active?: boolean }[];
	/** 可选：旧版本渲染进程上报的快照里没有这个字段 */
	progress?: TaskProgressInfo;
}

/** 渲染进程上报的完整快照 */
export interface RemoteSnapshot {
	browsers: BrowserSnapshot[];
	logs: { [uid: string]: string[] };
	ts: number;
}

/** 对外暴露的服务信息 */
export interface ServiceInfo {
	running: boolean;
	port: number;
	allowLan: boolean;
	addresses: string[];
	pairCode: string;
	tunnel: TunnelStatus;
	appVersion: string;
	deviceName: string;
}

/** 远程可见的签到账号（不含 Cookie、密码等凭证） */
export interface RemoteSigninAccount {
	id: string;
	name: string;
	/** 已打码的手机号 */
	phone: string;
	monitoring: boolean;
	checking: boolean;
	imStatus: 'off' | 'connecting' | 'opened' | 'failed';
	lastCheckTime: number;
	lastSignTime: number;
	lastResult: string;
	config: {
		autoSign: boolean;
		interval: number;
		duration: number;
		delay: number;
		im: boolean;
		/** 当前位置（位置签到用），远程可编辑 */
		address: { lon: string; lat: string; address: string; altitude: string };
		/** 备用位置，远程可编辑 */
		presetAddress: Array<{ lon: string; lat: string; address: string }>;
		/** 二维码 enc，远程可编辑 */
		qrcodeEnc: string;
		/** 拍照签到图片的本机路径，远程可编辑 */
		photoPath: string;
		/** 是否已配置位置（位置签到用） */
		hasAddress: boolean;
		/** 是否已配置拍照图片 */
		hasPhoto: boolean;
		/** 是否已配置二维码 enc */
		hasQrcodeEnc: boolean;
	};
}

/** 远程可见的签到活动（只保留展示需要的字段） */
export interface RemoteSigninActivity {
	activeId: string;
	name: string;
	typeName: string;
	otherId: number;
	ifphoto: number;
	/** 电脑端台账里已有该活动的成功签到 */
	signed?: boolean;
	/** 已签到时间 */
	signedTime?: number;
}

export interface RemoteSigninCheck {
	code: 'activity' | 'no-activity' | 'too-frequent' | 'auth-failed' | 'no-course' | 'error';
	message: string;
	/** 兼容旧字段：第一个检测到的活动 */
	activity?: RemoteSigninActivity;
	/** 检测到的全部有效活动 */
	activities?: RemoteSigninActivity[];
}

export interface RemoteSigninLog {
	id: string;
	time: number;
	level: 'info' | 'success' | 'warn' | 'error';
	message: string;
}

/** 远程可修改的签到配置（凭证、登录态不在白名单内） */
export interface RemoteSigninConfigPatch {
	autoSign?: boolean;
	interval?: number;
	duration?: number;
	delay?: number;
	im?: boolean;
	qrcodeEnc?: string;
	photoPath?: string;
	address?: { lon?: string; lat?: string; address?: string; altitude?: string };
	presetAddress?: Array<{ lon?: string; lat?: string; address?: string }>;
}

export interface RemoteServerContext {
	auth: RemoteAuth;
	staticDir: string;
	getSnapshot(): RemoteSnapshot | null;
	dispatch(action: string, payload: any): Promise<any>;
	getServiceInfo(): ServiceInfo;
	getTunnelStatus(): TunnelStatus;
	listSessions(): RemoteSession[];
	revokeSession(id: string): boolean;
	refreshCode(): string;
	/** 催渲染进程立即上报一次快照（主进程定时器驱动，不依赖渲染进程的定时器） */
	requestStateRefresh(): void;
	/** 远程台可选的自动化脚本（登录脚本目录） */
	listScripts(): RemoteScriptInfo[];
	/** 某实例最近一次自动化任务 */
	getAutomation(uid: string): AutomationJob | undefined;
	/** 触发登录脚本（后台执行，立即返回 running 状态） */
	startAutomation(opts: { uid: string; name: string; configs?: Record<string, any> }): AutomationJob;
	/** 重新读取课程列表 */
	refreshCourses(opts: {
		uid: string;
		refresh?: boolean;
		planId?: string;
		platformId?: string;
	}): Promise<AutomationJob>;
	/** 进入课程 */
	enterCourse(opts: { uid: string; id: string; name?: string; url?: string }): Promise<{ url: string; title: string }>;
	/** 读取自动化方案（每次启动自动执行的那一份，脚本密码已脱敏） */
	getPlan(uid: string): Promise<{ plan: any; scripts: any[] }>;
	/** 保存自动化方案（密码留空 = 保持原值） */
	savePlan(opts: {
		uid: string;
		plan?: any;
		scripts?: any[];
		/** 三路合并基线：手机打开面板时读到的脚本，缺省时退回「表单即全部」 */
		baseline?: any[];
	}): Promise<{ plan: any; scripts: any[] }>;
	/** 立即执行一次自动刷课 */
	runStudy(uid: string): Promise<any>;
	/** 暂停刷课 */
	stopStudy(opts: { uid: string; keepTab?: boolean; closeBrowser?: boolean }): Promise<any>;
	/** 读课程列表（选课用） */
	listCourses(opts: { uid: string; refresh?: boolean }): Promise<any>;

	/** 签到账号列表（已脱敏，不含 Cookie 与密码） */
	listSignin(): RemoteSigninAccount[];
	/** 检测签到活动（命中时会完成预签） */
	checkSignin(id: string): Promise<RemoteSigninCheck>;
	/** 立即签到：先检测再签，不受自动签到开关影响 */
	signInNow(id: string): Promise<{ ok: boolean; message: string }>;
	/** 修改自动签到开关（仅此一项开放给远程） */
	setSigninAutoSign(id: string, autoSign: boolean): RemoteSigninAccount;
	/** 修改签到设置（位置、备用位置、二维码 enc、拍照路径、轮询参数） */
	setSigninConfig(id: string, patch: RemoteSigninConfigPatch): RemoteSigninAccount;
	/** 保存远程上传的拍照签到图片并写入账号配置 */
	saveSigninPhoto(id: string, data: Buffer, ext: string): RemoteSigninAccount;
	/** 开始 / 停止监听 */
	setSigninMonitor(id: string, running: boolean): { ok: boolean; message: string; account: RemoteSigninAccount };
	/** 某账号最近的签到日志 */
	getSigninLogs(id: string, limit?: number): RemoteSigninLog[];
}

/** 快照缓存的有效期（ms） */
const SNAPSHOT_TTL = 1000;

export class RemoteServer {
	private app = express();
	private httpServer?: http.Server;
	private clients = new Set<express.Response>();
	private heartbeat?: ReturnType<typeof setInterval>;
	private snapshotCache = new Map<string, { data: string; ts: number }>();
	/** 最近一次向客户端推送状态的时间，用于识别「渲染进程不再上报」的停滞 */
	private lastStateAt = 0;
	/** 停滞告警的节流时间戳 */
	private lastStaleLogAt = 0;

	private pairLimiter = new RateLimiter(60 * 1000, 10);
	private commandLimiter = new RateLimiter(1000, 10);

	// eslint-disable-next-line no-useless-constructor
	constructor(private ctx: RemoteServerContext, private bridge: CommandBridge) {}

	/** 启动监听，返回实际端口 */
	async listen(port: number, allowLan: boolean): Promise<number> {
		this.registerRoutes();

		return new Promise<number>((resolve, reject) => {
			const host = allowLan ? '0.0.0.0' : '127.0.0.1';
			const server = http.createServer(this.app);

			server.on('error', (err: any) => {
				if (err.code === 'EADDRINUSE') {
					reject(new Error(`端口 ${port} 已被占用，请在设置中更换端口`));
				} else {
					reject(err);
				}
			});

			server.listen(port, host, () => {
				this.httpServer = server;
				this.heartbeat = setInterval(() => {
					this.broadcast('heartbeat', { ts: Date.now() });
					/**
					 * 有客户端在线却长时间没有状态推送，说明渲染进程那边停了（窗口冻结、桥接异常）。
					 * 这里先主动催一次让它自愈；仍无响应才记日志（30 秒最多一条，避免刷屏）。
					 */
					if (this.clients.size > 0 && Date.now() - this.lastStateAt > 20000) {
						this.ctx.requestStateRefresh();
						if (Date.now() - this.lastStaleLogAt > 30000) {
							this.lastStaleLogAt = Date.now();
							logger.warn('超过 20 秒未收到渲染进程的状态上报，已主动催报；远程实时状态可能滞后');
						}
					}
				}, 15000);
				logger.info(`远程控制服务已启动 => ${host}:${port}`);
				resolve(port);
			});
		});
	}

	/** 关闭服务，断开所有客户端 */
	async close(): Promise<void> {
		if (this.heartbeat) {
			clearInterval(this.heartbeat);
			this.heartbeat = undefined;
		}

		this.clients.forEach((res) => {
			try {
				res.end();
			} catch {}
		});
		this.clients.clear();

		const server = this.httpServer;
		this.httpServer = undefined;
		if (!server) return;

		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			/** 兜底：3 秒后强制释放 */
			setTimeout(() => resolve(), 3000);
		});
	}

	/** 当前在线的实时连接数 */
	clientCount(): number {
		return this.clients.size;
	}

	/** 最近一次收到渲染进程状态的时间（0 表示尚未收到） */
	lastStateTime(): number {
		return this.lastStateAt;
	}

	/** 向所有已连接客户端推送事件 */
	broadcast(event: string, payload: any): void {
		if (event === 'state') this.lastStateAt = Date.now();
		if (this.clients.size === 0) return;
		const chunk = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
		this.clients.forEach((res) => {
			try {
				res.write(chunk);
			} catch {
				this.clients.delete(res);
			}
		});
	}

	/** 清空截图缓存（浏览器关闭时调用） */
	clearSnapshotCache(): void {
		this.snapshotCache.clear();
	}

	// ---------------------------------------------------------------- 路由

	private registerRoutes(): void {
		const app = this.app;

		app.disable('x-powered-by');
		app.use(express.json({ limit: '1mb' }));
		app.use(express.urlencoded({ extended: false, limit: '1mb' }));

		/** 统一安全响应头 + 禁止缓存 */
		app.use((req, res, next) => {
			res.setHeader('X-Content-Type-Options', 'nosniff');
			res.setHeader('Referrer-Policy', 'no-referrer');
			res.setHeader('Cache-Control', 'no-store');
			next();
		});

		/** ---------- 无需鉴权 ---------- */

		app.get('/api/ping', (req, res) => {
			let session = this.ctx.auth.resolve(req.headers.cookie as string, req.query.t as string);

			/** 免验证模式：自动签发会话，使设备列表与「断开」仍可工作 */
			if (!session && this.ctx.auth.getMode() === 'none') {
				const created = this.ctx.auth.createSession(getClientIp(req), String(req.headers['user-agent'] || ''));
				const secure = !!(req.headers['x-forwarded-proto'] === 'https' || req.protocol === 'https');
				res.setHeader('Set-Cookie', this.ctx.auth.buildCookie(created.token, secure));
				session = created.session;
				this.broadcast('sessions', this.ctx.listSessions());
			}

			const info = this.ctx.getServiceInfo();
			res.json({
				ok: true,
				authed: !!session,
				needPair: !session,
				authMode: this.ctx.auth.getMode(),
				hasPassword: this.ctx.auth.hasPassword(),
				appVersion: info.appVersion,
				deviceName: info.deviceName,
				port: info.port
			});
		});

		/** 校验凭据并签发会话；配对码与密码共用此接口 */
		const handleAuth = (req: express.Request, res: express.Response) => {
			if (!this.pairLimiter.take()) {
				res.status(429).json({ ok: false, error: '请求过于频繁，请稍后再试' });
				return;
			}

			const body = req.body || {};
			const secret = body.secret !== undefined ? body.secret : body.code;
			const result = this.ctx.auth.verify(secret);

			if (!result.ok) {
				res.status(401).json({ ok: false, error: result.error });
				return;
			}

			const ip = getClientIp(req);
			const { token, session } = this.ctx.auth.createSession(ip, String(req.headers['user-agent'] || ''));
			const secure = !!(req.headers['x-forwarded-proto'] === 'https' || req.protocol === 'https');

			res.setHeader('Set-Cookie', this.ctx.auth.buildCookie(token, secure));
			logger.info(`新设备接入：${session.ip} ${session.userAgent.slice(0, 60)}`);
			this.broadcast('sessions', this.ctx.listSessions());

			res.json({ ok: true, sessionId: session.id });
		};

		app.post('/api/auth', handleAuth);
		/** 兼容旧路径 */
		app.post('/api/pair', handleAuth);

		/** ---------- 需要鉴权 ---------- */

		const auth = (req: express.Request, res: express.Response, next: express.NextFunction) => {
			const session = this.ctx.auth.resolve(req.headers.cookie as string, req.query.t as string);

			/**
			 * 免验证模式：即使没有会话也放行。
			 * 正常情况下 ping 已自动签发 Cookie，这里只是兜底（例如浏览器禁用 Cookie）。
			 */
			if (!session && this.ctx.auth.getMode() !== 'none') {
				res.status(401).json({ ok: false, error: '未登录或会话已失效' });
				return;
			}

			(res.locals as any).session = session;
			next();
		};

		/** CSRF：拒绝来源与本站不一致的写请求 */
		const csrfGuard = (req: express.Request, res: express.Response, next: express.NextFunction) => {
			if (req.method === 'GET' || req.method === 'HEAD') {
				next();
				return;
			}
			const origin = req.headers.origin as string | undefined;
			if (!origin) {
				next();
				return;
			}
			try {
				const originHost = new URL(origin).host;
				if (originHost !== req.headers.host) {
					res.status(403).json({ ok: false, error: '来源不被允许' });
					return;
				}
			} catch {
				res.status(403).json({ ok: false, error: '来源不被允许' });
				return;
			}
			next();
		};

		app.post('/api/logout', auth, csrfGuard, (req, res) => {
			const session = (res.locals as any).session as RemoteSession | null;
			if (session) {
				this.ctx.auth.revoke(session.id);
			}
			res.setHeader('Set-Cookie', this.ctx.auth.buildClearCookie());
			this.broadcast('sessions', this.ctx.listSessions());
			res.json({ ok: true });
		});

		app.get('/api/state', auth, (req, res) => {
			res.json({
				ok: true,
				snapshot: this.ctx.getSnapshot(),
				service: sanitizeServiceInfo(this.ctx.getServiceInfo()),
				sessions: this.ctx.listSessions().length
			});
		});

		/**
		 * 主动同步
		 *
		 * 远程端发现状态长时间没有推进（典型表现：浏览器已经起来，卡片还停在「启动中」）时，
		 * 调一次这个接口让主进程催渲染进程补报快照。只触发上报，没有副作用。
		 */
		app.post('/api/sync', auth, (req, res) => {
			this.ctx.requestStateRefresh();
			res.json({ ok: true, ts: Date.now(), lastStateAt: this.lastStateAt });
		});

		app.get('/api/events', auth, (req, res) => {
			res.writeHead(200, {
				'Content-Type': 'text/event-stream; charset=utf-8',
				'Cache-Control': 'no-store, no-transform',
				Connection: 'keep-alive',
				'X-Accel-Buffering': 'no'
			});

			res.write('retry: 3000\n\n');
			res.write(`event: state\ndata: ${JSON.stringify(this.ctx.getSnapshot())}\n\n`);

			this.clients.add(res);
			logger.info(`实时连接已建立（${getClientIp(req)}），当前 ${this.clients.size} 个客户端`);

			const cleanup = () => {
				if (this.clients.delete(res)) {
					logger.info(`实时连接已断开，剩余 ${this.clients.size} 个客户端`);
				}
			};
			req.on('close', cleanup);
			req.on('aborted', cleanup);
		});

		app.post('/api/command', auth, csrfGuard, async (req, res) => {
			if (!this.commandLimiter.take()) {
				res.status(429).json({ ok: false, error: '操作过于频繁，请稍后再试' });
				return;
			}

			const action = String((req.body && req.body.action) || '');
			const payload = (req.body && req.body.payload) || {};

			/** 客户端白名单：automation.get/save 只给主进程内部用，避免明文密码经命令通道泄露 */
			if (!isClientAction(action)) {
				res.status(400).json({ ok: false, error: '不支持的操作' });
				return;
			}

			try {
				const data = await this.ctx.dispatch(action, payload);
				res.json({ ok: true, data });
			} catch (e) {
				res.status(500).json({ ok: false, error: String(e && (e as Error).message ? (e as Error).message : e) });
			}
		});

		/** ---------- 远程自动化：登录脚本 → 选课 ---------- */

		/** 可选的自动化脚本目录（名称 + 表单字段声明） */
		app.get('/api/scripts', auth, (req, res) => {
			try {
				res.json({ ok: true, scripts: this.ctx.listScripts() });
			} catch (e) {
				logger.warn('读取自动化脚本目录失败：' + errText(e));
				res.status(500).json({ ok: false, error: '读取脚本目录失败' });
			}
		});

		app.get('/api/automation/:uid', auth, (req, res) => {
			const uid = String(req.params.uid || '');
			if (!uid) {
				res.status(400).json({ ok: false, error: '缺少 uid' });
				return;
			}
			res.json({ ok: true, job: this.ctx.getAutomation(uid) || null });
		});

		/**
		 * 触发登录脚本
		 *
		 * 立刻返回 running 状态，真实结果通过 SSE 的 automation 事件推送；
		 * 手机锁屏掐断请求也不会影响桌面端继续执行。
		 */
		app.post('/api/automation/run', auth, csrfGuard, (req, res) => {
			if (!this.commandLimiter.take()) {
				res.status(429).json({ ok: false, error: '操作过于频繁，请稍后再试' });
				return;
			}
			const body = req.body || {};
			try {
				const job = this.ctx.startAutomation({
					uid: String(body.uid || ''),
					name: String(body.name || ''),
					configs: body.configs && typeof body.configs === 'object' ? body.configs : {}
				});
				res.json({ ok: true, job });
			} catch (e) {
				res.status(400).json({ ok: false, error: errText(e) });
			}
		});

		app.post('/api/automation/courses', auth, csrfGuard, async (req, res) => {
			if (!this.commandLimiter.take()) {
				res.status(429).json({ ok: false, error: '操作过于频繁，请稍后再试' });
				return;
			}
			const body = req.body || {};
			try {
				const job = await this.ctx.refreshCourses({
					uid: String(body.uid || ''),
					refresh: body.refresh !== false,
					planId: String(body.planId || ''),
					platformId: String(body.platformId || '')
				});
				res.json({ ok: true, job });
			} catch (e) {
				res.status(500).json({ ok: false, error: errText(e) });
			}
		});

		app.post('/api/automation/enter', auth, csrfGuard, async (req, res) => {
			if (!this.commandLimiter.take()) {
				res.status(429).json({ ok: false, error: '操作过于频繁，请稍后再试' });
				return;
			}
			const body = req.body || {};
			try {
				const data = await this.ctx.enterCourse({
					uid: String(body.uid || ''),
					id: String(body.id || ''),
					name: String(body.name || ''),
					url: String(body.url || '')
				});
				res.json({ ok: true, data });
			} catch (e) {
				res.status(500).json({ ok: false, error: errText(e) });
			}
		});

		/**
		 * ---------- 自动化方案 ----------
		 *
		 * 与上面 `/api/automation/*` 的区别：那边是「临时执行一次」（登录/选课），
		 * 这边是「落盘、以后每次启动浏览器都自动执行」的配置。
		 * 路径单独开一段而不是复用 `/api/automation/:uid`，避免被参数路由吃掉。
		 */

		app.get('/api/plan/:uid', auth, async (req, res) => {
			const uid = String(req.params.uid || '');
			if (!uid) {
				res.status(400).json({ ok: false, error: '缺少 uid' });
				return;
			}
			try {
				const data = await this.ctx.getPlan(uid);
				res.json({ ok: true, ...data });
			} catch (e) {
				res.status(500).json({ ok: false, error: errText(e) });
			}
		});

		app.post('/api/plan/save', auth, csrfGuard, async (req, res) => {
			if (!this.commandLimiter.take()) {
				res.status(429).json({ ok: false, error: '操作过于频繁，请稍后再试' });
				return;
			}
			const body = req.body || {};
			try {
				const data = await this.ctx.savePlan({
					uid: String(body.uid || ''),
					plan: body.plan,
					scripts: Array.isArray(body.scripts) ? body.scripts : undefined,
					/** 三路合并基线：手机打开面板时读到的那份，缺失时退回整表覆盖 */
					baseline: Array.isArray(body.baseline) ? body.baseline : undefined
				});
				/** 保存后立刻催一次快照：手机端「已保存」的提示要和卡片上的定时文案同时更新 */
				this.ctx.requestStateRefresh();
				res.json({ ok: true, ...data });
			} catch (e) {
				res.status(400).json({ ok: false, error: errText(e) });
			}
		});

		app.post('/api/plan/run', auth, csrfGuard, async (req, res) => {
			if (!this.commandLimiter.take()) {
				res.status(429).json({ ok: false, error: '操作过于频繁，请稍后再试' });
				return;
			}
			const body = req.body || {};
			try {
				const data = await this.ctx.runStudy(String(body.uid || ''));
				res.json({ ok: true, data });
			} catch (e) {
				res.status(400).json({ ok: false, error: errText(e) });
			}
		});

		app.post('/api/plan/stop', auth, csrfGuard, async (req, res) => {
			if (!this.commandLimiter.take()) {
				res.status(429).json({ ok: false, error: '操作过于频繁，请稍后再试' });
				return;
			}
			const body = req.body || {};
			try {
				const data = await this.ctx.stopStudy({
					uid: String(body.uid || ''),
					keepTab: !!body.keepTab,
					closeBrowser: !!body.closeBrowser
				});
				this.ctx.requestStateRefresh();
				res.json({ ok: true, data });
			} catch (e) {
				res.status(500).json({ ok: false, error: errText(e) });
			}
		});

		/** 选课用的课程列表（比 course.list 多一层「浏览器必须已启动」的前置校验） */
		app.post('/api/plan/courses', auth, csrfGuard, async (req, res) => {
			if (!this.commandLimiter.take()) {
				res.status(429).json({ ok: false, error: '操作过于频繁，请稍后再试' });
				return;
			}
			const body = req.body || {};
			try {
				const data = await this.ctx.listCourses({
					uid: String(body.uid || ''),
					refresh: body.refresh !== false
				});
				res.json({ ok: true, ...data });
			} catch (e) {
				res.status(500).json({ ok: false, error: errText(e) });
			}
		});

		/**
		 * ---------- 超星签到助手 ----------
		 *
		 * 签到逻辑常驻主进程，这里直接调用签到模块，不经过渲染进程的命令桥：
		 * 电脑端窗口最小化/渲染进程卡死时，手机仍然能检测与签到。
		 * 返回的账号视图一律脱敏（不含 Cookie、密码），手机端拿不到登录凭证。
		 */

		app.get('/api/signin/accounts', auth, (req, res) => {
			try {
				res.json({ ok: true, accounts: this.ctx.listSignin() });
			} catch (e) {
				logger.warn('读取签到账号失败：' + errText(e));
				res.status(500).json({ ok: false, error: '读取签到账号失败' });
			}
		});

		/** 检测签到活动：课程多时要逐个查询，耗时几十秒属于正常 */
		app.post('/api/signin/check', auth, csrfGuard, async (req, res) => {
			if (!this.commandLimiter.take()) {
				res.status(429).json({ ok: false, error: '操作过于频繁，请稍后再试' });
				return;
			}
			const id = String((req.body && req.body.id) || '');
			if (!id) {
				res.status(400).json({ ok: false, error: '缺少账号 id' });
				return;
			}
			try {
				res.json({ ok: true, check: await this.ctx.checkSignin(id) });
			} catch (e) {
				res.status(500).json({ ok: false, error: errText(e) });
			}
		});

		/** 立即签到：内部先检测活动再签到，自动签到关闭时也能用 */
		app.post('/api/signin/sign', auth, csrfGuard, async (req, res) => {
			if (!this.commandLimiter.take()) {
				res.status(429).json({ ok: false, error: '操作过于频繁，请稍后再试' });
				return;
			}
			const id = String((req.body && req.body.id) || '');
			if (!id) {
				res.status(400).json({ ok: false, error: '缺少账号 id' });
				return;
			}
			try {
				res.json({ ok: true, result: await this.ctx.signInNow(id) });
			} catch (e) {
				res.status(500).json({ ok: false, error: errText(e) });
			}
		});

		app.post('/api/signin/config', auth, csrfGuard, (req, res) => {
			if (!this.commandLimiter.take()) {
				res.status(429).json({ ok: false, error: '操作过于频繁，请稍后再试' });
				return;
			}
			const id = String((req.body && req.body.id) || '');
			if (!id) {
				res.status(400).json({ ok: false, error: '缺少账号 id' });
				return;
			}
			try {
				const body = req.body || {};
				const patch = body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch) ? body.patch : null;
				/** 兼容只传 autoSign 的旧调用（桌面开关） */
				const fallback = typeof body.autoSign === 'boolean' ? { autoSign: body.autoSign } : null;
				const target = patch || fallback;
				if (!target) {
					res.status(400).json({ ok: false, error: '缺少要修改的设置' });
					return;
				}
				const account = patch
					? this.ctx.setSigninConfig(id, patch)
					: this.ctx.setSigninAutoSign(id, !!fallback!.autoSign);
				res.json({ ok: true, account });
			} catch (e) {
				res.status(400).json({ ok: false, error: errText(e) });
			}
		});

		/** 上传拍照签到图片：原始二进制提交，仅接受 JPG/PNG/WEBP，最大 10MB */
		app.post(
			'/api/signin/photo',
			auth,
			csrfGuard,
			express.raw({
				type: ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'],
				limit: 10 * 1024 * 1024
			}),
			(req, res) => {
				if (!this.commandLimiter.take()) {
					res.status(429).json({ ok: false, error: '操作过于频繁，请稍后再试' });
					return;
				}
				const id = String((req.query && req.query.id) || '');
				if (!id) {
					res.status(400).json({ ok: false, error: '缺少账号 id' });
					return;
				}
				const data = req.body;
				if (!Buffer.isBuffer(data) || data.length === 0) {
					res.status(400).json({ ok: false, error: '缺少图片数据（仅支持 JPG/PNG/WEBP）' });
					return;
				}
				const ext = detectImageExt(data);
				if (!ext) {
					res.status(400).json({ ok: false, error: '仅支持 JPG/PNG/WEBP 图片' });
					return;
				}
				try {
					const account = this.ctx.saveSigninPhoto(id, data, ext);
					res.json({ ok: true, account });
				} catch (e) {
					res.status(400).json({ ok: false, error: errText(e) });
				}
			}
		);

		app.post('/api/signin/monitor', auth, csrfGuard, (req, res) => {
			if (!this.commandLimiter.take()) {
				res.status(429).json({ ok: false, error: '操作过于频繁，请稍后再试' });
				return;
			}
			const id = String((req.body && req.body.id) || '');
			if (!id) {
				res.status(400).json({ ok: false, error: '缺少账号 id' });
				return;
			}
			try {
				/** ok 表示监听是否成功切换，直接平铺返回给手机端判断 */
				res.json(this.ctx.setSigninMonitor(id, !!(req.body && req.body.running)));
			} catch (e) {
				res.status(400).json({ ok: false, error: errText(e) });
			}
		});

		app.get('/api/signin/logs/:id', auth, (req, res) => {
			const id = String(req.params.id || '');
			if (!id) {
				res.status(400).json({ ok: false, error: '缺少账号 id' });
				return;
			}
			const raw = Number(req.query.limit);
			const limit = Number.isFinite(raw) ? Math.min(200, Math.max(1, Math.floor(raw))) : 30;
			try {
				res.json({ ok: true, logs: this.ctx.getSigninLogs(id, limit) });
			} catch (e) {
				res.status(500).json({ ok: false, error: errText(e) });
			}
		});

		app.get('/api/snapshot/:uid', auth, async (req, res) => {
			const uid = String(req.params.uid || '');
			if (!uid) {
				res.status(400).json({ ok: false, error: '缺少 uid' });
				return;
			}

			/**
			 * page：远程端选中的标签页索引。
			 * 缓存键必须带上它，否则切到第 2 页会命中第 1 页的缓存，
			 * 表现为「点了切换但画面纹丝不动」。
			 */
			const pageRaw = req.query.page;
			const page = pageRaw === undefined || pageRaw === '' ? undefined : Number(pageRaw);
			const pageIndex = typeof page === 'number' && Number.isFinite(page) && page >= 0 ? Math.floor(page) : undefined;
			const cacheKey = `${uid}#${pageIndex === undefined ? 'auto' : pageIndex}`;

			const cached = this.snapshotCache.get(cacheKey);
			const now = Date.now();
			if (cached && now - cached.ts < SNAPSHOT_TTL) {
				res.setHeader('Content-Type', 'image/jpeg');
				res.setHeader('Cache-Control', 'no-store');
				res.send(Buffer.from(cached.data, 'base64'));
				return;
			}

			try {
				const base64 = await this.ctx.dispatch('browser.snapshot', {
					uid,
					quality: 55,
					...(pageIndex === undefined ? {} : { page: pageIndex })
				});
				if (typeof base64 !== 'string' || !base64) {
					throw new Error('截图失败');
				}
				this.snapshotCache.set(cacheKey, { data: base64, ts: now });
				res.setHeader('Content-Type', 'image/jpeg');
				res.setHeader('Cache-Control', 'no-store');
				res.send(Buffer.from(base64, 'base64'));
			} catch (e) {
				// 截图失败必须落日志：远程端画面停格时，这里是唯一的定位线索
				logger.warn(
					`截图失败（uid=${uid}${pageIndex === undefined ? '' : `, page=${pageIndex}`}）：` +
						String(e && (e as Error).message ? (e as Error).message : e)
				);
				res.status(503).json({ ok: false, error: String(e && (e as Error).message ? (e as Error).message : e) });
			}
		});

		/** 设备管理只允许本机操作 */
		const localOnly = (req: express.Request, res: express.Response, next: express.NextFunction) => {
			const ip = getClientIp(req);
			if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
				res.status(403).json({ ok: false, error: '仅允许在本机操作' });
				return;
			}
			next();
		};

		app.get('/api/sessions', auth, localOnly, (req, res) => {
			res.json({ ok: true, sessions: this.ctx.listSessions() });
		});

		app.delete('/api/sessions/:id', auth, csrfGuard, localOnly, (req, res) => {
			const removed = this.ctx.revokeSession(String(req.params.id || ''));
			this.broadcast('sessions', this.ctx.listSessions());
			res.json({ ok: removed });
		});

		/** ---------- 静态资源 ---------- */

		const staticDir = this.ctx.staticDir;
		if (fs.existsSync(staticDir)) {
			app.use(
				express.static(staticDir, {
					index: 'index.html',
					maxAge: '1h',
					setHeaders: (res, filePath) => {
						/**
						 * 入口 HTML 与 manifest 必须不缓存：
						 * 否则升级后手机仍加载旧的资源引用，改完图标也不生效。
						 */
						if (filePath.indexOf('index.html') !== -1 || filePath.endsWith('manifest.webmanifest')) {
							res.setHeader('Cache-Control', 'no-store');
						}
					}
				})
			);
		}

		/** API 404 统一 JSON，避免返回 HTML 让前端解析失败 */
		app.use('/api', (req, res) => {
			res.status(404).json({ ok: false, error: '接口不存在' });
		});

		/** 请求体解析与校验错误统一 JSON 返回，避免返回 HTML 让手机端解析失败 */
		app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
			if (res.headersSent) {
				next(err);
				return;
			}
			if (err && (err.type === 'entity.too.large' || err.status === 413)) {
				res.status(413).json({ ok: false, error: '图片过大，最大支持 10MB' });
				return;
			}
			if (err && (err.type === 'entity.parse.failed' || err.status === 400)) {
				res.status(400).json({ ok: false, error: '请求数据格式错误' });
				return;
			}
			next(err);
		});

		/** SPA 兜底 */
		app.get('*', (req, res) => {
			const indexFile = path.join(staticDir, 'index.html');
			if (fs.existsSync(indexFile)) {
				res.sendFile(indexFile);
			} else {
				res
					.status(503)
					.type('html')
					.send(
						'<meta charset="utf-8"><div style="font:16px/1.6 system-ui;padding:40px;color:#333">' +
							'<h2>远程控制台尚未构建</h2><p>请先在开发环境中执行 <code>pnpm build</code> 生成 public-remote 目录。</p></div>'
					);
			}
		});
	}
}

/** 对外信息中去掉配对码，避免通过 API 泄露 */
function sanitizeServiceInfo(info: ServiceInfo) {
	return {
		running: info.running,
		port: info.port,
		allowLan: info.allowLan,
		addresses: info.addresses,
		tunnel: info.tunnel,
		appVersion: info.appVersion,
		deviceName: info.deviceName
	};
}

/** 根据文件头判断图片类型，仅接受 JPG/PNG/WEBP */
function detectImageExt(buffer: Buffer): string {
	if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
	if (
		buffer.length >= 8 &&
		buffer[0] === 0x89 &&
		buffer[1] === 0x50 &&
		buffer[2] === 0x4e &&
		buffer[3] === 0x47
	) {
		return 'png';
	}
	if (
		buffer.length >= 12 &&
		buffer.toString('ascii', 0, 4) === 'RIFF' &&
		buffer.toString('ascii', 8, 12) === 'WEBP'
	) {
		return 'webp';
	}
	return '';
}

/** 统一把异常转成一句人话 */
function errText(e: any): string {
	if (!e) return '未知错误';
	return String(e && e.message ? e.message : e);
}

function getClientIp(req: express.Request): string {
	const forwarded = req.headers['x-forwarded-for'];
	if (typeof forwarded === 'string' && forwarded) {
		return forwarded.split(',')[0].trim();
	}
	return req.socket.remoteAddress || '';
}
