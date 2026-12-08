/**
 * Linux 后端：通过 D-Bus 向 BlueZ 注册 `org.bluez.LEAdvertisement1`。
 *
 * 这是 BlueZ 官方支持的应用层广播方式（bluetoothctl 也是走它），
 * 不需要 root、不需要驱动，但受两个环境条件限制：
 * 1. BlueZ ≥ 5.50（有 LEAdvertisingManager1）；
 * 2. D-Bus 策略允许当前用户调用 org.bluez —— 部分发行版要求用户加入 bluetooth 组。
 *
 * 该后端没有在真实 Linux 机器上验证过，面板里标注为「实验性」。
 */

import type { BleAdvertConfig, BleCapabilities, BleDriver, BlePreviewResult } from '../types';
import type { BleStateListener } from './win';

export const LINUX_CAPABILITIES: BleCapabilities = {
	platform: 'linux',
	backend: 'bluez-dbus',
	supported: true,
	maxBytes: 31,
	extended: false,
	extendedMaxBytes: 31,
	localName: true,
	note: '实验性：需要 BlueZ ≥ 5.50，且当前用户有权限注册广播（部分发行版需加入 bluetooth 组）。'
};

/** 广播对象在总线上的路径 */
const ADVERT_PATH = '/cn/honghutech/honghueasystudy/advertisement0';

/** BlueZ 的服务名字与接口名 */
const BLUEZ_NAME = 'org.bluez';
const ADVERTISING_MANAGER = 'org.bluez.LEAdvertisingManager1';

const BASE_UUID_SUFFIX = '-0000-1000-8000-00805f9b34fb';

interface LinuxAdapter {
	path: string;
	manager: any;
}

/**
 * 把 AD 段映射成 BlueZ 的广播字段。
 *
 * BlueZ 的 LEAdvertisement1 只接受结构化字段（ManufacturerData / ServiceData / ServiceUUIDs / LocalName），
 * 不能像 Windows 那样塞任意类型的裸数据段，因此这里做一次搬运。
 */
function buildProperties(config: BleAdvertConfig, payload: BlePreviewResult, VariantCtor: any) {
	const manufacturerData: { [companyId: number]: any } = {};
	const serviceData: { [uuid: string]: any } = {};

	for (const section of payload.sections) {
		const bytes = Buffer.from(section.hex, 'hex');

		if (section.type === 'ff') {
			if (bytes.length < 3) throw new Error('厂商数据段至少需要 2 字节厂商 ID');
			const companyId = bytes.readUInt16LE(0);
			manufacturerData[companyId] = new VariantCtor('ay', bytes.subarray(2));
			continue;
		}

		if (section.type === '16') {
			if (bytes.length < 3) throw new Error('服务数据段至少需要 2 字节服务 UUID');
			const short = bytes.readUInt16LE(0);
			let hex = short.toString(16);
			while (hex.length < 4) hex = '0' + hex;
			serviceData[hex + BASE_UUID_SUFFIX] = new VariantCtor('ay', bytes.subarray(2));
			continue;
		}

		throw new Error(
			`Linux 只支持把厂商数据(0xFF)与服务数据(0x16)映射到 BlueZ 广播字段，暂不支持类型 ${section.type.toUpperCase()}`
		);
	}

	const localName = String(config.localName || '').trim();

	return { manufacturerData, serviceData, serviceUUIDs: payload.serviceUuids, localName };
}

export class LinuxDriver implements BleDriver {
	readonly backend = 'bluez-dbus';
	readonly capabilities = LINUX_CAPABILITIES;

	private bus: any = null;
	private adapter: LinuxAdapter | null = null;
	private exported = false;
	private detail = 'Stopped';
	private lastError: string | undefined;
	private readonly onState: BleStateListener;

	constructor(onState: BleStateListener) {
		this.onState = onState;
	}

	/** 懒加载：Windows/macOS 上不应因为这条 require 影响启动 */
	private loadDbus(): any {
		try {
			// eslint-disable-next-line @typescript-eslint/no-var-requires
			return require('dbus-next');
		} catch (error) {
			throw new Error('缺少 dbus-next 依赖，无法在 Linux 上广播（请先执行 pnpm install）');
		}
	}

	private report(status: string, error?: string): void {
		this.detail = status;
		this.lastError = error;
		this.onState({ detail: status, error });
	}

	/** 找到提供 LEAdvertisingManager1 的适配器（通常是 /org/bluez/hci0） */
	private async findAdapter(dbus: any): Promise<LinuxAdapter> {
		const root = await this.bus.getProxyObject(BLUEZ_NAME, '/');
		const objectManager = root.getInterface('org.freedesktop.DBus.ObjectManager');
		const objects = await objectManager.GetManagedObjects();

		const paths = Object.keys(objects || {});
		for (const path of paths) {
			const interfaces = objects[path];
			const managerInfo = interfaces && interfaces[ADVERTISING_MANAGER];
			if (!managerInfo) continue;

			const adapterObject = await this.bus.getProxyObject(BLUEZ_NAME, path);
			return { path, manager: adapterObject.getInterface(ADVERTISING_MANAGER) };
		}

		throw new Error('没有找到支持广播的蓝牙适配器（BLEAdvertisingManager1 不可用，请确认蓝牙已开启且 BlueZ ≥ 5.50）');
	}

