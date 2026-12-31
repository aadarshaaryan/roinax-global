import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import prisma from '../lib/prisma.js';
import { hashPassword, comparePassword } from '../lib/password.js';
import { sendOtpEmail, isValidEmail } from '../lib/mailer.js';
import { CSRF_COOKIE_NAME, isSafeRedirectPath } from '../middleware/security.middleware.js';
import { uploadToCloudinary, extractPublicId, deleteFromCloudinary } from '../lib/cloudinary.js';
import { PRODUCTS_CATALOG } from '../config/products.js';

// Helper: Format a unified display name from firstName and lastName
const getDisplayName = (user) => {
  if (!user) return 'User';
  const full = `${user.firstName || ''} ${user.lastName || ''}`.trim();
  return full || (user.email ? user.email.split('@')[0] : 'User');
};

// Helper: Dynamically get OAuth2Client configured for User Login/Signup
const getGoogleClient = (req) => {
  const protocol = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.get('host');
  const dynamicCallbackUrl = `${protocol}://${host}/api/auth/google/callback`;

  const callbackUrl = process.env.GOOGLE_OAUTH_CALLBACK_URL || dynamicCallbackUrl;
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID || process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET;

  const client = new OAuth2Client({
    clientId,
    clientSecret,
    redirectUri: callbackUrl,
  });

  return { client, callbackUrl, clientId };
};

// Helper: Cryptographically strong 6-Digit Numeric OTP
const generateOTP = () => crypto.randomInt(100000, 1000000).toString();

// Helper: Hash OTP before storing/querying so plaintext OTPs are never stored in the DB
const getOtpHmacKey = () => process.env.OTP_SECRET || process.env.SESSION_SECRET || 'roinax-dev-otp-key';
const hashOtp = (email, code, type) =>
  crypto
    .createHmac('sha256', getOtpHmacKey())
    .update(`${type}:${String(email).toLowerCase().trim()}:${String(code).trim()}`)
    .digest('hex');

// Helper: Bounded in-memory OTP brute-force protection (max 5 failed attempts per 10 min)
const OTP_MAX_ATTEMPTS = 5;
const OTP_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const otpAttempts = new Map();

const otpAttemptCleanup = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of otpAttempts) {
    if (now >= v.expiresAt) otpAttempts.delete(k);
  }
}, 5 * 60 * 1000);
if (typeof otpAttemptCleanup.unref === 'function') otpAttemptCleanup.unref();

const getOtpAttemptKey = (email, type) => `${type}:${String(email).toLowerCase().trim()}`;

const recordOtpFailure = async (email, type) => {
  const key = getOtpAttemptKey(email, type);
  const now = Date.now();
  let entry = otpAttempts.get(key);
  if (!entry || now >= entry.expiresAt) {
    if (otpAttempts.size >= 10000) {
      const firstKey = otpAttempts.keys().next().value;
      if (firstKey !== undefined) otpAttempts.delete(firstKey);
    }
    entry = { count: 0, expiresAt: now + OTP_ATTEMPT_WINDOW_MS };
  }
  entry.count += 1;
  otpAttempts.set(key, entry);

  if (entry.count >= OTP_MAX_ATTEMPTS) {
    // Invalidate active OTP so a new code must be requested
    await prisma.otp.deleteMany({ where: { email: String(email).toLowerCase().trim(), type } }).catch(() => {});
    return true;
  }
  return false;
};

const clearOtpAttempts = (email, type) => {
  otpAttempts.delete(getOtpAttemptKey(email, type));
};

// Helper: Regenerate session ID on authentication to prevent session fixation
const regenerateSession = (req) =>
  new Promise((resolve, reject) => {
    if (!req.session || typeof req.session.regenerate !== 'function') {
      return resolve();
    }
    req.session.regenerate((err) => {
      if (err) return reject(err);
      return resolve();
    });
  });

// Constant-time string comparison helper
const safeEquals = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

