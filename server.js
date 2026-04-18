// DropShipPro Backend Server
// Stack: Node.js + Express + Paystack + Supabase
// Deploy to: Railway.app or Render.com (free tier)

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const https = require('https');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY;

// ── PAYSTACK HELPER ─────────────────────────────────────────
function paystackRequest(method, path, body = null) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.paystack.co',
      port: 443,
      path,
      method,
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET}`,
        'Content-Type': 'application/json'
      }
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

// ── MIDDLEWARE ──────────────────────────────────────────────
app.use(cors({ origin: process.env.FRONTEND_URL || '*' }));
app.use('/webhook', express.raw({ type: 'application/json' }));
app.use(express.json());

app.get('/', (req, res) => res.json({ status: 'DropShipPro API running with Paystack ✅' }));

// ══════════════════════════════════════════════════════════════
//  AUTH
// ══════════════════════════════════════════════════════════════

app.post('/auth/register', async (req, res) => {
  const { email, password, full_name } = req.body;
  try {
    const { data: authData, error: authError } = await supabase.auth.admin.createUser({
      email, password, user_metadata: { full_name }
    });
    if (authError) return res.status(400).json({ error: authError.message });

    // Create Paystack customer
    const psCustomer = await paystackRequest('POST', '/customer', {
      email,
      first_name: full_name?.split(' ')[0] || '',
      last_name: full_name?.split(' ').slice(1).join(' ') || '',
      metadata: { supabase_uid: authData.user.id }
    });

    await supabase.from('users').insert({
      id: authData.user.id,
      email,
      full_name,
      paystack_customer_code: psCustomer.data?.customer_code || null,
      plan: 'starter',
      created_at: new Date().toISOString()
    });

    res.json({ success: true, user: authData.user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/auth/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) return res.status(401).json({ error: error.message });
    res.json({ session: data.session, user: data.user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
//  PAYSTACK PAYMENTS
// ══════════════════════════════════════════════════════════════

const PLANS = {
  growth: process.env.PAYSTACK_GROWTH_PLAN_CODE,
  pro:    process.env.PAYSTACK_PRO_PLAN_CODE
};

// Initialize subscription checkout
app.post('/payments/checkout', async (req, res) => {
  const { plan, userId, email } = req.body;
  try {
    const planCode = PLANS[plan];
    if (!planCode) return res.status(400).json({ error: 'Invalid plan selected' });

    const { data: user } = await supabase
      .from('users').select('paystack_customer_code').eq('id', userId).single();

    const txn = await paystackRequest('POST', '/transaction/initialize', {
      email,
      plan: planCode,
      customer: user?.paystack_customer_code,
      callback_url: `${process.env.FRONTEND_URL}?payment=success&plan=${plan}&userId=${userId}`,
      metadata: { userId, plan, cancel_action: `${process.env.FRONTEND_URL}?payment=cancelled` }
    });

    if (!txn.status) return res.status(400).json({ error: txn.message });
    res.json({ url: txn.data.authorization_url, reference: txn.data.reference });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Verify payment after redirect
app.get('/payments/verify/:reference', async (req, res) => {
  try {
    const result = await paystackRequest('GET', `/transaction/verify/${req.params.reference}`);
    if (result.data?.status === 'success') {
      const { userId, plan } = result.data.metadata || {};
      if (userId && plan) {
        await supabase.from('users').update({
          plan, plan_active: true,
          paystack_subscription_code: result.data.subscription?.subscription_code || null
        }).eq('id', userId);
      }
      res.json({ success: true, data: result.data });
    } else {
      res.json({ success: false, message: 'Payment not completed' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Cancel subscription
app.post('/payments/cancel', async (req, res) => {
  const { userId } = req.body;
  try {
    const { data: user } = await supabase
      .from('users').select('paystack_subscription_code').eq('id', userId).single();

    if (user?.paystack_subscription_code) {
      await paystackRequest('POST', '/subscription/disable', {
        code: user.paystack_subscription_code,
        token: user.paystack_subscription_code
      });
    }

    await supabase.from('users')
      .update({ plan: 'starter', plan_active: false }).eq('id', userId);

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── PAYSTACK WEBHOOK ────────────────────────────────────────
app.post('/webhook', async (req, res) => {
  const hash = crypto
    .createHmac('sha512', PAYSTACK_SECRET)
    .update(req.body).digest('hex');

  if (hash !== req.headers['x-paystack-signature']) {
    return res.status(400).send('Invalid signature');
  }

  const event = JSON.parse(req.body.toString());
  const data = event.data;

  switch (event.event) {
    case 'charge.success': {
      const { userId, plan } = data.metadata || {};
      if (userId && plan) {
        await supabase.from('users').update({ plan, plan_active: true }).eq('id', userId);
        console.log(`✅ Payment success: user ${userId} → ${plan}`);
      }
      // Also mark orders as paid
      if (data.reference) {
        await supabase.from('orders').update({ status: 'paid' })
          .eq('paystack_reference', data.reference);
      }
      break;
    }
    case 'subscription.create': {
      await supabase.from('users').update({
        paystack_subscription_code: data.subscription_code,
        plan_active: true
      }).eq('paystack_customer_code', data.customer?.customer_code);
      break;
    }
    case 'subscription.disable': {
      await supabase.from('users')
        .update({ plan: 'starter', plan_active: false })
        .eq('paystack_subscription_code', data.subscription_code);
      break;
    }
    case 'invoice.payment_failed': {
      console.log(`❌ Payment failed: ${data.customer?.email}`);
      break;
    }
  }

  res.sendStatus(200);
});

// ══════════════════════════════════════════════════════════════
//  PRODUCTS
// ══════════════════════════════════════════════════════════════

async function authRequired(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) return res.status(401).json({ error: 'Invalid token' });
  req.user = user;
  next();
}

async function checkProductLimit(userId) {
  const { data: user } = await supabase.from('users').select('plan').eq('id', userId).single();
  const { count } = await supabase.from('products').select('*', { count: 'exact', head: true }).eq('seller_id', userId);
  if (user.plan === 'starter' && count >= 10) {
    return { allowed: false, message: 'Starter plan is limited to 10 products. Upgrade to Growth or Pro.' };
  }
  return { allowed: true };
}

app.post('/products', authRequired, async (req, res) => {
  const { name, category, price, cost_price, stock, sku, description, images, shipping_weight, processing_time } = req.body;
  try {
    const limit = await checkProductLimit(req.user.id);
    if (!limit.allowed) return res.status(403).json({ error: limit.message });

    const { data, error } = await supabase.from('products').insert({
      seller_id: req.user.id,
      name, category, price, cost_price, stock, sku,
      description, images, shipping_weight, processing_time,
      status: 'active',
      created_at: new Date().toISOString()
    }).select().single();

    if (error) return res.status(400).json({ error: error.message });
    res.json({ success: true, product: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/products/mine', authRequired, async (req, res) => {
  const { data, error } = await supabase.from('products').select('*')
    .eq('seller_id', req.user.id).order('created_at', { ascending: false });
  if (error) return res.status(400).json({ error: error.message });
  res.json({ products: data });
});

app.get('/products', async (req, res) => {
  const { category, search, page = 1, limit = 20 } = req.query;
  let query = supabase.from('products').select('*, users(full_name)').eq('status', 'active');
  if (category) query = query.eq('category', category);
  if (search) query = query.ilike('name', `%${search}%`);
  query = query.range((page - 1) * limit, page * limit - 1);
  const { data, error } = await query;
  if (error) return res.status(400).json({ error: error.message });
  res.json({ products: data });
});

app.put('/products/:id', authRequired, async (req, res) => {
  const { data, error } = await supabase.from('products').update(req.body)
    .eq('id', req.params.id).eq('seller_id', req.user.id).select().single();
  if (error) return res.status(400).json({ error: error.message });
  res.json({ product: data });
});

app.delete('/products/:id', authRequired, async (req, res) => {
  const { error } = await supabase.from('products').delete()
    .eq('id', req.params.id).eq('seller_id', req.user.id);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ success: true });
});

// ══════════════════════════════════════════════════════════════
//  ORDERS
// ══════════════════════════════════════════════════════════════

app.post('/orders', async (req, res) => {
  const { product_id, buyer_email, buyer_name, shipping_address, quantity = 1 } = req.body;
  try {
    const { data: product } = await supabase.from('products').select('*').eq('id', product_id).single();
    if (!product) return res.status(404).json({ error: 'Product not found' });

    const amountInSubunit = Math.round(product.price * 100 * quantity);

    const txn = await paystackRequest('POST', '/transaction/initialize', {
      email: buyer_email,
      amount: amountInSubunit,
      currency: process.env.PAYSTACK_CURRENCY || 'NGN',
      callback_url: `${process.env.FRONTEND_URL}?order=success&product=${product_id}`,
      metadata: { product_id, buyer_name, quantity, shipping_address }
    });

    if (!txn.status) return res.status(400).json({ error: txn.message });

    const { data: order } = await supabase.from('orders').insert({
      product_id,
      seller_id: product.seller_id,
      buyer_email, buyer_name, shipping_address,
      quantity,
      total_amount: product.price * quantity,
      paystack_reference: txn.data.reference,
      status: 'pending',
      created_at: new Date().toISOString()
    }).select().single();

    res.json({
      order_id: order.id,
      payment_url: txn.data.authorization_url,
      reference: txn.data.reference
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/orders/mine', authRequired, async (req, res) => {
  const { data } = await supabase.from('orders')
    .select('*, products(name, images)').eq('seller_id', req.user.id)
    .order('created_at', { ascending: false });
  res.json({ orders: data });
});

// ══════════════════════════════════════════════════════════════
//  DASHBOARD STATS
// ══════════════════════════════════════════════════════════════

app.get('/dashboard/stats', authRequired, async (req, res) => {
  const uid = req.user.id;
  const [products, orders, revenue] = await Promise.all([
    supabase.from('products').select('*', { count: 'exact', head: true }).eq('seller_id', uid),
    supabase.from('orders').select('*', { count: 'exact', head: true }).eq('seller_id', uid),
    supabase.from('orders').select('total_amount').eq('seller_id', uid).eq('status', 'completed')
  ]);
  const totalRevenue = revenue.data?.reduce((sum, o) => sum + o.total_amount, 0) || 0;
  res.json({ total_products: products.count || 0, total_orders: orders.count || 0, total_revenue: totalRevenue });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`🚀 DropShipPro API running on port ${PORT}`));
