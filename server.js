const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Low } = require('lowdb');
const { JSONFile } = require('lowdb/node');
const { Agent, fetch: undiciFetch } = require('undici');

const app = express();
// 20 Mo : les images envoyees au modele (vision) sont encodees en base64 dans le JSON.
app.use(express.json({ limit: '20mb' }));

// Protection du backoffice (/admin, /admin.html, /admin/...) par identifiant + mot de passe (HTTP Basic).
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

function safeEqual(a, b) {
    const hashA = crypto.createHash('sha256').update(a).digest();
    const hashB = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

function requireAdmin(req, res, next) {
    if (!ADMIN_PASSWORD) {
        return res.status(503).send('Backoffice desactive : definissez ADMIN_PASSWORD dans .env');
    }

    const header = req.headers.authorization || '';
    const [scheme, encoded] = header.split(' ');
    if (scheme === 'Basic' && encoded) {
        const decoded = Buffer.from(encoded, 'base64').toString('utf8');
        const sep = decoded.indexOf(':');
        const user = decoded.slice(0, sep);
        const password = decoded.slice(sep + 1);
        if (sep !== -1 && safeEqual(user, ADMIN_USER) && safeEqual(password, ADMIN_PASSWORD)) {
            return next();
        }
    }

    res.setHeader('WWW-Authenticate', 'Basic realm="Backoffice serveuria", charset="UTF-8"');
    res.status(401).send('Authentification requise');
}

app.use((req, res, next) => {
    if (req.path === '/admin' || req.path.startsWith('/admin/') || req.path.startsWith('/admin.')) {
        return requireAdmin(req, res, next);
    }
    next();
});

app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');

    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }

    next();
});

const LLM_BASE_URL = process.env.LLM_BASE_URL || 'https://romeogate.univ-reims.fr/llm/v1';
const LLM_API_KEY = process.env.LLM_API_KEY || '';
const LLM_MODEL = process.env.LLM_MODEL || 'modelsondemand/Qwen/Qwen3-VL-30B-A3B-Instruct';

// Le modele romeogate est "a la demande" : a froid, son demarrage sur ROMEO peut prendre
// plusieurs minutes avant la premiere reponse. Le fetch de Node coupe a 5 min par defaut,
// on allonge donc l'attente (15 min par defaut, reglable via LLM_TIMEOUT_MS).
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS) || 15 * 60 * 1000;
const llmDispatcher = new Agent({
    headersTimeout: LLM_TIMEOUT_MS,
    bodyTimeout: LLM_TIMEOUT_MS
});

function buildUpstreamHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    if (LLM_API_KEY) {
        headers.Authorization = `Bearer ${LLM_API_KEY}`;
    }
    return headers;
}

function buildLlmUrl(route) {
    const base = LLM_BASE_URL.replace(/\/+$/, '');
    const cleanRoute = route.startsWith('/') ? route : `/${route}`;
    return `${base}${cleanRoute}`;
}

function getLlmChatCompletionUrls() {
    const urls = [];
    const base = LLM_BASE_URL.replace(/\/+$/, '');

    urls.push(buildLlmUrl('/chat/completions'));

    try {
        const parsed = new URL(base);
        urls.push(`${parsed.origin}/v1/chat/completions`);
    } catch {
        // Ignore invalid URL parse and keep base-only fallback.
    }

    urls.push(`${base}/v1/chat/completions`);

    return [...new Set(urls)];
}

// La base est lue UNE SEULE FOIS au demarrage puis gardee en memoire ; chaque modification
// est ecrite dans le fichier. (Relire le fichier a chaque requete remplacait les objets en
// memoire et faisait perdre les tokens des requetes en cours quand plusieurs etudiants
// envoyaient des requetes en meme temps.)
// => Ne pas modifier db.json a la main pendant que le serveur tourne.
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'db.json');
const adapter = new JSONFile(DB_FILE);
const db = new Low(adapter, { users: [] });

async function initDB() {
    await db.read();
    db.data ||= { users: [] };
    db.data.users ||= [];
    await ensureWeeklyReset();
}

// Clef etudiant : en-tete "x-api-key" ou en-tete standard OpenAI "Authorization: Bearer <clef>"
// (utilise par VS Code, Continue, Cursor, les SDK OpenAI...).
function getStudentApiKey(req) {
    const headerKey = req.headers['x-api-key'];
    if (typeof headerKey === 'string' && headerKey.trim()) {
        return headerKey.trim();
    }

    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    return match ? match[1].trim() : '';
}