// Helper: Merge guest session items into Supabase user cart using authoritative catalog prices
const migrateGuestCart = async (userId, guestCart) => {
  if (!Array.isArray(guestCart) || guestCart.length === 0) return;

  const cart = await prisma.cart.upsert({
    where: { userId },
    update: {},
    create: { userId },
  });

  for (const item of guestCart) {
    const devId = item?.deviceId || item?.id;
    if (typeof devId !== 'string') continue;

    const product = PRODUCTS_CATALOG[devId];
    if (!product) continue;

    const parsedQty = parseInt(item.quantity || item.qty || 1, 10);
    const safeQty = Number.isNaN(parsedQty) ? 1 : Math.min(100, Math.max(1, parsedQty));
    const authoritativePrice = Number(product.price);
    const authoritativeName = product.name;

    const existingItem = await prisma.cartItem.findFirst({
      where: {
        cartId: cart.id,
        deviceId: devId,
      },
    });

    if (existingItem) {
      await prisma.cartItem.update({
        where: { id: existingItem.id },
        data: {
          quantity: Math.min(100, existingItem.quantity + safeQty),
          price: authoritativePrice,
          name: authoritativeName,
        },
      });
    } else {
      await prisma.cartItem.create({
        data: {
          cartId: cart.id,
          deviceId: devId,
          productId: devId,
          name: authoritativeName,
          price: authoritativePrice,
          quantity: safeQty,
        },
      });
    }
  }
};

// ==========================================
// 1. STANDARD CREDENTIALS AUTHENTICATION
// ==========================================

// POST /api/auth/login
export const login = async (req, res) => {
  try {
    const { email, password } = req.body || {};

    if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password || password.length > 128) {
      return res.status(400).json({
        success: false,
        message: 'Email and password are required.',
      });
    }

    const normalizedEmail = email.toLowerCase().trim();

    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (!user || !user.password) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password.',
      });
    }

    const isMatch = await comparePassword(password, user.password);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password.',
      });
    }

    // Preserve guest cart & safe returnTo across session regeneration
    const guestItems = Array.isArray(req.session.cart) ? req.session.cart : [];
    const savedReturnTo = isSafeRedirectPath(req.session.returnTo) ? req.session.returnTo : '/';
    await migrateGuestCart(user.id, guestItems);

    await regenerateSession(req);

    const displayName = getDisplayName(user);

    req.session.cart = [];
    req.session.userId = user.id;
    req.session.user = {
      id: user.id,
      name: displayName,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      avatarUrl: user.avatarUrl || null,
    };

    req.session.save((err) => {
      if (err) {
        console.error('Session save error on login:', err);
        return res.status(500).json({ success: false, message: 'Failed to establish session.' });
      }

      return res.status(200).json({
        success: true,
        message: 'Signed in successfully.',
        redirectUrl: savedReturnTo,
      });
    });
  } catch (error) {
    console.error('Login Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error during authentication.',
    });
  }
};

// POST /api/auth/logout
export const logout = (req, res) => {
  req.session.destroy((err) => {
    if (err) {
      console.error('Session destroy error:', err);
      return res.redirect('/profile');
    }

    res.clearCookie('roinax_sid', { path: '/' });
    res.clearCookie(CSRF_COOKIE_NAME, { path: '/' });

    if (req.xhr || req.headers.accept?.includes('application/json')) {
      return res.status(200).json({ success: true, redirectUrl: '/login' });
    }

    return res.redirect('/login');
  });
};

// ==========================================
// 2. EMAIL OTP REGISTRATION FLOW
// ==========================================

// POST /api/auth/send-signup-otp
export const sendSignupOtp = async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || typeof email !== 'string' || !isValidEmail(email)) {
      return res.status(400).json({ success: false, message: 'A valid email is required.' });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (existing) {
      return res.status(409).json({ success: false, message: 'An account with this email already exists.' });
    }

    const code = generateOTP();
    const hashedCode = hashOtp(normalizedEmail, code, 'SIGNUP');
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    clearOtpAttempts(normalizedEmail, 'SIGNUP');
    await prisma.otp.deleteMany({ where: { email: normalizedEmail, type: 'SIGNUP' } });
    const otpRecord = await prisma.otp.create({
      data: { email: normalizedEmail, code: hashedCode, type: 'SIGNUP', expiresAt },
    });

    try {
      await sendOtpEmail(normalizedEmail, code, 'Account Registration');
    } catch (mailError) {
      await prisma.otp.deleteMany({ where: { id: otpRecord.id } }).catch(() => {});
      throw mailError;
    }
    return res.status(200).json({ success: true, message: 'Verification OTP sent to your email.' });
  } catch (error) {
    console.error('Send Signup OTP Error:', error?.code || error?.name || 'Error', error?.message || '');
    const isTransient = error?.name === 'TimeoutError' || error?.code === 'P1001' || error?.code === 'ENOTFOUND' || error?.code === 'ETIMEDOUT';
    return res.status(isTransient ? 503 : 500).json({
      success: false,
      message: isTransient
        ? 'Verification service is temporarily unavailable. Please try again shortly.'
        : 'Failed to dispatch verification code.',
    });
  }
};

