const express = require('express');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const XLSX = require('xlsx');
const pool = require('../config/db');
const { isAuthenticated, authorizeRoles } = require('../middleware/auth');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });

// Pastikan kolom remark & tabel production_logs tersedia otomatis
(async () => {
  try {
    await pool.query('ALTER TABLE plans ADD COLUMN IF NOT EXISTS remark TEXT');
    await pool.query(`
      CREATE TABLE IF NOT EXISTS production_logs (
        id SERIAL PRIMARY KEY,
        plan_id INTEGER,
        plan_date DATE NOT NULL DEFAULT CURRENT_DATE,
        area_code VARCHAR(20),
        line_name VARCHAR(100),
        part_number VARCHAR(100),
        action_type VARCHAR(50) NOT NULL,
        detail TEXT NOT NULL,
        remark TEXT,
        user_name VARCHAR(100),
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
  } catch (err) {
    console.error('Info inisialisasi tabel log:', err.message);
  }
})();

function getOperationalShiftDate() {
  const jakartaNow = new Date(
    new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta' })
  );
  if (jakartaNow.getHours() < 7) {
    jakartaNow.setDate(jakartaNow.getDate() - 1);
  }
  const yyyy = jakartaNow.getFullYear();
  const mm = String(jakartaNow.getMonth() + 1).padStart(2, '0');
  const dd = String(jakartaNow.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

async function writeProductionLog(dbClient, { planId = null, planDate, areaCode, lineName, partNumber, actionType, detail, remark = null, userName }) {
  await dbClient.query(
    `INSERT INTO production_logs (plan_id, plan_date, area_code, line_name, part_number, action_type, detail, remark, user_name, created_at)
     VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, NOW())`,
    [planId, planDate || getOperationalShiftDate(), areaCode, lineName, partNumber, actionType, detail, remark, userName || 'System']
  );
}

// ==========================================
// 1. MASTER PART NUMBER & IMPORT EXCEL (SUPER_USER & LEADER)
// ==========================================
router.get('/master', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), async (req, res) => {
  try {
    const parts = await pool.query('SELECT * FROM parts ORDER BY customer ASC, model ASC, part_number ASC');
    res.render('master', {
      user: req.session.user,
      parts: parts.rows,
      msg: req.query.msg || null,
      err: req.query.err || null,
    });
  } catch (e) {
    console.error(e);
    res.status(500).send('Gagal memuat halaman Master Part.');
  }
});

router.get('/master/template', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), (req, res) => {
  const sheetRows = [
    ['LIST TARGET DEPT. ASSEMBLING'],
    ['NO', 'CUSTOMER', 'MODEL', 'PART NO', 'PART NAME', 'UPH / TARGET PERJAM', 'QTY / BOX', 'REMARK'],
    [1, 'ART WIRE', '23MY', 'MZ336151', 'TAILGATE GARNISH', '8 EA', 10, '>>> PROSES ASSY'],
    [2, 'ART WIRE', '5H45', '84992B001P', 'PLATE LUG RR', '30 EA', 10, '>>> PROSES ASSY'],
    [3, 'ART WIRE', '26MY', '7211AW091P', 'TRIM,CTR PILLAR UPR LH', '100 EA', 10, '>>> NO PROSES ASSY / INSPECT SAJA'],
  ];

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(sheetRows);
  ws['!cols'] = [
    { wch: 6 }, { wch: 16 }, { wch: 12 }, { wch: 18 },
    { wch: 30 }, { wch: 22 }, { wch: 12 }, { wch: 34 },
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'MASTER_PART');

  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', 'attachment; filename="Template_Master_Part_SWD.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buffer);
});

router.get('/master/export', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT customer, model, part_number, part_name, uph_standard,
             COALESCE(qty_per_box, 10)::int AS qty_per_box, remark
      FROM parts
      ORDER BY customer ASC, model ASC, part_number ASC
    `);

    const sheetRows = [
      ['LIST TARGET DEPT. ASSEMBLING'],
      ['NO', 'CUSTOMER', 'MODEL', 'PART NO', 'PART NAME', 'UPH / TARGET PERJAM', 'QTY / BOX', 'REMARK'],
    ];

    result.rows.forEach((p, idx) => {
      sheetRows.push([
        idx + 1,
        p.customer || 'ART WIRE',
        p.model || '-',
        p.part_number,
        p.part_name,
        `${p.uph_standard} EA`,
        p.qty_per_box,
        p.remark || '',
      ]);
    });

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet(sheetRows);
    ws['!cols'] = [
      { wch: 6 }, { wch: 16 }, { wch: 12 }, { wch: 18 },
      { wch: 30 }, { wch: 22 }, { wch: 12 }, { wch: 34 },
    ];
    XLSX.utils.book_append_sheet(wb, ws, 'MASTER_PART');

    const today = getOperationalShiftDate();
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Disposition', `attachment; filename="Data_Master_Part_SWD_${today}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (e) {
    console.error(e);
    res.redirect('/master?err=Gagal mengunduh file Excel Master Part');
  }
});

