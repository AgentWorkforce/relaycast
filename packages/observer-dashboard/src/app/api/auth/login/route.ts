import { NextRequest, NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import {
  observerBindingMatches,
  resolveRelayServerCandidatesFromRequest,
  retryAfterHeader,
  selectEngineForKey,
} from '../../../../lib/relay-server';
import { mintObserverStreamToken, revokePreviousObserverStreamToken } from '../../../../lib/observer-token';
import { isObserverToken, isWorkspaceKey } from '@relaycast/types';

const COOKIE_NAME = 'relaycast_key';
const AGENT_COOKIE_NAME = 'relaycast_agent_token';
const WS_TOKEN_COOKIE_NAME = 'relaycast_ws_token';
const WS_TOKEN_ID_COOKIE_NAME = 'relaycast_ws_token_id';
const CONNECT_OBSERVER_ID_COOKIE_NAME = 'relaycast_connect_observer_id';
const ENGINE_COOKIE_NAME = 'relaycast_engine';
const COOKIE_MAX_AGE = 60 * 60 * 24 * 30; // 30 days

/**
 * POST /api/auth/login
 * Validates the API key against the candidate engines (gateway first, api
 * fallback), remembers the resolved engine, and sets httpOnly cookies.
 *
 * Accepts either a full workspace key (`rk_live_...` / `ar_ws_...`) or a
 * scoped, read-only observer token (`ot_live_...` / `ar_ob_...`). The credential is used for read-only REST
 * (the engine enforces observer scope restrictions on every request), but the
 * realtime endpoint (`GET /v1/ws`) accepts *only* an observer token with
 * `stream:read`. So when the login credential is a workspace key we mint a
 * scoped observer token here and use that as the stream credential; an
 * `ot_live_` login already works on the stream directly.
 *
 * The workspace admin key is never used as the stream credential: if minting
 * fails, the stream token is left unset (the realtime socket simply does not
 * connect) rather than handing an admin key to a long-lived browser socket.
 */
export async function POST(request: NextRequest) {
  try {
    const { apiKey, connectObserverId } = await request.json();

    if (typeof apiKey !== 'string' || (!isWorkspaceKey(apiKey) && !isObserverToken(apiKey))) {
      return NextResponse.json({ success: false, error: 'Invalid API key format' }, { status: 400 });
    }
    if (
      connectObserverId !== undefined &&
      (typeof connectObserverId !== 'string' ||
        !/^ot_(?!live_)[A-Za-z0-9_-]+$/.test(connectObserverId) ||
        !isObserverToken(apiKey))
    ) {
      return NextResponse.json({ success: false, error: 'Invalid Connect observer binding' }, { status: 400 });
    }

    // Always probe the server-configured candidates (prevents SSRF). The first
    // engine that accepts the key wins; gateway is tried before legacy api.
    const candidates = resolveRelayServerCandidatesFromRequest(request);
    const {
      baseUrl: relayServer,
      rejectedAny,
      inconclusiveAny,
      observerTokenId,
      retryAfterMs,
    } = await selectEngineForKey(candidates, apiKey);

    if (!relayServer) {
      if (!rejectedAny || inconclusiveAny) {
        return NextResponse.json(
          { success: false, error: 'Unable to validate API key' },
          { status: 503, headers: retryAfterHeader(retryAfterMs) },
        );
      }

      return NextResponse.json({ success: false, error: 'Invalid API key' }, { status: 401 });
    }
    if (!observerBindingMatches(connectObserverId, observerTokenId)) {
      return NextResponse.json({ success: false, error: 'Observer binding mismatch' }, { status: 401 });
    }

    // Resolve the stream credential. An observer-token login is already a valid
    // stream credential; a workspace-key login mints a scoped observer token.
    // The admin key is never used for the stream — on mint failure the stream
    // token stays unset (null) and the realtime socket does not connect.
    let wsToken: string | null = null;
    let wsTokenId: string | null = null;
    if (isObserverToken(apiKey)) {
      wsToken = apiKey;
    } else {
      const minted = await mintObserverStreamToken(relayServer, apiKey);
      if (minted) {
        wsToken = minted.token;
        wsTokenId = minted.id;
      } else {
        console.error('[api/auth/login] Failed to mint observer stream token for workspace key');
      }
    }

    const cookieStore = await cookies();
    const previousApiKey = cookieStore.get(COOKIE_NAME)?.value;
    const previousWsToken = cookieStore.get(WS_TOKEN_COOKIE_NAME)?.value;
    const previousWsTokenId = cookieStore.get(WS_TOKEN_ID_COOKIE_NAME)?.value;
    const previousEngine = cookieStore.get(ENGINE_COOKIE_NAME)?.value;
    const cookieOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax' as const,
      path: '/',
      maxAge: COOKIE_MAX_AGE,
    };

    cookieStore.set(COOKIE_NAME, apiKey, cookieOptions);

    if (connectObserverId) {
      cookieStore.set(CONNECT_OBSERVER_ID_COOKIE_NAME, connectObserverId, cookieOptions);
    } else {
      cookieStore.delete(CONNECT_OBSERVER_ID_COOKIE_NAME);
    }

    // Agent cookie remains for compatibility with existing client shape.
    // Both workspace keys and observer tokens are accepted by the read-only
    // endpoints used in this dashboard.
    cookieStore.set(AGENT_COOKIE_NAME, apiKey, cookieOptions);

    // Stream credential (observer token) kept separate from the REST key so the
    // realtime socket never carries a workspace admin key. When there is no
    // stream token, clear any stale cookies rather than leaving an old one.
    if (wsToken) {
      cookieStore.set(WS_TOKEN_COOKIE_NAME, wsToken, cookieOptions);
    } else {
      cookieStore.delete(WS_TOKEN_COOKIE_NAME);
    }

    // Revoke the token minted for the browser's previous workspace session,
    // even when the new login uses a Connect observer capability. A direct
    // observer login may reuse the same token, including after rotation.
    await revokePreviousObserverStreamToken({
      previousApiKey,
      previousStreamToken: previousWsToken,
      previousTokenId: previousWsTokenId,
      previousEngine,
      candidates,
      nextApiKey: apiKey,
      nextEngine: relayServer,
      nextTokenId: wsTokenId ?? observerTokenId,
    });
    // Remember the minted token id so logout can revoke it on the engine.
    if (wsTokenId) {
      cookieStore.set(WS_TOKEN_ID_COOKIE_NAME, wsTokenId, cookieOptions);
    } else {
      cookieStore.delete(WS_TOKEN_ID_COOKIE_NAME);
    }

    // Remember the resolved engine so session/check/logout target it directly
    // without re-probing both engines on every request.
    cookieStore.set(ENGINE_COOKIE_NAME, relayServer, cookieOptions);

    return NextResponse.json({
      success: true,
      apiKey,
      agentToken: apiKey,
      wsToken,
      baseUrl: relayServer,
    });
  } catch (error) {
    console.error('[api/auth/login] Error:', error);
    return NextResponse.json({ success: false, error: 'Login failed' }, { status: 500 });
  }
}
