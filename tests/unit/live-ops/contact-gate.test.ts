import { describe, expect, it } from 'vitest';
import { createSilentLogger } from '@r4/observability';
import { CONTACT_TURN_WAIT_MS, ContactSweep, decideContact, isOptOut, localClock, normalizeContactText, type ContactCandidate, type ContactDecisionRecord, type ContactStore, type ContactTurnState, type ContactTurns } from '@r4/live-ops';
import { SALES_CONTACT_RULES as RULES, SALES_OPT_OUT } from '@r4-sales/agent/production';

/** ADR-055 C1: the contact gate decides messages on the platform's own initiative, in the owner's rule order. */
// Wednesday 2026-11-25 12:00 in Chile (UTC-3, daylight saving).
const NOON = new Date('2026-11-25T15:00:00.000Z');
const H = 3_600_000;
const facts = (over: Partial<Parameters<typeof decideContact>[0]> = {}) => ({ now: NOON, optedOut: false, humanOwned: false, sent: [], lastInboundAt: new Date(NOON.getTime() - 20 * H), template: false, ...over });

describe('contact gate (rules in order)', () => {
  it('lets a message out in hours, inside the window, with no recent message', () => {
    expect(decideContact(facts(), RULES)).toEqual({ outcome: 'send', rule: 'allowed' });
  });

  it('opt-out first and final, then a person on the case, then the frequency, then the hours, then the channel', () => {
    const sunday = new Date('2026-11-29T15:00:00.000Z');
    const everything = facts({ optedOut: true, humanOwned: true, sent: [new Date(sunday.getTime() - H)], now: sunday, lastInboundAt: new Date(0) });
    expect(decideContact(everything, RULES)).toEqual({ outcome: 'stopped', rule: 'opt_out' });
    expect(decideContact({ ...everything, optedOut: false }, RULES)).toEqual({ outcome: 'wait', rule: 'human' });
    expect(decideContact({ ...everything, optedOut: false, humanOwned: false }, RULES)).toEqual({ outcome: 'wait', rule: 'gap' });
    expect(decideContact({ ...everything, optedOut: false, humanOwned: false, sent: [] }, RULES)).toEqual({ outcome: 'wait', rule: 'hours' });
    expect(decideContact(facts({ lastInboundAt: new Date(NOON.getTime() - 24 * H) }), RULES)).toEqual({ outcome: 'stopped', rule: 'channel' });
    expect(decideContact(facts({ lastInboundAt: new Date(NOON.getTime() - 96 * H), template: true }), RULES)).toEqual({ outcome: 'send', rule: 'allowed' });
  });

  it('at most 1 per 3 days and 4 per 30 days, all sources counted', () => {
    const day = 86_400_000;
    expect(decideContact(facts({ sent: [new Date(NOON.getTime() - 3 * day + 60_000)] }), RULES).rule).toBe('gap');
    expect(decideContact(facts({ sent: [new Date(NOON.getTime() - 3 * day)] }), RULES).outcome).toBe('send');
    const four = [4, 8, 12, 16].map((d) => new Date(NOON.getTime() - d * day));
    expect(decideContact(facts({ sent: four }), RULES)).toEqual({ outcome: 'wait', rule: 'monthly_cap' });
    expect(decideContact(facts({ sent: four.slice(1) }), RULES).outcome).toBe('send');
  });

  it('hours: Monday to Saturday 9:00–20:00 in Chile, daylight saving included', () => {
    expect(localClock(NOON, 'America/Santiago')).toEqual({ weekday: 3, minute: 12 * 60 });
    const at = (iso: string) => decideContact(facts({ now: new Date(iso), lastInboundAt: new Date(new Date(iso).getTime() - H) }), RULES).outcome;
    expect(at('2026-11-25T11:59:00.000Z')).toBe('wait'); // 08:59
    expect(at('2026-11-25T12:00:00.000Z')).toBe('send'); // 09:00
    expect(at('2026-11-25T22:59:00.000Z')).toBe('send'); // 19:59
    expect(at('2026-11-25T23:00:00.000Z')).toBe('wait'); // 20:00
    expect(at('2026-11-28T15:00:00.000Z')).toBe('send'); // Saturday
    expect(at('2026-11-29T15:00:00.000Z')).toBe('wait'); // Sunday
    expect(at('2026-07-01T13:00:00.000Z')).toBe('send'); // winter (UTC-4): 09:00
  });
});