// POST /api/auth/verify-signup-otp
export const verifySignupOtp = async (req, res) => {
  try {
    const { name, firstName, lastName, email, password, otp } = req.body;
    if (!email || !password || !otp || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ success: false, message: 'All registration fields are required.' });
    }

    if (!isValidEmail(email)) {
      return res.status(400).json({ success: false, message: 'Please provide a valid email address.' });
    }

    if (password.length < 6 || password.length > 128) {
      return res.status(400).json({ success: false, message: 'Password must be between 6 and 128 characters.' });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const otpStr = String(otp).trim();
    if (!/^\d{6}$/.test(otpStr)) {
      return res.status(400).json({ success: false, message: 'Invalid or expired OTP code.' });
    }

    const record = await prisma.otp.findFirst({
      where: {
        email: normalizedEmail,
        code: hashOtp(normalizedEmail, otpStr, 'SIGNUP'),
        type: 'SIGNUP',
        expiresAt: { gt: new Date() },
      },
    });

    if (!record) {
      const locked = await recordOtpFailure(normalizedEmail, 'SIGNUP');
      if (locked) {
        return res.status(429).json({
          success: false,
          message: 'Too many invalid OTP attempts. Please request a new code.',
        });
      }
      return res.status(400).json({ success: false, message: 'Invalid or expired OTP code.' });
    }

    clearOtpAttempts(normalizedEmail, 'SIGNUP');

    // Parse single name string if separate first/last name were not provided
    let finalFirstName = firstName ? String(firstName).trim() : '';
    let finalLastName = lastName ? String(lastName).trim() : '';

    if (!finalFirstName && name) {
      const parts = String(name).trim().split(/\s+/);
      finalFirstName = parts[0] || 'User';
      finalLastName = parts.slice(1).join(' ') || '';
    }

    const passwordHash = await hashPassword(password, 12);
    const user = await prisma.user.create({
      data: {
        firstName: finalFirstName || 'User',
        lastName: finalLastName || null,
        email: normalizedEmail,
        password: passwordHash,
      },
    });

    await prisma.otp.deleteMany({ where: { email: normalizedEmail, type: 'SIGNUP' } });

    // Migrate guest cart and regenerate session ID
    const guestItems = Array.isArray(req.session.cart) ? req.session.cart : [];
    await migrateGuestCart(user.id, guestItems);
    await regenerateSession(req);

    const displayName = getDisplayName(user);

    req.session.cart = [];
    req.session.userId = user.id;
    req.session.user = {
      id: user.id,
      name: displayName,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      avatarUrl: null,
    };

    req.session.save((err) => {
      if (err) {
        console.error('Session save error on signup:', err);
        return res.status(500).json({ success: false, message: 'Account created, please sign in.' });
      }
      return res.status(201).json({
        success: true,
        message: 'Account registered and verified successfully.',
        redirectUrl: '/',
      });
    });
  } catch (error) {
    console.error('Verify Signup Error:', error);
    return res.status(500).json({ success: false, message: 'Account creation failed.' });
  }
};

// ==========================================
// 3. OTP FORGOT PASSWORD & RESET FLOW
// ==========================================

