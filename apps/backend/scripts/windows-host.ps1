# Run Install once as administrator. Run Enable as the SSH login account.
# Only OpenSSH listens on the network. The host runs on demand under that user.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet("Install", "Enable", "Disable", "Health", "Grants", "Invite", "Revoke")]
    [string]$Action,
    [string[]]$Roots,
    [string]$GatewayId,
    [string]$DeviceId,
    [string]$NodePath,
    [switch]$RestartSshd
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$admin = [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$base = Join-Path $env:ProgramData "CorptieSSHHost"
$config = Join-Path $env:ProgramData "ssh\sshd_config"
$sshd = Join-Path $env:SystemRoot "System32\OpenSSH\sshd.exe"
$node = Join-Path $base "node.exe"
$entry = Join-Path $base "src\windows-host.mjs"

function New-ProtectedHostDirectory([string]$Path, [bool]$Machine) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $system = [Security.Principal.SecurityIdentifier]::new("S-1-5-18")
    $administrators = [Security.Principal.SecurityIdentifier]::new("S-1-5-32-544")
    $owner = if ($Machine) { $administrators } else { $identity.User }
    $acl.SetOwner($owner)
    foreach ($sid in @($owner, $system)) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, "FullControl", "ContainerInherit,ObjectInherit", "None", "Allow"))
    }
    if ($Machine) {
        $users = [Security.Principal.SecurityIdentifier]::new("S-1-5-32-545")
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users, "ReadAndExecute", "ContainerInherit,ObjectInherit", "None", "Allow"))
    }
    if (-not [IO.Directory]::Exists($Path)) {
        $directory = [IO.DirectoryInfo]::new($Path)
        if ($PSVersionTable.PSEdition -eq "Desktop") { $directory.Create($acl) }
        else { [IO.FileSystemAclExtensions]::Create($directory, $acl) }
    }
    $actual = Get-Acl -LiteralPath $Path
    # Compare the protected DACL and the ACEs themselves. Windows may add
    # auto-inheritance metadata to the SDDL even for a protected directory.
    $actualRules = $actual.GetSecurityDescriptorSddlForm("Access") -split '\(', 2
    $expectedRules = $acl.GetSecurityDescriptorSddlForm("Access") -split '\(', 2
    if (((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner.Value -or
        -not $actual.AreAccessRulesProtected -or $actualRules.Count -ne 2 -or
        $actualRules[1] -cne $expectedRules[1]) {
        throw "Unexpected owner, link or access rules for $Path. Check the directory before continuing."
    }
}

function Install-CorptieHost {
    if (-not $admin) { throw "Install requires an elevated PowerShell." }
    if ($base -notmatch '^[A-Za-z]:\\[A-Za-z0-9_\\-]+$') { throw "OpenSSH requires a protected path without spaces." }
    if (-not (Test-Path -LiteralPath $sshd) -or -not (Test-Path -LiteralPath $config)) {
        throw "Install Windows OpenSSH Server and initialize sshd_config first."
    }
    $runtime = if ($NodePath) { $NodePath } else { (Get-Command node.exe -CommandType Application).Source }
    if ((Get-AuthenticodeSignature -LiteralPath $runtime).Status -ne "Valid") { throw "Use an official signed Windows Node.js runtime." }
    & $runtime -e "require('node:sqlite').DatabaseSync || process.exit(1)"
    if ($LASTEXITCODE -ne 0) { throw "Node.js with node:sqlite is required (use Node 24 x64)." }
    $source = Split-Path -Parent $PSScriptRoot
    $line = "Subsystem corptie-host-v1 " + $node.Replace("\","/") + " " + $entry.Replace("\","/") + " subsystem"
    $original = [IO.File]::ReadAllText($config)
    $registered = @([regex]::Matches($original, '(?im)^\s*Subsystem[ \t]+corptie-host-v1\b[^\r\n]*'))
    if ($registered.Count -gt 1 -or ($registered.Count -eq 1 -and $registered[0].Value.Trim() -cne $line)) {
        throw "Conflicting corptie-host-v1 entry in $config"
    }
    New-ProtectedHostDirectory $base $true
    # This subset is dependency-free apart from the bundled Node runtime.
    $files = @(
        "package.json", "src/windows-host.mjs",
        "src/application/backendBuildInfo.mjs", "src/application/clientDeviceAuthority.mjs",
        "src/application/clientProjectDirectories.mjs", "src/application/deviceIcon.mjs",
        "src/application/hostReadRelay.mjs",
        "src/application/hostWorkspaceRelay.mjs", "src/runtime/windowsHostDirectories.mjs",
        "src/runtime/windowsHostProcess.mjs", "src/runtime/windowsHostProtocol.mjs",
        "src/runtime/windowsHostWorker.mjs", "src/store/clientInventoryDatabase.mjs",
        "src/store/repositories/projectRepository.mjs", "src/utils/timestamps.mjs",
        "src/domain/projectTaskValidation.mjs", "src/domain/entityTitlePolicy.mjs", "src/domain/taskToolSchema.mjs",
        "src/store/workerSessionScope.mjs", "src/store/storedSessionProjection.mjs", "src/store/storedJson.mjs",
        "src/store/nativeDatabase.mjs", "src/store/queryCache.mjs", "src/store/queryCachePolicy.mjs",
        "src/store/queryObservability.mjs", "src/store/schemaVersion.mjs", "src/store/windowsHostAuthority.mjs",
        "src/store/migrations/manifest.mjs", "src/store/migrations/versionRules.mjs",
        "src/utils/backendLogging.mjs", "src/utils/providerRawMetadata.mjs", "src/utils/errorDiagnostics.mjs",
        "src/utils/gitWorktreeInventory.mjs", "src/utils/sqliteLockError.mjs", "scripts/windows-host.ps1"
    )
    foreach ($file in $files) {
        $target = Join-Path $base $file
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
        [IO.File]::Copy((Join-Path $source $file), $target, $true)
    }
    [IO.File]::Copy($runtime, $node, $true)
    if ($registered.Count -eq 0) {
        $candidate = $config + ".corptie-" + [Guid]::NewGuid().ToString("N")
        $backup = $candidate + ".bak"
        try {
            [IO.File]::WriteAllText($candidate, $line + [Environment]::NewLine + $original, [Text.UTF8Encoding]::new($false))
            Set-Acl -LiteralPath $candidate -AclObject (Get-Acl -LiteralPath $config)
            & $sshd -t -f $candidate
            if ($LASTEXITCODE -ne 0) { throw "OpenSSH rejected the configuration. Original retained." }
            if ([IO.File]::ReadAllText($config) -cne $original) { throw "sshd_config changed during setup." }
            [IO.File]::Replace($candidate, $config, $backup)
            Write-Output "Original sshd_config saved at $backup"
        } finally {
            if ([IO.File]::Exists($candidate)) { [IO.File]::Delete($candidate) }
        }
    }
    if ($RestartSshd) { Restart-Service -Name sshd }
    else { Write-Output "Restart sshd when safe to activate the subsystem." }
    Write-Output "As the SSH login user, run: & '$base\scripts\windows-host.ps1' -Action Enable -Roots 'D:\Code'"
}

if ($Action -eq "Install") {
    Install-CorptieHost
    return
}
if ($Action -eq "Enable") {
    if (-not $Roots) { throw "Supply at least one local NTFS project root with -Roots." }
    foreach ($root in $Roots) {
        if ($root -notmatch '^[a-z]:[\\/]') { throw "Use a full local drive path." }
        $drive = [IO.DriveInfo]::new($root.Substring(0,1))
        if ($drive.DriveType -ne "Fixed" -or $drive.DriveFormat -ne "NTFS") { throw "Use a fixed NTFS drive." }
    }
    $profilePath = [Environment]::GetFolderPath("UserProfile")
    $state = Join-Path $profilePath "AppData\Local\Corptie\SSHHost"
    New-ProtectedHostDirectory $state $false
    & $node $entry enable @Roots
} elseif ($Action -eq "Revoke") {
    if (-not $GatewayId -or -not $DeviceId) { throw "Supply -GatewayId and -DeviceId from Grants." }
    & $node $entry revoke $GatewayId $DeviceId
} else {
    & $node $entry ($Action.ToLowerInvariant())
}
if ($LASTEXITCODE -ne 0) { throw "Corptie host command failed." }
