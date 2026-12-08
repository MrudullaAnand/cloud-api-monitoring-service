# Alert emails. The runner publishes one message per failed run to this topic; SNS emails it to
# every confirmed subscriber.
#
# IMPORTANT: after the first apply, AWS sends "AWS Notification - Subscription Confirmation" to
# alert_email. Nothing is delivered until you click "Confirm subscription" in that email.

resource "aws_sns_topic" "alerts" {
  name = "${local.name}-alerts"
}

resource "aws_sns_topic_subscription" "alert_email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}
