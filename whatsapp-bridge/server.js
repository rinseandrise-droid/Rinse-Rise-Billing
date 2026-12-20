/**
 * Lightweight multi-store WhatsApp bridge powered by @whiskeysockets/baileys (no Chromium).
 * Keeps an independent WhatsApp session per store (RR001, RR002, ...) in one process.
 * - RR001 uses the legacy directory `baileys-<CLIENT_ID>` so existing linked sessions stay connected.
 * - RR002 (and other stores) use `baileys-<CLIENT_ID>-<store>`.
 */
const express = require("express");
const fs = require("fs");
const path = require("path");
const pino = require("pino");
const QRCode = require("qrcode");

const app = express();
app.use(express.json({ limit: "25mb" }));

const PORT = Number(process.env.WHATSAPP_BRIDGE_PORT || 3001);
const DATA_DIR = path.resolve(
  process.env.DATA_DIR || path.join(__dirname, "..", "data")
);
const AUTH_DIR = path.resolve(
  process.env.WHATSAPP_AUTH_DIR || path.join(DATA_DIR, "whatsapp-auth")
);
const CLIENT_ID = process.env.WHATSAPP_CLIENT_ID || "rinse-rise";
const DEFAULT_STORE_CODE = "RR001";
const LOCK_FILE = path.join(AUTH_DIR, ".bridge.lock");
const IS_HOSTED = Boolean(process.env.RAILWAY_ENVIRONMENT);
const SEND_TIMEOUT_MS = Number(process.env.WHATSAPP_SEND_TIMEOUT_MS || 45000);
const FALLBACK_WA_VERSION = [2, 3000, 1057607588];

let baileysMod = null;
let bridgeStartedAt = Date.now();
let cachedWaVersion = null;
const sessions = new Map();

function normalizeStoreCode(raw) {
  const cleaned = String(raw || "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  return cleaned || DEFAULT_STORE_CODE;
}

function extractStoreCode(req) {
  return normalizeStoreCode(
    req.headers["x-store-code"] ||
      req.query?.store ||
      req.body?.store ||
      req.body?.storeCode ||
      DEFAULT_STORE_CODE
  );
}

function authDirForStore(storeCode) {
  const code = normalizeStoreCode(storeCode);
  if (code === DEFAULT_STORE_CODE) {
    return path.join(AUTH_DIR, `baileys-${CLIENT_ID}`);
  }
  return path.join(AUTH_DIR, `baileys-${CLIENT_ID}-${code.toLowerCase()}`);
}

function getOrCreateSession(storeCode) {
  const code = normalizeStoreCode(storeCode);
  if (sessions.has(code)) return sessions.get(code);
  const session = {
    storeCode: code,
    authDir: authDirForStore(code),
    startedAt: Date.now(),
    state: {
      ready: false,
      qr: null,
      lastError: null,
      phase: "booting",
      loadingPercent: 0,
      waState: null,
      authenticatingSince: null,
      sessionLinked: false,
      qrGeneration: 0,
      connectedPhone: null,
    },
    sock: null,
    initInProgress: false,
    initStarted: false,
    reconnectTimer: null,
    sendInProgress: false,
    sendInProgressSince: 0,
    sendQueue: Promise.resolve(),
    socketGeneration: 0,
    consecutiveFailures: 0,
  };
  sessions.set(code, session);
  return session;
}

function extractPhoneFromUser(user) {
  const raw = String(user?.id || "").trim();
  if (!raw) return null;
  const beforeAt = raw.split("@")[0] || "";
  const digits = beforeAt.split(":")[0].replace(/\D/g, "");
  return digits || null;
}

function isValidWaVersion(v) {
  return Array.isArray(v) && v.length === 3 && v.every((n) => Number.isFinite(n));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    sleep(ms).then(() => {
      const err = new Error(`${label} timed out after ${Math.round(ms / 1000)}s`);
      err.code = "TIMEOUT";
      throw err;
    }),
  ]);
}

