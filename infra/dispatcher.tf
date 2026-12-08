# The dispatcher Lambda and its 5-minute timer (EventBridge rule).

locals {
  # Table names for the Lambdas that use DynamoStore (it expects all six variables).
  table_env = {
    USERS_TABLE      = aws_dynamodb_table.users.name
    CHECKS_TABLE     = aws_dynamodb_table.checks.name
    RESULTS_TABLE    = aws_dynamodb_table.results.name
    USAGE_TABLE      = aws_dynamodb_table.usage.name
    SLOTS_TABLE      = aws_dynamodb_table.slots.name
    HEARTBEATS_TABLE = aws_dynamodb_table.heartbeats.name
  }
  # No runner yet = nobody would process the jobs, so the timer stays off until it exists.
  schedule_on = var.schedule_enabled && local.runner_enabled
}

data "archive_file" "dispatcher" {
  type        = "zip"
  source_dir  = "${path.module}/../dist/lambda-dispatcher"
  output_path = "${path.module}/build/lambda-dispatcher.zip"
}

resource "aws_cloudwatch_log_group" "dispatcher" {
  name              = "/aws/lambda/${local.name}-dispatcher"
  retention_in_days = var.log_retention_days
}

resource "aws_lambda_function" "dispatcher" {
  function_name    = "${local.name}-dispatcher"
  role             = aws_iam_role.dispatcher.arn
  runtime          = "nodejs22.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  filename         = data.archive_file.dispatcher.output_path
  source_code_hash = data.archive_file.dispatcher.output_base64sha256
  memory_size      = 256
  timeout          = 60 # one run per 5 minutes; a few hundred checks take seconds

  environment {
    variables = merge(local.table_env, {
      QUEUE_URL             = aws_sqs_queue.jobs.url
      DEAD_LETTER_QUEUE_URL = aws_sqs_queue.jobs_dlq.url
      NODE_OPTIONS          = "--enable-source-maps"
    })
  }

  depends_on = [aws_cloudwatch_log_group.dispatcher, aws_iam_role_policy.dispatcher]
}

# ---------- the timer ----------

resource "aws_cloudwatch_event_rule" "dispatcher" {
  name                = "${local.name}-every-5-minutes"
  description         = "Wakes the dispatcher Lambda"
  schedule_expression = "rate(5 minutes)"
  state               = local.schedule_on ? "ENABLED" : "DISABLED"
}

resource "aws_cloudwatch_event_target" "dispatcher" {
  rule = aws_cloudwatch_event_rule.dispatcher.name
  arn  = aws_lambda_function.dispatcher.arn
}

resource "aws_lambda_permission" "dispatcher_schedule" {
  statement_id  = "AllowEventBridgeTimer"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.dispatcher.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.dispatcher.arn # only THIS rule
}

# ---------- permissions ----------

resource "aws_iam_role" "dispatcher" {
  name = "${local.name}-dispatcher-lambda"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "dispatcher" {
  name = "${local.name}-dispatcher-access"
  role = aws_iam_role.dispatcher.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "FindDueChecks"
        Effect   = "Allow"
        Action   = ["dynamodb:Query"]
        Resource = ["${aws_dynamodb_table.checks.arn}/index/due-index"]
      },
      {
        Sid      = "MoveNextRunAt" # conditional UpdateItem, never a full overwrite
        Effect   = "Allow"
        Action   = ["dynamodb:UpdateItem"]
        Resource = [aws_dynamodb_table.checks.arn]
      },
      {
        Sid      = "ReadOwnersAndUsage"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = [aws_dynamodb_table.users.arn, aws_dynamodb_table.usage.arn]
      },
      {
        Sid      = "ClaimSlotsAndHeartbeat"
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem"]
        Resource = [aws_dynamodb_table.slots.arn, aws_dynamodb_table.heartbeats.arn]
      },
      {
        Sid      = "SendJobs" # SendMessageBatch is authorised by sqs:SendMessage
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = [aws_sqs_queue.jobs.arn]
      },
      {
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = ["${aws_cloudwatch_log_group.dispatcher.arn}:*"]
      },
    ]
  })
}
