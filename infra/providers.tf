# Credentials come from your default AWS CLI profile (~/.aws/credentials). Nothing is hard-coded:
# no profile name, no keys, no account id.
provider "aws" {
  region = var.aws_region

  # Added to every resource that supports tags, so the Billing console can filter by project.
  default_tags {
    tags = {
      Project   = var.project_name
      ManagedBy = "terraform"
    }
  }
}

locals {
  # Prefix for resource names, e.g. "cloud-api-monitoring-service-checks". The longest name we
  # build is about 25 characters longer than this, well inside every AWS limit (IAM roles: 64).
  name = var.project_name
}