async function resolveWaVersion(baileys) {
  const { fetchLatestWaWebVersion, fetchLatestBaileysVersion } = baileys;
  if (typeof fetchLatestWaWebVersion === "function") {
    try {
      const res = await withTimeout(fetchLatestWaWebVersion({}), 6000, "WA Web version lookup");
      if (res?.isLatest && isValidWaVersion(res.version)) {
        cachedWaVersion = res.version;
        return res.version;
      }
      if (isValidWaVersion(res?.version) && !res?.error) {
        cachedWaVersion = res.version;
        return res.version;
      }
    } catch (err) {
      console.warn("[WhatsApp] fetchLatestWaWebVersion failed:", err.message);
    }
  }
  if (isValidWaVersion(cachedWaVersion)) {
    return cachedWaVersion;
  }
  if (typeof fetchLatestBaileysVersion === "function") {
    try {
      const res = await withTimeout(fetchLatestBaileysVersion(), 4000, "Baileys version lookup");
      if (res?.isLatest && isValidWaVersion(res.version)) {
        cachedWaVersion = res.version;
        return res.version;
      }
    } catch {
      /* ignore deprecated version endpoint errors */
    }
  }
  return FALLBACK_WA_VERSION;
}

function ensureAuthDir(session) {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  fs.mkdirSync(session.authDir, { recursive: true });
}

function hasSessionLinked(session) {
  try {
    const credsPath = path.join(session.authDir, "creds.json");
    if (!fs.existsSync(credsPath)) return false;
    const raw = fs.readFileSync(credsPath, "utf8");
    const creds = JSON.parse(raw);
    return Boolean(creds?.me?.id || creds?.registered);
  } catch {
    return false;
  }
}

function wipeBaileysAuth(session) {
  try {
    fs.rmSync(session.authDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 150,
    });
  } catch (err) {
    console.warn(`[WhatsApp:${session.storeCode}] wipeBaileysAuth:`, err.message);
  }
  fs.mkdirSync(session.authDir, { recursive: true });
  session.state.sessionLinked = false;
  session.state.connectedPhone = null;
}

function acquireSingleInstanceLock() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const oldPid = Number(fs.readFileSync(LOCK_FILE, "utf8").trim());
      if (oldPid && oldPid !== process.pid) {
        try {
          process.kill(oldPid, 0);
        } catch {
          fs.rmSync(LOCK_FILE, { force: true });
        }
      }
    }
    fs.writeFileSync(LOCK_FILE, String(process.pid), "utf8");
  } catch {
    /* best-effort lock */
  }
}

function releaseSingleInstanceLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const pid = Number(fs.readFileSync(LOCK_FILE, "utf8").trim());
      if (pid === process.pid) fs.rmSync(LOCK_FILE, { force: true });
    }
  } catch {
    /* ignore */
  }
}

function normalizePhone(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (digits.length === 10) digits = "91" + digits;
  if (digits.startsWith("0") && digits.length === 11) digits = "91" + digits.slice(1);
  return digits;
}

function clearSendLockIfStale(session) {
  if (
    session.sendInProgress &&
    session.sendInProgressSince &&
    Date.now() - session.sendInProgressSince > 60000
  ) {
    session.sendInProgress = false;
    session.sendInProgressSince = 0;
  }
}

function withSendLock(session, fn) {
  const run = async () => {
    session.sendInProgress = true;
    session.sendInProgressSince = Date.now();
    try {
      return await fn();
    } finally {
      session.sendInProgress = false;
      session.sendInProgressSince = 0;
    }
  };
  const next = session.sendQueue.then(run, run);
  session.sendQueue = next.catch(() => {});
  return next;
}

async function getBaileys() {
  if (!baileysMod) {
    baileysMod = await import("@whiskeysockets/baileys");
  }
  return baileysMod;
}

function closeSessionSocket(session) {
  if (!session.sock) return;
  try {
    session.sock.ev.removeAllListeners();
    session.sock.end(undefined);
  } catch {
    /* ignore */
  }
  session.sock = null;
}

function scheduleReconnect(session, delayMs = 2000) {
  clearTimeout(session.reconnectTimer);
  const myGen = session.socketGeneration;
  session.reconnectTimer = setTimeout(() => {
    if (myGen !== session.socketGeneration) return;
    void initializeSession(session, { fresh: false }).catch((err) => {
      console.error(`[WhatsApp:${session.storeCode}] Reconnect failed:`, err.message);
    });
  }, delayMs);
}

