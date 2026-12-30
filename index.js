const express = require('express');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    Browsers,
    DisconnectReason,
    jidNormalizedUser,
    downloadContentFromMessage
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const DATA_DIR = path.join(__dirname, 'data');
const SESSIONS_DIR = path.join(__dirname, 'sessions');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const DB_FILE = path.join(DATA_DIR, 'store.json');

function loadStore() {
    if (!fs.existsSync(DB_FILE)) {
        return {
            users: {},
            wishes: [
                { name: 'GENIUS SPEED', message: 'Heri ya Mwaka Mpya 2027! Bot ipo hewani 24/7.' }
            ]
        };
    }
    try {
        return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    } catch {
        return { users: {}, wishes: [] };
    }
}

function saveStore(data) {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

const store = loadStore();
const sockets = new Map();
const pairingLocks = new Set();
const messageCache = new Map();
const otps = new Map();

const DEFAULT_SETTINGS = {
    emoji: '❤️',
    randomEmoji: false,
    autoViewStatus: true,
    autoLikeStatus: true,
    antiDelete: true,
    viewOnceCapture: true,
    viewOnceToSelf: true,
    autoReply: false,
    autoReplyText: 'Habari! Ninatumia GENIUS SPEED BOT, nitakujibu punde.',
    newYearWishEnabled: true
};

function sanitizeEmoji(input, fallback = '❤️') {
    if (typeof input !== 'string') return fallback;
    const trimmed = input.trim();
    if (!trimmed) return fallback;
    const chars = [...trimmed].slice(0, 4).join('');
    return chars || fallback;
}

function getUserRecord(phone) {
    const clean = String(phone).replace(/[^0-9]/g, '');
    if (!store.users[clean]) {
        store.users[clean] = {
            phone: clean,
            connected: false,
            settings: { ...DEFAULT_SETTINGS },
            updatedAt: Date.now()
        };
        saveStore(store);
    } else {
        store.users[clean].settings = { ...DEFAULT_SETTINGS, ...store.users[clean].settings };
    }
    return store.users[clean];
}

function pickStatusEmoji(settings) {
    if (settings.randomEmoji) {
        const pool = ['❤️', '🔥', '✨', '🎉', '💯', '👏', '🤩', '⚡'];
        return pool[Math.floor(Math.random() * pool.length)];
    }
    return sanitizeEmoji(settings.emoji, '❤️');
}

function unwrapMessage(msgContent) {
    if (!msgContent) return { content: null, isViewOnce: false };

    const vo =
        msgContent.viewOnceMessage?.message ||
        msgContent.viewOnceMessageV2?.message ||
        msgContent.viewOnceMessageV2Extension?.message;

    if (vo) {
        return { content: vo, isViewOnce: true };
    }

    const inner =
        msgContent.ephemeralMessage?.message ||
        msgContent.documentWithCaptionMessage?.message ||
        msgContent;

    const flagVo = Boolean(
        inner?.imageMessage?.viewOnce ||
        inner?.videoMessage?.viewOnce ||
        inner?.audioMessage?.viewOnce
    );

    return { content: inner, isViewOnce: flagVo };
}

async function streamToBuffer(stream) {
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

async function handleViewOnce(sock, cleanPhone, jid, senderJid, rawMessage, settings) {
    if (!settings.viewOnceCapture) return;

    const { content, isViewOnce } = unwrapMessage(rawMessage);
    if (!isViewOnce || !content) return;

    let mediaType = null;
    let mediaObj = null;

    if (content.imageMessage) {
        mediaType = 'image';
        mediaObj = content.imageMessage;
    } else if (content.videoMessage) {
        mediaType = 'video';
        mediaObj = content.videoMessage;
    } else if (content.audioMessage) {
        mediaType = 'audio';
        mediaObj = content.audioMessage;
    }

    if (!mediaType || !mediaObj) return;

    try {
        const stream = await downloadContentFromMessage(mediaObj, mediaType);
        const buffer = await streamToBuffer(stream);
        const captionBase = mediaObj.caption ? `\nCaption: ${mediaObj.caption}` : '';
        const senderNum = (senderJid || jid || '').split('@')[0];
        const caption = `👁️ *GENIUS SPEED View Once*\nKutoka: +${senderNum}${captionBase}`;

        const targetJid = settings.viewOnceToSelf && sock.user?.id
            ? jidNormalizedUser(sock.user.id)
            : jid;

        if (mediaType === 'image') {
            await sock.sendMessage(targetJid, { image: buffer, caption });
        } else if (mediaType === 'video') {
            await sock.sendMessage(targetJid, { video: buffer, caption });
        } else if (mediaType === 'audio') {
            await sock.sendMessage(targetJid, {
                audio: buffer,
                mimetype: mediaObj.mimetype || 'audio/ogg; codecs=opus',
                ptt: Boolean(mediaObj.ptt)
            });
        }
    } catch (err) {
        console.error(`ViewOnce error (${cleanPhone}):`, err.message);
    }
}

async function createSession(phone, { forPairing = false } = {}) {
    const cleanPhone = String(phone).replace(/[^0-9]/g, '');
    const sessionPath = path.join(SESSIONS_DIR, cleanPhone);
    fs.mkdirSync(sessionPath, { recursive: true });

    const oldSock = sockets.get(cleanPhone);
    if (forPairing && oldSock) {
        try { oldSock.end(new Error('Restarting for pairing')); } catch (_) {}
        sockets.delete(cleanPhone);
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const userRecord = getUserRecord(cleanPhone);

    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.ubuntu('Chrome'),
        printQRInTerminal: false,
        syncFullHistory: false,
        markOnlineOnConnect: true,
        connectTimeoutMs: 60_000,
        defaultQueryTimeoutMs: 60_000
    });

    sockets.set(cleanPhone, sock);
    sock.ev.on('creds.update', saveCreds);

    let resolvePairReady;
    const pairReadyPromise = new Promise((resolve) => {
        resolvePairReady = resolve;
    });

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (forPairing && !state.creds.registered && (qr || connection === 'connecting')) {
            resolvePairReady(true);
        }

        if (connection === 'open') {
            userRecord.connected = true;
            saveStore(store);
            pairingLocks.delete(cleanPhone);
            console.log(`[GENIUS SPEED] Connected: ${cleanPhone}`);
        } else if (connection === 'close') {
            userRecord.connected = false;
            saveStore(store);

            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const loggedOut = statusCode === DisconnectReason.loggedOut;

            if (loggedOut) {
                pairingLocks.delete(cleanPhone);
                fs.rmSync(sessionPath, { recursive: true, force: true });
                sockets.delete(cleanPhone);
                return;
            }

            if (!pairingLocks.has(cleanPhone)) {
                setTimeout(() => {
                    createSession(cleanPhone).catch(() => {});
                }, 4000);
            }
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const currentSettings = getUserRecord(cleanPhone).settings;

        for (const msg of messages) {
            if (!msg?.message || msg.key.fromMe) continue;

            const jid = msg.key.remoteJid;
            const msgId = msg.key.id;
            const senderJid = msg.key.participant || jid;

            if (jid && jid !== 'status@broadcast') {
                messageCache.set(`${cleanPhone}:${jid}:${msgId}`, msg);
            }

            if (jid === 'status@broadcast') {
                const author = msg.key.participant ? jidNormalizedUser(msg.key.participant) : null;
                try {
                    if (currentSettings.autoViewStatus) {
                        await sock.readMessages([msg.key]);
                    }
                    if (currentSettings.autoLikeStatus && author) {
                        const emoji = pickStatusEmoji(currentSettings);
                        const ownJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
                        const statusJidList = [...new Set([author, ownJid].filter(Boolean))];

                        await sock.sendMessage(
                            'status@broadcast',
                            { react: { key: msg.key, text: emoji } },
                            { statusJidList }
                        );
                    }
                } catch (e) {
                    console.error(`Status error (${cleanPhone}):`, e.message);
                }
                continue;
            }

            await handleViewOnce(sock, cleanPhone, jid, senderJid, msg.message, currentSettings);

            if (currentSettings.autoReply && jid && !jid.endsWith('@g.us')) {
                try {
                    await sock.sendMessage(jid, { text: currentSettings.autoReplyText });
                } catch (_) {}
            }
        }
    });

    sock.ev.on('messages.update', async (updates) => {
        const currentSettings = getUserRecord(cleanPhone).settings;
        if (!currentSettings.antiDelete) return;

        for (const item of updates) {
            const protocolMsg = item.update?.message?.protocolMessage;
            const isRevoke = protocolMsg?.type === 0 || item.update?.messageStubType === 1;
            if (!isRevoke) continue;

            const jid = item.key.remoteJid;
            const targetId = protocolMsg?.key?.id || item.key.id;
            const cached = messageCache.get(`${cleanPhone}:${jid}:${targetId}`);
            if (!cached) continue;

            const { content } = unwrapMessage(cached.message);
            const text =
                content?.conversation ||
                content?.extendedTextMessage?.text ||
                content?.imageMessage?.caption ||
                content?.videoMessage?.caption ||
                '[Media / Ujumbe usio wa maandishi]';

            try {
                await sock.sendMessage(jid, {
                    text: `🛡️ *GENIUS SPEED Anti-Delete*\nUjumbe uliofutwa:\n> ${text}`
                });
            } catch (_) {}
        }
    });

    if (forPairing) {
        await Promise.race([
            pairReadyPromise,
            new Promise((r) => setTimeout(r, 4000))
        ]);
        const rawCode = await sock.requestPairingCode(cleanPhone);
        return rawCode?.match(/.{1,4}/g)?.join('-') || rawCode;
    }

    return null;
}

