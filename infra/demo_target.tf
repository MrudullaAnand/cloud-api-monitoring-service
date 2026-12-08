# Our own demo API for the checks to call (no public APIs). A Lambda with a public Function URL:
# auth NONE because the runner calls it like any monitored website. It holds no secrets.

data "archive_file" "demo_target" {
  type        = "zip"
  source_dir  = "${path.module}/../dist/lambda-demo-target"
  output_path = "${path.module}/build/lambda-demo-target.zip"
}

resource "aws_cloudwatch_log_group" "demo_target" {
  name              = "/aws/lambda/${local.name}-demo-target"
  retention_in_days = var.log_retention_days
}

resource "aws_lambda_function" "demo_target" {
  function_name    = "${local.name}-demo-target"
  role             = aws_iam_role.demo_target.arn
  runtime          = "nodejs22.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  filename         = data.archive_file.demo_target.output_path
  source_code_hash = data.archive_file.demo_target.output_base64sha256
  memory_size      = 128
  timeout          = 10 # /slow waits at most 5 s

  environment {
    variables = { HEARTBEATS_TABLE = aws_dynamodb_table.heartbeats.name }
  }

  depends_on = [aws_cloudwatch_log_group.demo_target, aws_iam_role_policy.demo_target]
}

resource "aws_lambda_function_url" "demo_target" {
  function_name      = aws_lambda_function.demo_target.function_name
  authorization_type = "NONE"
}

# A public Function URL needs two resource-policy statements: one for the URL itself and,
# since AWS's 2025 change, one for InvokeFunction limited to calls that come through the URL.
resource "aws_lambda_permission" "demo_target_url" {
  statement_id           = "AllowPublicFunctionUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.demo_target.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "demo_target_invoke_via_url" {
  statement_id             = "AllowInvokeViaFunctionUrl"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.demo_target.function_name
  principal                = "*"
  invoked_via_function_url = true
}

resource "aws_iam_role" "demo_target" {
  name = "${local.name}-demo-target-lambda"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "demo_target" {
  name = "${local.name}-demo-target-access"
  role = aws_iam_role.demo_target.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadMode" # one item: name = "demo-target-mode"
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = [aws_dynamodb_table.heartbeats.arn]
      },
      {
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = ["${aws_cloudwatch_log_group.demo_target.arn}:*"]
      },
    ]
  })
}
