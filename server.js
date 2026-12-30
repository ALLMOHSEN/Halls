const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');

const { MONGO_URI, PORT = 3000 } = process.env;
if (!MONGO_URI) {
  console.error('❌ MONGO_URI is missing in Environment Variables');
  process.exit(1);
}

const app = express();
app.use(cors());
app.use(express.json());
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const STATUSES = ['ready', 'cleaning', 'busy'];
const Hall = mongoose.model('Hall', new mongoose.Schema({
  hallId: { type: Number, required: true, unique: true },
  name: { type: String, required: true },
  status: { type: String, enum: STATUSES, default: 'ready' },
  hidden: { type: Boolean, default: false },
  updatedAt: { type: Date, default: Date.now }
}));
const Setting = mongoose.model('Setting', new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: { type: String, required: true }
}));

let seeding = null;
async function ensureSeeded() {
  if (await Hall.countDocuments()) return;
  seeding ||= Hall.insertMany(
    Array.from({ length: 14 }, (_, i) => ({ hallId: i + 1, name: `قاعة ${i + 1}` })),
    { ordered: false }
  ).catch(e => console.error(e.message)).finally(() => { seeding = null; });
  await seeding;
}
const allHalls = async () => { await ensureSeeded(); return Hall.find().sort({ hallId: 1 }); };
const getPin = async () => (await Setting.findOne({ key: 'admin_pin' }))?.value || '1234';

const route = fn => async (req, res, next) => {
  try { await fn(req, res, next); }
  catch (e) { res.status(500).json({ error: e.message }); }
};
const fails = new Map();
async function checkPin(req, res, pin) {
  const now = Date.now();
  let f = fails.get(req.ip);
  if (!f || now > f.until) f = { count: 0, until: now + 5 * 60000 };
  if (f.count >= 10) {
    res.status(429).json({ error: 'محاولات كثيرة، انتظر 5 دقائق' });
    return false;
  }
  if (pin === await getPin()) { fails.delete(req.ip); return true; }
  f.count++;
  fails.set(req.ip, f);
  res.status(403).json({ error: 'رمز الأدمن غير صحيح' });
  return false;
}
const admin = route(async (req, res, next) => {
  if (await checkPin(req, res, req.get('x-admin-pin'))) next();
});

app.set('trust proxy', 1);
app.get('/app', (req, res) => res.sendFile(__dirname + '/index.html'));
app.get('/', (req, res) => res.json({ status: 'ok', message: 'Cinema Halls API is running' }));
app.get('/api/health', (req, res) => res.json({ ok: true, dbState: mongoose.connection.readyState }));
app.get('/api/halls', route(async (req, res) => res.json(await allHalls())));
app.post('/api/halls/seed-default', route(async (req, res) => res.json(await allHalls())));

app.post('/api/halls/:hallId/status', route(async (req, res) => {
  const hallId = Number(req.params.hallId);
  const { status } = req.body;
  if (!Number.isFinite(hallId) || !STATUSES.includes(status))
    return res.status(400).json({ error: 'Invalid hallId or status' });
  const hall = await Hall.findOneAndUpdate({ hallId }, { status, updatedAt: new Date() }, { new: true });
  if (!hall) return res.status(404).json({ error: 'Hall not found' });
  io.emit('hallUpdated', hall);
  res.json(hall);
}));

app.post('/api/halls', admin, route(async (req, res) => {
  const last = await Hall.findOne().sort({ hallId: -1 });
  const hallId = last ? last.hallId + 1 : 1;
  const hall = await Hall.create({ hallId, name: String(req.body.name || '').trim() || `قاعة ${hallId}` });
  io.emit('hallAdded', hall);
  res.json(hall);
}));

app.put('/api/halls/:hallId', admin, route(async (req, res) => {
  const { name, hidden } = req.body;
  const data = { updatedAt: new Date() };
  if (typeof name === 'string' && name.trim()) data.name = name.trim();
  if (typeof hidden === 'boolean') data.hidden = hidden;
  const hall = await Hall.findOneAndUpdate({ hallId: Number(req.params.hallId) }, data, { new: true });
  if (!hall) return res.status(404).json({ error: 'Hall not found' });
  io.emit('hallUpdated', hall);
  res.json(hall);
}));

app.delete('/api/halls/:hallId', admin, route(async (req, res) => {
  const hallId = Number(req.params.hallId);
  await Hall.findOneAndDelete({ hallId });
  io.emit('hallDeleted', { hallId });
  res.json({ success: true });
}));

app.post('/api/admin/verify', route(async (req, res) => {
  if (await checkPin(req, res, req.body.pin)) res.json({ valid: true });
}));

app.post('/api/admin/pin', route(async (req, res) => {
  const { currentPin, newPin } = req.body;
  if (!await checkPin(req, res, currentPin)) return;
  if (!/^\d{4,8}$/.test(newPin))
    return res.status(400).json({ error: 'الرمز الجديد من 4 إلى 8 أرقام' });
  await Setting.findOneAndUpdate({ key: 'admin_pin' }, { value: newPin }, { upsert: true });
  res.json({ success: true });
}));

const devices = new Map();
const sendDevices = () => io.emit('devicesUpdated', [...devices.values()]);
io.on('connection', socket => {
  socket.on('registerDevice', d => {
    devices.set(socket.id, { name: d?.name || 'جهاز غير مسمى', role: d?.role || 'موظف صالة' });
    sendDevices();
  });
  socket.on('disconnect', () => { devices.delete(socket.id); sendDevices(); });
  allHalls().then(h => socket.emit('hallsSync', h)).catch(e => console.error(e.message));
});

mongoose.connect(MONGO_URI)
  .then(async () => { await ensureSeeded(); console.log('✅ Connected to MongoDB'); })
  .catch(e => { console.error('❌ MongoDB:', e.message); process.exit(1); });

server.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
