param(
  [Parameter(Mandatory = $true)][ValidateSet('wait', 'install', 'cancel', 'inspect')][string]$Action,
  [Parameter(Mandatory = $true)][string]$ProfileDir,
  [string]$Path,
  [int]$TimeoutSec = 25
)

# Native "Select the extension directory" driver for Chrome's Load unpacked command.
# It only ever touches a picker owned by a Chrome process launched with -ProfileDir,
# so the user's own browser windows/dialogs are never targeted.
$code = @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class RestartPicker {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, string l);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, StringBuilder l, int n);

  public static IntPtr Child(IntPtr parent, string cls, int id) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(parent, (h, l) => {
      var cn = new StringBuilder(128);
      GetClassName(h, cn, 128);
      if (cn.ToString() == cls && GetDlgCtrlID(h) == id) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  public static bool IsPickerWindow(IntPtr h) {
    var cn = new StringBuilder(128);
    GetClassName(h, cn, 128);
    if (cn.ToString() != "#32770") return false;
    var title = new StringBuilder(512);
    GetWindowText(h, title, 512);
    if (title.ToString().ToLowerInvariant().Contains("extension directory")) return true;
    // Localised fallback: the shell folder picker shape.
    return Child(h, "Edit", 1152) != IntPtr.Zero && Child(h, "Button", 1) != IntPtr.Zero;
  }

  public static List<IntPtr> Candidates() {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      if (IsWindowVisible(h) && IsPickerWindow(h)) list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static uint PidOf(IntPtr h) {
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    return pid;
  }

  public static string Text(IntPtr h) {
    var sb = new StringBuilder(2048);
    SendMessage(h, 0x000D, (IntPtr)2048, sb, 2048);
    return sb.ToString();
  }
}
'@
Add-Type -TypeDefinition $code

function ConvertTo-NormalPath([string]$value) {
  if (-not $value) { return '' }
  return ($value -replace '/', '\').ToLowerInvariant()
}

$profileNorm = ConvertTo-NormalPath $ProfileDir

function Get-OwnedDialog {
  foreach ($handle in [RestartPicker]::Candidates()) {
    $ownerPid = [RestartPicker]::PidOf($handle)
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$ownerPid" -ErrorAction SilentlyContinue
    if (-not $proc -or -not $proc.CommandLine) { continue }
    if ((ConvertTo-NormalPath $proc.CommandLine).Contains($profileNorm)) { return $handle }
  }
  return [IntPtr]::Zero
}

function Wait-OwnedDialog([int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    $handle = Get-OwnedDialog
    if ($handle -ne [IntPtr]::Zero) { return $handle }
    Start-Sleep -Milliseconds 300
  }
  return [IntPtr]::Zero
}

$dlg = Wait-OwnedDialog $TimeoutSec
if ($dlg -eq [IntPtr]::Zero) {
  Write-Output 'DIALOG_ABSENT'
  exit 3
}

$edit = [RestartPicker]::Child($dlg, 'Edit', 1152)
$select = [RestartPicker]::Child($dlg, 'Button', 1)
$cancel = [RestartPicker]::Child($dlg, 'Button', 2)

switch ($Action) {
  'wait' {
    Write-Output ("DIALOG_PRESENT hwnd={0}" -f $dlg)
    exit 0
  }
  'inspect' {
    $ownerPid = [RestartPicker]::PidOf($dlg)
    Write-Output ("DIALOG_PRESENT hwnd={0} owner={1} edit={2} select={3} cancel={4}" -f $dlg, $ownerPid, $edit, $select, $cancel)
    Write-Output ("FOLDER_EDIT='{0}'" -f ([RestartPicker]::Text($edit)))
    exit 0
  }
  'cancel' {
    [void][RestartPicker]::SendMessage($cancel, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 800
    Write-Output ("DIALOG_CANCELLED stillOpen={0}" -f ([RestartPicker]::IsWindow($dlg)))
    exit 0
  }
  'install' {
    if (-not $Path) { Write-Output 'MISSING_PATH'; exit 2 }
    if ($edit -eq [IntPtr]::Zero -or $select -eq [IntPtr]::Zero) { Write-Output 'PICKER_CONTROLS_MISSING'; exit 6 }
    $wanted = ConvertTo-NormalPath $Path
    $applied = $false
    for ($i = 0; $i -lt 2 -and -not $applied; $i++) {
      [void][RestartPicker]::SendMessage($edit, 0x000C, [IntPtr]::Zero, $Path)
      Start-Sleep -Milliseconds 300
      $current = ConvertTo-NormalPath ([RestartPicker]::Text($edit))
      if ($current -eq $wanted) { $applied = $true }
    }
    if (-not $applied) {
      Write-Output ("FOLDER_EDIT_MISMATCH '{0}'" -f ([RestartPicker]::Text($edit)))
      exit 5
    }
    # The classic shell folder picker accepts the path on the first confirm; a
    # second confirm is attempted in case the first navigated into the folder.
    for ($i = 0; $i -lt 2; $i++) {
      [void][RestartPicker]::SendMessage($select, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
      Start-Sleep -Milliseconds 1200
      if (-not [RestartPicker]::IsWindow($dlg)) {
        Write-Output 'DIALOG_INSTALLED'
        exit 0
      }
    }
    Write-Output 'DIALOG_STILL_OPEN'
    exit 4
  }
}
