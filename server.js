const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE']
  }
});

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) {
  console.error('❌ MONGO_URI is missing in Environment Variables');
  process.exit(1);
}

const VALID_STATUSES = ['ready', 'cleaning', 'busy'];

const HallSchema = new mongoose.Schema({
  hallId: { type: Number, required: true, unique: true },
  name: { type: String, required: true },
  status: { type: String, enum: VALID_STATUSES, default: 'ready' },
  hidden: { type: Boolean, default: false },
  updatedAt: { type: Date, default: Date.now }
});
const Hall = mongoose.model('Hall', HallSchema);

const SettingSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: { type: String, required: true }
});
const Setting = mongoose.model('Setting', SettingSchema);

let seedingPromise = null;

async function ensureSeeded() {
  const count = await Hall.countDocuments();
  if (count > 0) return;

  if (!seedingPromise) {
    seedingPromise = (async () => {
      const initialHalls = Array.from({ length: 14 }, (_, i) => ({
        hallId: i + 1,
        name: `قاعة ${i + 1}`,
        status: 'ready',
        hidden: false
      }));
      await Hall.insertMany(initialHalls, { ordered: false }).catch(() => {});
      console.log('🎬 Ensured 14 default cinema halls');
    })().finally(() => {
      seedingPromise = null;
    });
  }
  await seedingPromise;
}

async function seedInitialData() {
  await ensureSeeded();
  const pin = await Setting.findOne({ key: 'admin_pin' });
  if (!pin) {
    await Setting.create({ key: 'admin_pin', value: '1234' });
  }
}

mongoose.connect(MONGO_URI)
  .then(async () => {
    console.log('✅ Connected to MongoDB successfully');
    await seedInitialData();
  })
  .catch(err => {
    console.error('❌ MongoDB connection error:', err);
    process.exit(1);
  });

const connectedDevices = new Map();
function broadcastDevices() {
  io.emit('devicesUpdated', Array.from(connectedDevices.values()));
}

io.on('connection', async (socket) => {
  try {
    await ensureSeeded();
    const halls = await Hall.find().sort({ hallId: 1 });
    socket.emit('hallsSync', halls);
  } catch (e) {
    console.error('Socket initial sync error:', e.message);
  }

  socket.on('registerDevice', (deviceInfo) => {
    connectedDevices.set(socket.id, {
      socketId: socket.id,
      name: deviceInfo?.name || 'جهاز غير مسمى',
      role: deviceInfo?.role || 'موظف صالة',
      connectedAt: new Date().toISOString()
    });
    broadcastDevices();
  });

  socket.on('disconnect', () => {
    connectedDevices.delete(socket.id);
    broadcastDevices();
  });
});

app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'Cinema Halls API is running' });
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, dbState: mongoose.connection.readyState });
});

app.get('/api/halls', async (req, res) => {
  try {
    await ensureSeeded();
    const halls = await Hall.find().sort({ hallId: 1 });
    res.json(halls);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/halls/seed-default', async (req, res) => {
  try {
    await ensureSeeded();
    const halls = await Hall.find().sort({ hallId: 1 });
    io.emit('hallsSync', halls);
    res.json(halls);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/halls/:hallId/status', async (req, res) => {
  try {
    const hallId = Number(req.params.hallId);
    const { status } = req.body;
    if (!Number.isFinite(hallId) || !VALID_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'Invalid hallId or status' });
    }
    const hall = await Hall.findOneAndUpdate(
      { hallId },
      { status, updatedAt: new Date() },
      { new: true }
    );
    if (!hall) return res.status(404).json({ error: 'Hall not found' });

    io.emit('hallUpdated', hall);
    res.json(hall);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/halls', async (req, res) => {
  try {
    const { name } = req.body;
    const lastHall = await Hall.findOne().sort({ hallId: -1 });
    const nextId = lastHall ? lastHall.hallId + 1 : 1;
    const hall = await Hall.create({
      hallId: nextId,
      name: (name && name.trim()) || `قاعة ${nextId}`,
      status: 'ready',
      hidden: false
    });
    io.emit('hallAdded', hall);
    res.json(hall);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/halls/:hallId', async (req, res) => {
  try {
    const hallId = Number(req.params.hallId);
    const { name, hidden } = req.body;
    const updateData = { updatedAt: new Date() };
    if (name !== undefined) updateData.name = name;
    if (hidden !== undefined) updateData.hidden = hidden;

    const hall = await Hall.findOneAndUpdate({ hallId }, updateData, { new: true });
    if (!hall) return res.status(404).json({ error: 'Hall not found' });

    io.emit('hallUpdated', hall);
    res.json(hall);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/halls/:hallId', async (req, res) => {
  try {
    const hallId = Number(req.params.hallId);
    await Hall.findOneAndDelete({ hallId });
    io.emit('hallDeleted', { hallId });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/verify', async (req, res) => {
  try {
    const { pin } = req.body;
    const setting = await Setting.findOne({ key: 'admin_pin' });
    const currentPin = setting ? setting.value : '1234';
    res.json({ valid: pin === currentPin });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/pin', async (req, res) => {
  try {
    const { currentPin, newPin } = req.body;
    const setting = await Setting.findOne({ key: 'admin_pin' });
    const savedPin = setting ? setting.value : '1234';
    if (currentPin !== savedPin) {
      return res.status(403).json({ error: 'الرمز الحالي غير صحيح' });
    }
    if (!newPin || newPin.length < 4) {
      return res.status(400).json({ error: 'الرمز الجديد يجب أن يكون 4 أرقام على الأقل' });
    }
    await Setting.findOneAndUpdate(
      { key: 'admin_pin' },
      { value: newPin },
      { upsert: true }
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
