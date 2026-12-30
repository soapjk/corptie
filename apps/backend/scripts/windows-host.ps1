# Run Install once as administrator. Run Enable as the SSH login account.
# StartWorkspace runs the installed backend as the interactive SSH login account.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet("Install", "PrepareDesktop", "PrepareDataRoot", "PrepareRemote", "Register", "RemoveDesktop", "StartWorkspace", "Enable", "Disable", "Health", "Grants", "Invite", "Revoke")]
    [string]$Action,
    [string[]]$Roots,
    [string]$GatewayId,
    [string]$DeviceId,
    [ValidateSet("Directory", "Workspace")]
    [string]$Scope,
    [switch]$AllowExecution,
    [switch]$LoginCodex,
    [switch]$Desktop,
    [string]$BuildPath,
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
    if (-not $Desktop) { [void](Confirm-Subsystem) }
    $source = Split-Path -Parent $PSScriptRoot
    $runtime = Join-Path $source "node.exe"
    if (-not [IO.File]::Exists($runtime) -or $source -eq $base) { throw "Install from a prepared Windows x64 package." }
    if ((Get-AuthenticodeSignature -LiteralPath $runtime).Status -ne "Valid") { throw "Use a signed Windows Node.js runtime." }
    & $runtime (Join-Path $source "scripts\check-windows-host.mjs")
    if ($LASTEXITCODE -ne 0) { throw "Incomplete Windows backend package." }
    New-ProtectedHostDirectory $base $true
    if ($Desktop) {
        if (Get-Process -Name "Corptie Desktop" -ErrorAction SilentlyContinue) { throw "Close Corptie first." }
        foreach ($file in @("src\windows-desktop.mjs","tools\python\python.exe","tools\git\cmd\git.exe")) {
            if (-not [IO.File]::Exists((Join-Path $source $file))) { throw "Incomplete desktop runtime." }
        }
        $mutex = [Threading.Mutex]::new($false, "Global\CorptieDesktopInstallation")
        $owns = $false
        try {
            try { $owns = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owns = $true }
            if (-not $owns) { throw "Another installation is running." }
            & $runtime (Join-Path $source "scripts\install-windows-desktop.mjs") --install-desktop
            if ($LASTEXITCODE -ne 0) { throw "Desktop installation failed." }
            $installed = [IO.File]::ReadAllText((Join-Path $base "desktop-build"))
            if ($installed -cne [IO.File]::ReadAllText((Join-Path $source "desktop-build")) -or
                $installed -cne [IO.File]::ReadAllText((Join-Path $env:ProgramFiles "Corptie\resources\desktop-build"))) {
                throw "Installed desktop and service versions differ."
            }
        } finally {
            if ($owns) { $mutex.ReleaseMutex() }
            $mutex.Dispose()
        }
        return
    }
    # Keep all account data in the login profile. Never merge two installed
    # source or dependency trees. Preserve the previous payload for inspection.
    $stage = Join-Path $base ([Guid]::NewGuid().ToString("N"))
    $backupDir = Join-Path $base ("previous-" + [Guid]::NewGuid().ToString("N"))
    [void][IO.Directory]::CreateDirectory($stage)
    $files = $hostFiles
    if (Test-Path -LiteralPath "$base\desktop-build") {
        throw "Update a desktop installation with the full installer."
    }
    foreach ($file in $files) {
        Copy-Item -LiteralPath (Join-Path $source $file) -Destination $stage -Recurse -Force
    }
    $saved = @()
    $moved = @()
    try {
        foreach ($file in $files) {
            $target = Join-Path $base $file
            if (Test-Path -LiteralPath $target) {
                [void][IO.Directory]::CreateDirectory($backupDir)
                Move-Item -LiteralPath $target -Destination $backupDir
                $saved += $file
            }
            Move-Item -LiteralPath (Join-Path $stage $file) -Destination $base
            $moved += $file
        }
    } catch {
        foreach ($file in $moved) { Move-Item -LiteralPath (Join-Path $base $file) -Destination $stage }
        foreach ($file in $saved) { Move-Item -LiteralPath (Join-Path $backupDir $file) -Destination $base }
        throw
    }
    [IO.Directory]::Delete($stage)
    if ($saved.Count) { Write-Output "Previous installation retained at $backupDir" }
    if (-not $Desktop) { Register-Subsystem }
}

