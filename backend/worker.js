const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Pin',
};

const VALID_STATUSES = ['pending', 'making', 'shipped', 'cancelled'];
const MAX_SLIP_LEN = 700000;
const SHIPPING_FEE = 30;
const FREE_SHIPPING_OVER = 300;

const MAX_CATALOG_IMAGE_LEN = 450000;
const ALLOWED_MANUAL_TAGS = ['hairnet', 'clip', 'kids'];
let catalogSchemaReady = false;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders,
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

async function ensureCatalogTables(db) {
  if (catalogSchemaReady) return;
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`
  ).run();
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS catalog_styles (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      desc TEXT DEFAULT '',
      base_price INTEGER NOT NULL DEFAULT 89,
      supports_hw_toggle INTEGER NOT NULL DEFAULT 0,
      customizable INTEGER NOT NULL DEFAULT 0,
      fixed_spec TEXT DEFAULT '',
      back_img TEXT DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      variants_json TEXT NOT NULL DEFAULT '[]',
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  ).run();
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS catalog_images (
      id TEXT PRIMARY KEY,
      content_type TEXT NOT NULL,
      data_base64 TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`
  ).run();
  catalogSchemaReady = true;
}

function normalizeHex(hex) {
  const s = String(hex || '').trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  return '#C88B83';
}

