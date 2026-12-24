import crypto from 'crypto';
import Razorpay from 'razorpay';
import prisma from '../lib/prisma.js';
import { sendOrderEmail, escapeHtml, isValidEmail, sanitizeHeaderValue } from '../lib/mailer.js';
import { PRODUCTS_CATALOG } from '../config/products.js';

// Helper: Resolve userId across Google OAuth and Local Session formats
const getSessionUserId = (req) => {
    return req.session?.userId || req.session?.user?.id || null;
};

const MAX_ITEM_QTY = 100;

// Helper: Resolve all cart items strictly against PRODUCTS_CATALOG and clamp quantities
const normalizeCatalogItems = (items) => {
    if (!Array.isArray(items)) return [];
    const normalized = [];
    for (const item of items) {
        const deviceId = typeof item?.deviceId === 'string' ? item.deviceId : '';
        const catalogItem = PRODUCTS_CATALOG[deviceId];
        if (!catalogItem) continue;
        const parsedQty = parseInt(item.quantity, 10);
        const quantity = Number.isNaN(parsedQty) ? 1 : Math.min(MAX_ITEM_QTY, Math.max(1, parsedQty));
        normalized.push({
            id: item.id,
            cartId: item.cartId,
            deviceId,
            productId: deviceId,
            name: catalogItem.name,
            price: Number(catalogItem.price),
            quantity,
        });
    }
    return normalized;
};

// Helper: Deterministic SHA-256 digest of exact (deviceId, price, quantity) line items
const computeCartDigest = (items) => {
    const canonical = [...items]
        .sort((a, b) => a.deviceId.localeCompare(b.deviceId))
        .map((i) => `${i.deviceId}:${Number(i.price)}:${Number(i.quantity)}`);
    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
};

// Bounded replay-protection tracking for verified Razorpay payment IDs (24h TTL)
const PAYMENT_REPLAY_TTL_MS = 24 * 60 * 60 * 1000;
const processedPayments = new Map();
const inFlightPayments = new Set();

const paymentCleanup = setInterval(() => {
    const now = Date.now();
    for (const [id, ts] of processedPayments) {
        if (now - ts > PAYMENT_REPLAY_TTL_MS) {
            processedPayments.delete(id);
        }
    }
}, 15 * 60 * 1000);
if (typeof paymentCleanup.unref === 'function') paymentCleanup.unref();

