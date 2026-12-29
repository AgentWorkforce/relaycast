import type {
  StoreState,
  RelayStore,
  Listener,
  ChannelMessages,
  ThreadData,
  ChannelDetail,
  ConnectionStatus,
} from './types.js';

export const DEFAULT_CHANNEL_MESSAGES: ChannelMessages = { messages: [], loading: false, error: null };
export const DEFAULT_THREAD: ThreadData = { parent: null, replies: [], loading: false, error: null };
export const DEFAULT_CHANNEL_DETAIL: ChannelDetail = { channel: null, members: [], loading: false, error: null };
export const DEFAULT_CHANNELS: StoreState['channels'] = { data: [], loading: false, error: null };
export const DEFAULT_AGENTS: StoreState['agents'] = { data: [], loading: false, error: null };
export const DEFAULT_INBOX: StoreState['inbox'] = { data: null, loading: false, error: null };
export const DEFAULT_DMS: StoreState['dms'] = { data: [], loading: false, error: null };
export const DEFAULT_CONNECTION_STATUS: ConnectionStatus = 'disconnected';

function initialState(): StoreState {
  return {
    channelMessages: {},
    threads: {},
    channels: DEFAULT_CHANNELS,
    channelDetails: {},
    agents: DEFAULT_AGENTS,
    inbox: DEFAULT_INBOX,
    dms: DEFAULT_DMS,
    connectionStatus: DEFAULT_CONNECTION_STATUS,
  };
}

export function createStore(): RelayStore {
  let state = initialState();
  const listeners = new Set<Listener>();

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    getState() {
      return state;
    },

    setState(partial) {
      state = { ...state, ...partial };
      notify();
    },

    updateChannelMessages(channel, updater) {
      const prev = state.channelMessages[channel] ?? DEFAULT_CHANNEL_MESSAGES;
      state = {
        ...state,
        channelMessages: { ...state.channelMessages, [channel]: updater(prev) },
      };
      notify();
    },

    updateThread(messageId, updater) {
      const prev = state.threads[messageId] ?? DEFAULT_THREAD;
      state = {
        ...state,
        threads: { ...state.threads, [messageId]: updater(prev) },
      };
      notify();
    },

    updateChannelDetail(name, updater) {
      const prev = state.channelDetails[name] ?? DEFAULT_CHANNEL_DETAIL;
      state = {
        ...state,
        channelDetails: { ...state.channelDetails, [name]: updater(prev) },
      };
      notify();
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
