/** Only explicitly configured sandbox transport may send in the local S04 environment. */
export interface AlertTransport {
  readonly kind:'unavailable'|'sandbox';
  readonly maxPushUtf8Bytes:number;
  readonly maxSmsUtf8Bytes:number;
  send(input:{channel:'push'|'sms';user_id:string;idempotency_key:string;text:string;advisory_id:string;content_revision:number}):Promise<{state:'provider_accepted'|'failed';provider_ref:string|null;error:string|null;retry_safe:boolean}>;
  verifyReceipt(input:{payload:Buffer;signature:string;timestamp:string;now:Date}):boolean;
}
