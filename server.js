require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

const WIPAY_ACCOUNT_NUMBER = process.env.WIPAY_ACCOUNT_NUMBER || '';
const WIPAY_API_KEY = process.env.WIPAY_API_KEY || '';
const WIPAY_ENVIRONMENT = (process.env.WIPAY_ENVIRONMENT || 'sandbox').toLowerCase();
const WIPAY_FEE_STRUCTURE = process.env.WIPAY_FEE_STRUCTURE || 'customer_pay';
const WIPAY_API_URL = (
    process.env.WIPAY_API_URL || 'https://jm.wipayfinancial.com/plugins/payments/request'
).replace(/\/+$/, '');
const APP_BASE_URL = (process.env.APP_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const DEFAULT_WHATSAPP_NUMBER = '18768668798';

// In-memory store for pending orders (swap for Firestore/DB if needed across multiple instances)
const pendingOrders = new Map();

// Middleware
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Serve static frontend files (HTML, CSS, JS, images, videos)
app.use(express.static(path.join(__dirname)));

function parsePriceToNumber(priceValue) {
    if (typeof priceValue === 'number') {
        return Number.isFinite(priceValue) ? priceValue : 0;
    }
    const cleaned = String(priceValue || '').replace(/[^0-9.]/g, '');
    const parsed = parseFloat(cleaned);
    return Number.isFinite(parsed) ? parsed : 0;
}

function buildWhatsAppRedirectUrl(order, paymentMeta = {}) {
    const waNumber = (order.whatsappNumber || DEFAULT_WHATSAPP_NUMBER).replace(/\D/g, '') || DEFAULT_WHATSAPP_NUMBER;
    const txRef = paymentMeta.transactionId || order.transactionId || order.orderId;
    let text = '';

    if (order.orderType === 'event_deposit') {
        text = `Hello Island Vibe Seafood, I would like to book the event space:\n\n`;
        text += `*Event Type:* ${order.eventType || 'Event Space'}\n`;
        text += `*Full Name:* ${order.customerName || ''}\n`;
        text += `*Phone Number:* ${order.customerPhone || ''}\n`;
        text += `*Event Date:* ${order.eventDate || ''}\n`;
        text += `*Estimated Guests:* ${order.estimatedGuests || ''}\n\n`;
        text += `*Package:* ${order.packageName || 'Space Rental Only (JMD $45,000)'}\n`;
        text += `*Order Ref:* ${order.orderId}\n`;
        if (txRef && txRef !== order.orderId) {
            text += `*WiPay Transaction ID:* ${txRef}\n`;
        }
        text += `*Payment Status: Paid via WiPay*`;
    } else {
        text = `Hello Island Vibe Seafood, I would like to place an order:\n`;
        text += `*Fulfillment:* ${(order.fulfillment || 'delivery').toUpperCase()}\n`;
        text += `*Name:* ${order.customerName || ''}\n`;
        if ((order.fulfillment || 'delivery') === 'delivery') {
            text += `*Address:* ${order.deliveryAddress || ''}\n`;
        }
        text += `*Phone:* ${order.customerPhone || ''}\n\n*Items:*\n`;

        (order.items || []).forEach((item, index) => {
            const title = item && item.title ? item.title : 'Item';
            const price = item && item.price ? item.price : '';
            text += `${index + 1}. ${title}${price ? ` - ${price}` : ''}\n`;
        });

        text += `\n*Total:* JMD $${Number(order.amountJmd || 0).toLocaleString()}\n`;
        text += `*Order Ref:* ${order.orderId}\n`;
        if (txRef && txRef !== order.orderId) {
            text += `*WiPay Transaction ID:* ${txRef}\n`;
        }
        text += `*Payment Status: Paid via WiPay*`;
    }

    return `https://wa.me/${waNumber}?text=${encodeURIComponent(text)}`;
}

function verifyWiPayHash(payload) {
    if (!WIPAY_API_KEY || !payload || !payload.hash) {
        return true;
    }
    const transactionId = String(payload.transaction_id || '');
    const total = String(payload.total || '');
    const expectedMd5 = crypto
        .createHash('md5')
        .update(`${transactionId}${total}${WIPAY_API_KEY}`)
        .digest('hex');
    const expectedSha256 = crypto
        .createHash('sha256')
        .update(`${transactionId}${total}${WIPAY_API_KEY}`)
        .digest('hex');

    const providedHash = String(payload.hash).toLowerCase();
    return providedHash === expectedMd5.toLowerCase() || providedHash === expectedSha256.toLowerCase();
}

// Create WiPay Hosted Checkout Session
async function handleCreateWiPayPayment(req, res) {
    try {
        if (!WIPAY_ACCOUNT_NUMBER) {
            return res.status(500).json({
                error: 'WiPay account number is not configured on the server.'
            });
        }

        const body = req.body || {};
        const orderType = body.orderType === 'event_deposit' ? 'event_deposit' : 'food_order';
        const customerName = String(body.customerName || '').trim();
        const customerPhone = String(body.customerPhone || '').trim();

        if (!customerName || !customerPhone) {
            return res.status(400).json({
                error: 'Customer name and phone number are required.'
            });
        }

        let amountJmd = 0;
        let normalizedItems = [];

        if (orderType === 'event_deposit') {
            amountJmd = 45000;
        } else {
            normalizedItems = Array.isArray(body.items) ? body.items : [];
            if (!normalizedItems.length) {
                return res.status(400).json({ error: 'Your cart is empty.' });
            }
            amountJmd = normalizedItems.reduce(
                (sum, item) => sum + parsePriceToNumber(item && item.price),
                0
            );
        }

        if (!(amountJmd > 0)) {
            return res.status(400).json({ error: 'Invalid order total.' });
        }

        const orderId = `IVS-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        const responseUrl = `${APP_BASE_URL}/api/wipay/callback?orderId=${encodeURIComponent(orderId)}`;

        const orderRecord = {
            orderId,
            orderType,
            fulfillment: body.fulfillment || 'delivery',
            customerName,
            customerPhone,
            deliveryAddress: body.deliveryAddress || '',
            items: normalizedItems,
            eventType: body.eventType || '',
            eventDate: body.eventDate || '',
            estimatedGuests: body.estimatedGuests || '',
            packageName: body.packageName || 'Space Rental Only (JMD $45,000)',
            whatsappNumber: body.whatsappNumber || DEFAULT_WHATSAPP_NUMBER,
            amountJmd,
            status: 'pending'
        };

        pendingOrders.set(orderId, orderRecord);

        const wiPayParams = new URLSearchParams();
        wiPayParams.append('account_number', WIPAY_ACCOUNT_NUMBER);
        wiPayParams.append('country_code', 'JM');
        wiPayParams.append('currency', 'JMD');
        wiPayParams.append('environment', WIPAY_ENVIRONMENT);
        wiPayParams.append('fee_structure', WIPAY_FEE_STRUCTURE);
        wiPayParams.append('method', 'credit_card');
        wiPayParams.append('order_id', orderId);
        wiPayParams.append('origin', 'Island Vibe Seafood');
        wiPayParams.append('response_url', responseUrl);
        wiPayParams.append('total', Number(amountJmd).toFixed(2));
        wiPayParams.append(
            'data',
            JSON.stringify({
                orderId,
                orderType,
                customerName,
                customerPhone
            })
        );

        const wpResponse = await fetch(WIPAY_API_URL, {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: wiPayParams.toString(),
            redirect: 'follow'
        });

        if (wpResponse.redirected && wpResponse.url) {
            return res.json({ orderId, redirectUrl: wpResponse.url });
        }

        const contentType = wpResponse.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
            const wpData = await wpResponse.json().catch(() => ({}));
            console.log('WiPay Checkout Response:', wpResponse.status, JSON.stringify(wpData));

            if (!wpResponse.ok) {
                return res.status(502).json({
                    error: wpData.message || wpData.error || 'Failed to initialize WiPay payment session.'
                });
            }

            if (wpData.url || wpData.redirectUrl) {
                return res.json({ orderId, redirectUrl: wpData.url || wpData.redirectUrl });
            }

            if (wpData.redirectHtml || wpData.formHtml) {
                const htmlForm = wpData.redirectHtml || wpData.formHtml;
                return res.json({ orderId, redirectData: htmlForm, redirectHtml: htmlForm });
            }

            return res.status(400).json({
                error: wpData.message || 'WiPay payment URL was not returned.'
            });
        }

        const responseText = await wpResponse.text();
        if (!wpResponse.ok) {
            return res.status(502).json({
                error: 'Failed to initialize WiPay payment session.'
            });
        }

        if (responseText && responseText.includes('<form')) {
            return res.json({ orderId, redirectData: responseText, redirectHtml: responseText });
        }

        return res.status(400).json({
            error: 'Unexpected response from WiPay payment gateway.'
        });
    } catch (err) {
        console.error('Error in /api/wipay/create-payment:', err);
        return res.status(500).json({ error: 'Server error creating WiPay payment.' });
    }
}

// WiPay Payment Callback & Return Handler
async function handleWiPayCallback(req, res) {
    try {
        const payload = { ...(req.query || {}), ...(req.body || {}) };
        console.log('WiPay Callback Payload:', JSON.stringify(payload));

        let customData = {};
        if (typeof payload.data === 'string' && payload.data.trim()) {
            try {
                customData = JSON.parse(payload.data);
            } catch (_) {}
        } else if (payload.data && typeof payload.data === 'object') {
            customData = payload.data;
        }

        const orderId = String(
            payload.orderId || payload.order_id || customData.orderId || ''
        ).trim();
        const transactionId = String(payload.transaction_id || '').trim();
        const status = String(payload.status || '').toLowerCase();

        const order = pendingOrders.get(orderId) || {
            orderId: orderId || 'WIPAY-ORDER',
            orderType: customData.orderType || 'food_order',
            customerName: customData.customerName || '',
            customerPhone: customData.customerPhone || '',
            amountJmd: parsePriceToNumber(payload.total),
            whatsappNumber: DEFAULT_WHATSAPP_NUMBER
        };

        const hashValid = verifyWiPayHash(payload);
        const approved = (status === 'success' || status === 'approved' || status === 'paid') && hashValid;

        if (approved) {
            order.status = 'paid';
            if (transactionId) {
                order.transactionId = transactionId;
            }
            if (parsePriceToNumber(payload.total) > 0) {
                order.amountJmd = parsePriceToNumber(payload.total);
            }
            pendingOrders.delete(order.orderId);
            return res.redirect(302, buildWhatsAppRedirectUrl(order, { transactionId }));
        }

        order.status = 'declined';
        pendingOrders.set(order.orderId, order);
        const msg = encodeURIComponent(
            !hashValid
                ? 'WiPay payment signature could not be verified.'
                : payload.message || 'Your WiPay payment was not completed. Please try again.'
        );
        return res.redirect(302, `${APP_BASE_URL}/?wipayStatus=failed&message=${msg}`);
    } catch (err) {
        console.error('Error in /api/wipay/callback:', err);
        return res.redirect(302, `${APP_BASE_URL}/?wipayStatus=error`);
    }
}

app.post('/api/wipay/create-payment', handleCreateWiPayPayment);
app.post('/api/wipay/callback', handleWiPayCallback);
app.get('/api/wipay/callback', handleWiPayCallback);

// Backward-compatible aliases if any caller still hits /api/ncb/*
app.post('/api/ncb/create-payment', handleCreateWiPayPayment);
app.post('/api/ncb/callback', handleWiPayCallback);
app.get('/api/ncb/callback', handleWiPayCallback);

// API Health Check Route
app.get('/api/health', (req, res) => {
    res.status(200).json({ 
        status: 'online', 
        message: 'Island Vibz Seafood backend is running successfully!',
        timestamp: new Date().toISOString()
    });
});

// Catch-all route to serve index.html for single-page layout handling
app.get(/.*/, (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Start Server
app.listen(PORT, () => {
    console.log(`Island Vibz backend server running locally on http://localhost:${PORT}`);
});