router.post('/master/import', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), upload.single('excel_file'), async (req, res) => {
  if (!req.file) {
    return res.redirect('/master?err=Silakan pilih file Excel (.xlsx atau .xls) terlebih dahulu');
  }

  const client = await pool.connect();
  try {
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    await client.query('BEGIN');
    let inserted = 0;
    let updated = 0;

    for (const sheetName of workbook.SheetNames) {
      const matrix = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: '' });
      if (!matrix || matrix.length === 0) continue;

      let headerRowIdx = -1;
      for (let r = 0; r < Math.min(matrix.length, 10); r++) {
        const rowUpper = matrix[r].map(c => String(c).trim().toUpperCase());
        if (rowUpper.some(c => c.includes('PART NO') || c.includes('PART_NUMBER') || c === 'PART')) {
          headerRowIdx = r;
          break;
        }
      }
      if (headerRowIdx === -1) continue;

      const headers = matrix[headerRowIdx].map(c => String(c).trim().toUpperCase());
      const idxCustomer = headers.findIndex(h => h.includes('CUSTOMER'));
      const idxModel = headers.findIndex(h => h.includes('MODEL'));
      const idxPartNo = headers.findIndex(h => h.includes('PART NO') || h.includes('PART_NUMBER') || h === 'PART');
      const idxPartName = headers.findIndex(h => h.includes('PART NAME') || h.includes('PART_NAME') || h.includes('NAMA'));
      const idxUph = headers.findIndex(h => h.includes('UPH') || h.includes('TARGET'));
      const idxBox = headers.findIndex(h => h.includes('BOX'));
      const idxRemark = headers.findIndex(h => h.includes('REMARK') || h.includes('KETERANGAN'));

      if (idxPartNo === -1) continue;

      for (let r = headerRowIdx + 1; r < matrix.length; r++) {
        const row = matrix[r];
        const partNumber = String(row[idxPartNo] || '').trim().toUpperCase();
        if (!partNumber || partNumber === 'PART NO' || partNumber === 'TOTAL') continue;

        const customer = idxCustomer !== -1 ? String(row[idxCustomer] || '').trim().toUpperCase() : 'ART WIRE';
        const model = idxModel !== -1 ? String(row[idxModel] || '').trim().toUpperCase() : '';
        const partName = idxPartName !== -1 ? String(row[idxPartName] || '').trim() : partNumber;

        const rawUph = idxUph !== -1 ? String(row[idxUph] || '').replace(/[^0-9]/g, '') : '';
        const uph = parseInt(rawUph) || 30;

        const rawBox = idxBox !== -1 ? String(row[idxBox] || '').replace(/[^0-9]/g, '') : '';
        const qtyBox = parseInt(rawBox) || 10;

        const remark = idxRemark !== -1 ? String(row[idxRemark] || '').trim() : '';

        const cek = await client.query('SELECT id FROM parts WHERE part_number = $1', [partNumber]);
        if (cek.rows.length > 0) {
          await client.query(
            `UPDATE parts
             SET customer = COALESCE(NULLIF($1, ''), customer),
                 model = COALESCE(NULLIF($2, ''), model),
                 part_name = COALESCE(NULLIF($3, ''), part_name),
                 uph_standard = $4,
                 qty_per_box = COALESCE(NULLIF($5, 0), qty_per_box),
                 remark = COALESCE(NULLIF($6, ''), remark)
             WHERE id = $7`,
            [customer, model, partName || partNumber, uph, idxBox !== -1 ? qtyBox : 0, remark, cek.rows[0].id]
          );
          updated++;
        } else {
          await client.query(
            `INSERT INTO parts (customer, model, part_number, part_name, line, uph_standard, qty_per_box, remark)
             VALUES ($1, $2, $3, $4, 'AW', $5, $6, $7)`,
            [customer || 'ART WIRE', model, partNumber, partName || partNumber, uph, qtyBox, remark]
          );
          inserted++;
        }
      }
    }

    await client.query('COMMIT');
    res.redirect(`/master?msg=Import Excel selesai: ${inserted} Part baru ditambahkan, ${updated} Part diperbarui.`);
  } catch (e) {
    await client.query('ROLLBACK');
    console.error(e);
    res.redirect('/master?err=Gagal membaca file Excel: ' + encodeURIComponent(e.message));
  } finally {
    client.release();
  }
});