async function initializeSession(session, { fresh = false } = {}) {
  const myGen = ++session.socketGeneration;
  clearTimeout(session.reconnectTimer);
  session.initStarted = true;

  if (fresh) {
    session.consecutiveFailures = 0;
    cachedWaVersion = null;
    session.initInProgress = false;
    session.startedAt = Date.now();
  } else if (session.initInProgress) {
    return;
  }
  session.initInProgress = true;

  const { state, storeCode } = session;

  try {
    ensureAuthDir(session);
    closeSessionSocket(session);

    if (fresh) {
      wipeBaileysAuth(session);
    }

    const linked = hasSessionLinked(session);
    state.ready = false;
    state.qr = null;
    if (fresh) state.qrGeneration = 0;
    state.sessionLinked = linked;
    state.connectedPhone = null;
    state.phase = linked ? "restoring" : "starting";
    state.lastError = linked
      ? `Restoring saved WhatsApp session for ${storeCode} — no scan needed if already linked.`
      : `Starting WhatsApp connection for ${storeCode} — QR code will appear in a few seconds.`;
    state.waState = null;

    const baileys = await getBaileys();
    const {
      default: makeWASocket,
      useMultiFileAuthState,
      DisconnectReason,
      Browsers,
    } = baileys;

    const { state: authState, saveCreds } = await useMultiFileAuthState(session.authDir);
    const version = await resolveWaVersion(baileys);

    if (myGen !== session.socketGeneration) return;

    const waSock = makeWASocket({
      auth: authState,
      version,
      logger: pino({ level: "silent" }),
      browser: Browsers.ubuntu(`Rinse & Rise ${storeCode}`),
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      connectTimeoutMs: 30000,
    });

    session.sock = waSock;

    waSock.ev.on("creds.update", saveCreds);

    waSock.ev.on("connection.update", async (update) => {
      if (myGen !== session.socketGeneration) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        session.consecutiveFailures = 0;
        try {
          state.qr = await QRCode.toDataURL(qr, {
            margin: 2,
            width: 360,
            errorCorrectionLevel: "H",
          });
          state.qrGeneration += 1;
          state.phase = "qr";
          state.ready = false;
          state.sessionLinked = false;
          state.connectedPhone = null;
          state.lastError = null;
          console.log(`[WhatsApp:${storeCode}] QR ready (#${state.qrGeneration}) — scan in billing app.`);
        } catch (err) {
          state.lastError = "Could not render QR code.";
          console.error(`[WhatsApp:${storeCode}] QR render error:`, err.message);
        }
      }

      if (connection === "connecting") {
        if (state.phase !== "qr") {
          state.phase = state.sessionLinked ? "restoring" : "connecting";
        }
      }

      if (connection === "open") {
        session.consecutiveFailures = 0;
        state.ready = true;
        state.phase = "ready";
        state.qr = null;
        state.lastError = null;
        state.sessionLinked = true;
        state.connectedPhone = extractPhoneFromUser(waSock.user);
        state.authenticatingSince = null;
        state.waState = "CONNECTED";
        console.log(
          `[WhatsApp:${storeCode}] Connected and ready${state.connectedPhone ? ` (${state.connectedPhone})` : ""}.`
        );
      }

      if (connection === "close") {
        state.ready = false;
        state.waState = "DISCONNECTED";
        state.connectedPhone = null;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reasonMsg = lastDisconnect?.error?.message || "Connection closed";
        console.warn(`[WhatsApp:${storeCode}] Connection closed (${statusCode || "unknown"}): ${reasonMsg}`);

        if (
          statusCode === DisconnectReason.loggedOut ||
          statusCode === 401 ||
          statusCode === DisconnectReason.badSession
        ) {
          session.consecutiveFailures = 0;
          console.warn(`[WhatsApp:${storeCode}] Session logged out or invalid — clearing for fresh QR.`);
          wipeBaileysAuth(session);
          state.phase = "starting";
          state.lastError = `WhatsApp session for ${storeCode} expired — generating a new QR code…`;
          scheduleReconnect(session, 500);
          return;
        }

        session.consecutiveFailures += 1;
        if (statusCode === 405) {
          cachedWaVersion = null;
          if (!hasSessionLinked(session) && session.consecutiveFailures >= 2) {
            wipeBaileysAuth(session);
          }
        }

        const isRestart = statusCode === DisconnectReason.restartRequired;
        const delay = isRestart
          ? 400
          : Math.min(30000, 2000 * Math.pow(2, Math.min(session.consecutiveFailures - 1, 4)));
        state.phase = state.sessionLinked ? "restoring" : "starting";
        state.lastError =
          session.consecutiveFailures >= 3 && statusCode
            ? `WhatsApp connection interrupted (code ${statusCode}: ${reasonMsg}) — retrying… Click Reset Connection if QR does not appear.`
            : `Reconnecting to WhatsApp (${storeCode})…`;
        scheduleReconnect(session, delay);
      }
    });
  } catch (err) {
    state.phase = "error";
    state.lastError = `WhatsApp failed to start (${storeCode}): ${err.message}`;
    console.error(`[WhatsApp:${storeCode}] initializeSession error:`, err);
  } finally {
    if (myGen === session.socketGeneration) {
      session.initInProgress = false;
    }
  }
}

