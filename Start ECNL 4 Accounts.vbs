' Double-click: starts the 4 ECNL accounts on desktop 2, no cmd/PowerShell window. Sign-ins are kept in each account's profile.
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""C:\VisionTap\slotbrowser\ecnl-start-4.ps1""", 0, False