async function getUserByApiKey(apiKey) {
    await ensureWeeklyReset();
    return db.data.users.find(u => u.apiKey === apiKey);
}

async function saveDB() {
    await db.write();
}

// --- Quota hebdomadaire : remise a zero automatique de tokenUsed chaque semaine ---
// Par defaut le vendredi (5) a 20h, heure locale de la machine. 0 = dimanche ... 6 = samedi.
const QUOTA_RESET_DAY = Number(process.env.QUOTA_RESET_DAY ?? 5);
const QUOTA_RESET_HOUR = Number(process.env.QUOTA_RESET_HOUR ?? 20);

// Derniere echeance de remise a zero passee (<= now).
function lastResetBoundary(now = new Date()) {
    const d = new Date(now);
    d.setHours(QUOTA_RESET_HOUR, 0, 0, 0);
    d.setDate(d.getDate() - ((d.getDay() - QUOTA_RESET_DAY + 7) % 7));
    if (d > now) {
        d.setDate(d.getDate() - 7);
    }
    return d;
}

function nextResetBoundary(now = new Date()) {
    const d = lastResetBoundary(now);
    d.setDate(d.getDate() + 7);
    return d;
}

// Remet les compteurs a zero si une echeance est passee depuis
// la derniere remise (y compris si le serveur etait eteint au moment de l'echeance).
async function ensureWeeklyReset() {
    const now = new Date();
    const last = db.data.lastQuotaReset ? new Date(db.data.lastQuotaReset) : null;

    if (!last || Number.isNaN(last.getTime())) {
        // Premiere mise en route : on demarre le cycle sans effacer les compteurs existants.
        db.data.lastQuotaReset = now.toISOString();
        await saveDB();
        return false;
    }

    if (last >= lastResetBoundary(now)) {
        return false;
    }

    for (const user of db.data.users) {
        user.tokenUsed = 0;
    }
    db.data.lastQuotaReset = now.toISOString();
    await saveDB();
    console.log(`Quota hebdomadaire remis a zero pour ${db.data.users.length} etudiants (${now.toLocaleString('fr-FR')})`);
    return true;
}

function quotaResetInfo() {
    return {
        lastQuotaReset: db.data.lastQuotaReset || null,
        nextQuotaReset: nextResetBoundary().toISOString()
    };
}

function clampUserQuota(user) {
    const tokenLimit = Number(user.tokenLimit);
    const tokenUsed = Number(user.tokenUsed);

    if (!Number.isFinite(tokenLimit) || tokenLimit <= 0) {
        return false;
    }

    if (!Number.isFinite(tokenUsed) || tokenUsed >= tokenLimit) {
        user.tokenUsed = tokenLimit;
        return true;
    }

    return false;
}

function normalizeUserPayload(body) {
    return {
        name: typeof body.name === 'string' ? body.name.trim() : '',
        apiKey: typeof body.apiKey === 'string' ? body.apiKey.trim() : '',
        tokenLimit: Number(body.tokenLimit),
        tokenUsed: Number(body.tokenUsed ?? 0)
    };
}

function generateApiKey() {
    return `KEY_${crypto.randomBytes(8).toString('hex')}`;
}

function parseCsvLine(line) {
    const values = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
        const char = line[i];

        if (char === '"') {
            const next = line[i + 1];
            if (inQuotes && next === '"') {
                current += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
            continue;
        }

        if (char === ',' && !inQuotes) {
            values.push(current.trim());
            current = '';
            continue;
        }

        current += char;
    }

    values.push(current.trim());
    return values;
}

function parseUsersCsv(csvText) {
    const rows = csvText
        .split(/\r?\n/)
        .map(r => r.trim())
        .filter(Boolean);

    if (rows.length === 0) {
        return { records: [], warnings: ['CSV vide'] };
    }

    const firstCols = parseCsvLine(rows[0]).map(col => col.toLowerCase());
    const hasHeader =
        firstCols.includes('nom') ||
        firstCols.includes('nom_etudiant') ||
        firstCols.includes('name') ||
        firstCols.includes('clef') ||
        firstCols.includes('api_key') ||
        firstCols.includes('tokenlimit');

    const dataRows = hasHeader ? rows.slice(1) : rows;
    const records = dataRows.map((line, index) => {
        const cols = parseCsvLine(line);
        return {
            row: hasHeader ? index + 2 : index + 1,
            name: cols[0] ? cols[0].trim() : '',
            apiKey: cols[1] ? cols[1].trim() : '',
            tokenLimit: cols[2] ? Number(cols[2]) : NaN
        };
    });

    return { records, warnings: [] };
}