router.post('/master/part', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), async (req, res) => {
  const { customer, model, part_number, part_name, uph_standard, qty_per_box, remark } = req.body;
  try {
    await pool.query(
      `INSERT INTO parts (customer, model, part_number, part_name, line, uph_standard, qty_per_box, remark)
       VALUES ($1, $2, $3, $4, 'AW', $5, $6, $7)`,
      [
        (customer || 'ART WIRE').trim().toUpperCase(),
        (model || '').trim().toUpperCase(),
        part_number.trim().toUpperCase(),
        part_name.trim(),
        parseInt(uph_standard) || 30,
        parseInt(qty_per_box) || 10,
        (remark || '').trim(),
      ]
    );
    res.redirect('/master?msg=Part Number baru berhasil ditambahkan');
  } catch (e) {
    console.error(e);
    res.redirect('/master?err=Part Number sudah terdaftar atau data tidak valid');
  }
});

router.post('/master/part/box/:id', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), async (req, res) => {
  const qtyBox = parseInt(req.body.qty_per_box) || 10;
  try {
    await pool.query('UPDATE parts SET qty_per_box = $1 WHERE id = $2', [qtyBox, req.params.id]);
    const io = req.app.get('io');
    if (io) io.emit('production_updated', {});
    res.redirect('/master?msg=Kapasitas isi per box berhasil diperbarui');
  } catch (e) {
    console.error(e);
    res.redirect('/master?err=Gagal memperbarui kapasitas box');
  }
});

router.post('/master/part/delete/:id', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), async (req, res) => {
  try {
    const cekPlan = await pool.query('SELECT COUNT(*)::int AS cnt FROM plans WHERE part_id = $1', [req.params.id]);
    if (cekPlan.rows[0].cnt > 0) {
      return res.redirect('/master?err=Part Number tidak bisa dihapus karena masih terpakai di riwayat Plan. Hapus Plan terkait terlebih dahulu.');
    }

    await pool.query('DELETE FROM inventory_stocks WHERE part_id = $1', [req.params.id]);
    await pool.query('DELETE FROM stock_movements WHERE part_id = $1', [req.params.id]);
    await pool.query('DELETE FROM parts WHERE id = $1', [req.params.id]);

    res.redirect('/master?msg=Part Number berhasil dihapus');
  } catch (e) {
    console.error(e);
    res.redirect('/master?err=Gagal menghapus Part Number');
  }
});

// ==========================================
// 2. LEADER: INPUT PLAN, EDIT PLAN & UPDATE AKTUAL + LOGGING
// ==========================================
router.get('/plan', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), async (req, res) => {
  try {
    const activeShiftDate = getOperationalShiftDate();
    const viewScope = req.query.scope === 'all' ? 'all' : 'today';

    const lines = await pool.query('SELECT * FROM production_lines WHERE is_active = TRUE ORDER BY id ASC');
    const parts = await pool.query('SELECT * FROM parts ORDER BY model ASC, part_number ASC');

    const plans = viewScope === 'all'
      ? await pool.query(`
          SELECT pln.*, l.line_name, l.area_code, p.part_number, p.part_name, p.model, p.customer, p.remark AS part_remark,
                 COALESCE(p.qty_per_box, 10)::int AS qty_per_box,
                 COALESCE((SELECT SUM(qty) FROM executions e WHERE e.plan_id = pln.id), 0)::int AS actual_ok,
                 COALESCE((SELECT SUM(ng_qty) FROM executions e WHERE e.plan_id = pln.id), 0)::int AS actual_ng
          FROM plans pln
          JOIN production_lines l ON pln.line_id = l.id
          JOIN parts p ON pln.part_id = p.id
          ORDER BY pln.plan_date DESC, pln.id DESC
          LIMIT 200
        `)
      : await pool.query(
          `
          SELECT pln.*, l.line_name, l.area_code, p.part_number, p.part_name, p.model, p.customer, p.remark AS part_remark,
                 COALESCE(p.qty_per_box, 10)::int AS qty_per_box,
                 COALESCE((SELECT SUM(qty) FROM executions e WHERE e.plan_id = pln.id), 0)::int AS actual_ok,
                 COALESCE((SELECT SUM(ng_qty) FROM executions e WHERE e.plan_id = pln.id), 0)::int AS actual_ng
          FROM plans pln
          JOIN production_lines l ON pln.line_id = l.id
          JOIN parts p ON pln.part_id = p.id
          WHERE pln.plan_date = $1::date
            AND pln.status = 'ACTIVE'
          ORDER BY pln.id DESC
          `,
          [activeShiftDate]
        );

    res.render('plan', {
      user: req.session.user,
      lines: lines.rows,
      parts: parts.rows,
      plans: plans.rows,
      today: activeShiftDate,
      viewScope,
      msg: req.query.msg || null,
      err: req.query.err || null,
    });
  } catch (e) {
    console.error(e);
    res.status(500).send('Gagal memuat halaman Plan & Aktual Leader.');
  }
});

