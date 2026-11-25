// Sends alerts. Later: Amazon SNS email. For now: an in-memory list we can inspect.

export interface Alert {
  to: string; // owner's email address
  userId: string;
  checkId: string;
  checkName: string;
  correlationId: string;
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
