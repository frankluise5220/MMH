param(
  [string]$Query,
  [string]$Slug,
  [int]$MaxRounds = 80
)
$ErrorActionPreference = "Continue"
$cli = "C:\Users\jsbyf\AppData\Roaming\npm\node_modules\@playwright\cli\playwright-cli.js"
Set-Location e:/fs/wiseme

$collect = 'JSON.stringify(Array.from(document.querySelectorAll("tr.zA")).map(r=>[Array.from(r.querySelectorAll("td")).map(x=>x.innerText.split("\n").join(" ").trim()).join(" | "),Array.from(r.querySelectorAll("span[email]")).map(s=>s.getAttribute("email")).join(",")]))'
$scroll  = '(()=>{const a=Array.from(document.querySelectorAll("div")).filter(x=>x.scrollHeight>x.clientHeight+200 && x.clientHeight>300);const t=a[a.length-1];if(!t)return "no";t.scrollTop=t.scrollHeight-1200;return "ok"})()'

function Invoke-Eval([string]$js) {
  $o = & node $cli eval $js 2>&1
  return ($o -join "`n")
}

function Get-ResultJson([string]$raw) {
  $lines = $raw -split "`r?`n"
  $in = $false
  $buf = New-Object System.Collections.ArrayList
  foreach ($l in $lines) {
    if ($l -match '^### Result') { $in = $true; continue }
    if ($in -and $l -match '^### Ran Playwright') { break }
    if ($in) { [void]$buf.Add($l) }
  }
  return (($buf -join "`n").Trim())
}

& node $cli goto ("https://mail.google.com/mail/u/0/#search/" + [uri]::EscapeDataString($Query)) | Out-Null
Start-Sleep -Seconds 6

$file = "e:/fs/wiseme/tmp-gmail/harvest-$Slug.jsonl"
if (Test-Path $file) { Remove-Item $file -Force }
$seen = @{}
$lastNew = 0
$stall = 0
for ($i = 0; $i -lt $MaxRounds; $i++) {
  $raw = Invoke-Eval $collect
  $sj = Get-ResultJson $raw
  $added = 0
  if ($sj -and $sj.StartsWith('"')) {
    try {
      $inner = $sj | ConvertFrom-Json
      $arr = $inner | ConvertFrom-Json
      foreach ($row in $arr) {
        $cells = $row[0]
        $em = $row[1]
        $key = "$em`t$cells"
        if (-not $seen.ContainsKey($key)) {
          $seen[$key] = 1
          $line = ($em + "`t" + $cells)
          Add-Content -Path $file -Value $line -Encoding utf8
          $added++
        }
      }
    } catch { Write-Output ("PARSE_ERR " + $_.Exception.Message) }
  }
  if ($added -eq 0) { $stall++ } else { $stall = 0 }
  & node $cli eval $scroll | Out-Null
  Start-Sleep -Milliseconds 2200
  if ($stall -ge 6) { break }
}
$n = (Get-Content $file -ErrorAction SilentlyContinue | Measure-Object).Count
Write-Output "DONE $Slug rows=$n rounds=$i"
