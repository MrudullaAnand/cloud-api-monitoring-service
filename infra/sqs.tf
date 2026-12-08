# The job queue between the dispatcher (sends) and the runner (receives, via the Lambda service).
#
# A message that fails 3 times moves to the dead-letter queue (DLQ), so one broken job cannot
# retry forever. Nothing reads the DLQ automatically: /admin/health shows how many are parked there.

resource "aws_sqs_queue" "jobs_dlq" {
  name                      = "${local.name}-jobs-dlq"
  message_retention_seconds = 14 * 24 * 60 * 60 # the maximum: two weeks to look at failed jobs
  sqs_managed_sse_enabled   = true              # encrypted at rest with an SQS-owned key (free)
}

resource "aws_sqs_queue" "jobs" {
  name = "${local.name}-jobs"

  # While the runner works on a message, SQS hides it from other readers for this long. AWS asks
  # for at least 6x the function timeout when Lambda reads the queue (retries + batching).
  visibility_timeout_seconds = 6 * var.runner_timeout_seconds
  message_retention_seconds  = 24 * 60 * 60 # a job older than a day is useless: the next slot has its own
  sqs_managed_sse_enabled    = true

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.jobs_dlq.arn
    maxReceiveCount     = 3
  })
}

# Only our jobs queue may use the DLQ as its dead-letter queue.
resource "aws_sqs_queue_redrive_allow_policy" "jobs_dlq" {
  queue_url = aws_sqs_queue.jobs_dlq.id
  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.jobs.arn]
  })
}
