# 创建桌面快捷方式：MindDock.lnk → wscript launch.vbs → node scripts/launch.mjs
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File scripts\make-shortcut.ps1 [-DesktopDir <目录>] [-Name <快捷方式名>]
#
# 说明：创建快捷方式的系统组件（IShellLink）只接受系统区域编码内的字符。本机区域编码是 1252（西欧），
#       项目路径里的中文会被写成 "??"，快捷方式因此指向不存在的路径。所以这里分两步：
#       1) 把 launch.vbs 的真实路径登记到用户环境变量 MINDDOCK_LAUNCHER（环境变量值可以保存任意字符）
#       2) 快捷方式只指向一个纯英文路径下的中转脚本（%LOCALAPPDATA%\MindDock\launch-door.vbs），
#          由它读取环境变量后再调用项目里真正的启动脚本
#       快捷方式名称同理默认用纯英文；系统区域设为中文时可用 -Name "MindDock 知坞"。
param(
    [string]$DesktopDir = '',
    [string]$Name = 'MindDock'
)
$ErrorActionPreference = 'Stop'
$app = Split-Path -Parent $PSScriptRoot
if (-not $DesktopDir) { $DesktopDir = [Environment]::GetFolderPath('Desktop') }
$lnkPath = Join-Path $DesktopDir ($Name + '.lnk')
$launcher = Join-Path $app 'scripts\launch.vbs'

# 1) 真实路径写入用户环境变量（对之后新启动的进程生效）
[Environment]::SetEnvironmentVariable('MINDDOCK_LAUNCHER', $launcher, 'User')
Write-Output ("env MINDDOCK_LAUNCHER = " + [Environment]::GetEnvironmentVariable('MINDDOCK_LAUNCHER', 'User'))

# 2) 中转脚本和图标复制到纯英文路径
$doorDir = Join-Path $env:LOCALAPPDATA 'MindDock'
New-Item -ItemType Directory -Force -Path $doorDir | Out-Null
$doorCopy = Join-Path $doorDir 'launch-door.vbs'
Copy-Item -LiteralPath (Join-Path $app 'scripts\launch-door.vbs') -Destination $doorCopy -Force
Copy-Item -LiteralPath (Join-Path $app 'build\icons\icon.ico') -Destination (Join-Path $doorDir 'icon.ico') -Force
Write-Output ("door script           = " + $doorCopy)

$sh = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut($lnkPath)
$lnk.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
$lnk.Arguments = '//B //Nologo "' + $doorCopy + '"'
$lnk.WorkingDirectory = $doorDir
$lnk.IconLocation = (Join-Path $doorDir 'icon.ico') + ',0'
$lnk.Description = 'Open MindDock (build if needed, always run the latest code)'
$lnk.Save()

$check = $sh.CreateShortcut($lnkPath)
Write-Output ("shortcut             : " + $lnkPath)
Write-Output ("target               : " + $check.TargetPath)
Write-Output ("arguments            : " + $check.Arguments)
Write-Output ("icon                 : " + $check.IconLocation)
Write-Output ("target exists        : " + (Test-Path -LiteralPath $check.TargetPath))
$doorArg = $check.Arguments -replace '^//B //Nologo "|"$', ''
Write-Output ("door exists          : " + (Test-Path -LiteralPath $doorArg))
Write-Output ("icon exists          : " + (Test-Path -LiteralPath (($check.IconLocation -replace ',\d+$', ''))))
