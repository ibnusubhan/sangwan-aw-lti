const express = require('express');
const bcrypt = require('bcryptjs');
const pool = require('../config/db');

const router = express.Router();

// Middleware cek validitas token perangkat tablet
async function loadDevice(req, res, next) {
  try {
    const result = await pool.query(
      'SELECT * FROM production_lines WHERE device_token = $1 AND is_active = TRUE',
      [req.params.token]
    );
    if (result.rows.length === 0) {
      return res.status(404).send('Perangkat Tablet tidak ditemukan atau sedang dinonaktifkan.');
    }
    req.device = result.rows[0];
    next();
  } catch (e) {
    console.error(e);
    res.status(500).send('Terjadi kesalahan server.');
  }
}

// 1. HALAMAN LOGIN KHUSUS TABLET (/tab/:token)
router.get('/tab/:token', loadDevice, (req, res) => {
  if (req.session.tabletUser && req.session.tabletToken === req.params.token) {
    return res.redirect(`/tab/${req.params.token}/work`);
  }
  res.render('tablet_login', {
    device: req.device,
    error: null,
  });
});

// Proses Login Operator di Tablet
router.post('/tab/:token/login', loadDevice, async (req, res) => {
  const { username, password } = req.body;
  try {
    const userRes = await pool.query(
      'SELECT * FROM users WHERE username = $1 AND is_active = TRUE',
      [username.trim()]
    );
    if (userRes.rows.length === 0) {
      return res.render('tablet_login', { device: req.device, error: 'Username tidak ditemukan atau nonaktif.' });
    }

    const user = userRes.rows[0];
    if (!['OPERATOR', 'SUPER_USER'].includes(user.role)) {
      return res.render('tablet_login', { device: req.device, error: 'Akun ini bukan role OPERATOR.' });
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return res.render('tablet_login', { device: req.device, error: 'Password salah.' });
    }

    req.session.tabletUser = { id: user.id, username: user.username, full_name: user.full_name, role: user.role };
    req.session.tabletToken = req.params.token;
    await pool.query('UPDATE production_lines SET last_seen = NOW() WHERE id = $1', [req.device.id]);

    res.redirect(`/tab/${req.params.token}/work`);
  } catch (e) {
    console.error(e);
    res.render('tablet_login', { device: req.device, error: 'Gagal memproses login.' });
  }
});

// 2. LAYAR KERJA TABLET OPERATOR (/tab/:token/work)
router.get('/tab/:token/work', loadDevice, async (req, res) => {
  if (!req.session.tabletUser || req.session.tabletToken !== req.params.token) {
    return res.redirect(`/tab/${req.params.token}`);
  }

  try {
    await pool.query('UPDATE production_lines SET last_seen = NOW() WHERE id = $1', [req.device.id]);

    // Ambil plan ACTIVE pada line ini + stok Warehouse & Finish Goods
    const plans = await pool.query(`
      SELECT pln.*, p.part_number, p.part_name, COALESCE(p.qty_per_box, 10) AS qty_per_box,
             COALESCE((SELECT SUM(qty) FROM executions e WHERE e.plan_id = pln.id), 0) AS total_ok,
             COALESCE((SELECT SUM(ng_qty) FROM executions e WHERE e.plan_id = pln.id), 0) AS total_ng,
             COALESCE((SELECT SUM(qty) FROM executions e WHERE e.plan_id = pln.id AND e.operator_id = $2), 0) AS my_ok,
             COALESCE((SELECT warehouse_qty FROM inventory_stocks s WHERE s.part_id = pln.part_id), 0) AS warehouse_stock,
             COALESCE((SELECT fg_qty FROM inventory_stocks s WHERE s.part_id = pln.part_id), 0) AS fg_stock
      FROM plans pln
      JOIN parts p ON pln.part_id = p.id
      WHERE pln.line_id = $1 AND pln.status = 'ACTIVE'
      ORDER BY pln.plan_date ASC, pln.id ASC
    `, [req.device.id, req.session.tabletUser.id]);

    const recentLogs = await pool.query(`
      SELECT e.*, p.part_number, u.full_name AS operator_name
      FROM executions e
      JOIN plans pln ON e.plan_id = pln.id
      JOIN parts p ON pln.part_id = p.id
      LEFT JOIN users u ON e.operator_id = u.id
      WHERE pln.line_id = $1
      ORDER BY e.created_at DESC LIMIT 12
    `, [req.device.id]);

    res.render('tablet_work', {
      device: req.device,
      operator: req.session.tabletUser,
      plans: plans.rows,
      recentLogs: recentLogs.rows,
      msg: req.query.msg || null,
      err: req.query.err || null,
    });
  } catch (e) {
    console.error(e);
    res.status(500).send('Gagal memuat layar kerja operator.');
  }
});

