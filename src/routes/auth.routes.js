import express from 'express';
import { uploadAvatar } from '../lib/cloudinary.js';
import { createRateLimiter, verifyMultipartCsrf } from '../middleware/security.middleware.js';
import {
    login,
    logout,
    sendSignupOtp,
    verifySignupOtp,
    sendForgotOtp,
    resetPasswordWithOtp,
    changePassword,
    googleAuthRedirect,
    googleAuthCallback,
    updateProfile,
    getMe
} from '../controllers/auth.controller.js';

const router = express.Router();

const loginLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: 'Too many sign-in attempts. Please wait 15 minutes and try again.',
});

const otpDispatchIpLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: 'Too many verification code requests. Please wait before trying again.',
});

const otpDispatchEmailLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 3,
    keyFn: (req) => `otp_email:${typeof req.body?.email === 'string' ? req.body.email.toLowerCase().trim() : (req.ip || 'unknown')}`,
    message: 'Too many verification codes requested for this email. Please wait before trying again.',
});

const otpVerifyLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: 'Too many verification attempts. Please wait 15 minutes and try again.',
});

const passwordChangeLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: 'Too many password change attempts. Please try again later.',
});

router.get('/me', getMe);

// Attach multer upload middleware + deferred multipart CSRF check
router.put('/update-profile', (req, res, next) => {
    uploadAvatar.single('avatar')(req, res, (err) => {
        if (err) {
            console.error('Multer upload error:', err);
            return res.status(400).json({ success: false, message: err.message });
        }
        next();
    });
}, verifyMultipartCsrf, updateProfile);

router.post('/login', loginLimiter, login);
router.post('/logout', logout);
router.post('/send-signup-otp', otpDispatchIpLimiter, otpDispatchEmailLimiter, sendSignupOtp);
router.post('/verify-signup-otp', otpVerifyLimiter, verifySignupOtp);
router.post('/forgot-password-otp', otpDispatchIpLimiter, otpDispatchEmailLimiter, sendForgotOtp);
router.post('/reset-password', otpVerifyLimiter, resetPasswordWithOtp);
router.post('/change-password', passwordChangeLimiter, changePassword);
router.get('/google', googleAuthRedirect);
router.get('/google/callback', googleAuthCallback);

export default router;