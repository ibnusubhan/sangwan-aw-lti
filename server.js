const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const session = require('express-session');
const path = require('path');
require('dotenv').config();

const authRoutes = require('./routes/authRoutes');
const mainRoutes = require('./routes/mainRoutes');
const backofficeRoutes = require('./routes/backofficeRoutes');
const tabletRoutes = require('./routes/tabletRoutes');
const tvRoutes = require('./routes/tvRoutes');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.set('io', io);

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(
  session({
    secret: process.env.SESSION_SECRET || 'swd-secret-key',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 12 * 60 * 60 * 1000 },
  })
);

app.use((req, res, next) => {
  res.locals.currentPath = req.path;
  next();
});

app.use('/', authRoutes);
app.use('/', mainRoutes);
app.use('/', backofficeRoutes);
app.use('/', tabletRoutes);
app.use('/', tvRoutes);

const PORT = process.env.PORT || 4000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server AW & LTI aktif di http://localhost:${PORT}`);
});