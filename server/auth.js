'use strict';
// Local accounts and sessions. Designed so county single sign-on (Entra ID / AD) can replace
// the password login later: everything downstream only needs req.user.
const crypto = require('crypto');
const { db } = require('./db');

const SESSION_DAYS = Number(process.env.SESSION_DAYS || 7);
const COOKIE = 'pact_sid';
const MIN_PASSWORD = 10;

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function checkPassword(pw, stored) {
  const [alg, s, h] = String(stored).split('$');
  if (alg !== 'scrypt' || !s || !h) return false;
  const want = Buffer.from(h, 'base64');
  const got = crypto.scryptSync(pw, Buffer.from(s, 'base64'), want.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(want, got);
}
function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < MIN_PASSWORD) return `Passwords need at least ${MIN_PASSWORD} characters.`;
  return null;
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
function cookieAttrs(maxAgeSec) {
  const secure = process.env.COOKIE_SECURE === '1' ? '; Secure' : '';
  return `; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`;
}

async function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await db('sessions').insert({ token, user_id: userId, expires_at: Date.now() + SESSION_DAYS * 864e5 });
  res.setHeader('Set-Cookie', `${COOKIE}=${token}${cookieAttrs(SESSION_DAYS * 86400)}`);
}
async function endSession(req, res) {
  const t = parseCookies(req.headers.cookie)[COOKIE];
  if (t) await db('sessions').where({ token: t }).del();
  res.setHeader('Set-Cookie', `${COOKIE}=${cookieAttrs(0)}`);
}

// Loads req.user from the session cookie (or leaves it null).
async function loadUser(req, res, next) {
  req.user = null;
  try {
    const t = parseCookies(req.headers.cookie)[COOKIE];
    if (t) {
      const s = await db('sessions').where({ token: t }).first();
      if (s && s.expires_at > Date.now()) {
        const u = await db('users').where({ id: s.user_id, active: true }).first();
        if (u) {
          req.user = u;
          // Slide the expiry forward at most once an hour.
          const fresh = Date.now() + SESSION_DAYS * 864e5;
          if (fresh - s.expires_at > 36e5) await db('sessions').where({ token: t }).update({ expires_at: fresh });
        }
      } else if (s) await db('sessions').where({ token: t }).del();
    }
    next();
  } catch (e) { next(e); }
}

// Simple in-memory brute-force brake for logins.
const fails = new Map();
function loginBlocked(key) {
  const f = fails.get(key);
  return f && f.n >= 8 && Date.now() - f.t < 15 * 60e3;
}
function noteFail(key) {
  const f = fails.get(key);
  if (!f || Date.now() - f.t > 15 * 60e3) fails.set(key, { n: 1, t: Date.now() });
  else f.n++;
}
function clearFails(key) { fails.delete(key); }

// The session token from the cookie (RM-28 ties a "view as" to it).
const sessionToken = req => parseCookies(req.headers.cookie)[COOKIE] || null;

module.exports = { sessionToken, hashPassword, checkPassword, passwordProblem, startSession, endSession, loadUser, loginBlocked, noteFail, clearFails };
