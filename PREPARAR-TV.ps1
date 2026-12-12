# Preparación de UNA sola vez desde la PC: instala Termux en el Chromecast y deja el control corriendo dentro de la TV.
# Uso:  powershell -ExecutionPolicy Bypass -File PREPARAR-TV.ps1 -TvIp 192.168.1.50
param([Parameter(Mandatory = $true)][string]$TvIp)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$dev = if ($TvIp -match ':') { $TvIp } else { "${TvIp}:5555" }

function Find-Adb {
  $c = @("$here\platform-tools\adb.exe", "$env:LOCALAPPDATA\Microsoft\WinGet\Links\adb.exe", "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe")
  foreach ($p in $c) { if (Test-Path $p) { return $p } }
  $g = Get-Command adb -ErrorAction SilentlyContinue; if ($g) { return $g.Source }
  $w = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter adb.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($w) { return $w.FullName }
  return $null
}
$adb = Find-Adb
if (-not $adb) { throw 'No encontré adb. Instalalo con: winget install --id Google.PlatformTools --exact' }
function A { & $adb -s $dev @args }

Write-Host ">> Conectando a la TV $TvIp..."
$ip = $TvIp.Split(':')[0]
function Test-Dev($s) { ((& $adb devices) -join "`n") -match ([regex]::Escape($s) + '\s+device') }
$found = $null
foreach ($line in (& $adb devices)) { if ($line -match '^(\S+)\s+device$' -and ($line -match [regex]::Escape($ip) -or $line -match '_adb-tls-connect')) { $found = $Matches[1]; break } }
if (-not $found) {
  & $adb connect $dev | Out-Null
  if (Test-Dev $dev) { $found = $dev }
  else {
    foreach ($line in (& $adb mdns services)) {
      if ($line -match '_adb-tls-connect\._tcp\.?\s+([\d.]+):(\d+)' -and $Matches[1] -eq $ip) { $s = "$($Matches[1]):$($Matches[2])"; & $adb connect $s | Out-Null; if (Test-Dev $s) { $found = $s } }
    }
  }
}
if (-not $found) { throw 'La TV no aceptó la conexión. Revisá la depuración inalámbrica (vinculá con: adb pair IP:PUERTO CODIGO).' }
$dev = $found
Write-Host "   conectado: $dev"

# --- Bajar Termux y Termux:Boot (versiones oficiales de GitHub, misma firma) ---
$dl = Join-Path $here 'descargas'; New-Item -ItemType Directory -Force $dl | Out-Null
function Get-Apk($repo, $pattern) {
  $rel = Invoke-RestMethod "https://api.github.com/repos/$repo/releases/latest" -Headers @{ 'User-Agent' = 'tv-remote' }
  $asset = $rel.assets | Where-Object { $_.name -match $pattern } | Select-Object -First 1
  if (-not $asset) { throw "No encontré el APK en $repo" }
  $out = Join-Path $dl $asset.name
  if (-not (Test-Path $out)) { Write-Host "   bajando $($asset.name)..."; Invoke-WebRequest $asset.browser_download_url -OutFile $out -UseBasicParsing }
  return $out
}
Write-Host '>> Descargando Termux...'
$abi = ((A shell getprop ro.product.cpu.abi) -join '').Trim()
$termux = try { Get-Apk 'termux/termux-app' ([regex]::Escape("_$abi.apk") + '$') } catch { Get-Apk 'termux/termux-app' 'universal\.apk$' }
$boot = Get-Apk 'termux/termux-boot' '\.apk$'

$installed = (A shell pm list packages) -join "`n"
if ($installed -notmatch 'package:com\.termux\r?$' -and $installed -notmatch 'package:com\.termux\s') { Write-Host '>> Instalando Termux en la TV...'; A install -r $termux | Out-Host }
if ($installed -notmatch 'com\.termux\.boot') { Write-Host '>> Instalando Termux:Boot en la TV...'; A install -r $boot | Out-Host }

# --- Copiar el control a la TV ---
Write-Host '>> Copiando archivos a la TV...'
$sh = Join-Path $here 'instalar-tv.sh'
[IO.File]::WriteAllText($sh, ((Get-Content $sh -Raw) -replace "`r`n", "`n"))   # fin de línea Unix
A shell 'rm -rf /sdcard/Download/tv-remote; mkdir -p /sdcard/Download/tv-remote' | Out-Null
[IO.File]::WriteAllText("$here\boot.sh", ((Get-Content "$here\boot.sh" -Raw) -replace "`r`n", "`n"))
A push "$here\server.js" "$here\apkinfo.js" "$here\instalar-tv.sh" "$here\boot.sh" /sdcard/Download/tv-remote/ | Out-Host
A push "$here\public" /sdcard/Download/tv-remote/ | Out-Host
# Permiso de almacenamiento para que Termux lea esos archivos
A shell 'pm grant com.termux android.permission.READ_EXTERNAL_STORAGE; pm grant com.termux android.permission.WRITE_EXTERNAL_STORAGE; appops set com.termux MANAGE_EXTERNAL_STORAGE allow' 2>$null | Out-Null
# Que Android no duerma a Termux
A shell 'dumpsys deviceidle whitelist +com.termux; dumpsys deviceidle whitelist +com.termux.boot' 2>$null | Out-Null

# Abrir Termux:Boot una vez (lo registra para el arranque automático)
A shell 'monkey -p com.termux.boot -c android.intent.category.LAUNCHER 1' 2>$null | Out-Null
Start-Sleep 3

Write-Host '>> Abriendo Termux (la primera vez tarda ~30 s en prepararse)...'
A shell 'monkey -p com.termux -c android.intent.category.LAUNCHER 1' 2>$null | Out-Null
Start-Sleep 35
A shell "input text 'bash%s/sdcard/Download/tv-remote/instalar-tv.sh'" | Out-Null
A shell 'input keyevent 66' | Out-Null

Write-Host ''
Write-Host '>> Instalando dentro de la TV (tarda 2-5 minutos). Mirá la pantalla de la TV.'
Write-Host '   Cuando aparezca "¿Permitir depuración?", marcá "Permitir siempre" y aceptá con el control.'
Write-Host ''
Write-Host "   Después, en el celular abrí:  http://${TvIp}:3000" -ForegroundColor Green
Write-Host ''
Write-Host '   Si en la TV no se escribió el comando solo, escribí en Termux:'
Write-Host '   bash /sdcard/Download/tv-remote/instalar-tv.sh'
