#Requires -Version 7.4
<#
.SYNOPSIS
M6 离线升级验收，仅供授权的一次性 Windows x64 虚拟机普通本地账户。
.DESCRIPTION
禁止在开发机、日常账户或有用户资料的环境运行。先拍干净的虚拟机快照、断网，
由操作者独立核对虚拟机名、账户 SID、两个已批准安装包的版本与 SHA-256 以及
唯一候选的 40 位源码提交。不要从待验文件自行生成“期望摘要”。用 pwsh -NoProfile。
-AuthorizeInstallAndUninstall 表示本次明确授权安装旧版、原位升级并卸载本次候选。
只接受能生成 .smoke-backup.zip 和中文 MP4 的旧版。失败即停，不自动清理或重试。
将本机证据目录留在虚拟机内。报告含临时绝对路径，不要作为匿名反馈直接发送。
人工验证项若未做，不能据此认定完整升级验收通过。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$DisposableComputerName,
    [Parameter(Mandatory)][string]$DisposableAccountSid,
    [Parameter(Mandatory)][string]$OldInstaller,
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+(-[a-z]+\.\d+)?$')][string]$OldVersion,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$OldSha256,
    [Parameter(Mandatory)][string]$CandidateInstaller,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$CandidateSha256,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{40}$')][string]$CandidateCommit,
    [switch]$AuthorizeInstallAndUninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$CandidateVersion = '3.3.0-rc.1'
$manualChecks = @(
    '确认离线虚拟机快照、专用未使用账户、两个安装包及摘要来源。无法核实则停止。',
    '核对安装向导、快捷方式、关于页版本和源码提交。用隔离样例人工检查预览、声音、导出与归档恢复。',
    '数据库迁移可能改变字节。逐项比对旧作分集、镜头和素材引用，检查旧版原始副本可读。',
    '若安装登记不一致或进程超时，保留现场人工排查。不要强删文件、强退程序或自动回滚。',
    '异常中断、运行中覆盖、磁盘不足、其他历史版本和真实升级兼容性另行验证。'
)
$evidence = $null
$phase = 'preflight'

