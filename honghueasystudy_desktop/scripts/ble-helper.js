/**
 * 构建期编译「蓝牙打卡」的广播辅助程序。
 *
 * 为什么需要辅助程序：真实发 BLE 广播的唯一免驱动途径是各系统的原生接口
 * （Windows: WinRT BluetoothLEAdvertisementPublisher / macOS: CoreBluetooth），
 * Node 侧没有能同时覆盖两端的库。而 Windows 的 PowerShell 5.1 又拿不到
 * Advertisement.DataSections（IVector 投影成 System.__ComObject，Add 不可用），
 * 所以数据段必须由托管代码填写。
 *
 * 产出：
 *   Windows → bin/bluetooth/win-<arch>/hhble.exe（csc 编译 HhBle.cs）
 *   macOS   → bin/bluetooth/mac-<arch>/hhble-mac（swiftc 编译 HhBle.swift）
 * 由 electron-builder 的 extraResources 平铺进安装包的 resources/bin/bluetooth/。
 *
 * 编译失败不阻断打包：Windows 运行时会退回 PowerShell + Add-Type 编译同一份 .cs。
 *
 * 用法：node scripts/ble-helper.js [--force]
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const RESOURCES = path.resolve(__dirname, '../packages/app/resources/bluetooth');
const SOURCE_WIN = path.join(RESOURCES, 'win', 'HhBle.cs');
const SOURCE_MAC = path.join(RESOURCES, 'mac', 'HhBle.swift');

/** 各平台对应的产物名 */
const HELPER_NAME = { win: 'hhble.exe', mac: 'hhble-mac' };

function arch() {
	return process.env.ARCH || process.arch;
}

function targetPlatform() {
	if (process.env.PLATFORM) return process.env.PLATFORM;
	if (process.platform === 'win32') return 'win';
	if (process.platform === 'darwin') return 'mac';
	return process.platform;
}

function outDir(platform) {
	return path.resolve(__dirname, '../bin/bluetooth', `${platform}-${arch()}`);
}

function outFile(platform) {
	return path.join(outDir(platform), HELPER_NAME[platform]);
}

/** System32 下随系统自带；不存在说明不是 Windows 10+ */
const METADATA_DIR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WinMetadata');
/** 完整的合并元数据，只在装了 Windows SDK 的开发机上有 */
const KITS_UNION_DIR = 'C:\\Program Files (x86)\\Windows Kits\\10\\UnionMetadata';

function exists(p) {
	try {
		return fs.existsSync(p);
	} catch {
		return false;
	}
}

/** csc 的候选路径（优先 64 位 Framework，精简系统上 PATH 里通常没有它） */
function compilerPath() {
	const root = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET');
	return [
		path.join(root, 'Framework64', 'v4.0.30319', 'csc.exe'),
		path.join(root, 'Framework', 'v4.0.30319', 'csc.exe')
	].find(exists);
}

/**
 * WinRT 元数据引用。
 *
 * 开发机装了 Windows SDK 时优先用 UnionMetadata 下的合并 Windows.winmd（一个文件覆盖全部命名空间）；
 * 否则用系统自带的 WinMetadata 分片（Win10/11 都有）。
 */
function winMetadataRefs() {
	if (exists(KITS_UNION_DIR)) {
		const versions = fs
			.readdirSync(KITS_UNION_DIR)
			.filter((name) => /^\d+\.\d+\.\d+\.\d+$/.test(name))
			.sort((a, b) => {
				const pa = a.split('.').map(Number);
				const pb = b.split('.').map(Number);
				for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i];
				return 0;
			});

		for (const version of versions) {
			const candidate = path.join(KITS_UNION_DIR, version, 'Windows.winmd');
			if (exists(candidate)) return [candidate];
		}
	}

	const shards = ['Windows.Foundation.winmd', 'Windows.Storage.winmd', 'Windows.Devices.winmd', 'Windows.Security.winmd']
		.map((name) => path.join(METADATA_DIR, name))
		.filter(exists);

	return shards.length === 4 ? shards : [];
}

/**
 * 托管侧 facade。
 *
 * 引用 .winmd 会让 csc 进入 WinRT 元数据模式，此时「类型定义在哪个契约程序集」全部落到
 * facade 上，必须显式加 System.Runtime（否则报 CS0012：System.Attribute 未定义）；
 * AsBuffer 扩展方法与 IBuffer 映射则在 System.Runtime.WindowsRuntime 里。
 */
