import { readFileSync, writeFileSync } from 'node:fs';
const file='scripts/windows-uia.ps1';
const src=readFileSync(file,'utf8');
const marker="  $Result['traceMeta'] = $traceMeta";
if(src.split(marker).length!==2)throw Error('probe anchor');
writeFileSync(file,src.replace(marker,()=>marker+'\n'+String.raw`
  if ($metaType -eq 'ListItem' -or ($null -ne $stateAfter -and $stateAfter['isSelected'])) {
    try {
      $e = $Element
      $list = @("popup=$focusInPopup","type=$metaType","class=$winClass","post=$($stateAfter['isSelected'])")
      for($hop=0;$hop -lt 6 -and $null -ne $e;$hop++) {
        $ex=$null
        $ct = Get-ControlTypeName $e.Current.ControlType
        $st = if ($e.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$ex)) { $ex.Current.ExpandCollapseState.ToString() } else { '' }
        $list += "$ct/$st"
        $e = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($e)
      }
      $Result['choiceInspect'] = $list
    } catch { $Result['choiceInspect'] = @('probe-failed') }
  }
`));