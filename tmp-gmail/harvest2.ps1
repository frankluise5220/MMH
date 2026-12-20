param(
  [string]$Query,
  [string]$Slug,
  [int]$MaxRounds = 40
)
$ErrorActionPreference = "Continue"
$cli = "C:\Users\jsbyf\AppData\Roaming\npm\node_modules\@playwright\cli\playwright-cli.js"
Set-Location e:/fs/wiseme

$collect = Get-Content -Raw "e:/fs/wiseme/tmp-gmail/collect.js"
$scroll  = Get-Content -Raw "e:/fs/wiseme/tmp-gmail/scroll.js"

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

$url = "https://mail.google.com/mail/u/0/#search/" + [uri]::EscapeDataString($Query)
& node $cli goto $url | Out-Null
Start-Sleep -Seconds 8

$file = "e:/fs/wiseme/tmp-gmail/harvest-$Slug.jsonl"
if (Test-Path $file) { Remove-Item $file -Force }
$seen = @{}
$stall = 0
$i = 0
for (; $i -lt $MaxRounds; $i++) {
  $raw = (& node $cli eval $collect 2>&1) -join "`n"
  $sj = Get-ResultJson $raw
  $added = 0
  if ($sj -and $sj.StartsWith('"')) {
    try {
      $inner = $sj | ConvertFrom-Json
      $arr = $inner | ConvertFrom-Json
      foreach ($row in $arr) {
        $cells = $row[0]; $em = $row[1]
        $key = "$em`t$cells"
        if (-not $seen.ContainsKey($key)) {
          $seen[$key] = 1
          Add-Content -Path $file -Value ($em + "`t" + $cells) -Encoding utf8
          $added++
        }
      }
    } catch { Write-Output ("PARSE_ERR " + $_.Exception.Message) }
  } elseif ($sj) {
    Write-Output ("NOJSON " + $sj.Substring(0, [Math]::Min(80, $sj.Length)))
  }
  Write-Output ("round $i added=$added total=" + $seen.Count)
  if ($added -eq 0) { $stall++ } else { $stall = 0 }
  & node $cli eval $scroll | Out-Null
  Start-Sleep -Milliseconds 2200
  if ($stall -ge 6) { break }
}
$n = (Get-Content $file -ErrorAction SilentlyContinue | Measure-Object).Count
Write-Output "DONE $Slug rows=$n rounds=$i"
