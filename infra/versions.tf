# Which Terraform and which plugins ("providers") this folder needs.
# `terraform init` downloads them and records the exact versions in .terraform.lock.hcl (committed).
terraform {
  required_version = ">= 1.6"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }

  # No "backend" block: the state file (terraform.tfstate) stays on your laptop in this folder.
  # It is git-ignored because it can contain sensitive values. Do not delete it while resources
  # exist, or Terraform forgets what it created.
}