app.get('/api/pair', async (req, res) => {
    const phone = (req.query.number || '').replace(/[^0-9]/g, '');
    if (phone.length < 7 || phone.length > 15) {
        return res.status(400).json({ error: 'Weka namba ya kimataifa sahihi (mf. 2557..., 2577..., 1...)' });
    }

    try {
        pairingLocks.add(phone);
        const code = await createSession(phone, { forPairing: true });
        const expiresAt = Date.now() + 60_000;
        otps.set(phone, { code, expiresAt });

        res.json({
            phone,
            code,
            expiresIn: 60,
            settings: getUserRecord(phone).settings
        });
    } catch (err) {
        pairingLocks.delete(phone);
        res.status(500).json({ error: 'Imeshindwa kutoa pairing code: ' + err.message });
    }
});

app.get('/api/user/:phone', (req, res) => {
    const phone = (req.params.phone || '').replace(/[^0-9]/g, '');
    const record = getUserRecord(phone);
    const sock = sockets.get(phone);
    const connected = Boolean(sock?.user || record.connected);
    res.json({ phone, connected, settings: record.settings });
});

app.post('/api/settings', (req, res) => {
    const phone = (req.body.phone || '').replace(/[^0-9]/g, '');
    if (!phone) return res.status(400).json({ error: 'Namba inahitajika' });

    const record = getUserRecord(phone);
    const incoming = req.body.settings || {};

    record.settings = {
        ...record.settings,
        emoji: sanitizeEmoji(incoming.emoji, record.settings.emoji),
        randomEmoji: Boolean(incoming.randomEmoji),
        autoViewStatus: Boolean(incoming.autoViewStatus),
        autoLikeStatus: Boolean(incoming.autoLikeStatus),
        antiDelete: Boolean(incoming.antiDelete),
        viewOnceCapture: Boolean(incoming.viewOnceCapture),
        viewOnceToSelf: Boolean(incoming.viewOnceToSelf),
        autoReply: Boolean(incoming.autoReply),
        autoReplyText: typeof incoming.autoReplyText === 'string'
            ? incoming.autoReplyText.slice(0, 300)
            : record.settings.autoReplyText,
        newYearWishEnabled: Boolean(incoming.newYearWishEnabled)
    };
    record.updatedAt = Date.now();
    saveStore(store);

    res.json({ ok: true, settings: record.settings });
});