// 3. PROSES INPUT BOX (10 PCS OK) + CATAT NG -> MASUK FINISH GOODS
router.post('/tab/:token/submit', loadDevice, async (req, res) => {
  if (!req.session.tabletUser || req.session.tabletToken !== req.params.token) {
    return res.redirect(`/tab/${req.params.token}`);
  }

  const { plan_id, ok_qty, ng_qty, box_remark } = req.body;
  const numOk = parseInt(ok_qty) || 0;
  const numNg = parseInt(ng_qty) || 0;
  const totalConsumed = numOk + numNg;

  const client = await pool.connect();

  try {
    if (totalConsumed <= 0) throw new Error('Jumlah OK atau NG minimal harus lebih dari 0.');

    await client.query('BEGIN');

    const planRes = await client.query(
      'SELECT pln.*, p.part_number FROM plans pln JOIN parts p ON pln.part_id = p.id WHERE pln.id = $1 AND pln.line_id = $2 FOR UPDATE',
      [plan_id, req.device.id]
    );
    if (planRes.rows.length === 0) throw new Error('Plan tidak ditemukan untuk line ini.');
    const plan = planRes.rows[0];

    // Cek stok awal dari Warehouse
    const stockRes = await client.query(
      'SELECT warehouse_qty FROM inventory_stocks WHERE part_id = $1 FOR UPDATE',
      [plan.part_id]
    );
    const currentWh = stockRes.rows.length ? stockRes.rows[0].warehouse_qty : 0;
    if (currentWh < totalConsumed) {
      throw new Error(`Stok Warehouse untuk ${plan.part_number} tidak cukup (Tersedia: ${currentWh} pcs, dibutuhkan: ${totalConsumed} pcs).`);
    }

    // 1. Catat hasil packing/assembly operator (OK masuk qty, NG masuk ng_qty)
    await client.query(
      'INSERT INTO executions (plan_id, operator_id, serial_number, qty, ng_qty, box_count) VALUES ($1, $2, $3, $4, $5, $6)',
      [plan.id, req.session.tabletUser.id, box_remark ? box_remark.trim().toUpperCase() : '1 BOX (10 PCS)', numOk, numNg, numOk > 0 ? 1 : 0]
    );

    // 2. Potong stok Warehouse sejumlah (OK + NG), dan tambahkan OK ke Finish Goods (fg_qty) serta catat total NG
    await client.query(
      `UPDATE inventory_stocks 
       SET warehouse_qty = warehouse_qty - $1,
           fg_qty = fg_qty + $2,
           ng_qty = ng_qty + $3,
           updated_at = NOW()
       WHERE part_id = $4`,
      [totalConsumed, numOk, numNg, plan.part_id]
    );

    // 3. Catat log movement ke Finish Goods
    await client.query(
      'INSERT INTO stock_movements (part_id, line_id, movement_type, qty, remark, created_by) VALUES ($1, $2, $3, $4, $5, $6)',
      [plan.part_id, req.device.id, 'FINISH_GOOD', numOk, `Packing Box: +${numOk} OK, ${numNg} NG (${req.device.line_name})`, req.session.tabletUser.id]
    );

    // 4. Cek apakah target plan OK sudah tercapai 100%
    const sumRes = await client.query('SELECT COALESCE(SUM(qty), 0) AS total FROM executions WHERE plan_id = $1', [plan.id]);
    if (parseInt(sumRes.rows[0].total) >= plan.target_qty) {
      await client.query("UPDATE plans SET status = 'COMPLETED' WHERE id = $1", [plan.id]);
    }

    await client.query('UPDATE production_lines SET last_seen = NOW() WHERE id = $1', [req.device.id]);
    await client.query('COMMIT');

    const io = req.app.get('io');
    if (io) io.emit('production_updated', { line_id: req.device.id, plan_id: plan.id });

    res.redirect(`/tab/${req.params.token}/work?msg=Berhasil input ${plan.part_number}: +${numOk} pcs OK (1 Box) & ${numNg} pcs NG -> Masuk Finish Goods`);
  } catch (e) {
    await client.query('ROLLBACK');
    res.redirect(`/tab/${req.params.token}/work?err=` + encodeURIComponent(e.message));
  } finally {
    client.release();
  }
});

// Logout Operator dari Tablet
router.get('/tab/:token/logout', (req, res) => {
  req.session.tabletUser = null;
  req.session.tabletToken = null;
  res.redirect(`/tab/${req.params.token}`);
});

module.exports = router;