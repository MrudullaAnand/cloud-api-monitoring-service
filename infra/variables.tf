# Settings you can change without editing the other files, e.g.
#   terraform plan -var 'cors_allowed_origins=["https://my-site.example"]'
# or in a git-ignored terraform.tfvars file.

variable "aws_region" {
  description = "AWS region. The Free plan account is locked to eu-north-1 (Stockholm)."
  type        = string
  default     = "eu-north-1"
}

variable "project_name" {
  description = "Prefix for every resource name and the value of the Project tag."
  type        = string
  default     = "cloud-api-monitoring-service"

  validation {
    # Max 36 keeps every derived name inside AWS limits (the IAM role name limit of 64 is the tightest).
    condition     = can(regex("^[a-z][a-z0-9-]{2,35}$", var.project_name))
    error_message = "Use 3-36 characters: lower-case letters, digits and hyphens, starting with a letter."
  }
}

# ---------- DynamoDB ----------

variable "table_read_capacity" {
  description = "Read capacity units per table and per index. Free tier: 25 in total for the account."
  type        = number
  default     = 2
}

variable "table_write_capacity" {
  description = "Write capacity units per table and per index. Free tier: 25 in total for the account."
  type        = number
  default     = 2
}

# ---------- Lambda ----------

variable "lambda_memory_mb" {
  description = "Memory for the API Lambda. More memory also means more CPU (faster cold starts)."
  type        = number
  default     = 256
}

variable "lambda_timeout_seconds" {
  description = "Max run time of one API request. API Gateway gives up after 30 s anyway."
  type        = number
  default     = 10
}

variable "log_retention_days" {
  description = "How long CloudWatch keeps the Lambda logs."
  type        = number
  default     = 14
}

# ---------- API Gateway ----------

variable "cors_allowed_origins" {
  description = "EXTRA web sites (origins) allowed to call the API from a browser. The CloudFront site is always allowed."
  type        = list(string)
  default     = []
}

variable "allow_localhost_cors" {
  description = "Also allow http://localhost:5173 (npm run web:dev) to call the real API. Keep false unless developing."
  type        = bool
  default     = false
}

variable "api_throttle_rate" {
  description = "Average requests per second the API accepts (protects the free tier and the 10-Lambda concurrency quota)."
  type        = number
  default     = 10
}

variable "api_throttle_burst" {
  description = "Short bursts above the average rate that the API still accepts."
  type        = number
  default     = 20
}

# ---------- Cognito ----------

variable "allow_password_auth" {
  description = "Allow the USER_PASSWORD_AUTH sign-in flow (used by scripts/get-token.ts). Browsers use SRP."
  type        = bool
  default     = true
}

variable "allow_self_signup" {
  description = "Let anyone create an account. false = only an admin (or scripts/create-test-user.ts) can."
  type        = bool
  default     = false
}

# ---------- Phase 4: timer, queue, runner, alerts, demo target ----------

variable "schedule_enabled" {
  description = "Run the dispatcher every 5 minutes. false = checks stop running (saves credits); nothing is deleted."
  type        = bool
  default     = true
}

variable "alert_email" {
  description = "Email address that receives alert emails. AWS sends a confirmation email first: click its link."
  type        = string

  validation {
    condition     = can(regex("^[^@ ]+@[^@ ]+[.][^@ ]+$", var.alert_email))
    error_message = "alert_email must be an email address."
  }
}

variable "runner_image_uri" {
  description = "Runner container image in ECR (printed by scripts/build-and-push-runner.ps1). Empty = runner not deployed yet."
  type        = string
  default     = ""
}

variable "runner_architecture" {
  description = "CPU type of the runner Lambda. MUST match the image (the push script builds x86_64 unless told otherwise)."
  type        = string
  default     = "x86_64"

  validation {
    condition     = contains(["x86_64", "arm64"], var.runner_architecture)
    error_message = "runner_architecture must be x86_64 or arm64."
  }
}

variable "runner_max_concurrency" {
  description = "At most this many runner Lambdas at once (SQS event source scaling). The account quota is 10 for ALL Lambdas."
  type        = number
  default     = 5

  validation {
    condition     = var.runner_max_concurrency >= 2 && var.runner_max_concurrency <= 5
    error_message = "runner_max_concurrency must be 2-5 (AWS minimum is 2; above 5 risks the account limit of 10)."
  }
}

variable "runner_timeout_seconds" {
  description = "Max run time of one runner invocation (one check has a 10 s limit of its own)."
  type        = number
  default     = 30
}

variable "runner_memory_mb" {
  description = "Memory for the runner Lambda."
  type        = number
  default     = 256
}


# ---------- Phase 5: web pages ----------

variable "web_price_class" {
  description = "CloudFront edge locations. PriceClass_100 (Europe + North America) is the cheapest."
  type        = string
  default     = "PriceClass_100"

  validation {
    condition     = contains(["PriceClass_100", "PriceClass_200", "PriceClass_All"], var.web_price_class)
    error_message = "web_price_class must be PriceClass_100, PriceClass_200 or PriceClass_All."
  }
}
