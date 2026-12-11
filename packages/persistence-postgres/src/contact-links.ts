import { PlatformError } from '@r4/contracts';
import { BRIDGE_CODE_ACTOR, BRIDGE_CODE_TTL_MS, BRIDGE_CODES_PER_WINDOW, PERSON_MAX_CONTACTS, type BridgeCodeRecording, type ContactLinkRecord, type ContactLinkStore, type ContactRef } from '@r4/live-ops';
import { query, withTransaction, type Pool, type PoolClient } from './pool.js';

type LinkRow = { link_id: string; a_channel: string; a_key: string; b_channel: string; b_key: string; method: 'bridge_code' | 'operator'; reason: string | null; created_by: string; created_at: Date; revoked_at: Date | null };
const LINK_COLUMNS = 'link_id, a_channel, a_key, b_channel, b_key, method, reason, created_by, created_at, revoked_at';
const toLink = (r: LinkRow): ContactLinkRecord => ({
  linkId: r.link_id, a: { channel: r.a_channel, conversationKey: r.a_key }, b: { channel: r.b_channel, conversationKey: r.b_key },
  method: r.method, reason: r.reason, createdBy: r.created_by, createdAt: r.created_at.toISOString(), revokedAt: r.revoked_at?.toISOString() ?? null,
});
/** The pair as stored: ordered, so (x, y) and (y, x) are the same link. */
const ordered = (x: ContactRef, y: ContactRef): [ContactRef, ContactRef] =>
  x.channel < y.channel || (x.channel === y.channel && x.conversationKey < y.conversationKey) ? [x, y] : [y, x];
const SHA256 = /^[0-9a-f]{64}$/;

export interface PersonContact {
  readonly channel: string;
  /** The tasks of this contact's conversations, oldest first. */
  readonly taskIds: readonly string[];
  /** The link that joined this contact to the person; null for the contact the person was read from. */
  readonly link: { readonly linkId: string; readonly method: 'bridge_code' | 'operator'; readonly reason: string | null; readonly createdBy: string; readonly createdAt: string } | null;
}

/** Contacts with a conversation in a window, per channel, and those linked across two channels (counts only). */
export interface ContactsByChannel {
  readonly generatedAt: string;
  readonly days: number;
  readonly channels: readonly { readonly channel: string; readonly contacts: number }[];
  /** A pair of channels (in name order) and how many contacts of each side are linked to the other side. */
  readonly linked: readonly { readonly channels: readonly [string, string]; readonly contacts: readonly [number, number] }[];
  /**
   * A pair of channels (in name order) and how many people had a conversation on both: contacts joined by an active
   * link or by the same customer profile, each person once. `byLink`: a link joins the two sides; `byProfile`: only the
   * profile does. byLink + byProfile = people.
   */
  readonly people: readonly { readonly channels: readonly [string, string]; readonly people: number; readonly byLink: number; readonly byProfile: number }[];
  /** off: no profile lookup configured; partial: some keys were not answered (counted without them); unavailable: none was. */
  readonly profileMatch: 'off' | 'ok' | 'partial' | 'unavailable';
}

/** A contact seen in the window, with its own keys for a customer-profile lookup (never returned to a caller). */
export interface SeenContact {
  readonly channel: string;
  /** The channel's recipient (a WhatsApp number, a web visitor id…); null once redacted. */
  readonly recipientRef: string | null;
  /** The email the contact left for reply notices, if any (not redacted). */
  readonly noticeAddress: string | null;
}

/** Who each contact is in an outside customer profile (same order as `contacts`; null: unknown) and how the lookup went. */
export type ProfileOf = (contacts: readonly SeenContact[]) => Promise<{ readonly refs: readonly (string | null)[]; readonly status: 'ok' | 'partial' | 'unavailable' }>;

/**
 * People across each pair of channels, from the contacts' channels, the active links between them (by index) and each
 * contact's profile ref: contacts joined by a link or by the same ref are one person. Pure; exported for tests.
 */
