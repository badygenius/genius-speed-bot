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
        const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        return {
            users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {},
            wishes: Array.isArray(parsed.wishes) ? parsed.wishes : []
        };
    } catch {
        return { users: {}, wishes: [] };
    }
}

function saveStore(data) {
    const tmpFile = `${DB_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2));
    fs.renameSync(tmpFile, DB_FILE);
}

const store = loadStore();
const sockets = new Map();
const pairingLocks = new Map();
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

function waitForWsOpen(sock, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
        const ws = sock?.ws;
        if (ws && ws.readyState === 1) {
            return resolve();
        }

        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error('Socket haikufunguka kwa wakati (timeout). Jaribu tena.'));
        }, timeoutMs);

        const onOpen = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve();
        };

        const onClose = () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error('Muunganisho wa WhatsApp ulifungwa kabla ya kutoa pairing code.'));
        };

        const cleanup = () => {
            clearTimeout(timer);
            if (ws?.off) {
                ws.off('open', onOpen);
                ws.off('close', onClose);
            }
        };

        if (ws?.on) {
            ws.on('open', onOpen);
            ws.on('close', onClose);
        } else {
            const interval = setInterval(() => {
                const currentState = sock?.ws?.readyState;
                if (currentState === 1) {
                    clearInterval(interval);
                    if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        resolve();
                    }
                }
            }, 250);
            setTimeout(() => clearInterval(interval), timeoutMs);
        }
    });
}

function formatPairingCode(rawCode) {
    if (!rawCode || typeof rawCode !== 'string') return null;
    const clean = rawCode.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (clean.length < 8) return null;
    const eight = clean.slice(0, 8);
    return {
        raw: eight,
        formatted: `${eight.slice(0, 4)}-${eight.slice(4, 8)}`
    };
}

function setPairingLock(phone, ttlMs = 90_000) {
    clearPairingLock(phone);
    const timer = setTimeout(() => {
        pairingLocks.delete(phone);
    }, ttlMs);
    pairingLocks.set(phone, timer);
}

function clearPairingLock(phone) {
    const timer = pairingLocks.get(phone);
    if (timer) {
        clearTimeout(timer);
        pairingLocks.delete(phone);
    }
}

async function createSession(phone, { forPairing = false } = {}) {
    const cleanPhone = String(phone).replace(/[^0-9]/g, '');
    const sessionPath = path.join(SESSIONS_DIR, cleanPhone);

    const oldSock = sockets.get(cleanPhone);
    if (oldSock) {
        try {
            oldSock.ev.removeAllListeners('connection.update');
            oldSock.end(new Error('Restarting session'));
        } catch (_) {}
        sockets.delete(cleanPhone);
    }

    if (forPairing) {
        fs.rmSync(sessionPath, { recursive: true, force: true });
    }
    fs.mkdirSync(sessionPath, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const userRecord = getUserRecord(cleanPhone);

    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.ubuntu('Chrome'),
        printQRInTerminal: false,
        syncFullHistory: false,
        markOnlineOnConnect: !forPairing,
        connectTimeoutMs: 60_000,
        defaultQueryTimeoutMs: 60_000
    });

    sockets.set(cleanPhone, sock);
    sock.ev.on('creds.update', saveCreds);

    let pairingCompleted = false;

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;

        if (connection === 'open') {
            pairingCompleted = true;
            userRecord.connected = true;
            saveStore(store);
            clearPairingLock(cleanPhone);
            console.log(`[GENIUS SPEED] Connected: ${cleanPhone}`);
        } else if (connection === 'close') {
            userRecord.connected = false;
            saveStore(store);

            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const loggedOut = statusCode === DisconnectReason.loggedOut;

            if (loggedOut) {
                clearPairingLock(cleanPhone);
                fs.rmSync(sessionPath, { recursive: true, force: true });
                if (sockets.get(cleanPhone) === sock) {
                    sockets.delete(cleanPhone);
                }
                return;
            }

            if (sockets.get(cleanPhone) === sock) {
                sockets.delete(cleanPhone);
            }

            if (!pairingLocks.has(cleanPhone) && !forPairing) {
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
        if (state.creds.registered || pairingCompleted) {
            throw new Error('Namba hii tayari imesajiliwa.');
        }

        await waitForWsOpen(sock, 20000);
        await new Promise((r) => setTimeout(r, 1500));

        if (typeof sock.requestPairingCode !== 'function') {
            throw new Error('Toleo la Baileys halina requestPairingCode.');
        }

        const rawCode = await sock.requestPairingCode(cleanPhone);
        const parsed = formatPairingCode(rawCode);
        if (!parsed) {
            throw new Error('WhatsApp haikurudisha pairing code sahihi.');
        }
        return parsed;
    }

    return null;
}

app.get('/api/pair', async (req, res) => {
    const phone = String(req.query.number || '').replace(/[^0-9]/g, '');
    if (phone.length < 7 || phone.length > 15) {
        return res.status(400).json({ error: 'Weka namba ya kimataifa sahihi (mf. 2577..., 2557..., 1...)' });
    }

    if (pairingLocks.has(phone)) {
        return res.status(429).json({ error: 'Ombi la pairing linaendelea kwa namba hii. Subiri sekunde chache.' });
    }

    setPairingLock(phone);

    try {
        const pairData = await createSession(phone, { forPairing: true });
        const expiresAt = Date.now() + 60_000;
        otps.set(phone, { code: pairData.formatted, rawCode: pairData.raw, expiresAt });

        return res.json({
            phone,
            code: pairData.formatted,
            rawCode: pairData.raw,
            expiresIn: 60,
            settings: getUserRecord(phone).settings
        });
    } catch (err) {
        clearPairingLock(phone);
        console.error(`Pairing error (${phone}):`, err);
        return res.status(500).json({
            error: 'Imeshindwa kutoa pairing code: ' + (err?.message || 'Hitilafu isiyojulikana')
        });
    }
});

app.get('/api/user/:phone', (req, res) => {
    const phone = String(req.params.phone || '').replace(/[^0-9]/g, '');
    const record = getUserRecord(phone);
    const sock = sockets.get(phone);
    const connected = Boolean(sock?.user || record.connected);
    res.json({ phone, connected, settings: record.settings });
});

app.post('/api/settings', (req, res) => {
    const phone = String(req.body?.phone || '').replace(/[^0-9]/g, '');
    if (!phone) return res.status(400).json({ error: 'Namba inahitajika' });

    const record = getUserRecord(phone);
    const incoming = req.body?.settings || {};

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
    const phone = String(req.body?.phone || '').replace(/[^0-9]/g, '');
    const target = String(req.body?.target || '').replace(/[^0-9]/g, '');
    const message = String(req.body?.message || '').trim();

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
    const name = String(req.body?.name || 'Mgeni').slice(0, 40);
    const message = String(req.body?.message || '').slice(0, 240);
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