// Buat Plan Baru oleh Leader + Catat Log
router.post('/plan', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), async (req, res) => {
  const { plan_date, line_id, part_id, target_qty, remark } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const partRes = await client.query('SELECT part_number, part_name, uph_standard FROM parts WHERE id = $1', [part_id]);
    const partInfo = partRes.rows[0] || { part_number: '-', part_name: '-', uph_standard: 30 };

    const lineRes = await client.query('SELECT line_name, area_code FROM production_lines WHERE id = $1', [line_id]);
    const lineInfo = lineRes.rows[0] || { line_name: '-', area_code: 'AW' };

    const shiftDate = plan_date || getOperationalShiftDate();
    const targetNum = parseInt(target_qty);
    const cleanRemark = remark && remark.trim() ? remark.trim() : null;

    const insPlan = await client.query(
      'INSERT INTO plans (plan_date, line, line_id, part_id, target_qty, uph_standard, created_by, started_at, remark) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8) RETURNING id',
      [shiftDate, lineInfo.area_code, line_id, part_id, targetNum, partInfo.uph_standard, req.session.user.id, cleanRemark]
    );

    await writeProductionLog(client, {
      planId: insPlan.rows[0].id,
      planDate: shiftDate,
      areaCode: lineInfo.area_code,
      lineName: lineInfo.line_name,
      partNumber: partInfo.part_number,
      actionType: 'BUAT PLAN',
      detail: `Membuat plan baru target ${targetNum} EA (${partInfo.part_name})`,
      remark: cleanRemark,
      userName: req.session.user.full_name,
    });

    await client.query('COMMIT');

    const io = req.app.get('io');
    if (io) io.emit('production_updated', { line_id: parseInt(line_id) });

    res.redirect('/plan?msg=Plan produksi berhasil dibuat dan tampil di TV Andon');
  } catch (e) {
    await client.query('ROLLBACK');
    console.error(e);
    res.redirect('/plan?err=Gagal menyimpan plan produksi: ' + encodeURIComponent(e.message));
  } finally {
    client.release();
  }
});

// Edit Plan yang Sudah Dibuat (Perbaikan tipe parameter $7::varchar)
router.post('/plan/update/:id', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), async (req, res) => {
  const { line_id, part_id, target_qty, remark, scope } = req.body;
  const scopeParam = scope === 'all' ? '&scope=all' : '';
  const planId = parseInt(req.params.id);
  const newTarget = Math.max(1, parseInt(target_qty) || 1);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const oldPlanRes = await client.query(
      `SELECT pln.line_id, pln.plan_date, pln.target_qty, pln.remark, l.line_name, p.part_number
       FROM plans pln
       JOIN production_lines l ON pln.line_id = l.id
       JOIN parts p ON pln.part_id = p.id
       WHERE pln.id = $1 FOR UPDATE`,
      [planId]
    );
    if (oldPlanRes.rows.length === 0) throw new Error('Data plan tidak ditemukan.');
    const oldPlan = oldPlanRes.rows[0];

    const partRes = await client.query('SELECT part_number, uph_standard FROM parts WHERE id = $1', [part_id]);
    const newPart = partRes.rows[0] || { part_number: '-', uph_standard: 30 };

    const lineRes = await client.query('SELECT line_name, area_code FROM production_lines WHERE id = $1', [line_id]);
    const newLine = lineRes.rows[0] || { line_name: '-', area_code: 'AW' };

    const sumRes = await client.query('SELECT COALESCE(SUM(qty), 0)::int AS total FROM executions WHERE plan_id = $1', [planId]);
    const totalOk = sumRes.rows[0].total;
    const isCompleted = totalOk >= newTarget;
    const newStatus = isCompleted ? 'COMPLETED' : 'ACTIVE';
    const cleanRemark = remark && remark.trim() ? remark.trim() : null;

    await client.query(
      `UPDATE plans
       SET line = $1,
           line_id = $2,
           part_id = $3,
           target_qty = $4,
           uph_standard = $5,
           remark = $6,
           status = $7::varchar,
           completed_at = CASE WHEN $7::varchar = 'COMPLETED' THEN COALESCE(completed_at, NOW()) ELSE NULL END
       WHERE id = $8`,
      [
        newLine.area_code,
        parseInt(line_id),
        parseInt(part_id),
        newTarget,
        newPart.uph_standard,
        cleanRemark,
        newStatus,
        planId,
      ]
    );

    const changes = [];
    if (oldPlan.line_name !== newLine.line_name) changes.push(`Line: ${oldPlan.line_name} → ${newLine.line_name}`);
    if (oldPlan.part_number !== newPart.part_number) changes.push(`Part: ${oldPlan.part_number} → ${newPart.part_number}`);
    if (parseInt(oldPlan.target_qty) !== newTarget) changes.push(`Target: ${oldPlan.target_qty} → ${newTarget} EA`);
    if ((oldPlan.remark || '') !== (cleanRemark || '')) changes.push(`Remark diubah`);

    await writeProductionLog(client, {
      planId,
      planDate: oldPlan.plan_date,
      areaCode: newLine.area_code,
      lineName: newLine.line_name,
      partNumber: newPart.part_number,
      actionType: isCompleted ? 'SELESAI 100%' : 'EDIT PLAN',
      detail: changes.length > 0 ? `Revisi plan (${changes.join(', ')})` : 'Menyimpan pembaruan plan',
      remark: cleanRemark,
      userName: req.session.user.full_name,
    });

    await client.query('COMMIT');

    const io = req.app.get('io');
    if (io) {
      io.emit('production_updated', { line_id: parseInt(line_id), plan_id: planId });
      if (oldPlan.line_id && oldPlan.line_id !== parseInt(line_id)) {
        io.emit('production_updated', { line_id: oldPlan.line_id });
      }
    }

    const msgText = isCompleted
      ? `Revisi plan disimpan! Karena aktual (${totalOk} EA) sudah mencapai target baru (${newTarget} EA), plan otomatis SELESAI 100% dan TV kembali STANDBY.`
      : 'Revisi plan berhasil disimpan dan dicatat ke log!';

    res.redirect(`/plan?msg=${encodeURIComponent(msgText)}${scopeParam}`);
  } catch (e) {
    await client.query('ROLLBACK');
    console.error(e);
    res.redirect(`/plan?err=${encodeURIComponent('Gagal mengedit plan: ' + e.message)}${scopeParam}`);
  } finally {
    client.release();
  }
});

