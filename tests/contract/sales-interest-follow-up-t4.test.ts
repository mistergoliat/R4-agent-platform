import { describe, expect, it } from 'vitest';
import { loadProductionConfig } from '@r4/live-ops';
import { SALES_OPT_OUT, composeSalesGateway, composeSalesMetaGateway, composeSalesWebGateway } from '@r4-sales/agent/production';

/**
 * (ADR-077 T4) Where the follow-up without a quote may send: WhatsApp, Instagram and Facebook, only with
 * R4_PROD_INTEREST_FOLLOWUP_MODE=active AND R4_PROD_CONTACT_MODE set, always with the opt-out words composed. Off by
 * default (T3: observed only); never on the website chat.
 */
const production = (profile: string, contactMode?: string) => loadProductionConfig({
  R4_EXECUTION_MODE: 'production', R4_PROD_POLICY_PROFILE: profile, R4_PROD_ROLLOUT_PERCENT: '0', R4_PROD_IDENTITY_HASH_KEY: 'x'.repeat(40), R4_PROD_ALLOW_NETWORK: 'false',
  ...(contactMode ? { R4_PROD_CONTACT_MODE: contactMode } : {}),
});
const noPool = { query: () => Promise.reject(new Error('no db')) } as never;
const WHATSAPP = {
  R4_WHATSAPP_APP_SECRET: 'app-secret-test-0001', R4_WHATSAPP_VERIFY_TOKEN: 'verify-token-test-0001', R4_WHATSAPP_ACCESS_TOKEN: 'access-token-test-0001',
  R4_WHATSAPP_PHONE_NUMBER_ID: '100000000000001', R4_WHATSAPP_GRAPH_BASE_URL: 'http://127.0.0.1:9',
};
const META = { R4_META_PAGE_ID: '1111111111', R4_META_INSTAGRAM_ACCOUNT_ID: '17840000000000001', R4_META_PAGE_ACCESS_TOKEN: 't'.repeat(40), R4_WHATSAPP_APP_SECRET: 's'.repeat(40), R4_WHATSAPP_VERIFY_TOKEN: 'verify', R4_META_GRAPH_BASE_URL: 'http://127.0.0.1:9' };
const WEB = { R4_WEB_ACCOUNT_REF: 'shop-qa', R4_WEB_SHARED_SECRET: 's'.repeat(40), R4_WEB_EDGE_URL: 'http://127.0.0.1:8094' };
const ON = { R4_PROD_INTEREST_FOLLOWUP_MODE: 'active' };

describe('(ADR-077 T4) the interest follow-up flag in each gateway', () => {
  it('WhatsApp: off by default (observed); active joins the contact sources only with the contact gate on', () => {
    const off = composeSalesGateway({ pool: noPool, production: production('sales-production@3', 'active'), env: WHATSAPP });
    expect(off.bindings.contactObserved?.sources).toHaveLength(1);
    expect(off.describe.interestFollowUp).toBe('observed (T3)');
    const on = composeSalesGateway({ pool: noPool, production: production('sales-production@3', 'active'), env: { ...WHATSAPP, ...ON } });
    expect(on.bindings.contactObserved).toBeUndefined();
    expect(on.bindings.contact?.optOut).toBe(SALES_OPT_OUT);
    expect(on.describe.interestFollowUp).toBe('active (T4, frame example)');
    const gateOff = composeSalesGateway({ pool: noPool, production: production('sales-production@3'), env: { ...WHATSAPP, ...ON } });
    expect(gateOff.bindings.contact).toBeUndefined();
    expect(gateOff.bindings.contactObserved?.sources).toHaveLength(1);
    expect(gateOff.describe.interestFollowUp).toMatch(/observed \(T3\): R4_PROD_CONTACT_MODE is off/);
    expect(composeSalesGateway({ pool: noPool, production: production('sales-production@3', 'observe'), env: { ...WHATSAPP, ...ON, R4_PROD_INTEREST_FOLLOWUP_FRAME: 'own_words' } }).describe.interestFollowUp).toBe('observe (T4, frame own_words)');
    expect(() => composeSalesGateway({ pool: noPool, production: production('sales-production@3', 'active'), env: { ...WHATSAPP, R4_PROD_INTEREST_FOLLOWUP_MODE: 'yes' } })).toThrow(/R4_PROD_INTEREST_FOLLOWUP_MODE/);
  });

  it('Instagram and Facebook: the follow-up becomes the channel\'s contact source, with the opt-out words; off, observed as before', () => {
    for (const label of ['sales-instagram@1', 'sales-facebook@1']) {
      const off = composeSalesMetaGateway({ pool: noPool, production: production(label, 'active'), env: META });
      expect(off.bindings.contact).toBeUndefined();
      expect(off.bindings.contactObserved?.sources).toHaveLength(1);
      const on = composeSalesMetaGateway({ pool: noPool, production: production(label, 'active'), env: { ...META, ...ON } });
      expect(on.bindings.contactObserved).toBeUndefined();
      expect(on.bindings.contact).toMatchObject({ optOut: SALES_OPT_OUT });
      expect(on.bindings.contact?.source).toBeDefined();
      expect(composeSalesMetaGateway({ pool: noPool, production: production(label), env: { ...META, ...ON } }).bindings.contact).toBeUndefined();
    }
  });

  it('the website chat stays out: observed only, whatever the flags', () => {
    const web = composeSalesWebGateway({ pool: noPool, production: production('sales-web@1', 'active'), env: { ...WEB, ...ON } });
    expect(web.bindings.contact).toBeUndefined();
    expect(web.bindings.contactObserved?.sources).toHaveLength(1);
  });
});
