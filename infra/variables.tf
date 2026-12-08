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
  description = "Web sites (origins) allowed to call the API from a browser. Empty list = CORS off. Phase 5 adds the real site."
  type        = list(string)
  default     = ["http://localhost:5173"]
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
