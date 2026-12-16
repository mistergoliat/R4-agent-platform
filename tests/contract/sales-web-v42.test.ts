import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { profileFingerprint, profileLabel } from '@r4/live-ops';
import { CANARY_PROFILES } from '@r4-sales/agent/canary';
import {
  SALES_AUTONOMOUS_QUOTE_PROFILES,
  SALES_CONFIRMED_INTENT_PROFILES,
  SALES_DESK_SIGNALS_PROFILES,
  SALES_DETERMINISTIC_OFFER_PROFILES,
  SALES_F1_SHIPPING_PROFILES,
  SALES_INTENT_ACCEPTANCE_PROFILES,
  SALES_NEXT_VERSION_PROFILES,
  SALES_NON_PAUSING_CONSULTATION_PROFILES,
  SALES_QUOTE_DOCUMENT_PROFILES,
  SALES_QUOTE_RECOVERY_PROFILES,
  SALES_STOCK_COUNT_PROFILES,
  SALES_STORE_KNOWLEDGE_PROFILES,
  SALES_VARIANT_AVAILABILITY_PROFILES,
  SALES_WEB_BAD_RATING_PROFILES,
  SALES_WEB_EMAIL_REQUIRED_PROFILES,
  SALES_WEB_PROFILES,
  SALES_WEB_PROFILE_V41,
  SALES_WEB_PROFILE_V42,
  SALES_WEB_QUOTE_PROFILES,
  SALES_WEB_REPLY_FIRST_PROFILES,
  loadSalesWebAgentDefinition,
  salesActionPolicyFor,
  salesAgentOf,
} from '@r4-sales/agent/production';

/** (owner 2026-12-16, production review point 12) sales-web@42 = sales-web@41 with wording fixes and pickup from the signed knowledge in the definition. */
const candidate = (version: number) => readFileSync(new URL(`../../agents/sales/candidates/sales-web.v${String(version)}.candidate.json`, import.meta.url), 'utf8');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

describe('sales-web@42: sales-web@41 with wording fixes and pickup from the signed knowledge', () => {
  it('the profile of @41 with its own version, fingerprint and definition', () => {
    const { version: _a, description: _b, ...next } = SALES_WEB_PROFILE_V42;
    const { version: _c, description: _d, ...prev } = SALES_WEB_PROFILE_V41;
    expect(next).toEqual(prev);
    expect(profileFingerprint(SALES_WEB_PROFILE_V42)).not.toBe(profileFingerprint(SALES_WEB_PROFILE_V41));
    expect(salesAgentOf(SALES_WEB_PROFILE_V42)).toEqual({ agentId: 'sales-web', version: 42 });
    expect(salesActionPolicyFor(SALES_WEB_PROFILE_V42)).toEqual(salesActionPolicyFor(SALES_WEB_PROFILE_V41));
  });

  it('inherits every label-keyed control of @41; not a canary profile', () => {
    const sets = [SALES_DESK_SIGNALS_PROFILES, SALES_AUTONOMOUS_QUOTE_PROFILES, SALES_CONFIRMED_INTENT_PROFILES, SALES_DETERMINISTIC_OFFER_PROFILES, SALES_VARIANT_AVAILABILITY_PROFILES, SALES_QUOTE_DOCUMENT_PROFILES, SALES_INTENT_ACCEPTANCE_PROFILES, SALES_F1_SHIPPING_PROFILES, SALES_QUOTE_RECOVERY_PROFILES, SALES_NON_PAUSING_CONSULTATION_PROFILES, SALES_STORE_KNOWLEDGE_PROFILES, SALES_NEXT_VERSION_PROFILES, SALES_STOCK_COUNT_PROFILES, SALES_WEB_EMAIL_REQUIRED_PROFILES, SALES_WEB_QUOTE_PROFILES, SALES_WEB_BAD_RATING_PROFILES, SALES_WEB_REPLY_FIRST_PROFILES];
    for (const set of sets) expect(set.has('sales-web@42'), [...set].join(',')).toBe(set.has('sales-web@41'));
    expect(SALES_WEB_PROFILES.map(profileLabel)).toContain('sales-web@42');
    expect(CANARY_PROFILES.map(profileLabel)).not.toContain('sales-web@42');
  });

  it('definition v41 is unchanged (it is registered in QA)', () => {
    expect(sha(JSON.stringify(JSON.parse(candidate(41))))).toBe('c8a88d7f5dcd84564aa779ff01e9256bd4781ab377a0087afec086fc8492c794');
  });

  it('definition v42 = v41 with only the wording edits, and within the cap', () => {
    const { instructions: ia, version: _va, description: _da, ...ra } = loadSalesWebAgentDefinition(41);
    const { instructions: ib, version: vb, description: _db, ...rb } = loadSalesWebAgentDefinition(42);
    expect(vb).toBe(42);
    expect(rb).toEqual(ra);
    expect(ib.length).toBeLessThanOrEqual(50_000);
    // The same lines, in the same order; only seven of them change.
    const before = ia.split('\n');
    const after = ib.split('\n');
    expect(after).toHaveLength(before.length);
    expect(after.filter((l, i) => l !== before[i])).toHaveLength(7);
    expect(ib).toContain('Call an offer by its carrierName alone («Blue Express», «Starken»); add its serviceType only to tell apart two offers of the same carrier. State a $1 offer like any other: never call it free, promotional or not free.');
    expect(ib).not.toContain('not free shipping');
    expect(ib).toContain('If they ask for a specific product meanwhile, answer just that, without the next flow question.');
    expect(ib).not.toMatch(/mi gym/i);
    expect(ib).toContain('Otherwise, when the customer asks for pickup, answer from the signed store knowledge (where, how it is chosen, what to bring)');
    expect(ib).not.toContain('Present store pickup as available only when');
    expect(ib.split("(the chat shows the store's real contact details there)")).toHaveLength(2);
  });
});
