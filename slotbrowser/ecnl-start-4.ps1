# ECNL: open the 4 accounts (A1-A4) on Windows desktop 2, hidden helpers, signed in (profiles keep the sign-ins).
# Started by "Start ECNL 4 Accounts.vbs" (no window). Safe to run again: accounts that already run are left alone.
$ErrorActionPreference = 'SilentlyContinue'
Set-Location $PSScriptRoot
$log = Join-Path $PSScriptRoot '..\state\ecnl-start.log'
function Log($m) { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') | $m" | Add-Content -Path $log }
Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class KB2{[DllImport("user32.dll")]public static extern void keybd_event(byte b,byte s,uint f,UIntPtr e);public static void Combo(byte k,uint ext){keybd_event(0x11,0,0,UIntPtr.Zero);keybd_event(0x5B,0,0,UIntPtr.Zero);keybd_event(k,0,ext,UIntPtr.Zero);keybd_event(k,0,ext|2,UIntPtr.Zero);keybd_event(0x5B,0,2,UIntPtr.Zero);keybd_event(0x11,0,2,UIntPtr.Zero);}}'
function Get-Desk {
  $k = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\VirtualDesktops'
  $ids = $k.VirtualDesktopIDs; $cur = $k.CurrentVirtualDesktop; $n = [int]($ids.Length / 16); $idx = 1
  for ($i = 0; $i -lt $n; $i++) { $seg = $ids[($i*16)..($i*16+15)]; if (-not (Compare-Object $seg $cur)) { $idx = $i + 1 } }
  return @{ idx = $idx; count = $n }
}
function Go-Desk($from, $to) {
  while ($from -lt $to) { [KB2]::Combo(0x27, 1); $from++; Start-Sleep -Milliseconds 700 }   # Ctrl+Win+Right
  while ($from -gt $to) { [KB2]::Combo(0x25, 1); $from--; Start-Sleep -Milliseconds 700 }   # Ctrl+Win+Left
}
$up = (& node ecnl-local-multi.js status | Select-String 'supervisor UP').Count
if ($up -ge 4) { Log 'all 4 accounts already running - nothing to do'; exit 0 }
$d = Get-Desk; $orig = $d.idx; Log "starting; on desktop $orig of $($d.count); $up of 4 already running"
if ($d.count -lt 2) { [KB2]::Combo(0x44, 0); Start-Sleep -Milliseconds 1200; $cur = 2 }   # Ctrl+Win+D = new desktop 2 and switch to it
else { Go-Desk $orig 2; $cur = 2 }
Start-Sleep -Milliseconds 1200
$env:VT_FORCE = '1'
& node ecnl-local-multi.js start 4 --grid 4 | Out-Null
Start-Sleep -Seconds 35
Go-Desk $cur $orig
Log ("done; back on desktop " + $orig)