async function resetSession(session) {
  clearTimeout(session.reconnectTimer);
  session.state.ready = false;
  session.state.qr = null;
  session.state.qrGeneration = 0;
  session.state.lastError = null;
  session.state.phase = "starting";
  session.state.loadingPercent = 0;
  session.state.connectedPhone = null;
  await initializeSession(session, { fresh: true });
}

async function resolveTargetJid(session, digits) {
  if (!session.sock) throw new Error(`WhatsApp not connected for ${session.storeCode}.`);
  try {
    const results = await withTimeout(session.sock.onWhatsApp(digits), 5000, "onWhatsApp");
    if (Array.isArray(results) && results.length > 0) {
      const entry = results[0];
      if (entry && entry.exists === false) {
        const err = new Error(
          `Could not deliver to ${digits.slice(-10)}. This number is not registered on WhatsApp.`
        );
        err.code = "NOT_ON_WHATSAPP";
        throw err;
      }
      if (entry?.jid) return entry.jid;
    }
  } catch (err) {
    if (err.code === "NOT_ON_WHATSAPP") throw err;
    console.warn(`[WhatsApp:${session.storeCode}] onWhatsApp check skipped:`, err.message);
  }
  return `${digits}@s.whatsapp.net`;
}

function buildStatusPayload(session) {
  clearSendLockIfStale(session);
  const { state } = session;
  const linked = state.sessionLinked || hasSessionLinked(session);
  const restoring =
    linked &&
    !state.ready &&
    !state.qr &&
    ["starting", "restoring", "connecting"].includes(state.phase);
  const startupSeconds = Math.max(0, Math.floor((Date.now() - session.startedAt) / 1000));
  return {
    storeCode: session.storeCode,
    ready: state.ready,
    qr: state.qr,
    lastError: state.lastError,
    phase: state.phase,
    loadingPercent: state.loadingPercent,
    recovering: false,
    waState: state.waState,
    connectedPhone: state.connectedPhone,
    authenticatingSeconds: 0,
    startupSeconds,
    sessionLinked: linked,
    sessionRestoring: restoring,
    qrGeneration: state.qrGeneration,
    sendInProgress: session.sendInProgress,
    sendBusyForSec: session.sendInProgressSince
      ? Math.max(0, Math.floor((Date.now() - session.sendInProgressSince) / 1000))
      : 0,
    hosted: IS_HOSTED,
  };
}

function ensureSessionStarted(session) {
  if (!session.initStarted && !session.initInProgress) {
    void initializeSession(session, { fresh: false }).catch((err) => {
      console.error(`[WhatsApp:${session.storeCode}] Lazy init failed:`, err.message);
    });
  }
}

app.get("/health", (req, res) => {
  const session = getOrCreateSession(extractStoreCode(req));
  clearSendLockIfStale(session);
  const summary = {};
  for (const [code, s] of sessions.entries()) {
    summary[code] = {
      ready: s.state.ready,
      phase: s.state.phase,
      qr: Boolean(s.state.qr),
      sessionLinked: s.state.sessionLinked || hasSessionLinked(s),
      connectedPhone: s.state.connectedPhone,
    };
  }
  res.json({
    ok: true,
    storeCode: session.storeCode,
    ready: session.state.ready,
    phase: session.state.phase,
    qr: Boolean(session.state.qr),
    sessionLinked: session.state.sessionLinked || hasSessionLinked(session),
    connectedPhone: session.state.connectedPhone,
    sendInProgress: session.sendInProgress,
    startupSeconds: Math.max(0, Math.floor((Date.now() - bridgeStartedAt) / 1000)),
    sessions: summary,
  });
});

app.get("/status", (req, res) => {
  const session = getOrCreateSession(extractStoreCode(req));
  ensureSessionStarted(session);
  res.json(buildStatusPayload(session));
});

app.post("/reset", async (req, res) => {
  const session = getOrCreateSession(extractStoreCode(req));
  try {
    await resetSession(session);
    res.json({ ok: true, storeCode: session.storeCode });
  } catch (err) {
    console.error(`[WhatsApp:${session.storeCode}] Reset failed:`, err);
    res.status(500).json({ error: err.message || "Reset failed.", storeCode: session.storeCode });
  }
});

