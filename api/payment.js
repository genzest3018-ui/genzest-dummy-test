const crypto = require('node:crypto');
const database = 'https://artnoxmutaxqnoppobaf.supabase.co';
const publicKey = 'sb_publishable_SwTrD2wf-se3XUP1pi_HlQ_gysP_4YY';
const amount = 1900;
const product = 'business-analyst';

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function reportFailure(response, stage, message) {
  const body = await response.json().catch(() => null);
  const code = body?.code || body?.error?.code;
  const known = ['PGRST205', 'PGRST204', 'PGRST301', 'PGRST106', '42501', '42703',
    '42P01', '23505', '23503', '23514', 'BAD_REQUEST_ERROR', 'SERVER_ERROR', 'GATEWAY_ERROR'];
  const detail = known.includes(code) ? '_' + code : '';
  const ref = stage + '_' + response.status + detail;
  console.error('[GenZest checkout]', ref);
  fail(502, message + ' [' + ref + ']');
}

async function request(url, options, message) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(8000) });
  if (!response.ok) {
    const stage = url.startsWith(database + '/') ? 'DB_' + options.method : 'RAZORPAY_' + options.method;
    await reportFailure(response, stage, message);
  }
  return response.status === 204 ? null : response.json();
}

async function db(query, method = 'GET', row) {
  const key = process.env.SUPABASE_SERVER_KEY;
  const headers = { apikey: key, 'Content-Type': 'application/json', Prefer: 'return=representation' };
  if (!key.startsWith('sb_secret_')) headers.Authorization = 'Bearer ' + key;
  return request(database + '/rest/v1/gz_checkout_orders?' + query, {
    method, headers, body: JSON.stringify(row)
  }, 'Could not access payment records. Check Supabase setup.');
}

async function provider(path, body) {
  const credentials = process.env.RAZORPAY_KEY_ID + ':' + process.env.RAZORPAY_KEY_SECRET;
  return request('https://api.razorpay.com/v1/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Basic ' + Buffer.from(credentials).toString('base64'), 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }, 'Razorpay request failed. Check the server logs.');
}

