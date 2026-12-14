import {
	isIsolatedDebug,
	getIsolatedUserDataPath,
	getDebugServerPort,
	getDebugRemoteControlPort
} from './src/debug.isolated';
import { app, ipcMain } from 'electron';
import { remoteRegister } from './src/tasks/remote.register';
import { initStore } from './src/tasks/init.store';
import { autoLaunch } from './src/tasks/auto.launch';
import { createWindow } from './src/window';
import { globalListenerRegister } from './src/tasks/global.listener';
import { task } from './src/utils';
import { handleError } from './src/tasks/error.handler';
import { updater } from './src/tasks/updater';
import { startupServer } from './src/tasks/startup.server';
import { initChrome } from './src/tasks/init.chrome';
import { initExtension } from './src/tasks/init.extension';
import { initOcr } from './src/tasks/init.ocr';
import { store } from './src/store';
import { initAesKey } from './src/crypto';
import { initRemoteControl, remoteControl } from './src/tasks/remote-control';
import * as bluetooth from './src/bluetooth';
import { hideToTray, initTray } from './src/tasks/tray';
import { initGpuGuard, isGpuAccelerationEnabled, reportGpuStatus } from './src/tasks/gpu.guard';
import { Logger } from './src/logger';
import { activatePlugins, disposePlugins } from './src/plugins';

const logger = Logger('launch');

/**
 * 是否已经进入「真正退出」流程（app.quit / 安装更新 / 系统退出）
 *
 * 这种情况下窗口关闭不能再收进托盘：更新安装器要替换被占用的程序文件，
 * 收进托盘会让 app.quit 被取消，安装器却已经在改文件。
 */
let quitRequested = false;

/**
 * 退出看门狗。
 *
 * `window.on('close')` 会无条件 preventDefault，退出完全依赖渲染端回执；
 * 渲染端一旦卡在确认框、异步保存或 IPC 上，app.quit() 就永远完不成 ——
 * 安装进度窗口的 `WaitPid` 也就永远等不到进程消失，安装器不会启动。
 * 这里给一条不依赖渲染端的强制退出口，保证「点了安装」之后本进程一定会消失。
 */
let forceExitTimer: NodeJS.Timeout | null = null;

function armForceExit() {
	if (forceExitTimer) return;
	forceExitTimer = setTimeout(() => {
		logger.warn('退出流程超时，强制结束本进程（app.exit）');
		app.exit(0);
	}, 4000);
}

/** 渲染端点了「取消关闭」（还有浏览器在跑）时必须撤销看门狗，否则用户的选择会被 4 秒后强制退出覆盖 */
ipcMain.on('cancel-exit', () => {
	if (forceExitTimer) {
		clearTimeout(forceExitTimer);
		forceExitTimer = null;
	}
});

app.setName('鸿鹄易学');

/**
 * 是否由「开机自启」拉起的静默启动
 *
 * 自启项（注册表 Run 项 / 启动文件夹快捷方式）在命令行里带了 `--hidden`，
 * 手动双击、开始菜单、桌面快捷方式都不带。
 *
 * 用参数判断而不是「系统已运行多久」：重启后用户立刻手动点开，uptime 同样是几十秒，
 * 那种情况必须正常显示窗口。
 */
const silentStart = process.argv.includes('--hidden');

/**
 * 启动参数与静默判定留痕
 *
 * 开机自启是否真的带了 `--hidden`、判定结果如何，全靠这一行。
 * 出问题时（明明是自启却弹了界面）第一件事就是看它，别再靠猜。
 */
logger.info(`启动参数：${process.argv.slice(1).join(' ') || '(无)'}；静默启动=${silentStart}`);

/** 隔离调试模式留痕：数据目录、端口、被禁用的系统副作用都打出来，排查时不用猜 */
if (isIsolatedDebug()) {
	logger.info(
		`[隔离调试] 数据目录=${getIsolatedUserDataPath()}；本地服务端口=${getDebugServerPort()}；` +
			`远程控制端口=${getDebugRemoteControlPort()}；已禁用开机自启与自动更新`
	);
}