async function handleSendRequest(req, res, sendFn) {
  const session = getOrCreateSession(extractStoreCode(req));
  ensureSessionStarted(session);
  try {
    const result = await withSendLock(session, async () => {
      if (!session.state.ready || !session.sock) {
        return {
          status: 503,
          body: {
            error: `WhatsApp not connected for ${session.storeCode}. Scan QR code in billing app.`,
            needsReconnect: true,
            storeCode: session.storeCode,
          },
        };
      }
      return await sendFn(session);
    });
    return res.status(result.status).json(result.body);
  } catch (err) {
    if (err.code === "NOT_ON_WHATSAPP") {
      return res.status(400).json({ error: err.message, storeCode: session.storeCode });
    }
    console.error(`[WhatsApp:${session.storeCode}] Send failed:`, err.message);
    return res.status(500).json({
      error: err.message || "Failed to send on WhatsApp.",
      needsReconnect: !session.state.ready,
      storeCode: session.storeCode,
    });
  }
}

app.post("/send", (req, res) =>
  handleSendRequest(req, res, async (session) => {
    const { phone, message, pdfPath, filename } = req.body || {};
    const digits = normalizePhone(phone);
    if (digits.length < 11) {
      return { status: 400, body: { error: "Invalid phone number." } };
    }
    const filePath = path.resolve(String(pdfPath || ""));
    if (!filePath || !fs.existsSync(filePath)) {
      return { status: 400, body: { error: "Invoice PDF file not found." } };
    }
    const jid = await resolveTargetJid(session, digits);
    const pdfBuffer = fs.readFileSync(filePath);
    const docName = filename || path.basename(filePath);
    const caption =
      String(message || "").trim() || "Your invoice from Rinse & Rise Laundryrite is attached.";
    await withTimeout(
      session.sock.sendMessage(jid, {
        document: pdfBuffer,
        mimetype: "application/pdf",
        fileName: docName,
        caption,
      }),
      SEND_TIMEOUT_MS,
      "PDF send"
    );
    console.log(`[WhatsApp:${session.storeCode}] Bill PDF sent to ${digits.slice(-10)} (${docName})`);
    return { status: 200, body: { ok: true, verified: true, storeCode: session.storeCode } };
  })
);

app.post("/send-image", (req, res) =>
  handleSendRequest(req, res, async (session) => {
    const { phone, message, imagePath } = req.body || {};
    const digits = normalizePhone(phone);
    if (digits.length < 11) {
      return { status: 400, body: { error: "Invalid phone number." } };
    }
    const filePath = path.resolve(String(imagePath || ""));
    if (!filePath || !fs.existsSync(filePath)) {
      return { status: 400, body: { error: "Offer image file not found." } };
    }
    const jid = await resolveTargetJid(session, digits);
    const imgBuffer = fs.readFileSync(filePath);
    await withTimeout(
      session.sock.sendMessage(jid, {
        image: imgBuffer,
        caption: String(message || ""),
      }),
      SEND_TIMEOUT_MS,
      "Image send"
    );
    return { status: 200, body: { ok: true, storeCode: session.storeCode } };
  })
);

app.post("/send-text", (req, res) =>
  handleSendRequest(req, res, async (session) => {
    const { phone, message } = req.body || {};
    const digits = normalizePhone(phone);
    if (digits.length < 11) {
      return { status: 400, body: { error: "Invalid phone number." } };
    }
    const text = String(message || "").trim();
    if (!text) {
      return { status: 400, body: { error: "Message text is required." } };
    }
    const jid = await resolveTargetJid(session, digits);
    await withTimeout(
      session.sock.sendMessage(jid, { text }),
      SEND_TIMEOUT_MS,
      "Text send"
    );
    return { status: 200, body: { ok: true, storeCode: session.storeCode } };
  })
);

const server = app.listen(PORT, "127.0.0.1", () => {
  acquireSingleInstanceLock();
  process.on("SIGINT", () => {
    releaseSingleInstanceLock();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    releaseSingleInstanceLock();
    process.exit(0);
  });
  process.on("exit", releaseSingleInstanceLock);

  bridgeStartedAt = Date.now();
  console.log(`[WhatsApp] Multi-store Baileys bridge ready on http://127.0.0.1:${PORT}`);
  // Auto-boot RR001 immediately; additional stores (e.g. RR002) boot lazily on first request.
  const rr001 = getOrCreateSession(DEFAULT_STORE_CODE);
  void initializeSession(rr001, { fresh: false });
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`[WhatsApp] Port ${PORT} is already in use.`);
  } else {
    console.error("[WhatsApp] Server error:", err.message);
  }
  process.exit(1);
});