async function getDashboardData() {
    await ensureWeeklyReset();
    const users = db.data.users;
    const totalTokenUsed = users.reduce((sum, u) => sum + u.tokenUsed, 0);
    const totalTokenLimit = users.reduce((sum, u) => sum + u.tokenLimit, 0);

    return {
        totalStudents: users.length,
        totalTokenUsed,
        totalTokenLimit,
        totalRemaining: totalTokenLimit - totalTokenUsed,
        ...quotaResetInfo(),
        users
    };
}

app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/admin/users', async (req, res) => {
    res.json({ users: db.data.users });
});

app.post('/admin/users', async (req, res) => {
    const payload = normalizeUserPayload(req.body);

    if (!payload.name || !Number.isFinite(payload.tokenLimit) || payload.tokenLimit <= 0 || !Number.isFinite(payload.tokenUsed) || payload.tokenUsed < 0) {
        return res.status(400).json({ error: 'Champs invalides' });
    }

    const apiKey = payload.apiKey || generateApiKey();

    if (db.data.users.some(u => u.apiKey === apiKey)) {
        return res.status(409).json({ error: 'API key deja utilisee' });
    }

    const user = {
        name: payload.name,
        apiKey,
        tokenLimit: Math.floor(payload.tokenLimit),
        tokenUsed: Math.floor(payload.tokenUsed)
    };

    db.data.users.push(user);
    await saveDB();
    res.status(201).json({ user });
});

app.put('/admin/users/:apiKey', async (req, res) => {
    const currentApiKey = req.params.apiKey;
    const payload = normalizeUserPayload(req.body);

    if (!payload.name || !Number.isFinite(payload.tokenLimit) || payload.tokenLimit <= 0 || !Number.isFinite(payload.tokenUsed) || payload.tokenUsed < 0) {
        return res.status(400).json({ error: 'Champs invalides' });
    }

    const user = db.data.users.find(u => u.apiKey === currentApiKey);

    if (!user) {
        return res.status(404).json({ error: 'Utilisateur introuvable' });
    }

    const newApiKey = payload.apiKey || currentApiKey;
    const keyAlreadyUsed = db.data.users.some(u => u.apiKey === newApiKey && u.apiKey !== currentApiKey);
    if (keyAlreadyUsed) {
        return res.status(409).json({ error: 'API key deja utilisee' });
    }

    user.name = payload.name;
    user.apiKey = newApiKey;
    user.tokenLimit = Math.floor(payload.tokenLimit);
    user.tokenUsed = Math.floor(payload.tokenUsed);

    await saveDB();
    res.json({ user });
});

app.delete('/admin/users/:apiKey', async (req, res) => {
    const apiKey = req.params.apiKey;

    const index = db.data.users.findIndex(u => u.apiKey === apiKey);
    if (index === -1) {
        return res.status(404).json({ error: 'Utilisateur introuvable' });
    }

    const [deleted] = db.data.users.splice(index, 1);
    await saveDB();
    res.json({ deleted });
});

app.get('/admin/dashboard', async (req, res) => {
    const data = await getDashboardData();
    res.json(data);
});

// Test de bon fonctionnement de l'IA (bouton du backoffice). Utilise la clef romeogate
// du serveur : ce test n'est decompte du quota d'aucun etudiant.
const TEST_PROMPT = 'Réponds en une seule courte phrase, en français : qui es-tu ?';

async function pingModels() {
    const started = Date.now();
    try {
        const r = await undiciFetch(buildLlmUrl('/models'), {
            headers: buildUpstreamHeaders(),
            dispatcher: llmDispatcher,
            signal: AbortSignal.timeout(15000)
        });
        const ms = Date.now() - started;
        if (!r.ok) {
            return { ok: false, ms, status: r.status, error: (await r.text()).slice(0, 300) };
        }
        const body = await r.json().catch(() => null);
        const ids = Array.isArray(body?.data) ? body.data.map((m) => m.id) : [];
        return { ok: true, ms, status: r.status, count: ids.length, modelListed: ids.includes(LLM_MODEL) };
    } catch (e) {
        return { ok: false, ms: Date.now() - started, error: e.name === 'TimeoutError' ? 'pas de reponse en 15 s' : e.message };
    }
}

