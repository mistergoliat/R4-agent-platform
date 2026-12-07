import { describe, expect, it } from 'vitest';
import { NOTICE_ADDRESS_CAPABILITY_ID, maskAddress, noticeAddressCapability } from '@r4-sales/agent';

/** (ADR-081 D3a, N2) channel.notice_address.set@1: only an address the contact wrote, on the open binding, masked back. */
const entry = (kind: 'contact' | 'agent' | 'operator', text: string) => ({ cursor: 'c', at: '2026-12-07T18:00:00Z', kind, text, refs: {}, delivery: null });
const THREAD = [
  entry('contact', 'Hola, me llegó la barra doblada'),
  entry('agent', '¿Me das tu correo? Por ejemplo nombre@correo.cl'),
  entry('contact', 'Mi correo es Ana.Perez@Gmail.com.'),
  entry('operator', 'También puedes escribir a ventas@tienda.cl'),
];
const context = { execution: { taskId: 'task-1', correlationId: 'c' }, attempt: 1, signal: new AbortController().signal } as never;

function harness(options: { notices?: boolean; open?: boolean } = {}) {
  const set: [string, string][] = [];
  const notices = options.notices === false ? null : { setNoticeAddress: (taskId: string, address: string) => { set.push([taskId, address]); return Promise.resolve(options.open !== false); } };
  const cap = noticeAddressCapability({ conversation: { thread: () => Promise.resolve(THREAD) } as never, notices });
  return { set, run: (email: string) => cap.execute({ email }, context) };
}

describe('channel.notice_address.set@1', () => {
  it('records an address the contact wrote (any case, trailing dot) and returns it masked', async () => {
    const h = harness();
    expect(await h.run(' ana.perez@gmail.com ')).toMatchObject({ status: 'applied', result: { recipientMasked: 'an***@gmail.com' } });
    expect(h.set).toEqual([['task-1', 'ana.perez@gmail.com']]);
  });

  it('refuses an invented address, one the agent or a person wrote, and an invalid one: nothing recorded', async () => {
    const h = harness();
    expect(await h.run('otra@gmail.com')).toMatchObject({ status: 'rejected', code: 'email_not_from_contact' });
    expect(await h.run('nombre@correo.cl')).toMatchObject({ status: 'rejected', code: 'email_not_from_contact' });
    expect(await h.run('ventas@tienda.cl')).toMatchObject({ status: 'rejected', code: 'email_not_from_contact' });
    expect(await h.run('ana.perez@gmail.com, x@y.cl')).toMatchObject({ status: 'rejected', code: 'invalid_email' });
    expect(h.set).toEqual([]);
  });

  it('with the notice off it refuses and tells the agent never to promise it; a closed conversation records nothing', async () => {
    const off = harness({ notices: false });
    const r = await off.run('ana.perez@gmail.com');
    expect(r).toMatchObject({ status: 'failed', code: 'notice_unavailable' });
    expect(r.status === 'failed' && r.message).toMatch(/never promise/);
    expect(await harness({ open: false }).run('ana.perez@gmail.com')).toMatchObject({ status: 'failed', code: 'conversation_closed' });
  });

  it('is a channel primitive: no agent, domain or store vocabulary in its contract', () => {
    const { definition } = noticeAddressCapability({ conversation: { thread: () => Promise.resolve([]) } as never, notices: null });
    expect(definition.capabilityId).toBe(NOTICE_ADDRESS_CAPABILITY_ID);
    expect(definition.description).not.toMatch(/sales|quote|customer|order|pedido|store|tienda|desk/i);
    expect(maskAddress('a@b.cl')).toBe('a***@b.cl');
  });
});
