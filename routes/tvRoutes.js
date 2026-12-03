const express = require('express');
const pool = require('../config/db');

const router = express.Router();

// Menghitung tanggal shift aktif berdasarkan batas jam 07:00 pagi waktu Jakarta (WIB)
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

async function getAndonData() {
  const shiftDate = getOperationalShiftDate();

  // 1. Kartu TV hanya menampilkan plan ACTIVE (jika COMPLETED 100%, kartu kembali kosong/STANDBY)
  const linesRes = await pool.query(
    `
    SELECT
      pl.id AS line_id,
      pl.line_name,
      pl.device_name,
      pl.area_code,
      pl.is_active,
      pln.id AS plan_id,
      pln.plan_date,
      pln.target_qty,
      pln.uph_standard,
      pln.status AS plan_status,
      COALESCE(pln.started_at, pln.created_at) AS started_at,
      pln.completed_at,
      TO_CHAR(COALESCE(pln.started_at, pln.created_at), 'HH24:MI') AS start_clock_wib,
      CASE
        WHEN pln.completed_at IS NOT NULL THEN TO_CHAR(pln.completed_at, 'HH24:MI')
        ELSE ''
      END AS end_clock_wib,
      GREATEST(
        1,
        FLOOR(EXTRACT(EPOCH FROM (COALESCE(pln.completed_at, NOW()) - COALESCE(pln.started_at, pln.created_at))))
      )::int AS elapsed_seconds,
      p.part_number,
      p.part_name,
      p.model,
      COALESCE(p.qty_per_box, 10)::int AS qty_per_box,
      COALESCE((SELECT SUM(qty) FROM executions e WHERE e.plan_id = pln.id), 0)::int AS actual_ok,
      COALESCE((SELECT SUM(ng_qty) FROM executions e WHERE e.plan_id = pln.id), 0)::int AS actual_ng,
      COALESCE(
        (
          SELECT u.full_name
          FROM executions e
          JOIN users u ON e.operator_id = u.id
          WHERE e.plan_id = pln.id
          ORDER BY e.created_at DESC LIMIT 1
        ),
        (
          SELECT u2.full_name
          FROM users u2
          WHERE u2.id = pln.created_by
        )
      ) AS last_operator
    FROM production_lines pl
    LEFT JOIN LATERAL (
      SELECT *
      FROM plans
      WHERE line_id = pl.id
        AND plan_date = $1::date
        AND status = 'ACTIVE'
      ORDER BY id DESC
      LIMIT 1
    ) pln ON TRUE
    LEFT JOIN parts p ON pln.part_id = p.id
    WHERE pl.is_active = TRUE
    ORDER BY pl.area_code ASC, pl.id ASC
    `,
    [shiftDate]
  );

  // 2. KPI Header tetap menghitung seluruh output shift hari ini (ACTIVE + COMPLETED)
  const kpiRes = await pool.query(
    `
    SELECT
      pl.area_code,
      COALESCE(SUM(pln.target_qty), 0)::int AS total_target,
      COALESCE(SUM(ex.sum_ok), 0)::int AS total_ok,
      COALESCE(SUM(ex.sum_ng), 0)::int AS total_ng,
      COALESCE(SUM(FLOOR(COALESCE(ex.sum_ok, 0) / COALESCE(p.qty_per_box, 10))), 0)::int AS total_box
    FROM plans pln
    JOIN production_lines pl ON pln.line_id = pl.id
    JOIN parts p ON pln.part_id = p.id
    LEFT JOIN (
      SELECT plan_id, SUM(qty) AS sum_ok, SUM(ng_qty) AS sum_ng
      FROM executions
      GROUP BY plan_id
    ) ex ON ex.plan_id = pln.id
    WHERE pln.plan_date = $1::date
      AND pln.status IN ('ACTIVE', 'COMPLETED')
    GROUP BY pl.area_code
    `,
    [shiftDate]
  );

  const shiftTotals = {
    AW: { target: 0, ok: 0, ng: 0, box: 0 },
    LTI: { target: 0, ok: 0, ng: 0, box: 0 },
  };
  kpiRes.rows.forEach((row) => {
    if (shiftTotals[row.area_code]) {
      shiftTotals[row.area_code] = {
        target: parseInt(row.total_target || 0),
        ok: parseInt(row.total_ok || 0),
        ng: parseInt(row.total_ng || 0),
        box: parseInt(row.total_box || 0),
      };
    }
  });

  const awLines = linesRes.rows.filter(r => r.area_code === 'AW');
  const ltiLines = linesRes.rows.filter(r => r.area_code === 'LTI');

  return {
    awLines,
    ltiLines,
    shiftTotals,
    shiftDate,
    serverFetchedAt: Date.now(),
  };
}

// 1. Gabungan AW & LTI
router.get('/tv', async (req, res) => {
  try {
    const data = await getAndonData();
    res.render('tv_andon', { ...data, viewMode: 'ALL' });
  } catch (e) {
    console.error(e);
    res.status(500).send('Gagal memuat layar TV Andon.');
  }
});

// 2. Khusus Area AW (6 Line)
router.get('/tv/aw', async (req, res) => {
  try {
    const data = await getAndonData();
    res.render('tv_andon', { ...data, viewMode: 'AW' });
  } catch (e) {
    console.error(e);
    res.status(500).send('Gagal memuat layar TV Andon AW.');
  }
});

// 3. Khusus Area LTI / LT (3 Line)
router.get(['/tv/lti', '/tv/lt'], async (req, res) => {
  try {
    const data = await getAndonData();
    res.render('tv_andon', { ...data, viewMode: 'LTI' });
  } catch (e) {
    console.error(e);
    res.status(500).send('Gagal memuat layar TV Andon LTI.');
  }
});

router.get('/api/tv-data', async (req, res) => {
  try {
    const data = await getAndonData();
    res.json(data);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Gagal mengambil data Andon' });
  }
});

module.exports = router;