export function peopleByPair(channels: readonly string[], links: readonly (readonly [number, number])[], refs: readonly (string | null)[]): ContactsByChannel['people'] {
  const groups = (edges: readonly (readonly [number, number])[]) => {
    const parent = channels.map((_, i) => i);
    const find = (i: number): number => {
      while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
      return i;
    };
    for (const [a, b] of edges) parent[find(a)] = find(b);
    return find;
  };
  const firstOfRef = new Map<string, number>();
  const sameRef: [number, number][] = [];
  refs.forEach((ref, i) => {
    if (ref === null) return;
    const j = firstOfRef.get(ref);
    if (j === undefined) firstOfRef.set(ref, i);
    else sameRef.push([i, j]);
  });
  const linkOnly = groups(links);
  const person = groups([...links, ...sameRef]);
  const spans = (find: (i: number) => number) => {
    const m = new Map<number, Set<string>>();
    channels.forEach((c, i) => m.set(find(i), (m.get(find(i)) ?? new Set<string>()).add(c)));
    return m;
  };
  const linkSpan = spans(linkOnly);
  const personSpan = spans(person);
  const names = [...new Set(channels)].sort();
  const out: { channels: [string, string]; people: number; byLink: number; byProfile: number }[] = [];
  for (const [x, a] of names.entries()) {
    for (const b of names.slice(x + 1)) {
      // A person counts byLink when some group of linked contacts inside it already reaches both channels.
      const viaLink = new Set(channels.flatMap((_, i) => (linkSpan.get(linkOnly(i))!.has(a) && linkSpan.get(linkOnly(i))!.has(b) ? [person(i)] : [])));
      const both = [...personSpan].filter(([, s]) => s.has(a) && s.has(b)).map(([root]) => root);
      const byLink = both.filter((root) => viaLink.has(root)).length;
      if (both.length > 0) out.push({ channels: [a, b], people: both.length, byLink, byProfile: both.length - byLink });
    }
  }
  return out;
}

/** (ADR-053 F2) Bridge codes, links between contacts and the person they form (migration 0034). */
export class PostgresContactLinks implements ContactLinkStore {
  readonly #pool: Pool;
  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async recordBridgeCode(contact: ContactRef, codeSha256: string): Promise<BridgeCodeRecording> {
    if (!SHA256.test(codeSha256)) throw new PlatformError('validation', 'invalid_bridge_code', 'a bridge code hash is 64 hex characters');
    const recent = await query<{ n: string }>(
      this.#pool,
      `select count(*) as n from contact_bridge_codes where channel = $1 and conversation_key = $2 and created_at > clock_timestamp() - make_interval(secs => $3)`,
      [contact.channel, contact.conversationKey, BRIDGE_CODE_TTL_MS / 1000],
    );
    if (Number(recent.rows[0]?.n ?? 0) >= BRIDGE_CODES_PER_WINDOW) return 'limited';
    // An expired code's row is not evidence (the link keeps its own): a new code with the same hash replaces it.
    const r = await query(
      this.#pool,
      `insert into contact_bridge_codes (code_sha256, channel, conversation_key, expires_at) values ($1, $2, $3, clock_timestamp() + make_interval(secs => $4))
       on conflict (code_sha256) do update set channel = excluded.channel, conversation_key = excluded.conversation_key, created_at = clock_timestamp(),
         expires_at = excluded.expires_at, redeemed_at = null, redeemed_channel = null, redeemed_key = null
        where contact_bridge_codes.expires_at <= clock_timestamp()`,
      [codeSha256, contact.channel, contact.conversationKey, BRIDGE_CODE_TTL_MS / 1000],
    );
    return (r.rowCount ?? 0) > 0 ? 'recorded' : 'duplicate';
  }

