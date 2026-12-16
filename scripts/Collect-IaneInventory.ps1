#Requires -RunAsAdministrator
<#
  Coleta local para o inventario OCS. Nao reinicia o PC nem altera o RustDesk.
  Configure as consultas de registro descritas em docs/ocs-rustdesk.md.
#>
[CmdletBinding()]
param([string]$RustDeskPath = '')

$ErrorActionPreference = 'Stop'
$lastBoot = [DateTimeOffset](Get-CimInstance -ClassName Win32_OperatingSystem).LastBootUpTime
$collectedAt = [DateTimeOffset]::Now.ToString('o')
$rustDeskId = ''

if (-not $RustDeskPath) {
    $candidates = @(
        (Join-Path $env:ProgramFiles 'RustDesk\rustdesk.exe')
    )
    if (${env:ProgramFiles(x86)}) {
        $candidates += Join-Path ${env:ProgramFiles(x86)} 'RustDesk\rustdesk.exe'
    }
    $RustDeskPath = $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}

if ($RustDeskPath -and (Test-Path -LiteralPath $RustDeskPath -PathType Leaf)) {
    $process = New-Object System.Diagnostics.Process
    try {
        $process.StartInfo.FileName = (Resolve-Path -LiteralPath $RustDeskPath).Path
        $process.StartInfo.Arguments = '--get-id'
        $process.StartInfo.UseShellExecute = $false
        $process.StartInfo.CreateNoWindow = $true
        $process.StartInfo.RedirectStandardOutput = $true
        $process.StartInfo.RedirectStandardError = $true
        [void]$process.Start()
        $outputTask = $process.StandardOutput.ReadToEndAsync()
        $errorTask = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(5000)) {
            $process.Kill()
            $process.WaitForExit()
            Write-Warning 'O RustDesk nao retornou o ID em 5 segundos.'
        } else {
            $candidateId = ($outputTask.GetAwaiter().GetResult() -replace '\s', '')
            if ($process.ExitCode -eq 0 -and $candidateId -match '^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$') {
                $rustDeskId = $candidateId
            }
        }
    } catch {
        Write-Warning 'Nao foi possivel consultar o ID RustDesk. A data de inicializacao sera coletada.'
    } finally { $process.Dispose() }
}

# Escreve nas duas visoes para agentes OCS de 32 e de 64 bits.
$views = @([Microsoft.Win32.RegistryView]::Registry32)
if ([Environment]::Is64BitOperatingSystem) { $views += [Microsoft.Win32.RegistryView]::Registry64 }
foreach ($view in $views) {
    $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, $view)
    try {
        $key = $baseKey.CreateSubKey('SOFTWARE\IANE\Inventory')
        try {
            $key.SetValue('LastBootUpTime', $lastBoot.ToString('o'), [Microsoft.Win32.RegistryValueKind]::String)
            $key.SetValue('CollectedAt', $collectedAt, [Microsoft.Win32.RegistryValueKind]::String)
            $key.SetValue('RustDeskID', $rustDeskId, [Microsoft.Win32.RegistryValueKind]::String)
        } finally { $key.Dispose() }
    } finally { $baseKey.Dispose() }
}
Write-Output 'Coleta IANE atualizada. Os dados serao enviados no proximo inventario OCS.'
