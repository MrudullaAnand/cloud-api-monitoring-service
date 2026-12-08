// The Amazon SNS version of the Notifier interface. SNS ("Simple Notification Service") sends one
// message to everyone subscribed to a "topic". Our topic has one email subscription (alert_email
// in Terraform), so every alert arrives in that inbox.
//
// SNS does not remove duplicates on a standard topic (and email needs a standard topic), so
// "at most once" is done by the worker (claimAlert) before it calls publish().
import { PublishCommand, SNSClient } from "@aws-sdk/client-sns";
import { z } from "zod";
import type { Alert, Notifier } from "../core/notifier.js";

export type SnsSender = Pick<SNSClient, "send">;

export class SnsNotifier implements Notifier {
  private client: SnsSender;
  private topicArn: string;

  constructor(options: { client?: SnsSender; topicArn: string }) {
    this.client = options.client ?? new SNSClient({});
    this.topicArn = options.topicArn;
  }

  async publish(alert: Alert) {
    await this.client.send(
      new PublishCommand({
        TopicArn: this.topicArn,
        Subject: emailSubject(alert.subject),
        Message: alert.message,
        // Not shown in the email. They let a later phase route alerts per user with filter policies.
        MessageAttributes: {
          userId: { DataType: "String", StringValue: alert.userId },
          checkId: { DataType: "String", StringValue: alert.checkId },
          correlationId: { DataType: "String", StringValue: alert.correlationId },
        },
      }),
    );
  }
}

/**
 * SNS refuses an email subject that is 100+ characters, has line breaks, or is not plain ASCII.
 * Check names are user input (they may contain "é" or emoji), so clean the subject instead of
 * letting the publish fail and the job end up in the dead-letter queue.
 */
export function emailSubject(subject: string): string {
  const ascii = subject.replace(/[^\x20-\x7E]/g, "?").trim();
  return (ascii.length > 99 ? `${ascii.slice(0, 96)}...` : ascii) || "api-monitor alert";
}

export function snsNotifierFromEnv(env: Record<string, string | undefined>, client?: SnsSender): SnsNotifier {
  const parsed = z.object({ ALERT_TOPIC_ARN: z.string().startsWith("arn:") }).parse(env);
  return new SnsNotifier({ client, topicArn: parsed.ALERT_TOPIC_ARN });
}
