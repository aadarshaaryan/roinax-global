import 'dotenv/config';
import { OAuth2Client } from 'google-auth-library';

// Lightweight Gmail REST client using google-auth-library (saves ~125 MB RSS vs importing all of googleapis)
const oAuth2Client = new OAuth2Client(
  process.env.GMAIL_CLIENT_ID,
  process.env.GMAIL_CLIENT_SECRET,
  'https://developers.google.com/oauthplayground'
);

oAuth2Client.setCredentials({
  refresh_token: process.env.GMAIL_REFRESH_TOKEN,
});

// Bound token refresh wait time so hung upstream connections fail predictably
if (oAuth2Client.transporter?.defaults) {
  oAuth2Client.transporter.defaults.timeout = 10000;
  oAuth2Client.transporter.defaults.retryConfig = { retry: 1 };
}

const GMAIL_SEND_ENDPOINT = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

// Convert Gaxios/fetch errors into clean errors without exposing OAuth tokens/request config
const toSafeMailerError = (err, fallbackMessage) => {
  const safe = new Error(err?.response?.data?.error_description || err?.response?.data?.error?.message || err?.message || fallbackMessage);
  if (err?.code) safe.code = err.code;
  if (err?.name) safe.name = err.name;
  if (err?.response?.status || err?.status) {
    safe.status = err?.response?.status || err?.status;
  }
  if (err?.response?.data && typeof err.response.data === 'object') {
    safe.response = {
      status: safe.status,
      data: {
        error: err.response.data.error,
        error_description: err.response.data.error_description,
      },
    };
  }
  return safe;
};

// Validate Gmail configuration
const validateGmailConfig = () => {
  const requiredVariables = [
    'GMAIL_USER',
    'GMAIL_CLIENT_ID',
    'GMAIL_CLIENT_SECRET',
    'GMAIL_REFRESH_TOKEN',
  ];

  const missingVariables = requiredVariables.filter(
    (key) => !process.env[key]
  );

  if (missingVariables.length > 0) {
    throw new Error(
      `Missing Gmail configuration: ${missingVariables.join(', ')}`
    );
  }
};

// Shared HTML escaping helper for email templates (prevents HTML/XSS injection)
export const escapeHtml = (str) =>
  String(str ?? '').replace(/[&<>'"]/g, (tag) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag
  ));

// Strip CR/LF/NUL characters to prevent RFC 2822 email header injection
export const sanitizeHeaderValue = (value) =>
  String(value ?? '').replace(/[\r\n\0]+/g, ' ').trim();

// Strict email format validation (blocks CRLF, commas, semicolons, and angle brackets)
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
export const isValidEmail = (email) => {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (!trimmed || trimmed.length > 254) return false;
  if (/[\r\n\0,;<>]/.test(trimmed)) return false;
  return EMAIL_RE.test(trimmed);
};

// Create RFC 2822 email and encode it for Gmail API
const createRawEmail = ({ to, from, replyTo, subject, html }) => {
  const recipients = (Array.isArray(to) ? to : [to])
    .map((addr) => sanitizeHeaderValue(addr))
    .filter(Boolean);

  if (recipients.length === 0 || !recipients.every(isValidEmail)) {
    throw new Error('Invalid recipient email address.');
  }

  const safeFrom = sanitizeHeaderValue(from);
  const safeSubject = sanitizeHeaderValue(subject);
  const safeReplyTo = replyTo ? sanitizeHeaderValue(replyTo) : '';
  const validReplyTo = safeReplyTo && isValidEmail(safeReplyTo) ? safeReplyTo : null;

  const messageParts = [
    `From: ${safeFrom}`,
    `To: ${recipients.join(', ')}`,
    ...(validReplyTo ? [`Reply-To: ${validReplyTo}`] : []),
    'Content-Type: text/html; charset=utf-8',
    'MIME-Version: 1.0',
    `Subject: =?utf-8?B?${Buffer.from(safeSubject).toString('base64')}?=`,
    '',
    html,
  ];

  const message = messageParts.join('\r\n');

  return Buffer.from(message)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
};

// Send email using Gmail REST API over HTTPS
export const sendMail = async ({ to, subject, html, replyTo }) => {
  validateGmailConfig();

  const raw = createRawEmail({
    to,
    from: `"ROINAX Global" <${process.env.GMAIL_USER}>`,
    replyTo,
    subject,
    html,
  });

  let accessToken;
  try {
    const tokenResp = await oAuth2Client.getAccessToken();
    accessToken = typeof tokenResp === 'string' ? tokenResp : tokenResp?.token;
  } catch (err) {
    throw toSafeMailerError(err, 'Failed to authenticate Gmail API access token.');
  }

  if (!accessToken) {
    throw new Error('Unable to acquire Gmail API access token.');
  }

  let response;
  try {
    response = await fetch(GMAIL_SEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ raw }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    throw toSafeMailerError(err, 'Gmail API network request failed.');
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data?.error?.message || `Gmail API error (${response.status})`);
    err.status = response.status;
    err.response = { status: response.status, data };
    throw err;
  }

  return data;
};

// Send OTP email
export const sendOtpEmail = async (
  email,
  otpCode,
  purpose = 'Verification'
) => {
  const safePurpose = escapeHtml(purpose);
  const safeOtpCode = escapeHtml(otpCode);

  const htmlContent = `
    <div style="font-family: Arial, sans-serif; background: #0d160f; color: #ffffff; padding: 30px; border-radius: 12px; max-width: 480px; margin: auto; border: 1px solid rgba(130, 209, 43, 0.35);">
      <h2 style="color: #82d12b; margin-top: 0; font-size: 22px;">
        ROINAX Global
      </h2>

      <p style="color: #d1ded5; font-size: 14px;">
        Your one-time security code for <strong>${safePurpose}</strong> is:
      </p>

      <div style="background: #142217; padding: 16px; border-radius: 8px; text-align: center; font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #82d12b; margin: 24px 0; border: 1px solid #2f7d16;">
        ${safeOtpCode}
      </div>

      <p style="color: #7d8c82; font-size: 12px; line-height: 1.5;">
        This code expires in 10 minutes. If you did not request this,
        please disregard this email.
      </p>
    </div>
  `;

  return sendMail({
    to: email,
    subject: `ROINAX Global - ${sanitizeHeaderValue(purpose)} Code`,
    html: htmlContent,
  });
};

// Send Order & Billing Confirmation (Using Gmail REST API over HTTPS)
export const sendOrderEmail = async ({ to, subject, html, replyTo }) => {
  return sendMail({ to, subject, html, replyTo });
};
