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
  description = "Cognito app client id (APP_CLIENT_ID for get-token and the Phase 5 web pages)"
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