describe('opt-out words', () => {
  it('equality after normalization: case, accents, punctuation and emoji do not matter; a longer sentence is not an opt-out', () => {
    expect(normalizeContactText('  ¡No quiero MÁS mensajes! 🙏 ')).toBe('no quiero mas mensajes');
    for (const t of ['BAJA', 'baja.', 'No me escriban', 'no me escriban!!', 'No quiero más mensajes']) expect(isOptOut(SALES_OPT_OUT, t)).toBe(true);
    for (const t of ['no me escriban más tarde', 'la baja de precio', 'bajar', 'quiero la barra baja', '']) expect(isOptOut(SALES_OPT_OUT, t)).toBe(false);
  });
});

describe('contact sweep', () => {
  const candidate = (over: Partial<ContactCandidate> = {}): ContactCandidate => ({
    sourceRef: 'sales.quote-followup:q1:1', purpose: 'seguimiento', channel: 'whatsapp', conversationKey: 'a'.repeat(64), taskId: 't1',
    lastInboundAt: new Date(NOON.getTime() - 20 * H), deadline: new Date(NOON.getTime() + H), text: 'Hola', template: null, noticeKey: 'sales.followup-1:q1', ...over,
  });
  function harness(c: ContactCandidate[], options: { humanOwned?: boolean; optedOut?: boolean; now?: Date } = {}) {
    const decisions: ContactDecisionRecord[] = [];
    const notices: string[] = [];
    const contacts: ContactStore = {
      optedOut: () => Promise.resolve(options.optedOut ?? false),
      recordOptOut: () => Promise.resolve(true),
      sentSince: (_channel, key) => Promise.resolve(decisions.filter((d) => d.outcome === 'send' && d.conversationKey === key).map(() => NOON)),
      recordDecision: (d) => {
        if (decisions.some((x) => x.sourceRef === d.sourceRef)) return Promise.resolve(false);
        decisions.push(d);
        return Promise.resolve(true);
      },
    };
    const store = {
      taskState: () => Promise.resolve({ humanOwned: options.humanOwned ?? false } as never),
      createPlatformNotice: (n: { noticeKey: string }) => {
        notices.push(n.noticeKey);
        return Promise.resolve({ record: { outboundId: '00000000-0000-7000-8000-000000000001' } as never, replayed: false });
      },
    };
    const sweep = (mode: 'observe' | 'active') => new ContactSweep({ store, contacts, source: { due: () => Promise.resolve({ now: options.now ?? NOON, candidates: c }) }, rules: RULES, mode, logger: createSilentLogger() });
    return { decisions, notices, sweep };
  }

  it('(ADR-077) an observed source is decided and recorded in observe whatever the mode, and never enqueued', async () => {
    const h = harness([candidate()]);
    const other = candidate({ sourceRef: 'sales.interest-followup:t2', noticeKey: 'sales.interest-followup:t2', taskId: 't2', conversationKey: 'b'.repeat(64) });
    const sweep = new ContactSweep({
      store: { taskState: () => Promise.resolve({ humanOwned: false } as never), createPlatformNotice: (n: { noticeKey: string }) => { h.notices.push(n.noticeKey); return Promise.resolve({ record: { outboundId: '00000000-0000-7000-8000-000000000002' } as never, replayed: false }); } },
      contacts: { optedOut: () => Promise.resolve(false), recordOptOut: () => Promise.resolve(true), sentSince: () => Promise.resolve([]), recordDecision: (d) => { h.decisions.push(d); return Promise.resolve(true); } },
      source: { due: () => Promise.resolve({ now: NOON, candidates: [candidate()] }) }, observed: [{ due: () => Promise.resolve({ now: NOON, candidates: [other] }) }],
      rules: RULES, mode: 'active', logger: createSilentLogger(),
    });
    expect(await sweep.sweep()).toEqual({ sent: 1, observed: 1, stopped: 0, dropped: 0, failed: 0 });
    expect(h.notices).toEqual(['sales.followup-1:q1']);
    expect(h.decisions.map((d) => [d.sourceRef, d.mode, d.outcome, d.outboundId === null])).toEqual([['sales.quote-followup:q1:1', 'active', 'send', false], ['sales.interest-followup:t2', 'observe', 'send', true]]);
    // Without a main source (a gateway that composes only observed ones): the same, and still nothing enqueued.
    const alone = harness([]);
    const only = new ContactSweep({
      store: { taskState: () => Promise.resolve({ humanOwned: false } as never), createPlatformNotice: () => Promise.reject(new Error('an observed source never enqueues')) },
      contacts: { optedOut: () => Promise.resolve(false), recordOptOut: () => Promise.resolve(true), sentSince: () => Promise.resolve([]), recordDecision: (d) => { alone.decisions.push(d); return Promise.resolve(true); } },
      observed: [{ due: () => Promise.resolve({ now: NOON, candidates: [other] }) }], rules: RULES, mode: 'active', logger: createSilentLogger(),
    });
    expect(await only.sweep()).toEqual({ sent: 0, observed: 1, stopped: 0, dropped: 0, failed: 0 });
    expect(alone.decisions.map((d) => [d.mode, d.outcome, d.outboundId])).toEqual([['observe', 'send', null]]);
  });
  it('observe decides and records, never enqueues; a second sweep does not decide twice', async () => {
    const h = harness([candidate()]);
    expect(await h.sweep('observe').sweep()).toMatchObject({ observed: 1, sent: 0 });
    expect(await h.sweep('observe').sweep()).toMatchObject({ observed: 0 });
    expect(h.notices).toEqual([]);
    expect(h.decisions).toEqual([expect.objectContaining({ mode: 'observe', outcome: 'send', rule: 'allowed', rulesVersion: 'sales-contact@2', outboundId: null })]);
  });

  it('active enqueues the free text as a platform notice and records its outbound; a template stays observed', async () => {
    const h = harness([candidate(), candidate({ sourceRef: 'sales.quote-followup:q2:2', noticeKey: 'sales.followup-2:q2', conversationKey: 'b'.repeat(64), template: { name: 'seguimiento_cotizacion', language: 'es', parameters: ['PC-1', '28-11-2026'] } })]);
    expect(await h.sweep('active').sweep()).toMatchObject({ sent: 1, observed: 1 });
    expect(h.notices).toEqual(['sales.followup-1:q1']);
    expect(h.decisions.map((d) => [d.mode, d.outboundId !== null])).toEqual([['active', true], ['observe', false]]);
  });

  it('a held candidate waits (no record) until its deadline, then is dropped with the rule that held it; an opt-out stops it', async () => {
    const waiting = harness([candidate()], { humanOwned: true });
    expect(await waiting.sweep('active').sweep()).toMatchObject({ dropped: 0, sent: 0 });
    expect(waiting.decisions).toEqual([]);
    const late = harness([candidate()], { humanOwned: true, now: new Date(NOON.getTime() + 2 * H) });
    expect(await late.sweep('active').sweep()).toMatchObject({ dropped: 1 });
    expect(late.decisions[0]).toMatchObject({ outcome: 'dropped', rule: 'human' });
    const allowedButLate = harness([candidate({ deadline: new Date(NOON.getTime() - 1) })]);
    await allowedButLate.sweep('active').sweep();
    expect(allowedButLate.decisions[0]).toMatchObject({ outcome: 'dropped', rule: 'deadline' });
    expect(allowedButLate.notices).toEqual([]);
    const out = harness([candidate()], { optedOut: true });
    await out.sweep('active').sweep();
    expect(out.decisions[0]).toMatchObject({ outcome: 'stopped', rule: 'opt_out' });
    expect(out.notices).toEqual([]);
  });
});

