const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Pin',
};

const VALID_STATUSES = ['pending', 'making', 'shipped', 'cancelled'];
const MAX_SLIP_LEN = 700000;
const SHIPPING_FEE = 30;
const FREE_SHIPPING_OVER = 300;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}

function getBangkokDateKey(isoStr) {
  const d = isoStr ? new Date(isoStr) : new Date();
  const bkkMs = d.getTime() + 7 * 60 * 60 * 1000;
  return new Date(bkkMs).toISOString().slice(0, 10);
}

function isAuthorized(request, env) {
  const pin = (request.headers.get('X-Admin-Pin') || '').trim();
  return Boolean(env.ADMIN_PIN) && pin === String(env.ADMIN_PIN);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      // Health check
      if (method === 'GET' && path === '/api/health') {
        return json({ ok: true, service: 'bunny-bear-orders' });
      }

      // Public: Create Order
      if (method === 'POST' && path === '/api/orders') {
        let body;
        try {
          body = await request.json();
        } catch (_) {
          return json({ ok: false, error: 'รูปแบบข้อมูลไม่ถูกต้อง' }, 400);
        }

        const customerName = String(body.customer_name || '').trim();
        const customerPhone = String(body.customer_phone || '').trim();
        const customerAddress = String(body.customer_address || '').trim();
        const customerNote = String(body.customer_note || '').trim().slice(0, 1000);
        const items = Array.isArray(body.items) ? body.items : [];
        let slipData = typeof body.slip_data === 'string' ? body.slip_data.trim() : '';

        if (!customerName || !customerPhone || !customerAddress) {
          return json({ ok: false, error: 'กรุณากรอกชื่อ เบอร์โทร และที่อยู่จัดส่งให้ครบถ้วน' }, 400);
        }
        if (items.length === 0) {
          return json({ ok: false, error: 'กรุณาเลือกสินค้าอย่างน้อย 1 รายการ' }, 400);
        }
        if (slipData.length > MAX_SLIP_LEN) {
          return json({ ok: false, error: 'ไฟล์สลิปมีขนาดใหญ่เกินไป กรุณาเลือกรูปใหม่' }, 400);
        }
        if (slipData && !slipData.startsWith('data:image/')) {
          slipData = '';
        }

        let totalItems = 0;
        let subtotal = 0;
        const cleanItems = items.map((item) => {
          const qty = Math.max(1, Math.min(999, Math.round(Number(item.qty) || 1)));
          const unitPrice = Math.max(0, Math.round(Number(item.unitPrice) || 0));
          totalItems += qty;
          subtotal += unitPrice * qty;
          return {
            type: item.type === 'custom' ? 'custom' : 'ready',
            title: String(item.title || '').slice(0, 200),
            specs: String(item.specs || '').slice(0, 500),
            unitPrice,
            qty,
          };
        });
        const shippingFee = totalItems > 0 && subtotal <= FREE_SHIPPING_OVER ? SHIPPING_FEE : 0;
        const totalPrice = subtotal + shippingFee;

        const nextRow = await env.DB.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM orders').first();
        const nextNum = Number(nextRow?.next_id || 1);
        const orderCode = `BB-${String(nextNum).padStart(4, '0')}`;
        const now = new Date().toISOString();

        const result = await env.DB.prepare(
          `INSERT INTO orders (
            order_code, customer_name, customer_phone, customer_address, customer_note,
            items_json, total_items, total_price, slip_data, status, tracking_no, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', ?, ?)`
        ).bind(
          orderCode,
          customerName.slice(0, 160),
          customerPhone.slice(0, 40),
          customerAddress.slice(0, 600),
          customerNote,
          JSON.stringify(cleanItems),
          totalItems,
          totalPrice,
          slipData,
          now,
          now
        ).run();

        const insertedId = result.meta?.last_row_id || nextNum;
        return json({
          ok: true,
          id: insertedId,
          order_code: orderCode,
          total_items: totalItems,
          subtotal,
          shipping_fee: shippingFee,
          total_price: totalPrice,
          status: 'pending',
          created_at: now,
        }, 201);
      }

      // Admin: Login check
      if (method === 'POST' && path === '/api/admin/login') {
        let body = {};
        try { body = await request.json(); } catch (_) {}
        const pin = String(body.pin || '').trim();
        if (Boolean(env.ADMIN_PIN) && pin === String(env.ADMIN_PIN)) {
          return json({ ok: true });
        }
        return json({ ok: false, error: 'รหัส PIN ไม่ถูกต้อง' }, 401);
      }

      // Admin: List Orders + Stats
      if (method === 'GET' && path === '/api/admin/orders') {
        if (!isAuthorized(request, env)) {
          return json({ ok: false, error: 'Unauthorized' }, 401);
        }

        const statusFilter = (url.searchParams.get('status') || '').trim();
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();

        const allRes = await env.DB.prepare('SELECT * FROM orders ORDER BY id DESC').all();
        const allRows = allRes.results || [];
        const todayKey = getBangkokDateKey();

        const stats = {
          total_orders: allRows.length,
          pending_count: 0,
          making_count: 0,
          shipped_count: 0,
          cancelled_count: 0,
          today_revenue: 0,
          total_revenue: 0,
        };

        for (const r of allRows) {
          if (r.status === 'pending') stats.pending_count++;
          else if (r.status === 'making') stats.making_count++;
          else if (r.status === 'shipped') stats.shipped_count++;
          else if (r.status === 'cancelled') stats.cancelled_count++;

          if (r.status !== 'cancelled') {
            stats.total_revenue += Number(r.total_price || 0);
            if (getBangkokDateKey(r.created_at) === todayKey) {
              stats.today_revenue += Number(r.total_price || 0);
            }
          }
        }

        let filtered = allRows;
        if (statusFilter && statusFilter !== 'all') {
          filtered = filtered.filter((r) => r.status === statusFilter);
        }
        if (q) {
          filtered = filtered.filter((r) =>
            String(r.order_code || '').toLowerCase().includes(q) ||
            String(r.customer_name || '').toLowerCase().includes(q) ||
            String(r.customer_phone || '').toLowerCase().includes(q) ||
            String(r.tracking_no || '').toLowerCase().includes(q)
          );
        }

        const orders = filtered.map((r) => {
          let items = [];
          try { items = JSON.parse(r.items_json || '[]'); } catch (_) {}
          return {
            id: r.id,
            order_code: r.order_code,
            customer_name: r.customer_name,
            customer_phone: r.customer_phone,
            customer_address: r.customer_address,
            customer_note: r.customer_note || '',
            items,
            total_items: r.total_items,
            total_price: r.total_price,
            slip_data: r.slip_data || '',
            status: r.status,
            tracking_no: r.tracking_no || '',
            created_at: r.created_at,
            updated_at: r.updated_at,
          };
        });

        return json({ ok: true, orders, stats });
      }

      // Admin: Update / Delete specific order
      const orderMatch = path.match(/^\/api\/admin\/orders\/(\d+)$/);
      if (orderMatch) {
        if (!isAuthorized(request, env)) {
          return json({ ok: false, error: 'Unauthorized' }, 401);
        }
        const orderId = Number(orderMatch[1]);

        if (method === 'PATCH') {
          let body = {};
          try { body = await request.json(); } catch (_) {
            return json({ ok: false, error: 'รูปแบบข้อมูลไม่ถูกต้อง' }, 400);
          }

          const existing = await env.DB.prepare('SELECT id, status, tracking_no FROM orders WHERE id = ?').bind(orderId).first();
          if (!existing) {
            return json({ ok: false, error: 'ไม่พบออเดอร์นี้' }, 404);
          }

          const nextStatus = body.status !== undefined ? String(body.status).trim() : existing.status;
          if (!VALID_STATUSES.includes(nextStatus)) {
            return json({ ok: false, error: 'สถานะออเดอร์ไม่ถูกต้อง' }, 400);
          }
          const nextTracking = body.tracking_no !== undefined ? String(body.tracking_no).trim().slice(0, 120) : (existing.tracking_no || '');
          const now = new Date().toISOString();

          await env.DB.prepare(
            'UPDATE orders SET status = ?, tracking_no = ?, updated_at = ? WHERE id = ?'
          ).bind(nextStatus, nextTracking, now, orderId).run();

          return json({ ok: true, id: orderId, status: nextStatus, tracking_no: nextTracking, updated_at: now });
        }

        if (method === 'DELETE') {
          await env.DB.prepare('DELETE FROM orders WHERE id = ?').bind(orderId).run();
          return json({ ok: true, deleted_id: orderId });
        }
      }

      return json({ ok: false, error: 'Not Found' }, 404);
    } catch (err) {
      return json({ ok: false, error: err?.message || 'Internal Server Error' }, 500);
    }
  },
};
