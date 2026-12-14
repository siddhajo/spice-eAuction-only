'use strict';
// Phone / email validation shared by every server route that stores a
// contact detail (sellers, buyers, lot dummy details, company settings).
//
// Phone rule: exactly 10 digits. Spaces and hyphens are tolerated and ignored
// ("98765 43210"); anything else — fewer digits, more digits, letters, a +91
// prefix — is rejected. Blank is allowed: a phone number is optional.
//
// Email rule: something@something.tld (tld ≥ 2 chars). Blank is allowed.
//
// The browser forms run the same rules before sending (public/index.html →
// contactPhoneError / contactEmailError, public-mobile/app.html), so the
// operator sees the message on the form; these server checks are the
// backstop for every other caller.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function phoneDigits(v) {
  return String(v == null ? '' : v).trim().replace(/[\s-]/g, '');
}

// Returns '' when OK, else a message naming the field.
function phoneError(v, label = 'Phone number') {
  const s = phoneDigits(v);
  if (!s) return '';
  if (!/^\d+$/.test(s)) return `${label} is incorrect — use digits only (10-digit mobile number).`;
  if (s.length !== 10) {
    return `${label} is incorrect — it must be exactly 10 digits (you entered ${s.length}).`;
  }
  return '';
}

function emailError(v, label = 'Email') {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  return EMAIL_RE.test(s) ? '' : `${label} is incorrect — enter a valid email address (e.g. name@example.com).`;
}

// A comma- or slash-separated list of phone numbers (e.g. app_contact
// "9790745462 / 8248922434"): every entry must pass phoneError.
function phoneListError(v, label = 'Phone number') {
  const parts = String(v == null ? '' : v).split(/[\/,;]/).map(x => x.trim()).filter(Boolean);
  for (const p of parts) {
    const e = phoneError(p, label);
    if (e) return e.replace('is incorrect', `"${p}" is incorrect`);
  }
  return '';
}

// Validate the given fields of `body`. `fields` maps body key → [kind, label],
// kind ∈ 'phone' | 'email' | 'phones'. When `existing` is passed (an update),
// a value identical to what is already stored is NOT re-checked, so a legacy
// record carrying an old bad number can still be saved by callers that resend
// the whole row; any NEW or CHANGED value must be valid.
function firstContactError(body, fields, existing) {
  if (!body) return '';
  for (const [key, [kind, label]] of Object.entries(fields)) {
    if (body[key] === undefined || body[key] === null) continue;
    const v = String(body[key]).trim();
    if (existing && String(existing[key] == null ? '' : existing[key]).trim() === v) continue;
    const e = kind === 'email' ? emailError(v, label)
            : kind === 'phones' ? phoneListError(v, label)
            : phoneError(v, label);
    if (e) return e;
  }
  return '';
}

module.exports = { phoneError, emailError, phoneListError, firstContactError, EMAIL_RE };
