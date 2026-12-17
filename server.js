process.env.TZ = 'Asia/Karachi'; // Portal timezone: Pakistan Time (PKT, UTC+5)
const express = require('express');
const bodyParser = require('body-parser');
const cookieParser = require('cookie-parser');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { DAY_KEYS, normalizeLink, getShiftDate, getWeekStart, normalizeWeekStartStr, normalizeScheduleCell, validateScheduleDays, getTeamShiftStartMs, addDaysStr, formatWeekLabel, getTodayStr, getAgentShiftKey, getShiftProgressInfo, getAgentShiftStartMs } = require('./lib/portal-utils');

const app = express();

// Signed auth cookies: COOKIE_SECRET must be set in production (Railway variables)
// so login cookies cannot be forged. Otherwise a secret is generated once and
// saved to the persistent volume (survives restarts); as a last resort a random
// boot secret is used (everyone is logged out on restart) — local dev only.
function loadCookieSecret() {
    if (process.env.COOKIE_SECRET) return process.env.COOKIE_SECRET;
    try {
        const dataDir = process.env.DATA_DIR;
        if (dataDir && fs.existsSync(dataDir)) {
            const secretFile = path.join(dataDir, '.cookie_secret');
            if (fs.existsSync(secretFile)) {
                const saved = fs.readFileSync(secretFile, 'utf8').trim();
                if (saved) return saved;
            }
            const fresh = crypto.randomBytes(32).toString('hex');
            fs.writeFileSync(secretFile, fresh, { mode: 0o600 });
            console.log('Generated and saved a persistent cookie secret.');
            return fresh;
        }
    } catch (e) {
        console.error('Cookie secret setup failed:', e.message);
    }
    console.log('WARNING: COOKIE_SECRET is not set — using a random boot secret. Set COOKIE_SECRET in Railway variables.');
    return crypto.randomBytes(32).toString('hex');
}
const COOKIE_SECRET = loadCookieSecret();
const COOKIE_SECURE = process.env.COOKIE_SECURE !== 'false';
const AUTH_COOKIE_OPTS = { httpOnly: true, signed: true, sameSite: 'lax', secure: COOKIE_SECURE, path: '/' };
const CSRF_COOKIE_OPTS = { httpOnly: true, signed: true, sameSite: 'lax', secure: COOKIE_SECURE, path: '/' };
function setAuthCookies(res, user) {
    res.cookie('auth_user', user.username, AUTH_COOKIE_OPTS);
    res.cookie('auth_role', user.role, AUTH_COOKIE_OPTS);
    res.cookie('auth_version', String(user.session_version || 0), AUTH_COOKIE_OPTS);
}
function clearAuthCookies(res) {
    ['auth_user', 'auth_role', 'auth_version'].forEach((name) => res.clearCookie(name, { path: '/' }));
}
function timingSafeEqualStr(a, b) {
    const aa = Buffer.from(String(a || ''));
    const bb = Buffer.from(String(b || ''));
    return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function hashRecoveryCode(code) {
    return 'sha256:' + crypto.createHash('sha256').update(String(code || '').toUpperCase()).digest('hex');
}
function recoveryCodeMatches(stored, code) {
    if (!stored || !code) return false;
    const candidate = String(code).toUpperCase();
    if (String(stored).startsWith('sha256:')) return timingSafeEqualStr(stored, hashRecoveryCode(candidate));
    return timingSafeEqualStr(String(stored).toUpperCase(), candidate);
}
const authAttempts = new Map();
function attemptKey(req, username) { return `${req.ip || 'unknown'}:${String(username || '').toLowerCase()}`; }
function isRateLimited(key, max = 10, windowMs = 15 * 60 * 1000) {
    const now = Date.now();
    const arr = (authAttempts.get(key) || []).filter((t) => now - t < windowMs);
    authAttempts.set(key, arr);
    return arr.length >= max;
}
function recordAttempt(key) {
    const now = Date.now();
    const arr = (authAttempts.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
    arr.push(now);
    authAttempts.set(key, arr);
}
function clearAttempts(key) { authAttempts.delete(key); }


// Persistent database: use the Railway volume at DATA_DIR when available
// (survives redeploys); otherwise fall back to the bundled database file.
let DB_PATH = path.join(__dirname, 'database.db');
try {
    const dataDir = process.env.DATA_DIR;
    if (dataDir && fs.existsSync(dataDir)) {
        const volPath = path.join(dataDir, 'database.db');
        if (!fs.existsSync(volPath)) {
            fs.copyFileSync(path.join(__dirname, 'database.db'), volPath);
            console.log('Seeded persistent database from bundled copy.');
        }
        DB_PATH = volPath;
    }
} catch (e) {
    console.error('Persistent DB setup failed, using bundled DB:', e.message);
}

const db = new sqlite3.Database(DB_PATH, (err) => {
    if (err) console.error('DB Error:', err.message);
    else console.log('Connected to SQLite database at ' + DB_PATH);
});

db.serialize(() => {
    db.run(`PRAGMA journal_mode = WAL`);
    db.run(`PRAGMA busy_timeout = 5000`);
    db.run(`PRAGMA synchronous = NORMAL`);
    db.run(`PRAGMA foreign_keys = ON`);
    db.run(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE,
        password TEXT,
        full_name TEXT,
        role TEXT,
        mon TEXT, tue TEXT, wed TEXT, thu TEXT, fri TEXT, sat TEXT, sun TEXT
    )`);
    db.run(`ALTER TABLE users ADD COLUMN email TEXT`, () => {});
    db.run(`ALTER TABLE users ADD COLUMN session_version INTEGER DEFAULT 0`, () => {});
    db.run(`ALTER TABLE users ADD COLUMN active INTEGER DEFAULT 1`, () => {});
    db.run(`ALTER TABLE users ADD COLUMN deleted_at INTEGER`, () => {});
    db.run(`ALTER TABLE users ADD COLUMN deleted_by TEXT`, () => {});
    // Supervisor access flag (2026-12-17): an agent with this flag keeps the
    // normal agent portal and additionally gets the limited Supervisor Portal
    // (today's team links/counts + weekly schedule editor, incl. his own schedule).
    // Default off for everyone; owner toggles it per agent.
    db.run(`ALTER TABLE users ADD COLUMN is_supervisor INTEGER DEFAULT 0`, () => {});
    db.run(`CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor_username TEXT,
        actor_role TEXT,
        action TEXT NOT NULL,
        target_type TEXT,
        target_id TEXT,
        details TEXT,
        ip TEXT,
        user_agent TEXT,
        created_at INTEGER NOT NULL
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS break_state (
        username TEXT PRIMARY KEY,
        shift_key TEXT,
        status TEXT NOT NULL DEFAULT 'off',
        started_at INTEGER,
        b1_rem INTEGER NOT NULL DEFAULT 30,
        b2_rem INTEGER NOT NULL DEFAULT 15,
        b3_rem INTEGER NOT NULL DEFAULT 15,
        exceed_min INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT,
        full_name TEXT,
        link TEXT,
        date TEXT
    )`);
    db.run(`ALTER TABLE links ADD COLUMN submitted_at INTEGER`, () => {});
    db.run(`ALTER TABLE links ADD COLUMN is_followup INTEGER DEFAULT 0`, () => {});
    // Quality Check (Jared-only test, 2026-12-10): one review per link.
    db.run(`CREATE TABLE IF NOT EXISTS link_quality (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        link_id INTEGER UNIQUE,
        username TEXT,
        reviewer TEXT,
        score INTEGER,
        greeting INTEGER,
        communication INTEGER,
        resolution INTEGER,
        comment TEXT,
        created_at INTEGER,
        updated_at INTEGER
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_link_quality_username ON link_quality(username, created_at)`);
    // Quality Check v2 (2026-12-10): 5 steps x 20 marks + per-step comments + agent response.
    ['s_greeting', 's_script', 's_communication', 's_resolution', 's_closing'].forEach(c => db.run(`ALTER TABLE link_quality ADD COLUMN ${c} INTEGER`, () => {}));
    ['c_greeting', 'c_script', 'c_communication', 'c_resolution', 'c_closing'].forEach(c => db.run(`ALTER TABLE link_quality ADD COLUMN ${c} TEXT`, () => {}));
    db.run(`ALTER TABLE link_quality ADD COLUMN agent_response TEXT`, () => {});
    db.run(`ALTER TABLE link_quality ADD COLUMN agent_response_at INTEGER`, () => {});
    // Backfill old 1-5 reviews onto the 20-mark scale (x4); script/closing take the old overall score.
    db.run(`UPDATE link_quality SET s_greeting = COALESCE(s_greeting, greeting * 4), s_script = COALESCE(s_script, score * 4), s_communication = COALESCE(s_communication, communication * 4), s_resolution = COALESCE(s_resolution, resolution * 4), s_closing = COALESCE(s_closing, score * 4) WHERE s_greeting IS NULL`, () => {});
    db.run(`CREATE TABLE IF NOT EXISTS schedules (
        username TEXT NOT NULL,
        week_start TEXT NOT NULL,
        mon TEXT, tue TEXT, wed TEXT, thu TEXT, fri TEXT, sat TEXT, sun TEXT,
        PRIMARY KEY (username, week_start)
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS break_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        full_name TEXT,
        break_num INTEGER,
        allowance_min INTEGER,
        started_at INTEGER,
        ended_at INTEGER,
        elapsed_min INTEGER,
        exceeded_min INTEGER,
        day TEXT
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
    )`, () => {
        db.get(`SELECT * FROM meta WHERE key = 'schedule_range'`, (err, row) => {
            if (!row) db.run(`INSERT INTO meta (key, value) VALUES ('schedule_range', 'Current Week Schedule')`);
        });
        // Hash any legacy plaintext recovery codes. The code itself stays valid;
        // only the stored value changes so a database copy does not reveal it.
        db.all(`SELECT key, value FROM meta WHERE key = 'recovery_code' OR key LIKE 'recovery_code_%'`, (err, rows) => {
            (rows || []).forEach((row) => {
                if (row.value && !String(row.value).startsWith('sha256:') && /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(row.value)) {
                    db.run(`UPDATE meta SET value = ? WHERE key = ?`, [hashRecoveryCode(row.value), row.key]);
                }
            });
        });
    });
    db.run(`CREATE INDEX IF NOT EXISTS idx_links_date_username ON links(date, username)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_links_link_date ON links(link, date)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_links_username_submitted ON links(username, submitted_at)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_break_log_username_ended ON break_log(username, ended_at)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_break_log_day_username ON break_log(day, username)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log(actor_username, created_at)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_users_role_active ON users(role, active)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_links_username_date_followup ON links(username, date, is_followup)`);
    db.run(`INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (1, 'phase1-security', ?)`, [Date.now()]);
    db.run(`INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (2, 'phase2-transparency', ?)`, [Date.now()]);
    db.run(`INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (3, 'phase3-wal-indexes', ?)`, [Date.now()]);
    ['mon','tue','wed','thu','fri','sat','sun'].forEach((d) => {
        db.run(`UPDATE schedules SET ${d} = 'OFF' WHERE TRIM(UPPER(${d})) LIKE 'OFF - %'`, () => {});
        db.run(`UPDATE users SET ${d} = 'OFF' WHERE TRIM(UPPER(${d})) LIKE 'OFF - %'`, () => {});
    });
    // Secure bootstrap only: no default users are seeded. On a truly empty
    // database, an Owner is created only when BOOTSTRAP_ADMIN_PASSWORD is set.
    db.get(`SELECT COUNT(*) AS c FROM users`, (err, row) => {
        if (err || !row || row.c > 0) return;
        const bootstrapPassword = process.env.BOOTSTRAP_ADMIN_PASSWORD || '';
        if (!bootstrapPassword) {
            console.error('No users exist and BOOTSTRAP_ADMIN_PASSWORD is not set; refusing to create a default login.');
            return;
        }
        const bootstrapUsername = (process.env.BOOTSTRAP_ADMIN_USERNAME || 'manager').trim();
        db.run(`INSERT INTO users (username, password, full_name, role, session_version) VALUES (?, ?, 'System Manager', 'owner', 0)`,
            [bootstrapUsername, bcrypt.hashSync(bootstrapPassword, 10)]);
    });
});

app.set('view engine', 'ejs');
app.set('trust proxy', 1);
app.use(bodyParser.urlencoded({ extended: true, limit: '100kb' }));
app.use(bodyParser.json({ limit: '100kb' }));
app.use(cookieParser(COOKIE_SECRET));
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
});
app.use(loadAuth);
app.use(csrfProtection);
app.get(['/index.html', '/app.js', '/style.css'], (req, res) => res.status(404).send('Not found'));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));
app.get('/', (req, res) => {
    const { user, role } = getAuth(req);
    if (role === 'owner' || role === 'manager') return res.redirect('/manager');
    if (role === 'agent' && user) return res.redirect(`/agent/${user}`);
    return res.redirect('/login');
});

// --- Role-based auth helpers ---
// Roles: 'owner' (app owner, full access), 'manager' (day-to-day management),
// 'agent' (own page only). Cookies are signed, and every request re-checks the
// user + session version in the database so deleted users and old sessions stop
// working immediately after deletion or a password reset/change.
function loadAuth(req, res, next) {
    const c = req.signedCookies || {};
    if (!c.auth_user) { req.auth = { user: null, role: null }; return next(); }
    db.get(`SELECT id, username, full_name, role, session_version, active, COALESCE(is_supervisor,0) AS is_supervisor FROM users WHERE username = ?`, [c.auth_user], (err, row) => {
        if (err || !row || row.active === 0 || String(row.session_version || 0) !== String(c.auth_version || '0')) {
            clearAuthCookies(res);
            req.auth = { user: null, role: null };
            return next();
        }
        req.auth = { user: row.username, role: row.role, userId: row.id, fullName: row.full_name, isSupervisor: row.is_supervisor === 1 };
        next();
    });
}
function csrfProtection(req, res, next) {
    let token = req.signedCookies && req.signedCookies.csrf_token;
    if (!token || typeof token !== 'string' || token.length < 32) {
        token = crypto.randomBytes(32).toString('hex');
        res.cookie('csrf_token', token, CSRF_COOKIE_OPTS);
    }
    res.locals.csrfToken = token;
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const sent = (req.body && req.body._csrf) || req.get('x-csrf-token') || '';
    if (!timingSafeEqualStr(sent, token)) return res.status(403).send('Invalid CSRF token.');
    next();
}
function getAuth(req) {
    return req.auth || { user: null, role: null };
}
function requireLogin(req, res, next) {
    if (!getAuth(req).user) return res.redirect('/login');
    next();
}
function requireManager(req, res, next) {  // manager OR owner
    const { role } = getAuth(req);
    if (role === 'manager' || role === 'owner') return next();
    return res.redirect('/login');
}
function requireOwner(req, res, next) {
    if (getAuth(req).role === 'owner') return next();
    return res.redirect('/login');
}
// Supervisor Portal: owner/manager (for testing/oversight) or an active agent
// whose supervisor flag the owner has switched on. Nobody else. This grants
// no other manager powers — each supervisor route is gated separately.
function requireSupervisor(req, res, next) {
    const auth = getAuth(req);
    if (auth.role === 'owner' || auth.role === 'manager') return next();
    if (auth.role === 'agent' && auth.isSupervisor) return next();
    if (req.path.startsWith('/api/')) return res.status(403).json({ ok: false, error: 'Supervisor access required.' });
    return res.redirect('/login');
}

// Agents may only use the portal from a desktop/laptop ("system").
// Managers and owners are exempt from this rule, and so is Jared —
// he is allowed on mobile too (owner's order, 2026-11-20).
function isMobileUA(ua) {
    return /mobi|android|iphone|ipod|ipad|tablet|blackberry|iemobile|opera mini|windows phone/i.test(ua || '');
}
function blockAgentOnMobile(req, res, next) {
    const { user, role } = getAuth(req);
    if (role === 'agent' && user !== 'jared' && isMobileUA(req.get('User-Agent'))) {
        return res.status(403).render('desktop-only');
    }
    next();
}

// One-time-style account recovery code for the Owner (shown on the owner
// dashboard; usable on the "Forgot password?" page if the owner is locked out).
// 12 chars from an unambiguous alphabet: ~60 bits of entropy.
function generateRecoveryCode() {
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(12);
    let s = '';
    for (let i = 0; i < 12; i++) s += alphabet[bytes[i] % alphabet.length];
    return s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8, 12);
}



// Weekday keys indexed by Date.getDay() (0=Sunday).

// Monday ('YYYY-MM-DD') of the week containing `d`, in portal time (PKT).
// Weeks run Monday->Sunday.





function logAudit(req, action, targetType, targetId, details) {
    const auth = req ? getAuth(req) : { user: null, role: null };
    db.run(`INSERT INTO audit_log (actor_username, actor_role, action, target_type, target_id, details, ip, user_agent, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [auth.user || null, auth.role || null, action, targetType || null, targetId ? String(targetId) : null,
         JSON.stringify(details || {}), req ? (req.ip || null) : null, req ? (req.get('User-Agent') || null) : null, Date.now()], () => {});
}

const BREAK_TOTALS = { break1: 30, break2: 15, break3: 15 };
function breakRemColumn(status) { return status === 'break1' ? 'b1_rem' : (status === 'break2' ? 'b2_rem' : 'b3_rem'); }
function closeOpenBreaks(username, endedAt, cb) {
    db.all(`SELECT id, allowance_min, started_at FROM break_log WHERE username = ? AND ended_at IS NULL ORDER BY id`, [username], (err, rows) => {
        const open = rows || [];
        if (open.length === 0) return cb();
        let pending = open.length;
        open.forEach((r) => {
            const elapsed = Math.max(0, Math.ceil((endedAt - r.started_at) / 60000));
            const exceeded = Math.max(0, elapsed - (r.allowance_min || 0));
            db.run(`UPDATE break_log SET ended_at = ?, elapsed_min = ?, exceeded_min = ? WHERE id = ?`,
                [endedAt, elapsed, exceeded, r.id], () => { if (--pending === 0) cb(); });
        });
    });
}
function initialBreakState(username, shiftKey, cb) {
    const state = { username, shift_key: shiftKey, status: 'off', started_at: null, b1_rem: 30, b2_rem: 15, b3_rem: 15, exceed_min: 0 };
    db.all(`SELECT break_num, allowance_min, started_at, ended_at, elapsed_min, exceeded_min FROM break_log WHERE username = ? AND day = ? ORDER BY id`, [username, getShiftDate()], (err, rows) => {
        const used = { 1: 0, 2: 0, 3: 0 };
        let open = null;
        (rows || []).forEach((r) => {
            if (r.ended_at) {
                if (used[r.break_num] !== undefined) used[r.break_num] += r.elapsed_min || 0;
                state.exceed_min += r.exceeded_min || 0;
            } else {
                open = r;
            }
        });
        state.b1_rem = Math.max(0, 30 - used[1]);
        state.b2_rem = Math.max(0, 15 - used[2]);
        state.b3_rem = Math.max(0, 15 - used[3]);
        if (open) {
            state.status = 'break' + open.break_num;
            state.started_at = open.started_at;
            state[breakRemColumn(state.status)] = open.allowance_min || BREAK_TOTALS[state.status];
        }
        db.run(`INSERT OR REPLACE INTO break_state (username, shift_key, status, started_at, b1_rem, b2_rem, b3_rem, exceed_min, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [state.username, state.shift_key, state.status, state.started_at, state.b1_rem, state.b2_rem, state.b3_rem, state.exceed_min, Date.now()], () => cb(state));
    });
}
function getBreakState(username, schedFor, now, cb) {
    const shiftKey = getAgentShiftKey(schedFor, now);
    db.get(`SELECT * FROM break_state WHERE username = ?`, [username], (err, row) => {
        if (!row) return initialBreakState(username, shiftKey, cb);
        if (row.shift_key !== shiftKey) {
            let cutoff = now.getTime();
            const m = String(shiftKey).match(/^(?:ended|shift):(\d+)$/);
            if (m) cutoff = parseInt(m[1], 10);
            return closeOpenBreaks(username, cutoff, () => {
                const fresh = { username, shift_key: shiftKey, status: 'off', started_at: null, b1_rem: 30, b2_rem: 15, b3_rem: 15, exceed_min: 0 };
                db.run(`UPDATE break_state SET shift_key = ?, status = 'off', started_at = NULL, b1_rem = 30, b2_rem = 15, b3_rem = 15, exceed_min = 0, updated_at = ? WHERE username = ?`,
                    [shiftKey, Date.now(), username], () => cb(fresh));
            });
        }
        cb(row);
    });
}
function saveBreakState(state, cb) {
    db.run(`UPDATE break_state SET shift_key = ?, status = ?, started_at = ?, b1_rem = ?, b2_rem = ?, b3_rem = ?, exceed_min = ?, updated_at = ? WHERE username = ?`,
        [state.shift_key, state.status, state.started_at, state.b1_rem, state.b2_rem, state.b3_rem, state.exceed_min, Date.now(), state.username], () => cb && cb());
}

// Add n days to a 'YYYY-MM-DD' date string.


// Human label for a week: 'Mon 12 Oct - Sun 18 Oct'.


// Today's date 'YYYY-MM-DD' in portal time (PKT), for daily grouping.


// Agents genuinely on break right now: break_log rows still open whose break
// started inside the agent's CURRENT shift window (stale rows from older
// shifts are excluded).
function getLiveBreaks(cb) {
    db.all(`SELECT username, full_name, break_num, allowance_min, started_at FROM break_log WHERE ended_at IS NULL ORDER BY started_at`, (err, rows) => {
        const open = rows || [];
        if (open.length === 0) return cb([]);
        const byUser = {};
        open.forEach(r => { (byUser[r.username] = byUser[r.username] || []).push(r); });
        const users = Object.keys(byUser);
        let pending = users.length;
        const live = [];
        users.forEach(u => {
            const now = new Date();
            loadSchedFor(u, now, (schedFor) => {
                const info = getShiftProgressInfo(schedFor, now);
                if (info.state === 'in' && info.startMs) {
                    byUser[u].forEach(r => { if (r.started_at >= info.startMs) live.push(r); });
                }
                if (--pending === 0) {
                    live.sort((a, b) => a.started_at - b.started_at);
                    cb(live);
                }
            });
        });
    });
}

// Schedule row for one agent + one week (Monday 'YYYY-MM-DD'). Falls back to
// the users table (the pre-multi-week schedule) when no row exists yet.
function getScheduleForWeek(username, weekStart, cb) {
    db.get(`SELECT mon, tue, wed, thu, fri, sat, sun FROM schedules WHERE username = ? AND week_start = ?`,
        [username, weekStart], (err, row) => {
            if (row) return cb(row);
            db.get(`SELECT mon, tue, wed, thu, fri, sat, sun FROM users WHERE username = ?`, [username], (err, u) => cb(u || {}));
        });
}

// Builds schedFor(date) -> schedule string for that date's weekday. Loads the
// schedule rows for the weeks containing `now` and yesterday (they can differ
// across a Monday boundary), so overnight shifts at week edges stay correct.
function loadSchedFor(username, now, cb) {
    const wsToday = getWeekStart(now);
    const yest = new Date(now); yest.setDate(yest.getDate() - 1);
    const wsYest = getWeekStart(yest);
    getScheduleForWeek(username, wsToday, (schedToday) => {
        if (wsYest === wsToday) {
            cb((d) => schedToday[DAY_KEYS[d.getDay()]]);
        } else {
            getScheduleForWeek(username, wsYest, (schedYest) => {
                cb((d) => (getWeekStart(d) === wsToday ? schedToday : schedYest)[DAY_KEYS[d.getDay()]]);
            });
        }
    });
}

// Shift key for the break reset: changes when the agent's shift ENDS (not only
// when the next one starts), so breaks refresh even in the gap between shifts.
// Returns 'shift:<startMs>' while inside a shift, 'ended:<endMs>' after it ended,
// and 'sys:<date>' when the schedule is OFF/unparseable (falls back to system shift).


// Shift progress for the portal rings: which shift matters right now and how far
// along it is. Returns { state, startMs, endMs, startLabel, endLabel } where state
// is 'in' (shift running), 'ended' (shift finished), 'upcoming' (today's shift
// hasn't started yet) or 'off' (no shift today/yesterday).


// Agent's own shift: timestamp (ms) of when the agent's current shift started,
// derived from their schedule (e.g. "17:00 - 02:00"). "Current shift" means the
// most recently started shift. Returns null when the schedule is OFF or
// unparseable — callers then fall back to the system shift date.


app.get('/healthz', (req, res) => {
    db.get(`SELECT 1 AS ok`, (err, row) => {
        if (err || !row) return res.status(500).json({ ok: false, db: 'error' });
        res.json({ ok: true, db: 'ok', time: new Date().toISOString() });
    });
});

app.get('/login', (req, res) => {
    res.render('login', { error: null });
});

app.post('/login', (req, res) => {
    const username = (req.body.username || '').trim();
    const password = req.body.password || '';
    const key = attemptKey(req, username);
    if (isRateLimited(key)) {
        return res.status(429).render('login', { error: 'Too many attempts. Please try again later.' });
    }
    db.get(`SELECT * FROM users WHERE username = ?`, [username], (err, user) => {
        if (err || !user || user.active === 0) {
            recordAttempt(key);
            logAudit(req, 'auth.login_failed', 'user', username, { username });
            return res.render('login', { error: 'Invalid username or password' });
        }
        const stored = user.password || '';
        const isHash = /^\$2[aby]\$/.test(stored);
        const ok = isHash ? bcrypt.compareSync(password, stored) : password === stored;
        if (!ok) {
            recordAttempt(key);
            logAudit(req, 'auth.login_failed', 'user', username, { username });
            return res.render('login', { error: 'Invalid username or password' });
        }
        if (user.role === 'agent' && user.username !== 'jared' && isMobileUA(req.get('User-Agent'))) {
            return res.render('login', { error: "This page isn't supported on mobile devices." });
        }
        clearAttempts(key);
        logAudit(req, 'auth.login', 'user', user.username, { role: user.role });
        if (!isHash) {
            db.run(`UPDATE users SET password = ? WHERE id = ?`, [bcrypt.hashSync(password, 10), user.id]);
        }
        setAuthCookies(res, user);
        if (user.role === 'owner' || user.role === 'manager') {
            res.redirect('/manager');
        } else {
            res.redirect(`/agent/${user.username}`);
        }
    });
});

app.post('/logout', (req, res) => {
    clearAuthCookies(res);
    res.clearCookie('recovery_once', { path: '/' });
    res.redirect('/login');
});

app.get('/agent/:username', blockAgentOnMobile, (req, res) => {
    const requestedUsername = req.params.username;
    const { user: loggedUser, role: loggedRole } = getAuth(req);

    if (!loggedUser || (loggedRole === 'agent' && loggedUser !== requestedUsername)) {
        return res.redirect('/login');
    }

    // Effective schedule for the current week: future weeks auto-activate by
    // date, so the agent portal always follows the right week's schedule.
    const schedNow = new Date();
    getScheduleForWeek(requestedUsername, getWeekStart(schedNow), (schedWeek) => {
    loadSchedFor(requestedUsername, schedNow, (schedFor) => {
    db.get(`SELECT * FROM users WHERE username = ? AND role = 'agent'`, [requestedUsername], (err, user) => {
        if (!user) return res.redirect('/login');

        const shiftDate = getShiftDate();
        const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
        const todayDayKey = days[new Date().getDay()];

        // Server-side break state: the database is the source of truth, so the
        // agent page, manager live view and any browser all agree. State resets
        // when the agent's own shift ends (shift key change), preserving the
        // established 30/15/15 behaviour.
        getBreakState(user.username, schedFor, schedNow, (breakState) => {
        const b1Rem = breakState.b1_rem;
        const b2Rem = breakState.b2_rem;
        const b3Rem = breakState.b3_rem;
        const breakStatus = breakState.status || 'off';
        const breakStartTime = breakState.started_at || null;
        const breakExceed = breakState.exceed_min || 0;

        db.get(`SELECT value FROM meta WHERE key = 'schedule_range'`, (err, metaRow) => {
            const scheduleRange = formatWeekLabel(getWeekStart(schedNow));

            db.get(`SELECT COUNT(*) as count FROM links WHERE username = ? AND date = ?`, [user.username, shiftDate], (err, row) => {
                const userLinksCount = row ? row.count : 0;

                db.all(`SELECT full_name, SUM(CASE WHEN COALESCE(is_followup,0)=0 THEN 1 ELSE 0 END) as count, SUM(CASE WHEN COALESCE(is_followup,0)=1 THEN 1 ELSE 0 END) as followups FROM links WHERE date = ? GROUP BY username ORDER BY (count + followups) DESC`, [shiftDate], (err, leaderboard) => {
                    db.all(`SELECT id, link, is_followup FROM links WHERE username = ? AND date = ? ORDER BY id DESC`, [user.username, shiftDate], (err, recentLinks) => {
                        db.get(`SELECT value FROM meta WHERE key = ?`, [`recovery_code_${requestedUsername}`], (err, rcRow) => {
                        const ownPage = loggedRole === 'agent' && loggedUser === requestedUsername;
                        const recoveryOnce = ownPage && req.signedCookies ? req.signedCookies.recovery_once : null;
                        if (recoveryOnce) res.clearCookie('recovery_once', { path: '/' });
                        const recoveryCode = recoveryOnce || null;
                        const recoveryCodeSet = !!(ownPage && rcRow && rcRow.value);
                        const renderAgentPage = (eod) => res.render('agent', {
                            username: user.username,
                            fullName: user.full_name,
                            userLinksCount: userLinksCount,
                            leaderboard: leaderboard || [],
                            mySchedule: schedWeek,
                            scheduleRange: scheduleRange,
                            todayDayKey: todayDayKey,
                            breakStatus: breakStatus,
                            breakStartTime: breakStartTime,
                            b1Rem: b1Rem,
                            b2Rem: b2Rem,
                            b3Rem: b3Rem,
                            error: req.query.error || null,
                            success: req.query.success || null,
                            isFollowupMsg: !!req.query.followup,
                            breaknotice: req.query.breaknotice || null,
                            breakExceed: breakExceed,
                            shiftInfo: getShiftProgressInfo(schedFor, schedNow),
                            recentLinks: recentLinks || [],
                            recoveryCode: recoveryCode,
                            recoveryCodeSet: recoveryCodeSet,
                            eod: eod,
                            // Supervisor Portal menu item: only when this agent has
                            // supervisor access and the viewer is the agent himself
                            // or manager/owner (so the owner can test via manager view).
                            supervisorAccess: !!(user.is_supervisor === 1 && (ownPage || loggedRole === 'manager' || loggedRole === 'owner'))
                        });
                        // EOD report button: agents on their own page, plus manager/owner
                        // when viewing an agent page (owner's order, 2026-11-30).
                        renderAgentPage(ownPage || loggedRole === 'manager' || loggedRole === 'owner' ? true : null);
                        });
                        }); // end getBreakState
                    });
                });
            });
        });
    });
    }); // end getScheduleForWeek
    }); // end loadSchedFor
});

// EOD report page (agent own view, plus manager/owner agent view): previous
// shift's per-agent submitted / follow-ups / total.
app.get('/eod-report', blockAgentOnMobile, (req, res) => {
    const { user: loggedUser, role: loggedRole } = getAuth(req);
    if (!loggedUser || !['agent', 'manager', 'owner'].includes(loggedRole)) {
        return res.redirect('/login');
    }
    const eodDate = addDaysStr(getShiftDate(), -1);
    db.all(`SELECT u.full_name, u.active,
            SUM(CASE WHEN l.id IS NOT NULL AND COALESCE(l.is_followup,0)=0 THEN 1 ELSE 0 END) as links,
            SUM(CASE WHEN COALESCE(l.is_followup,0)=1 THEN 1 ELSE 0 END) as followups,
            COUNT(l.id) as total
        FROM users u LEFT JOIN links l ON l.username = u.username AND l.date = ?
        WHERE u.role = 'agent' GROUP BY u.username ORDER BY total DESC, u.full_name ASC`, [eodDate], (err, eodRows) => {
        const rows = eodRows || [];
        const team = rows.reduce((t, r) => ({ links: t.links + (r.links || 0), followups: t.followups + (r.followups || 0), total: t.total + (r.total || 0) }), { links: 0, followups: 0, total: 0 });
        db.get(`SELECT full_name FROM users WHERE username = ?`, [loggedUser], (uErr, uRow) => {
            const fullName = uRow ? uRow.full_name : loggedUser;
            if (loggedRole === 'agent') {
                return res.render('eod-report', { username: loggedUser, fullName, date: eodDate, rows, team, backHref: `/agent/${loggedUser}`, backLabel: 'Back to Agent Portal' });
            }
            const requestedAgent = String(req.query.agent || '').trim();
            if (!requestedAgent) {
                return res.render('eod-report', { username: loggedUser, fullName, date: eodDate, rows, team, backHref: '/manager', backLabel: 'Back to Manager Portal' });
            }
            db.get(`SELECT username FROM users WHERE username = ? AND role = 'agent'`, [requestedAgent], (aErr, aRow) => {
                const backHref = aRow ? `/agent/${aRow.username}` : '/manager';
                const backLabel = aRow ? 'Back to Agent Portal' : 'Back to Manager Portal';
                res.render('eod-report', { username: aRow ? aRow.username : loggedUser, fullName, date: eodDate, rows, team, backHref, backLabel });
            });
        });
    });
});

// Quality Check v2 (Jared-only test, 2026-12-10): 5 steps x 20 marks = 100,
// per-step comments, agent response (reversion), percentages per call + overall.
// Quality percentage: sum of the 5 step marks (out of 100). Old 1-5 reviews
// fall back to overall score x 20. All labels are in English by the owner's order.
function qualityPct(r) {
    if (!r) return null;
    const steps = [r.s_greeting, r.s_script, r.s_communication, r.s_resolution, r.s_closing];
    if (steps.every(v => v === null || v === undefined)) return r.score ? r.score * 20 : null;
    return steps.reduce((t, v) => t + (v || 0), 0);
}

// Quality Check (Jared-only test, 2026-12-10): manager/owner reviews one of
// Jared's submitted links — listen via the link, then score + comment.
// All labels are in English by the owner's order. One review per link.
app.get('/quality-check/:linkId', requireManager, (req, res) => {
    const linkId = parseInt(req.params.linkId, 10);
    if (!linkId) return res.redirect('/manager?error=' + encodeURIComponent('Invalid link.'));
    db.get(`SELECT * FROM links WHERE id = ? AND username = 'jared'`, [linkId], (err, link) => {
        if (!link) return res.redirect('/manager?error=' + encodeURIComponent('Quality Check is only available for Jared during the test.'));
        db.get(`SELECT * FROM link_quality WHERE link_id = ?`, [linkId], (err, qa) => {
            res.render('quality-check', { link, qa: qa || null, error: req.query.error || null });
        });
    });
});

app.post('/quality-check/:linkId', requireManager, (req, res) => {
    const { user: reviewer } = getAuth(req);
    const linkId = parseInt(req.params.linkId, 10);
    if (!linkId) return res.redirect('/manager?error=' + encodeURIComponent('Invalid link.'));
    const num20 = (v) => { const n = parseInt(v, 10); return (Number.isInteger(n) && n >= 0 && n <= 20) ? n : null; };
    const s = { greeting: num20(req.body.s_greeting), script: num20(req.body.s_script), communication: num20(req.body.s_communication), resolution: num20(req.body.s_resolution), closing: num20(req.body.s_closing) };
    const cmt = (v) => String(v || '').trim().slice(0, 500);
    const c = { greeting: cmt(req.body.c_greeting), script: cmt(req.body.c_script), communication: cmt(req.body.c_communication), resolution: cmt(req.body.c_resolution), closing: cmt(req.body.c_closing) };
    const comment = cmt(req.body.comment);
    if (Object.values(s).some(v => v === null)) {
        return res.redirect(`/quality-check/${linkId}?error=` + encodeURIComponent('Please give marks from 0 to 20 for all 5 steps.'));
    }
    const total = s.greeting + s.script + s.communication + s.resolution + s.closing;
    db.get(`SELECT * FROM links WHERE id = ? AND username = 'jared'`, [linkId], (err, link) => {
        if (!link) return res.redirect('/manager?error=' + encodeURIComponent('Quality Check is only available for Jared during the test.'));
        const now = Date.now();
        // Legacy 1-5 columns kept in sync (rounded) for older reads.
        const legacy = (v) => Math.min(5, Math.max(1, Math.round(v / 4)));
        const legacyTotal = Math.min(5, Math.max(1, Math.round(total / 20)));
        db.run(`INSERT INTO link_quality (link_id, username, reviewer, score, greeting, communication, resolution, comment, s_greeting, s_script, s_communication, s_resolution, s_closing, c_greeting, c_script, c_communication, c_resolution, c_closing, created_at, updated_at) VALUES (?, 'jared', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(link_id) DO UPDATE SET reviewer=excluded.reviewer, score=excluded.score, greeting=excluded.greeting, communication=excluded.communication, resolution=excluded.resolution, comment=excluded.comment, s_greeting=excluded.s_greeting, s_script=excluded.s_script, s_communication=excluded.s_communication, s_resolution=excluded.s_resolution, s_closing=excluded.s_closing, c_greeting=excluded.c_greeting, c_script=excluded.c_script, c_communication=excluded.c_communication, c_resolution=excluded.c_resolution, c_closing=excluded.c_closing, updated_at=excluded.updated_at`, [linkId, reviewer, legacyTotal, legacy(s.greeting), legacy(s.communication), legacy(s.resolution), comment, s.greeting, s.script, s.communication, s.resolution, s.closing, c.greeting, c.script, c.communication, c.resolution, c.closing, now, now], (err) => {
            if (err) return res.redirect(`/quality-check/${linkId}?error=` + encodeURIComponent('Could not save the review. Please try again.'));
            logAudit(req, 'quality.review', 'link', String(linkId), { total, pct: total });
            res.redirect('/manager?success=' + encodeURIComponent('Quality review saved for Jared.'));
        });
    });
});

// Quality Scores page (Jared-only test, 2026-12-10): Jared's reviews on their
// own page, opened from the agent page kebab menu. English only.
app.get('/quality-scores', blockAgentOnMobile, (req, res) => {
    const { user: loggedUser, role: loggedRole } = getAuth(req);
    if (!loggedUser || !['agent', 'manager', 'owner'].includes(loggedRole)) {
        return res.redirect('/login');
    }
    if (loggedRole === 'agent' && loggedUser !== 'jared') {
        return res.redirect(`/agent/${loggedUser}`);
    }
    const requestedAgent = loggedRole === 'agent' ? 'jared' : String(req.query.agent || '').trim();
    if (requestedAgent !== 'jared') {
        return res.redirect('/manager');
    }
    db.all(`SELECT q.*, l.link, l.date FROM link_quality q JOIN links l ON l.id = q.link_id WHERE q.username = 'jared' ORDER BY q.created_at DESC`, (err, rows) => {
        const reviews = (rows || []).map(r => ({ ...r, pct: qualityPct(r) }));
        const pcts = reviews.map(r => r.pct).filter(p => p !== null);
        const avgPct = pcts.length ? (pcts.reduce((a, b) => a + b, 0) / pcts.length) : null;
        const avgPctStr = avgPct === null ? null : (Number.isInteger(avgPct) ? String(avgPct) : avgPct.toFixed(1));
        db.get(`SELECT full_name FROM users WHERE username = 'jared'`, (uErr, uRow) => {
            res.render('quality-scores', { fullName: uRow ? uRow.full_name : 'Jared', reviews, avgPct: avgPctStr, backHref: '/agent/jared', canRespond: loggedRole === 'agent' && loggedUser === 'jared', error: req.query.error || null, success: req.query.success || null });
        });
    });
});

// Agent response (reversion) to a quality review — Jared only, his own reviews.
// One response per review; sending again updates it. Manager/owner read it on
// the review page and the scores page.
app.post('/quality-response/:reviewId', blockAgentOnMobile, (req, res) => {
    const { user: loggedUser, role: loggedRole } = getAuth(req);
    if (!loggedUser || loggedRole !== 'agent' || loggedUser !== 'jared') return res.redirect('/login');
    const reviewId = parseInt(req.params.reviewId, 10);
    const response = String(req.body.response || '').trim().slice(0, 1000);
    if (!reviewId || !response) return res.redirect('/quality-scores?error=' + encodeURIComponent('Please write your response first.'));
    db.get(`SELECT * FROM link_quality WHERE id = ? AND username = 'jared'`, [reviewId], (err, qa) => {
        if (!qa) return res.redirect('/quality-scores?error=' + encodeURIComponent('Review not found.'));
        const now = Date.now();
        db.run(`UPDATE link_quality SET agent_response = ?, agent_response_at = ?, updated_at = ? WHERE id = ?`, [response, now, now, reviewId], (err) => {
            if (err) return res.redirect('/quality-scores?error=' + encodeURIComponent('Could not send your response. Please try again.'));
            logAudit(req, 'quality.response', 'link', String(qa.link_id), { reviewId });
            res.redirect('/quality-scores?success=' + encodeURIComponent('Your response has been sent.'));
        });
    });
});

app.post('/submit-link/:username', blockAgentOnMobile, (req, res) => {
    const requestedUsername = req.params.username;
    const { user: loggedUser, role: loggedRole } = getAuth(req);
    if (!loggedUser || loggedRole !== 'agent' || loggedUser !== requestedUsername) {
        return res.redirect('/login');
    }
    const link = normalizeLink(req.body.link);
    if (!link) {
        return res.redirect(`/agent/${requestedUsername}?error=` + encodeURIComponent('Please enter a valid http/https link.'));
    }
    const shiftDate = getShiftDate();
    db.get(`SELECT * FROM users WHERE username = ? AND role = 'agent'`, [requestedUsername], (err, user) => {
        if (!user) return res.redirect('/login');
        db.run('BEGIN IMMEDIATE', (beginErr) => {
            if (beginErr) return res.redirect(`/agent/${requestedUsername}?error=` + encodeURIComponent('Could not log link. Please try again.'));
            const rollback = (url) => db.run('ROLLBACK', () => res.redirect(url));
            isOwnShiftDuplicate(requestedUsername, link, (dup) => {
                if (dup) return rollback(`/agent/${requestedUsername}?error=` + encodeURIComponent('Duplicate link — already submitted.'));
                isOtherAgentShiftDuplicate(requestedUsername, link, shiftDate, (otherDup) => {
                    if (otherDup) return rollback(`/agent/${requestedUsername}?error=` + encodeURIComponent('Duplicate link — already submitted.'));
                    db.run(`INSERT INTO links (username, full_name, link, date, submitted_at, is_followup) VALUES (?, ?, ?, ?, ?, 0)`,
                        [user.username, user.full_name, link, shiftDate, Date.now()], (err) => {
                            if (err) return rollback(`/agent/${requestedUsername}?error=` + encodeURIComponent('Could not log link. Please try again.'));
                            db.run('COMMIT', () => res.redirect(`/agent/${requestedUsername}?success=` + encodeURIComponent('Link successfully logged!')));
                        });
                });
            });
        });
    });
});

// Log a follow-up link via the Follow Up button (same form, different endpoint).
// Follow-ups are tracked separately: they don't count toward link totals and
// skip the "already submitted" block (a follow-up is inherently a re-post),
// but the same agent cannot follow up the same link twice within 6 hours.
app.post('/submit-followup/:username', blockAgentOnMobile, (req, res) => {
    const requestedUsername = req.params.username;
    const { user: loggedUser, role: loggedRole } = getAuth(req);
    if (!loggedUser || loggedRole !== 'agent' || loggedUser !== requestedUsername) {
        return res.redirect('/login');
    }
    const link = normalizeLink(req.body.link);
    if (!link) {
        return res.redirect(`/agent/${requestedUsername}?error=` + encodeURIComponent('Please enter a valid http/https link.') + `&followup=1`);
    }
    const shiftDate = getShiftDate();
    db.get(`SELECT * FROM users WHERE username = ? AND role = 'agent'`, [requestedUsername], (err, user) => {
        if (!user) return res.redirect('/login');
        db.run('BEGIN IMMEDIATE', (beginErr) => {
            if (beginErr) return res.redirect(`/agent/${requestedUsername}?error=` + encodeURIComponent('Could not log follow-up. Please try again.') + `&followup=1`);
            const rollback = (url) => db.run('ROLLBACK', () => res.redirect(url));
            checkFollowupCooldown(requestedUsername, link, (coolErr) => {
                if (coolErr) return rollback(`/agent/${requestedUsername}?error=` + encodeURIComponent(coolErr) + `&followup=1`);
                db.run(`INSERT INTO links (username, full_name, link, date, submitted_at, is_followup) VALUES (?, ?, ?, ?, ?, 1)`,
                    [user.username, user.full_name, link, shiftDate, Date.now()], (err) => {
                        if (err) return rollback(`/agent/${requestedUsername}?error=` + encodeURIComponent('Could not log follow-up. Please try again.') + `&followup=1`);
                        db.run('COMMIT', () => res.redirect(`/agent/${requestedUsername}?success=` + encodeURIComponent('Follow-up logged!') + `&followup=1`));
                    });
            });
        });
    });
});

// Per-agent duplicate check for the current shift: has this agent already
// logged this exact link (normal or follow-up) since their shift started?
// cb(true/false). Everyone's account is separate — other agents don't matter.
function isOwnShiftDuplicate(username, link, cb) {
    if (!link) return cb(false);
    const now = new Date();
    loadSchedFor(username, now, (schedFor) => {
        db.get(`SELECT * FROM users WHERE username = ?`, [username], (err, user) => {
            if (err || !user) return cb(false);
            const shiftStartMs = getAgentShiftStartMs(schedFor, now);
            // Same agent + same link + logged since this agent's shift started.
            // (The IS NULL branch covers links saved before submitted_at existed.)
            db.get(`SELECT id FROM links WHERE link = ? AND username = ?
                    AND (submitted_at >= ? OR (submitted_at IS NULL AND date = ?))`,
                [link, username, shiftStartMs, getShiftDate()], (err, row) => cb(!!row));
        });
    });
}

// Cross-agent duplicate check for the current shift: has ANY OTHER agent
// already logged this exact link today? (Submit or follow-up — any row means
// the link is already in this shift's work.) Own rows are excluded; those
// are handled by isOwnShiftDuplicate above.
function isOtherAgentShiftDuplicate(username, link, shiftDate, cb) {
    if (!link) return cb(false);
    db.get(`SELECT id FROM links WHERE link = ? AND username != ? AND date = ?`,
        [link, username, shiftDate], (err, row) => cb(!!row));
}

// 6-hour per-agent follow-up cooldown: the same agent cannot follow up the
// same link again within 6 hours of their own last follow-up of it.
// Other agents are unaffected. cb(errorMessage|null).
function checkFollowupCooldown(username, link, cb) {
    const SIX_H = 6 * 3600 * 1000;
    db.get(`SELECT MAX(submitted_at) AS last FROM links
            WHERE username = ? AND link = ? AND is_followup = 1 AND submitted_at IS NOT NULL`,
        [username, link], (err, row) => {
            const last = row && row.last;
            if (!last) return cb(null);
            const wait = SIX_H - (Date.now() - last);
            if (wait <= 0) return cb(null);
            const totalMin = Math.ceil(wait / 60000);
            const h = Math.floor(totalMin / 60);
            const m = totalMin % 60;
            const when = h > 0 ? `${h}h ${m}m` : `${m}m`;
            cb(`Follow-up on hold \u2014 try again in ${when}.`);
        });
}

// Live duplicate check for the agent link form (same agent, current shift)
app.get('/api/check-duplicate', requireLogin, blockAgentOnMobile, (req, res) => {
    const { user: loggedUser, role: loggedRole } = getAuth(req);
    if (loggedRole !== 'agent') return res.json({ duplicate: false });
    const link = normalizeLink(req.query.link || '');
    if (!link) return res.json({ duplicate: false });
    isOwnShiftDuplicate(loggedUser, link, (dup) => res.json({ duplicate: dup }));
});

// Delete one of the agent's own links (e.g. wrongly entered)
app.post('/delete-link/:username', blockAgentOnMobile, (req, res) => {
    const requestedUsername = req.params.username;
    const { user: loggedUser, role: loggedRole } = getAuth(req);
    if (!loggedUser || loggedRole !== 'agent' || loggedUser !== requestedUsername) {
        return res.redirect('/login');
    }
    const linkId = parseInt(req.body.link_id);
    if (!linkId) return res.redirect(`/agent/${requestedUsername}`);
    db.get(`SELECT id, link, date, is_followup FROM links WHERE id = ? AND username = ? AND date = ?`, [linkId, requestedUsername, getShiftDate()], (err, row) => {
        db.run(`DELETE FROM links WHERE id = ? AND username = ? AND date = ?`, [linkId, requestedUsername, getShiftDate()], function () {
            if (row && this.changes > 0) logAudit(req, 'link.delete', 'link', row.id, { link: row.link, date: row.date, is_followup: row.is_followup || 0 });
            res.redirect(`/agent/${requestedUsername}?success=` + encodeURIComponent('Link deleted.'));
        });
    });
});

app.post('/toggle-break/:username', blockAgentOnMobile, (req, res) => {
    const requestedUsername = req.params.username;
    const { user: loggedUser, role: loggedRole } = getAuth(req);
    if (!loggedUser || loggedRole !== 'agent' || loggedUser !== requestedUsername) {
        return res.redirect('/login');
    }
    const newStatus = ['off', 'break1', 'break2', 'break3'].includes(req.body.status) ? req.body.status : 'off';
    const now = new Date();
    loadSchedFor(requestedUsername, now, (schedFor) => {
        db.get(`SELECT * FROM users WHERE username = ? AND role = 'agent' AND COALESCE(active,1) = 1`, [requestedUsername], (err, user) => {
            if (!user) return res.redirect('/login');
            getBreakState(requestedUsername, schedFor, now, (state) => {
                if (newStatus === state.status) {
                    return res.redirect(`/agent/${requestedUsername}`);
                }
                const endCurrent = (done) => {
                    if (state.status === 'off' || !state.started_at) return done(0, null);
                    const elapsedMins = Math.max(0, Math.ceil((Date.now() - state.started_at) / 60000));
                    const col = breakRemColumn(state.status);
                    const currentRem = Math.max(0, Math.min(BREAK_TOTALS[state.status], state[col] || 0));
                    const exceededMins = Math.max(0, elapsedMins - currentRem);
                    state[col] = Math.max(0, currentRem - elapsedMins);
                    state.exceed_min = (state.exceed_min || 0) + exceededMins;
                    const endedStatus = state.status;
                    db.run(`UPDATE break_log SET ended_at = ?, elapsed_min = ?, exceeded_min = ?
                            WHERE id = (SELECT id FROM break_log WHERE username = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1)`,
                        [Date.now(), elapsedMins, exceededMins, requestedUsername], () => done(exceededMins, endedStatus));
                };
                endCurrent((exceededMins, endedStatus) => {
                    if (newStatus === 'off') {
                        state.status = 'off';
                        state.started_at = null;
                        return saveBreakState(state, () => {
                            if (exceededMins > 0 && endedStatus) {
                                const breakLabel = endedStatus === 'break1' ? 'Break 1' : (endedStatus === 'break2' ? 'Break 2' : 'Break 3');
                                return res.redirect(`/agent/${requestedUsername}?breaknotice=` + encodeURIComponent(`Break ended — you went ${exceededMins} min over your ${breakLabel} (${BREAK_TOTALS[endedStatus]} min). ${exceededMins} min deducted from overall break time.`));
                            }
                            res.redirect(`/agent/${requestedUsername}`);
                        });
                    }
                    const col = breakRemColumn(newStatus);
                    const allowance = state[col] || 0;
                    if (allowance <= 0) {
                        state.status = 'off';
                        state.started_at = null;
                        return saveBreakState(state, () => res.redirect(`/agent/${requestedUsername}?error=` + encodeURIComponent('No time remaining for this break.')));
                    }
                    const startMs = Date.now();
                    const startBn = newStatus === 'break2' ? 2 : (newStatus === 'break3' ? 3 : 1);
                    closeOpenBreaks(requestedUsername, startMs, () => {
                        db.run(`INSERT INTO break_log (username, full_name, break_num, allowance_min, started_at, day)
                                VALUES (?, ?, ?, ?, ?, ?)`,
                            [requestedUsername, user.full_name, startBn, allowance, startMs, getShiftDate()], () => {
                                state.status = newStatus;
                                state.started_at = startMs;
                                saveBreakState(state, () => res.redirect(`/agent/${requestedUsername}`));
                            });
                    });
                });
            });
        });
    });
});

// Owner-only database backup download (migration / offsite backup).
// Streams the live SQLite file; the downloader gets a dated .db copy.
app.get('/backup', requireOwner, (req, res) => {
    const stamp = new Date().toISOString().slice(0, 10);
    // Simple one-click owner backup: flush WAL into the main file, then
    // download it directly (the long-standing behaviour).
    db.run(`PRAGMA wal_checkpoint(TRUNCATE)`, () => {
        res.download(DB_PATH, `shift-desk-backup-${stamp}.db`, (err) => {
            if (err && !res.headersSent) res.status(500).send('Backup download failed.');
        });
    });
});

// --- Reports (manager) ---

// Shared report builder: per-agent link counts for a daily/weekly/monthly/custom window.
// usernameOrAll: 'ALL' or a single username. period: 'daily'|'weekly'|'monthly'|'custom'.
// customRange: {from, to} 'YYYY-MM-DD' strings, used only when period === 'custom'.
function getReportData(usernameOrAll, period, refDate, cb, customRange) {
    let from, to, label;
    if (period === 'weekly') {
        from = getWeekStart(refDate);
        to = addDaysStr(from, 6);
        label = 'Week: ' + formatWeekLabel(from);
    } else if (period === 'monthly') {
        const ym = refDate.slice(0, 7);
        const parts = ym.split('-').map(Number);
        const lastDay = new Date(parts[0], parts[1], 0).getDate();
        from = ym + '-01';
        to = ym + '-' + String(lastDay).padStart(2, '0');
        label = 'Month: ' + ym;
    } else if (period === 'custom' && customRange && customRange.from && customRange.to) {
        from = customRange.from;
        to = customRange.to;
        label = 'Range: ' + from + ' to ' + to;
    } else {
        from = to = refDate;
        label = 'Day: ' + refDate;
    }
    let userQ = `SELECT username, full_name, active FROM users WHERE role = 'agent'`;
    const userP = [];
    if (usernameOrAll !== 'ALL') { userQ += ` AND username = ?`; userP.push(usernameOrAll); }
    userQ += ` ORDER BY full_name`;
    db.all(userQ, userP, (err, agents) => {
        let linkQ = `SELECT username, date,
                SUM(CASE WHEN COALESCE(is_followup,0)=0 THEN 1 ELSE 0 END) AS links,
                SUM(CASE WHEN COALESCE(is_followup,0)=1 THEN 1 ELSE 0 END) AS followups,
                COUNT(*) AS total
            FROM links WHERE date >= ? AND date <= ?`;
        const linkP = [from, to];
        if (usernameOrAll !== 'ALL') { linkQ += ` AND username = ?`; linkP.push(usernameOrAll); }
        linkQ += ` GROUP BY username, date`;
        db.all(linkQ, linkP, (err2, rows) => {
            const byAgent = {};
            (agents || []).forEach(a => { byAgent[a.username] = { full_name: a.full_name, active: a.active !== 0, links: 0, followups: 0, total: 0, days: {} }; });
            (rows || []).forEach(r => {
                if (!byAgent[r.username]) return;
                const ag = byAgent[r.username];
                ag.links += r.links; ag.followups += r.followups; ag.total += r.total;
                ag.days[r.date] = { links: r.links, followups: r.followups, total: r.total };
            });
            const dates = [];
            for (let d = from; d <= to; d = addDaysStr(d, 1)) dates.push(d);
            let tL = 0, tF = 0, tT = 0;
            Object.values(byAgent).forEach(a => { tL += a.links; tF += a.followups; tT += a.total; });
            cb({ agents: byAgent, dates, from, to, label, period, teamLinks: tL, teamFollowups: tF, teamTotal: tT });
        });
    });
}

function parseReportQuery(req) {
    const rAgent = req.query.agent || 'ALL';
    const rPeriod = ['daily', 'weekly', 'monthly', 'custom'].includes(req.query.period) ? req.query.period : 'daily';
    const rDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : getTodayStr();
    let rFrom = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : getTodayStr();
    let rTo = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : getTodayStr();
    if (rTo < rFrom) { const t = rFrom; rFrom = rTo; rTo = t; }
    // Cap custom ranges at 62 days so the day-by-day breakdown stays readable.
    if (addDaysStr(rFrom, 61) < rTo) rTo = addDaysStr(rFrom, 61);
    const wantReport = !!(req.query.agent || req.query.period || req.query.date || req.query.from || req.query.to);
    return { rAgent, rPeriod, rDate, rFrom, rTo, wantReport };
}

app.get('/manager/reports', requireManager, (req, res) => {
    const { user: loggedUser, role: loggedRole } = getAuth(req);
    const { rAgent, rPeriod, rDate, rFrom, rTo, wantReport } = parseReportQuery(req);
    const renderPage = (report) => {
        db.all(`SELECT username, full_name, active FROM users WHERE role = 'agent' ORDER BY full_name`, (err, agents) => {
            res.render('reports', {
                agents: agents || [],
                isOwner: loggedRole === 'owner',
                rAgent, rPeriod, rDate, rFrom, rTo, wantReport, report,
                success: req.query.success || null,
                error: req.query.error || null
            });
        });
    };
    if (wantReport) getReportData(rAgent, rPeriod, rDate, renderPage, { from: rFrom, to: rTo });
    else renderPage(null);
});

app.get('/manager', requireManager, (req, res) => {
    const { user: loggedUser, role: loggedRole } = getAuth(req);
    const isOwner = loggedRole === 'owner';

    const selectedAgent = /^[a-z0-9._-]{1,64}$/i.test(req.query.agent || '') ? req.query.agent : '';
    let selectedFrom = req.query.from || '';
    let selectedTo = req.query.to || '';
    const legacyDate = req.query.date || '';
    if (legacyDate && !selectedFrom && !selectedTo) { selectedFrom = legacyDate; selectedTo = legacyDate; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(selectedFrom)) selectedFrom = '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(selectedTo)) selectedTo = '';
    if (selectedFrom && selectedTo && selectedFrom > selectedTo) { const t = selectedFrom; selectedFrom = selectedTo; selectedTo = t; }
    const pageSize = 50;
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);

    let where = ` WHERE 1=1`;
    let params = [];
    if (selectedFrom) { where += ` AND date >= ?`; params.push(selectedFrom); }
    if (selectedTo) { where += ` AND date <= ?`; params.push(selectedTo); }
    if (selectedAgent) { where += ` AND username = ?`; params.push(selectedAgent); }

    db.get(`SELECT COUNT(*) AS c, (SELECT COALESCE(MAX(id),0) FROM links) AS maxId FROM links${where}`, params, (err, countRow) => {
        const filteredTotal = countRow ? countRow.c : 0;
        const maxLinkId = countRow ? countRow.maxId : 0;
        const totalPages = Math.max(1, Math.ceil(filteredTotal / pageSize));
        const safePage = Math.min(page, totalPages);
        const offset = (safePage - 1) * pageSize;
        db.all(`SELECT * FROM links${where} ORDER BY id DESC LIMIT ? OFFSET ?`, [...params, pageSize, offset], (err, filteredLinks) => {
            db.all(`SELECT * FROM users WHERE role = 'agent' AND COALESCE(active,1) = 1 ORDER BY full_name`, (err, agents) => {
                db.all(`SELECT * FROM users WHERE role = 'agent' ORDER BY COALESCE(active,1) DESC, full_name`, (err, allAgents) => {
                    let statsQuery = `SELECT username, full_name, date, COUNT(*) as total_links FROM links WHERE 1=1`;
                    let statsParams = [];
                    if (selectedFrom) { statsQuery += ` AND date >= ?`; statsParams.push(selectedFrom); }
                    if (selectedTo) { statsQuery += ` AND date <= ?`; statsParams.push(selectedTo); }
                    if (selectedAgent) { statsQuery += ` AND username = ?`; statsParams.push(selectedAgent); }
                    statsQuery += ` GROUP BY username, date ORDER BY date DESC, total_links DESC`;
                    db.all(statsQuery, statsParams, (err, dailyStats) => {
                        db.all(`SELECT username, full_name, email, role FROM users WHERE role IN ('owner', 'manager') AND COALESCE(active,1) = 1 ORDER BY full_name`, (err, managers) => {
                            db.all(`SELECT username, full_name, email, role FROM users WHERE role = 'manager' AND COALESCE(active,1) = 0 ORDER BY full_name`, (err, inactiveManagers) => {
                                db.get(`SELECT value FROM meta WHERE key = ?`, [`recovery_code_${loggedUser}`], (err, rcRow) => {
                                    db.get(`SELECT value FROM meta WHERE key = 'recovery_code'`, (err, legacyRow) => {
                                        const recoveryOnce = req.signedCookies ? req.signedCookies.recovery_once : null;
                                        if (recoveryOnce) res.clearCookie('recovery_once', { path: '/' });
                                        const recoveryCode = recoveryOnce || null;
                                        const recoveryCodeSet = !!((rcRow && rcRow.value) || (loggedRole === 'owner' && legacyRow && legacyRow.value));
                                        const selectedWeek = normalizeWeekStartStr(req.query.week || '');
                                        const curWeek = getWeekStart(new Date());
                                        db.all(`SELECT DISTINCT week_start FROM schedules WHERE week_start >= ? ORDER BY week_start`, [curWeek], (err, weekRows) => {
                                            const weeks = (weekRows || []).map(r => ({ week_start: r.week_start, label: formatWeekLabel(r.week_start), isCurrent: r.week_start === curWeek }));
                                            if (!weeks.some(w => w.week_start === selectedWeek)) {
                                                weeks.unshift({ week_start: selectedWeek, label: formatWeekLabel(selectedWeek), isCurrent: selectedWeek === curWeek });
                                                weeks.sort((a, b) => a.week_start < b.week_start ? -1 : 1);
                                            }
                                            db.all(`SELECT username, mon, tue, wed, thu, fri, sat, sun FROM schedules WHERE week_start = ?`, [selectedWeek], (err, schedRows) => {
                                                const weekSchedules = {};
                                                (schedRows || []).forEach(r => { weekSchedules[r.username] = r; });
                                                (agents || []).forEach(a => {
                                                    if (!weekSchedules[a.username]) {
                                                        weekSchedules[a.username] = { mon: a.mon, tue: a.tue, wed: a.wed, thu: a.thu, fri: a.fri, sat: a.sat, sun: a.sun };
                                                    }
                                                });
                                                getLiveBreaks((liveBreaks) => {
                                                    db.all(`SELECT username, full_name, COUNT(*) AS breaks_taken, COALESCE(SUM(elapsed_min),0) AS minutes_used, COALESCE(SUM(exceeded_min),0) AS minutes_over
                                                            FROM break_log WHERE day = ? GROUP BY username ORDER BY minutes_used DESC`, [getShiftDate()], (err, breakToday) => {
                                                        db.all(`SELECT * FROM audit_log ORDER BY id DESC LIMIT 30`, (err, auditRowsRaw) => {
                                                            const auditRows = (auditRowsRaw || []).map(r => ({
                                                                ...r,
                                                                timeStr: new Date(r.created_at).toLocaleString('en-GB', { timeZone: 'Asia/Karachi', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }),
                                                                detailsStr: r.details || ''
                                                            }));
                                                            // Quality Check (Jared-only test): reviewed score per link id.
                                                            db.all(`SELECT link_id, score, s_greeting, s_script, s_communication, s_resolution, s_closing FROM link_quality`, (err, qRows) => {
                                                            const qualityByLink = {};
                                                            (qRows || []).forEach(r => { const p = qualityPct(r); if (p !== null) qualityByLink[r.link_id] = p; });
                                                            res.render('manager', {
                                                                links: filteredLinks || [],
                                                                filteredTotal,
                                                                maxLinkId,
                                                                page: safePage,
                                                                pageSize,
                                                                totalPages,
                                                                agents: agents || [],
                                                                filterAgents: allAgents || [],
                                                                inactiveAgents: (allAgents || []).filter(a => a.active === 0),
                                                                managers: managers || [],
                                                                inactiveManagers: inactiveManagers || [],
                                                                auditRows,
                                                                recoveryCode,
                                                                recoveryCodeSet,
                                                                dailyStats: dailyStats || [],
                                                                scheduleRange: formatWeekLabel(curWeek),
                                                                selectedFrom,
                                                                selectedTo,
                                                                selectedAgent,
                                                                isOwner,
                                                                userRole: loggedRole,
                                                                success: req.query.success || null,
                                                                error: req.query.error || null,
                                                                selectedWeek,
                                                                weeks,
                                                                weekSchedules,
                                                                liveBreaks: liveBreaks || [],
                                                                breakToday: breakToday || [],
                                                                qualityByLink
                                                            });
                                                            });
                                                        });
                                                    });
                                                });
                                            });
                                        });
                                    });
                                });
                            });
                        });
                    });
                });
            });
        });
    });
});

// Printable team schedule preview for any week (?week=YYYY-MM-DD, Monday).
// Manager/owner, plus a supervisor-flagged agent (read-only preview only —
// this grants no other manager powers).
app.get('/manager/preview-schedule', blockAgentOnMobile, requireSupervisor, (req, res) => {
    const week = normalizeWeekStartStr(req.query.week || '');
    const curWeek = getWeekStart(new Date());
    db.all(`SELECT * FROM users WHERE role = 'agent' AND COALESCE(active,1) = 1 ORDER BY full_name`, (err, agents) => {
        db.all(`SELECT username, mon, tue, wed, thu, fri, sat, sun FROM schedules WHERE week_start = ?`, [week], (err, schedRows) => {
            const map = {};
            (schedRows || []).forEach(r => { map[r.username] = r; });
            (agents || []).forEach(a => {
                const w = map[a.username];
                if (w) ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].forEach(k => { a[k] = w[k]; });
            });
            db.all(`SELECT DISTINCT week_start FROM schedules WHERE week_start >= ? ORDER BY week_start`, [curWeek], (err, weekRows) => {
                const weeks = (weekRows || []).map(r => ({ week_start: r.week_start, label: formatWeekLabel(r.week_start), isCurrent: r.week_start === curWeek }));
                const isSupervisorAgent = getAuth(req).role === 'agent';
                res.render('schedule-preview', {
                    agents: agents || [],
                    scheduleRange: formatWeekLabel(week),
                    selectedWeek: week,
                    weeks: weeks,
                    backHref: isSupervisorAgent ? '/supervisor' : '/manager#schedules',
                    backLabel: isSupervisorAgent ? 'Back to Supervisor Portal' : 'Back to Manager'
                });
            });
        });
    });
});

// Live leaderboard for agent pages: any agent's submission refreshes everyone's
// leaderboard counts without a page reload (polled every 10s).
app.get('/api/leaderboard-live', requireLogin, (req, res) => {
    db.all(`SELECT username, full_name,
            SUM(CASE WHEN COALESCE(is_followup,0)=0 THEN 1 ELSE 0 END) AS count,
            SUM(CASE WHEN COALESCE(is_followup,0)=1 THEN 1 ELSE 0 END) AS followups
            FROM links WHERE date = ? GROUP BY username ORDER BY (count + followups) DESC`, [getShiftDate()], (err, rows) => {
        res.json({ ok: true, agents: rows || [] });
    });
});

// Live link feed for the manager dashboard: the page polls this every 10s so
// new agent submissions appear without a manual refresh. since_id lets the
// client fetch only what arrived after its newest row.
app.get('/api/manager-live', requireManager, (req, res) => {
    const sinceId = parseInt(req.query.since_id || '0', 10) || 0;
    const liveQuery = sinceId > 0
        ? `SELECT id, username, full_name, link, date, is_followup FROM links WHERE id > ? ORDER BY id DESC`
        : `SELECT * FROM (SELECT id, username, full_name, link, date, is_followup FROM links ORDER BY id DESC LIMIT 50) ORDER BY id DESC`;
    db.all(liveQuery, sinceId > 0 ? [sinceId] : [], (err, rows) => {
        db.get(`SELECT COUNT(*) AS c FROM links`, (err, row) => {
            getLiveBreaks((liveBreaks) => {
                db.all(`SELECT username, full_name, COUNT(*) AS breaks_taken, COALESCE(SUM(elapsed_min),0) AS minutes_used, COALESCE(SUM(exceeded_min),0) AS minutes_over
                        FROM break_log WHERE day = ? GROUP BY username ORDER BY minutes_used DESC`, [getShiftDate()], (err, breakToday) => {
                    res.json({ ok: true, total: row ? row.c : 0, links: rows || [], breaksLive: liveBreaks || [], breaksToday: breakToday || [] });
                });
            });
        });
    });
});

// --- Supervisor Portal (2026-12-17, Jared-only test first) ---
// A supervisor is a normal agent with is_supervisor=1 (owner toggles it). He
// keeps his own agent portal and additionally sees today's team work and can
// update other agents' weekly schedules. His OWN schedule is locked for him.
// Owner/manager may open the page for testing/oversight. No other manager
// powers are granted: no add/deactivate, no password resets, no link
// delete/edit, no Quality Check, no backup.
function supervisorTimeStr(ms) {
    if (!ms) return '—';
    return new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit' });
}
function getSupervisorToday(agentFilter, cb) {
    const shiftDate = getShiftDate();
    db.all(`SELECT u.username, u.full_name,
            SUM(CASE WHEN l.id IS NOT NULL AND COALESCE(l.is_followup,0)=0 THEN 1 ELSE 0 END) AS links,
            SUM(CASE WHEN COALESCE(l.is_followup,0)=1 THEN 1 ELSE 0 END) AS followups,
            COUNT(l.id) AS total
        FROM users u LEFT JOIN links l ON l.username = u.username AND l.date = ?
        WHERE u.role = 'agent' AND COALESCE(u.active,1) = 1
        GROUP BY u.username ORDER BY total DESC, u.full_name ASC`, [shiftDate], (err, summaryRows) => {
        const summary = summaryRows || [];
        const team = summary.reduce((t, r) => ({ links: t.links + (r.links || 0), followups: t.followups + (r.followups || 0), total: t.total + (r.total || 0) }), { links: 0, followups: 0, total: 0 });
        let where = ` WHERE date = ?`;
        const params = [shiftDate];
        if (agentFilter) { where += ` AND username = ?`; params.push(agentFilter); }
        db.get(`SELECT COUNT(*) AS c FROM links${where}`, params, (cErr, countRow) => {
            db.all(`SELECT id, username, full_name, link, is_followup, submitted_at FROM links${where} ORDER BY id DESC LIMIT 100`, params, (lErr, linkRows) => {
                const links = (linkRows || []).map(r => ({ ...r, timeStr: supervisorTimeStr(r.submitted_at) }));
                cb({ shiftDate, summary, team, links, linksTotal: countRow ? countRow.c : 0 });
            });
        });
    });
}

app.get('/supervisor', blockAgentOnMobile, requireSupervisor, (req, res) => {
    const auth = getAuth(req);
    const selectedWeek = normalizeWeekStartStr(req.query.week || '');
    const curWeek = getWeekStart(new Date());
    db.all(`SELECT username, full_name, mon, tue, wed, thu, fri, sat, sun, COALESCE(is_supervisor,0) AS is_supervisor FROM users WHERE role = 'agent' AND COALESCE(active,1) = 1 ORDER BY full_name`, (err, agents) => {
        const agentList = agents || [];
        const requestedAgent = String(req.query.agent || '').trim();
        const selectedAgent = agentList.some(a => a.username === requestedAgent) ? requestedAgent : '';
        getSupervisorToday(selectedAgent, (today) => {
            db.all(`SELECT username, mon, tue, wed, thu, fri, sat, sun FROM schedules WHERE week_start = ?`, [selectedWeek], (sErr, schedRows) => {
                const weekSchedules = {};
                (schedRows || []).forEach(r => { weekSchedules[r.username] = r; });
                agentList.forEach(a => {
                    if (!weekSchedules[a.username]) {
                        weekSchedules[a.username] = { mon: a.mon, tue: a.tue, wed: a.wed, thu: a.thu, fri: a.fri, sat: a.sat, sun: a.sun };
                    }
                });
                const isAgentActor = auth.role === 'agent';
                res.render('supervisor', {
                    fullName: auth.fullName || auth.user,
                    actorUsername: auth.user,
                    actorRole: auth.role,
                    shiftDate: today.shiftDate,
                    summary: today.summary,
                    team: today.team,
                    links: today.links,
                    linksTotal: today.linksTotal,
                    agents: agentList,
                    selectedAgent,
                    selectedWeek,
                    weekLabel: formatWeekLabel(selectedWeek),
                    isCurrentWeek: selectedWeek === curWeek,
                    isPastWeek: selectedWeek < curWeek,
                    prevWeek: addDaysStr(selectedWeek, -7),
                    nextWeek: addDaysStr(selectedWeek, 7),
                    weekSchedules,
                    backHref: isAgentActor ? `/agent/${auth.user}` : '/manager',
                    backLabel: isAgentActor ? 'Back to Agent Portal' : 'Back to Manager Portal',
                    success: req.query.success || null,
                    error: req.query.error || null
                });
            });
        });
    });
});

// Live refresh for the supervisor page (summary + today's links), polled ~15s.
app.get('/api/supervisor-live', requireSupervisor, (req, res) => {
    const requestedAgent = String(req.query.agent || '').trim();
    const agentFilter = /^[a-z0-9._-]{1,64}$/i.test(requestedAgent) ? requestedAgent : '';
    getSupervisorToday(agentFilter, (today) => {
        res.json({ ok: true, shiftDate: today.shiftDate, summary: today.summary, team: today.team, links: today.links, linksTotal: today.linksTotal });
    });
});

// Save ONE agent's schedule for one week (supervisor version of the manager
// AJAX save). The supervisor may also update his own schedule. A past week's
// schedule is locked here — it cannot be changed from the Supervisor Portal
// (the Manager Portal's own editing is unaffected).
app.post('/api/supervisor/save-agent-schedule', blockAgentOnMobile, requireSupervisor, (req, res) => {
    const auth = getAuth(req);
    const username = (req.body.username || '').trim();
    const rawWeek = (req.body.week || '').trim();
    if (!username || !/^\d{4}-\d{2}-\d{2}$/.test(rawWeek)) {
        return res.status(400).json({ ok: false, error: 'bad input' });
    }
    const weekStart = normalizeWeekStartStr(rawWeek);
    if (weekStart < getWeekStart(new Date())) {
        return res.status(403).json({ ok: false, error: 'Past week schedule cannot be changed.' });
    }
    const validated = validateScheduleDays(req.body);
    if (validated.error) return res.status(400).json({ ok: false, error: validated.error });
    db.get(`SELECT username FROM users WHERE username = ? AND role = 'agent' AND COALESCE(active,1) = 1`, [username], (err, row) => {
        if (err || !row) return res.status(400).json({ ok: false, error: 'unknown agent' });
        const d = validated.days;
        const days = [d.mon, d.tue, d.wed, d.thu, d.fri, d.sat, d.sun];
        db.get(`SELECT mon, tue, wed, thu, fri, sat, sun FROM schedules WHERE username = ? AND week_start = ?`, [username, weekStart], (bErr, before) => {
            db.run(`INSERT OR REPLACE INTO schedules (username, week_start, mon, tue, wed, thu, fri, sat, sun)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [username, weekStart, ...days], (err) => {
                    if (err) return res.status(500).json({ ok: false });
                    logAudit(req, 'schedule.agent_update', 'user', username, { week: weekStart, before: before || null, after: d, source: 'supervisor' });
                    if (weekStart === getWeekStart(new Date())) {
                        db.run(`UPDATE users SET mon = ?, tue = ?, wed = ?, thu = ?, fri = ?, sat = ?, sun = ? WHERE username = ?`,
                            [...days, username], () => res.json({ ok: true }));
                    } else {
                        res.json({ ok: true });
                    }
                });
        });
    });
});

// Save ALL active agents' schedules for one week in one click (supervisor
// "Save All Schedules"). Body (JSON): week, schedules { username: {mon..sun} }.
// Every agent/cell is validated before anything is written: one invalid cell
// (or an unknown/inactive/missing agent) saves NOTHING. Writes run in a single
// transaction, including agents with no existing row that week (inserted with
// the displayed values). Past weeks are locked, same as the per-agent save.
// Audit: one schedule.agent_update per agent whose row actually changed
// (source 'supervisor', saveAll: true); unchanged agents are not re-audited.
app.post('/api/supervisor/save-all-schedules', blockAgentOnMobile, requireSupervisor, (req, res) => {
    const rawWeek = String((req.body && req.body.week) || '').trim();
    const schedules = (req.body && req.body.schedules) || null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawWeek) || !schedules || typeof schedules !== 'object' || Array.isArray(schedules)) {
        return res.status(400).json({ ok: false, error: 'bad input' });
    }
    const weekStart = normalizeWeekStartStr(rawWeek);
    if (weekStart < getWeekStart(new Date())) {
        return res.status(403).json({ ok: false, error: 'Past week schedule cannot be changed.' });
    }
    db.all(`SELECT username, full_name FROM users WHERE role = 'agent' AND COALESCE(active,1) = 1 ORDER BY full_name`, (err, agentRows) => {
        if (err) return res.status(500).json({ ok: false, error: 'Save failed. Please try again.' });
        const agents = agentRows || [];
        const active = new Map(agents.map(a => [a.username, a]));
        for (const un of Object.keys(schedules)) {
            if (!active.has(un)) {
                return res.status(400).json({ ok: false, error: `Unknown or inactive agent: ${un}. Nothing was saved.` });
            }
        }
        const dayLabels = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };
        const normalizedByUser = {};
        for (const a of agents) {
            if (!schedules[a.username] || typeof schedules[a.username] !== 'object') {
                return res.status(400).json({ ok: false, error: `Missing schedule for ${a.full_name}. Nothing was saved.` });
            }
            const validated = validateScheduleDays(schedules[a.username]);
            if (validated.error) {
                const dayKey = Object.keys(dayLabels).find(d => validated.error.includes(`for ${d}:`));
                const where = dayKey ? `${a.full_name} (${dayLabels[dayKey]})` : a.full_name;
                return res.status(400).json({ ok: false, error: `${where}: ${validated.error} Nothing was saved.` });
            }
            normalizedByUser[a.username] = validated.days;
        }
        db.all(`SELECT username, mon, tue, wed, thu, fri, sat, sun FROM schedules WHERE week_start = ?`, [weekStart], (bErr, beforeRows) => {
            if (bErr) return res.status(500).json({ ok: false, error: 'Save failed. Please try again.' });
            const beforeByUser = {};
            (beforeRows || []).forEach(r => { beforeByUser[r.username] = r; });
            const isCurrentWeek = weekStart === getWeekStart(new Date());
            const changed = [];
            db.run('BEGIN IMMEDIATE', (beginErr) => {
                if (beginErr) return res.status(500).json({ ok: false, error: 'Save failed. Please try again.' });
                const rollback = () => db.run('ROLLBACK', () =>
                    res.status(500).json({ ok: false, error: 'Save failed. Please try again.' }));
                let i = 0;
                const next = () => {
                    if (i >= agents.length) {
                        return db.run('COMMIT', (commitErr) => {
                            if (commitErr) return rollback();
                            changed.forEach(c => logAudit(req, 'schedule.agent_update', 'user', c.username,
                                { week: weekStart, before: c.before, after: c.after, source: 'supervisor', saveAll: true }));
                            res.json({ ok: true, saved: agents.length, changed: changed.length });
                        });
                    }
                    const a = agents[i++];
                    const d = normalizedByUser[a.username];
                    const days = [d.mon, d.tue, d.wed, d.thu, d.fri, d.sat, d.sun];
                    const before = beforeByUser[a.username] || null;
                    const beforeDays = before ? [before.mon, before.tue, before.wed, before.thu, before.fri, before.sat, before.sun] : null;
                    if (!beforeDays || beforeDays.some((v, idx) => v !== days[idx])) {
                        changed.push({ username: a.username, before: before || null, after: d });
                    }
                    db.run(`INSERT OR REPLACE INTO schedules (username, week_start, mon, tue, wed, thu, fri, sat, sun)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [a.username, weekStart, ...days], (err) => {
                            if (err) return rollback();
                            if (isCurrentWeek) {
                                db.run(`UPDATE users SET mon = ?, tue = ?, wed = ?, thu = ?, fri = ?, sat = ?, sun = ? WHERE username = ?`,
                                    [...days, a.username], (uErr) => uErr ? rollback() : next());
                            } else {
                                next();
                            }
                        });
                };
                next();
            });
        });
    });
});

// Add the next schedule week from the supervisor page (same copy-forward
// behaviour as the manager page, audit-logged with source 'supervisor').
app.post('/supervisor/add-week', blockAgentOnMobile, requireSupervisor, (req, res) => {
    const curWeek = getWeekStart(new Date());
    db.get(`SELECT MAX(week_start) AS m FROM schedules`, (err, row) => {
        const latest = (row && row.m && row.m >= curWeek) ? row.m : curWeek;
        const next = addDaysStr(latest, 7);
        db.all(`SELECT username, mon, tue, wed, thu, fri, sat, sun FROM schedules WHERE week_start = ?`, [latest], (sErr, schedRows) => {
            db.all(`SELECT username, mon, tue, wed, thu, fri, sat, sun FROM users WHERE role = 'agent' AND COALESCE(active,1) = 1`, (aErr, agents) => {
                const map = {};
                (schedRows || []).forEach(r => { map[r.username] = r; });
                const list = agents || [];
                if (list.length === 0) return res.redirect('/supervisor?week=' + next);
                let pending = list.length;
                list.forEach(a => {
                    const src = map[a.username] || a;
                    db.run(`INSERT OR IGNORE INTO schedules (username, week_start, mon, tue, wed, thu, fri, sat, sun)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [a.username, next, src.mon, src.tue, src.wed, src.thu, src.fri, src.sat, src.sun], () => {
                            if (--pending === 0) {
                                logAudit(req, 'schedule.add_week', 'schedule', next, { from: latest, to: next, agents: list.length, source: 'supervisor' });
                                res.redirect('/supervisor?week=' + next + '&success=' + encodeURIComponent('New week added: ' + formatWeekLabel(next) + ' (copied from previous week).'));
                            }
                        });
                });
            });
        });
    });
});

