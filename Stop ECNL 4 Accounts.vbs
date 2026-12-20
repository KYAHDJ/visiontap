' Double-click: stops the 4 ECNL accounts (answerers, supervisors, their browsers, the keep-awake). Sign-ins stay saved. No window.
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command ""Set-Location 'C:\VisionTap\slotbrowser'; node ecnl-local-multi.js stop --browsers""", 0, False
