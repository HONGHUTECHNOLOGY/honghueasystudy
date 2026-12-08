/**
 * 到磁盘上找「蓝牙广播」用到的外部资源。
 *
 * 约定（与 signin/monitor.ts 一致）：打包态走 process.resourcesPath，开发态走 app.getAppPath()。
 * 不能用 __dirname —— tsc 输出是 lib/src/... 双层。
 */

import { app } from 'electron';
import { existsSync } from 'fs';
import path from 'path';

/** 仓库内的资源（.cs / .ps1 / .swift 源码） */
export function bleResource(...segments: string[]): string {
	const base = app.isPackaged
		? path.join(process.resourcesPath, 'bluetooth')
		: path.join(app.getAppPath(), 'resources', 'bluetooth');
	return path.join(base, ...segments);
}

/** 各平台辅助程序文件名 */
function helperName(platform: 'win' | 'mac'): string {
	return platform === 'win' ? 'hhble.exe' : 'hhble-mac';
}

/**
 * 构建期产出的辅助程序。
 *
 * 打包态由 extraResources 平铺到 resources/bin/bluetooth/；
 * 开发态在仓库根目录的 bin/bluetooth/<platform>-<arch>/（scripts/ble-helper.js 的产物目录）。
 *
 * 开发态要退两层：app.getAppPath() 是 packages/app，产物在 <repo>/bin。
 */
export function bleHelper(platform: 'win' | 'mac'): string | undefined {
	const name = helperName(platform);
	const candidate = app.isPackaged
		? path.join(process.resourcesPath, 'bin', 'bluetooth', name)
		: path.join(app.getAppPath(), '..', '..', 'bin', 'bluetooth', `${platform}-${process.arch}`, name);

	try {
		return existsSync(candidate) ? candidate : undefined;
	} catch {
		return undefined;
	}
}

/** 把一个绝对路径转成给用户看的相对说明（错误提示用） */
export function bleHelperHint(platform: 'win' | 'mac'): string {
	return platform === 'win'
		? '请运行 node scripts/ble-helper.js 生成 hhble.exe（缺少 .NET Framework 时会退回 PowerShell 编译）'
		: '请在 macOS 上运行 node scripts/ble-helper.js 生成 hhble-mac';
}