// Owner-only: switch an agent's supervisor access on/off. The manager cannot
// see or use this — only the owner decides who gets supervisor access.
app.post('/toggle-supervisor', requireOwner, (req, res) => {
    const username = (req.body.username || '').trim();
    db.get(`SELECT username, full_name, COALESCE(is_supervisor,0) AS is_supervisor FROM users WHERE username = ? AND role = 'agent' AND COALESCE(active,1) = 1`, [username], (err, row) => {
        if (err || !row) return res.redirect('/manager?error=' + encodeURIComponent('Agent not found.'));
        const enabled = row.is_supervisor === 1 ? 0 : 1;
        db.run(`UPDATE users SET is_supervisor = ? WHERE username = ?`, [enabled, username], (uErr) => {
            if (uErr) return res.redirect('/manager?error=' + encodeURIComponent('Failed to update supervisor access.'));
            logAudit(req, 'supervisor.toggle', 'user', username, { enabled: enabled === 1 });
            res.redirect('/manager?success=' + encodeURIComponent(`Supervisor access ${enabled ? 'enabled' : 'disabled'} for ${row.full_name}.`));
        });
    });
});

app.post('/update-agent-schedule', requireManager, (req, res) => {
    const username = (req.body.username || '').trim();
    const validated = validateScheduleDays(req.body);
    if (!username || validated.error) {
        return res.redirect('/manager?error=' + encodeURIComponent(validated.error || 'No agent specified.'));
    }
    const d = validated.days;
    db.get(`SELECT username FROM users WHERE username = ? AND role = 'agent' AND COALESCE(active,1) = 1`, [username], (err, row) => {
        if (err || !row) return res.redirect('/manager?error=' + encodeURIComponent('Agent not found.'));
        db.run(`UPDATE users SET mon = ?, tue = ?, wed = ?, thu = ?, fri = ?, sat = ?, sun = ? WHERE username = ?`,
            [d.mon, d.tue, d.wed, d.thu, d.fri, d.sat, d.sun, username], (err) => {
                if (err) return res.redirect('/manager?error=' + encodeURIComponent('Failed to update schedule!'));
                logAudit(req, 'schedule.agent_update', 'user', username, { days: d, source: 'legacy' });
                res.redirect('/manager?success=' + encodeURIComponent(`Schedule successfully updated for ${username}!`));
            });
    });
});