// Input Hasil Aktual (OK & NG) + Catat Log
router.post('/plan/actual', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), async (req, res) => {
  const { plan_id, ok_qty, ng_qty, remark, scope } = req.body;
  const scopeParam = scope === 'all' ? '&scope=all' : '';
  const numOk = parseInt(ok_qty) || 0;
  const numNg = parseInt(ng_qty) || 0;
  const client = await pool.connect();

  try {
    if (numOk <= 0 && numNg <= 0) {
      throw new Error('Isi jumlah Aktual OK atau NG minimal lebih dari 0.');
    }

    await client.query('BEGIN');

    const planRes = await client.query(
      `SELECT pln.*, p.part_number, COALESCE(p.qty_per_box, 10)::int AS qty_per_box, l.line_name, l.area_code
       FROM plans pln
       JOIN parts p ON pln.part_id = p.id
       JOIN production_lines l ON pln.line_id = l.id
       WHERE pln.id = $1 FOR UPDATE`,
      [plan_id]
    );
    if (planRes.rows.length === 0) throw new Error('Plan tidak ditemukan.');
    const plan = planRes.rows[0];
    const perBox = plan.qty_per_box || 10;
    const calcBox = Math.floor(numOk / perBox);
    const cleanRemark = remark && remark.trim() ? remark.trim() : null;

    const execNote = cleanRemark
      ? cleanRemark.toUpperCase()
      : `INPUT LEADER (${calcBox} BOX @${perBox})`;

    await client.query(
      'INSERT INTO executions (plan_id, operator_id, serial_number, qty, ng_qty, box_count) VALUES ($1, $2, $3, $4, $5, $6)',
      [plan.id, req.session.user.id, execNote, numOk, numNg, calcBox]
    );

    const sumRes = await client.query('SELECT COALESCE(SUM(qty), 0)::int AS total FROM executions WHERE plan_id = $1', [plan.id]);
    const totalOkNow = sumRes.rows[0].total;
    const isCompletedNow = totalOkNow >= plan.target_qty;

    if (isCompletedNow) {
      await client.query("UPDATE plans SET status = 'COMPLETED', completed_at = COALESCE(completed_at, NOW()) WHERE id = $1", [plan.id]);
    } else {
      await client.query("UPDATE plans SET status = 'ACTIVE', completed_at = NULL WHERE id = $1", [plan.id]);
    }

    await writeProductionLog(client, {
      planId: plan.id,
      planDate: plan.plan_date,
      areaCode: plan.area_code,
      lineName: plan.line_name,
      partNumber: plan.part_number,
      actionType: isCompletedNow ? 'SELESAI 100%' : 'UPDATE AKTUAL',
      detail: `Input +${numOk} OK (${calcBox} Box), +${numNg} NG • Total: ${totalOkNow}/${plan.target_qty} EA`,
      remark: cleanRemark,
      userName: req.session.user.full_name,
    });

    await client.query('UPDATE production_lines SET last_seen = NOW() WHERE id = $1', [plan.line_id]);
    await client.query('COMMIT');

    const io = req.app.get('io');
    if (io) io.emit('production_updated', { line_id: plan.line_id, plan_id: plan.id });

    const doneMsg = isCompletedNow
      ? `Target ${plan.line_name} (${plan.part_number}) SELESAI 100%! Layar TV otomatis kembali STANDBY.`
      : `Aktual ${plan.line_name} (${plan.part_number}) +${numOk} OK, ${numNg} NG berhasil diupdate ke TV!`;

    res.redirect(`/plan?msg=${encodeURIComponent(doneMsg)}${scopeParam}`);
  } catch (e) {
    await client.query('ROLLBACK');
    res.redirect(`/plan?err=${encodeURIComponent(e.message)}${scopeParam}`);
  } finally {
    client.release();
  }
});