function facadeRefs() {
	const root = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET');
	const candidates = ['Framework64', 'Framework'];
	const names = ['System.Runtime.dll', 'System.Runtime.WindowsRuntime.dll', 'System.Runtime.InteropServices.WindowsRuntime.dll'];
	const found = [];

	for (const name of names) {
		for (const dir of candidates) {
			const candidate = path.join(root, dir, 'v4.0.30319', name);
			if (exists(candidate)) {
				found.push(candidate);
				break;
			}
		}
	}

	return found;
}

function compileWindows() {
	const target = outFile('win');

	if (!exists(SOURCE_WIN)) {
		console.error(`[ble-helper] 找不到源码：${SOURCE_WIN}`);
		return false;
	}

	if (exists(target) && !process.argv.includes('--force')) {
		console.log(`[ble-helper] 已存在，跳过：${target}（--force 可强制重编）`);
		return true;
	}

	const csc = compilerPath();
	if (!csc) {
		console.error('[ble-helper] 找不到 csc.exe（需要 .NET Framework 4.x）。跳过，运行时将回退 PowerShell 编译。');
		return false;
	}

	const metadata = winMetadataRefs();
	if (metadata.length === 0) {
		console.error(
			`[ble-helper] 找不到 WinRT 元数据（${METADATA_DIR} 或 ${KITS_UNION_DIR}）。跳过，运行时将回退 PowerShell 编译。`
		);
		return false;
	}

	const refs = [...metadata, ...facadeRefs()];

	fs.mkdirSync(outDir('win'), { recursive: true });

	const args = [
		'/nologo',
		'/target:exe',
		'/platform:anycpu',
		'/optimize+',
		// 源码里的注释有中文，不加 codepage 时 csc 会按 ANSI 解析
		'/codepage:65001',
		`/out:${target}`,
		...refs.map((ref) => `/reference:${ref}`),
		SOURCE_WIN
	];

	try {
		execFileSync(csc, args, { stdio: 'inherit' });
	} catch (error) {
		console.error('[ble-helper] 编译失败，运行时将回退 PowerShell 编译：', error.message);
		return false;
	}

	const size = fs.statSync(target).size;
	console.log(`[ble-helper] 编译完成：${target}（${size} 字节）`);
	return true;
}

/**
 * swiftc 的目标三元组。
 *
 * CI 上没有 Intel runner，mac-x64 的包是在 arm64 机器上交叉编译的（见
 * .github/workflows/desktop-build.yml 的矩阵注释），swiftc 不指定 -target
 * 就只会产出宿主架构（arm64）的二进制 —— 装进 x64 dmg 后在 Intel Mac 上直接跑不起来。
 * macOS 11 是 Electron 35 的下限。
 */
function macTarget(archName) {
	const cpu = archName === 'arm64' ? 'arm64' : 'x86_64';
	return `${cpu}-apple-macos11.0`;
}

function compileMac() {
	const target = outFile('mac');

	if (!exists(SOURCE_MAC)) {
		console.error(`[ble-helper] 找不到源码：${SOURCE_MAC}`);
		return false;
	}

	if (exists(target) && !process.argv.includes('--force')) {
		console.log(`[ble-helper] 已存在，跳过：${target}（--force 可强制重编）`);
		return true;
	}

	fs.mkdirSync(outDir('mac'), { recursive: true });

	try {
		execFileSync(
			'xcrun',
			[
				'swiftc',
				'-O',
				'-target',
				macTarget(arch()),
				'-o',
				target,
				SOURCE_MAC,
				// CoreLocation 是 iBeacon 通道（CLBeaconRegion.peripheralData）要用的
				'-framework',
				'CoreBluetooth',
				'-framework',
				'CoreLocation',
				'-framework',
				'Foundation'
			],
			{ stdio: 'inherit' }
		);
	} catch (error) {
		// macOS 没有 Windows 那样的 PowerShell 回退：缺 hhble-mac 时面板会直接显示「缺少广播辅助程序」
		console.error('[ble-helper] swiftc 编译失败（需要 Xcode Command Line Tools）：', error.message);
		return false;
	}

	console.log(`[ble-helper] 编译完成：${target}（${macTarget(arch())}）`);
	return true;
}

function compile() {
	const platform = targetPlatform();

	if (platform === 'win') return compileWindows();
	if (platform === 'mac') return compileMac();

	console.log(`[ble-helper] ${platform} 平台不需要辅助程序（Linux 走 D-Bus），跳过`);
	return false;
}

if (require.main === module) {
	compile();
	// 不阻断打包流程：Windows 还有 PowerShell 兜底
	process.exit(0);
}

module.exports = { compile, outFile, outDir, SOURCE_WIN, SOURCE_MAC, winMetadataRefs, compilerPath };
