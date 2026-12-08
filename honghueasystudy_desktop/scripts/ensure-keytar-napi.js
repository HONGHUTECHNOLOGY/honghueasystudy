/**
 * Windows 打包前把 keytar.node 换成 Node-API（ABI 无关）预编译包。
 *
 * 为什么需要它：Windows 打包走 `dist:win:<arch>`，会带 `-c.npmRebuild=false` 跳过
 * electron-builder 的整包原生重编。原因是依赖树里 dbus-next 的 optional 依赖 usocket
 * 只支持 Unix（src/uwrap.cc 直接 include <sys/un.h>），Windows 上 node-gyp 必然失败；
 * 而 electron-builder 23.6 在 Windows 上把 pnpm.cjs 当可执行文件 fork，连重编都没开始就报
 * `%1 is not a valid Win32 application`。
 *
 * 跳过重编后 keytar.node 完全由 pnpm install 时的 prebuild-install 决定，可能是 Node ABI
 * 版本，在 Electron 里 require 会失败 —— 应用会静默降级到 safeStorage（见 src/crypto.ts），
 * 老用户此前用 keytar+AES 加密的配置就读不出来了。keytar 7.9.0 发布过 napi-v3 的预编译包，
 * 装上之后与 Electron 版本无关，所以这里先验证、不通过再换装。
 *
 * 仅 Windows 打包调用；mac/linux 仍由 electron-builder 正常重编。
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const appDir = path.join(root, 'packages', 'app');

/**
 * 依赖可能被 hoist 到 desktop 根，也可能留在 packages/app 下
 * （.npmrc 目前是 node-linker=hoisted，两种布局都兜一下，避免 CI 与本地不一致时报"找不到"）
 */
function firstExisting(...candidates) {
	return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

const keytarDir = firstExisting(path.join(root, 'node_modules', 'keytar'), path.join(appDir, 'node_modules', 'keytar'));
const electronExe = firstExisting(
	path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe'),
	path.join(appDir, 'node_modules', 'electron', 'dist', 'electron.exe')
);

/**
 * 在 Electron 运行时里 require keytar，确认 ABI 匹配。
 * 找不到 Electron 可执行文件时返回 skipped：CI 的 pnpm 不会把 Electron 二进制落到
 * node_modules/electron/dist（electron-builder 打包时另取缓存），此时只装 Node-API 包、不做运行时校验。
 */
function checkKeytar() {
	if (!fs.existsSync(electronExe)) {
		return { ok: true, skipped: true };
	}
	const res = spawnSync(electronExe, ['-e', "require('keytar')"], {
		cwd: root,
		env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
		encoding: 'utf8'
	});
	if (res.status === 0) return { ok: true, skipped: false };
	const detail = `${res.stderr || ''}${res.stdout || ''}`.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ');
	return { ok: false, skipped: false, reason: detail || `electron 退出码 ${res.status}` };
}

function installNapiPrebuild() {
	if (!fs.existsSync(keytarDir)) {
		throw new Error(`找不到 keytar 目录：${keytarDir}（请先在 honghueasystudy_desktop 下 pnpm install）`);
	}
	const bin = require.resolve('prebuild-install/bin.js', { paths: [keytarDir, root] });
	console.log('[keytar] 安装 Node-API 预编译包 keytar-v7.9.0-napi-v3-win32-x64 ...');
	const res = spawnSync(process.execPath, [bin, '-r', 'napi', '-a', 'x64'], { cwd: keytarDir, stdio: 'inherit' });
	if (res.status !== 0) {
		throw new Error('keytar 的 Node-API 预编译包安装失败（离线且无缓存时可手动重试本脚本）');
	}
	const binary = path.join(keytarDir, 'build', 'Release', 'keytar.node');
	if (!fs.existsSync(binary)) {
		throw new Error(`[keytar] 安装后仍找不到原生模块：${binary}`);
	}
}

const before = checkKeytar();
if (before.ok && !before.skipped) {
	console.log('[keytar] ✅ 当前 keytar.node 可在 Electron 运行时加载，无需处理');
} else {
	if (before.skipped) {
		console.log('[keytar] 未找到 Electron 可执行文件（CI 常见），跳过运行时校验，直接安装 Node-API 预编译包');
	} else {
		console.log('[keytar] ⚠️ keytar.node 无法在 Electron 运行时加载，改用 Node-API 预编译包');
		console.log('[keytar]    原因:', before.reason);
	}
	installNapiPrebuild();
	const after = checkKeytar();
	if (!after.ok) {
		throw new Error(`[keytar] 换用 Node-API 预编译包后仍无法加载：${after.reason}`);
	}
	console.log(
		after.skipped
			? '[keytar] ✅ 已安装 Node-API 预编译包（与 Electron 版本无关，未做运行时校验）'
			: '[keytar] ✅ 已切换为 Node-API 预编译包'
	);
}
