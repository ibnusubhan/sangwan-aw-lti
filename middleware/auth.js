// Cek apakah user sudah login
function isAuthenticated(req, res, next) {
  if (req.session && req.session.user) {
    return next();
  }
  return res.redirect('/login');
}

// Cek hak akses berdasarkan array role yang diizinkan
function authorizeRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.session || !req.session.user) {
      return res.redirect('/login');
    }
    const userRole = req.session.user.role;
    if (allowedRoles.includes(userRole)) {
      return next();
    }
    return res.status(403).send(`
      <h3>Akses Ditolak (403)</h3>
      <p>Role Anda (<b>${userRole}</b>) tidak memiliki izin untuk membuka halaman ini.</p>
      <a href="/dashboard">Kembali ke Dashboard</a>
    `);
  };
}

module.exports = { isAuthenticated, authorizeRoles };