app.post('/api/send-wish', async (req, res) => {
    const phone = (req.body.phone || '').replace(/[^0-9]/g, '');
    const target = (req.body.target || '').replace(/[^0-9]/g, '');
    const message = (req.body.message || '').trim();

    if (!phone || !target || !message) {
        return res.status(400).json({ error: 'Jaza namba yako, namba ya mpokeaji, na ujumbe.' });
    }

    const sock = sockets.get(phone);
    if (!sock?.user) {
        return res.status(400).json({ error: 'Bot haija-connect kwa namba hii bado.' });
    }

    try {
        await sock.sendMessage(`${target}@s.whatsapp.net`, { text: message });
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: 'Imeshindwa kutuma: ' + err.message });
    }
});

app.get('/api/wishes', (req, res) => res.json(store.wishes));
app.post('/api/wishes', (req, res) => {
    const name = (req.body.name || 'Mgeni').toString().slice(0, 40);
    const message = (req.body.message || '').toString().slice(0, 240);
    if (!message) return res.status(400).json({ error: 'Ujumbe unahitajika' });
    store.wishes.unshift({ name, message });
    store.wishes = store.wishes.slice(0, 60);
    saveStore(store);
    res.json({ ok: true });
});

app.listen(PORT, () => {
    console.log(`GENIUS SPEED running on port ${PORT}`);
    for (const dir of fs.readdirSync(SESSIONS_DIR)) {
        const credsFile = path.join(SESSIONS_DIR, dir, 'creds.json');
        if (fs.existsSync(credsFile)) {
            createSession(dir).catch(() => {});
        }
    }
});