module.exports = async function payment(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST required' });
  try {
    const key = process.env.RAZORPAY_KEY_ID;
    const secret = process.env.RAZORPAY_KEY_SECRET;
    const environment = process.env.VERCEL_ENV;
    const liveFlag = process.env.GENZEST_LIVE?.trim();
    const live = environment === 'production' && liveFlag === 'true';
    const mode = live ? 'live' : 'test';
    const issues = [];
    for (const name of ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'SUPABASE_SERVER_KEY']) {
      const value = process.env[name];
      if (!value?.trim()) issues.push(name + ' missing or empty');
      else if (value.trim() !== value) issues.push(name + ' has extra whitespace');
    }
    if (liveFlag !== undefined && !['true', 'false'].includes(liveFlag)) {
      issues.push('GENZEST_LIVE must be true or false');
    }
    if (key && !key.startsWith('rzp_' + mode + '_')) {
      issues.push('RAZORPAY_KEY_ID must start with rzp_' + mode + '_ for this deployment');
      if (key.startsWith('rzp_live_') && liveFlag !== 'true') issues.push('GENZEST_LIVE is not true');
      if (key.startsWith('rzp_live_') && environment !== 'production') issues.push('Live keys require VERCEL_ENV=production');
    }
    if (issues.length) {
      console.error('[GenZest checkout]', mode, issues.join(' | '));
      fail(503, 'Checkout setup incomplete for ' + mode + ' mode. Check Vercel runtime logs.');
    }
    const authorization = req.headers.authorization || '';
    if (!authorization.startsWith('Bearer ')) fail(401, 'Sign in first.');
    const auth = await fetch(database + '/auth/v1/user', {
      headers: { apikey: publicKey, Authorization: authorization }, signal: AbortSignal.timeout(8000)
    });
    if (!auth.ok) fail(401, 'Sign in again.');
    const user = await auth.json();
    if (!/^[a-f0-9-]{36}$/i.test(user.id)) fail(401, 'Invalid account.');
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const scope = 'user_id=eq.' + user.id + '&mode=eq.' + mode + '&product=eq.' + product;
    const respond = data => res.json({ mode, ...data });
    const access = () => respond({ verified: true, access: live });
    const rows = await db(scope + '&select=order_id,payment_id,created_at&order=created_at.desc&limit=1');
    let current = rows[0];
    if (current?.payment_id) return access();

    async function record(p) {
      if (!/^pay_[a-zA-Z0-9]+$/.test(p.id) || p.order_id !== current.order_id ||
          p.amount !== amount || p.currency !== 'INR' || p.status !== 'captured' || p.amount_refunded !== 0) {
        fail(409, 'Payment not confirmed. Check status before paying again.');
      }
      const updated = await db(scope + '&order_id=eq.' + current.order_id + '&payment_id=is.null',
        'PATCH', { payment_id: p.id, paid_at: new Date().toISOString() });
      if (!updated.length) {
        const existing = await db(scope + '&payment_id=eq.' + p.id);
        if (!existing.length) fail(409, 'Refresh to check payment.');
      }
      return access();
    }

    if (body.action === 'verify') {
      const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = body;
      if (!current || current.order_id !== orderId || !/^pay_[a-zA-Z0-9]+$/.test(paymentId) ||
          typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) fail(400, 'Invalid payment response.');
      const expected = crypto.createHmac('sha256', secret).update(current.order_id + '|' + paymentId).digest();
      if (!crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'))) fail(400, 'Invalid payment signature.');
      const payment = await provider('payments/' + paymentId);
      if (payment.id !== paymentId) fail(409, 'Payment mismatch.');
      return await record(payment);
    }
    if (!['status', 'order'].includes(body.action)) fail(400, 'Unknown action.');
    if (current) {
      // Recover if the browser closed between capture and verification.
      const result = await provider('orders/' + current.order_id + '/payments');
      if (!Array.isArray(result.items)) fail(502, 'Unable to check payment.');
      const paid = result.items.find(p => p.status === 'captured');
      if (paid) return await record(paid);
      if (result.items.some(p => p.status !== 'failed')) {
        return respond({ pending: true, access: false });
      }
    }
    if (body.action === 'status') return respond({ access: false });
    if (!current) {
      const order = await provider('orders', {
        amount, currency: 'INR', receipt: crypto.randomUUID(), notes: { user_id: user.id, product }
      });
      if (!/^order_[a-zA-Z0-9]+$/.test(order.id) || order.amount !== amount || order.currency !== 'INR') {
        fail(502, 'Invalid order response.');
      }
      // The unique database constraint selects one order for concurrent clicks.
      const url = 'on_conflict=user_id,mode,product';
      const serverKey = process.env.SUPABASE_SERVER_KEY;
      const headers = { apikey: serverKey, 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' };
      if (!serverKey.startsWith('sb_secret_')) headers.Authorization = 'Bearer ' + serverKey;
      const insert = await fetch(database + '/rest/v1/gz_checkout_orders?' + url, {
        method: 'POST', headers, signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ user_id: user.id, product, mode, order_id: order.id })
      });
      if (!insert.ok) await reportFailure(insert, 'DB_INSERT', 'Unable to save order.');
      [current] = await db(scope + '&select=order_id,payment_id');
      if (!current) fail(502, 'Order could not be loaded.');
      if (current.payment_id) return access();
    }
    return respond({ key, order_id: current.order_id, amount, currency: 'INR' });
  } catch (error) {
    if (!error.status) console.error('Checkout exception', error.name);
    return res.status(error.status || 502).json({ error: error.status ? error.message : 'Connection error. Check payment status before retrying.' });
  }
};