  async redeemBridgeCode(codeSha256: string, contact: ContactRef, inboundId: string): Promise<ContactLinkRecord | null> {
    return withTransaction(this.#pool, async (client) => {
      const code = await client.query<{ channel: string; conversation_key: string }>(
        `select channel, conversation_key from contact_bridge_codes
          where code_sha256 = $1 and redeemed_at is null and expires_at > clock_timestamp() and channel <> $2 for update`,
        [codeSha256, contact.channel],
      );
      const issuer = code.rows[0];
      if (!issuer) return null;
      await client.query(`update contact_bridge_codes set redeemed_at = clock_timestamp(), redeemed_channel = $2, redeemed_key = $3 where code_sha256 = $1`, [codeSha256, contact.channel, contact.conversationKey]);
      return this.#link(client, { channel: issuer.channel, conversationKey: issuer.conversation_key }, contact, 'bridge_code', { inboundId }, null, BRIDGE_CODE_ACTOR);
    });
  }

  /** A person of the team links the contacts of two tasks, with a reason. An active link of the pair is returned as is. */
  async linkTasks(taskIdA: string, taskIdB: string, reason: string, humanRef: string): Promise<{ link: ContactLinkRecord; created: boolean }> {
    if (taskIdA === taskIdB) throw new PlatformError('validation', 'same_task', 'two different tasks are needed to link');
    return withTransaction(this.#pool, async (client) => {
      const [a, b] = [await this.#contactOf(client, taskIdA), await this.#contactOf(client, taskIdB)];
      if (a.channel === b.channel && a.conversationKey === b.conversationKey) throw new PlatformError('validation', 'same_contact', 'both tasks are the same contact');
      const existing = await this.#active(client, a, b);
      if (existing) return { link: existing, created: false };
      return { link: await this.#link(client, a, b, 'operator', { taskIds: [taskIdA, taskIdB] }, reason, humanRef), created: true };
    });
  }

  async revoke(linkId: string, reason: string, humanRef: string): Promise<ContactLinkRecord> {
    const r = await query<LinkRow>(
      this.#pool,
      `update contact_links set revoked_at = clock_timestamp(), revoked_by = $2, revoke_reason = $3 where link_id = $1 and revoked_at is null returning ${LINK_COLUMNS}`,
      [linkId, humanRef, reason],
    );
    if (r.rows[0]) return toLink(r.rows[0]);
    const known = await query(this.#pool, 'select 1 from contact_links where link_id = $1', [linkId]);
    throw (known.rowCount ?? 0) > 0
      ? new PlatformError('conflict', 'link_already_revoked', 'the link was already revoked')
      : new PlatformError('not_found', 'link_not_found', 'no such link');
  }

  /** The person a task's contact belongs to: every contact joined by active links (at most PERSON_MAX_CONTACTS). */
  async personOfTask(taskId: string): Promise<{ contacts: PersonContact[] }> {
    const start = await this.#contactOf(this.#pool, taskId);
    // ponytail: walks by depth up to the cap; a person is a handful of contacts, so cycles cost nothing that matters.
    const r = await query<{ channel: string; conversation_key: string; link_id: string | null; method: 'bridge_code' | 'operator' | null; reason: string | null; created_by: string | null; created_at: Date | null; task_ids: string[] }>(
      this.#pool,
      `with recursive walk (channel, conversation_key, link_id, depth) as (
         select $1::text, $2::text, null::uuid, 0
         union
         select case when l.a_channel = w.channel and l.a_key = w.conversation_key then l.b_channel else l.a_channel end,
                case when l.a_channel = w.channel and l.a_key = w.conversation_key then l.b_key else l.a_key end,
                l.link_id, w.depth + 1
           from walk w join contact_links l on l.revoked_at is null
            and ((l.a_channel = w.channel and l.a_key = w.conversation_key) or (l.b_channel = w.channel and l.b_key = w.conversation_key))
          where w.depth < $3
       ), people as (
         select distinct on (channel, conversation_key) channel, conversation_key, link_id, depth from walk order by channel, conversation_key, depth
       )
       select p.channel, p.conversation_key, p.link_id, l.method, l.reason, l.created_by, l.created_at,
              coalesce(array(select b.task_id::text from channel_conversation_bindings b
                              where b.channel = p.channel and b.conversation_key = p.conversation_key and b.task_id is not null order by b.created_at), '{}') as task_ids
         from people p left join contact_links l on l.link_id = p.link_id
        order by p.depth, p.channel limit $3`,
      [start.channel, start.conversationKey, PERSON_MAX_CONTACTS],
    );
    return {
      contacts: r.rows.map((row) => ({
        channel: row.channel,
        taskIds: row.task_ids,
        link: row.link_id && row.method && row.created_by && row.created_at
          ? { linkId: row.link_id, method: row.method, reason: row.reason, createdBy: row.created_by, createdAt: row.created_at.toISOString() } : null,
      })),
    };
  }

  /**
   * How many contacts had a conversation in the last `days` days, per channel, and, for each pair of channels, how many
   * of them are joined by an active link to a contact of the other channel that also had one. Counts only, never a key.
   * Both sides are counted because a person may have two contacts on one side (two browsers, one phone).
   * `people`: those contacts as people, joined by links and, when `profileOf` is given, by the same customer profile; the
   * contacts' keys go only to `profileOf`. Without it, or when it fails, people are joined by links alone.
   */
  async contactsByChannel(days: number, profileOf?: ProfileOf): Promise<ContactsByChannel> {
    const now = new Date();
    const since = new Date(now.getTime() - days * 86_400_000);
    const seen = 'select distinct channel, conversation_key from channel_conversation_bindings where task_id is not null and created_at >= $1';
    const [contacts, pairs, channels, linked] = await Promise.all([
      // ponytail: the latest notice address of a contact only; a contact who left two emails is matched by the last one.
      query<{ channel: string; conversation_key: string; recipient_ref: string | null; notice_address: string | null }>(
        this.#pool,
        `with seen as (${seen})
         select s.channel, s.conversation_key,
                (array_agg(b.recipient_ref order by b.created_at desc) filter (where b.redacted_at is null))[1] as recipient_ref,
                (array_agg(b.notice_address order by b.created_at desc) filter (where b.redacted_at is null and b.notice_address is not null))[1] as notice_address
           from seen s join channel_conversation_bindings b on b.channel = s.channel and b.conversation_key = s.conversation_key
          group by 1, 2`,
        [since],
      ),
      query<{ a_channel: string; a_key: string; b_channel: string; b_key: string }>(
        this.#pool,
        `with seen as (${seen})
         select l.a_channel, l.a_key, l.b_channel, l.b_key from contact_links l
           join seen sa on sa.channel = l.a_channel and sa.conversation_key = l.a_key
           join seen sb on sb.channel = l.b_channel and sb.conversation_key = l.b_key
          where l.revoked_at is null`,
        [since],
      ),
      query<{ channel: string; n: number }>(this.#pool, `select channel, count(*)::int as n from (${seen}) s group by channel order by channel`, [since]),
      query<{ a_channel: string; b_channel: string; a: number; b: number }>(
        this.#pool,
        `with seen as (${seen})
         select l.a_channel, l.b_channel, count(distinct l.a_key)::int as a, count(distinct l.b_key)::int as b
           from contact_links l
           join seen sa on sa.channel = l.a_channel and sa.conversation_key = l.a_key
           join seen sb on sb.channel = l.b_channel and sb.conversation_key = l.b_key
          where l.revoked_at is null and l.a_channel <> l.b_channel
          group by 1, 2 order by 1, 2`,
        [since],
      ),
    ]);
    const index = new Map(contacts.rows.map((r, i) => [`${r.channel}\u0000${r.conversation_key}`, i]));
    const links = pairs.rows.map((l) => [index.get(`${l.a_channel}\u0000${l.a_key}`)!, index.get(`${l.b_channel}\u0000${l.b_key}`)!] as const);
    const seenContacts = contacts.rows.map((r) => ({ channel: r.channel, recipientRef: r.recipient_ref, noticeAddress: r.notice_address }));
    const profile = profileOf
      ? await profileOf(seenContacts).catch(() => ({ refs: [] as (string | null)[], status: 'unavailable' as const }))
      : { refs: [] as (string | null)[], status: 'off' as const };
    const refs = seenContacts.map((_, i) => profile.refs[i] ?? null);
    return {
      generatedAt: now.toISOString(),
      days,
      channels: channels.rows.map((r) => ({ channel: r.channel, contacts: r.n })),
      linked: linked.rows.map((r) => ({ channels: [r.a_channel, r.b_channel], contacts: [r.a, r.b] })),
      people: peopleByPair(seenContacts.map((c) => c.channel), links, refs),
      profileMatch: profile.status,
    };
  }

  /** The task's own channel key, for the customer lookup (never returned to a caller): the WhatsApp number or the web visitor's notice email, neither once redacted. */
  async keyOfTask(taskId: string): Promise<{ channel: string; phone: string | null; email: string | null }> {
    const r = await this.#pool.query<{ channel: string; recipient_ref: string; redacted_at: Date | null; notice_address: string | null }>(
      'select channel, recipient_ref, redacted_at, notice_address from channel_conversation_bindings where task_id = $1', [taskId]);
    const row = r.rows[0];
    if (!row) throw new PlatformError('not_found', 'task_without_contact', 'the task has no conversation with a contact');
    return { channel: row.channel, phone: row.redacted_at ? null : row.recipient_ref, email: row.redacted_at ? null : row.notice_address };
  }

  /** The customer's messages of the task, newest first (at most 50): read for an invoice number they wrote. */
  async contactTextsOfTask(taskId: string): Promise<string[]> {
    const r = await this.#pool.query<{ text: string | null }>(
      `select m.content->>'text' as text from task_inputs i join memory_entries m on m.entry_id = i.memory_entry_id
        where i.task_id = $1 order by i.received_at desc limit 50`, [taskId]);
    return r.rows.flatMap((row) => (row.text ? [row.text] : []));
  }

  async #contactOf(db: Pool | PoolClient, taskId: string): Promise<ContactRef> {
    const r = await db.query<{ channel: string; conversation_key: string }>('select channel, conversation_key from channel_conversation_bindings where task_id = $1', [taskId]);
    const row = r.rows[0];
    if (!row) throw new PlatformError('not_found', 'task_without_contact', 'the task has no conversation with a contact');
    return { channel: row.channel, conversationKey: row.conversation_key };
  }

  async #active(client: PoolClient, x: ContactRef, y: ContactRef): Promise<ContactLinkRecord | null> {
    const [a, b] = ordered(x, y);
    const r = await client.query<LinkRow>(
      `select ${LINK_COLUMNS} from contact_links where a_channel = $1 and a_key = $2 and b_channel = $3 and b_key = $4 and revoked_at is null`,
      [a.channel, a.conversationKey, b.channel, b.conversationKey],
    );
    return r.rows[0] ? toLink(r.rows[0]) : null;
  }

  /** Inserts the link, or returns the active one of the pair (a concurrent link of the same pair wins, no error). */
  async #link(client: PoolClient, x: ContactRef, y: ContactRef, method: 'bridge_code' | 'operator', evidence: Record<string, unknown>, reason: string | null, createdBy: string): Promise<ContactLinkRecord> {
    const [a, b] = ordered(x, y);
    const r = await client.query<LinkRow>(
      `insert into contact_links (a_channel, a_key, b_channel, b_key, method, evidence, reason, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (a_channel, a_key, b_channel, b_key) where revoked_at is null do nothing returning ${LINK_COLUMNS}`,
      [a.channel, a.conversationKey, b.channel, b.conversationKey, method, JSON.stringify(evidence), reason, createdBy],
    );
    if (r.rows[0]) return toLink(r.rows[0]);
    const existing = await this.#active(client, a, b);
    if (!existing) throw new PlatformError('conflict', 'link_race', 'the pair changed while linking; retry');
    return existing;
  }
}
