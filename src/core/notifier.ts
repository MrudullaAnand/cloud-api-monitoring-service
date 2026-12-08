// Sends alerts. In AWS: SnsNotifier (src/aws/sns-notifier.ts, email). Here: an in-memory list.

export interface Alert {
  to: string; // owner's email address
  userId: string;
  checkId: string;
  checkName: string;
  correlationId: string;
  /** "userId#checkId#slot": the same failed run always gets the same key, so it is alerted at most once. */
  dedupeKey?: string;
  subject: string;
  message: string;
}

export interface Notifier {
  publish(alert: Alert): Promise<void>;
}

export class InMemoryNotifier implements Notifier {
  readonly sent: Alert[] = [];

  async publish(alert: Alert) {
    this.sent.push(structuredClone(alert));
  }
}