// Safe on-demand Razorpay instance with key sanitization
const getRazorpayClient = () => {
    const rawKeyId = process.env.RAZORPAY_KEY_ID;
    const rawSecret = process.env.RAZORPAY_KEY_SECRET;

    if (!rawKeyId || !rawSecret) {
        throw new Error('Razorpay credentials missing. Verify RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Render Environment.');
    }

    const key_id = String(rawKeyId).trim().replace(/^["']|["']$/g, '').replace(/[\r\n\t\s]/g, '');
    const key_secret = String(rawSecret).trim().replace(/^["']|["']$/g, '').replace(/[\r\n\t\s]/g, '');

    return {
        instance: new Razorpay({ key_id, key_secret }),
        key_id,
        key_secret
    };
};

// Helper: Format & dispatch twin emails via Gmail REST API
const dispatchOrderReceipts = async ({ customerEmail, shippingData, cartItems, grandTotal, subtotal, tax, paymentId, orderId }) => {
    const adminEmail = process.env.ADMIN_EMAIL || process.env.ADMIN_NOTIFICATION_EMAIL || process.env.GMAIL_USER;

    const safeFullName = escapeHtml(shippingData.fullName);
    const safeAddress = escapeHtml(shippingData.address);
    const safeCity = escapeHtml(shippingData.city);
    const safeState = escapeHtml(shippingData.state);
    const safePincode = escapeHtml(shippingData.pincode);
    const safePhone = escapeHtml(shippingData.phone);
    const safeGstin = shippingData.gstin ? escapeHtml(shippingData.gstin) : '';

    const itemsTableRows = cartItems.map((item, idx) => `
        <tr>
            <td style="padding: 10px; border-bottom: 1px solid #e5e7eb; color: #111827;">${idx + 1}. <strong>${escapeHtml(item.name)}</strong></td>
            <td style="padding: 10px; border-bottom: 1px solid #e5e7eb; text-align: center; color: #374151;">${item.quantity || 1}</td>
            <td style="padding: 10px; border-bottom: 1px solid #e5e7eb; text-align: right; color: #111827;">₹${(Number(item.price) * (item.quantity || 1)).toLocaleString('en-IN')}</td>
        </tr>
    `).join('');

    const sharedSummaryHtml = `
        <table style="width: 100%; border-collapse: collapse; font-size: 0.92rem; margin: 16px 0;">
            <thead>
                <tr style="background-color: #f1f5f9; text-align: left;">
                    <th style="padding: 10px; color: #334155;">Product</th>
                    <th style="padding: 10px; text-align: center; color: #334155;">Qty</th>
                    <th style="padding: 10px; text-align: right; color: #334155;">Total</th>
                </tr>
            </thead>
            <tbody>${itemsTableRows}</tbody>
        </table>

        <div style="border-top: 1px solid #e5e7eb; padding-top: 10px; text-align: right; font-size: 0.9rem; line-height: 1.6; color: #374151;">
            <div>Items Subtotal: <strong>₹${subtotal.toLocaleString('en-IN')}</strong></div>
            <div>GST (18% Statutory): <strong>₹${tax.toLocaleString('en-IN')}</strong></div>
            <div>Delivery / Shipping: <strong style="color: #53a922;">FREE</strong></div>
            <div style="font-size: 1.15rem; color: #151918; margin-top: 6px;">Total Paid: <strong style="color: #53a922;">₹${grandTotal.toLocaleString('en-IN')}</strong></div>
        </div>
    `;

    // 1. Customer Receipt Email
    const customerHtml = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 650px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 12px; background-color: #ffffff;">
            <div style="border-bottom: 2px solid #53a922; padding-bottom: 12px; margin-bottom: 18px;">
                <h2 style="color: #151918; margin: 0;">ROINAX <span style="color: #53a922;">GLOBAL</span></h2>
                <p style="color: #4b5563; font-size: 0.95rem; margin: 4px 0 0;">Order & Payment Confirmation</p>
            </div>

            <p style="font-size: 0.95rem; color: #374151; line-height: 1.5;">
                Hello <strong>${safeFullName}</strong>,<br/>
                We have received your payment of <strong>₹${grandTotal.toLocaleString('en-IN')}</strong>. Your order is confirmed and will be dispatched to your shipping address.
            </p>

            <div style="background: #f8fafc; border: 1px solid #e2e8f0; padding: 12px 16px; border-radius: 8px; margin: 16px 0; font-size: 0.88rem;">
                <p style="margin: 2px 0;"><strong>Payment ID:</strong> <code>${escapeHtml(paymentId)}</code></p>
                <p style="margin: 2px 0;"><strong>Order Reference:</strong> <code>${escapeHtml(orderId)}</code></p>
            </div>

            <h3 style="color: #111827; font-size: 1rem; margin-bottom: 6px;">Items Purchased:</h3>
            ${sharedSummaryHtml}

            <h3 style="color: #111827; font-size: 1rem; margin: 20px 0 6px;">Delivery Destination:</h3>
            <div style="background: #f9fafb; padding: 12px 16px; border-radius: 8px; font-size: 0.88rem; color: #374151; line-height: 1.5;">
                <strong>${safeFullName}</strong><br/>
                ${safeAddress}<br/>
                ${safeCity}, ${safeState} - ${safePincode}<br/>
                Contact: ${safePhone}
            </div>

            <p style="font-size: 0.8rem; color: #9ca3af; text-align: center; margin-top: 24px;">
                If you have questions regarding shipment dispatch, contact us at ${escapeHtml(adminEmail || 'roinaxglobal@gmail.com')}.
            </p>
        </div>
    `;

    // 2. Store Owner / Admin Alert Email
    const adminHtml = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 650px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 12px; background-color: #ffffff;">
            <div style="border-bottom: 2px solid #53a922; padding-bottom: 12px; margin-bottom: 18px;">
                <h2 style="color: #151918; margin: 0;">ROINAX <span style="color: #53a922;">GLOBAL</span></h2>
                <span style="background: #dcfce7; color: #15803d; padding: 4px 10px; border-radius: 999px; font-size: 0.75rem; font-weight: 700;">NEW PAID DISPATCH ORDER</span>
            </div>

            <div style="background: #f8fafc; border: 1px solid #e2e8f0; padding: 12px 16px; border-radius: 8px; margin-bottom: 16px; font-size: 0.9rem;">
                <p style="margin: 2px 0;"><strong>Paid Amount:</strong> <span style="color: #16a34a; font-weight: 800; font-size: 1.1rem;">₹${grandTotal.toLocaleString('en-IN')}</span></p>
                <p style="margin: 2px 0;"><strong>Customer Email:</strong> ${escapeHtml(customerEmail)}</p>
                <p style="margin: 2px 0;"><strong>Razorpay Payment ID:</strong> <code>${escapeHtml(paymentId)}</code></p>
            </div>

            <h3 style="color: #111827; font-size: 1rem; margin-bottom: 6px;">Customer & Shipping Address:</h3>
            <div style="background: #f9fafb; padding: 12px 16px; border-radius: 8px; font-size: 0.88rem; color: #374151; line-height: 1.5; margin-bottom: 16px;">
                <strong>Name:</strong> ${safeFullName}<br/>
                <strong>Phone:</strong> ${safePhone}<br/>
                <strong>Email:</strong> ${escapeHtml(customerEmail)}<br/>
                <strong>Full Address:</strong> ${safeAddress}, ${safeCity}, ${safeState} - ${safePincode}<br/>
                ${safeGstin ? `<strong>GSTIN:</strong> ${safeGstin}<br/>` : ''}
            </div>

            <h3 style="color: #111827; font-size: 1rem; margin-bottom: 6px;">Products to Dispatch:</h3>
            ${sharedSummaryHtml}
        </div>
    `;

    await sendOrderEmail({
        to: customerEmail,
        replyTo: adminEmail,
        subject: `Order Confirmed: ₹${grandTotal.toLocaleString('en-IN')} - ROINAX Global`,
        html: customerHtml,
    });

    if (adminEmail) {
        await sendOrderEmail({
            to: adminEmail,
            replyTo: customerEmail,
            subject: sanitizeHeaderValue(`[NEW ORDER] ₹${grandTotal.toLocaleString('en-IN')} from ${shippingData.fullName}`),
            html: adminHtml,
        });
    }
};

// GET /api/cart
export const getCart = async (req, res) => {
    try {
        const userId = getSessionUserId(req);

        if (userId) {
            let cart = await prisma.cart.findUnique({
                where: { userId },
                include: { items: true }
            });

            if (!cart) {
                cart = await prisma.cart.create({
                    data: { userId },
                    include: { items: true }
                });
            }

            return res.status(200).json({
                success: true,
                items: normalizeCatalogItems(cart.items || [])
            });
        }

        const guestItems = normalizeCatalogItems(Array.isArray(req.session?.cart) ? req.session.cart : []);
        return res.status(200).json({
            success: true,
            items: guestItems
        });
    } catch (error) {
        console.error('[CART_GET_ERROR]:', error);
        return res.status(500).json({ success: false, message: 'Server error retrieving cart.' });
    }
};

// POST /api/cart/add
export const addCartItem = async (req, res) => {
    try {
        const userId = getSessionUserId(req);
        const { deviceId, quantity = 1 } = req.body || {};

        if (typeof deviceId !== 'string' || !deviceId.trim()) {
            return res.status(400).json({ success: false, message: 'Product ID is required.' });
        }

        const cleanDeviceId = deviceId.trim();

        // Authoritative server lookup (ignores client prices and names completely)
        const product = PRODUCTS_CATALOG[cleanDeviceId];
        if (!product) {
            return res.status(400).json({ success: false, message: 'Invalid or unknown product.' });
        }

        const parsedQty = parseInt(quantity, 10);
        if (Number.isNaN(parsedQty) || parsedQty < 1 || parsedQty > MAX_ITEM_QTY) {
            return res.status(400).json({ success: false, message: `Quantity must be between 1 and ${MAX_ITEM_QTY}.` });
        }

        const itemPrice = Number(product.price);
        const itemName = product.name;
        const itemQty = parsedQty;

        // A. Logged-in User (Supabase Postgres)
        if (userId) {
            const cart = await prisma.cart.upsert({
                where: { userId },
                update: {},
                create: { userId }
            });

            const existingItem = await prisma.cartItem.findFirst({
                where: {
                    cartId: cart.id,
                    deviceId: cleanDeviceId
                }
            });

            let item;
            if (existingItem) {
                const nextQty = Math.min(MAX_ITEM_QTY, existingItem.quantity + itemQty);
                item = await prisma.cartItem.update({
                    where: { id: existingItem.id },
                    data: {
                        quantity: nextQty,
                        price: itemPrice,
                        name: itemName
                    }
                });
            } else {
                item = await prisma.cartItem.create({
                    data: {
                        cartId: cart.id,
                        deviceId: cleanDeviceId,
                        productId: cleanDeviceId,
                        name: itemName,
                        price: itemPrice,
                        quantity: itemQty
                    }
                });
            }

            const updatedCart = await prisma.cart.findUnique({
                where: { id: cart.id },
                include: { items: true }
            });

            return res.status(200).json({
                success: true,
                items: normalizeCatalogItems(updatedCart?.items || [item])
            });
        }

        // B. Guest User (PrismaSessionStore)
        if (!Array.isArray(req.session.cart)) {
            req.session.cart = [];
        }

        const existingIndex = req.session.cart.findIndex(i => i.deviceId === cleanDeviceId);
        if (existingIndex > -1) {
            req.session.cart[existingIndex].quantity = Math.min(
                MAX_ITEM_QTY,
                (parseInt(req.session.cart[existingIndex].quantity, 10) || 0) + itemQty
            );
            req.session.cart[existingIndex].price = itemPrice;
            req.session.cart[existingIndex].name = itemName;
        } else {
            req.session.cart.push({
                deviceId: cleanDeviceId,
                name: itemName,
                price: itemPrice,
                quantity: itemQty
            });
        }

        req.session.save((err) => {
            if (err) {
                console.error('[GUEST_SESSION_SAVE_ERROR]:', err);
                return res.status(500).json({ success: false, message: 'Could not persist basket.' });
            }
            return res.status(200).json({ success: true, items: normalizeCatalogItems(req.session.cart) });
        });

    } catch (error) {
        console.error('[CART_ADD_ERROR]:', error);
        return res.status(500).json({ success: false, message: 'Failed to add item to basket.' });
    }
};

// POST /api/cart/update-qty
export const updateCartItemQty = async (req, res) => {
    try {
        const userId = getSessionUserId(req);
        const { deviceId, quantity } = req.body || {};

        if (typeof deviceId !== 'string' || !deviceId.trim()) {
            return res.status(400).json({ success: false, message: 'Invalid product ID.' });
        }

        const cleanDeviceId = deviceId.trim();
        const targetQty = parseInt(quantity, 10);

        if (Number.isNaN(targetQty) || targetQty > MAX_ITEM_QTY) {
            return res.status(400).json({ success: false, message: `Quantity must be at most ${MAX_ITEM_QTY}.` });
        }

        const catalogItem = targetQty > 0 ? PRODUCTS_CATALOG[cleanDeviceId] : null;
        if (targetQty > 0 && !catalogItem) {
            return res.status(400).json({ success: false, message: 'Invalid or unknown product.' });
        }

        if (userId) {
            const cart = await prisma.cart.findUnique({ where: { userId } });
            if (!cart) return res.status(404).json({ success: false, message: 'Cart not found' });

            if (targetQty <= 0) {
                await prisma.cartItem.deleteMany({
                    where: { cartId: cart.id, deviceId: cleanDeviceId }
                });
            } else {
                const existing = await prisma.cartItem.findFirst({
                    where: { cartId: cart.id, deviceId: cleanDeviceId }
                });
                if (existing) {
                    await prisma.cartItem.update({
                        where: { id: existing.id },
                        data: {
                            quantity: targetQty,
                            price: Number(catalogItem.price),
                            name: catalogItem.name,
                        }
                    });
                }
            }
            return res.status(200).json({ success: true });
        }

        if (!Array.isArray(req.session.cart)) req.session.cart = [];

        if (targetQty <= 0) {
            req.session.cart = req.session.cart.filter(i => i.deviceId !== cleanDeviceId);
        } else {
            const item = req.session.cart.find(i => i.deviceId === cleanDeviceId);
            if (item) {
                item.quantity = targetQty;
                item.price = Number(catalogItem.price);
                item.name = catalogItem.name;
            }
        }

        req.session.save((err) => {
            if (err) return res.status(500).json({ success: false });
            return res.status(200).json({ success: true });
        });
    } catch (error) {
        console.error('[CART_UPDATE_QTY_ERROR]:', error);
        return res.status(500).json({ success: false, message: 'Update failed.' });
    }
};

// DELETE /api/cart/item/:deviceId
export const removeCartItem = async (req, res) => {
    try {
        const userId = getSessionUserId(req);
        const { deviceId } = req.params;

        if (userId) {
            const cart = await prisma.cart.findUnique({ where: { userId } });
            if (cart) {
                await prisma.cartItem.deleteMany({
                    where: { cartId: cart.id, deviceId: String(deviceId) }
                });
            }
            return res.status(200).json({ success: true });
        }

        if (Array.isArray(req.session?.cart)) {
            req.session.cart = req.session.cart.filter(i => i.deviceId !== String(deviceId));
            req.session.save((err) => {
                if (err) return res.status(500).json({ success: false });
                return res.status(200).json({ success: true });
            });
        } else {
            return res.status(200).json({ success: true });
        }
    } catch (error) {
        console.error('[CART_REMOVE_ERROR]:', error);
        return res.status(500).json({ success: false, message: 'Item removal failed.' });
    }
};

// DELETE /api/cart/clear
export const clearCart = async (req, res) => {
    try {
        const userId = getSessionUserId(req);

        if (userId) {
            const cart = await prisma.cart.findUnique({ where: { userId } });
            if (cart) {
                await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
            }
        }

        req.session.cart = [];
        req.session.save((err) => {
            if (err) return res.status(500).json({ success: false });
            return res.status(200).json({ success: true });
        });
    } catch (error) {
        console.error('[CART_CLEAR_ERROR]:', error);
        return res.status(500).json({ success: false, message: 'Failed to clear basket.' });
    }
};

// POST /api/cart/create-order
export const createPaymentOrder = async (req, res) => {
    try {
        const userId = getSessionUserId(req);
        if (!userId) {
            return res.status(401).json({ success: false, message: 'Please sign in to proceed with checkout.' });
        }

        const cart = await prisma.cart.findUnique({
            where: { userId },
            include: { items: true }
        });
        const rawItems = cart?.items || [];
        const verifiedItems = normalizeCatalogItems(rawItems);

        if (verifiedItems.length === 0 || verifiedItems.length !== rawItems.length) {
            return res.status(400).json({
                success: false,
                message: verifiedItems.length === 0
                    ? 'Your basket is currently empty.'
                    : 'Your cart contains an invalid product. Please review your cart.'
            });
        }

        // Always calculate subtotal against the authoritative server catalog
        const subtotal = verifiedItems.reduce((acc, item) => acc + (item.price * item.quantity), 0);

        const tax = Math.round(subtotal * 0.18);
        const grandTotal = subtotal + tax;

        // Razorpay amounts must strictly be an integer in paise
        const totalPaise = Math.round(grandTotal * 100);

        if (totalPaise <= 0) {
            return res.status(400).json({ success: false, message: 'Invalid payment amount.' });
        }

        const cartDigest = computeCartDigest(verifiedItems);
        const { instance: razorpay, key_id } = getRazorpayClient();

        const razorpayOrder = await razorpay.orders.create({
            amount: totalPaise,
            currency: 'INR',
            receipt: `rcpt_${Date.now().toString().slice(-8)}`,
            notes: {
                userId: String(userId),
                cartDigest,
            },
        });

        // Bind exact snapshotted products, quantities, digest, and total to the user's server-side session
        req.session.pendingRazorpayOrder = {
            orderId: razorpayOrder.id,
            amount: razorpayOrder.amount,
            currency: razorpayOrder.currency,
            cartDigest,
            items: verifiedItems.map(({ deviceId, name, price, quantity }) => ({
                deviceId,
                name,
                price,
                quantity,
            })),
            createdAt: Date.now(),
        };

        return req.session.save((err) => {
            if (err) {
                console.error('[ORDER_SESSION_SAVE_ERROR]:', err);
                return res.status(500).json({ success: false, message: 'Could not initialize order session.' });
            }
            return res.status(200).json({
                success: true,
                orderId: razorpayOrder.id,
                amount: razorpayOrder.amount,
                currency: razorpayOrder.currency,
                key: key_id
            });
        });
    } catch (error) {
        console.error('[RAZORPAY_CREATE_ORDER_ERROR]:', {
            statusCode: error.statusCode,
            error: error.error,
            message: error.message
        });

        const clientMessage = error.statusCode === 401
            ? 'Gateway Authentication Failed: Please verify RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET.'
            : (error.error?.description || 'Could not initialize payment gateway.');

        return res.status(error.statusCode || 500).json({
            success: false,
            message: clientMessage
        });
    }
};

// POST /api/cart/verify-payment
export const verifyPaymentAndNotify = async (req, res) => {
    let lockPaymentId = null;
    try {
        const userId = getSessionUserId(req);
        if (!userId) {
            return res.status(401).json({ success: false, message: 'Authentication required to verify payment.' });
        }

        const {
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature,
            shippingData
        } = req.body || {};

        if (
            typeof razorpay_order_id !== 'string' || !razorpay_order_id.trim() ||
            typeof razorpay_payment_id !== 'string' || !razorpay_payment_id.trim() ||
            typeof razorpay_signature !== 'string' || !razorpay_signature.trim() ||
            !shippingData || typeof shippingData !== 'object' || Array.isArray(shippingData)
        ) {
            return res.status(400).json({ success: false, message: 'Missing payment verification parameters.' });
        }

        const orderId = razorpay_order_id.trim();
        const paymentId = razorpay_payment_id.trim();
        const signature = razorpay_signature.trim();

        const requiredShipping = ['fullName', 'email', 'phone', 'address', 'city', 'state', 'pincode'];
        for (const field of requiredShipping) {
            if (typeof shippingData[field] !== 'string' || !shippingData[field].trim()) {
                return res.status(400).json({ success: false, message: 'Please complete all required shipping details.' });
            }
        }

        const customerEmail = shippingData.email.trim().toLowerCase();
        if (!isValidEmail(customerEmail)) {
            return res.status(400).json({ success: false, message: 'Please provide a valid email address.' });
        }

        const sanitizedShipping = {
            fullName: shippingData.fullName.trim().slice(0, 120),
            email: customerEmail,
            phone: shippingData.phone.trim().slice(0, 20),
            address: shippingData.address.trim().slice(0, 400),
            city: shippingData.city.trim().slice(0, 100),
            state: shippingData.state.trim().slice(0, 100),
            pincode: shippingData.pincode.trim().slice(0, 10),
            gstin: typeof shippingData.gstin === 'string' ? shippingData.gstin.trim().slice(0, 20) : '',
        };

        // Prevent replay attacks and concurrent double submissions
        if (processedPayments.has(paymentId) || inFlightPayments.has(paymentId)) {
            return res.status(409).json({ success: false, message: 'This payment has already been processed.' });
        }

        const { instance: razorpay, key_secret } = getRazorpayClient();

        // 1. Authenticate HMAC SHA256 Signature using constant-time comparison (prevents timing attacks)
        const body = `${orderId}|${paymentId}`;
        const expectedSignature = crypto
            .createHmac('sha256', key_secret)
            .update(body)
            .digest('hex');

        const expectedBuffer = Buffer.from(expectedSignature, 'utf8');
        const clientBuffer = Buffer.from(signature, 'utf8');

        if (expectedBuffer.length !== clientBuffer.length || !crypto.timingSafeEqual(expectedBuffer, clientBuffer)) {
            console.error('[SECURITY_ALERT] Invalid signature detected for payment:', paymentId);
            return res.status(400).json({ success: false, message: 'Payment verification failed: invalid signature.' });
        }

        // 2. Verify pending order binding in session (when present)
        const pendingOrder = req.session?.pendingRazorpayOrder;
        if (!pendingOrder || pendingOrder.orderId !== orderId) {
            console.error('[SECURITY_ALERT] Order mismatch or missing pending session order:', orderId);
            return res.status(400).json({ success: false, message: 'Order verification failed. Please retry checkout.' });
        }

        inFlightPayments.add(paymentId);
        lockPaymentId = paymentId;

        // 3. Retrieve cart items and verify exact product/quantity match against the order snapshot
        const cart = await prisma.cart.findUnique({
            where: { userId },
            include: { items: true }
        });
        const currentItems = normalizeCatalogItems(cart?.items || []);

        if (currentItems.length === 0) {
            return res.status(400).json({ success: false, message: 'Your basket is empty or this order was already completed.' });
        }

        const currentDigest = computeCartDigest(currentItems);
        const snapshotItems = normalizeCatalogItems(pendingOrder.items || []);
        const snapshotDigest = computeCartDigest(snapshotItems);

        if (
            snapshotItems.length === 0 ||
            currentDigest !== pendingOrder.cartDigest ||
            snapshotDigest !== pendingOrder.cartDigest
        ) {
            console.error('[SECURITY_ALERT] Cart contents modified between order creation and payment verification:', orderId);
            return res.status(400).json({
                success: false,
                message: 'Your cart changed after initiating payment. Please contact support with your Payment ID if charged.'
            });
        }

        const verifiedItems = snapshotItems;
        const subtotal = verifiedItems.reduce((acc, item) => acc + (item.price * item.quantity), 0);
        const tax = Math.round(subtotal * 0.18);
        const grandTotal = subtotal + tax;
        const expectedPaise = Math.round(grandTotal * 100);

        // 4. Authoritatively verify order ownership, product digest, payment status, and amount via Razorpay API
        const [rzpOrder, rzpPayment] = await Promise.all([
            razorpay.orders.fetch(orderId),
            razorpay.payments.fetch(paymentId),
        ]);

        if (rzpOrder?.notes?.userId !== String(userId)) {
            console.error('[SECURITY_ALERT] Razorpay order ownership mismatch:', orderId);
            return res.status(403).json({ success: false, message: 'Payment order does not belong to this account.' });
        }

        if (
            !rzpPayment ||
            rzpPayment.order_id !== orderId ||
            rzpOrder?.notes?.cartDigest !== pendingOrder.cartDigest ||
            !['captured', 'authorized'].includes(rzpPayment.status) ||
            rzpPayment.currency !== 'INR' ||
            Number(rzpPayment.amount) !== expectedPaise ||
            Number(rzpOrder.amount) !== expectedPaise ||
            Number(pendingOrder.amount) !== expectedPaise
        ) {
            console.error('[SECURITY_ALERT] Razorpay payment verification mismatch:', {
                orderId,
                paymentId,
                status: rzpPayment?.status,
                paymentAmount: rzpPayment?.amount,
                orderAmount: rzpOrder?.amount,
                expectedPaise,
            });
            return res.status(400).json({ success: false, message: 'Payment details do not match order total.' });
        }

        // Mark payment consumed BEFORE dispatching emails / wiping cart to prevent replay
        if (processedPayments.size >= 50000) {
            const oldestKey = processedPayments.keys().next().value;
            if (oldestKey !== undefined) processedPayments.delete(oldestKey);
        }
        processedPayments.set(paymentId, Date.now());
        delete req.session.pendingRazorpayOrder;

        // 5. Wipe Basket After Confirmed Payment
        if (cart) {
            await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
        }

        // 6. Dispatch separate notifications to customer and ADMIN_EMAIL
        try {
            await dispatchOrderReceipts({
                customerEmail,
                shippingData: sanitizedShipping,
                cartItems: verifiedItems,
                grandTotal,
                subtotal,
                tax,
                paymentId,
                orderId
            });
        } catch (mailErr) {
            console.error('[ORDER_EMAIL_DISPATCH_ERROR]:', mailErr);
        }

        req.session.cart = [];
        req.session.save((err) => {
            if (err) console.error('[POST_PAY_SESSION_SAVE_ERROR]:', err);
            return res.status(200).json({
                success: true,
                message: 'Payment verified and receipts dispatched.'
            });
        });

    } catch (error) {
        console.error('[PAYMENT_VERIFY_ERROR]:', error);
        return res.status(500).json({ success: false, message: 'Server error processing payment verification.' });
    } finally {
        if (lockPaymentId) {
            inFlightPayments.delete(lockPaymentId);
        }
    }
};