// POST /api/auth/forgot-password-otp
export const sendForgotOtp = async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || typeof email !== 'string' || !isValidEmail(email)) {
      return res.status(400).json({ success: false, message: 'A valid email is required.' });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (!user) {
      return res.status(200).json({ success: true, message: 'If registered, an OTP has been dispatched.' });
    }

    const code = generateOTP();
    const hashedCode = hashOtp(normalizedEmail, code, 'FORGOT_PASSWORD');
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    clearOtpAttempts(normalizedEmail, 'FORGOT_PASSWORD');
    await prisma.otp.deleteMany({ where: { email: normalizedEmail, type: 'FORGOT_PASSWORD' } });
    const otpRecord = await prisma.otp.create({
      data: { email: normalizedEmail, code: hashedCode, type: 'FORGOT_PASSWORD', expiresAt },
    });

    try {
      await sendOtpEmail(normalizedEmail, code, 'Password Reset');
    } catch (mailError) {
      await prisma.otp.deleteMany({ where: { id: otpRecord.id } }).catch(() => {});
      throw mailError;
    }
    return res.status(200).json({ success: true, message: 'Password reset code dispatched to email.' });
  } catch (error) {
    console.error('Send Forgot OTP Error:', error?.code || error?.name || 'Error', error?.message || '');
    const isTransient = error?.name === 'TimeoutError' || error?.code === 'P1001' || error?.code === 'ENOTFOUND' || error?.code === 'ETIMEDOUT';
    return res.status(isTransient ? 503 : 500).json({
      success: false,
      message: isTransient
        ? 'Password reset service is temporarily unavailable. Please try again shortly.'
        : 'Failed to dispatch reset code.',
    });
  }
};

// POST /api/auth/reset-password
export const resetPasswordWithOtp = async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body;
    if (
      !email || !otp || !newPassword ||
      typeof email !== 'string' || typeof newPassword !== 'string' ||
      !isValidEmail(email) || newPassword.length < 8 || newPassword.length > 128
    ) {
      return res.status(400).json({ success: false, message: 'Valid parameters required (min 8 chars).' });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const otpStr = String(otp).trim();
    if (!/^\d{6}$/.test(otpStr)) {
      return res.status(400).json({ success: false, message: 'Invalid or expired OTP code.' });
    }

    const record = await prisma.otp.findFirst({
      where: {
        email: normalizedEmail,
        code: hashOtp(normalizedEmail, otpStr, 'FORGOT_PASSWORD'),
        type: 'FORGOT_PASSWORD',
        expiresAt: { gt: new Date() },
      },
    });

    if (!record) {
      const locked = await recordOtpFailure(normalizedEmail, 'FORGOT_PASSWORD');
      if (locked) {
        return res.status(429).json({
          success: false,
          message: 'Too many invalid OTP attempts. Please request a new reset code.',
        });
      }
      return res.status(400).json({ success: false, message: 'Invalid or expired OTP code.' });
    }

    clearOtpAttempts(normalizedEmail, 'FORGOT_PASSWORD');

    const passwordHash = await hashPassword(newPassword, 12);
    await prisma.user.update({
      where: { email: normalizedEmail },
      data: { password: passwordHash },
    });

    await prisma.otp.deleteMany({ where: { email: normalizedEmail, type: 'FORGOT_PASSWORD' } });
    return res.status(200).json({ success: true, message: 'Password updated. Please sign in.' });
  } catch (error) {
    console.error('Reset Password Error:', error);
    return res.status(500).json({ success: false, message: 'Password reset failed.' });
  }
};

// ==========================================
// 4. IN-APP PASSWORD CHANGE (AUTHENTICATED)
// ==========================================

// POST /api/auth/change-password
export const changePassword = async (req, res) => {
  try {
    const userId = req.session?.userId;
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized session.' });

    const { currentPassword, newPassword } = req.body || {};
    if (
      typeof currentPassword !== 'string' || typeof newPassword !== 'string' ||
      !currentPassword || newPassword.length < 8 || newPassword.length > 128
    ) {
      return res.status(400).json({ success: false, message: 'Valid passwords required (min 8 chars).' });
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.password) {
      return res.status(400).json({ success: false, message: 'Account authenticated via Google OAuth.' });
    }

    const isMatch = await comparePassword(currentPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({ success: false, message: 'Current password is incorrect.' });
    }

    const passwordHash = await hashPassword(newPassword, 12);
    await prisma.user.update({
      where: { id: userId },
      data: { password: passwordHash },
    });

    return res.status(200).json({ success: true, message: 'Password updated successfully.' });
  } catch (error) {
    console.error('Change Password Error:', error);
    return res.status(500).json({ success: false, message: 'Server error updating password.' });
  }
};

