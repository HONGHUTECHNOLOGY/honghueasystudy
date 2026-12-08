// HhBle (macOS) - CoreBluetooth 广播辅助程序。
//
// 与 Windows 版共用同一套行协议：
//   START;N=<base64 local name>;E=<0|1>;S=<type>:<hex>|<...>;U=<guid>|<...>
//   STOP / STATE / QUIT
// stdout 每行一个 JSON。
//
// 构建：xcrun swiftc -O -o hhble-mac HhBle.swift \
//         -framework CoreBluetooth -framework CoreLocation -framework Foundation
//
// 两条发射通道：
// 1) iBeacon：CBPeripheralManager.startAdvertising 只接受设备名与服务 UUID，
//    塞不进 0x004C 的厂商数据。官方留的口子是 CLBeaconRegion 的
//    peripheralData(withMeasuredPower:) —— 它返回的字典可以直接交给 startAdvertising，
//    BeaconEmitter 就是这么发的。所以这里按厂商数据段识别 iBeacon 布局后改走这条路。
// 2) 其它格式（Eddystone 等）：仍然尽力塞厂商数据/服务数据，但 CoreBluetooth
//    对这两个 key 的支持并不保证，可能被系统忽略。
//
// 线程模型：主线程被 readLine() 占住，所以 CBPeripheralManager 必须挂在自有队列上，
// 否则代理回调（包括 state 变更）永远不会被投递，广播根本发不出去。

import Foundation
import CoreBluetooth
import CoreLocation
import Dispatch

/// 从 iBeacon 厂商数据段里解出来的字段
struct IBeaconPayload {
	let uuid: UUID
	let major: UInt16
	let minor: UInt16
	/// 1 米处的参考 RSSI（iBeacon 的 measured power）
	let power: Int8

	/// 标准 iBeacon 布局（25 字节）：
	/// 4C 00 | 02 15 | uuid(16) | major(2, 大端) | minor(2, 大端) | power(1)
	static func parse(_ data: Data) -> IBeaconPayload? {
		guard data.count == 25 else { return nil }
		let bytes = [UInt8](data)
		guard bytes[0] == 0x4C, bytes[1] == 0x00, bytes[2] == 0x02, bytes[3] == 0x15 else { return nil }

		var hex = ""
		hex.reserveCapacity(32)
		for byte in bytes[4..<20] {
			hex += String(format: "%02X", byte)
		}

		// 直接拼成 UUID 字符串，避开 NSUUID(uuidBytes:) 的指针操作
		let formatted = "\(hex.prefix(8))-\(hex.dropFirst(8).prefix(4))-\(hex.dropFirst(12).prefix(4))-\(hex.dropFirst(16).prefix(4))-\(hex.dropFirst(20))"
		guard let uuid = UUID(uuidString: formatted) else { return nil }

		let major = UInt16(bytes[20]) << 8 | UInt16(bytes[21])
		let minor = UInt16(bytes[22]) << 8 | UInt16(bytes[23])
		let power = Int8(bitPattern: bytes[24])

		return IBeaconPayload(uuid: uuid, major: major, minor: minor, power: power)
	}
}

/// stdout 会被多个队列写，统一加锁，避免两行 JSON 交错
let writeLock = NSLock()

func emit(_ object: [String: Any]) {
	guard let data = try? JSONSerialization.data(withJSONObject: object, options: []),
		let text = String(data: data, encoding: .utf8) else { return }

	writeLock.lock()
	defer { writeLock.unlock() }
	print(text)
	fflush(stdout)
}

func emitError(_ message: String) {
	emit(["event": "error", "message": message])
}

func emitStatus(_ status: String, _ error: String? = nil) {
	var payload: [String: Any] = ["event": "status", "status": status]
	payload["error"] = error as Any?
	emit(payload)
}