async function testChat() {
    const started = Date.now();
    const result = { ok: false, requestedModel: LLM_MODEL };
    try {
        const r = await undiciFetch(buildLlmUrl('/chat/completions'), {
            method: 'POST',
            headers: buildUpstreamHeaders(),
            body: JSON.stringify({
                model: LLM_MODEL,
                stream: true,
                stream_options: { include_usage: true },
                messages: [{ role: 'user', content: TEST_PROMPT }]
            }),
            dispatcher: llmDispatcher,
            signal: AbortSignal.timeout(10 * 60 * 1000)
        });
        result.status = r.status;
        result.headersMs = Date.now() - started;
        if (!r.ok) {
            result.error = (await r.text()).slice(0, 500) || 'reponse vide';
            result.totalMs = Date.now() - started;
            return result;
        }

        const decoder = new TextDecoder();
        let buffer = '';
        let answer = '';
        let reasoningChars = 0;
        for await (const chunk of r.body) {
            buffer += decoder.decode(chunk, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop();
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('data:')) continue;
                const payload = trimmed.slice(5).trim();
                if (!payload || payload === '[DONE]') continue;
                let event;
                try { event = JSON.parse(payload); } catch { continue; }
                if (event.model) result.model = event.model;
                if (event.usage) result.usage = event.usage;
                const delta = event.choices?.[0]?.delta || {};
                const reasoning = delta.reasoning_content || delta.reasoning || '';
                const content = delta.content || '';
                if ((reasoning || content) && result.firstTokenMs === undefined) {
                    result.firstTokenMs = Date.now() - started;
                }
                if (content && result.firstContentMs === undefined) {
                    result.firstContentMs = Date.now() - started;
                }
                reasoningChars += reasoning.length;
                answer += content;
            }
        }
        result.totalMs = Date.now() - started;
        result.answer = answer.trim();
        result.reasoningChars = reasoningChars;
        const completion = Number(result.usage?.completion_tokens);
        if (completion > 0 && result.firstTokenMs !== undefined) {
            const genSeconds = (result.totalMs - result.firstTokenMs) / 1000;
            if (genSeconds > 0) result.tokensPerSecond = Math.round(completion / genSeconds);
        }
        result.ok = result.answer.length > 0;
        if (!result.ok) result.error = 'Le modele n\'a renvoye aucun texte';
        return result;
    } catch (e) {
        result.totalMs = Date.now() - started;
        result.error = e.name === 'TimeoutError' ? 'pas de reponse complete en 10 min' : e.message;
        return result;
    }
}

app.post('/admin/test-ia', async (req, res) => {
    const testedAt = new Date().toISOString();
    const [models, chat] = await Promise.all([pingModels(), testChat()]);
    res.json({
        testedAt,
        upstream: LLM_BASE_URL,
        apiKeyConfigured: Boolean(LLM_API_KEY),
        prompt: TEST_PROMPT,
        models,
        chat
    });
});

app.post('/admin/bulk/reset-token-used', async (req, res) => {

    for (const user of db.data.users) {
        user.tokenUsed = 0;
    }

    await saveDB();
    res.json({ updated: db.data.users.length });
});

app.put('/admin/bulk/token-limit-all', async (req, res) => {
    const tokenLimit = Number(req.body?.tokenLimit);

    if (!Number.isFinite(tokenLimit) || tokenLimit <= 0) {
        return res.status(400).json({ error: 'tokenLimit invalide' });
    }


    for (const user of db.data.users) {
        user.tokenLimit = Math.floor(tokenLimit);
        clampUserQuota(user);
    }

    await saveDB();
    res.json({ updated: db.data.users.length, tokenLimit: Math.floor(tokenLimit) });
});

app.get('/admin/users/template.csv', (req, res) => {
    const csv = 'nom_etudiant,clef,tokenlimit\nExemple Etudiant,CLE_TEST_001,100000\n';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="modele_etudiants.csv"');
    res.send(csv);
});

