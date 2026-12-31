import express from 'express';
import crypto from 'crypto';
import helmet from 'helmet';
import session from 'express-session';
import path from 'path';
import { fileURLToPath } from 'url';
import expressLayouts from 'express-ejs-layouts';

import prisma from './lib/prisma.js';
import { ResilientPrismaSessionStore } from './lib/session-store.js';
import { csrfProtection } from './middleware/security.middleware.js';
import authRoutes from './routes/auth.routes.js';
import pageRoutes from './routes/page.routes.js';
import cartRoutes from './routes/cart.routes.js';
import contactRoutes from './routes/contact.routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// Trust proxy for reverse proxies like Render / Cloudflare
app.set('trust proxy', 1);

// Security headers
app.use(helmet({ contentSecurityPolicy: false }));

// Body parsers
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Silence favicon 404
app.get('/favicon.ico', (req, res) => res.status(204).end());

const isProd = process.env.NODE_ENV === 'production';

// Static assets (CSS, client JS, images) with safe browser caching in production
app.use(express.static(path.join(process.cwd(), 'public'), {
  maxAge: isProd ? '1h' : 0,
  setHeaders: (res, filePath) => {
    if (isProd && filePath.includes(`${path.sep}assets${path.sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
  },
}));

// Serve strictly browser-side Three.js build & addons from local npm package
app.use('/vendor/three/build', express.static(path.join(process.cwd(), 'node_modules/three/build'), {
  maxAge: isProd ? '1d' : 0,
}));
app.use('/vendor/three/jsm', express.static(path.join(process.cwd(), 'node_modules/three/examples/jsm'), {
  maxAge: isProd ? '1d' : 0,
}));

// View engine setup
app.use(expressLayouts);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '../views'));
app.set('layout', 'layouts/base');

// 1. Session middleware MUST run before ANY routes are mounted

let sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret || sessionSecret.length < 16) {
  if (isProd) {
    throw new Error('[SECURITY] SESSION_SECRET must be set and at least 16 characters in production.');
  }
  console.warn('[SECURITY] SESSION_SECRET missing or short in development; using ephemeral random secret.');
  sessionSecret = crypto.randomBytes(32).toString('hex');
}

app.use(
  session({
    name: 'roinax_sid',
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    store: new ResilientPrismaSessionStore(prisma, {
      checkPeriod: 2 * 60 * 1000, // Prunes expired sessions every 2 minutes
      dbRecordIdIsSessionId: true,
      dbRecordIdFunction: undefined,
    }),
    cookie: {
      httpOnly: true,
      secure: isProd, // Must be FALSE on http://localhost:3000
      sameSite: 'lax',
      maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
    },
  })
);

// 2. CSRF protection (HttpOnly SameSite=Lax cookie + Origin check + token verification)
app.use(csrfProtection);

// 3. Session-backed flash helper (ensures /profile error & success alerts persist across redirects)
app.use((req, res, next) => {
  if (req.session) {
    req.flash = (type, msg) => {
      if (!req.session.flash || typeof req.session.flash !== 'object') {
        req.session.flash = {};
      }
      if (msg !== undefined) {
        if (!Array.isArray(req.session.flash[type])) {
          req.session.flash[type] = [];
        }
        req.session.flash[type].push(msg);
        return req.session.flash[type];
      }
      const msgs = Array.isArray(req.session.flash[type]) ? req.session.flash[type] : [];
      delete req.session.flash[type];
      return msgs;
    };
  }
  next();
});

// 4. Global locals middleware (makes session state available across all EJS templates)
app.use((req, res, next) => {
  res.locals.user = req.session?.user || null;
  res.locals.userId = req.session?.userId || null;
  next();
});

// 3. Mount Routes (All receive parsed sessions)
app.use('/api/auth', authRoutes);
app.use('/api/cart', cartRoutes);
app.use('/api/contact', contactRoutes);
app.use('/', pageRoutes); // Handles all page views including /profile and forms

const wantsJsonResponse = (req) =>
  Boolean(
    req.xhr ||
    req.path?.startsWith('/api/') ||
    req.originalUrl?.startsWith('/api/') ||
    req.headers.accept?.includes('application/json')
  );

// 404 Catch-All Handler
app.use((req, res) => {
  res.status(404);

  if (wantsJsonResponse(req)) {
    return res.json({
      success: false,
      message: 'Resource not found or endpoint does not exist.',
    });
  }

  return res.render('pages/404', {
    layout: false,
    title: '404 - Page Not Found | ROINAX Global',
    path: req.originalUrl,
  });
});

// Final 500 Error Handler
app.use((err, req, res, next) => {
  console.error('[SERVER_ERROR]:', err?.code || err?.type || err?.name || 'Error', err?.message || '');
  const status = err.status || 500;

  if (wantsJsonResponse(req)) {
    const clientMessage =
      err?.type === 'entity.parse.failed'
        ? 'Invalid JSON request payload.'
        : (status >= 500 ? 'Internal server error.' : (err.message || 'Request failed.'));

    return res.status(status).json({
      success: false,
      message: clientMessage,
    });
  }

  return res.status(status).render('pages/404', {
    layout: false,
    title: '500 - Server Error | ROINAX Global',
    path: req.originalUrl,
  });
});

export default app;