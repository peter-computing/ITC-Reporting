<#
.SYNOPSIS
    Installs or updates LiveDashboards on IIS.

.DESCRIPTION
    Run on the IIS server, as Administrator, from the extracted package folder
    (the folder that contains this script and the "site" folder).

    First run:  creates the app pool and the IIS application (or site), copies
                the files, sets folder permissions and starts the app.
    Later runs: updates the files in place. The app goes offline for a few
                seconds (IIS shows app_offline.htm). Your appsettings.json is
                kept unless you pass -OverwriteConfig.

    Prerequisites on the server (the script checks and tells you what's missing):
      - IIS with the "WebSocket Protocol" feature
      - ASP.NET Core 11 Hosting Bundle
        https://dotnet.microsoft.com/download/dotnet/11.0  (Hosting Bundle under "ASP.NET Core Runtime")

.PARAMETER Name
    One name for this installation. Sets, unless you pass them separately:
      -AppPath      lower-case Name          http://server/<name>/
      -AppPoolName  Name                     app pool "<Name>" (SQL login: IIS APPPOOL\<Name>)
      -InstallPath  C:\inetpub\<Name>
      -SiteName     Name (only with -NewSite)
    Letters, digits, '-', '_' and '.' only. Use a different -Name for each
    installation to run several side by side, each with its own settings.
    Without -Name, the defaults are /dashboards, "LiveDashboards" and
    C:\inetpub\LiveDashboards (as in earlier versions).
    To update an installation, run the script again with the same -Name.

.PARAMETER SiteName
    Existing IIS site to add the app under (default "Default Web Site").
    With -NewSite, the name of the site to create.

.PARAMETER AppPath
    Sub-path for the app under SiteName, e.g. "dashboards" -> http://server/dashboards/.
    Ignored with -NewSite.

.PARAMETER NewSite
    Create a dedicated IIS site instead of an application under an existing one.

.PARAMETER Port
    HTTP port for -NewSite (default 8080).

.PARAMETER HostHeader
    Optional host name binding for -NewSite, e.g. "dashboards.contoso.local".

.PARAMETER InstallPath
    Where the files go (default C:\inetpub\LiveDashboards).

.PARAMETER AppPoolName
    Application pool name (default "LiveDashboards"). Each installation needs its own
    pool: the script refuses a pool that another site or application already uses.

.PARAMETER ResetAppPool
    Re-apply the recommended settings to an app pool that already exists (No Managed Code,
    Integrated pipeline, always running, no idle shutdown, one worker process, nightly
    recycle at 3:00 AM, and the identity from -ServiceAccount or ApplicationPoolIdentity).
    Without it, an existing pool's settings are never changed; only a pool the script
    creates gets these settings.

.PARAMETER ServiceAccount
    Optional domain account for the app pool, e.g. to reach a remote SQL Server
    with Windows authentication. Prompts for the password. Without it, the
    pool runs as "IIS AppPool\<AppPoolName>". Applies only when the script creates
    the pool, or with -ResetAppPool; an existing pool keeps its identity.

.PARAMETER EnableEditor
    Turn on the dashboard editor (editor.html) and the Viewer / Editor / Admin roles:
    enables IIS Windows Authentication for the app (anonymous access stays as it is, so
    an empty Viewer role still lets anyone view), and lets the app write appsettings.json
    and App_Data (drafts, backups, review log). Remembered on later updates.
    The first Admin is added from the server itself: open http://localhost/<app>/editor.html
    on the IIS server and use Security.

.PARAMETER EditorAdmins
    AD users or groups (DOMAIN\name) to make dashboard-editor Admins, for example
    -EditorAdmins "CONTOSO\peter","CONTOSO\BI Admins". Only applied while appsettings.json
    has no Admins yet; after that, manage roles in the editor's Security page.
    Default with -EnableEditor: the account running this installer becomes the first Admin.

.PARAMETER WindowsAuth
    Require Windows sign-in (any domain user). Turns off anonymous access.

.PARAMETER AllowGroups
    Require Windows sign-in AND limit access to these AD groups/users,
    e.g. -AllowGroups "CONTOSO\Dashboard Viewers","CONTOSO\IT Ops".
    Stored in IIS's server configuration, so it survives updates.

.PARAMETER OverwriteConfig
    Replace the server's appsettings.json with the one in the package.

.PARAMETER InstallMissingFeatures
    Install the IIS WebSocket Protocol feature if it's missing.

.EXAMPLE
    # App under the default site: http://server/dashboards/
    .\Install-IIS.ps1

.EXAMPLE
    # Named installation: http://server/opsdashboards/, app pool "OpsDashboards", C:\inetpub\OpsDashboards
    .\Install-IIS.ps1 -Name OpsDashboards

.EXAMPLE
    # Named installation as its own site on port 8081
    .\Install-IIS.ps1 -Name FinanceDashboards -NewSite -Port 8081

.EXAMPLE
    # Dedicated site on port 8080
    .\Install-IIS.ps1 -NewSite -SiteName "LiveDashboards" -Port 8080

.EXAMPLE
    # Only members of an AD group can open the dashboards
    .\Install-IIS.ps1 -AllowGroups "CONTOSO\Dashboard Viewers"

.EXAMPLE
    # Dedicated site with a host name, running as a domain service account
    .\Install-IIS.ps1 -NewSite -SiteName "LiveDashboards" -Port 80 -HostHeader dashboards.contoso.local -ServiceAccount CONTOSO\svc-dashboards
#>
[CmdletBinding()]
param(
    [string] $Name = "",
    [string] $SiteName = "Default Web Site",
    [string] $AppPath = "dashboards",
    [switch] $NewSite,
    [int]    $Port = 8080,
    [string] $HostHeader = "",
    [string] $InstallPath = "C:\inetpub\LiveDashboards",
    [string] $AppPoolName = "LiveDashboards",
    [string] $ServiceAccount = "",
    [switch] $ResetAppPool,
    [switch] $WindowsAuth,
    [switch] $EnableEditor,
    [string[]] $EditorAdmins = @(),
    [string[]] $AllowGroups = @(),
    [switch] $OverwriteConfig,
    [switch] $InstallMissingFeatures
)

$ErrorActionPreference = "Stop"
$SourcePath = Join-Path $PSScriptRoot "site"

# -Name fills in every name that wasn't given explicitly.
if ($Name) {
    $Name = $Name.Trim()
    if ($Name -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$') {
        throw "-Name '$Name' isn't valid. Use 1-64 letters, digits, '-', '_' or '.', starting with a letter or digit (no spaces)."
    }
    if (-not $PSBoundParameters.ContainsKey("AppPath"))     { $AppPath = $Name.ToLowerInvariant() }
    if (-not $PSBoundParameters.ContainsKey("AppPoolName")) { $AppPoolName = $Name }
    if (-not $PSBoundParameters.ContainsKey("InstallPath")) { $InstallPath = Join-Path "C:\inetpub" $Name }
    if ($NewSite -and -not $PSBoundParameters.ContainsKey("SiteName")) { $SiteName = $Name }
}
$AppPath = $AppPath.Trim("/")

# Guard rails: never repoint the server's default site, never install a sub-app with no path.
if ($NewSite -and -not $PSBoundParameters.ContainsKey("SiteName") -and -not $Name) { $SiteName = "LiveDashboards" }
if ($NewSite -and $SiteName -eq "Default Web Site") {
    throw "-NewSite would take over 'Default Web Site'. Pass a different -SiteName, or drop -NewSite to install under it as /$AppPath."
}
if (-not $NewSite -and -not $AppPath) {
    throw "-AppPath can't be empty when installing under an existing site. Use -NewSite for a dedicated site."
}

function Write-Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "    $msg" -ForegroundColor Green }
function Write-Warn2($msg){ Write-Host "    $msg" -ForegroundColor Yellow }

