# Builds the runner container image and pushes it to the project's ECR repository.
# YOU run this (it uploads to AWS). Run it from the project root in PowerShell:
#
#   .\scripts\build-and-push-runner.ps1
#   .\scripts\build-and-push-runner.ps1 -Architecture arm64     # only if runner_architecture = "arm64"
#
# Needs: Docker Desktop running, the AWS CLI with your default profile, and the ECR repository
# (created by step 1 of the deploy, see docs/phase-4-code-guide.md section 6).
# At the end it prints the line to put in infra/terraform.tfvars.
param(
  [string]$Region = "eu-north-1",
  [string]$RepositoryName = "cloud-api-monitoring-service-runner",
  [ValidateSet("x86_64", "arm64")]
  [string]$Architecture = "x86_64"
)
$ErrorActionPreference = "Stop"

# Native programs (docker, aws, npm) do not stop the script on failure by themselves; check each one.
function Assert-LastCommand([string]$what) {
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)" }
}

# 1. Where to push: the repository URL, e.g. 123456789012.dkr.ecr.eu-north-1.amazonaws.com/<name>
$repoUrl = aws ecr describe-repositories --region $Region --repository-names $RepositoryName --query "repositories[0].repositoryUri" --output text
Assert-LastCommand "Finding the ECR repository (did step 1 of the deploy run?)"
$registry = $repoUrl.Split("/")[0]

# 2. Bundle the code (dist/lambda-runner/index.mjs)
npm run build:lambda
Assert-LastCommand "npm run build:lambda"

# 3. A unique, never-reused tag: git commit + time. The repository refuses to overwrite tags.
$commit = git rev-parse --short HEAD
Assert-LastCommand "git rev-parse"
$tag = "$commit-$(Get-Date -Format yyyyMMddHHmmss)"
$image = "${repoUrl}:$tag"
$platform = if ($Architecture -eq "arm64") { "linux/arm64" } else { "linux/amd64" }

# 4. Log Docker in to ECR (a 12-hour password from the AWS CLI; nothing is stored in the repo)
#    The pipe runs inside cmd.exe on purpose: Windows PowerShell 5.1 re-encodes text piped between
#    two programs, which corrupts the password (docker login then fails with "400 Bad Request").
#    cmd passes the bytes through unchanged, in PowerShell 5.1 and 7 alike. $LASTEXITCODE is the
#    exit code of the last command in the pipe, docker login.
cmd /c "aws ecr get-login-password --region $Region | docker login --username AWS --password-stdin $registry"
Assert-LastCommand "docker login"

# 5. Build for the Lambda's architecture, then push.
#    --provenance=false: Lambda cannot use the extra "attestation" manifest newer Docker adds.
docker build --platform $platform --provenance=false -f docker/runner/Dockerfile -t $image .
Assert-LastCommand "docker build"
docker push $image
Assert-LastCommand "docker push"

Write-Host ""
Write-Host "Pushed $image"
Write-Host "Put this line in infra/terraform.tfvars (create the file if needed), then run terraform plan/apply:"
Write-Host "  runner_image_uri = `"$image`""