app.post('/admin/users/import-csv', express.text({ type: ['text/csv', 'text/plain'], limit: '1mb' }), async (req, res) => {
    const csvText = typeof req.body === 'string' ? req.body : '';
    const { records, warnings } = parseUsersCsv(csvText);

    if (records.length === 0) {
        return res.status(400).json({ error: 'Aucune ligne importable dans le CSV', warnings });
    }


    let imported = 0;
    let skipped = 0;
    const errors = [];

    for (const record of records) {
        if (!record.name || !Number.isFinite(record.tokenLimit) || record.tokenLimit <= 0) {
            skipped++;
            errors.push(`Ligne ${record.row}: champs invalides`);
            continue;
        }

        const apiKey = record.apiKey || generateApiKey();
        const alreadyUsed = db.data.users.some(u => u.apiKey === apiKey);
        if (alreadyUsed) {
            skipped++;
            errors.push(`Ligne ${record.row}: clef deja utilisee (${apiKey})`);
            continue;
        }

        db.data.users.push({
            name: record.name,
            apiKey,
            tokenLimit: Math.floor(record.tokenLimit),
            tokenUsed: 0
        });
        imported++;
    }

    await saveDB();

    res.json({
        imported,
        skipped,
        totalRows: records.length,
        warnings,
        errors
    });
});

app.post('/v1/chat/completions', async (req, res) => {

    const apiKey = getStudentApiKey(req);

    if (!apiKey) {
        return res.status(401).json({
            error: 'API key manquante'
        });
    }

    const user = await getUserByApiKey(apiKey);

    if (!user) {
        return res.status(401).json({
            error: 'API key invalide'
        });
    }

    if (clampUserQuota(user)) {
        await saveDB();
    }

    const tokenUsed = Number(user.tokenUsed);
    const tokenLimit = Number(user.tokenLimit);

    if (!Number.isFinite(tokenUsed) || !Number.isFinite(tokenLimit) || tokenLimit <= 0) {
        return res.status(403).json({
            error: 'Quota invalide pour cet utilisateur'
        });
    }

    const remainingBeforeCall = tokenLimit - tokenUsed;

    if (remainingBeforeCall <= 0) {
        if (clampUserQuota(user)) {
            await saveDB();
        }
        return res.status(403).json({
            error: 'Quota dépassé'
        });
    }

    const requestedMaxTokens = Number(req.body?.max_tokens ?? req.body?.maxTokens ?? 0);
    if (Number.isFinite(requestedMaxTokens) && requestedMaxTokens > 0 && requestedMaxTokens > remainingBeforeCall) {
        return res.status(403).json({
            error: `Quota insuffisant: restant ${remainingBeforeCall}, max_tokens demandé ${requestedMaxTokens}`
        });
    }

    try {
        const candidateUrls = getLlmChatCompletionUrls();
        let data = null;
        let upstreamError = null;
        let streamed = false;

        const upstreamBody = { ...req.body };
        if (!upstreamBody.model) {
            upstreamBody.model = LLM_MODEL;
        }
        if (upstreamBody.stream) {
            // Sans include_usage, le serveur amont n'envoie pas le nombre de tokens en streaming
            // et l'appel ne serait pas decompte du quota.
            upstreamBody.stream_options = { ...upstreamBody.stream_options, include_usage: true };
        }

        for (const url of candidateUrls) {
            const lmResponse = await undiciFetch(url, {
                method: 'POST',
                headers: buildUpstreamHeaders(),
                body: JSON.stringify(upstreamBody),
                dispatcher: llmDispatcher
            });

            if (!lmResponse.ok) {
                const errorText = await lmResponse.text();
                const message = `Upstream ${lmResponse.status} sur ${url}: ${errorText || 'reponse vide'}`;
                // Seul un 404 justifie d'essayer une autre URL ; sinon on garde la vraie erreur.
                upstreamError = upstreamError && lmResponse.status === 404 ? upstreamError : message;
                if (lmResponse.status !== 404) {
                    break;
                }
                continue;
            }

            if (req.body?.stream) {
                streamed = true;

                res.status(lmResponse.status);
                res.setHeader('Content-Type', lmResponse.headers.get('content-type') || 'text/event-stream');
                res.setHeader('Cache-Control', 'no-cache');
                res.setHeader('Connection', 'keep-alive');

                const decoder = new TextDecoder();
                let sseBuffer = '';
                let totalTokens = 0;

                for await (const chunk of lmResponse.body) {
                    res.write(chunk);

                    sseBuffer += decoder.decode(chunk, { stream: true });
                    const lines = sseBuffer.split(/\r?\n/);
                    sseBuffer = lines.pop() || '';

                    for (const line of lines) {
                        if (!line.startsWith('data:')) {
                            continue;
                        }

                        const payload = line.slice(5).trim();
                        if (!payload || payload === '[DONE]') {
                            continue;
                        }

                        try {
                            const event = JSON.parse(payload);
                            if (event.usage?.total_tokens) {
                                totalTokens = event.usage.total_tokens;
                            }
                        } catch {
                            // Ignore partial/non-JSON SSE payloads while proxying.
                        }
                    }
                }

                if (totalTokens > 0) {
                    // On ajoute au compteur ACTUEL (et non a la valeur lue avant l'appel) :
                    // sinon deux requetes simultanees, ou une remise a zero pendant l'appel,
                    // s'ecraseraient.
                    user.tokenUsed = Number(user.tokenUsed) + totalTokens;
                    clampUserQuota(user);
                    await saveDB();
                }

                res.end();
                break;
            }

            data = await lmResponse.json();
            upstreamError = null;
            break;
        }

        if (streamed) {
            return;
        }

        if (!data) {
            return res.status(502).json({
                error: upstreamError || 'Erreur endpoint upstream inconnu'
            });
        }

        let totalTokens = 0;

        if (data.usage && data.usage.total_tokens) {
            totalTokens = data.usage.total_tokens;
        }

        user.tokenUsed = Number(user.tokenUsed) + totalTokens;
        clampUserQuota(user);
        await saveDB();

        res.json(data);

    } catch (err) {

        console.error(err);

        res.status(500).json({
            error: 'Erreur de connexion au serveur LLM'
        });
    }
});