function sanitizeImgUrl(val) {
  const s = String(val || '').trim().slice(0, 1000);
  if (!s) return '';
  if (s.startsWith('shop-assets/') && !s.includes('..') && !/[\s"'<>]/.test(s)) {
    return s;
  }
  if (/^https?:\/\//i.test(s) && !/[\s"'<>]/.test(s)) {
    return s;
  }
  return '';
}

function slugifyId(text, prefix = 'item') {
  const slug = String(text || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48);
  if (slug) return slug;
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function normalizeVariants(rawVariants) {
  if (!Array.isArray(rawVariants)) return [];
  const usedIds = new Set();
  const out = [];
  for (const item of rawVariants) {
    if (!item || typeof item !== 'object') continue;
    const label = String(item.label || '').trim().slice(0, 100);
    const img = sanitizeImgUrl(item.img);
    if (!label || !img) continue;
    const hex = normalizeHex(item.hex);
    let baseId = slugifyId(item.id || label, 'color');
    let id = baseId;
    let n = 2;
    while (usedIds.has(id)) {
      id = `${baseId}-${n++}`;
    }
    usedIds.add(id);
    out.push({ id, label, hex, img });
  }
  return out;
}

function computeTags(rawTags, variants) {
  const set = new Set();
  if (Array.isArray(rawTags)) {
    for (const t of rawTags) {
      const k = String(t || '').trim().toLowerCase();
      if (ALLOWED_MANUAL_TAGS.includes(k)) set.add(k);
    }
  }
  if (Array.isArray(variants) && variants.length > 1) {
    set.add('multicolor');
  }
  return Array.from(set);
}

function rowToStyle(row) {
  let rawTags = [];
  let rawVariants = [];
  try { rawTags = JSON.parse(row.tags_json || '[]'); } catch (_) {}
  try { rawVariants = JSON.parse(row.variants_json || '[]'); } catch (_) {}
  const variants = normalizeVariants(rawVariants);
  const tags = computeTags(rawTags, variants);
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    desc: row.desc || '',
    basePrice: Number(row.base_price || 0),
    supportsHwToggle: Boolean(row.supports_hw_toggle),
    customizable: Boolean(row.customizable),
    fixedSpec: row.fixed_spec || '',
    backImg: row.back_img || '',
    tags,
    variants,
    sortOrder: Number(row.sort_order || 0),
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function base64ToBytes(b64) {
  const binStr = atob(b64);
  const len = binStr.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  return bytes;
}

function extractUploadedImageIds(urls) {
  const ids = new Set();
  const re = /\/api\/catalog\/images\/(img_[a-zA-Z0-9_]+)/;
  for (const u of urls || []) {
    if (typeof u !== 'string') continue;
    const m = u.match(re);
    if (m) ids.add(m[1]);
  }
  return Array.from(ids);
}

async function cleanupUnusedImages(db, candidateUrls) {
  const candidateIds = extractUploadedImageIds(candidateUrls);
  if (candidateIds.length === 0) return;

  const allRes = await db.prepare('SELECT back_img, variants_json FROM catalog_styles').all();
  const referencedUrls = [];
  for (const r of allRes.results || []) {
    if (r.back_img) referencedUrls.push(r.back_img);
    try {
      const vars = JSON.parse(r.variants_json || '[]');
      if (Array.isArray(vars)) {
        for (const v of vars) {
          if (v && v.img) referencedUrls.push(v.img);
        }
      }
    } catch (_) {}
  }
  const usedIds = new Set(extractUploadedImageIds(referencedUrls));
  for (const imgId of candidateIds) {
    if (!usedIds.has(imgId)) {
      await db.prepare('DELETE FROM catalog_images WHERE id = ?').bind(imgId).run();
    }
  }
}

async function isCatalogSeeded(db) {
  const meta = await db.prepare("SELECT value FROM app_meta WHERE key = 'catalog_seeded'").first();
  if (meta && meta.value === '1') return true;
  const countRow = await db.prepare('SELECT COUNT(*) AS cnt FROM catalog_styles').first();
  return Number(countRow?.cnt || 0) > 0;
}

function collectStyleUrls(row) {
  const urls = [];
  if (row.back_img) urls.push(row.back_img);
  try {
    const vars = JSON.parse(row.variants_json || '[]');
    if (Array.isArray(vars)) {
      for (const v of vars) {
        if (v && v.img) urls.push(v.img);
      }
    }
  } catch (_) {}
  return urls;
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

      // Public: Get active catalog styles
      if (method === 'GET' && path === '/api/catalog') {
        await ensureCatalogTables(env.DB);
        const seeded = await isCatalogSeeded(env.DB);
        const res = await env.DB.prepare(
          'SELECT * FROM catalog_styles WHERE is_active = 1 ORDER BY sort_order ASC, created_at ASC'
        ).all();
        const styles = (res.results || [])
          .map(rowToStyle)
          .filter((s) => s.variants.length > 0);
        return json({ ok: true, seeded, styles }, 200, { 'Cache-Control': 'no-store' });
      }

      // Public: Serve uploaded catalog image from D1
      const imgMatch = path.match(/^\/api\/catalog\/images\/(img_[a-zA-Z0-9_]+)$/);
      if (method === 'GET' && imgMatch) {
        await ensureCatalogTables(env.DB);
        const imgId = imgMatch[1];
        const row = await env.DB.prepare(
          'SELECT content_type, data_base64 FROM catalog_images WHERE id = ?'
        ).bind(imgId).first();
        if (!row) {
          return json({ ok: false, error: 'Image not found' }, 404);
        }
        const bytes = base64ToBytes(row.data_base64);
        return new Response(bytes, {
          status: 200,
          headers: {
            'Content-Type': row.content_type,
            'Cache-Control': 'public, max-age=31536000, immutable',
            ...CORS_HEADERS,
          },
        });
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

      // ============================================================
      // Admin: Catalog Management (Styles, Color Variants & Images)
      // ============================================================

      // Admin: List all catalog styles (including hidden)
      if (method === 'GET' && path === '/api/admin/catalog') {
        if (!isAuthorized(request, env)) {
          return json({ ok: false, error: 'Unauthorized' }, 401);
        }
        await ensureCatalogTables(env.DB);
        const seeded = await isCatalogSeeded(env.DB);
        const res = await env.DB.prepare(
          'SELECT * FROM catalog_styles ORDER BY sort_order ASC, created_at ASC'
        ).all();
        const styles = (res.results || []).map(rowToStyle);
        return json({ ok: true, seeded, styles }, 200, { 'Cache-Control': 'no-store' });
      }

      // Admin: One-time idempotent seed of default catalog styles
      if (method === 'POST' && path === '/api/admin/catalog/seed') {
        if (!isAuthorized(request, env)) {
          return json({ ok: false, error: 'Unauthorized' }, 401);
        }
        await ensureCatalogTables(env.DB);
        const seeded = await isCatalogSeeded(env.DB);
        if (seeded) {
          const existingRes = await env.DB.prepare(
            'SELECT * FROM catalog_styles ORDER BY sort_order ASC, created_at ASC'
          ).all();
          return json({
            ok: true,
            seeded: true,
            inserted: 0,
            styles: (existingRes.results || []).map(rowToStyle),
          });
        }

        let body = {};
        try { body = await request.json(); } catch (_) {
          return json({ ok: false, error: 'รูปแบบข้อมูลไม่ถูกต้อง' }, 400);
        }
        const rawStyles = Array.isArray(body.styles) ? body.styles : [];
        if (rawStyles.length === 0) {
          return json({ ok: false, error: 'ไม่พบข้อมูลรายการสินค้าเริ่มต้น' }, 400);
        }

        const now = new Date().toISOString();
        const stmts = [];
        let inserted = 0;
        const usedIds = new Set();

        for (let i = 0; i < rawStyles.length; i++) {
          const item = rawStyles[i];
          if (!item || typeof item !== 'object') continue;
          const name = String(item.name || '').trim().slice(0, 160);
          const variants = normalizeVariants(item.variants);
          if (!name || variants.length === 0) continue;

          let baseId = slugifyId(item.id || `style-${i + 1}`, 'style');
          let id = baseId;
          let k = 2;
          while (usedIds.has(id)) id = `${baseId}-${k++}`;
          usedIds.add(id);

          const code = String(item.code || `รุ่น ${String(i + 1).padStart(2, '0')}`).trim().slice(0, 40);
          const desc = String(item.desc || '').trim().slice(0, 500);
          const basePrice = Math.max(0, Math.min(99999, Math.round(Number(item.basePrice) || 0)));
          const supportsHwToggle = item.supportsHwToggle ? 1 : 0;
          const customizable = item.customizable ? 1 : 0;
          const fixedSpec = String(item.fixedSpec || '').trim().slice(0, 200);
          const backImg = sanitizeImgUrl(item.backImg);
          const tags = computeTags(item.tags, variants);
          const isActive = item.isActive === false ? 0 : 1;

          stmts.push(
            env.DB.prepare(
              `INSERT OR IGNORE INTO catalog_styles (
                id, code, name, desc, base_price, supports_hw_toggle, customizable,
                fixed_spec, back_img, tags_json, variants_json, sort_order, is_active,
                created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              id, code, name, desc, basePrice, supportsHwToggle, customizable,
              fixedSpec, backImg, JSON.stringify(tags), JSON.stringify(variants),
              i, isActive, now, now
            )
          );
          inserted++;
        }

        if (inserted === 0) {
          return json({ ok: false, error: 'ไม่มีข้อมูลรุ่นโบว์ที่ถูกต้องสำหรับนำเข้า' }, 400);
        }

        stmts.push(
          env.DB.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('catalog_seeded', '1')")
        );
        await env.DB.batch(stmts);

        const allRes = await env.DB.prepare(
          'SELECT * FROM catalog_styles ORDER BY sort_order ASC, created_at ASC'
        ).all();
        return json({
          ok: true,
          seeded: true,
          inserted,
          styles: (allRes.results || []).map(rowToStyle),
        });
      }

      // Admin: Upload compressed catalog photo to D1
      if (method === 'POST' && path === '/api/admin/catalog/images') {
        if (!isAuthorized(request, env)) {
          return json({ ok: false, error: 'Unauthorized' }, 401);
        }
        await ensureCatalogTables(env.DB);
        let body = {};
        try { body = await request.json(); } catch (_) {
          return json({ ok: false, error: 'รูปแบบข้อมูลไม่ถูกต้อง' }, 400);
        }
        const dataUrl = typeof body.data_url === 'string' ? body.data_url.trim() : '';
        if (!dataUrl || dataUrl.length > MAX_CATALOG_IMAGE_LEN) {
          return json({ ok: false, error: 'ไฟล์รูปภาพมีขนาดใหญ่เกินไป กรุณาลองเลือกรูปอื่น' }, 400);
        }
        const match = dataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/);
        if (!match) {
          return json({ ok: false, error: 'รองรับเฉพาะไฟล์รูป JPG, PNG หรือ WebP เท่านั้น' }, 400);
        }
        const contentType = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
        const dataBase64 = match[2].replace(/\s+/g, '');
        const id = `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const now = new Date().toISOString();

        await env.DB.prepare(
          'INSERT INTO catalog_images (id, content_type, data_base64, created_at) VALUES (?, ?, ?, ?)'
        ).bind(id, contentType, dataBase64, now).run();

        const imgUrl = `${url.origin}/api/catalog/images/${id}`;
        return json({ ok: true, id, url: imgUrl }, 201);
      }

      // Admin: Reorder catalog styles
      if (method === 'POST' && path === '/api/admin/catalog/reorder') {
        if (!isAuthorized(request, env)) {
          return json({ ok: false, error: 'Unauthorized' }, 401);
        }
        await ensureCatalogTables(env.DB);
        let body = {};
        try { body = await request.json(); } catch (_) {
          return json({ ok: false, error: 'รูปแบบข้อมูลไม่ถูกต้อง' }, 400);
        }
        const ids = Array.isArray(body.ids) ? body.ids.map((x) => String(x || '').trim()).filter(Boolean) : [];
        if (ids.length === 0) {
          return json({ ok: false, error: 'ไม่พบลำดับรายการสินค้า' }, 400);
        }
        const now = new Date().toISOString();
        const stmts = ids.map((id, idx) =>
          env.DB.prepare('UPDATE catalog_styles SET sort_order = ?, updated_at = ? WHERE id = ?').bind(idx, now, id)
        );
        await env.DB.batch(stmts);
        return json({ ok: true });
      }

      // Admin: Create new catalog style
      if (method === 'POST' && path === '/api/admin/catalog/styles') {
        if (!isAuthorized(request, env)) {
          return json({ ok: false, error: 'Unauthorized' }, 401);
        }
        await ensureCatalogTables(env.DB);
        let body = {};
        try { body = await request.json(); } catch (_) {
          return json({ ok: false, error: 'รูปแบบข้อมูลไม่ถูกต้อง' }, 400);
        }

        const name = String(body.name || '').trim().slice(0, 160);
        if (!name) {
          return json({ ok: false, error: 'กรุณากรอกชื่อรุ่นโบว์' }, 400);
        }
        const variants = normalizeVariants(body.variants);
        if (variants.length === 0) {
          return json({ ok: false, error: 'กรุณาระบุสีแรกและรูปภาพอย่างน้อย 1 สี' }, 400);
        }
        const rawPrice = Number(body.basePrice);
        if (!Number.isFinite(rawPrice) || rawPrice < 0 || rawPrice > 99999) {
          return json({ ok: false, error: 'ราคาสินค้าไม่ถูกต้อง' }, 400);
        }

        const maxRow = await env.DB.prepare(
          'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order, COUNT(*) AS cnt FROM catalog_styles'
        ).first();
        const nextOrder = Number(maxRow?.next_order || 0);
        const nextNum = Number(maxRow?.cnt || 0) + 1;

        const id = `style_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const code = String(body.code || `รุ่น ${String(nextNum).padStart(2, '0')}`).trim().slice(0, 40);
        const desc = String(body.desc || '').trim().slice(0, 500);
        const basePrice = Math.round(rawPrice);
        const supportsHwToggle = body.supportsHwToggle ? 1 : 0;
        const customizable = body.customizable ? 1 : 0;
        const fixedSpec = String(body.fixedSpec || '').trim().slice(0, 200);
        const backImg = sanitizeImgUrl(body.backImg);
        const tags = computeTags(body.tags, variants);
        const isActive = body.isActive === false ? 0 : 1;
        const now = new Date().toISOString();

        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO catalog_styles (
              id, code, name, desc, base_price, supports_hw_toggle, customizable,
              fixed_spec, back_img, tags_json, variants_json, sort_order, is_active,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            id, code, name, desc, basePrice, supportsHwToggle, customizable,
            fixedSpec, backImg, JSON.stringify(tags), JSON.stringify(variants),
            nextOrder, isActive, now, now
          ),
          env.DB.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('catalog_seeded', '1')"),
        ]);

        const created = await env.DB.prepare('SELECT * FROM catalog_styles WHERE id = ?').bind(id).first();
        return json({ ok: true, style: rowToStyle(created) }, 201);
      }

      // Admin: Variant create (POST /api/admin/catalog/styles/:styleId/variants)
      const varCreateMatch = path.match(/^\/api\/admin\/catalog\/styles\/([a-zA-Z0-9_-]+)\/variants$/);
      if (varCreateMatch && method === 'POST') {
        if (!isAuthorized(request, env)) {
          return json({ ok: false, error: 'Unauthorized' }, 401);
        }
        await ensureCatalogTables(env.DB);
        const styleId = varCreateMatch[1];
        const existing = await env.DB.prepare('SELECT * FROM catalog_styles WHERE id = ?').bind(styleId).first();
        if (!existing) {
          return json({ ok: false, error: 'ไม่พบรุ่นโบว์นี้' }, 404);
        }

        let body = {};
        try { body = await request.json(); } catch (_) {
          return json({ ok: false, error: 'รูปแบบข้อมูลไม่ถูกต้อง' }, 400);
        }
        const label = String(body.label || '').trim().slice(0, 100);
        const img = sanitizeImgUrl(body.img);
        if (!label) {
          return json({ ok: false, error: 'กรุณากรอกชื่อสี' }, 400);
        }
        if (!img) {
          return json({ ok: false, error: 'กรุณาอัปโหลดรูปหรือระบุลิงก์รูปภาพที่ถูกต้อง' }, 400);
        }
        const hex = normalizeHex(body.hex);

        const curStyle = rowToStyle(existing);
        const usedIds = new Set(curStyle.variants.map((v) => v.id));
        let baseId = slugifyId(body.id || label, 'color');
        let varId = baseId;
        let n = 2;
        while (usedIds.has(varId)) varId = `${baseId}-${n++}`;

        const newVariant = { id: varId, label, hex, img };
        const nextVariants = [...curStyle.variants, newVariant];
        const nextTags = computeTags(curStyle.tags, nextVariants);
        const now = new Date().toISOString();

        await env.DB.prepare(
          'UPDATE catalog_styles SET variants_json = ?, tags_json = ?, updated_at = ? WHERE id = ?'
        ).bind(JSON.stringify(nextVariants), JSON.stringify(nextTags), now, styleId).run();

        const updated = await env.DB.prepare('SELECT * FROM catalog_styles WHERE id = ?').bind(styleId).first();
        return json({ ok: true, variant: newVariant, style: rowToStyle(updated) }, 201);
      }

      // Admin: Variant update / delete (/api/admin/catalog/styles/:styleId/variants/:variantId)
      const varItemMatch = path.match(/^\/api\/admin\/catalog\/styles\/([a-zA-Z0-9_-]+)\/variants\/([a-zA-Z0-9_-]+)$/);
      if (varItemMatch) {
        if (!isAuthorized(request, env)) {
          return json({ ok: false, error: 'Unauthorized' }, 401);
        }
        await ensureCatalogTables(env.DB);
        const styleId = varItemMatch[1];
        const variantId = varItemMatch[2];
        const existing = await env.DB.prepare('SELECT * FROM catalog_styles WHERE id = ?').bind(styleId).first();
        if (!existing) {
          return json({ ok: false, error: 'ไม่พบรุ่นโบว์นี้' }, 404);
        }

        const curStyle = rowToStyle(existing);
        const idx = curStyle.variants.findIndex((v) => v.id === variantId);
        if (idx === -1) {
          return json({ ok: false, error: 'ไม่พบสีนี้ในรุ่นที่เลือก' }, 404);
        }

        if (method === 'PATCH') {
          let body = {};
          try { body = await request.json(); } catch (_) {
            return json({ ok: false, error: 'รูปแบบข้อมูลไม่ถูกต้อง' }, 400);
          }

          const variants = curStyle.variants.map((v) => ({ ...v }));
          const target = variants[idx];
          const oldImg = target.img;

          if (body.label !== undefined) {
            const label = String(body.label || '').trim().slice(0, 100);
            if (!label) return json({ ok: false, error: 'ชื่อสีต้องไม่ว่างเปล่า' }, 400);
            target.label = label;
          }
          if (body.hex !== undefined) {
            target.hex = normalizeHex(body.hex);
          }
          if (body.img !== undefined) {
            const nextImg = sanitizeImgUrl(body.img);
            if (!nextImg) return json({ ok: false, error: 'ลิงก์รูปภาพไม่ถูกต้อง' }, 400);
            target.img = nextImg;
          }

          if (body.move === 'left' && idx > 0) {
            const tmp = variants[idx - 1];
            variants[idx - 1] = variants[idx];
            variants[idx] = tmp;
          } else if (body.move === 'right' && idx < variants.length - 1) {
            const tmp = variants[idx + 1];
            variants[idx + 1] = variants[idx];
            variants[idx] = tmp;
          }

          const nextTags = computeTags(curStyle.tags, variants);
          const now = new Date().toISOString();
          await env.DB.prepare(
            'UPDATE catalog_styles SET variants_json = ?, tags_json = ?, updated_at = ? WHERE id = ?'
          ).bind(JSON.stringify(variants), JSON.stringify(nextTags), now, styleId).run();

          if (target.img !== oldImg) {
            await cleanupUnusedImages(env.DB, [oldImg]);
          }

          const updated = await env.DB.prepare('SELECT * FROM catalog_styles WHERE id = ?').bind(styleId).first();
          return json({ ok: true, variant: target, style: rowToStyle(updated) });
        }

        if (method === 'DELETE') {
          if (curStyle.variants.length <= 1) {
            return json({ ok: false, error: 'ต้องมีสีอย่างน้อย 1 สี หากต้องการลบรุ่นนี้ให้กดปุ่ม "ลบรุ่น"' }, 400);
          }
          const removed = curStyle.variants[idx];
          const nextVariants = curStyle.variants.filter((v) => v.id !== variantId);
          const nextTags = computeTags(curStyle.tags, nextVariants);
          const now = new Date().toISOString();

          await env.DB.prepare(
            'UPDATE catalog_styles SET variants_json = ?, tags_json = ?, updated_at = ? WHERE id = ?'
          ).bind(JSON.stringify(nextVariants), JSON.stringify(nextTags), now, styleId).run();

          await cleanupUnusedImages(env.DB, [removed.img]);

          const updated = await env.DB.prepare('SELECT * FROM catalog_styles WHERE id = ?').bind(styleId).first();
          return json({ ok: true, style: rowToStyle(updated) });
        }
      }

      // Admin: Style update / delete (/api/admin/catalog/styles/:styleId)
      const styleMatch = path.match(/^\/api\/admin\/catalog\/styles\/([a-zA-Z0-9_-]+)$/);
      if (styleMatch) {
        if (!isAuthorized(request, env)) {
          return json({ ok: false, error: 'Unauthorized' }, 401);
        }
        await ensureCatalogTables(env.DB);
        const styleId = styleMatch[1];
        const existing = await env.DB.prepare('SELECT * FROM catalog_styles WHERE id = ?').bind(styleId).first();
        if (!existing) {
          return json({ ok: false, error: 'ไม่พบรุ่นโบว์นี้' }, 404);
        }

        if (method === 'PATCH') {
          let body = {};
          try { body = await request.json(); } catch (_) {
            return json({ ok: false, error: 'รูปแบบข้อมูลไม่ถูกต้อง' }, 400);
          }

          const curStyle = rowToStyle(existing);
          const oldUrls = collectStyleUrls(existing);

          const nextCode = body.code !== undefined ? String(body.code || '').trim().slice(0, 40) : curStyle.code;
          const nextName = body.name !== undefined ? String(body.name || '').trim().slice(0, 160) : curStyle.name;
          if (!nextName) return json({ ok: false, error: 'กรุณากรอกชื่อรุ่นโบว์' }, 400);

          const nextDesc = body.desc !== undefined ? String(body.desc || '').trim().slice(0, 500) : curStyle.desc;
          let nextPrice = curStyle.basePrice;
          if (body.basePrice !== undefined) {
            const rawPrice = Number(body.basePrice);
            if (!Number.isFinite(rawPrice) || rawPrice < 0 || rawPrice > 99999) {
              return json({ ok: false, error: 'ราคาสินค้าไม่ถูกต้อง' }, 400);
            }
            nextPrice = Math.round(rawPrice);
          }

          const nextHwToggle = body.supportsHwToggle !== undefined ? (body.supportsHwToggle ? 1 : 0) : (curStyle.supportsHwToggle ? 1 : 0);
          const nextCustomizable = body.customizable !== undefined ? (body.customizable ? 1 : 0) : (curStyle.customizable ? 1 : 0);
          const nextFixedSpec = body.fixedSpec !== undefined ? String(body.fixedSpec || '').trim().slice(0, 200) : curStyle.fixedSpec;
          const nextBackImg = body.backImg !== undefined ? sanitizeImgUrl(body.backImg) : curStyle.backImg;
          const nextIsActive = body.isActive !== undefined ? (body.isActive ? 1 : 0) : (curStyle.isActive ? 1 : 0);
          const nextSortOrder = body.sortOrder !== undefined ? Math.round(Number(body.sortOrder) || 0) : curStyle.sortOrder;

          let nextVariants = curStyle.variants;
          if (body.variants !== undefined) {
            nextVariants = normalizeVariants(body.variants);
            if (nextVariants.length === 0) {
              return json({ ok: false, error: 'ต้องมีสีอย่างน้อย 1 สี' }, 400);
            }
          }

          const nextTags = computeTags(body.tags !== undefined ? body.tags : curStyle.tags, nextVariants);
          const now = new Date().toISOString();

          await env.DB.prepare(
            `UPDATE catalog_styles SET
              code = ?, name = ?, desc = ?, base_price = ?, supports_hw_toggle = ?,
              customizable = ?, fixed_spec = ?, back_img = ?, tags_json = ?,
              variants_json = ?, sort_order = ?, is_active = ?, updated_at = ?
            WHERE id = ?`
          ).bind(
            nextCode || curStyle.code, nextName, nextDesc, nextPrice, nextHwToggle,
            nextCustomizable, nextFixedSpec, nextBackImg, JSON.stringify(nextTags),
            JSON.stringify(nextVariants), nextSortOrder, nextIsActive, now, styleId
          ).run();

          const newUrls = new Set([nextBackImg, ...nextVariants.map((v) => v.img)].filter(Boolean));
          const removedUrls = oldUrls.filter((u) => !newUrls.has(u));
          if (removedUrls.length > 0) {
            await cleanupUnusedImages(env.DB, removedUrls);
          }

          const updated = await env.DB.prepare('SELECT * FROM catalog_styles WHERE id = ?').bind(styleId).first();
          return json({ ok: true, style: rowToStyle(updated) });
        }

        if (method === 'DELETE') {
          const oldUrls = collectStyleUrls(existing);
          await env.DB.prepare('DELETE FROM catalog_styles WHERE id = ?').bind(styleId).run();
          await cleanupUnusedImages(env.DB, oldUrls);
          return json({ ok: true, deleted_id: styleId });
        }
      }

      return json({ ok: false, error: 'Not Found' }, 404);
    } catch (err) {
      return json({ ok: false, error: err?.message || 'Internal Server Error' }, 500);
    }
  },
};