// 沙箱兼容开关：部分环境下关掉才不会启动失败，与图形无关，保持原样
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('--no-sandbox');

/**
 * 硬件加速开关
 *
 * 早期为了规避「部分机器白屏」把 GPU 全关了（disable-gpu + disable-software-rasterizer 等一整套），
 * 代价是合成、光栅化、阴影全部走 CPU，界面在任何动画/半透明上都发涩。
 * 现在改为「默认开启 + 崩溃自动回退 + 用户可关」：
 *
 * - 不再追加 `disable-software-rasterizer`。它禁掉了软光栅化兜底，
 *   一旦显卡驱动异常就是全黑窗口；留着它，Chromium 才能在 GPU 失败时自动退回软件渲染。
 * - 命令行 `--disable-gpu` 保留为逃生舱：用户机器出问题时不必等新版本，加参数即可启动。
 */
if (!isGpuAccelerationEnabled()) {
	app.disableHardwareAcceleration();
	logger.warn(`[图形] 硬件加速已关闭（来源：${process.argv.includes('--disable-gpu') ? '命令行参数' : '用户设置'}）`);
}

/** 获取单进程锁 */
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
	app.quit();
} else {
	/**
	 * GPU 崩溃守卫必须在拿到单实例锁之后、创建窗口之前装好：
	 * 显卡驱动不兼容时，崩溃可能发生在首个窗口的第一帧，装晚了就漏掉这一次计数。
	 */
	initGpuGuard();
	bootstrap();
}

