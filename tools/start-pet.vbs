' Xilian desktop pet - silent launcher for the desktop shortcut
'
' Why this exists:
'   Pointing a .lnk shortcut directly at start-pet.cmd triggers Windows'
'   "Open File - Security Warning (Unknown Publisher)" because .cmd files
'   cannot carry a Microsoft-trusted code signature, and leaves a black
'   console window open while the pet runs.
'   Pointing the shortcut at Microsoft-signed wscript.exe with this script
'   as its argument avoids the security warning AND hides the console window.
'
' ASCII-only on purpose: WScript.ScriptFullName returns Unicode (UTF-16),
' so Chinese characters in the repo path work reliably without needing a BOM.
Option Explicit

Dim fso, sh, toolsDir, repoDir, cmdPath, q
q = Chr(34)
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

toolsDir = fso.GetParentFolderName(WScript.ScriptFullName)
repoDir = fso.GetParentFolderName(toolsDir)
cmdPath = fso.BuildPath(repoDir, "start-pet.cmd")

If Not fso.FileExists(cmdPath) Then
  MsgBox "Cannot find start-pet.cmd at:" & vbCrLf & cmdPath, vbExclamation, "Xilian Pet"
  WScript.Quit 1
End If

sh.CurrentDirectory = repoDir
' Pass --silent so start-pet.cmd never blocks on `pause` inside a hidden window.
' WindowStyle = 0 (hidden), bWaitOnReturn = False (return immediately; pet keeps running).
sh.Run "cmd.exe /c " & q & q & cmdPath & q & " --silent" & q, 0, False