// Hapus Plan + Catat Log Penghapusan
router.post('/plan/delete/:id', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), async (req, res) => {
  const scopeParam = req.body.scope === 'all' ? '&scope=all' : '';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const planRes = await client.query(
      `SELECT pln.line_id, pln.plan_date, pln.target_qty, l.line_name, l.area_code, p.part_number
       FROM plans pln
       JOIN production_lines l ON pln.line_id = l.id
       JOIN parts p ON pln.part_id = p.id
       WHERE pln.id = $1`,
      [req.params.id]
    );
    const info = planRes.rows[0];

    await client.query('DELETE FROM executions WHERE plan_id = $1', [req.params.id]);
    await client.query('DELETE FROM plans WHERE id = $1', [req.params.id]);

    if (info) {
      await writeProductionLog(client, {
        planId: parseInt(req.params.id),
        planDate: info.plan_date,
        areaCode: info.area_code,
        lineName: info.line_name,
        partNumber: info.part_number,
        actionType: 'HAPUS PLAN',
        detail: `Menghapus plan target ${info.target_qty} EA`,
        remark: null,
        userName: req.session.user.full_name,
      });
    }

    await client.query('COMMIT');

    const io = req.app.get('io');
    if (io && info) io.emit('production_updated', { line_id: info.line_id });

    res.redirect(`/plan?msg=Plan+dan+data+aktual+berhasil+dihapus${scopeParam}`);
  } catch (e) {
    await client.query('ROLLBACK');
    console.error(e);
    res.redirect(`/plan?err=Gagal+menghapus+plan${scopeParam}`);
  } finally {
    client.release();
  }
});

// ==========================================
// 3. LAPORAN HASIL PRODUKSI, LOG AKTIVITAS & EXPORT EXCEL
// ==========================================
async function fetchReportData(startDate, endDate, area) {
  const params = [startDate, endDate];
  let areaFilter = '';
  let logAreaFilter = '';
  if (area && area !== 'ALL') {
    params.push(area);
    areaFilter = 'AND l.area_code = $3';
    logAreaFilter = 'AND area_code = $3';
  }

  const res = await pool.query(
    `SELECT pln.id, pln.plan_date, pln.target_qty, pln.uph_standard, pln.status, pln.remark,
            COALESCE(pln.started_at, pln.created_at) AS started_at,
            pln.completed_at,
            EXTRACT(EPOCH FROM (COALESCE(pln.completed_at, NOW()) - COALESCE(pln.started_at, pln.created_at))) / 3600.0 AS elapsed_hours,
            l.id AS line_id, l.area_code, l.line_name,
            p.customer, p.model, p.part_number, p.part_name, COALESCE(p.qty_per_box, 10)::int AS qty_per_box,
            COALESCE((SELECT SUM(qty) FROM executions e WHERE e.plan_id = pln.id), 0)::int AS actual_ok,
            COALESCE((SELECT SUM(ng_qty) FROM executions e WHERE e.plan_id = pln.id), 0)::int AS actual_ng,
            COALESCE((SELECT COUNT(*) FROM executions e WHERE e.plan_id = pln.id), 0)::int AS input_count,
            (SELECT TO_CHAR(MAX(e.created_at), 'HH24:MI') FROM executions e WHERE e.plan_id = pln.id) AS last_update_time,
            COALESCE(
              (SELECT u.full_name FROM executions e JOIN users u ON e.operator_id = u.id WHERE e.plan_id = pln.id ORDER BY e.created_at DESC LIMIT 1),
              (SELECT u2.full_name FROM users u2 WHERE u2.id = pln.created_by)
            ) AS leader_name
     FROM plans pln
     JOIN production_lines l ON pln.line_id = l.id
     JOIN parts p ON pln.part_id = p.id
     WHERE pln.plan_date BETWEEN $1 AND $2
     ${areaFilter}
     ORDER BY pln.plan_date DESC, l.area_code ASC, l.id ASC, pln.id ASC`,
    params
  );

  const logsRes = await pool.query(
    `SELECT id, plan_id, plan_date, area_code, line_name, part_number, action_type, detail, remark, user_name,
            TO_CHAR(created_at, 'DD/MM/YYYY HH24:MI:SS') AS log_time_wib
     FROM production_logs
     WHERE plan_date BETWEEN $1 AND $2
     ${logAreaFilter}
     ORDER BY created_at DESC, id DESC
     LIMIT 500`,
    params
  );

  const rows = res.rows.map((r) => {
    const rawHours = Math.max(0.01, parseFloat(r.elapsed_hours || 0));
    const effectiveHours = Math.max(1, rawHours);
    const actualUph = r.actual_ok > 0 ? Math.round(r.actual_ok / effectiveHours).toString() : '0';
    return {
      ...r,
      elapsed_hours: rawHours.toFixed(2),
      actual_uph: actualUph,
    };
  });

  const totalTarget = rows.reduce((acc, r) => acc + parseInt(r.target_qty || 0), 0);
  const totalOk = rows.reduce((acc, r) => acc + parseInt(r.actual_ok || 0), 0);
  const totalNg = rows.reduce((acc, r) => acc + parseInt(r.actual_ng || 0), 0);
  const totalBox = rows.reduce((acc, r) => acc + Math.floor(parseInt(r.actual_ok || 0) / (r.qty_per_box || 10)), 0);
  const achievement = totalTarget > 0 ? ((totalOk / totalTarget) * 100).toFixed(1) : '0.0';
  const ngRate = (totalOk + totalNg) > 0 ? ((totalNg / (totalOk + totalNg)) * 100).toFixed(2) : '0.00';

  const lineMap = {};
  rows.forEach((r) => {
    if (!lineMap[r.line_name]) {
      lineMap[r.line_name] = { line_name: r.line_name, target: 0, ok: 0, ng: 0 };
    }
    lineMap[r.line_name].target += parseInt(r.target_qty || 0);
    lineMap[r.line_name].ok += parseInt(r.actual_ok || 0);
    lineMap[r.line_name].ng += parseInt(r.actual_ng || 0);
  });
  const chartData = Object.values(lineMap);

  return {
    rows,
    logs: logsRes.rows,
    chartData,
    summary: { totalTarget, totalOk, totalNg, totalBox, achievement, ngRate },
  };
}

