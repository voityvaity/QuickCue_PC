# Run on a disposable Windows CI runner after electron-builder has created the installer.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$setup = @(Get-ChildItem (Join-Path $root 'dist') -Filter 'Python-Junior-Mock-Setup-*.exe' -File)
if ($setup.Count -ne 1) { throw 'Expected exactly one installer' }
$install = Start-Process -FilePath $setup[0].FullName -ArgumentList '/S','/currentuser' -PassThru -Wait
if ($install.ExitCode -ne 0) { throw "Silent installation failed: $($install.ExitCode)" }
$shell = New-Object -ComObject WScript.Shell
$expected = (Get-FileHash (Join-Path $root 'assets\quickcue-graphite.ico') -Algorithm SHA256).Hash
foreach ($folder in @('DesktopDirectory','Programs')) {
    $directory = [Environment]::GetFolderPath($folder)
    if (-not $directory) { throw "Missing shell folder: $folder" }
    $linkPath = Join-Path $directory 'Python Junior Mock.lnk'
    if (-not (Test-Path -LiteralPath $linkPath)) { throw "Missing shortcut: $linkPath" }
    $link = $shell.CreateShortcut($linkPath)
    if (-not (Test-Path -LiteralPath $link.TargetPath -PathType Leaf)) { throw "Invalid target: $($link.TargetPath)" }
    $expectedIcon = Join-Path (Split-Path -Parent $link.TargetPath) 'resources\quickcue-shortcut-v2.ico'
    $icon = $link.IconLocation -replace ',\s*0$',''
    if ($icon -ine $expectedIcon) { throw "Wrong icon path: $($link.IconLocation)" }
    if ((Get-FileHash -LiteralPath $icon -Algorithm SHA256).Hash -ne $expected) { throw "Wrong installed icon contents: $icon" }
    Write-Host "Verified installed $folder shortcut target and icon SHA256."
}