// ==========================================
// 5. GOOGLE OAUTH PLATFORM INTEGRATION
// ==========================================

// GET /api/auth/google
export const googleAuthRedirect = (req, res) => {
  const mode = req.query.mode === 'signup' ? 'signup' : 'login';
  const nonce = crypto.randomBytes(32).toString('hex');
  const { client, callbackUrl } = getGoogleClient(req);

  req.session.oauthState = {
    nonce,
    mode,
    createdAt: Date.now(),
  };

  const url = client.generateAuthUrl({
    access_type: 'offline',
    scope: ['profile', 'email'],
    prompt: 'select_account',
    response_type: 'code',
    redirect_uri: callbackUrl,
    state: nonce,
  });

  req.session.save((err) => {
    if (err) {
      console.error('OAuth state save error:', err);
      return res.redirect('/login?error=oauth_state_error');
    }
    return res.redirect(url);
  });
};

// GET /api/auth/google/callback
export const googleAuthCallback = async (req, res) => {
  try {
    const { code, state } = req.query;
    if (!code || typeof code !== 'string') {
      return res.redirect('/login?error=oauth_missing_code');
    }

    const savedState = req.session?.oauthState;
    if (req.session) delete req.session.oauthState;

    const isFresh = savedState && typeof savedState.createdAt === 'number' &&
      Date.now() - savedState.createdAt < 10 * 60 * 1000;

    if (!isFresh || typeof state !== 'string' || !safeEquals(savedState.nonce, state)) {
      console.error('[SECURITY_ALERT] Invalid or expired OAuth state parameter.');
      return res.redirect('/login?error=oauth_invalid_state');
    }

    const mode = savedState.mode === 'signup' ? 'signup' : 'login';

    const { client, callbackUrl, clientId } = getGoogleClient(req);

    const { tokens } = await client.getToken({
      code,
      redirect_uri: callbackUrl,
    });
    client.setCredentials(tokens);

    const ticket = await client.verifyIdToken({
      idToken: tokens.id_token,
      audience: clientId,
    });

    const payload = ticket.getPayload();
    if (!payload || !payload.email || payload.email_verified !== true) {
      return res.redirect('/login?error=oauth_email_unverified');
    }

    const { sub: googleId, email, given_name, family_name, name, picture } = payload;
    const normalizedEmail = email.toLowerCase().trim();

    let user = await prisma.user.findFirst({
      where: {
        OR: [{ googleId }, { email: normalizedEmail }],
      },
    });

    if (!user && mode === 'login') {
      return res.redirect('/signup?error=account_not_found');
    }

    if (!user) {
      user = await prisma.user.create({
        data: {
          firstName: given_name || (name ? name.split(' ')[0] : 'User'),
          lastName: family_name || (name ? name.split(' ').slice(1).join(' ') : null),
          email: normalizedEmail,
          googleId,
          avatarUrl: picture || null,
        },
      });
    } else {
      const updates = {};
      if (!user.googleId) updates.googleId = googleId;
      if (!user.avatarUrl && picture) updates.avatarUrl = picture;
      if (!user.firstName && given_name) updates.firstName = given_name;
      if (!user.lastName && family_name) updates.lastName = family_name;

      if (Object.keys(updates).length > 0) {
        user = await prisma.user.update({
          where: { id: user.id },
          data: updates,
        });
      }
    }

    const guestItems = Array.isArray(req.session.cart) ? req.session.cart : [];
    const target = isSafeRedirectPath(req.session.returnTo) ? req.session.returnTo : '/';
    await migrateGuestCart(user.id, guestItems);
    await regenerateSession(req);

    const displayName = getDisplayName(user);

    req.session.cart = [];
    req.session.userId = user.id;
    req.session.user = {
      id: user.id,
      name: displayName,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      avatarUrl: user.avatarUrl || null,
    };

    req.session.save((err) => {
      if (err) console.error('OAuth session save error:', err);
      return res.redirect(target);
    });
  } catch (error) {
    console.error('Google OAuth Callback Error:', error);
    return res.redirect('/login?error=oauth_failed');
  }
};

// ==========================================
// 6. SESSION PROFILE & AVATAR UPDATES
// ==========================================

