/*
 * form-submit: the only way the site's JavaScript forms reach Zapier.
 *
 * Browsers POST JSON to /.netlify/functions/form-submit with a `form` field
 * (quiz | quick-quiz | five-signs | newsletter). This function checks the request,
 * builds a whitelisted payload and forwards it server-side to the Zapier hook for
 * that form. Zapier URLs live only in environment variables and must never appear
 * in client-side code (see CLAUDE.md, "Forms").
 *
 * Checks, in order (fail fast):
 *   1. POST only
 *   2. Origin/Referer in ALLOWED_ORIGINS
 *   3. JSON body under 8 KB
 *   4. Known `form`
 *   5. Honeypot `website` absent or empty
 *   6. Time on form between 3s and 2h
 *   7. Cloudflare Turnstile token
 *   8. Email (syntax, length, role prefix, disposable domain, MX)
 *   9. Name(s) and per-form fields
 *  10. Rate limits (per IP) and per-form circuit breaker (Netlify Blobs)
 *
 * Responses never say which check failed and never include a Zapier URL or
 * Zapier's response.
 */
import { getStore } from '@netlify/blobs';
import { Resolver } from 'node:dns/promises';
import { createHash } from 'node:crypto';

// ---------------------------------------------------------------- config

const env = (name, fallback = '') => {
    let v = (typeof Netlify !== 'undefined' && Netlify.env) ? Netlify.env.get(name) : undefined;
    if (v === undefined || v === null || v === '') v = process.env[name];
    return v === undefined || v === null || v === '' ? fallback : String(v);
};
const envInt = (name, fallback) => {
    const n = parseInt(env(name, ''), 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
};
const csv = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);

const MAX_BODY_BYTES = 8 * 1024;
const MIN_ELAPSED_MS = 3 * 1000;
const MAX_ELAPSED_MS = 2 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const UPSTREAM_TIMEOUT_MS = 10 * 1000;

const DEFAULT_ORIGINS = [
    'https://headstartcoding.co.uk',
    'https://www.headstartcoding.co.uk',
    'http://localhost:8888'
];

const HOOK_ENV = {
    'quiz': 'ZAPIER_HOOK_QUIZ',
    'quick-quiz': 'ZAPIER_HOOK_QUICK_QUIZ',
    'five-signs': 'ZAPIER_HOOK_FIVE_SIGNS',
    'newsletter': 'ZAPIER_HOOK_NEWSLETTER'
};

const ROLE_PREFIXES = ['info', 'admin', 'accounting', 'sales', 'support', 'contact', 'office',
    'billing', 'noreply', 'postmaster', 'webmaster', 'hello'];
const ROLE_RE = new RegExp('^(?:' + ROLE_PREFIXES.join('|') + ')(?:$|[._+-])', 'i');

const DISPOSABLE_DOMAINS = ['mailinator.com', 'guerrillamail.com', 'guerrillamail.net', 'sharklasers.com',
    '10minutemail.com', 'tempmail.com', 'temp-mail.org', 'yopmail.com', 'trashmail.com', 'getnada.com',
    'dispostable.com', 'maildrop.cc', 'throwawaymail.com', 'fakeinbox.com', 'mailnesia.com',
    'mintemail.com', 'emailondeck.com', 'tempail.com', 'moakt.com', 'mohmal.com'];

// Values the quizzes can legitimately send. Anything else is rejected.
const COURSES = {
    'Scratch': 'A fun, visual coding language where kids build games and animations using drag-and-drop blocks. Perfect for building confidence and creative thinking.',
    'Python': 'A simple yet powerful, beginner-friendly programming language used by professionals worldwide. Great for building apps and games.',
    'Web Development': 'Learn HTML, CSS and JavaScript to design and build real websites. A creative, portfolio-ready skill used across every industry.'
};
const CALENDAR_LINK = 'https://calendar.app.google/1u1P4sUKAf2WWSqE9';
const AGE_RANGES = ['under-8', '8-10', '11-13', '14-16', 'over-16'];
const INTERESTS = ['creative', 'logical', 'N/A'];
const YES_NO = ['Yes', 'No'];

// Exact consent wording shown next to each form's checkbox (CLAUDE.md, Forms).
const QUIZ_CONSENT_TEXT = 'Yes, please send me occasional coding tips, news and offers by email.';
const FIVE_SIGNS_CONSENT_TEXT = 'Yes, please also send me occasional coding tips, news and offers by email.';
const NEWSLETTER_CONSENT_TEXT = 'By subscribing you agree to receive our email newsletter with coding tips, news and offers.';
const POLICY_VERSION_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------- helpers

class Reject extends Error {
    constructor(reason, status = 400, error = 'invalid') {
        super(reason);
        this.reason = reason;
        this.status = status;
        this.error = error;
    }
}