$hostFiles = @("package.json", "package-lock.json", "native", "src", "scripts", "resources", "node_modules", "node.exe")
function Confirm-Subsystem {
    if (-not (Test-Path -LiteralPath $sshd) -or -not (Test-Path -LiteralPath $config)) {
        throw "Install Windows OpenSSH Server and initialize sshd_config first."
    }
    $line = "Subsystem corptie-host-v1 " + $node.Replace("\","/") + " " + $entry.Replace("\","/") + " subsystem"
    $original = [IO.File]::ReadAllText($config)
    $registered = @([regex]::Matches($original, '(?im)^\s*Subsystem[ \t]+corptie-host-v1\b[^\r\n]*'))
    if ($registered.Count -gt 1 -or ($registered.Count -eq 1 -and $registered[0].Value.Trim() -cne $line)) {
        throw "Conflicting corptie-host-v1 entry in $config"
    }
    return @{ original=$original; line=$line; count=$registered.Count }
}

function Register-Subsystem {
    if (-not $admin) { throw "OpenSSH registration requires administrator approval." }
    New-ProtectedHostDirectory $base $true
    $verified = Confirm-Subsystem
    $original = $verified.original
    $line = $verified.line
    if ($verified.count -eq 0) {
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
        if ($RestartSshd) { Restart-Service -Name sshd }
        else { Write-Output "Restart sshd when safe to activate the subsystem." }
    }
}

if ($Action -eq "Register") {
    Register-Subsystem
    return
}
if ($Action -eq "PrepareRemote") {
    if ($admin -or $Roots.Count -ne 1 -or $Roots[0] -notmatch '^[a-z]:[\\/]') { throw "Choose a local directory." }
    $drive = [IO.DriveInfo]::new($Roots[0].Substring(0,1))
    if ($drive.DriveType -ne "Fixed" -or $drive.DriveFormat -ne "NTFS") { throw "Use local NTFS." }
    if ((Get-Service -Name sshd).Status -ne "Running") { throw "Start Windows OpenSSH Server first." }
    # The elevated command has no user-supplied paths or arguments.
    if ((Confirm-Subsystem).count -eq 0) {
        $parameters = @("-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File","$base\scripts\windows-host.ps1","-Action","Register","-RestartSshd")
        $operation = Start-Process -FilePath "$PSHOME\powershell.exe" -ArgumentList $parameters -Verb RunAs -PassThru -Wait
        if ($operation.ExitCode -ne 0) { throw "OpenSSH registration failed." }
    }
    return
}
if ($Action -eq "PrepareDataRoot") {
    if ($admin -or $env:SSH_CONNECTION -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0 -or
        $Roots.Count -ne 1 -or $Roots[0] -notmatch '^[A-Za-z]:\\' -or
        [IO.Path]::GetFileName($Roots[0]) -cne "CorptieData") { throw "Invalid local data destination." }
    $drive = [IO.DriveInfo]::new($Roots[0].Substring(0,1))
    if ($drive.DriveType -ne "Fixed" -or $drive.DriveFormat -ne "NTFS") { throw "Use local NTFS." }
    $parent = [IO.DirectoryInfo]::new([IO.Path]::GetDirectoryName($Roots[0]))
    while ($null -ne $parent) {
        if (-not $parent.Exists -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Choose a local folder without links."
        }
        $parent = $parent.Parent
    }
    New-ProtectedHostDirectory $Roots[0] $false
    return
}
if ($Action -eq "PrepareDesktop") {
    if ($admin -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0 -or $env:SSH_CONNECTION) {
        throw "Open Corptie from the signed-in Windows desktop without elevation."
    }
    New-ProtectedHostDirectory (Join-Path ([Environment]::GetFolderPath("UserProfile")) "AppData\Local\Corptie\SSHHost") $false
    return
}
if ($Action -eq "RemoveDesktop") {
    if (-not $admin) { throw "Administrator required." }
    New-ProtectedHostDirectory $base $true
    $build = [Guid]::Parse([IO.File]::ReadAllText($BuildPath))
    if ($build -ne [Guid]::Parse([IO.File]::ReadAllText("$base\desktop-build"))) { throw "Different installation." }
    if (Get-Process -Name "Corptie Desktop" -ErrorAction SilentlyContinue) { throw "Close Corptie first." }
    foreach ($file in ($hostFiles + @("tools","desktop-build"))) {
        Remove-Item -LiteralPath (Join-Path $base $file) -Recurse -Force
    }
    return
}
if ($Action -eq "Install") {
    Install-CorptieHost
    return
}
if (($LoginCodex -or $AllowExecution) -and $Action -ne "StartWorkspace") {
    throw "Execution flags are valid only with StartWorkspace."
}
if ($Action -in @("Enable", "StartWorkspace")) {
    if ($Scope) { throw "Enable selects Directory. StartWorkspace selects Workspace. Omit -Scope." }
    if (-not $Roots) { throw "Supply at least one local NTFS project root with -Roots." }
    foreach ($root in $Roots) {
        if ($root -notmatch '^[a-z]:[\\/]') { throw "Use a full local drive path." }
        $drive = [IO.DriveInfo]::new($root.Substring(0,1))
        if ($drive.DriveType -ne "Fixed" -or $drive.DriveFormat -ne "NTFS") { throw "Use a fixed NTFS drive." }
    }
    $profilePath = [Environment]::GetFolderPath("UserProfile")
    $state = Join-Path $profilePath "AppData\Local\Corptie\SSHHost"
    New-ProtectedHostDirectory $state $false
    if ($Action -eq "StartWorkspace") {
        if ($admin -or -not $AllowExecution -or
            [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0 -or $env:SSH_CONNECTION) {
            throw "Use a non-elevated desktop PowerShell with -AllowExecution and -Roots."
        }
        $workspace = Join-Path $base "src\windows-workspace.mjs"
        $arguments = @("--allow-execution") + $Roots
        if ($LoginCodex) { $arguments += "--login-codex" }
        & $node $workspace @arguments
    } else {
        & $node $entry enable @Roots
    }
} elseif (-not $Scope) {
    throw "Select -Scope Directory for on-demand browsing or -Scope Workspace for execution."
} elseif ($Action -eq "Revoke") {
    if (-not $GatewayId -or -not $DeviceId) { throw "Supply -GatewayId and -DeviceId from Grants." }
    & $node $entry revoke ($Scope.ToLowerInvariant()) $GatewayId $DeviceId
} else {
    & $node $entry ($Action.ToLowerInvariant()) ($Scope.ToLowerInvariant())
}
if ($LASTEXITCODE -ne 0) { throw "Corptie host command failed." }
