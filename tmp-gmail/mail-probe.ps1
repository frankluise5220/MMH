$ErrorActionPreference = "Continue"
$pw = "C:\Users\jsbyf\AppData\Roaming\npm\playwright-cli.cmd"
Set-Location e:/fs/wiseme

$q = "subject:(电子账单 OR 电子对账单 OR 账单) after:2008/1/1"
& $pw goto ("https://mail.google.com/mail/u/0/#search/" + [uri]::EscapeDataString($q)) | Out-Null
Start-Sleep -Seconds 6

$collect = 'JSON.stringify(Array.from(document.querySelectorAll("tr.zA")).map(r=>[Array.from(r.querySelectorAll("td")).map(x=>x.innerText.split("\n").join(" ").trim()).join("|"),Array.from(r.querySelectorAll("span[email]")).map(s=>s.getAttribute("email")).join(",")]))'
$scroll = '(()=>{const a=Array.from(document.querySelectorAll("div")).filter(x=>x.scrollHeight>x.clientHeight+200&&x.clientHeight>300);const t=a[a.length-1];if(!t)return "no";t.scrollTop=t.scrollHeight;return t.scrollTop+"/"+t.scrollHeight})()'

$r1 = (& $pw eval $collect 2>&1) -join "`n"
$r1 | Out-File -FilePath e:/fs/wiseme/tmp-gmail/probe4.txt -Encoding utf8
Write-Output ("ROWS_JSON_START" + $r1.Substring(0, [Math]::Min(700, $r1.Length)))
$r2 = (& $pw eval $scroll 2>&1) -join "`n"
Write-Output ("SCROLL: " + $r2)
