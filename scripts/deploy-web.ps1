# Builds the web pages and uploads them to the S3 bucket behind CloudFront.
# YOU run this (it uploads to AWS), after `terraform apply` created the bucket and CloudFront.
# Run it from the project root in PowerShell:
#
#   .\scripts\deploy-web.ps1
#
# Needs: terraform and the AWS CLI on PATH (default profile), and `npm install` done.
# It never touches /config.json: Terraform owns that file.
param(
  [string]$Region = "eu-north-1",
  [string]$TerraformDir = "infra"
)
$ErrorActionPreference = "Stop"

# Native programs (terraform, aws, npm) do not stop the script on failure by themselves; check each one.
function Assert-LastCommand([string]$what) {
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)" }
}

# The right Content-Type for each file. Set explicitly because on Windows the AWS CLI guesses types
# from the registry, and a .js file sent as text/plain would be refused by the browser (nosniff).
$contentTypes = @{
  ".html"  = "text/html; charset=utf-8"
  ".js"    = "text/javascript; charset=utf-8"
  ".css"   = "text/css; charset=utf-8"
  ".svg"   = "image/svg+xml"
  ".png"   = "image/png"
  ".ico"   = "image/x-icon"
  ".woff2" = "font/woff2"
  ".txt"   = "text/plain; charset=utf-8"
  ".json"  = "application/json"
}

# 1. Where to upload: read from Terraform's outputs (nothing is hard-coded)
$bucket = terraform "-chdir=$TerraformDir" output -raw web_bucket_name
Assert-LastCommand "Reading web_bucket_name (did terraform apply run?)"
$distributionId = terraform "-chdir=$TerraformDir" output -raw cloudfront_distribution_id
Assert-LastCommand "Reading cloudfront_distribution_id"
$webUrl = terraform "-chdir=$TerraformDir" output -raw web_url
Assert-LastCommand "Reading web_url"

# 2. Build web/dist (index.html + hashed files in assets/)
npm run web:build
Assert-LastCommand "npm run web:build"
if (-not (Test-Path "web/dist/index.html")) { throw "web/dist/index.html is missing after the build" }

# 3. Hashed assets (index-3f9a1c.js ...): their name changes when their content changes, so browsers
#    and CloudFront may keep them for a year. One sync per file type so every type is set correctly.
#    Old assets are not deleted: a browser that still has the previous index.html open can load them.
$assetTypes = Get-ChildItem "web/dist/assets" -File -Recurse | ForEach-Object { $_.Extension.ToLower() } | Sort-Object -Unique
foreach ($ext in $assetTypes) {
  $type = $contentTypes[$ext]
  if (-not $type) { throw "No Content-Type known for '$ext' files: add it to `$contentTypes in this script" }
  aws s3 sync "web/dist/assets" "s3://$bucket/assets" --region $Region --exclude "*" --include "*$ext" `
    --content-type $type --cache-control "public, max-age=31536000, immutable" --only-show-errors
  Assert-LastCommand "Uploading assets/*$ext"
}

# 4. Other files in the root (favicon.svg ...): short cache. config.json is skipped on purpose
#    (a local web/public/config.json must never overwrite the one Terraform wrote).
$rootFiles = Get-ChildItem "web/dist" -File | Where-Object { $_.Name -ne "index.html" -and $_.Name -ne "config.json" }
foreach ($file in $rootFiles) {
  $type = $contentTypes[$file.Extension.ToLower()]
  if (-not $type) { throw "No Content-Type known for '$($file.Name)': add it to `$contentTypes in this script" }
  aws s3 cp $file.FullName "s3://$bucket/$($file.Name)" --region $Region --content-type $type --cache-control "public, max-age=300" --only-show-errors
  Assert-LastCommand "Uploading $($file.Name)"
}

# 5. index.html LAST (it points to the new assets, which are now all there) and never cached.
aws s3 cp "web/dist/index.html" "s3://$bucket/index.html" --region $Region --content-type "text/html; charset=utf-8" --cache-control "no-cache" --only-show-errors
Assert-LastCommand "Uploading index.html"

# 6. Tell CloudFront to forget its copies of the un-hashed files. "/" is listed separately because
#    CloudFront caches https://site/ and https://site/index.html as two different things.
#    The first 1,000 invalidation paths each month are free.
$invalidationId = aws cloudfront create-invalidation --distribution-id $distributionId --paths "/" "/index.html" "/config.json" --query "Invalidation.Id" --output text
Assert-LastCommand "CloudFront invalidation"

Write-Host ""
Write-Host "Uploaded web/dist to s3://$bucket (invalidation $invalidationId, usually done within a minute)."
Write-Host "Open: $webUrl"
