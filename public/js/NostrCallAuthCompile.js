import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { SimplePool } from 'nostr-tools/pool';
import { BunkerSigner, createNostrConnectURI, parseBunkerInput } from 'nostr-tools/nip46';

const DEFAULT_SIGNER_RELAYS = [
    'wss://relay.nsec.app',
    'wss://bucket.coracle.social',
    'wss://relay.damus.io',
    'wss://nos.lol',
];

function extractHashTicket() {
    if (typeof window === 'undefined' || !window.location.hash) return '';
    const hash = window.location.hash.replace(/^#/, '');
    const params = new URLSearchParams(hash);
    const ticket = (params.get('joinTicket') || '').trim();
    if (ticket) {
        params.delete('joinTicket');
        const remaining = params.toString();
        const nextUrl = `${window.location.pathname}${window.location.search}${remaining ? '#' + remaining : ''}`;
        try {
            window.history.replaceState(null, '', nextUrl);
        } catch {}
    }
    return ticket;
}

async function fetchChallenge(roomId, baseOrigin = '') {
    const origin = baseOrigin || (typeof window !== 'undefined' ? window.location.origin : '');
    const res = await fetch(`${origin}/budabit-auth/challenge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room_id: roomId }),
    });
    const data = await res.json();
    if (!res.ok || !data?.challenge) {
        throw new Error(data?.error || 'Unable to request auth challenge');
    }
    return data.challenge;
}

async function exchangeAuthEvent(roomId, signedEvent, baseOrigin = '') {
    const origin = baseOrigin || (typeof window !== 'undefined' ? window.location.origin : '');
    const res = await fetch(`${origin}/budabit-auth/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room_id: roomId, event: signedEvent }),
    });
    const data = await res.json();
    if (!res.ok || !data?.joinTicket) {
        throw new Error(data?.error || 'Authentication failed');
    }
    return data;
}

function buildAuthEventTemplate(roomId, challenge, origin) {
    return {
        kind: 27235,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
            ['challenge', challenge],
            ['room', roomId],
            ['u', origin || (typeof window !== 'undefined' ? window.location.origin : '')],
        ],
        content: '',
    };
}

async function signInWithNip07(roomId, baseOrigin = '') {
    if (typeof window === 'undefined' || !window.nostr?.signEvent) {
        throw new Error('No Nostr browser extension (NIP-07) detected.');
    }
    const challenge = await fetchChallenge(roomId, baseOrigin);
    const template = buildAuthEventTemplate(roomId, challenge, baseOrigin);
    const signed = await window.nostr.signEvent(template);
    return exchangeAuthEvent(roomId, signed, baseOrigin);
}

function createNip46ConnectSession({
    roomId,
    baseOrigin = '',
    relays = DEFAULT_SIGNER_RELAYS,
    appName = 'BudaBit Calls',
    appUrl,
    onResumed,
} = {}) {
    const clientSecretKey = generateSecretKey();
    const clientPubkey = getPublicKey(clientSecretKey);
    const secret = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
        b.toString(16).padStart(2, '0'),
    ).join('');

    const origin = baseOrigin || (typeof window !== 'undefined' ? window.location.origin : '');
    const uri = createNostrConnectURI({
        clientPubkey,
        relays,
        secret,
        name: appName,
        url: appUrl || origin,
        perms: ['sign_event:27235', 'sign_event:22242'],
    });

    let pool = new SimplePool({ enableReconnect: true });
    let closed = false;
    let signer = null;
    let hiddenAt = 0;
    let lastResumeAt = 0;

    const cycleRelays = () => {
        if (closed) return;
        try {
            pool.close(relays);
        } catch {}
        if (typeof onResumed === 'function') onResumed();
    };

    const onVisibilityChange = () => {
        if (document.visibilityState === 'hidden') {
            hiddenAt = Date.now();
        } else if (hiddenAt && Date.now() - hiddenAt >= 1000) {
            hiddenAt = 0;
            const now = Date.now();
            if (now - lastResumeAt >= 3000) {
                lastResumeAt = now;
                setTimeout(cycleRelays, 250);
            }
        } else {
            hiddenAt = 0;
        }
    };

    const onFocus = () => {
        if (document.visibilityState !== 'hidden') {
            const now = Date.now();
            if (now - lastResumeAt >= 3000) {
                lastResumeAt = now;
                setTimeout(cycleRelays, 250);
            }
        }
    };

    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibilityChange);
        window.addEventListener('focus', onFocus);
        window.addEventListener('online', onFocus);
    }

    const cleanup = () => {
        closed = true;
        if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibilityChange);
            window.removeEventListener('focus', onFocus);
            window.removeEventListener('online', onFocus);
        }
        try {
            signer?.close?.();
        } catch {}
        try {
            pool.close(relays);
        } catch {}
    };

    const waitForAuth = async (timeoutMs = 180_000) => {
        try {
            signer = await BunkerSigner.fromURI(clientSecretKey, uri, { pool }, timeoutMs);
            const challenge = await fetchChallenge(roomId, origin);
            const template = buildAuthEventTemplate(roomId, challenge, origin);
            const signed = await signer.signEvent(template);
            return await exchangeAuthEvent(roomId, signed, origin);
        } finally {
            cleanup();
        }
    };

    return {
        uri,
        relays,
        waitForAuth,
        retry: cycleRelays,
        stop: cleanup,
    };
}

async function signInWithBunkerUri(bunkerInput, roomId, baseOrigin = '') {
    const bp = await parseBunkerInput(String(bunkerInput || '').trim());
    if (!bp) {
        throw new Error('Invalid bunker:// URI or NIP-05 bunker address.');
    }
    const clientSecretKey = generateSecretKey();
    const pool = new SimplePool({ enableReconnect: true });
    const signer = BunkerSigner.fromBunker(clientSecretKey, bp, { pool });
    try {
        await signer.connect();
        const origin = baseOrigin || (typeof window !== 'undefined' ? window.location.origin : '');
        const challenge = await fetchChallenge(roomId, origin);
        const template = buildAuthEventTemplate(roomId, challenge, origin);
        const signed = await signer.signEvent(template);
        return await exchangeAuthEvent(roomId, signed, origin);
    } finally {
        try {
            await signer.close();
        } catch {}
        try {
            pool.close(bp.relays || []);
        } catch {}
    }
}

window.BudabitCallAuth = {
    DEFAULT_SIGNER_RELAYS,
    extractHashTicket,
    fetchChallenge,
    exchangeAuthEvent,
    buildAuthEventTemplate,
    signInWithNip07,
    createNip46ConnectSession,
    signInWithBunkerUri,
};
