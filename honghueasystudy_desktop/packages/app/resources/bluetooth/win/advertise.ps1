# HhBle 的 PowerShell 宿主（hhble.exe 缺失时的运行期回退）。
#
# 为什么需要它：发行版里由 scripts/ble-helper.js 预编译 hhble.exe；开发机或
# 打包异常时 exe 可能不存在，这时用 PowerShell 现场 Add-Type 编译同一份 HhBle.cs。
#
# 对父进程暴露的协议与 exe 完全一致：stdin 命令、stdout JSON 行。
# 唯一的差别是首次命令前会多花 1~2 秒编译。

$ErrorActionPreference = 'Stop'
try {
	[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {
	# 输出编码设置失败不影响协议（协议只要求 JSON 可解析）
}

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$source = Join-Path $here 'HhBle.cs'
if (-not (Test-Path -LiteralPath $source)) {
	[Console]::Out.WriteLine('{"event":"error","message":"找不到 HhBle.cs"}')
	exit 1
}

$framework = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319'
if (-not (Test-Path -LiteralPath $framework)) {
	$framework = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319'
}

# 引用 .winmd 会让 csc 进入 WinRT 元数据模式，System.Runtime 等 facade 必须显式给出
$refs = @()
foreach ($name in @('System.Runtime.dll', 'System.Runtime.WindowsRuntime.dll', 'System.Runtime.InteropServices.WindowsRuntime.dll')) {
	$candidate = Join-Path $framework $name
	if (Test-Path -LiteralPath $candidate) { $refs += $candidate }
}

# 元数据：装了 Windows SDK 时用合并的 Windows.winmd，否则用系统自带的 WinMetadata 分片
$winmd = @()
$kits = 'C:\Program Files (x86)\Windows Kits\10\UnionMetadata'
if (Test-Path -LiteralPath $kits) {
	$latest = Get-ChildItem -LiteralPath $kits -Directory |
		Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
		Sort-Object { [version]$_.Name } -Descending |
		Select-Object -First 1

	if ($latest) {
		$candidate = Join-Path $latest.FullName 'Windows.winmd'
		if (Test-Path -LiteralPath $candidate) { $winmd += $candidate }
	}
}

if ($winmd.Count -eq 0) {
	$metadata = Join-Path $env:SystemRoot 'System32\WinMetadata'
	foreach ($name in @('Windows.Foundation.winmd', 'Windows.Storage.winmd', 'Windows.Devices.winmd', 'Windows.Security.winmd')) {
		$candidate = Join-Path $metadata $name
		if (Test-Path -LiteralPath $candidate) { $winmd += $candidate }
	}
}

if ($winmd.Count -eq 0) {
	[Console]::Out.WriteLine('{"event":"error","message":"找不到 WinRT 元数据（需要 Windows 10 及以上）"}')
	exit 1
}

try {
	$code = Get-Content -LiteralPath $source -Raw -Encoding UTF8
	Add-Type -TypeDefinition $code -ReferencedAssemblies ($refs + $winmd) -Language CSharp -ErrorAction Stop | Out-Null
} catch {
	$message = $_.Exception.Message -replace '\\', '\\\\' -replace '"', '\"' -replace "`r?`n", ' '
	[Console]::Out.WriteLine('{"event":"error","message":"编译 HhBle.cs 失败：' + $message + '"}')
	exit 1
}

# Main 内部自己跑 stdin 循环，这里是阻塞调用，直到 README 的 QUIT
[HhBle.Program]::Main(@())
exit 0