const json = (status, body) => new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});

const logReject = (fields) => console.log(JSON.stringify({ event: 'form_rejected', ...fields }));

const str = (v, max) => (typeof v === 'string' ? v.trim() : '').slice(0, max);

function globToRegExp(pattern) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[a-z0-9-]*');
    return new RegExp('^' + escaped + '$', 'i');
}

function originAllowed(req) {
    let origin = req.headers.get('origin');
    if (!origin || origin === 'null') {
        const referer = req.headers.get('referer');
        if (!referer) return false;
        try { origin = new URL(referer).origin; } catch { return false; }
    }
    const allowed = csv(env('ALLOWED_ORIGINS', DEFAULT_ORIGINS.join(',')));
    return allowed.some((entry) => globToRegExp(entry.replace(/\/+$/, '')).test(origin));
}

// ---------------------------------------------------------------- checks

async function verifyTurnstile(token, ip, form) {
    if (typeof token !== 'string' || !token || token.length > 2048) throw new Reject('turnstile_missing');
    const secret = env('TURNSTILE_SECRET_KEY');
    if (!secret) throw new Reject('turnstile_not_configured', 502, 'unavailable');
    const body = new URLSearchParams({ secret, response: token });
    if (ip) body.set('remoteip', ip);
    let result;
    try {
        const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST', body, signal: AbortSignal.timeout(5000)
        });
        result = await res.json();
    } catch {
        throw new Reject('turnstile_unreachable', 502, 'unavailable');
    }
    if (!result || result.success !== true) throw new Reject('turnstile_failed');
    // The widget's data-action is the form name; stops a token from one form being replayed on another.
    if (result.action && result.action !== form) throw new Reject('turnstile_action_mismatch');
}

const resolver = new Resolver({ timeout: 2500, tries: 1 });
const DNS_NOT_FOUND = new Set(['ENOTFOUND', 'NXDOMAIN']);
const DNS_NO_DATA = new Set(['ENODATA', 'ENOTFOUND', 'NXDOMAIN']);

async function domainAcceptsMail(domain) {
    // Returns true/false when DNS gives a clear answer; throws on DNS trouble (timeouts, SERVFAIL).
    try {
        const mx = await resolver.resolveMx(domain);
        // RFC 7505 "null MX": the domain explicitly accepts no mail.
        if (mx.length === 1 && (mx[0].exchange === '' || mx[0].exchange === '.')) return false;
        return mx.length > 0;
    } catch (err) {
        if (DNS_NOT_FOUND.has(err.code)) return false;
        if (err.code !== 'ENODATA') throw err;
    }
    // No MX record: RFC 5321 falls back to the domain's own A/AAAA record.
    for (const lookup of [() => resolver.resolve4(domain), () => resolver.resolve6(domain)]) {
        try {
            if ((await lookup()).length) return true;
        } catch (err) {
            if (!DNS_NO_DATA.has(err.code)) throw err;
        }
    }
    return false;
}

async function checkEmail(raw) {
    const email = str(raw, 300);
    if (!email || email.length > 254) throw new Reject('email_length');
    if (!/^[^\s@<>()[\],;:"]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(email)) {
        throw new Reject('email_syntax');
    }
    const [local, domainRaw] = email.split('@');
    const domain = domainRaw.toLowerCase();
    if (local.length > 64) throw new Reject('email_syntax');
    if (ROLE_RE.test(local)) throw new Reject('email_role');
    const disposable = new Set([...DISPOSABLE_DOMAINS, ...csv(env('DISPOSABLE_EMAIL_DOMAINS').toLowerCase())]);
    if (disposable.has(domain) || [...disposable].some((d) => domain.endsWith('.' + d))) throw new Reject('email_disposable');
    let ok;
    try {
        ok = await domainAcceptsMail(domain);
    } catch (err) {
        // DNS itself failed (timeout/SERVFAIL). MX_CHECK_ON_DNS_ERROR=closed rejects; default lets it through,
        // because Turnstile and the rate limits have already run and a DNS blip shouldn't lose a real parent.
        if (env('MX_CHECK_ON_DNS_ERROR', 'open') === 'closed') throw new Reject('email_mx_dns_error');
        console.log(JSON.stringify({ event: 'mx_check_skipped', domain, code: err.code || 'unknown' }));
        ok = true;
    }
    if (!ok) throw new Reject('email_mx');
    return email;
}

function checkName(raw, { required = true, field = 'name' } = {}) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) {
        if (required) throw new Reject(field + '_missing');
        return '';
    }
    if (name.length > 60 || /http|[<>]/i.test(name)) throw new Reject(field + '_invalid');
    return name;
}

