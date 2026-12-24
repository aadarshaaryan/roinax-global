import express from 'express';
import { handleContactEnquiry } from '../controllers/contact.controller.js';
import { createRateLimiter } from '../middleware/security.middleware.js';

const router = express.Router();

const contactLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: 'Too many inquiries submitted. Please wait a few minutes or contact us on WhatsApp.',
});

router.post('/send', contactLimiter, handleContactEnquiry);

export default router;