// Save ALL agents' schedules for one week in a single submit (one form -> one
// save). Body: week_start ('YYYY-MM-DD', Monday) and sched[username][mon..sun].
// When the saved week is the current week, users.mon..sun is refreshed too so
// the legacy fallback stays in sync.
app.post('/update-week-schedule', requireManager, (req, res) => {
    const rawWeek = (req.body.week_start || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawWeek)) {
        return res.redirect('/manager?error=' + encodeURIComponent('Invalid week selected.'));
    }
    const weekStart = normalizeWeekStartStr(rawWeek);
    const sched = req.body.sched || {};
    db.all(`SELECT username FROM users WHERE role = 'agent' AND COALESCE(active,1) = 1`, (err, agentRows) => {
        const valid = new Set((agentRows || []).map(r => r.username));
        const usernames = Object.keys(sched).filter(u => valid.has(u));
        if (usernames.length === 0) {
            return res.redirect('/manager?week=' + weekStart);
        }
        const normalizedByUser = {};
        for (const un of usernames) {
            const validated = validateScheduleDays(sched[un] || {});
            if (validated.error) {
                return res.redirect('/manager?week=' + weekStart + '&error=' + encodeURIComponent(`${un}: ${validated.error}`));
            }
            normalizedByUser[un] = validated.days;
        }
        const isCurrentWeek = weekStart === getWeekStart(new Date());
        let pending = usernames.length;
        let failed = false;
        const finishOne = () => {
            if (--pending === 0) {
                if (!failed) logAudit(req, 'schedule.week_update', 'schedule', weekStart, { week: weekStart, agents: usernames });
                const qs = '/manager?week=' + weekStart + (failed
                    ? '&error=' + encodeURIComponent('Some schedules failed to save.')
                    : '&success=' + encodeURIComponent('Schedules saved for week of ' + formatWeekLabel(weekStart) + '!'));
                res.redirect(qs);
            }
        };
        usernames.forEach((un) => {
            const d = normalizedByUser[un];
            const days = [d.mon, d.tue, d.wed, d.thu, d.fri, d.sat, d.sun];
            db.run(`INSERT OR REPLACE INTO schedules (username, week_start, mon, tue, wed, thu, fri, sat, sun)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [un, weekStart, ...days], (err) => {
                    if (err) { failed = true; return finishOne(); }
                    if (isCurrentWeek) {
                        db.run(`UPDATE users SET mon = ?, tue = ?, wed = ?, thu = ?, fri = ?, sat = ?, sun = ? WHERE username = ?`,
                            [...days, un], () => finishOne());
                    } else {
                        finishOne();
                    }
                });
        });
    });
});

// Save ONE agent's schedule for one week via AJAX (no page reload) — for quick
// single-agent changes like shift swaps. Body (JSON): username, week, mon..sun.
app.post('/api/save-agent-schedule', requireManager, (req, res) => {
    const username = (req.body.username || '').trim();
    const rawWeek = (req.body.week || '').trim();
    if (!username || !/^\d{4}-\d{2}-\d{2}$/.test(rawWeek)) {
        return res.status(400).json({ ok: false, error: 'bad input' });
    }
    const weekStart = normalizeWeekStartStr(rawWeek);
    const validated = validateScheduleDays(req.body);
    if (validated.error) return res.status(400).json({ ok: false, error: validated.error });
    db.get(`SELECT username FROM users WHERE username = ? AND role = 'agent' AND COALESCE(active,1) = 1`, [username], (err, row) => {
        if (err || !row) return res.status(400).json({ ok: false, error: 'unknown agent' });
        const d = validated.days;
        const days = [d.mon, d.tue, d.wed, d.thu, d.fri, d.sat, d.sun];
        db.get(`SELECT mon, tue, wed, thu, fri, sat, sun FROM schedules WHERE username = ? AND week_start = ?`, [username, weekStart], (err, before) => {
            db.run(`INSERT OR REPLACE INTO schedules (username, week_start, mon, tue, wed, thu, fri, sat, sun)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [username, weekStart, ...days], (err) => {
                    if (err) return res.status(500).json({ ok: false });
                    logAudit(req, 'schedule.agent_update', 'user', username, { week: weekStart, before: before || null, after: d });
                    if (weekStart === getWeekStart(new Date())) {
                        db.run(`UPDATE users SET mon = ?, tue = ?, wed = ?, thu = ?, fri = ?, sat = ?, sun = ? WHERE username = ?`,
                            [...days, username], () => res.json({ ok: true }));
                    } else {
                        res.json({ ok: true });
                    }
                });
        });
    });
});