const oneOf = (value, allowed, reason) => {
    if (!allowed.includes(value)) throw new Reject(reason);
    return value;
};

function consent(b, checkboxKey, textKey, wording) {
    const given = b[checkboxKey] === true;
    if (b[checkboxKey] !== true && b[checkboxKey] !== false) throw new Reject('consent_invalid');
    const text = typeof b[textKey] === 'string' ? b[textKey] : '';
    if (text !== (given ? wording : '')) throw new Reject('consent_text_mismatch');
    return { given, text };
}

const policyVersion = (v) => {
    if (typeof v !== 'string' || !POLICY_VERSION_RE.test(v)) throw new Reject('policy_version_invalid');
    return v;
};

// Builds the payload forwarded to Zapier. Only these fields leave the function.
async function buildPayload(form, b) {
    const now = new Date().toISOString();

    if (form === 'quiz' || form === 'quick-quiz') {
        const course = oneOf(b.recommendedCourse, Object.keys(COURSES), 'course_invalid');
        const c = consent(b, 'marketingConsent', 'marketingConsentText', QUIZ_CONSENT_TEXT);
        const payload = {
            parentName: checkName(b.parentName, { field: 'parent_name' }),
            parentEmail: await checkEmail(b.parentEmail),
            recommendedCourse: course,
            // Email copy and link are set here, never taken from the browser.
            courseBenefit: COURSES[course],
            calendarLink: CALENDAR_LINK,
            ageRange: oneOf(b.ageRange, AGE_RANGES, 'age_invalid'),
            hasCodingExperience: oneOf(b.hasCodingExperience, YES_NO, 'experience_invalid'),
            interest: oneOf(b.interest, INTERESTS, 'interest_invalid'),
            submissionDate: now,
            sendCourseRecommendation: form === 'quiz',
            marketingConsent: c.given,
            marketingConsentText: c.text,
            privacyPolicyVersion: policyVersion(b.privacyPolicyVersion)
        };
        if (form === 'quiz') payload.source = 'quiz';
        if (form === 'quick-quiz') payload.studentName = checkName(b.studentName, { field: 'student_name' });
        return payload;
    }

    if (form === 'five-signs') {
        const c = consent(b, 'marketingConsent', 'marketingConsentText', FIVE_SIGNS_CONSENT_TEXT);
        return {
            parentName: checkName(b.parentName, { field: 'parent_name' }),
            parentEmail: await checkEmail(b.parentEmail),
            leadMagnet: '5 Signs PDF',
            submissionDate: now,
            source: '5-signs-landing',
            marketingConsent: c.given,
            marketingConsentText: c.text,
            privacyPolicyVersion: policyVersion(b.privacyPolicyVersion)
        };
    }

    // newsletter: subscribing is the opt-in, so consent must be true with the exact wording.
    if (b.marketingConsent !== true || b.consent_text !== NEWSLETTER_CONSENT_TEXT) throw new Reject('consent_invalid');
    return {
        first_name: checkName(b.first_name, { field: 'first_name' }),
        email: await checkEmail(b.email),
        marketingConsent: true,
        consent_text: NEWSLETTER_CONSENT_TEXT,
        consent_date: now,
        source: 'homepage-newsletter',
        privacy_policy_version: policyVersion(b.privacy_policy_version)
    };
}

// ---------------------------------------------------------------- rate limits (Netlify Blobs)

const store = () => getStore({ name: 'form-gate', consistency: 'strong' });

// Appends `now` to a list of recent timestamps unless `limitCheck` says it's full.
// Uses the blob's ETag so two requests at once can't both squeeze past a limit.
async function recordHit(key, now, limitCheck) {
    const s = store();
    for (let attempt = 0; attempt < 5; attempt++) {
        const existing = await s.getWithMetadata(key, { type: 'json' });
        const recent = ((existing && existing.data && existing.data.t) || []).filter((t) => now - t < DAY);
        const counts = { hour: recent.filter((t) => now - t < HOUR).length, day: recent.length };
        if (limitCheck(counts)) return { allowed: false, counts };
        recent.push(now);
        const opts = existing && existing.etag ? { onlyIfMatch: existing.etag } : { onlyIfNew: true };
        const res = await s.setJSON(key, { t: recent }, opts);
        if (res.modified) return { allowed: true, counts: { hour: counts.hour + 1, day: counts.day + 1 } };
    }
    // Too much contention: treat as over the limit rather than let it through.
    return { allowed: false, counts: null };
}

// Raw IPs are not stored; only a salted hash is used as the key.
const ipKey = (ip) => 'ip/' + createHash('sha256').update(env('IP_HASH_SALT', 'hsc-form-gate') + '|' + ip).digest('hex').slice(0, 32);

