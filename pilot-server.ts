
// pilot-server.ts
// Minimaler MVP-Server für den „Wartelisten-Pilot“
// Stack: Node + Express + better-sqlite3 + Postmark (optional) | TS

import express from 'express';
import bodyParser from 'body-parser';
import Database from 'better-sqlite3';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';

// ----- Env & Defaults -----
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const DB_FILE = process.env.PILOT_SQLITE_PATH || path.join(process.cwd(), 'data', 'pilot.db');
const PILOT_PUBLIC_BASEURL = process.env.PILOT_PUBLIC_BASEURL || 'http://localhost:3000';
const PILOT_EMAIL_MODE = process.env.PILOT_EMAIL_MODE || 'log'; // 'log' | 'smtp'
const POSTMARK_SERVER_TOKEN = process.env.POSTMARK_SERVER_TOKEN || '';
const PILOT_SENDER_EMAIL = process.env.PILOT_SENDER_EMAIL || 'alerts@example.de';
const PILOT_REPLY_TO = process.env.PILOT_REPLY_TO || '';
const PILOT_FEATURE_MATCH_PLZ = (process.env.PILOT_FEATURE_MATCH_PLZ || 'false').toLowerCase() === 'true';
const PILOT_MAX_RECIPIENTS_PER_SLOT = parseInt(process.env.PILOT_MAX_RECIPIENTS_PER_SLOT || '25', 10);
const PILOT_UNSUB_SECRET = process.env.PILOT_UNSUB_SECRET || 'dev-secret-do-not-use-in-prod';

// ----- Setup DB -----
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new Database(DB_FILE);
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS practices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  specialties_json TEXT NOT NULL,
  email_from TEXT,
  reply_to TEXT
);