function Assert-LabAccount {
    if (!$AuthorizeInstallAndUninstall -or !$IsWindows -or
        [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64' -or
        [Environment]::MachineName -ine $DisposableComputerName) {
        throw '仅允许在明确授权的指定 Windows x64 隔离机执行。'
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if ($identity.User.Value -ne $DisposableAccountSid -or $DisposableAccountSid -notmatch '^S-1-5-21-.+' -or
        !$identity.Name.StartsWith([Environment]::MachineName + '\', [StringComparison]::OrdinalIgnoreCase) -or
        $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
        $identity.Groups.Value -contains 'S-1-5-32-544') {
        throw '仅允许匹配 SID 的专用普通本地账户，不使用管理员或域账户。'
    }
    $model = (Get-CimInstance -ClassName Win32_ComputerSystem).Model
    if ($model -notmatch 'Virtual Machine|VMware|VirtualBox|KVM|QEMU|Virtual Platform|Parallels') {
        throw '无法确认虚拟机环境。请人工核查，不在实体机执行。'
    }
    if (Get-NetAdapter | Where-Object Status -eq 'Up') { throw '请先断开隔离机的网络连接。' }
    if (Get-Process | Where-Object ProcessName -match '^((Uninstall )?AIVORA|aivora-studio)') {
        throw '存在 AIVORA 相关进程，不终止也不继续。'
    }
}

# Resolve ordinary local files only. Test each ancestor before descending.
function Assert-LocalPath([string]$Path) {
    if ($Path -notmatch '^[a-zA-Z]:\\' -or $Path.Substring(2).Contains(':') -or
        [IO.Path]::GetFullPath($Path) -ine $Path -or [IO.DriveInfo]::new($Path.Substring(0, 3)).DriveType -ne 'Fixed') {
        throw '仅接受本机固定盘规范绝对路径。'
    }
    $cursor = $Path.Substring(0, 3)
    foreach ($part in $Path.Substring(3).Split('\')) {
        $cursor = Join-Path $cursor $part
        $item = Get-Item -LiteralPath $cursor -Force
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.LinkType) {
            throw '路径含链接、硬链接或重解析点，须人工核查。'
        }
    }
}

function Get-VerifiedHash([string]$Path) {
    Assert-LocalPath $Path
    if (!(Test-Path -LiteralPath $Path -PathType Leaf) -or (Get-Item -LiteralPath $Path -Force).Length -le 0) {
        throw "缺少应有的非空文件 $Path"
    }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function Write-Evidence([string]$Name, $Value) {
    $file = Join-Path $evidence "$Name.json"
    $stream = [IO.File]::Open($file, 'CreateNew', 'Write', 'None')
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $Value -Depth 10))
        $stream.Write($bytes, 0, $bytes.Length)
    } finally { $stream.Dispose() }
}

# Same UUIDv5 namespace and application ID as electron-builder NsisTarget.
# Detect even a stale InstallLocation with a missing Add/Remove Programs entry.
function Get-InstallationKey {
    $ns = [Convert]::FromHexString('50e065bc313411e69bab38c9862bdaf3')
    $digest = [Security.Cryptography.SHA1]::HashData([byte[]]($ns + [Text.Encoding]::UTF8.GetBytes('com.aivora.studio')))
    $digest[6] = ($digest[6] -band 15) -bor 80
    $digest[8] = ($digest[8] -band 63) -bor 128
    return [guid]::ParseExact([Convert]::ToHexString([byte[]]$digest[0..15]), 'N').ToString()
}

function Get-Registration {
    foreach ($root in 'HKCU:\Software','HKCU:\Software\WOW6432Node','HKLM:\Software','HKLM:\Software\WOW6432Node') {
        $locationKey = Join-Path $root $appKey
        $arp = Join-Path $root 'Microsoft\Windows\CurrentVersion\Uninstall'
        $hits = @(
            if (Test-Path -LiteralPath $arp) {
                Get-ChildItem -LiteralPath $arp | Where-Object {
                    $_.PSChildName -eq $appKey -or $_.GetValue('DisplayName') -match 'AIVORA' -or
                    $_.GetValue('UninstallString') -match 'AIVORA'
                }
            }
        )
        if (!$hits.Count -and !(Test-Path -LiteralPath $locationKey)) { continue }
        if ($root -ne 'HKCU:\Software' -or $hits.Count -ne 1 -or $hits[0].PSChildName -ne $appKey -or
            !(Test-Path -LiteralPath $locationKey)) { throw '发现全机、旧版残留或无法唯一确认的安装登记。' }
        $location = Get-Item -LiteralPath $locationKey
        $dir = [string]$location.GetValue('InstallLocation')
        if ($dir -notin $possibleTargets -or
            $hits[0].GetValue('UninstallString') -ine ('"' + (Join-Path $dir 'Uninstall AIVORA Studio.exe') + '" /currentuser')) {
            throw '安装登记或卸载路径不是测试账户下唯一的 AIVORA Studio 当前用户安装。'
        }
        [pscustomobject]@{
            Dir = $dir
            Version = $hits[0].GetValue('DisplayVersion')
            RemovalHash = $location.GetValue('AivoraSelectiveRemovalV1')
        }
    }
}

function Assert-EmptyInstallation {
    if (@(Get-Registration).Count) { throw '已有安装，拒绝覆盖。' }
    # NSIS reads FOLDERID_UserProgramFiles before falling back to LocalAppData.
    foreach ($kind in 'User Shell Folders','Shell Folders') {
        $key = Join-Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer' $kind
        if (Test-Path -LiteralPath $key) {
            $mapped = (Get-Item -LiteralPath $key).GetValue('{5CD7AEE2-2219-4A67-B85D-6C9CE15660CB}')
            if ($mapped -and $mapped -ine (Join-Path $local 'Programs')) {
                throw '已重定向用户程序目录，需人工核对。'
            }
        }
    }
    foreach ($candidate in $possibleTargets) {
        if (Test-Path -LiteralPath $candidate) { throw '候选安装位置已存在，停止。' }
    }
}

# Inventory files AND directories. Abort on any new, removed, altered or linked item.
function Get-Inventory([string]$Root) {
    Assert-LocalPath $Root
    $result = [ordered]@{}
    foreach ($item in Get-ChildItem -LiteralPath $Root -Recurse -Force | Sort-Object FullName) {
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.LinkType) {
            throw '清单含链接，不能自动处理。'
        }
        $relative = [IO.Path]::GetRelativePath($Root, $item.FullName)
        $result[$relative] = if ($item.PSIsContainer) { 'directory' } else {
            (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash
        }
    }
    if (!$result.Count) { throw '预期的文件清单为空。' }
    return $result
}

function Assert-Inventory([string]$Root, $Expected) {
    $now = Get-Inventory $Root
    if ($Expected.Count -ne $now.Count) { throw '目录内容已变化，不执行下一步。' }
    foreach ($key in $Expected.Keys) {
        if ($now[$key] -ne $Expected[$key]) { throw "文件变化，停止并核实 $key" }
    }
}

function Get-InstalledBuild([string]$Version) {
    $entries = @(Get-Registration)
    if ($entries.Count -ne 1 -or $entries[0].Version -cne $Version) { throw '登记的版本或范围与预期不一致。' }
    $dir = $entries[0].Dir
    foreach ($other in $possibleTargets) {
        if ($other -ine $dir -and (Test-Path -LiteralPath $other)) { throw '存在第二安装目录。' }
    }
    $inventory = Get-Inventory $dir
    $build = [ordered]@{
        dir = $dir
        version = $Version
        executable = Get-VerifiedHash (Join-Path $dir 'AIVORA Studio.exe')
        uninstaller = Get-VerifiedHash (Join-Path $dir 'Uninstall AIVORA Studio.exe')
        asar = Get-VerifiedHash (Join-Path $dir 'resources\app.asar')
        files = $inventory
    }
    if ($Version -ceq $CandidateVersion) {
        if ($entries[0].RemovalHash -ine $build.uninstaller) { throw '当前卸载程序与候选版登记摘要不符。' }
        $metaFile = Join-Path $dir 'resources\RELEASE.json'
        $build['metadataSha256'] = Get-VerifiedHash $metaFile
        $meta = Get-Content -LiteralPath $metaFile -Raw -Encoding utf8 | ConvertFrom-Json
        if ($meta.version -cne $Version -or $meta.commit -ine $CandidateCommit -or
            $meta.channel -cne 'internal-rc' -or $meta.platform -cne 'win32' -or $meta.arch -cne 'x64') {
            throw 'RELEASE.json 身份与批准的唯一候选不一致。'
        }
    }
    return $build
}

function Assert-SameInstall($Expected) {
    Assert-LabAccount
    $current = Get-InstalledBuild $Expected.version
    if ($current.dir -ine $Expected.dir) { throw '本次安装的目标位置已变化。' }
    Assert-Inventory $Expected.dir $Expected.files
}

function Invoke-CheckedProcess([string]$Path, [string]$Hash, [string[]]$Options, [hashtable]$Overrides) {
    if ((Get-VerifiedHash $Path) -ne $Hash) { throw '即将启动的文件与已核实摘要不符。' }
    $params = @{
        FilePath = $Path
        WorkingDirectory = $evidence
        PassThru = $true
        WindowStyle = 'Hidden'
        Environment = $Overrides
    }
    if ($Options.Count) { $params.ArgumentList = $Options }
    $process = Start-Process @params
    if (!$process.WaitForExit(300000)) { throw '进程超时，未强退。请先检查虚拟机中的进程。' }
    if ($process.ExitCode -ne 0) { throw "进程退出码 $($process.ExitCode)，中止。" }
}

function Invoke-Smoke($Build, [string]$Name, [bool]$Existing) {
    $path = Join-Path $evidence "$Name.json"
    if (Test-Path -LiteralPath $path) { throw '报告文件已存在。' }
    $overrides = @{
        AIVORA_WORKSPACE_DIR = $workspace
        AIVORA_SMOKE_REPORT = $path
        AIVORA_SMOKE_VERIFY_EXISTING = $(if ($Existing) { '1' } else { $null })
    }
    Invoke-CheckedProcess (Join-Path $Build.dir 'AIVORA Studio.exe') $Build.executable @() $overrides
    $null = Get-VerifiedHash $path
    $report = Get-Content -LiteralPath $path -Raw -Encoding utf8 | ConvertFrom-Json
    if ($report.ok -isnot [bool] -or !$report.ok -or $report.version -cne $Build.version -or
        $report.sqliteEngine -cne 'node:sqlite' -or [IO.Path]::GetDirectoryName($report.projectDir) -ine $workspace) {
        throw '重开、报告版本、SQLite 引擎或样例作品位置错误。'
    }
    Assert-LocalPath $report.projectDir
    if ($Existing) {
        if ($report.mode -cne 'verify_existing_after_upgrade' -or $report.foundProjects -lt 1 -or
            $report.projectDir -ine $oldReport.projectDir) { throw '候选没有重开旧版同一作品。' }
    } elseif ($report.workspaceRoot -ine $workspace -or $report.archiveRoundtripOk -ne $true -or
        $report.ffmpegAvailable -ne $true -or $report.exportOk -ne $true -or
        $report.exportedPath -ine (Join-Path $report.projectDir 'exports\冒烟测试 成片.mp4')) {
        throw '旧版未生成可验证的中文路径作品、ZIP 和成片。'
    }
    return $report
}

function Save-ProtectionRecord([string]$Name) {
    $record = [ordered]@{
        database = Get-VerifiedHash (Join-Path $oldReport.projectDir 'project.db')
        archive = Get-VerifiedHash (Join-Path $workspace '.smoke-backup.zip')
        movie = Get-VerifiedHash $oldReport.exportedPath
    }
    Write-Evidence $Name $record
    return $record
}

try {
    Assert-LabAccount
    if ([semver]$OldVersion -ge [semver]$CandidateVersion -or $OldSha256 -eq $CandidateSha256 -or
        $OldInstaller -ieq $CandidateInstaller) { throw '旧版必须低于候选，且安装包与摘要均不同。' }
    $local = [Environment]::GetFolderPath('LocalApplicationData')
    $roaming = [Environment]::GetFolderPath('ApplicationData')
    $user = [Environment]::GetFolderPath('UserProfile')
    $documents = [Environment]::GetFolderPath('MyDocuments')
    $desktop = [Environment]::GetFolderPath('DesktopDirectory')
    $menu = [Environment]::GetFolderPath('Programs')
    foreach ($folder in $local,$roaming,$user,$documents,$desktop,$menu) { Assert-LocalPath $folder }
    if ($local -ine $env:LOCALAPPDATA -or $local -ine (Join-Path $user 'AppData\Local')) {
        throw '用户目录重定向，需要人工核实。'
    }
    $appKey = Get-InstallationKey
    $possibleTargets = @((Join-Path $local 'Programs\AIVORA Studio'), (Join-Path $local 'Programs\aivora-studio'))
    Assert-EmptyInstallation
    foreach ($folder in $local,$roaming,$documents,$desktop,$menu,$user) {
        if (Get-ChildItem -LiteralPath $folder -Force | Where-Object Name -match '^\.?aivora') {
            throw '账户内已有相关资料、快捷方式或目录。只允许全新账户。'
        }
    }
    foreach ($folder in (Join-Path $local 'Programs'),$env:ProgramFiles,([Environment]::GetFolderPath('ProgramFilesX86'))) {
        if (Test-Path -LiteralPath $folder) {
            Assert-LocalPath $folder
            if (Get-ChildItem -LiteralPath $folder -Force | Where-Object Name -match '^aivora') {
                throw '程序目录已有 AIVORA 痕迹。'
            }
        }
    }
    if (Get-ChildItem Env: | Where-Object Name -match '^(AIVORA_|ELECTRON_|NODE_OPTIONS$)') {
        throw '发现已有应用或运行时环境覆盖，请换用干净账户。'
    }
    if ((Get-VerifiedHash $OldInstaller) -ne $OldSha256 -or (Get-VerifiedHash $CandidateInstaller) -ne $CandidateSha256) {
        throw '两份安装包中至少一份摘要与独立提供的期望值不符。'
    }
    foreach ($installer in $OldInstaller,$CandidateInstaller) {
        $expected = if ($installer -ieq $OldInstaller) { $OldVersion } else { $CandidateVersion }
        $resource = [Diagnostics.FileVersionInfo]::GetVersionInfo($installer)
        if ([IO.Path]::GetExtension($installer) -ine '.exe' -or $resource.ProductName -cne 'AIVORA Studio' -or
            $resource.ProductVersion -cne $expected) { throw '离线安装包产品名或文件版本不匹配。' }
    }

    $evidence = (New-Item -ItemType Directory -Path (Join-Path $local ('M6-Upgrade-' + [guid]::NewGuid().ToString('N')))).FullName
    Write-Host "本机证据目录 $evidence"
    $workspace = (New-Item -ItemType Directory -Path (Join-Path $evidence '测试 作品 空间')).FullName
    Write-Evidence 'inputs' ([ordered]@{
        oldVersion = $OldVersion; oldSha256 = $OldSha256
        candidateVersion = $CandidateVersion; candidateSha256 = $CandidateSha256
        candidateCommit = $CandidateCommit; manualChecks = $manualChecks
    })

    $phase = 'old-install'
    Assert-EmptyInstallation
    Invoke-CheckedProcess $OldInstaller $OldSha256 @('/S','/currentuser') @{}
    $oldBuild = Get-InstalledBuild $OldVersion
    Write-Evidence 'old-install' $oldBuild
    $phase = 'old-smoke'
    $oldReport = Invoke-Smoke $oldBuild 'old-smoke' $false
    $oldProtection = Save-ProtectionRecord 'before-upgrade'
    $before = Get-Inventory $workspace
    Write-Evidence 'old-inventory' $before
    $protected = Join-Path $evidence '升级前 原始副本'
    New-Item -ItemType Directory -Path $protected | Out-Null
    foreach ($relative in $before.Keys) {
        $target = Join-Path $protected $relative
        if ($before[$relative] -eq 'directory') {
            [IO.Directory]::CreateDirectory($target) | Out-Null
        } else {
            [IO.File]::Copy((Join-Path $workspace $relative), $target, $false)
        }
    }
    Assert-Inventory $protected $before

    $phase = 'candidate-install'
    Assert-SameInstall $oldBuild
    Invoke-CheckedProcess $CandidateInstaller $CandidateSha256 @('/S','/currentuser') @{}
    $newBuild = Get-InstalledBuild $CandidateVersion
    Write-Evidence 'candidate-install' $newBuild
    if ($newBuild.dir -ine $oldBuild.dir -or $newBuild.asar -eq $oldBuild.asar) {
        throw '未在同一安装位置更新应用内容。'
    }
    $null = Save-ProtectionRecord 'after-install-before-open'
    Assert-Inventory $workspace $before
    Assert-Inventory $protected $before

    $phase = 'candidate-verify-existing'
    $null = Invoke-Smoke $newBuild 'candidate-smoke' $true
    $afterOpen = Save-ProtectionRecord 'after-reopen'
    if ($afterOpen.movie -ne $oldProtection.movie -or $afterOpen.archive -ne $oldProtection.archive) {
        throw '旧版 ZIP 或成片在重开时发生变化。'
    }
    $migrated = Get-Inventory $workspace
    Write-Evidence 'reopened-inventory' $migrated
    Assert-Inventory $protected $before

    $phase = 'candidate-uninstall'
    # Never use the registry command as executable input or uninstall from a failure handler.
    Assert-SameInstall $newBuild
    Invoke-CheckedProcess (Join-Path $newBuild.dir 'Uninstall AIVORA Studio.exe') $newBuild.uninstaller @('/S','/currentuser') @{}
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while ((Test-Path -LiteralPath $newBuild.dir) -and [DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 500
    }
    Assert-EmptyInstallation
    $null = Save-ProtectionRecord 'after-uninstall'
    Assert-Inventory $workspace $migrated
    Assert-Inventory $protected $before
    Write-Evidence 'result' ([ordered]@{
        scope = 'isolated-installed-upgrade'
        automatedChecksPassed = $true
        databaseChangedOnReopen = ($oldProtection.database -ne $afterOpen.database)
        manualChecks = $manualChecks
    })
    Write-Host '已完成隔离安装、升级读回与卸载保护检查，仍需逐项人工核实。'
    $manualChecks | Write-Host
} catch {
    Write-Warning "已在 $phase 中止。不会接着安装、重试或执行清理。"
    $manualChecks | Write-Warning
    if ($evidence) {
        Write-Evidence 'blocked' ([ordered]@{ phase = $phase; automatedChecksPassed = $false; manualChecks = $manualChecks })
    }
    throw
}