async function sendAlert(form, counts, now) {
    const url = env('ALERT_WEBHOOK_URL');
    if (!url) return;
    const s = store();
    const key = 'alert/' + form;
    const last = await s.get(key, { type: 'json' });
    if (last && now - last.at < HOUR) return;
    await s.setJSON(key, { at: now });
    try {
        await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                text: `Form gate circuit breaker tripped for "${form}": forwarding to Zapier is paused. ` +
                    `${counts ? `${counts.hour} in the last hour, ${counts.day} in the last day.` : ''}`,
                form,
                counts,
                at: new Date(now).toISOString()
            }),
            signal: AbortSignal.timeout(5000)
        });
    } catch (err) {
        console.log(JSON.stringify({ event: 'alert_failed', form, message: err.message }));
    }
}

async function checkRateLimits(form, ip, now) {
    const ipHour = envInt('RATE_LIMIT_IP_PER_HOUR', 5);
    const ipDay = envInt('RATE_LIMIT_IP_PER_DAY', 10);
    const formHour = envInt('BREAKER_FORM_PER_HOUR', 20);
    const formDay = envInt('BREAKER_FORM_PER_DAY', 60);

    const perIp = await recordHit(ipKey(ip || 'unknown'), now, (c) => c.hour >= ipHour || c.day >= ipDay);
    if (!perIp.allowed) throw new Reject('rate_limited_ip', 429, 'rate_limited');

    const breaker = await recordHit('breaker/' + form, now, (c) => c.hour >= formHour || c.day >= formDay);
    if (!breaker.allowed) {
        await sendAlert(form, breaker.counts, now);
        throw new Reject('circuit_breaker_open', 429, 'rate_limited');
    }
}

// ---------------------------------------------------------------- forward

async function forward(form, payload) {
    const hook = env(HOOK_ENV[form]);
    if (!hook) throw new Reject('hook_not_configured', 502, 'unavailable');
    // ZAPIER_GATE_SECRET lets each Zap's Filter step drop anything not sent by this function,
    // even if someone posts straight to an old, leaked hook URL. Never put it in client code.
    const gate = { verifiedBySecurityGate: true };
    const secret = env('ZAPIER_GATE_SECRET');
    if (secret) gate.gateSecret = secret;
    let res;
    try {
        res = await fetch(hook, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...payload, ...gate }),
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
        });
    } catch {
        throw new Reject('upstream_unreachable', 502, 'unavailable');
    }
    if (!res.ok) throw new Reject('upstream_status_' + res.status, 502, 'unavailable');
}

// ---------------------------------------------------------------- handler

export default async (req, context) => {
    const ip = (context && context.ip) || req.headers.get('x-nf-client-connection-ip') || '';
    const ua = (req.headers.get('user-agent') || '').slice(0, 200);
    let form = null;

    try {
        // 1. POST only
        if (req.method !== 'POST') throw new Reject('method', 405);

        // 2. Origin / Referer
        if (!originAllowed(req)) throw new Reject('origin');

        // 3. JSON under 8 KB
        const declared = parseInt(req.headers.get('content-length') || '0', 10);
        if (declared > MAX_BODY_BYTES) throw new Reject('body_too_large');
        const text = await req.text();
        if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw new Reject('body_too_large');
        let body;
        try { body = JSON.parse(text); } catch { throw new Reject('body_not_json'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Reject('body_not_object');

        // 4. Known form
        if (!Object.hasOwn(HOOK_ENV, body.form)) throw new Reject('form_unknown');
        form = body.form;

        // 5. Honeypot
        if (body.website !== undefined && body.website !== null && body.website !== '') throw new Reject('honeypot');

        // 6. Time on form (both timestamps come from the browser's own clock, so clock skew cancels out)
        const started = Number(body.formStartedAt);
        const submitted = Number(body.formSubmittedAt) || Date.now();
        const elapsed = submitted - started;
        if (!Number.isFinite(started) || !(elapsed > MIN_ELAPSED_MS && elapsed < MAX_ELAPSED_MS)) throw new Reject('timing');

        // 7. Turnstile
        await verifyTurnstile(body.turnstileToken, ip, form);

        // 8 + 9. Email, names and per-form fields
        const payload = await buildPayload(form, body);

        // 10. Rate limits and circuit breaker
        await checkRateLimits(form, ip, Date.now());

        await forward(form, payload);
        return json(200, { ok: true });
    } catch (err) {
        if (!(err instanceof Reject)) {
            console.log(JSON.stringify({ event: 'form_error', form, message: err && err.message }));
            return json(502, { ok: false, error: 'unavailable' });
        }
        logReject({ form, reason: err.reason, ip, ua });
        if (err.status === 405) return new Response(null, { status: 405, headers: { allow: 'POST' } });
        return json(err.status, { ok: false, error: err.error });
    }
};
