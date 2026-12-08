// HhBle - resident BLE advertisement helper for Windows.
//
// Why this exists: the WinRT publisher is the only driverless way to emit a real
// BLE advertisement on Windows, but PowerShell 5.1 cannot touch
// BluetoothLEAdvertisement.DataSections (the IVector projection arrives as
// System.__ComObject and Add() is unavailable). A tiny managed helper solves it.
//
// Protocol (line based, one command per stdin line, one JSON per stdout line):
//   START;N=<base64 utf8 local name>;E=<0|1 use extended advertisement>;S=FF:4C000215...|16:FEAA...
//   STOP
//   STATE
//   QUIT
//
// stdout:
//   {"event":"ready"}
//   {"event":"status","status":"Started","error":null}
//   {"event":"error","message":"..."}

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Runtime.InteropServices.WindowsRuntime;
using Windows.Devices.Bluetooth;
using Windows.Devices.Bluetooth.Advertisement;
using Windows.Foundation;

namespace HhBle
{
	public static class Program
	{
		private static readonly object WriteLock = new object();
		private static BluetoothLEAdvertisementPublisher _publisher;

		public static int Main(string[] args)
		{
			try
			{
				Console.OutputEncoding = new UTF8Encoding(false);
			}
			catch
			{
				// Non fatal: the parent reads raw bytes and only expects ASCII JSON.
			}

			Emit("{\"event\":\"ready\"}");

			string line;
			while ((line = Console.ReadLine()) != null)
			{
				line = line.Trim();
				if (line.Length == 0) continue;

				if (line == "QUIT") break;

				try
				{
					if (line == "STOP")
					{
						DoStop();
					}
					else if (line == "STATE")
					{
						EmitStatus(null);
					}
					else if (line.StartsWith("START;", StringComparison.Ordinal))
					{
						DoStart(line.Substring(6));
					}
					else
					{
						EmitError("unknown command: " + line);
					}
				}
				catch (Exception ex)
				{
					EmitError(ex.GetType().Name + ": " + ex.Message);
				}
			}

			DoStop();
			return 0;
		}

		private static void DoStart(string payload)
		{
			DoStop();

			string localName = null;
			bool extended = false;
			BluetoothLEAdvertisementFlags? flags = null;
			var sections = new List<KeyValuePair<byte, byte[]>>();
			var uuids = new List<Guid>();

			foreach (var part in payload.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
			{
				if (part.StartsWith("N=", StringComparison.Ordinal))
				{
					var encoded = part.Substring(2);
					if (encoded.Length > 0)
					{
						localName = Encoding.UTF8.GetString(Convert.FromBase64String(encoded));
					}
				}
				else if (part.StartsWith("E=", StringComparison.Ordinal))
				{
					extended = part.Substring(2) == "1";
				}
				else if (part.StartsWith("F=", StringComparison.Ordinal))
				{
					flags = (BluetoothLEAdvertisementFlags)Convert.ToByte(part.Substring(2), 16);
				}
				else if (part.StartsWith("U=", StringComparison.Ordinal))
				{
					foreach (var uuid in part.Substring(2).Split(new[] { '|' }, StringSplitOptions.RemoveEmptyEntries))
					{
						uuids.Add(new Guid(uuid));
					}
				}
				else if (part.StartsWith("S=", StringComparison.Ordinal))
				{
					foreach (var segment in part.Substring(2).Split(new[] { '|' }, StringSplitOptions.RemoveEmptyEntries))
					{
						var index = segment.IndexOf(':');
						if (index <= 0) throw new FormatException("bad section: " + segment);

						var dataType = ParseHex(segment.Substring(0, index));
						if (dataType.Length != 1) throw new FormatException("section data type must be exactly one byte");

						sections.Add(new KeyValuePair<byte, byte[]>(dataType[0], ParseHex(segment.Substring(index + 1))));
					}
				}
				else
				{
					throw new FormatException("bad token: " + part);
				}
			}

			var publisher = new BluetoothLEAdvertisementPublisher();

			if (extended)
			{
				// Older builds (pre 1809) reject this property; only fail when it was requested.
				try { publisher.UseExtendedAdvertisement = true; }
				catch (Exception ex) { throw new NotSupportedException("extended advertisement not supported: " + ex.Message); }
			}

			// WinRT 事件在桌面投影下既不能 += 也不能显式调用 add_/remove_（CS1545/CS0571），
			// 因此状态改为由父进程轮询 STATE 查询，这里只读同步属性 Status。
			var advertisement = publisher.Advertisement;

			if (flags.HasValue)
			{
				try { advertisement.Flags = flags.Value; }
				catch (Exception ex) { throw new Exception("set Flags: " + ex.Message); }
			}

			if (!string.IsNullOrEmpty(localName))
			{
				try { advertisement.LocalName = localName; }
				catch (Exception ex) { throw new Exception("set LocalName: " + ex.Message); }
			}

			foreach (var uuid in uuids)
			{
				try { advertisement.ServiceUuids.Add(uuid); }
				catch (Exception ex) { throw new Exception("add service uuid " + uuid + ": " + ex.Message); }
			}

			foreach (var section in sections)
			{
				try
				{
					advertisement.DataSections.Add(
						new BluetoothLEAdvertisementDataSection(section.Key, section.Value.AsBuffer()));
				}
				catch (Exception ex) { throw new Exception("add section " + section.Key + ": " + ex.Message); }
			}

			try { publisher.Start(); }
			catch (Exception ex) { throw new Exception("start: " + ex.Message); }
			_publisher = publisher;
			EmitStatus(null);
		}

		private static void DoStop()
		{
			var publisher = _publisher;
			_publisher = null;
			if (publisher == null) return;

			try { publisher.Stop(); }
			catch (Exception ex) { EmitError("stop failed: " + ex.Message); }
			EmitStatus(null);
		}

		private static void EmitStatus(string error)
		{
			EmitStatus(null, error);
		}

		private static void EmitStatus(BluetoothLEAdvertisementPublisherStatus? status, string error)
		{
			var current = status.HasValue
				? status.Value
				: (_publisher != null ? _publisher.Status : BluetoothLEAdvertisementPublisherStatus.Stopped);

			Emit("{\"event\":\"status\",\"status\":\"" + current + "\",\"error\":" + JsonString(error) + "}");
		}

		private static byte[] ParseHex(string hex)
		{
			if (hex.Length % 2 != 0) throw new FormatException("hex string has odd length");
			var bytes = new byte[hex.Length / 2];
			for (var i = 0; i < bytes.Length; i++)
			{
				bytes[i] = byte.Parse(hex.Substring(i * 2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
			}
			return bytes;
		}

		private static void EmitError(string message)
		{
			Emit("{\"event\":\"error\",\"message\":" + JsonString(message) + "}");
		}

		private static string JsonString(string value)
		{
			if (value == null) return "null";

			var builder = new StringBuilder(value.Length + 8);
			builder.Append('"');
			foreach (var ch in value)
			{
				switch (ch)
				{
					case '"': builder.Append("\\\""); break;
					case '\\': builder.Append("\\\\"); break;
					case '\n': builder.Append("\\n"); break;
					case '\r': builder.Append("\\r"); break;
					case '\t': builder.Append("\\t"); break;
					default:
						if (ch < ' ') builder.Append("\\u").Append(((int)ch).ToString("x4"));
						else builder.Append(ch);
						break;
				}
			}
			builder.Append('"');
			return builder.ToString();
		}

		private static void Emit(string json)
		{
			lock (WriteLock)
			{
				Console.Out.WriteLine(json);
				Console.Out.Flush();
			}
		}
	}
}