	/** 构造 BlueZ 需要的 LEAdvertisement1 对象（属性按需声明，空字段不注册） */
	private createInterface(dbus: any, properties: ReturnType<typeof buildProperties>): any {
		const InterfaceBase: any = dbus.interface.Interface;
		const ACCESS_READ = dbus.interface.ACCESS_READ;

		class Advertisement extends InterfaceBase {
			get Type(): string {
				return 'peripheral';
			}

			get ManufacturerData() {
				return properties.manufacturerData;
			}

			get ServiceData() {
				return properties.serviceData;
			}

			get ServiceUUIDs() {
				return properties.serviceUUIDs;
			}

			get LocalName() {
				return properties.localName;
			}
		}

		const members: any = { Type: { signature: 's', access: ACCESS_READ } };
		if (Object.keys(properties.manufacturerData).length > 0) {
			members.ManufacturerData = { signature: 'a{qv}', access: ACCESS_READ };
		}
		if (Object.keys(properties.serviceData).length > 0) {
			members.ServiceData = { signature: 'a{sv}', access: ACCESS_READ };
		}
		if (properties.serviceUUIDs.length > 0) {
			members.ServiceUUIDs = { signature: 'as', access: ACCESS_READ };
		}
		if (properties.localName) {
			members.LocalName = { signature: 's', access: ACCESS_READ };
		}

		(Advertisement as any).configureMembers({ properties: members });
		return new Advertisement();
	}

	async start(config: BleAdvertConfig, payload: BlePreviewResult): Promise<void> {
		const dbus = this.loadDbus();
		const properties = buildProperties(config, payload, dbus.Variant);

		await this.teardown();

		this.bus = dbus.systemBus();
		try {
			this.adapter = await this.findAdapter(dbus);
		} catch (error) {
			// 没有适配器时也要把总线连接关掉，否则每次重试都会漏一条连接
			await this.teardown();
			throw error;
		}

		const advertisement = this.createInterface(dbus, properties);
		this.bus.export(ADVERT_PATH, advertisement);
		this.exported = true;

		try {
			await this.adapter.manager.RegisterAdvertisement(ADVERT_PATH, {});
		} catch (error) {
			await this.teardown();
			throw new Error(this.explain(error));
		}

		this.report('Started');
	}

	async stop(): Promise<void> {
		await this.teardown();
		this.report('Stopped');
	}

	async poll(): Promise<void> {
		// BlueZ 没有可轮询的状态属性，注册成功即视为在广播
		this.onState({ detail: this.detail, error: this.lastError });
	}

	dispose(): void {
		// 退出钩子里不能等异步，尽力而为
		try {
			if (this.adapter) this.adapter.manager.UnregisterAdvertisement(ADVERT_PATH).catch(() => undefined);
			if (this.bus) this.bus.disconnect();
		} catch {
			// 总线上已经断开
		}
		this.bus = null;
		this.adapter = null;
		this.exported = false;
	}

	private async teardown(): Promise<void> {
		const adapter = this.adapter;
		const bus = this.bus;

		this.adapter = null;
		this.bus = null;

		if (adapter) {
			try {
				await adapter.manager.UnregisterAdvertisement(ADVERT_PATH);
			} catch {
				// 没注册成功或已经注销
			}
		}

		if (bus) {
			try {
				if (this.exported) bus.unexport(ADVERT_PATH);
			} catch {
				// 对象已不在总线上
			}
			try {
				bus.disconnect();
			} catch {
				// 连接已断开
			}
		}

		this.exported = false;
	}

	/** 把 D-Bus 的权限/状态错误翻译成可执行的提示 */
	private explain(error: any): string {
		const text = String((error && (error.text || error.message)) || error);

		if (/AccessDenied|not allowed|Access Denied/i.test(text)) {
			return 'BlueZ 拒绝注册广播：当前用户没有权限。可尝试把用户加入 bluetooth 组（sudo usermod -aG bluetooth $USER）后重新登录';
		}
		if (/AlreadyExists|InProgress/i.test(text)) {
			return '已有程序占用蓝牙广播，请先停止其它广播工具';
		}
		if (/NotReady|PoweredOff|not powered/i.test(text)) {
			return '蓝牙适配器未开启，请先在系统设置里打开蓝牙';
		}
		if (/NotSupported/i.test(text)) {
			return '当前适配器或 BlueZ 版本不支持 BLE 广播（需要 BlueZ ≥ 5.50 且适配器支持 peripheral 角色）';
		}
		return text || 'BlueZ 注册广播失败';
	}
}

export function createLinuxDriver(onState: BleStateListener): BleDriver {
	return new LinuxDriver(onState);
}
