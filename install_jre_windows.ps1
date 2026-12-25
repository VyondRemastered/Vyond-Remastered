$owner = "VyondRemastered"; $repo = "font-libraries"; $branch = "windows"; $folder = "jre/win32"
$outDir = ".\"
New-Item -ItemType Directory -Force -Path $outDir
Invoke-RestMethod -Uri "https://api.github.com/repos/$owner/$repo/git/trees/${branch}?recursive=1" |
  Select-Object -ExpandProperty tree | Where-Object { $_.path -like "$folder/*" -and $_.type -eq "blob" } |
  ForEach-Object {
    $dest = Join-Path $outDir $_.path
    New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
    Invoke-WebRequest -Uri "https://raw.githubusercontent.com/$owner/$repo/$branch/$($_.path)" -OutFile $dest
  }   