CREATE TABLE IF NOT EXISTS waitlist_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  practice_id TEXT NOT NULL,
  specialty TEXT NOT NULL,
  email TEXT NOT NULL,
  name TEXT,
  zip TEXT,
  timeslot_pref TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (practice_id) REFERENCES practices(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_waitlist_unique ON waitlist_entries (practice_id, specialty, email);

CREATE TABLE IF NOT EXISTS released_slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  practice_id TEXT NOT NULL,
  specialty TEXT NOT NULL,
  time_str TEXT NOT NULL,
  booking_url TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (practice_id) REFERENCES practices(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slot_id INTEGER NOT NULL,
  entry_id INTEGER NOT NULL,
  sent_at TEXT,
  status TEXT NOT NULL,
  FOREIGN KEY (slot_id) REFERENCES released_slots(id) ON DELETE CASCADE,
  FOREIGN KEY (entry_id) REFERENCES waitlist_entries(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS unsubscribes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  practice_id TEXT NOT NULL,
  email TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_unsub ON unsubscribes (practice_id, email);

CREATE INDEX IF NOT EXISTS idx_waitlist_lookup ON waitlist_entries (practice_id, specialty, zip);
CREATE INDEX IF NOT EXISTS idx_slots_lookup ON released_slots (practice_id, specialty, created_at);
CREATE INDEX IF NOT EXISTS idx_notifications_slot ON notifications (slot_id);
`);

// Seed Demo-Practice, falls leer
const seedPractice = db.prepare('SELECT COUNT(*) as c FROM practices').get() as { c: number };
if (seedPractice.c === 0) {
  db.prepare(`INSERT INTO practices (id, name, specialties_json, email_from, reply_to)
              VALUES (@id, @name, @specialties_json, @email_from, @reply_to)`).run({
    id: 'praxis_demo_001',
    name: 'Praxis am Kottbusser Tor',
    specialties_json: JSON.stringify(['Dermatologie', 'Orthopädie', 'Allgemeinmedizin']),
    email_from: PILOT_SENDER_EMAIL,
    reply_to: PILOT_REPLY_TO,
  });
}

// ----- Mail Helper -----
async function sendOrLogMail(to: string, subject: string, html: string, text: string) {
  if (PILOT_EMAIL_MODE === 'log' || !POSTMARK_SERVER_TOKEN) {
    console.log(`pilot.email LOG to ${to} | subject="${subject}"`);
    return { status: 'logged' as const };
  }
  // Lazy import Postmark client
  const { ServerClient } = await import('postmark');
  const client = new ServerClient(POSTMARK_SERVER_TOKEN);
  try {
    await client.sendEmail({
      From: PILOT_SENDER_EMAIL,
      To: to,
      ReplyTo: PILOT_REPLY_TO || undefined,
      Subject: subject,
      HtmlBody: html,
      TextBody: text,
      MessageStream: 'outbound',
    });
    return { status: 'sent' as const };
  } catch (e) {
    console.error('postmark error', e);
    return { status: 'failed' as const };
  }
}

// ----- Templating -----
function unsubToken(practice_id: string, email: string) {
  const h = crypto.createHmac('sha256', PILOT_UNSUB_SECRET)
                  .update(`${practice_id}|${email}`)
                  .digest('hex');
  return Buffer.from(`${practice_id}|${email}|${h}`).toString('base64url');
}
function verifyUnsubToken(token: string) {
  try {
    const raw = Buffer.from(token, 'base64url').toString('utf8');
    const [practice_id, email, hmac] = raw.split('|');
    const expected = crypto.createHmac('sha256', PILOT_UNSUB_SECRET)
                           .update(`${practice_id}|${email}`)
                           .digest('hex');
    return expected === hmac ? { practice_id, email } : null;
  } catch { return null; }
}

function renderEmail(practice: any, slot: any, entry: any) {
  const subject = `Freier Termin in ${practice.name} – ${slot.specialty}, heute um ${slot.time_str}`;
  const unsub_url = `${PILOT_PUBLIC_BASEURL}/pilot/unsub?token=${unsubToken(practice.id, entry.email)}`;
  const text = `Hallo${entry.name ? ' ' + entry.name : ''},

Sie stehen auf der Warteliste von ${practice.name} (Fachgebiet: ${slot.specialty}).
Es ist heute um ${slot.time_str} ein Termin frei geworden.

Buchung: ${slot.booking_url}

Hinweis: first come, first served – der Termin kann schnell vergeben sein.

Keine weiteren Mails? Abmelden: ${unsub_url}
`;
  const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif">
  <div style="max-width:600px;margin:auto;padding:16px;border:1px solid #e5e7eb;border-radius:8px">
    <h1 style="font-size:20px;margin-top:0">Freier Termin – ${slot.specialty} (heute ${slot.time_str})</h1>
    <p>Hallo${entry.name ? ' ' + entry.name : ''}, Sie stehen auf der Warteliste von <strong>${practice.name}</strong>.<br>
    Es ist heute um <strong>${slot.time_str}</strong> ein Termin frei geworden.</p>
    <p><a href="${slot.booking_url}" style="display:inline-block;padding:10px 14px;border:1px solid #111827;border-radius:6px;text-decoration:none">Termin jetzt buchen</a></p>
    <p style="font-size:12px;color:#6b7280">Hinweis: first come, first served – der Termin kann schnell vergeben sein.</p>
    <hr style="border:none;border-top:1px solid #e5e7eb">
    <p style="font-size:12px;color:#6b7280">Keine weiteren Mails gewünscht? <a href="${unsub_url}">Hier abmelden</a>.</p>
  </div>
  <p style="text-align:center;font-size:11px;color:#9ca3af">Absender: ${PILOT_SENDER_EMAIL}${PILOT_REPLY_TO ? ' • Antwort an: ' + PILOT_REPLY_TO : ''}</p>
</body></html>`;
  return { subject, text, html };
}

// ----- App -----
const app = express();
app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json());

// Helpers
function getPractice(practice_id: string) {
  return db.prepare('SELECT * FROM practices WHERE id = ?').get(practice_id);
}

// UI: Info / Landing
app.get('/pilot/info', (req, res) => {
  const practice_id = (req.query.practice as string) || '';
  const practice = practice_id ? getPractice(practice_id) : null;
  if (!practice) return res.status(400).send('Unknown or missing practice');
  const waitlistUrl = `/pilot/waitlist?practice=${encodeURIComponent(practice_id)}`;
  const widgetUrl = `/pilot/widget?practice=${encodeURIComponent(practice_id)}`;
  res.send(`<!doctype html><html lang="de"><body style="font-family:Arial,Helvetica,sans-serif">
  <div style="max-width:720px;margin:auto;padding:24px">
    <h1>Wartelisten-Pilot – ${practice.name}</h1>
    <p>So läuft der Pilot ab:</p>
    <ol>
      <li>Patient:in trägt sich auf die <a href="${waitlistUrl}">Warteliste</a> ein.</li>
      <li>Praxis meldet freien Slot über das <a href="${widgetUrl}">Praxis-Widget</a>.</li>
      <li>System benachrichtigt passende Patient:innen automatisch.</li>
    </ol>
    <p><a href="${waitlistUrl}">→ Warteliste ansehen</a> &nbsp;|&nbsp; <a href="${widgetUrl}">→ Praxis-Widget öffnen</a></p>
  </div>
</body></html>`);
});

// UI: Warteliste (GET Formular)
app.get('/pilot/waitlist', (req, res) => {
  const practice_id = (req.query.practice as string) || '';
  const practice = practice_id ? getPractice(practice_id) : null;
  if (!practice) return res.status(400).send('Unknown or missing practice');
  const specialties: string[] = JSON.parse((practice as any).specialties_json);
  res.send(`<!doctype html><html lang="de"><body style="font-family:Arial,Helvetica,sans-serif">
  <div style="max-width:560px;margin:auto;padding:24px">
    <h2>Warteliste – ${practice.name}</h2>
    <form method="post" action="/pilot/waitlist">
      <input type="hidden" name="practice_id" value="${(practice as any).id}">
      <label>Fachgebiet:<br>
        <select name="specialty" required>
          ${specialties.map(s => `<option value="${s}">${s}</option>`).join('')}
        </select>
      </label><br><br>
      <label>E-Mail:<br><input type="email" name="email" required></label><br><br>
      <label>PLZ (optional):<br><input type="text" name="zip" pattern="\\d{5}"></label><br><br>
      <label>Bevorzugte Zeit (optional):<br><input type="text" name="timeslot_pref" placeholder="z.B. morgens oder 14:00-16:00"></label><br><br>
      <button type="submit">Eintragen</button>
    </form>
  </div>
</body></html>`);
});

// API: Warteliste (POST)
app.post('/pilot/waitlist', (req, res) => {
  const { practice_id, specialty, email, name, zip, timeslot_pref } = req.body;
  if (!practice_id || !specialty || !email) return res.status(400).send('Missing fields');
  const practice = getPractice(practice_id);
  if (!practice) return res.status(400).send('Unknown practice');

  // Check unsubscribed
  const unsub = db.prepare('SELECT 1 FROM unsubscribes WHERE practice_id = ? AND email = ?').get(practice_id, email);
  if (unsub) return res.status(403).send('Diese E-Mail hat Benachrichtigungen abgemeldet.');

  try {
    db.prepare(`INSERT OR IGNORE INTO waitlist_entries
      (practice_id, specialty, email, name, zip, timeslot_pref)
      VALUES (@practice_id, @specialty, @email, @name, @zip, @timeslot_pref)`).run({
      practice_id, specialty, email, name, zip, timeslot_pref
    });
    return res.send('Eingetragen – Sie erhalten eine E-Mail, sobald ein Termin frei wird.');
  } catch (e: any) {
    return res.status(500).send('Fehler beim Speichern');
  }
});

// UI: Praxis-Widget (GET Formular)
app.get('/pilot/widget', (req, res) => {
  const practice_id = (req.query.practice as string) || '';
  const practice = practice_id ? getPractice(practice_id) : null;
  if (!practice) return res.status(400).send('Unknown or missing practice');
  const specialties: string[] = JSON.parse((practice as any).specialties_json);
  res.send(`<!doctype html><html lang="de"><body style="font-family:Arial,Helvetica,sans-serif">
  <div style="max-width:560px;margin:auto;padding:24px">
    <h2>Praxis-Widget – Slot freigeben</h2>
    <form method="post" action="/pilot/widget/release">
      <input type="hidden" name="practice_id" value="${(practice as any).id}">
      <label>Fachgebiet:<br>
        <select name="specialty" required>
          ${specialties.map(s => `<option value="${s}">${s}</option>`).join('')}
        </select>
      </label><br><br>
      <label>Uhrzeit (HH:MM):<br><input type="text" name="time_str" required pattern="^(?:[01]\\d|2[0-3]):[0-5]\\d$"></label><br><br>
      <label>Buchungslink / Telefonhinweis:<br><input type="text" name="booking_url" required placeholder="https://... oder tel:..."></label><br><br>
      <button type="submit">Slot freigeben & benachrichtigen</button>
    </form>
  </div>
</body></html>`);
});

// API: Slot freigeben & benachrichtigen
app.post('/pilot/widget/release', async (req, res) => {
  const { practice_id, specialty, time_str, booking_url } = req.body;
  if (!practice_id || !specialty || !time_str || !booking_url)
    return res.status(400).send('Missing fields');

  // Basic validations
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time_str)) return res.status(400).send('Bitte Zeit im Format HH:MM angeben (00:00–23:59).');
  if (!/^https?:\/\//.test(booking_url) && !/^tel:/.test(booking_url)) return res.status(400).send('Buchungslink muss mit http(s):// oder tel: beginnen.');

  const practice = getPractice(practice_id);
  if (!practice) return res.status(400).send('Unknown practice');

  const slot = db.prepare(`INSERT INTO released_slots (practice_id, specialty, time_str, booking_url)
                           VALUES (@practice_id, @specialty, @time_str, @booking_url)`).run({
    practice_id, specialty, time_str, booking_url
  });

  // Matching
  const matches = db.prepare(`
    SELECT w.* FROM waitlist_entries w
    LEFT JOIN unsubscribes u ON u.practice_id = w.practice_id AND u.email = w.email
    WHERE w.practice_id = ? AND w.specialty = ? AND u.email IS NULL
    ORDER BY RANDOM()
    LIMIT ?
  `).all(practice_id, specialty, PILOT_MAX_RECIPIENTS_PER_SLOT);

  const results: Array<{ email: string; status: string }> = [];
  for (const entry of matches) {
    const mail = renderEmail(practice, { specialty, time_str, booking_url }, entry);
    const { status } = await sendOrLogMail((entry as any).email, mail.subject, mail.html, mail.text);
    db.prepare(`INSERT INTO notifications (slot_id, entry_id, sent_at, status)
                VALUES (@slot_id, @entry_id, @sent_at, @status)`).run({
      slot_id: slot.lastInsertRowid,
      entry_id: (entry as any).id,
      sent_at: status === 'sent' ? new Date().toISOString() : null,
      status
    });
    results.push({ email: (entry as any).email, status });
  }

  const count = results.length;
  const list = results.map(r => `${r.email} – ${r.status}`).join('<br>');
  res.send(`<!doctype html><html lang="de"><body style="font-family:Arial,Helvetica,sans-serif">
  <div style="max-width:720px;margin:auto;padding:24px">
    <h2>Slot veröffentlicht</h2>
    <p>${count} Benachrichtigung(en) ${PILOT_EMAIL_MODE === 'log' ? 'geloggt' : 'gesendet'}.</p>
    <div style="padding:12px;border:1px solid #e5e7eb;border-radius:6px">${list || 'Keine passenden Einträge.'}</div>
    <p><a href="/pilot/widget?practice=${practice_id}">Weitere Slots melden</a></p>
  </div>
</body></html>`);
});

// Unsubscribe Endpoint
app.get('/pilot/unsub', (req, res) => {
  const token = (req.query.token as string) || '';
  const data = verifyUnsubToken(token);
  if (!data) return res.status(400).send('Ungültiger Link');
  db.prepare('INSERT INTO unsubscribes (practice_id, email) VALUES (?, ?)').run((data as any).practice_id, (data as any).email);
  res.send('Sie wurden erfolgreich abgemeldet.');
});

// Simple admin list (read-only)
app.get('/pilot/admin/waitlist', (_req, res) => {
  const rows = db.prepare('SELECT * FROM waitlist_entries ORDER BY created_at DESC LIMIT 200').all();
  res.json(rows);
});
app.get('/pilot/admin/slots', (_req, res) => {
  const rows = db.prepare('SELECT * FROM released_slots ORDER BY created_at DESC LIMIT 200').all();
  res.json(rows);
});

app.listen(PORT, () => {
  console.log(`Pilot server running on http://localhost:${PORT}`);
});
