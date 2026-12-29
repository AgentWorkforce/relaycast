import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the SDK before importing bridge
const mockRegister = vi.fn();
const mockJoin = vi.fn();
const mockCreate = vi.fn();
const mockSend = vi.fn();
const mockDm = vi.fn();
const mockInbox = vi.fn();
const mockSearch = vi.fn();
const mockReply = vi.fn();
const mockReact = vi.fn();

const mockAgentClient = {
  channels: { join: mockJoin, create: mockCreate },
  send: mockSend,
  dm: mockDm,
  inbox: mockInbox,
  search: mockSearch,
  reply: mockReply,
  react: mockReact,
};

const mockWsInstances: Array<{
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
}> = [];

vi.mock('@relaycast/sdk', () => ({
  RelayCast: vi.fn().mockImplementation(function RelayCast() {
    return {
      agents: { register: mockRegister },
      as: vi.fn().mockReturnValue(mockAgentClient),
    };
  }),
  WsClient: vi.fn().mockImplementation(function WsClient() {
    const ws = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      subscribe: vi.fn(),
    };
    mockWsInstances.push(ws);
    return ws;
  }),
}));

import { OpenClawBridge } from '../bridge.js';

describe('OpenClawBridge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockWsInstances.length = 0;
    mockRegister.mockResolvedValue({
      id: '1',
      name: 'test-claw',
      token: 'at_live_test',
      status: 'online',
      created_at: new Date().toISOString(),
    });
    mockJoin.mockResolvedValue(undefined);
  });

  it('connects and registers as agent', async () => {
    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw', persona: 'Test bot' },
    });

    const agent = await bridge.connect();

    expect(mockRegister).toHaveBeenCalledWith({
      name: 'test-claw',
      type: 'agent',
      persona: 'Test bot',
    });
    expect(agent.name).toBe('test-claw');
    expect('token' in agent).toBe(false);
    expect(bridge.getToken()).toBe('at_live_test');
  });

  it('disconnects existing ws when connect() is called again', async () => {
    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
      realtime: true,
    });

    await bridge.connect();
    expect(mockWsInstances).toHaveLength(1);
    expect(mockWsInstances[0].disconnect).not.toHaveBeenCalled();

    await bridge.connect();
    expect(mockWsInstances).toHaveLength(2);
    expect(mockWsInstances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(mockWsInstances[1].connect).toHaveBeenCalledTimes(1);
  });

  it('keeps existing ws connected when repeat connect() fails during register or join', async () => {
    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
      channels: ['general'],
      realtime: true,
    });

    await bridge.connect();
    expect(mockWsInstances).toHaveLength(1);
    const firstWs = mockWsInstances[0];
    const firstAgent = bridge.getAgent();
    const firstToken = bridge.getToken();

    // Repeat connect fails during register
    mockRegister.mockRejectedValueOnce(new Error('register failed'));
    await expect(bridge.connect()).rejects.toThrow('register failed');
    expect(firstWs.disconnect).not.toHaveBeenCalled();
    expect(bridge.getWs()).toBe(firstWs);
    expect(bridge.getAgent()).toBe(firstAgent);
    expect(bridge.getToken()).toBe(firstToken);

    // Repeat connect fails during channel join (non-404) after register succeeds:
    // keep the newly registered token/agent (so callers can retry without 409)
    // and keep the existing working ws connected.
    mockRegister.mockResolvedValueOnce({
      id: '1',
      name: 'test-claw',
      token: 'at_live_new',
      status: 'online',
      created_at: new Date().toISOString(),
    });
    mockJoin.mockRejectedValueOnce(Object.assign(new Error('server error'), { status: 500 }));
    await expect(bridge.connect()).rejects.toThrow('server error');
    expect(firstWs.disconnect).not.toHaveBeenCalled();
    expect(bridge.getWs()).toBe(firstWs);
    expect(bridge.getToken()).toBe('at_live_new');
  });

  it('joins specified channels on connect', async () => {
    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
      channels: ['general', '#alerts'],
    });

    await bridge.connect();

    expect(mockJoin).toHaveBeenCalledWith('general');
    expect(mockJoin).toHaveBeenCalledWith('alerts');
  });

  it('creates channel when join fails with 404', async () => {
    mockJoin.mockRejectedValueOnce(Object.assign(new Error('not found'), { status: 404 }));
    mockCreate.mockResolvedValue({ name: 'new-channel' });

    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
      channels: ['new-channel'],
    });

    await bridge.connect();

    expect(mockJoin).toHaveBeenCalledWith('new-channel');
    expect(mockCreate).toHaveBeenCalledWith({ name: 'new-channel' });
  });

  it('creates channel when join fails with not_found code', async () => {
    mockJoin.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'not_found' }));
    mockCreate.mockResolvedValue({ name: 'new-channel' });

    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
      channels: ['new-channel'],
    });

    await bridge.connect();

    expect(mockCreate).toHaveBeenCalledWith({ name: 'new-channel' });
  });

  it('does not create channel on auth or 5xx errors', async () => {
    const authError = Object.assign(new Error('unauthorized'), { statusCode: 401 });
    mockJoin.mockRejectedValueOnce(authError);

    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
      channels: ['private-channel'],
    });

    await expect(bridge.connect()).rejects.toBe(authError);
    expect(mockCreate).not.toHaveBeenCalled();

    const serverError = Object.assign(new Error('server error'), { status: 500 });
    mockJoin.mockRejectedValueOnce(serverError);

    await expect(bridge.connect()).rejects.toBe(serverError);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('proxies send() to agent client', async () => {
    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
    });

    await bridge.connect();
    await bridge.send('#general', 'hello');

    expect(mockSend).toHaveBeenCalledWith('#general', 'hello');
  });

  it('proxies dm() to agent client', async () => {
    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
    });

    await bridge.connect();
    await bridge.dm('other-claw', 'hey');

    expect(mockDm).toHaveBeenCalledWith('other-claw', 'hey');
  });

  it('proxies reply() to agent client', async () => {
    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
    });

    await bridge.connect();
    await bridge.reply('msg123', 'replying');

    expect(mockReply).toHaveBeenCalledWith('msg123', 'replying');
  });

  it('proxies react() to agent client', async () => {
    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
    });

    await bridge.connect();
    await bridge.react('msg123', 'thumbsup');

    expect(mockReact).toHaveBeenCalledWith('msg123', 'thumbsup');
  });

  it('proxies search() to agent client', async () => {
    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
    });

    await bridge.connect();
    await bridge.search('deploy', { channel: 'ops' });

    expect(mockSearch).toHaveBeenCalledWith('deploy', { channel: 'ops' });
  });

  it('proxies inbox() to agent client', async () => {
    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
    });

    await bridge.connect();
    await bridge.inbox();

    expect(mockInbox).toHaveBeenCalled();
  });

  it('throws when using methods before connect()', () => {
    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
    });

    expect(() => bridge.getAgent()).toThrow('Bridge not connected');
  });

  it('cleans up on disconnect()', async () => {
    const bridge = new OpenClawBridge({
      apiKey: 'rk_test_key',
      claw: { name: 'test-claw' },
    });

    await bridge.connect();
    expect(bridge.getToken()).toBe('at_live_test');

    bridge.disconnect();
    expect(bridge.getToken()).toBeNull();
    expect(() => bridge.getAgent()).toThrow('Bridge not connected');
  });
});