func hexToData(_ hex: String) -> Data? {
	let clean = hex.lowercased().filter { $0.isHexDigit }
	if clean.count % 2 != 0 { return nil }

	var data = Data(capacity: clean.count / 2)
	var index = clean.startIndex
	while index < clean.endIndex {
		let next = clean.index(index, offsetBy: 2)
		guard let byte = UInt8(clean[index..<next], radix: 16) else { return nil }
		data.append(byte)
		index = next
	}
	return data
}

final class Advertiser: NSObject, CBPeripheralManagerDelegate {
	/// 独占串行队列：所有状态读写都在这里，代理回调也回投到这里
	private let queue = DispatchQueue(label: "cn.honghutech.honghueasystudy.ble")
	private var manager: CBPeripheralManager!
	private var advertising = false
	private var lastError: String?
	/// iBeacon 通道要一直持有 region，否则广播数据可能被系统回收
	private var beaconRegion: CLBeaconRegion?
	/// 蓝牙还没就绪时收到的 START，等 poweredOn 之后重放
	private var pendingPayload: String?

	override init() {
		super.init()
		manager = CBPeripheralManager(delegate: self, queue: queue, options: nil)
		emit(["event": "ready"])
	}

	// MARK: - 对外命令

	func start(payload: String) {
		queue.sync { self.beginAdvertising(payload: payload) }
	}

	func stop() {
		queue.sync {
			self.pendingPayload = nil
			self.teardown()
			emitStatus("Stopped")
		}
	}

	func currentStatus() {
		queue.sync {
			guard self.manager.state == .poweredOn else {
				emitStatus("Stopped")
				return
			}
			emitStatus(self.advertising ? "Started" : "Stopped", self.lastError)
		}
	}

	// MARK: - CBPeripheralManagerDelegate（回调本身就在 queue 上）