// PUT /api/auth/update-profile
export const updateProfile = async (req, res) => {
  try {
    const userId = req.session?.userId;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized session.' });
    }

    const { name, firstName, lastName, phone, dob, gender } = req.body || {};

    let updatedFirstName = typeof firstName === 'string' && firstName.trim() ? firstName.trim().slice(0, 80) : undefined;
    let updatedLastName = typeof lastName === 'string' ? (lastName.trim().slice(0, 80) || null) : undefined;

    // Fallback if client sent single name/fullName string
    if (!updatedFirstName && typeof name === 'string' && name.trim()) {
      const parts = name.trim().slice(0, 160).split(/\s+/);
      updatedFirstName = parts[0];
      updatedLastName = parts.slice(1).join(' ') || null;
    }

    let parsedDob = undefined;
    if (dob !== undefined) {
      if (!dob) {
        parsedDob = null;
      } else if (typeof dob === 'string') {
        const d = new Date(dob);
        if (Number.isNaN(d.getTime())) {
          return res.status(400).json({ success: false, message: 'Invalid date of birth.' });
        }
        parsedDob = d;
      } else {
        return res.status(400).json({ success: false, message: 'Invalid date of birth.' });
      }
    }

    const existingUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { avatarUrl: true },
    });

    let avatarUrl = undefined;

    if (req.file) {
      if (existingUser?.avatarUrl) {
        const oldPublicId = extractPublicId(existingUser.avatarUrl);
        if (oldPublicId) {
          await deleteFromCloudinary(oldPublicId);
        }
      }

      const uploadResult = await uploadToCloudinary(req.file.buffer, 'roinax_avatars');
      avatarUrl = uploadResult.secure_url;
    }

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        ...(updatedFirstName !== undefined && { firstName: updatedFirstName }),
        ...(updatedLastName !== undefined && { lastName: updatedLastName }),
        ...(phone !== undefined && { phone: typeof phone === 'string' && phone.trim() ? phone.trim().slice(0, 20) : null }),
        ...(parsedDob !== undefined && { dob: parsedDob }),
        ...(gender !== undefined && { gender: typeof gender === 'string' && gender.trim() ? gender.trim().slice(0, 30) : null }),
        ...(avatarUrl && { avatarUrl }),
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        dob: true,
        gender: true,
        avatarUrl: true,
      },
    });

    const displayName = getDisplayName(updatedUser);

    if (req.session.user) {
      req.session.user.name = displayName;
      req.session.user.firstName = updatedUser.firstName;
      req.session.user.lastName = updatedUser.lastName;
      if (updatedUser.avatarUrl) {
        req.session.user.avatarUrl = updatedUser.avatarUrl;
      }
    }

    req.session.save((err) => {
      if (err) console.error('Session update error:', err);
      return res.status(200).json({
        success: true,
        message: 'Profile updated successfully.',
        user: { ...updatedUser, name: displayName },
      });
    });
  } catch (error) {
    console.error('Update Profile Error:', error);
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ success: false, message: 'File too large. Maximum size is 2MB.' });
    }
    return res.status(500).json({
      success: false,
      message: 'Server error updating profile.',
    });
  }
};

// GET /api/auth/me
export const getMe = async (req, res) => {
  try {
    if (!req.session?.userId) {
      return res.status(200).json({
        success: true,
        authenticated: false,
        user: null,
      });
    }

    // Explicitly selects valid schema fields (no unknown `name` field)
    const user = await prisma.user.findUnique({
      where: { id: req.session.userId },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        phone: true,
        dob: true,
        gender: true,
        email: true,
        avatarUrl: true,
        createdAt: true,
      },
    });

    if (!user) {
      req.session.destroy();
      res.clearCookie('roinax_sid', { path: '/' });
      return res.status(200).json({
        success: true,
        authenticated: false,
        user: null,
      });
    }

    // Synthesize `name` so any legacy frontend scripts receiving `user.name` continue to function
    const userResponse = {
      ...user,
      name: getDisplayName(user),
    };

    return res.status(200).json({
      success: true,
      authenticated: true,
      user: userResponse,
    });
  } catch (error) {
    console.error('Get Me Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error checking session.',
    });
  }
};