router.get('/reports', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), async (req, res) => {
  try {
    const today = getOperationalShiftDate();
    const startDate = req.query.start_date || today;
    const endDate = req.query.end_date || today;
    const area = req.query.area || 'ALL';

    const { rows, logs, chartData, summary } = await fetchReportData(startDate, endDate, area);

    res.render('reports', {
      user: req.session.user,
      rows,
      logs,
      chartData,
      summary,
      startDate,
      endDate,
      area,
    });
  } catch (e) {
    console.error(e);
    res.status(500).send('Gagal memuat halaman Laporan Produksi.');
  }
});

router.get('/reports/export', isAuthenticated, authorizeRoles('SUPER_USER', 'LEADER'), async (req, res) => {
  try {
    const today = getOperationalShiftDate();
    const startDate = req.query.start_date || today;
    const endDate = req.query.end_date || today;
    const area = req.query.area || 'ALL';

    const { rows, logs, summary } = await fetchReportData(startDate, endDate, area);

    const excelRows = rows.map((r, idx) => {
      const perBox = r.qty_per_box || 10;
      const boxes = Math.floor(r.actual_ok / perBox);
      const ach = r.target_qty > 0 ? `${((r.actual_ok / r.target_qty) * 100).toFixed(1)}%` : '0.0%';
      return {
        No: idx + 1,
        Tanggal: new Date(r.plan_date).toLocaleDateString('id-ID'),
        Area: r.area_code,
        Line: r.line_name,
        Customer: r.customer || 'ART WIRE',
        Model: r.model || '-',
        'Part No': r.part_number,
        'Part Name': r.part_name,
        'Isi / Box': perBox,
        'Target (Pcs)': r.target_qty,
        'Aktual OK (Pcs)': r.actual_ok,
        'Total Box': boxes,
        'Total NG (Pcs)': r.actual_ng,
        'Std UPH (EA/Jam)': r.uph_standard,
        'Durasi (Jam)': r.elapsed_hours,
        'UPH Aktual (EA/Jam)': r.actual_uph,
        Achievement: ach,
        'Leader Input': r.leader_name || '-',
        Remark: r.remark || '-',
        Status: r.status,
      };
    });

    excelRows.push({
      No: '',
      Tanggal: 'TOTAL',
      Area: area,
      Line: '',
      Customer: '',
      Model: '',
      'Part No': '',
      'Part Name': '',
      'Isi / Box': '',
      'Target (Pcs)': summary.totalTarget,
      'Aktual OK (Pcs)': summary.totalOk,
      'Total Box': summary.totalBox,
      'Total NG (Pcs)': summary.totalNg,
      'Std UPH (EA/Jam)': '',
      'Durasi (Jam)': '',
      'UPH Aktual (EA/Jam)': '',
      Achievement: `${summary.achievement}%`,
      'Leader Input': '',
      Remark: '',
      Status: '',
    });

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(excelRows);
    ws['!cols'] = [
      { wch: 5 }, { wch: 13 }, { wch: 8 }, { wch: 14 }, { wch: 14 }, { wch: 10 },
      { wch: 18 }, { wch: 28 }, { wch: 10 }, { wch: 14 }, { wch: 15 }, { wch: 12 },
      { wch: 14 }, { wch: 16 }, { wch: 13 }, { wch: 18 }, { wch: 13 }, { wch: 18 }, { wch: 24 }, { wch: 13 },
    ];
    XLSX.utils.book_append_sheet(wb, ws, 'Laporan_Produksi');

    const logExcelRows = logs.map((lg, idx) => ({
      No: idx + 1,
      'Waktu (WIB)': lg.log_time_wib,
      'Tanggal Shift': new Date(lg.plan_date).toLocaleDateString('id-ID'),
      Area: lg.area_code || '-',
      Line: lg.line_name || '-',
      'Part No': lg.part_number || '-',
      Aktivitas: lg.action_type,
      'Detail Perubahan / Input': lg.detail,
      Remark: lg.remark || '-',
      'User / Leader': lg.user_name || '-',
    }));
    const wsLogs = XLSX.utils.json_to_sheet(logExcelRows.length > 0 ? logExcelRows : [{ Info: 'Belum ada log aktivitas pada periode ini.' }]);
    wsLogs['!cols'] = [
      { wch: 5 }, { wch: 20 }, { wch: 14 }, { wch: 8 }, { wch: 14 },
      { wch: 18 }, { wch: 16 }, { wch: 45 }, { wch: 24 }, { wch: 18 },
    ];
    XLSX.utils.book_append_sheet(wb, wsLogs, 'Log_Aktivitas');

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const fileName = `Laporan_Produksi_SWD_${startDate}_sd_${endDate}.xlsx`;

    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
  } catch (e) {
    console.error(e);
    res.status(500).send('Gagal mengunduh file Excel laporan.');
  }
});