	func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
		switch peripheral.state {
		case .poweredOn:
			if let pending = pendingPayload {
				pendingPayload = nil
				beginAdvertising(payload: pending)
			} else {
				emitStatus(advertising ? "Started" : "Stopped")
			}
		case .poweredOff:
			advertising = false
			beaconRegion = nil
			emitStatus("Aborted", "蓝牙未开启")
		case .unauthorized:
			advertising = false
			emitStatus("Aborted", "应用没有蓝牙权限（需在系统设置里允许）")
		case .unsupported:
			advertising = false
			emitStatus("Aborted", "本机不支持 BLE 外设模式")
		default:
			// unknown / resetting：还没就绪，等下一次回调
			break
		}
	}

	func peripheralManagerDidStartAdvertising(_ peripheral: CBPeripheralManager, error: Error?) {
		if let error = error {
			lastError = error.localizedDescription
			advertising = false
			emitStatus("Aborted", lastError)
			return
		}
		lastError = nil
		emitStatus("Started")
	}

	// MARK: - 内部实现

	private func beginAdvertising(payload: String) {
		switch manager.state {
		case .poweredOn:
			break
		case .poweredOff:
			emitStatus("Aborted", "蓝牙未开启")
			return
		case .unauthorized:
			emitStatus("Aborted", "应用没有蓝牙权限（需在系统设置里允许）")
			return
		case .unsupported:
			emitStatus("Aborted", "本机不支持 BLE 外设模式")
			return
		default:
			// 进程刚起来时 state 还是 unknown：先记下来，等工作就绪再重放
			pendingPayload = payload
			emitStatus("Waiting")
			return
		}

		pendingPayload = nil

		var localName: String?
		var serviceUuids: [CBUUID] = []
		var serviceData: [CBUUID: Data] = [:]
		var manufacturerData: Data?

		for token in payload.split(separator: ";") {
			let text = String(token)
			if text.hasPrefix("N=") {
				let encoded = String(text.dropFirst(2))
				if let raw = Data(base64Encoded: encoded) {
					localName = String(data: raw, encoding: .utf8)
				}
				continue
			}
			if text.hasPrefix("U=") {
				for value in String(text.dropFirst(2)).split(separator: "|") {
					serviceUuids.append(CBUUID(string: String(value)))
				}
				continue
			}
			if text.hasPrefix("S=") {
				for value in String(text.dropFirst(2)).split(separator: "|") {
					let parts = value.split(separator: ":", maxSplits: 1)
					guard parts.count == 2, let data = hexToData(String(parts[1])) else {
						emitError("数据段格式不正确：\(value)")
						return
					}

					switch String(parts[0]).lowercased() {
					case "ff":
						if manufacturerData != nil {
							emitError("CoreBluetooth 一次只能广播一份厂商数据")
							return
						}
						manufacturerData = data
					case "16":
						guard data.count > 2 else {
							emitError("服务数据段至少需要 2 字节 UUID")
							return
						}
						// AD 里的 16 位 UUID 是小端，转成标准 CBUUID 字符串要反过来
						let uuid = String(format: "%02X%02X", data[1], data[0])
						serviceData[CBUUID(string: uuid)] = data.subdata(in: 2..<data.count)
					default:
						emitError("macOS 只支持厂商数据(0xFF)与服务数据(0x16)")
						return
					}
				}
			}
		}

		// iBeacon 走专用通道：它的广播数据是 0x004C 厂商数据，
		// 用普通 advertisement 字典塞进去会被系统忽略。
		if let manufacturer = manufacturerData, let beacon = IBeaconPayload.parse(manufacturer) {
			startBeacon(beacon)
			return
		}

		var advertisement: [String: Any] = [:]
		if let name = localName, !name.isEmpty {
			advertisement[CBAdvertisementDataLocalNameKey] = name
		}
		if let manufacturer = manufacturerData {
			advertisement[CBAdvertisementDataManufacturerDataKey] = manufacturer
		}
		if !serviceUuids.isEmpty {
			advertisement[CBAdvertisementDataServiceUUIDsKey] = serviceUuids
		}
		if !serviceData.isEmpty {
			advertisement[CBAdvertisementDataServiceDataKey] = serviceData
		}

		if advertisement.isEmpty {
			emitError("广播负载为空")
			return
		}

		advertising = true
		beaconRegion = nil
		manager.stopAdvertising()
		manager.startAdvertising(advertisement)
	}

	/// iBeacon：CLBeaconRegion 生成广播数据，再把字典交给 startAdvertising。
	///
	/// 这条通道是 Apple 给「Mac/iPhone 当信标」留的公开入口，
	/// peripheralData 的字典里已经包含 0x004C + 02 15 + uuid/major/minor/power，
	/// 不需要（也不能）再往里加设备名或服务 UUID。
	private func startBeacon(_ payload: IBeaconPayload) {
		let region = CLBeaconRegion(
			proximityUUID: payload.uuid,
			major: payload.major,
			minor: payload.minor,
			identifier: "cn.honghutech.honghueasystudy"
		)

		let data = region.peripheralData(withMeasuredPower: NSNumber(value: payload.power))
		guard let advertisement = data as? [String: Any] else {
			emitError("无法构造 iBeacon 广播数据")
			return
		}

		beaconRegion = region
		advertising = true
		manager.stopAdvertising()
		manager.startAdvertising(advertisement)
	}

	private func teardown() {
		advertising = false
		lastError = nil
		beaconRegion = nil
		manager.stopAdvertising()
	}
}

let advertiser = Advertiser()

while let line = readLine() {
	let command = line.trimmingCharacters(in: .whitespacesAndNewlines)
	if command.isEmpty { continue }

	if command == "QUIT" { break }
	if command == "STOP" {
		advertiser.stop()
		continue
	}
	if command == "STATE" {
		advertiser.currentStatus()
		continue
	}
	if command.hasPrefix("START;") {
		advertiser.start(payload: String(command.dropFirst(6)))
		continue
	}

	emitError("未知命令：\(command)")
}

advertiser.stop()
exit(0)
