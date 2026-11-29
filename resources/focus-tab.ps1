# Brings a Claude Code session's window forward.
#   -App terminal (default): focuses the Windows Terminal tab whose title contains one of the '|'-separated -Match strings.
#   -App vscode: brings forward the VS Code window whose title contains one of the -Match strings (its folder).
#   -App desktop: brings forward the Claude desktop app.
# Exit codes: 0 = exact tab/window focused, 2 = no match but a window of that app was brought forward, 1 = nothing found.
#   -Processes 'A,B': process names to look in for vscode/desktop (defaults: VS Code and its forks / Claude).
param([string]$Match = '', [string]$App = 'terminal', [string]$Processes = '')
$procList = @($Processes -split ',' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Namespace Huddle -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
'@

$AE = [System.Windows.Automation.AutomationElement]
$Scope = [System.Windows.Automation.TreeScope]
$matches_ = @($Match -split '\|' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })

function Bring-Forward($window) {
  $h = [IntPtr]$window.Current.NativeWindowHandle
  if ([Huddle.Win]::IsIconic($h)) { [Huddle.Win]::ShowWindow($h, 9) | Out-Null }
  # A synthetic Alt tap lets this process take the foreground (Windows foreground-lock rule).
  [Huddle.Win]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
  [Huddle.Win]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
  [Huddle.Win]::SetForegroundWindow($h) | Out-Null
}

# Top-level windows that belong to any process with one of these names.
function Get-AppWindows([string[]]$names) {
  $ids = @(Get-Process -Name $names -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
  if ($ids.Count -eq 0) { return @() }
  @($AE::RootElement.FindAll($Scope::Children, [System.Windows.Automation.Condition]::TrueCondition) |
    Where-Object { $ids -contains $_.Current.ProcessId -and $_.Current.Name })
}

# Brings forward the first window whose title contains a -Match string, else the first window.
function Focus-ByTitle($windows, [string]$label) {
  if ($windows.Count -eq 0) { Write-Output 'none'; exit 1 }
  foreach ($m in $matches_) {
    foreach ($w in $windows) {
      $name = $w.Current.Name
      if ($name.IndexOf($m, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        Bring-Forward $w
        Write-Output "${label}:$name"
        exit 0
      }
    }
  }
  Bring-Forward $windows[0]
  Write-Output ("${label}-window; titles=" + (($windows | ForEach-Object { "[$($_.Current.Name)]" }) -join ' '))
  exit 2
}

if ($App -eq 'vscode') {
  $names = if ($procList.Count) { $procList } else { @('Code', 'Code - Insiders', 'Cursor', 'Windsurf', 'Antigravity') }
  Focus-ByTitle (Get-AppWindows $names) 'vscode'
}

if ($App -eq 'desktop') {
  # The CLI is also claude.exe but has no window, so only the desktop app's window shows up here.
  $windows = Get-AppWindows $(if ($procList.Count) { $procList } else { @('Claude') })
  if ($windows.Count -eq 0) { Write-Output 'none'; exit 1 }
  Bring-Forward $windows[0]
  Write-Output "desktop:$($windows[0].Current.Name)"
  exit 0
}

$byClass = New-Object System.Windows.Automation.PropertyCondition($AE::ClassNameProperty, 'CASCADIA_HOSTING_WINDOW_CLASS')
$windows = @($AE::RootElement.FindAll($Scope::Children, $byClass))
if ($windows.Count -eq 0) { Write-Output 'none'; exit 1 }

$isTab = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)

foreach ($m in $matches_) {
  foreach ($w in $windows) {
    foreach ($tab in @($w.FindAll($Scope::Descendants, $isTab))) {
      $name = $tab.Current.Name
      if ($name -and $name.IndexOf($m, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $sel = $tab.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
        $sel.Select()
        Bring-Forward $w
        Write-Output "tab:$name"
        exit 0
      }
    }
  }
}

$names = foreach ($w in $windows) { foreach ($tab in @($w.FindAll($Scope::Descendants, $isTab))) { $tab.Current.Name } }
Bring-Forward $windows[0]
Write-Output ("window; tabs=" + (($names | ForEach-Object { "[$_]" }) -join ' '))
exit 2
