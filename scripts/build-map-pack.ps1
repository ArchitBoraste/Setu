<#
.SYNOPSIS
  Builds one area's offline map pack: a PMTiles file cut from the Protomaps
  basemap to the area's box, placed where the server serves it.

.DESCRIPTION
  Runs `pmtiles extract` (go-pmtiles, https://github.com/protomaps/go-pmtiles)
  on a daily Protomaps basemap build, which it reads over HTTP range requests:
  only the tiles inside the box are downloaded, never the 140 GB planet.

  The result goes to MAP_PACK_DIR\<areaId>.pmtiles (MAP_PACK_DIR from
  server\.env, default server\data\maps). It is written under a temporary name
  first and renamed into place only once complete, so phones never download a
  half-written pack. Phones see the new version (size + modified time) the next
  time they open the Map screen online, and offer "Update".

  Map data (c) OpenStreetMap contributors (ODbL), tiles by Protomaps. The Map
  screen shows that attribution; keep it if you change the source.

  See CLAUDE.md, "QR cards and map packs".

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\build-map-pack.ps1 -AreaId 6f1c... -West 73.80 -South 18.44 -East 73.88 -North 18.49

.EXAMPLE
  # pmtiles.exe not on PATH, and a fixed build for a reproducible pack:
  powershell -ExecutionPolicy Bypass -File scripts\build-map-pack.ps1 -AreaId 6f1c... -West 73.80 -South 18.44 -East 73.88 -North 18.49 -Pmtiles C:\tools\pmtiles.exe -Source https://build.protomaps.com/20261210.pmtiles
#>
param(
  [Parameter(Mandatory = $true)][string]$AreaId,
  [Parameter(Mandatory = $true)][double]$West,
  [Parameter(Mandatory = $true)][double]$South,
  [Parameter(Mandatory = $true)][double]$East,
  [Parameter(Mandatory = $true)][double]$North,
  # 15 shows every street and building outline; each zoom level above it
  # roughly quadruples the pack for little a field worker needs.
  [ValidateRange(0, 15)][int]$MaxZoom = 15,
  # A basemap build URL or local file. Empty: the newest daily build.
  [string]$Source = "",
  # go-pmtiles. Not part of the repository: download it from its releases page.
  [string]$Pmtiles = "pmtiles",
  # Where the server reads packs. Empty: MAP_PACK_DIR from server\.env.
  [string]$OutDir = "",
  # Only count the tiles and bytes; download nothing.
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$invariant = [System.Globalization.CultureInfo]::InvariantCulture

# Same rules as server/maps/mapRules.js (isAreaId, validateBbox).
if ($AreaId -notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') {
  throw "AreaId must be the area's id (a UUID), as the admin panel shows it."
}
$AreaId = $AreaId.ToLowerInvariant()
if ($West -lt -180 -or $East -gt 180 -or $South -lt -85.051129 -or $North -gt 85.051129) {
  throw "The box is outside the map: longitudes -180..180, latitudes -85.05..85.05."
}
if ($West -ge $East -or $South -ge $North) {
  throw "West must be less than East, and South less than North."
}
if (($East - $West) -gt 0.5 -or ($North - $South) -gt 0.5) {
  throw "The box is more than 0.5 degrees (about 50 km) across. A pack is for one village or ward."
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$serverDir = Join-Path $repoRoot "server"

if ($OutDir -eq "") {
  $OutDir = "data/maps"
  $envFile = Join-Path $serverDir ".env"
  if (Test-Path $envFile) {
    foreach ($line in Get-Content $envFile) {
      if ($line -match '^\s*MAP_PACK_DIR\s*=\s*(.*?)\s*$' -and $Matches[1] -ne "") {
        $OutDir = $Matches[1].Trim('"', "'")
      }
    }
  }
}
# A relative MAP_PACK_DIR is relative to the server folder, as server/config/env.js reads it.
if (-not [System.IO.Path]::IsPathRooted($OutDir)) { $OutDir = Join-Path $serverDir $OutDir }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path $OutDir).Path

if ($Source -eq "") {
  Write-Host "Finding the newest Protomaps basemap build..."
  $builds = Invoke-RestMethod -Uri "https://build-metadata.protomaps.dev/builds.json"
  $latest = $builds | Sort-Object -Property key | Select-Object -Last 1
  $Source = "https://build.protomaps.com/" + $latest.key
}

$bbox = [string]::Join(",", @(
  $West.ToString($invariant), $South.ToString($invariant), $East.ToString($invariant), $North.ToString($invariant)
))
$final = Join-Path $OutDir "$AreaId.pmtiles"
$partial = "$final.partial"

Write-Host "Source:   $Source"
Write-Host "Box:      $bbox (west,south,east,north), zoom 0-$MaxZoom"
Write-Host "Pack:     $final"

$arguments = @("extract", $Source, $partial, "--bbox=$bbox", "--maxzoom=$MaxZoom")
if ($DryRun) { $arguments += "--dry-run" }
& $Pmtiles @arguments
if ($LASTEXITCODE -ne 0) {
  if (Test-Path $partial) { Remove-Item -Force $partial }
  throw "pmtiles extract failed (exit code $LASTEXITCODE). Nothing was changed."
}
if ($DryRun) { return }

# The server refuses a file whose header is not PMTiles v3; check it here
# too, so a bad pack never replaces a good one.
$stream = [System.IO.File]::OpenRead($partial)
try {
  $header = New-Object byte[] 8
  [void]$stream.Read($header, 0, 8)
} finally {
  $stream.Dispose()
}
if ([System.Text.Encoding]::ASCII.GetString($header, 0, 7) -ne "PMTiles" -or $header[7] -ne 3) {
  Remove-Item -Force $partial
  throw "The extract is not a PMTiles v3 file. Nothing was changed."
}

Move-Item -Force -Path $partial -Destination $final
$megabytes = (Get-Item $final).Length / 1MB
Write-Host ("Done: {0} ({1} MB). Phones offer it the next time they open the Map screen online." -f $final, $megabytes.ToString("0.0", $invariant))
