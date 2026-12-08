# The runner Lambda (container image) and the SQS "event source mapping" that feeds it.
# The mapping is a poller run by the Lambda service: it reads the queue, calls the runner with
# 1 message at a time, and deletes the message unless the runner reports it as failed.

locals {
  runner_enabled = var.runner_image_uri != "" # false until step 3 of the first deploy
}

resource "aws_cloudwatch_log_group" "runner" {
  name              = "/aws/lambda/${local.name}-runner"
  retention_in_days = var.log_retention_days
}

resource "aws_lambda_function" "runner" {
  count = local.runner_enabled ? 1 : 0

  function_name = "${local.name}-runner"
  role          = aws_iam_role.runner.arn
  package_type  = "Image"
  image_uri     = var.runner_image_uri
  architectures = [var.runner_architecture] # must match the image's platform
  memory_size   = var.runner_memory_mb
  timeout       = var.runner_timeout_seconds
  # No reserved concurrency: the mapping's maximum_concurrency below is the limit.

  environment {
    variables = merge(local.table_env, { ALERT_TOPIC_ARN = aws_sns_topic.alerts.arn })
  }

  depends_on = [aws_cloudwatch_log_group.runner, aws_iam_role_policy.runner, aws_ecr_repository_policy.runner]
}

resource "aws_lambda_event_source_mapping" "runner" {
  count = local.runner_enabled ? 1 : 0

  event_source_arn = aws_sqs_queue.jobs.arn
  function_name    = aws_lambda_function.runner[0].arn
  batch_size       = 1
  # The mapping long-polls SQS all the time, even with an empty queue, and every poll is an SQS
  # request. Switching the schedule off pauses the polling too.
  enabled = var.schedule_enabled
  # The runner returns { batchItemFailures }: only those messages are retried.
  function_response_types = ["ReportBatchItemFailures"]

  scaling_config {
    maximum_concurrency = var.runner_max_concurrency # at most 5 runners at once (account quota: 10)
  }
}

# ---------- permissions ----------

resource "aws_iam_role" "runner" {
  name = "${local.name}-runner-lambda"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "runner" {
  name = "${local.name}-runner-access"
  role = aws_iam_role.runner.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadCheckAndOwner"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = [aws_dynamodb_table.checks.arn, aws_dynamodb_table.users.arn]
      },
      {
        Sid      = "Results" # get, put-if-absent, claim/release the alert
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]
        Resource = [aws_dynamodb_table.results.arn]
      },
      {
        Sid      = "CountUsage"
        Effect   = "Allow"
        Action   = ["dynamodb:UpdateItem"]
        Resource = [aws_dynamodb_table.usage.arn]
      },
      {
        Sid      = "SendAlerts"
        Effect   = "Allow"
        Action   = ["sns:Publish"]
        Resource = [aws_sns_topic.alerts.arn]
      },
      {
        # Used by the event source mapping (it acts with the function's role).
        Sid      = "ReadJobQueue"
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = [aws_sqs_queue.jobs.arn]
      },
      {
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = ["${aws_cloudwatch_log_group.runner.arn}:*"]
      },
    ]
  })
}