app.get('/quota', async (req, res) => {

    const apiKey = getStudentApiKey(req);

    const user = await getUserByApiKey(apiKey);

    if (!user) {
        return res.status(401).json({
            error: 'API key invalide'
        });
    }

    if (clampUserQuota(user)) {
        await saveDB();
    }

    res.json({
        name: user.name,
        tokenUsed: user.tokenUsed,
        tokenLimit: user.tokenLimit,
        remaining: user.tokenLimit - user.tokenUsed,
        resetAt: quotaResetInfo().nextQuotaReset
    });
});

const PORT = Number(process.env.PORT) || 3000;
// En production derriere nginx : HOST=127.0.0.1 pour que le port ne soit pas expose a Internet.
const HOST = process.env.HOST || undefined;

async function start() {
    // La base doit etre chargee AVANT d'accepter des requetes.
    await initDB();

    app.listen(PORT, HOST, (err) => {
        if (err) {
            console.error(err.code === 'EADDRINUSE'
                ? `Erreur: le port ${PORT} est deja utilise (un serveur serveuria tourne sans doute deja).`
                : `Erreur au demarrage: ${err.message}`);
            process.exit(1);
        }

        // Verifie chaque minute si l'echeance hebdomadaire est passee.
        setInterval(async () => {
            try {
                await ensureWeeklyReset();
            } catch (e) {
                console.error('Erreur remise a zero hebdomadaire:', e);
            }
        }, 60 * 1000);

        logStartup();
    });
}

function logStartup() {
    console.log(`Serveur démarré sur ${HOST || 'toutes les interfaces'}, port ${PORT} (base: ${DB_FILE})`);
    console.log(`Quota hebdomadaire: prochaine remise a zero le ${nextResetBoundary().toLocaleString('fr-FR')}`);
    console.log(`LLM upstream: ${LLM_BASE_URL} (modèle par défaut: ${LLM_MODEL})`);
    if (!LLM_API_KEY) {
        console.warn('Attention: LLM_API_KEY non définie, renseignez-la dans .env');
    }
    if (!ADMIN_PASSWORD) {
        console.warn('Attention: ADMIN_PASSWORD non défini, le backoffice /admin est bloqué');
    }
}

start().catch((err) => {
    console.error('Impossible de demarrer le serveur:', err);
    process.exit(1);
});
