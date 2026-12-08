# Printed after `terraform apply`; read one later with e.g. `terraform output -raw api_url`.

output "api_url" {
  description = "Base URL of the API (BASE_URL for scripts/smoke.ts)"
  value       = aws_apigatewayv2_api.http.api_endpoint
}

output "user_pool_id" {
  description = "Cognito user pool id (USER_POOL_ID for the user scripts)"
  value       = aws_cognito_user_pool.main.id
}

output "app_client_id" {
  description = "Cognito app client id (APP_CLIENT_ID for get-token; also in the site's /config.json)"
  value       = aws_cognito_user_pool_client.web.id
}

output "table_names" {
  description = "DynamoDB table names"
  value = {
    users      = aws_dynamodb_table.users.name
    checks     = aws_dynamodb_table.checks.name
    results    = aws_dynamodb_table.results.name
    usage      = aws_dynamodb_table.usage.name
    slots      = aws_dynamodb_table.slots.name
    heartbeats = aws_dynamodb_table.heartbeats.name
  }
}

output "lambda_function_name" {
  description = "Name of the API Lambda"
  value       = aws_lambda_function.api.function_name
}

output "log_group_name" {
  description = "CloudWatch log group of the API Lambda"
  value       = aws_cloudwatch_log_group.api.name
}

output "aws_region" {
  description = "Region everything was created in"
  value       = var.aws_region
}

# ---------- Phase 4 ----------

output "queue_url" {
  description = "SQS job queue"
  value       = aws_sqs_queue.jobs.url
}

output "dead_letter_queue_url" {
  description = "SQS dead-letter queue (jobs that failed 3 times)"
  value       = aws_sqs_queue.jobs_dlq.url
}

output "alert_topic_arn" {
  description = "SNS topic for alert emails"
  value       = aws_sns_topic.alerts.arn
}

output "runner_repository_url" {
  description = "ECR repository for the runner image"
  value       = aws_ecr_repository.runner.repository_url
}

output "runner_deployed" {
  description = "false until runner_image_uri is set (step 3 of the first deploy)"
  value       = local.runner_enabled
}

output "schedule_on" {
  description = "Is the 5-minute timer running?"
  value       = local.schedule_on
}

output "demo_target_url" {
  description = "Public URL of the demo target API (ends with /)"
  value       = aws_lambda_function_url.demo_target.function_url
}

# ---------- Phase 5 ----------

output "web_url" {
  description = "Open this in a browser: the web pages (HTTPS, CloudFront)"
  value       = "https://${aws_cloudfront_distribution.web.domain_name}"
}

output "web_bucket_name" {
  description = "Private S3 bucket with the built web pages (scripts/deploy-web.ps1 uploads to it)"
  value       = aws_s3_bucket.web.bucket
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution id (deploy-web.ps1 clears its cache after an upload)"
  value       = aws_cloudfront_distribution.web.id
}