// Create the next schedule week (after the latest existing week), pre-filled as
// a copy of the latest week so the manager edits rather than retypes. No limit
// on how many future weeks can be added.
app.post('/add-schedule-week', requireManager, (req, res) => {
    const curWeek = getWeekStart(new Date());
    db.get(`SELECT MAX(week_start) AS m FROM schedules`, (err, row) => {
        const latest = (row && row.m && row.m >= curWeek) ? row.m : curWeek;
        const next = addDaysStr(latest, 7);
        db.all(`SELECT username, mon, tue, wed, thu, fri, sat, sun FROM schedules WHERE week_start = ?`, [latest], (err, schedRows) => {
            db.all(`SELECT username, mon, tue, wed, thu, fri, sat, sun FROM users WHERE role = 'agent' AND COALESCE(active,1) = 1`, (err, agents) => {
                const map = {};
                (schedRows || []).forEach(r => { map[r.username] = r; });
                const list = agents || [];
                if (list.length === 0) return res.redirect('/manager?week=' + next);
                let pending = list.length;
                list.forEach(a => {
                    const src = map[a.username] || a;
                    db.run(`INSERT OR IGNORE INTO schedules (username, week_start, mon, tue, wed, thu, fri, sat, sun)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [a.username, next, src.mon, src.tue, src.wed, src.thu, src.fri, src.sat, src.sun], () => {
                            if (--pending === 0) {
                                logAudit(req, 'schedule.add_week', 'schedule', next, { from: latest, to: next, agents: list.length });
                                res.redirect('/manager?week=' + next + '&success=' + encodeURIComponent('New week added: ' + formatWeekLabel(next) + ' (copied from previous week).'));
                            }
                        });
                });
            });
        });
    });
});

app.post('/update-schedule-range', requireManager, (req, res) => {
    logAudit(req, 'schedule.range_deprecated', 'schedule', null, {});
    res.redirect('/manager?success=' + encodeURIComponent('Schedule label is automatic now — it always shows the current week.'));
});


const PORT = process.env.PORT || 3000;

// --- Add New Agent (manager only) ---
// New agents are stored in the SQLite users table (not in-memory) so they
// survive restarts/redeploys. The /manager schedule page and /login route
// already read from this table, so new agents appear automatically.

let emailColumnEnsured = false;
function ensureEmailColumn(cb) {
    if (emailColumnEnsured) return cb();
    db.run(`ALTER TABLE users ADD COLUMN email TEXT`, () => {
        // ignore error when the column already exists
        emailColumnEnsured = true;
        cb();
    });
}

function buildUniqueUsername(base, attempt, cb, onError) {
    const candidate = attempt === 0 ? base : base + attempt;
    db.get(`SELECT id FROM users WHERE username = ?`, [candidate], (err, row) => {
        if (err) return onError(err);
        if (row) return buildUniqueUsername(base, attempt + 1, cb, onError);
        cb(candidate);
    });
}

app.post('/add-agent', requireManager, (req, res) => {

    const name = (req.body.name || '').trim();
    const email = (req.body.email || '').trim().toLowerCase();
    const password = req.body.password || '';

    if (!name || !email || !password) {
        return res.redirect('/manager?error=' + encodeURIComponent('Please fill in name, email and password.'));
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.redirect('/manager?error=' + encodeURIComponent('Please enter a valid email address.'));
    }
    if (password.length < 8) {
        return res.redirect('/manager?error=' + encodeURIComponent('Password must be at least 8 characters long.'));
    }

    ensureEmailColumn(() => {
        db.get(`SELECT id, username, active FROM users WHERE email = ?`, [email], (err, existing) => {
            if (existing) {
                return res.redirect('/manager?error=' + encodeURIComponent(existing.active === 0 ? 'This email belongs to an inactive account. Reactivate it instead.' : 'This email is already registered to another agent.'));
            }

            let base = email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '');
            if (!base) base = 'agent';
            if (base.length > 20) base = base.slice(0, 20);

            buildUniqueUsername(base, 0, (username) => {
            const hash = bcrypt.hashSync(password, 10);
            db.run(`INSERT INTO users (username, password, full_name, email, role, mon, tue, wed, thu, fri, sat, sun)
                    VALUES (?, ?, ?, ?, 'agent', 'OFF', 'OFF', 'OFF', 'OFF', 'OFF', 'OFF', 'OFF')`,
                [username, hash, name, email],
                (err) => {
                    if (err) {
                        return res.redirect('/manager?error=' + encodeURIComponent('Could not add agent. Please try again.'));
                    }
                    db.run(`INSERT OR IGNORE INTO schedules (username, week_start, mon, tue, wed, thu, fri, sat, sun)
                            VALUES (?, ?, 'OFF', 'OFF', 'OFF', 'OFF', 'OFF', 'OFF', 'OFF')`,
                        [username, getWeekStart(new Date())], () => {
                            logAudit(req, 'user.create', 'user', username, { role: 'agent', email });
                            res.redirect('/manager?success=' + encodeURIComponent(`Agent "${name}" added! Login username: ${username}`));
                        });
                });
        }, () => {
            res.redirect('/manager?error=' + encodeURIComponent('Could not add agent. Please try again.'));
        });
        });
    });
});

// --- Add Manager (owner only) ---
// Managers get their own login with day-to-day powers (schedules, agents,
// password resets) but cannot touch the Owner account or create managers.
app.post('/add-manager', requireOwner, (req, res) => {
    const name = (req.body.name || '').trim();
    const email = (req.body.email || '').trim().toLowerCase();
    const password = req.body.password || '';

    if (!name || !email || !password) {
        return res.redirect('/manager?error=' + encodeURIComponent('Please fill in name, email and password.'));
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.redirect('/manager?error=' + encodeURIComponent('Please enter a valid email address.'));
    }
    if (password.length < 8) {
        return res.redirect('/manager?error=' + encodeURIComponent('Password must be at least 8 characters long.'));
    }

    ensureEmailColumn(() => {
        db.get(`SELECT id, username, active FROM users WHERE email = ?`, [email], (err, existing) => {
            if (existing) {
                return res.redirect('/manager?error=' + encodeURIComponent(existing.active === 0 ? 'This email belongs to an inactive account. Reactivate it instead.' : 'This email is already registered.'));
            }

            let base = email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '');
            if (!base) base = 'manager';
            if (base.length > 20) base = base.slice(0, 20);

            buildUniqueUsername(base, 0, (username) => {
                const hash = bcrypt.hashSync(password, 10);
                db.run(`INSERT INTO users (username, password, full_name, email, role) VALUES (?, ?, ?, ?, 'manager')`,
                    [username, hash, name, email],
                    (err) => {
                        if (err) {
                            return res.redirect('/manager?error=' + encodeURIComponent('Could not add manager. Please try again.'));
                        }
                        logAudit(req, 'user.create', 'user', username, { role: 'manager', email });
                        res.redirect('/manager?success=' + encodeURIComponent(`Manager "${name}" added! Login username: ${username}`));
                    });
            }, () => {
                res.redirect('/manager?error=' + encodeURIComponent('Could not add manager. Please try again.'));
            });
        });
    });
});

// --- Delete Manager (owner only) ---
app.post('/delete-manager', requireOwner, (req, res) => {
    const { user: loggedUser } = getAuth(req);
    const username = (req.body.username || '').trim();

    if (!username) {
        return res.redirect('/manager?error=' + encodeURIComponent('No manager specified.'));
    }
    if (username === loggedUser) {
        return res.redirect('/manager?error=' + encodeURIComponent('You cannot deactivate your own account.'));
    }

    db.get(`SELECT * FROM users WHERE username = ?`, [username], (err, target) => {
        if (err || !target || target.role !== 'manager' || target.active === 0) {
            return res.redirect('/manager?error=' + encodeURIComponent('Manager not found.'));
        }
        db.run(`UPDATE users SET active = 0, deleted_at = ?, deleted_by = ?, session_version = COALESCE(session_version,0) + 1 WHERE username = ?`, [Date.now(), loggedUser, username], (err) => {
            if (err) {
                return res.redirect('/manager?error=' + encodeURIComponent('Could not deactivate manager.'));
            }
            db.run(`DELETE FROM meta WHERE key = ?`, [`recovery_code_${username}`], () => {
                logAudit(req, 'user.deactivate', 'user', username, { role: 'manager' });
                res.redirect('/manager?success=' + encodeURIComponent(`Manager "${target.full_name}" (${username}) deactivated. History preserved.`));
            });
        });
    });
});

// --- Generate Recovery Code (any logged-in user; per-user code) ---
// Shown on the user's own dashboard. If they ever forget their password,
// this code unlocks the "Forgot password?" page — no email needed.
app.post('/generate-recovery-code', requireLogin, blockAgentOnMobile, (req, res) => {
    const { user: loggedUser, role: loggedRole } = getAuth(req);
    const back = loggedRole === 'agent' ? `/agent/${loggedUser}` : '/manager';
    const code = generateRecoveryCode();
    db.run(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`, [`recovery_code_${loggedUser}`, hashRecoveryCode(code)], (err) => {
        if (err) {
            return res.redirect(back + '?error=' + encodeURIComponent('Could not generate recovery code.'));
        }
        logAudit(req, 'recovery.generate', 'user', loggedUser, {});
        res.cookie('recovery_once', code, { ...AUTH_COOKIE_OPTS, maxAge: 5 * 60 * 1000 });
        res.redirect(back + '?success=' + encodeURIComponent('New recovery code generated! Copy it now — it is shown only once.'));
    });
});

// --- Reset Manager Password (owner only) ---
// For when a manager forgets their password: the owner sets a new one and
// shares it privately. The Owner account itself cannot be reset this way.
app.post('/reset-manager-password', requireOwner, (req, res) => {
    const username = (req.body.username || '').trim();
    const newPassword = req.body.new_password || '';

    if (!username || !newPassword) {
        return res.redirect('/manager?error=' + encodeURIComponent('Username and new password are required.'));
    }
    if (newPassword.length < 8) {
        return res.redirect('/manager?error=' + encodeURIComponent('Password must be at least 8 characters long.'));
    }

    db.get(`SELECT * FROM users WHERE username = ?`, [username], (err, target) => {
        if (err || !target || target.role !== 'manager' || target.active === 0) {
            return res.redirect('/manager?error=' + encodeURIComponent('Manager not found.'));
        }
        db.run(`UPDATE users SET password = ?, session_version = COALESCE(session_version, 0) + 1 WHERE username = ?`, [bcrypt.hashSync(newPassword, 10), username], (err) => {
            if (err) {
                return res.redirect('/manager?error=' + encodeURIComponent('Could not reset password.'));
            }
            logAudit(req, 'user.password_reset', 'user', username, { role: 'manager' });
            res.redirect('/manager?success=' + encodeURIComponent(`Password reset for manager "${target.full_name}". Share the new password with them privately.`));
        });
    });
});

// --- Forgot Password (public; per-user recovery code) ---
app.get('/forgot-password', (req, res) => {
    res.render('forgot-password', { error: null });
});

app.post('/forgot-password', (req, res) => {
    const username = (req.body.username || '').trim();
    const code = (req.body.code || '').trim().toUpperCase();
    const newPassword = req.body.new_password || '';
    const confirmPassword = req.body.confirm_password || '';

    const fail = (msg) => res.render('forgot-password', { error: msg });
    const key = attemptKey(req, username);
    if (isRateLimited(key)) return res.status(429).render('forgot-password', { error: 'Too many attempts. Please try again later.' });
    const failCounted = (msg) => { recordAttempt(key); return fail(msg); };

    if (!username || !code || !newPassword || !confirmPassword) {
        return fail('Please fill in all fields.');
    }
    if (newPassword.length < 8) {
        return fail('New password must be at least 8 characters long.');
    }
    if (newPassword !== confirmPassword) {
        return fail('New passwords do not match.');
    }

    db.get(`SELECT * FROM users WHERE username = ?`, [username], (err, user) => {
        if (err || !user || user.active === 0) {
            return failCounted('Invalid username or recovery code.');
        }
        db.get(`SELECT value FROM meta WHERE key = ?`, [`recovery_code_${username}`], (err, rcRow) => {
            if (rcRow && recoveryCodeMatches(rcRow.value, code)) {
                return doReset();
            }
            if (user.role !== 'owner') {
                return failCounted('Invalid username or recovery code.');
            }
            db.get(`SELECT value FROM meta WHERE key = 'recovery_code'`, (err, legacyRow) => {
                if (err || !legacyRow || !recoveryCodeMatches(legacyRow.value, code)) {
                    return failCounted('Invalid username or recovery code.');
                }
                doReset();
            });
        });

        function doReset() {
            db.run(`UPDATE users SET password = ?, session_version = COALESCE(session_version, 0) + 1 WHERE username = ?`, [bcrypt.hashSync(newPassword, 10), username], (err) => {
                if (err) {
                    return fail('Could not reset password. Please try again.');
                }
                clearAttempts(key);
                logAudit(req, 'recovery.reset', 'user', username, {});
                db.run(`DELETE FROM meta WHERE key IN (?, 'recovery_code')`, [`recovery_code_${username}`], () => {
                    res.redirect('/login');
                });
            });
        }
    });
});

// --- Delete Agent (manager or owner) ---
// The agent's login and schedule are removed immediately. Their previously
// submitted links are kept as historical records.
app.post('/delete-agent', requireManager, (req, res) => {

    const username = (req.body.username || '').trim();
    if (!username) {
        return res.redirect('/manager?error=' + encodeURIComponent('No agent specified.'));
    }

    db.get(`SELECT * FROM users WHERE username = ?`, [username], (err, target) => {
        if (err || !target) {
            return res.redirect('/manager?error=' + encodeURIComponent('Agent not found.'));
        }
        if (target.role !== 'agent' || target.active === 0) {
            return res.redirect('/manager?error=' + encodeURIComponent('Only active agent accounts can be deactivated here.'));
        }
        const { user: actor } = getAuth(req);
        db.run(`UPDATE users SET active = 0, deleted_at = ?, deleted_by = ?, session_version = COALESCE(session_version,0) + 1 WHERE username = ?`, [Date.now(), actor, username], (err) => {
            if (err) {
                return res.redirect('/manager?error=' + encodeURIComponent('Could not deactivate agent.'));
            }
            db.run(`DELETE FROM meta WHERE key = ?`, [`recovery_code_${username}`], () => {
                logAudit(req, 'user.deactivate', 'user', username, { role: 'agent' });
                res.redirect('/manager?success=' + encodeURIComponent(`Agent "${target.full_name}" (${username}) deactivated. History preserved.`));
            });
        });
    });
});

// --- Reactivate Agent (manager or owner) ---
app.post('/reactivate-agent', requireManager, (req, res) => {
    const username = (req.body.username || '').trim();
    if (!username) return res.redirect('/manager?error=' + encodeURIComponent('No agent specified.'));
    db.get(`SELECT * FROM users WHERE username = ?`, [username], (err, target) => {
        if (err || !target || target.role !== 'agent' || target.active !== 0) {
            return res.redirect('/manager?error=' + encodeURIComponent('Inactive agent not found.'));
        }
        db.run(`UPDATE users SET active = 1, deleted_at = NULL, deleted_by = NULL, session_version = COALESCE(session_version,0) + 1 WHERE username = ?`, [username], (err) => {
            if (err) return res.redirect('/manager?error=' + encodeURIComponent('Could not reactivate agent.'));
            logAudit(req, 'user.reactivate', 'user', username, { role: 'agent' });
            res.redirect('/manager?success=' + encodeURIComponent(`Agent "${target.full_name}" (${username}) reactivated.`));
        });
    });
});

// --- Reactivate Manager (owner only) ---
app.post('/reactivate-manager', requireOwner, (req, res) => {
    const username = (req.body.username || '').trim();
    if (!username) return res.redirect('/manager?error=' + encodeURIComponent('No manager specified.'));
    db.get(`SELECT * FROM users WHERE username = ?`, [username], (err, target) => {
        if (err || !target || target.role !== 'manager' || target.active !== 0) {
            return res.redirect('/manager?error=' + encodeURIComponent('Inactive manager not found.'));
        }
        db.run(`UPDATE users SET active = 1, deleted_at = NULL, deleted_by = NULL, session_version = COALESCE(session_version,0) + 1 WHERE username = ?`, [username], (err) => {
            if (err) return res.redirect('/manager?error=' + encodeURIComponent('Could not reactivate manager.'));
            logAudit(req, 'user.reactivate', 'user', username, { role: 'manager' });
            res.redirect('/manager?success=' + encodeURIComponent(`Manager "${target.full_name}" (${username}) reactivated.`));
        });
    });
});

// --- Reset Agent Password (manager or owner) ---
// For when an agent forgets their password: the manager sets a new one and
// shares it with the agent (e.g. via WhatsApp/Slack).
app.post('/reset-agent-password', requireManager, (req, res) => {

    const username = (req.body.username || '').trim();
    const newPassword = req.body.new_password || '';

    if (!username || !newPassword) {
        return res.redirect('/manager?error=' + encodeURIComponent('Username and new password are required.'));
    }
    if (newPassword.length < 8) {
        return res.redirect('/manager?error=' + encodeURIComponent('Password must be at least 8 characters long.'));
    }

    db.get(`SELECT * FROM users WHERE username = ?`, [username], (err, target) => {
        if (err || !target) {
            return res.redirect('/manager?error=' + encodeURIComponent('Agent not found.'));
        }
        if (target.role !== 'agent' || target.active === 0) {
            return res.redirect('/manager?error=' + encodeURIComponent('Only active agent passwords can be reset here.'));
        }
        db.run(`UPDATE users SET password = ?, session_version = COALESCE(session_version, 0) + 1 WHERE username = ?`, [bcrypt.hashSync(newPassword, 10), username], (err) => {
            if (err) {
                return res.redirect('/manager?error=' + encodeURIComponent('Could not reset password.'));
            }
            logAudit(req, 'user.password_reset', 'user', username, { role: 'agent' });
            res.redirect('/manager?success=' + encodeURIComponent(`Password reset for "${target.full_name}". Share the new password with them.`));
        });
    });
});

// --- Change Password (self-service, any logged-in user) ---
app.post('/change-password', requireLogin, blockAgentOnMobile, (req, res) => {
    const { user: loggedUser, role: loggedRole } = getAuth(req);
    const back = loggedRole === 'agent' ? `/agent/${loggedUser}` : '/manager';

    const currentPassword = req.body.current_password || '';
    const newPassword = req.body.new_password || '';
    const confirmPassword = req.body.confirm_password || '';

    if (!currentPassword || !newPassword || !confirmPassword) {
        return res.redirect(back + '?error=' + encodeURIComponent('Please fill in all password fields.'));
    }
    if (newPassword.length < 8) {
        return res.redirect(back + '?error=' + encodeURIComponent('New password must be at least 8 characters long.'));
    }
    if (newPassword !== confirmPassword) {
        return res.redirect(back + '?error=' + encodeURIComponent('New passwords do not match.'));
    }

    db.get(`SELECT * FROM users WHERE username = ?`, [loggedUser], (err, user) => {
        if (err || !user) {
            return res.redirect('/login');
        }
        const stored = user.password || '';
        const isHash = /^\$2[aby]\$/.test(stored);
        const ok = isHash ? bcrypt.compareSync(currentPassword, stored) : currentPassword === stored;
        if (!ok) {
            return res.redirect(back + '?error=' + encodeURIComponent('Current password is incorrect.'));
        }
        db.run(`UPDATE users SET password = ?, session_version = COALESCE(session_version, 0) + 1 WHERE username = ?`, [bcrypt.hashSync(newPassword, 10), loggedUser], (err) => {
            if (err) {
                return res.redirect(back + '?error=' + encodeURIComponent('Could not change password.'));
            }
            logAudit(req, 'user.password_change', 'user', loggedUser, {});
            setAuthCookies(res, { username: user.username, role: user.role, session_version: (user.session_version || 0) + 1 });
            res.redirect(back + '?success=' + encodeURIComponent('Password changed successfully.'));
        });
    });
});

app.listen(process.env.PORT || 3000, "0.0.0.0", () => {
  console.log("Server is running smoothly on port " + (process.env.PORT || 3000));
});