Write-Host ""
Write-Host "Installation" -ForegroundColor Cyan
if ($NewSite) { Write-Host "  Site:         $SiteName (new site, port $Port$(if ($HostHeader) { ", host $HostHeader" }))" }
else          { Write-Host "  Address:      /$AppPath/ under '$SiteName'" }
Write-Host "  App pool:     $AppPoolName"
Write-Host "  Folder:       $InstallPath"
Write-Host ""

# ---------------------------------------------------------------- checks
Write-Step "Checking prerequisites"

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Run this script from an elevated PowerShell (Run as Administrator)."
}

# 32-bit PowerShell sees the wrong Program Files folder and a partial view of IIS.
if (-not [Environment]::Is64BitProcess) {
    throw "This is 32-bit PowerShell ('Windows PowerShell (x86)'). Open the normal 64-bit 'Windows PowerShell' as Administrator and run the script again."
}

# The package must not live inside the install folder (or vice versa): the file copy mirrors
# the package into the install folder and would delete the package itself.
$pkgDir  = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
$instDir = [IO.Path]::GetFullPath($InstallPath).TrimEnd('\')
if ($pkgDir -ieq $instDir -or
    $pkgDir.StartsWith($instDir + '\', [StringComparison]::OrdinalIgnoreCase) -or
    $instDir.StartsWith($pkgDir + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw "The package is in '$pkgDir', which overlaps the install folder '$instDir'. " +
          "Extract the package somewhere separate (for example C:\Deploy\$(Split-Path $pkgDir -Leaf)) and run Install-IIS.ps1 from there."
}

if (-not (Test-Path (Join-Path $SourcePath "LiveDashboardMultiTab.dll"))) {
    throw "Can't find the published site at '$SourcePath'. Run this script from the extracted package folder."
}

if (-not (Get-Service W3SVC -ErrorAction SilentlyContinue)) {
    throw "IIS is not installed. Install the Web Server (IIS) role first."
}
Write-Ok "IIS is installed"

# Look in the 64-bit Program Files folder, then ask IIS itself whether the module is registered.
$pf64 = $(if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles })
$ancm = Join-Path $pf64 "IIS\Asp.Net Core Module\V2\aspnetcorev2.dll"
$ancmFound = Test-Path $ancm
$ancmRegistered = $false
try {
    Import-Module WebAdministration -ErrorAction Stop
    $ancmRegistered = [bool](Get-WebGlobalModule -Name AspNetCoreModuleV2 -ErrorAction SilentlyContinue)
} catch { }
if (-not $ancmFound -and -not $ancmRegistered) {
    throw "The ASP.NET Core Module is missing. Install the ASP.NET Core 11 Hosting Bundle " +
          "(winget install --id Microsoft.DotNet.HostingBundle.11 --exact, or https://dotnet.microsoft.com/download/dotnet/11.0), " +
          "then run 'iisreset' and this script again. If it's already installed, IIS was probably added afterwards: " +
          "run the Hosting Bundle installer again and choose Repair."
}
if ($ancmFound -and -not $ancmRegistered) {
    Write-Warn2 "The ASP.NET Core Module file exists but IIS doesn't list it. If the site fails with HTTP 500.19,"
    Write-Warn2 "run the Hosting Bundle installer again, choose Repair, then run 'iisreset'."
}
$runtimes = Join-Path $pf64 "dotnet\shared\Microsoft.AspNetCore.App"
$needMajor = 11
$installed = @(Get-ChildItem $runtimes -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
if (-not ($installed | Where-Object { $_ -like "$needMajor.*" -and $_ -notmatch '-' })) {
    $have = $(if ($installed) { "Installed: " + ($installed -join ", ") + ". " } else { "" })
    throw "ASP.NET Core $needMajor runtime not found in '$runtimes'. ${have}This version of the app needs the ASP.NET Core $needMajor Hosting Bundle " +
          "(winget install --id Microsoft.DotNet.HostingBundle.$needMajor --exact, or https://dotnet.microsoft.com/download/dotnet/$needMajor.0), then run 'iisreset'."
}
Write-Ok "ASP.NET Core $needMajor Hosting Bundle is installed"

# Optional IIS features. Checked by asking IIS which modules it has registered: instant, and
# doesn't depend on Windows servicing (Get-WindowsFeature can sit at "Collecting data..." for
# minutes while servicing is busy or a restart is pending). Windows features are only touched
# when something is missing AND -InstallMissingFeatures was given.
Import-Module WebAdministration
function Test-IisFeature([string]$module) {
    return [bool](Get-WebGlobalModule -Name $module -ErrorAction SilentlyContinue)
}
function Install-IisFeature([string]$serverName, [string]$clientName) {
    $isServer = (Get-CimInstance Win32_OperatingSystem).ProductType -ne 1
    if ($isServer) { Install-WindowsFeature $serverName | Out-Null }
    else { Enable-WindowsOptionalFeature -Online -FeatureName $clientName -All -NoRestart | Out-Null }
}

$editorMarker = Join-Path $InstallPath "App_Data\.editor-enabled"
if (-not $EnableEditor -and (Test-Path $editorMarker)) {
    $EnableEditor = [switch]$true
    Write-Ok "Dashboard editor stays enabled (it was enabled on an earlier install)"
}
$useWindowsAuth = $WindowsAuth -or ($AllowGroups.Count -gt 0)
$features = @(@{ Module = "WebSocketModule"; Server = "Web-WebSockets"; Client = "IIS-WebSockets"; Label = "WebSocket Protocol"; Required = $false })
if ($useWindowsAuth -or $EnableEditor) { $features += @{ Module = "WindowsAuthenticationModule"; Server = "Web-Windows-Auth"; Client = "IIS-WindowsAuthentication"; Label = "Windows Authentication"; Required = $true } }
if ($AllowGroups.Count -gt 0) { $features += @{ Module = "UrlAuthorizationModule";      Server = "Web-Url-Auth";     Client = "IIS-URLAuthorization";      Label = "URL Authorization";      Required = $true } }

foreach ($f in $features) {
    if (Test-IisFeature $f.Module) { Write-Ok "$($f.Label) is installed"; continue }
    if ($InstallMissingFeatures) {
        Write-Step "Installing the IIS $($f.Label) feature (this can take a few minutes)"
        Install-IisFeature $f.Server $f.Client
        Write-Ok "$($f.Label) installed"
    } elseif ($f.Required) {
        throw "The IIS '$($f.Label)' feature is required for sign-in. Re-run with -InstallMissingFeatures, or install it in Server Manager."
    } else {
        Write-Warn2 "The IIS '$($f.Label)' feature is not installed. Live updates will still work, but use"
        Write-Warn2 "slower long polling. Re-run with -InstallMissingFeatures to add it."
    }
}

Import-Module WebAdministration

# ---------------------------------------------------------------- app pool
# ASP.NET Core in-process hosting allows only ONE app per app pool (a second one fails
# with HTTP 500.35), so refuse a pool that another site or application already uses.
$thisApp = $(if ($NewSite) { "$SiteName/" } else { "$SiteName/$AppPath" })
$poolUsers = @()
foreach ($site in Get-ChildItem IIS:\Sites) {
    if ($site.applicationPool -eq $AppPoolName) { $poolUsers += "$($site.Name)/" }
    foreach ($app in @(Get-WebApplication -Site $site.Name)) {
        if ($app.applicationPool -eq $AppPoolName) { $poolUsers += "$($site.Name)$($app.path)" }
    }
}
$others = @($poolUsers | Where-Object { $_.TrimEnd('/') -ine $thisApp.TrimEnd('/') })
if ($others.Count -gt 0) {
    throw "App pool '$AppPoolName' is already used by: $($others -join ', '). " +
          "ASP.NET Core apps can't share an app pool (the second one fails with HTTP 500.35). " +
          "Use a different -Name or -AppPoolName for this installation."
}

$poolPath = "IIS:\AppPools\$AppPoolName"
$poolExisted = Test-Path $poolPath

if ($poolExisted -and -not $ResetAppPool) {
    # Existing pool: leave every setting exactly as it is (identity, recycling, idle timeout,
    # start mode...). Only read its identity, which the folder permissions below need.
    Write-Step "Using existing application pool '$AppPoolName' (its settings are left unchanged)"
    $pool = Get-Item $poolPath
    switch ([string]$pool.processModel.identityType) {
        "SpecificUser"   { $identity = [string]$pool.processModel.userName }
        "NetworkService" { $identity = "NT AUTHORITY\NETWORK SERVICE" }
        "LocalSystem"    { $identity = "NT AUTHORITY\SYSTEM" }
        "LocalService"   { $identity = "NT AUTHORITY\LOCAL SERVICE" }
        default          { $identity = "IIS AppPool\$AppPoolName" }
    }
    Write-Ok "Runs as $identity"
    if ($ServiceAccount -and $ServiceAccount -ine $identity) {
        Write-Warn2 "-ServiceAccount was ignored: the existing pool keeps running as $identity. Add -ResetAppPool to change it."
    }
    # Advice only: nothing below changes the pool.
    if ([string]$pool.managedPipelineMode -ne "Integrated") {
        Write-Warn2 "The pool uses the Classic pipeline; ASP.NET Core needs Integrated. Change it in IIS Manager, or re-run with -ResetAppPool."
    }
    if ([int]$pool.processModel.maxProcesses -gt 1) {
        Write-Warn2 "The pool allows $($pool.processModel.maxProcesses) worker processes; live updates need 1 (Maximum Worker Processes = 1)."
    }
    if ($pool.processModel.idleTimeout -gt [TimeSpan]::Zero) {
        Write-Warn2 "The pool stops after $([int]$pool.processModel.idleTimeout.TotalMinutes) idle minutes, so change checks pause until the next visit (Idle Time-out = 0 keeps them running)."
    }
} else {
    if ($poolExisted) { Write-Step "Resetting application pool '$AppPoolName' to the recommended settings (-ResetAppPool)" }
    else {
        Write-Step "Creating application pool '$AppPoolName'"
        New-WebAppPool -Name $AppPoolName | Out-Null
    }
    Set-ItemProperty $poolPath -Name managedRuntimeVersion -Value ""            # "No Managed Code" (recommended for ASP.NET Core)
    Set-ItemProperty $poolPath -Name managedPipelineMode   -Value "Integrated"
    Set-ItemProperty $poolPath -Name startMode             -Value "AlwaysRunning"  # start with IIS, not on first request
    Set-ItemProperty $poolPath -Name processModel.idleTimeout -Value ([TimeSpan]::Zero)   # keep change checks running
    Set-ItemProperty $poolPath -Name processModel.maxProcesses -Value 1           # SignalR needs a single worker process
    # Recycle once a night at 3:00 AM instead of the default every 29 hours (which drifts into business hours).
    Set-ItemProperty $poolPath -Name recycling.periodicRestart.time -Value ([TimeSpan]::Zero)
    Clear-ItemProperty $poolPath -Name recycling.periodicRestart.schedule
    Set-ItemProperty $poolPath -Name recycling.periodicRestart.schedule -Value @{ value = "03:00:00" }

    if ($ServiceAccount) {
        $cred = Get-Credential -UserName $ServiceAccount -Message "Password for the app pool account $ServiceAccount"
        Set-ItemProperty $poolPath -Name processModel -Value @{
            userName     = $cred.UserName
            password     = $cred.GetNetworkCredential().Password
            identityType = 3   # SpecificUser
        }
        $identity = $cred.UserName
    } else {
        Set-ItemProperty $poolPath -Name processModel.identityType -Value 4   # ApplicationPoolIdentity
        $identity = "IIS AppPool\$AppPoolName"
    }
    Write-Ok "Runs as $identity"
}

# ---------------------------------------------------------------- files
$isUpdate = Test-Path (Join-Path $InstallPath "LiveDashboardMultiTab.dll")
Write-Step ($(if ($isUpdate) { "Updating files in $InstallPath" } else { "Copying files to $InstallPath" }))
New-Item -ItemType Directory -Path $InstallPath -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $InstallPath "logs") -Force | Out-Null

$offline = Join-Path $InstallPath "app_offline.htm"
if ($isUpdate) {
    # IIS stops the app and serves this page while files are replaced.
    @"
<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>Updating</title></head>
<body style="font-family:Segoe UI,system-ui,sans-serif;display:grid;place-items:center;height:90vh;color:#52514e">
<p>The dashboards are being updated. This page will reload in a few seconds.</p></body></html>
"@ | Set-Content -Path $offline -Encoding UTF8
    Start-Sleep -Seconds 3   # let the app shut down and release its files
}

$keep = @("app_offline.htm")
if (-not $OverwriteConfig) { $keep += @("appsettings.json", "appsettings.Production.json") }

# /MIR mirrors the package; excluded files are neither copied nor deleted on the server.
$roboArgs = @($SourcePath, $InstallPath, "/MIR", "/R:3", "/W:2", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/XD", "logs", "App_Data", "/XF") + $keep
& robocopy @roboArgs | Out-Null
if ($LASTEXITCODE -ge 8) {
    if (Test-Path $offline) { Remove-Item $offline -Force }
    throw "File copy failed (robocopy exit code $LASTEXITCODE)."
}

# First install, or -OverwriteConfig: put the config files in place.
foreach ($cfg in @("appsettings.json", "appsettings.Production.json")) {
    $src = Join-Path $SourcePath $cfg
    $dst = Join-Path $InstallPath $cfg
    if ((Test-Path $src) -and ($OverwriteConfig -or -not (Test-Path $dst))) {
        Copy-Item $src $dst -Force
        Write-Ok "Installed $cfg"
    }
}
if ($isUpdate -and -not $OverwriteConfig) { Write-Ok "Kept the existing appsettings.json" }

$defaultAdmin = $false
if ($EnableEditor -and $EditorAdmins.Count -eq 0) {
    # Default: whoever runs the installer becomes the first editor Admin.
    $EditorAdmins = @([Security.Principal.WindowsIdentity]::GetCurrent().Name)
    $defaultAdmin = $true
}
if ($EditorAdmins.Count -gt 0) {
    if (-not $EnableEditor) { $EnableEditor = [switch]$true }
    $settingsFile = Join-Path $InstallPath "appsettings.json"
    $text = [IO.File]::ReadAllText($settingsFile)
    # Only fill an empty Admin list, editing the text in place so the file's layout and comments stay.
    $emptyAdmin = [regex]'"Admin"\s*:\s*\[\s*\]'
    $quoted = ($EditorAdmins | ForEach-Object { '"' + ($_.Trim() -replace '\\', '\\' -replace '"', '\"') + '"' }) -join ", "
    $section  = [regex]'"LiveDashboards"\s*:\s*\{'
    $adminsJson = '"Admin": [ ' + $quoted + ' ]'
    $changed = $false
    if ($emptyAdmin.IsMatch($text)) {
        $text = $emptyAdmin.Replace($text, [Text.RegularExpressions.MatchEvaluator]{ param($m) $adminsJson }, 1)
        $changed = $true
    } elseif ($text -notmatch '"Security"\s*:' -and $section.IsMatch($text)) {
        # Settings file from before the editor existed: add the Security section.
        $insert = '"LiveDashboards": {' + "`r`n" + '    "Security": { "Roles": { "Viewer": [], "Editor": [], ' + $adminsJson + ' } },'
        $text = $section.Replace($text, [Text.RegularExpressions.MatchEvaluator]{ param($m) $insert }, 1)
        $changed = $true
    }
    if ($changed) {
        [IO.File]::WriteAllText($settingsFile, $text, (New-Object Text.UTF8Encoding $false))
        Write-Ok ("Dashboard editor Admins: " + ($EditorAdmins -join ", ") + $(if ($defaultAdmin) { " (you, as the installer)" } else { "" }))
        if ($defaultAdmin -and $EditorAdmins[0] -like "$env:COMPUTERNAME\*") {
            Write-Warn2 "That's a local account on this server. If you browse the dashboards with your domain account, re-run with -EditorAdmins ""DOMAIN\you"" or add it in the editor's Security page."
        }
    } elseif ($defaultAdmin) {
        # Admins already set on an earlier install: nothing to say.
    } else {
        Write-Ok "Editor Admins already set in appsettings.json; -EditorAdmins ignored (use the editor's Security page)"
    }
}

# ---------------------------------------------------------------- permissions
Write-Step "Setting folder permissions for $identity"
& icacls $InstallPath /grant "${identity}:(OI)(CI)RX" /T /C /Q | Out-Null
& icacls (Join-Path $InstallPath "logs") /grant "${identity}:(OI)(CI)M" /T /C /Q | Out-Null
# appsettings.json can hold connection strings: limit it to admins, SYSTEM and the app pool.
$appsettings = Join-Path $InstallPath "appsettings.json"
$settingsRight = $(if ($EnableEditor) { "M" } else { "R" })     # the editor publishes into appsettings.json
if (Test-Path $appsettings) {
    & icacls $appsettings /inheritance:r /grant:r "*S-1-5-32-544:F" "*S-1-5-18:F" "${identity}:$settingsRight" /C /Q | Out-Null
}
if ($EnableEditor) {
    $appData = Join-Path $InstallPath "App_Data"
    New-Item -ItemType Directory -Path $appData -Force | Out-Null
    & icacls $appData /grant "${identity}:(OI)(CI)M" /T /C /Q | Out-Null
    Set-Content -Path $editorMarker -Value "Dashboard editor enabled $(Get-Date -Format s)" -Encoding UTF8
    Write-Ok "Read access to the app; write access to logs\, App_Data\ and appsettings.json (dashboard editor)"
} else {
    Write-Ok "Read access to the app, write access to logs\"
}

# ---------------------------------------------------------------- site / application
if ($NewSite) {
    Write-Step "Configuring site '$SiteName'"
    if (-not (Test-Path "IIS:\Sites\$SiteName")) {
        $siteArgs = @{ Name = $SiteName; PhysicalPath = $InstallPath; ApplicationPool = $AppPoolName; Port = $Port }
        if ($HostHeader) { $siteArgs.HostHeader = $HostHeader }
        New-Website @siteArgs | Out-Null
        Write-Ok "Created on port $Port"
    } else {
        Set-ItemProperty "IIS:\Sites\$SiteName" -Name physicalPath    -Value $InstallPath
        Set-ItemProperty "IIS:\Sites\$SiteName" -Name applicationPool -Value $AppPoolName
        Write-Ok "Updated"
    }
    $iisPath = "IIS:\Sites\$SiteName"
    $hostPart = $(if ($HostHeader) { $HostHeader } else { "localhost" })
    $portPart = $(if ($Port -eq 80) { "" } else { ":$Port" })
    $url = "http://$hostPart$portPart/"
} else {
    Write-Step "Configuring application '/$AppPath' under '$SiteName'"
    if (-not (Test-Path "IIS:\Sites\$SiteName")) {
        throw "IIS site '$SiteName' doesn't exist. Use -SiteName with an existing site, or -NewSite to create one."
    }
    if (-not (Get-WebApplication -Site $SiteName -Name $AppPath)) {
        New-WebApplication -Site $SiteName -Name $AppPath -PhysicalPath $InstallPath -ApplicationPool $AppPoolName | Out-Null
        Write-Ok "Created"
    } else {
        Set-ItemProperty "IIS:\Sites\$SiteName\$AppPath" -Name physicalPath    -Value $InstallPath
        Set-ItemProperty "IIS:\Sites\$SiteName\$AppPath" -Name applicationPool -Value $AppPoolName
        Write-Ok "Updated"
    }
    $iisPath = "IIS:\Sites\$SiteName\$AppPath"
    $binding = Get-WebBinding -Name $SiteName -Protocol http | Select-Object -First 1
    $sitePort = 80
    if ($binding) { $sitePort = [int]($binding.bindingInformation.Split(":")[1]) }
    $portPart = $(if ($sitePort -eq 80) { "" } else { ":$sitePort" })
    $url = "http://localhost$portPart/$AppPath/"
}

# Start the app right away (needs the optional IIS "Application Initialization" feature; skipped if absent).
try { Set-ItemProperty $iisPath -Name preloadEnabled -Value $true } catch { }

# ---------------------------------------------------------------- sign-in
# Stored in applicationHost.config (not the app's web.config), so updates never undo it.
$apphost  = "MACHINE/WEBROOT/APPHOST"
$location = $(if ($NewSite) { $SiteName } else { "$SiteName/$AppPath" })
$authBase = "system.webServer/security/authentication"
if ($useWindowsAuth) {
    Write-Step "Requiring Windows sign-in"
    Set-WebConfigurationProperty -PSPath $apphost -Location $location -Filter "$authBase/windowsAuthentication"   -Name enabled -Value $true
    Set-WebConfigurationProperty -PSPath $apphost -Location $location -Filter "$authBase/anonymousAuthentication" -Name enabled -Value $false
    Write-Ok "Anonymous access off, Windows Authentication on"

    $authz = "system.webServer/security/authorization"
    Clear-WebConfiguration -PSPath $apphost -Location $location -Filter $authz -ErrorAction SilentlyContinue
    if ($AllowGroups.Count -gt 0) {
        # Remove the server-wide "allow everyone" rule for this app, then allow only the listed groups.
        try {
            Remove-WebConfigurationProperty -PSPath $apphost -Location $location -Filter $authz -Name "." `
                -AtElement @{ users = "*"; roles = ""; verbs = "" }
        } catch { }
        Add-WebConfiguration -PSPath $apphost -Location $location -Filter $authz `
            -Value @{ accessType = "Allow"; roles = ($AllowGroups -join ",") }
        Write-Ok ("Access limited to: " + ($AllowGroups -join ", "))
    } else {
        Write-Ok "Any signed-in domain user can open the dashboards"
    }
}

if ($EnableEditor -and -not $useWindowsAuth) {
    Write-Step "Enabling Windows sign-in for the dashboard editor"
    Set-WebConfigurationProperty -PSPath $apphost -Location $location -Filter "$authBase/windowsAuthentication" -Name enabled -Value $true
    Write-Ok "Windows Authentication on (anonymous viewing unchanged; the Viewer role decides who may view)"
}

# ---------------------------------------------------------------- start
Write-Step "Starting"
if (Test-Path $offline) { Remove-Item $offline -Force }
if ((Get-WebAppPoolState -Name $AppPoolName).Value -ne "Started") { Start-WebAppPool -Name $AppPoolName }
else { Restart-WebAppPool -Name $AppPoolName }
if ($NewSite -and (Get-WebsiteState -Name $SiteName).Value -ne "Started") { Start-Website -Name $SiteName }

# ---------------------------------------------------------------- smoke test
Write-Step "Checking $url"
$healthy = $false
for ($i = 0; $i -lt 10 -and -not $healthy; $i++) {
    Start-Sleep -Seconds 2
    try {
        $r = Invoke-WebRequest -Uri ($url + "api/dashboards") -UseBasicParsing -UseDefaultCredentials -TimeoutSec 10
        if ($r.StatusCode -eq 200) { $healthy = $true }
    } catch { }
}

Write-Host ""
if ($healthy) {
    Write-Host "LiveDashboards is running: $url" -ForegroundColor Green
} else {
    Write-Warn2 "The app didn't answer at $url yet. To troubleshoot:"
    Write-Warn2 "  1. Open $url in a browser on this server for the detailed error."
    Write-Warn2 "  2. Check Event Viewer > Windows Logs > Application (source 'IIS AspNetCore Module V2')."
    Write-Warn2 "  3. Set stdoutLogEnabled=""true"" in $InstallPath\web.config and read $InstallPath\logs\."
}
Write-Host ""
Write-Host "Remaining setup:" -ForegroundColor Cyan
Write-Host "  - Edit $InstallPath\appsettings.json: connection strings and tabs. Changes apply without a restart."
Write-Host "  - Give '$identity' read access to each database (see Grant-SqlAccess.sql)."
if (-not $ServiceAccount) {
    Write-Host "    If SQL Server is on another machine, grant access to this server's computer account"
    Write-Host "    (DOMAIN\$($env:COMPUTERNAME)`$) instead, or re-run with -ServiceAccount."
}
Write-Host "  - For HTTPS, see README-IIS.md."
if ($EnableEditor) {
    Write-Host "  - Dashboard editor: $($url)editor.html. Until an Admin is set, open it on this server"
    Write-Host "    (http://localhost/...) and add yourself under Security."
}
if (-not $useWindowsAuth) {
    Write-Host "  - Anyone who can reach this server can open the dashboards. Re-run with -WindowsAuth or -AllowGroups to require sign-in."
}
