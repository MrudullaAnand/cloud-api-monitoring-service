# The API Lambda: the Phase 2 API (src/lambda/api.ts), bundled into one file by
# `npm run build:lambda`. Run that BEFORE terraform plan/apply: the zip is made from its output.

data "archive_file" "api" {
  type        = "zip"
  source_dir  = "${path.module}/../dist/lambda-api"
  output_path = "${path.module}/build/lambda-api.zip"
}

# Created by Terraform (not by Lambda on first run) so we control the retention period.
resource "aws_cloudwatch_log_group" "api" {
  name              = "/aws/lambda/${local.name}-api"
  retention_in_days = var.log_retention_days
}

resource "aws_lambda_function" "api" {
  function_name = "${local.name}-api"
  role          = aws_iam_role.api.arn

  runtime       = "nodejs22.x"
  architectures = ["arm64"] # Graviton: about 20% cheaper per second than x86, same free tier
  handler       = "index.handler"

  filename         = data.archive_file.api.output_path
  source_code_hash = data.archive_file.api.output_base64sha256 # new code -> new upload

  memory_size = var.lambda_memory_mb
  timeout     = var.lambda_timeout_seconds
  # No reserved concurrency on purpose: this account's whole quota is 10.

  environment {
    variables = {
      USERS_TABLE      = aws_dynamodb_table.users.name
      CHECKS_TABLE     = aws_dynamodb_table.checks.name
      RESULTS_TABLE    = aws_dynamodb_table.results.name
      USAGE_TABLE      = aws_dynamodb_table.usage.name
      SLOTS_TABLE      = aws_dynamodb_table.slots.name
      HEARTBEATS_TABLE = aws_dynamodb_table.heartbeats.name
      # Phase 4: /admin/health reads the queue numbers (never sends or receives jobs)
      QUEUE_URL             = aws_sqs_queue.jobs.url
      DEAD_LETTER_QUEUE_URL = aws_sqs_queue.jobs_dlq.url
      NODE_OPTIONS          = "--enable-source-maps" # error stacks show src/... file names
    }
  }

  depends_on = [aws_cloudwatch_log_group.api, aws_iam_role_policy.api]
}

# ---------- Permissions ----------

# The role the Lambda runs as. "Assume role" policy = who may use the role: only Lambda.
resource "aws_iam_role" "api" {
  name = "${local.name}-api-lambda"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

# What the role may do. Least privilege: only the actions each API route needs, only on this
# project's tables. The API never touches the slots table, so it has no access to it at all.
resource "aws_iam_role_policy" "api" {
  name = "${local.name}-api-access"
  role = aws_iam_role.api.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "Users"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:Scan"]
        Resource = [aws_dynamodb_table.users.arn]
      },
      {
        Sid      = "Checks"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:Query"]
        Resource = [aws_dynamodb_table.checks.arn]
      },
      {
        Sid      = "Results"
        Effect   = "Allow"
        Action   = ["dynamodb:Query", "dynamodb:Scan"]
        Resource = [aws_dynamodb_table.results.arn, "${aws_dynamodb_table.results.arn}/index/by-time"]
      },
      {
        Sid      = "Usage"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem"]
        Resource = [aws_dynamodb_table.usage.arn]
      },
      {
        Sid      = "Heartbeats"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = [aws_dynamodb_table.heartbeats.arn]
      },
      {
        # /admin/health: queue depth and dead-letter count. Read-only.
        Sid      = "QueueNumbers"
        Effect   = "Allow"
        Action   = ["sqs:GetQueueAttributes"]
        Resource = [aws_sqs_queue.jobs.arn, aws_sqs_queue.jobs_dlq.arn]
      },
      {
        # Log stream names are made up by Lambda at run time, so the streams inside our ONE log
        # group are matched with ":*". This is the only pattern in the policy.
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = ["${aws_cloudwatch_log_group.api.arn}:*"]
      },
    ]
  })
}
