import { z } from 'zod';
import { acceptNoticeAddress, type ReplyNoticeStore } from '@r4/live-ops';
import type { WriteCapabilityRegistration, WriteExecutionResult } from '@r4/capability-runtime';
import type { ConversationThreadReader } from './quote-v4.js';

export const NOTICE_ADDRESS_CAPABILITY_ID = 'channel.notice_address.set';
export const NOTICE_ADDRESS_SCOPE = 'channel.notice_address';
/** (ADR-081 D3a) A channel primitive: the profile binds it to this internal domain (the conversation's own channel binding). */
export const CHANNEL_DOMAIN = 'channel';

export const noticeAddressInput = z.strictObject({ email: z.string().trim().max(254) });
export type NoticeAddressInput = z.infer<typeof noticeAddressInput>;
export const noticeAddressOutput = z.strictObject({ recipientMasked: z.string() });
export type NoticeAddressOutput = z.infer<typeof noticeAddressOutput>;

export interface NoticeAddressDeps {
  /** The conversation the platform recorded: the address must be one the contact wrote. */
  readonly conversation: ConversationThreadReader;
  /** Null while the deployment has the notice off (R4_WEB_REPLY_NOTICE): refused, so the agent never promises it. */
  readonly notices: Pick<ReplyNoticeStore, 'setNoticeAddress'> | null;
}

type Refusal = Extract<WriteExecutionResult<never>, { status: 'rejected' | 'failed' }>;
const rejected = (code: string, message: string): Refusal => ({ status: 'rejected', code, message });

/** ca***@gmail.com: what the agent may say back; never the full address. */
export function maskAddress(address: string): string {
  const at = address.lastIndexOf('@');
  return `${address.slice(0, Math.min(2, at))}***${address.slice(at)}`;
}

/**
 * (ADR-081 D3a) channel.notice_address.set@1: records where this conversation's contact is told by email that a person
 * of the team replied while they were away. Model output is untrusted: the platform accepts only an address the contact
 * wrote in this very conversation, and stores it on the conversation's open channel binding (setting the same address
 * again changes nothing). Only the masked address comes back.
 */
export function noticeAddressCapability(deps: NoticeAddressDeps): WriteCapabilityRegistration<NoticeAddressInput, NoticeAddressOutput> {
  return {
    definition: {
      capabilityId: NOTICE_ADDRESS_CAPABILITY_ID,
      version: 1,
      description:
        'Records the email address where this contact is told, with a link back to this chat, when a person of the team answers here while they are away. Use it only after asking for their email for that, and pass the address exactly as they wrote it in this conversation. Refused, with nothing recorded, when the address does not appear in their own messages (ask them to write it), when it is not one valid address, or when the email notice is not available (then never promise it). The result gives only the masked address (for example ca***@gmail.com); never write the full address back.',
      owner: 'channel',
      riskClass: 'REVERSIBLE_WRITE',
      requiredScopes: [NOTICE_ADDRESS_SCOPE],
      identityRequirement: 'none',
      confirmationPolicy: 'none',
      approvalPolicy: 'none',
      idempotency: 'key_required',
      retryPolicy: { maxAttempts: 1, initialBackoffMs: 0 },
      timeoutMs: 5_000,
      freshnessTtlMs: null,
      auditLevel: 'full',
    },
    recovery: 'idempotent_replay',
    input: noticeAddressInput,
    output: noticeAddressOutput,
    async execute(input, context) {
      if (!deps.notices) return { status: 'failed', code: 'notice_unavailable', message: 'email notices are not available right now (nothing was recorded): never promise an email notice; the team answers in this chat' };
      const taskId = context.execution.taskId;
      const accepted = acceptNoticeAddress(await deps.conversation.thread(taskId), input.email);
      if (!accepted.ok) {
        return accepted.code === 'invalid_address'
          ? rejected('invalid_email', 'that is not one valid email address: ask the contact to write it again')
          : rejected('email_not_from_contact', 'the contact has not written that address in this conversation: ask them to write the email where they want the notice');
      }
      if (!(await deps.notices.setNoticeAddress(taskId, accepted.address))) return { status: 'failed', code: 'conversation_closed', message: 'this conversation is no longer open on its channel: nothing was recorded; never promise an email notice' };
      return { status: 'applied', result: { recipientMasked: maskAddress(accepted.address) }, resourceRef: `notice-address:${taskId}`, replayed: false };
    },
  };
}
