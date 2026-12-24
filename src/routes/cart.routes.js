import express from 'express';
import { createRateLimiter } from '../middleware/security.middleware.js';
import {
    getCart,
    addCartItem,
    updateCartItemQty,
    removeCartItem,
    clearCart,
    createPaymentOrder,
    verifyPaymentAndNotify
} from '../controllers/cart.controller.js';

const router = express.Router();

const paymentLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 15,
    message: 'Too many payment requests. Please wait a few minutes and try again.',
});

// Cart management
router.get('/', getCart);
router.post('/add', addCartItem);
router.post('/update-qty', updateCartItemQty);
router.delete('/item/:deviceId', removeCartItem);
router.delete('/clear', clearCart);

// Gateway payment endpoints
router.post('/create-order', paymentLimiter, createPaymentOrder);
router.post('/verify-payment', paymentLimiter, verifyPaymentAndNotify);

export default router;