/** 启动渲染进程 */
function bootstrap() {
	task('鸿鹄易学启动程序', () =>
		Promise.all([
			task('初始化错误处理', () => handleError()),
			// 密钥初始化必须在 initStore 之前完成（initStore 同步调用 getDecryptedRenderData）
			task('初始化加密密钥', () => initAesKey()).then(() =>
				task('初始化本地设置', async () => {
					initStore();
					// 开机自启按存档注册，必须在 initStore 之后（全新安装时此时才有 window 默认值）
					await task('初始化自动启动', () => autoLaunch());
					await task('初始化内置扩展', () => initExtension());
					await task('启动接口服务', () => startupServer());
					// OCR 是滑块验证码的必需依赖：缺失时后台下载，不阻塞软件启动
					task('初始化OCR模块', () => initOcr()).catch((e) => console.error('OCR 初始化失败', e));
				})
			),
			task('启动渲染进程', async () => {
				// 设置 webrtc 的影像帧率比例，最高100，太高会造成卡顿，参数默认50
				app.commandLine.appendSwitch(
					'webrtc-max-cpu-consumption-percentage',
					(store.store.app?.video_frame_rate ?? 1).toString()
				);

				await app.whenReady();
				const window = createWindow();
				const relaunched = await task('初始化谷歌浏览器', () => initChrome(window));
				if (relaunched) {
					return;
				}

				/** 托盘（默认开启）：后台运行定时任务，关闭窗口只收进托盘、不退出 */
				const trayReady = initTray(window);

				/** app.quit()（安装更新 / 内置浏览器初始化后重启 / 系统退出）时，关闭窗口不再收进托盘 */
				app.on('before-quit', () => {
					quitRequested = true;
				});

				app.on('quit', () => {
					// quit 事件不可取消，不能在这里 preventDefault：
					// 真到了这一步就必须让进程结束，否则安装器永远等不到文件解锁。
					if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
						window.webContents.send('close');
					}
				});

				window.on('close', (e) => {
					e.preventDefault();
					/**
					 * 用户点关闭（非 app.quit 触发）时，若后台托盘运行开启就收进托盘：
					 * 浏览器与自动化调度继续在后台执行，定时任务不会因为关窗中断。
					 */
					if (!quitRequested && hideToTray()) {
						return;
					}
					if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
						window.webContents.send('close');
					}
					// 渲染端不回执也要退出（尤其安装更新时，进度窗口正等着本进程消失）
					armForceExit();
				});

				window.webContents.once('did-finish-load', () => {
					setTimeout(() => {
						/**
						 * GPU 状态必须在这里采样，不能放在 whenReady() 之后。
						 *
						 * Chromium 是在「有窗口要合成」时才会真正初始化合成器；
						 * 没有窗口时它一律报 gpu_compositing=disabled_software。
						 * 之前在 createWindow() 之前采样，日志里一直写着
						 * 「实际=软件」，据此还做了一轮错误的性能降级
						 * （把模糊特效全删了），实际硬件加速一直是好的。
						 */
						reportGpuStatus();

						// 因为需要对渲染进程发送信息，所以要在显示完成后开始监听
						// 隔离调试实例绝不能走自动更新：避免更新器替换掉现有安装版
						if (app.isPackaged && !isIsolatedDebug()) {
							task('软件更新', () => updater());
						}
					}, 1000);
				});

				task('初始化远程通信模块', () => remoteRegister(window));
				// 插件必须在页面加载前激活：渲染端启动时会同步读取 pluginsList 决定菜单/页签。
				await task('加载扩展插件', () => activatePlugins(window));
				task('初始化远程控制服务', () =>
					initRemoteControl(window).catch((e) => console.error('远程控制服务初始化失败', e))
				);
				task('注册app事件监听器', () => globalListenerRegister(window));

				if (app.isPackaged) {
					await window.loadFile('./public/index.html');
				} else {
					await window.loadURL(process.env.HH_DEBUG_WEB_URL || 'http://localhost:3000');
					/**
					 * 隔离调试默认不弹 DevTools：
					 * 首次使用流程要看完整界面，DevTools 会挡住内容（需要时设 HH_DEBUG_DEVTOOLS=1）。
					 */
					if (!isIsolatedDebug() || process.env.HH_DEBUG_DEVTOOLS === '1') {
						window.webContents.openDevTools();
					}
				}

				/**
				 * 加载完成显示，解决一系列的显示/黑屏问题。
				 *
				 * 开机自启（命令行带 `--hidden`）时不显示，直接留在托盘里后台运行；
				 * 但托盘没建起来时必须照常显示 —— 否则用户点开程序什么都看不到，
				 * 任务管理器里也只能看到一个没有界面的进程，等同于「程序打不开」。
				 */
				if (app.isPackaged && silentStart && trayReady) {
					logger.info('静默启动：窗口保留在托盘，不显示界面');
				} else {
					logger.info(`显示主窗口（isPackaged=${app.isPackaged}, 静默参数=${silentStart}, 托盘可用=${trayReady}）`);
					window.show();
				}
			})
		])
	);
}

/**
 * 进程真正退出时清理远程控制服务与隧道子进程。
 *
 * 注意：不能放在 app 的 before-quit / quit 中。
 * 主进程的 quit 事件会 preventDefault 并交由渲染层处理（可能因浏览器拒绝关闭而取消退出），
 * 一旦在 before-quit 里停掉服务，用户取消退出后远程控制将无法恢复。
 * process 的 exit 事件只在确定退出时同步触发，是唯一安全的位置。
 */
process.on('exit', () => {
	try {
		remoteControl.dispose();
	} catch (e) {
		console.error('清理远程控制服务失败', e);
	}

	try {
		// 必须带 force：exit 之后定时器不会再跑，只能直接杀掉广播辅助进程
		bluetooth.dispose(true);
	} catch (e) {
		console.error('清理蓝牙广播进程失败', e);
	}

	try {
		// 只清插件定时器/子进程，插件文件保留
		disposePlugins();
	} catch (e) {
		console.error('清理扩展插件失败', e);
	}
});