// ==========================================
// 4. ADMINISTRATOR: KELOLA AKUN LEADER (SUPER_USER)
// ==========================================
router.get('/users', isAuthenticated, authorizeRoles('SUPER_USER'), async (req, res) => {
  try {
    const users = await pool.query('SELECT id, username, full_name, role, is_active, created_at FROM users ORDER BY id ASC');
    res.render('users', {
      user: req.session.user,
      users: users.rows,
      msg: req.query.msg || null,
      err: req.query.err || null,
    });
  } catch (e) {
    console.error(e);
    res.status(500).send('Gagal memuat halaman kelola akun.');
  }
});

router.post('/users/create', isAuthenticated, authorizeRoles('SUPER_USER'), async (req, res) => {
  const { username, full_name, password, role } = req.body;
  try {
    const hash = await bcrypt.hash(password, 10);
    await pool.query(
      'INSERT INTO users (username, full_name, password_hash, role) VALUES ($1, $2, $3, $4)',
      [username.trim(), full_name.trim(), hash, role || 'LEADER']
    );
    res.redirect('/users?msg=Akun baru berhasil dibuat');
  } catch (e) {
    console.error(e);
    res.redirect('/users?err=Username sudah digunakan');
  }
});

router.post('/users/toggle/:id', isAuthenticated, authorizeRoles('SUPER_USER'), async (req, res) => {
  try {
    await pool.query('UPDATE users SET is_active = NOT is_active WHERE id = $1 AND username <> $2', [req.params.id, 'admin']);
    res.redirect('/users?msg=Status akun berhasil diperbarui');
  } catch (e) {
    console.error(e);
    res.redirect('/users?err=Gagal mengubah status akun');
  }
});

router.post('/users/delete/:id', isAuthenticated, authorizeRoles('SUPER_USER'), async (req, res) => {
  const targetId = parseInt(req.params.id);
  const client = await pool.connect();
  try {
    if (targetId === req.session.user.id) {
      return res.redirect('/users?err=Tidak dapat menghapus akun yang sedang Anda gunakan login.');
    }

    const cekUser = await client.query('SELECT username FROM users WHERE id = $1', [targetId]);
    if (cekUser.rows.length === 0) {
      return res.redirect('/users?err=Akun tidak ditemukan.');
    }
    if (cekUser.rows[0].username === 'admin') {
      return res.redirect('/users?err=Akun default admin tidak boleh dihapus.');
    }

    await client.query('BEGIN');
    await client.query('UPDATE executions SET operator_id = NULL WHERE operator_id = $1', [targetId]);
    await client.query('UPDATE plans SET created_by = NULL WHERE created_by = $1', [targetId]);
    await client.query('UPDATE stock_movements SET created_by = NULL WHERE created_by = $1', [targetId]);
    await client.query('DELETE FROM users WHERE id = $1', [targetId]);
    await client.query('COMMIT');

    res.redirect('/users?msg=Akun berhasil dihapus permanen');
  } catch (e) {
    await client.query('ROLLBACK');
    console.error(e);
    res.redirect('/users?err=Gagal menghapus akun');
  } finally {
    client.release();
  }
});

module.exports = router;