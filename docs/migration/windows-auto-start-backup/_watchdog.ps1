$ErrorActionPreference = 'SilentlyContinue'
while ($true) {
  $listening = netstat -ano | Select-String ':3003.*LISTENING'
  if (!$listening) {
    $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    Write-Output "[$ts] Server down ? restarting..."
    $env:PORT = '3003'
    $p = Start-Process -FilePath "node" -ArgumentList "backend/server.js" -WorkingDirectory "C:\apps\rental_messaging" -RedirectStandardOutput "C:\apps\rental_messaging\_server_out.log" -RedirectStandardError "C:\apps\rental_messaging\_server_err.log" -WindowStyle Hidden -PassThru
    Set-Content -Path "C:\apps\rental_messaging\_server.pid" -Value $p.Id
    Start-Sleep -Seconds 8
    $ts2 = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    Write-Output "[$ts2] Server restarted (PID $($p.Id))"
  }
  Start-Sleep -Seconds 15
}