describe('(ADR-077 T4) contact turns: the agent writes, the platform holds and checks', () => {
  const H2 = 3_600_000;
  const accept = (reply: string) => (/\d/.test(reply) ? null : `${reply}\n[baja]`);
  const candidate = (over: Partial<ContactCandidate> = {}): ContactCandidate => ({
    sourceRef: 'sales.interest-followup:t1', purpose: 'seguimiento', channel: 'whatsapp', conversationKey: 'a'.repeat(64), taskId: 't1',
    lastInboundAt: new Date(NOON.getTime() - 20 * H2), deadline: new Date(NOON.getTime() + 3 * H2), text: 'Referencia\n[baja]', template: null, noticeKey: 'sales.interest-followup:t1',
    agent: { frame: '[r4:seguimiento] marco', accept }, ...over,
  });
  type Turn = ContactTurnState;
  function harness(options: { turn?: Turn | null; optedOut?: boolean; sent?: Date[]; now?: Date; opens?: boolean; c?: ContactCandidate } = {}) {
    const decisions: ContactDecisionRecord[] = [];
    const log: string[] = [];
    let turn = options.turn ?? null;
    const turns: ContactTurns = {
      open: (c, frame) => {
        log.push(`open:${c.sourceRef}:${frame}`);
        if (options.opens === false) return Promise.resolve(false);
        turn = { openedAt: options.now ?? NOON, ended: false, replies: [], closing: null, superseded: false, humanOwned: false, failure: null };
        return Promise.resolve(true);
      },
      state: () => Promise.resolve(turn),
      deliverReply: (stepId, text) => (log.push(`reply:${stepId}:${text}`), Promise.resolve('o-reply')),
      retry: (c, failure) => (log.push(`retry:${c.sourceRef}:${failure.requestId}`), Promise.resolve()),
      deliverOnFailure: (requestId, text) => (log.push(`failure:${requestId}:${text}`), Promise.resolve('o-failure')),
    };
    const sweep = (mode: 'observe' | 'active', at: Date = options.now ?? NOON, withTurns = true) => new ContactSweep({
      store: { taskState: () => Promise.resolve({ humanOwned: false } as never), createPlatformNotice: (n: { noticeKey: string; text: string }) => (log.push(`notice:${n.noticeKey}:${n.text}`), Promise.resolve({ record: { outboundId: 'o-notice' } as never, replayed: false })) },
      contacts: {
        optedOut: () => Promise.resolve(options.optedOut ?? false), recordOptOut: () => Promise.resolve(true), sentSince: () => Promise.resolve(options.sent ?? []),
        recordDecision: (d) => (decisions.some((x) => x.sourceRef === d.sourceRef) ? Promise.resolve(false) : (decisions.push(d), Promise.resolve(true))),
      },
      source: { due: () => Promise.resolve({ now: at, candidates: [options.c ?? candidate()] }) }, rules: RULES, mode, logger: createSilentLogger(), ...(withTurns ? { turns } : {}),
    });
    return { decisions, log, sweep, setTurn: (t: Partial<Turn>) => (turn = { ...turn!, ...t }) };
  }
  const ended = (replies: string[], over: Partial<Turn> = {}): Turn => ({ openedAt: NOON, ended: true, replies: replies.map((text, i) => ({ stepId: `s${i}`, text })), closing: null, superseded: false, humanOwned: false, failure: null, ...over });

  it('the gate lets it out: the turn opens with the frame and nothing is decided yet; one accepted reply goes with the platform line, once', async () => {
    const h = harness();
    expect(await h.sweep('active').sweep()).toEqual({ sent: 0, observed: 0, stopped: 0, dropped: 0, failed: 0 });
    expect(h.log).toEqual(['open:sales.interest-followup:t1:[r4:seguimiento] marco']);
    expect(h.decisions).toEqual([]);
    // Still writing, inside the wait: nothing.
    await h.sweep('active', new Date(NOON.getTime() + 60_000)).sweep();
    expect(h.decisions).toEqual([]);
    h.setTurn({ ended: true, replies: [{ stepId: 's1', text: 'Hola, ¿te quedó alguna duda?' }] });
    expect(await h.sweep('active').sweep()).toMatchObject({ sent: 1 });
    expect(h.log.at(-1)).toBe('reply:s1:Hola, ¿te quedó alguna duda?\n[baja]');
    expect(h.decisions).toEqual([expect.objectContaining({ mode: 'active', outcome: 'send', rule: 'allowed', text: 'Hola, ¿te quedó alguna duda?\n[baja]', outboundId: 'o-reply' })]);
    expect(await h.sweep('active').sweep()).toMatchObject({ sent: 0 });
  });

  it('a reply that fails the check, several replies, none, a failed run or no answer in time: the reference text instead', async () => {
    const priced = harness({ turn: ended(['Sale 399990']) });
    await priced.sweep('active').sweep();
    expect(priced.log).toEqual(['notice:sales.interest-followup:t1:Referencia\n[baja]']);
    expect(priced.decisions[0]).toMatchObject({ outcome: 'send', rule: 'reference', text: 'Referencia\n[baja]', outboundId: 'o-notice' });
    const two = harness({ turn: ended(['Hola', '¿Y?']) });
    await two.sweep('active').sweep();
    expect(two.log).toEqual(['notice:sales.interest-followup:t1:Referencia\n[baja]']);
    const none = harness({ turn: ended([]) });
    await none.sweep('active').sweep();
    expect(none.decisions[0]).toMatchObject({ rule: 'reference' });
    // The model failed: its platform hold carries the reference text (sent while no person took it), at once.
    const failed = harness({ turn: ended([], { failure: { requestId: 'h1', reason: 'model_failure', attempt: 2 } }) });
    await failed.sweep('active').sweep();
    expect(failed.log).toEqual(['failure:h1:Referencia\n[baja]']);
    expect(failed.decisions[0]).toMatchObject({ outcome: 'send', rule: 'reference', outboundId: 'o-failure' });
    // The model is down (the run keeps retrying): after CONTACT_TURN_WAIT_MS, still inside the window.
    const slow = harness({ turn: { ...ended([]), ended: false } });
    await slow.sweep('active', new Date(NOON.getTime() + CONTACT_TURN_WAIT_MS - 1)).sweep();
    expect(slow.decisions).toEqual([]);
    await slow.sweep('active', new Date(NOON.getTime() + CONTACT_TURN_WAIT_MS)).sweep();
    expect(slow.decisions[0]).toMatchObject({ outcome: 'send', rule: 'reference' });
    expect(slow.log).toEqual(['notice:sales.interest-followup:t1:Referencia\n[baja]']);
  });

  it('nothing goes once the contact wrote, a person took it, or past the deadline (window): the reason is recorded', async () => {
    for (const [over, rule] of [[{ superseded: true }, 'contact_wrote'], [{ humanOwned: true }, 'human']] as const) {
      const h = harness({ turn: ended(['Hola'], over) });
      expect(await h.sweep('active').sweep()).toMatchObject({ dropped: 1, sent: 0 });
      expect(h.decisions[0]).toMatchObject({ outcome: 'dropped', rule, outboundId: null });
      expect(h.log).toEqual([]);
    }
    const late = harness({ turn: ended(['Hola']), now: new Date(NOON.getTime() + 4 * H2) });
    await late.sweep('active').sweep();
    expect(late.decisions[0]).toMatchObject({ outcome: 'dropped', rule: 'deadline' });
    expect(late.log).toEqual([]);
  });

  it('the gate still decides first: opt-out, frequency and hours never open a turn (no model call); observe never opens one', async () => {
    const out = harness({ optedOut: true });
    await out.sweep('active').sweep();
    expect(out.decisions[0]).toMatchObject({ outcome: 'stopped', rule: 'opt_out' });
    const gap = harness({ sent: [new Date(NOON.getTime() - H2)] });
    expect(await gap.sweep('active').sweep()).toMatchObject({ dropped: 0, sent: 0 });
    const sunday = harness({ now: new Date('2026-11-29T15:00:00.000Z'), c: candidate({ lastInboundAt: new Date('2026-11-28T20:00:00.000Z'), deadline: new Date('2026-11-29T20:00:00.000Z') }) });
    await sunday.sweep('active').sweep();
    const window = harness({ c: candidate({ lastInboundAt: new Date(NOON.getTime() - 24 * H2) }) });
    await window.sweep('active').sweep();
    expect(window.decisions[0]).toMatchObject({ outcome: 'stopped', rule: 'channel' });
    for (const h of [out, gap, sunday, window]) expect(h.log).toEqual([]);
    const observed = harness();
    expect(await observed.sweep('observe').sweep()).toMatchObject({ observed: 1 });
    expect(observed.log).toEqual([]);
    expect(observed.decisions[0]).toMatchObject({ mode: 'observe', text: 'Referencia\n[baja]', outboundId: null });
    // Without turns composed the candidate is an ordinary one: its text goes.
    const plain = harness();
    await plain.sweep('active', NOON, false).sweep();
    expect(plain.log).toEqual(['notice:sales.interest-followup:t1:Referencia\n[baja]']);
  });

  it('autonomy off: the turn does not open and nothing is recorded until it can, or until the deadline drops it', async () => {
    const off = harness({ opens: false });
    await off.sweep('active').sweep();
    expect(off.decisions).toEqual([]);
    await off.sweep('active', new Date(NOON.getTime() + 3.5 * H2)).sweep();
    expect(off.decisions[0]).toMatchObject({ outcome: 'dropped', rule: 'deadline' });
  });

  it('(ADR-086) optional: an accepted reply goes; silence, a refused reply, a failed run or no answer send nothing and say why', async () => {
    const c = candidate({ agent: { frame: 'marco', delivery: 'optional', accept } });
    const cases: [Turn, string, string, string][] = [
      [ended(['Volvió el stock, ¿lo vemos?']), 'send', 'allowed', 'Volvió el stock, ¿lo vemos?\n[baja]'],
      [ended([], { closing: 'nada nuevo que decir' }), 'dropped', 'declined', 'nada nuevo que decir'],
      [ended(['cuesta 9']), 'dropped', 'refused', 'cuesta 9'],
      [ended([], { failure: { requestId: 'h1', reason: 'model_failure', attempt: 2 } }), 'dropped', 'turn_failed', 'Referencia\n[baja]'],
      [ended([], { ended: false, openedAt: new Date(NOON.getTime() - CONTACT_TURN_WAIT_MS) }), 'dropped', 'turn_timeout', 'Referencia\n[baja]'],
    ];
    for (const [turn, outcome, rule, text] of cases) {
      const h = harness({ turn, c });
      await h.sweep('active').sweep();
      expect(h.decisions).toEqual([expect.objectContaining({ outcome, rule, text, outboundId: outcome === 'send' ? 'o-reply' : null })]);
      expect(h.log.length).toBe(outcome === 'send' ? 1 : 0);
    }
  });

  it('(ADR-086) the first failure of a turn nobody waits for is retried, not decided; a required one keeps its reference text', async () => {
    const failure = { requestId: 'h1', reason: 'model_failure', attempt: 1 };
    const h = harness({ turn: ended([], { failure }), c: candidate({ agent: { frame: 'marco', delivery: 'optional', accept } }) });
    await h.sweep('active').sweep();
    expect(h.log).toEqual(['retry:sales.interest-followup:t1:h1']);
    expect(h.decisions).toEqual([]);
    const required = harness({ turn: ended([], { failure }) });
    await required.sweep('active').sweep();
    expect(required.log).toEqual(['failure:h1:Referencia\n[baja]']);
  });

  it('(ADR-086) never: it works outside hours and frequency, nothing goes; a withheld candidate opens no turn', async () => {
    const c = candidate({ agent: { frame: 'marco', delivery: 'never', accept } });
    const night = harness({ c: { ...c, deadline: new Date('2026-11-30T00:00:00.000Z') }, now: new Date('2026-11-29T06:00:00.000Z'), sent: [NOON] });
    await night.sweep('active').sweep();
    expect(night.log).toEqual(['open:sales.interest-followup:t1:marco']);
    const done = harness({ c, turn: ended(['Hola']) });
    await done.sweep('active').sweep();
    expect(done.log).toEqual([]);
    expect(done.decisions).toEqual([expect.objectContaining({ outcome: 'dropped', rule: 'held', outboundId: null })]);
    const control = harness({ c: candidate({ withheld: 'control' }) });
    await control.sweep('active').sweep();
    expect(control.log).toEqual([]);
    expect(control.decisions).toEqual([expect.objectContaining({ outcome: 'dropped', rule: 'control' })]);
  });
});
