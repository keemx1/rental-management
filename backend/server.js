const path = require('path');
const express = require('express');
const cors = require('cors');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const {
  assertProductionSecrets,
  buildCorsOptions,
  buildHelmetMiddleware,
  getTrustProxySetting,
  isProduction,
} = require('./config/security');
const { testConnection } = require('./config/database');
const whatsapp = require('./config/whatsapp');
const { startScheduler } = require('./services/scheduler');
const store = require('./storage/store');
const { healthDetailedAuth } = require('./middleware/healthGate');

const authRoutes = require('./routes/auth');
const settingsRoutes = require('./routes/settings');
const arrangementRoutes = require('./routes/paymentArrangements');
const userRoutes = require('./routes/users');
const tenantRoutes = require('./routes/tenants');
const paymentRoutes = require('./routes/payments');
const dashboardRoutes = require('./routes/dashboard');
const networkRoutes = require('./routes/network');
const houseRoutes = require('./routes/houses');
const templateRoutes = require('./routes/templates');
const invoiceRoutes = require('./routes/invoices');
const broadcastRoutes = require('./routes/broadcasts');
const reportRoutes = require('./routes/reports');
const penaltyRoutes = require('./routes/penalties');
const receiptRoutes = require('./routes/receipts');
const documentRoutes = require('./routes/documents');
const statementRoutes = require('./routes/statements');
const maintenanceInvoiceRoutes = require('./routes/maintenanceInvoices');
const workOrderRoutes = require('./routes/workOrders');
const exitInvoiceRoutes = require('./routes/exitInvoices');
const archiveRoutes = require('./routes/archive');
const pendingOverpaymentRoutes = require('./routes/pendingOverpayments');
const invoiceRegisterRoutes = require('./routes/invoiceRegister');
const monthlyReportRoutes = require('./routes/monthlyReports');
const whatsappRoutes = require('./routes/whatsapp');
const smsRoutes = require('./routes/sms');

const app = express();
const PORT = Number(process.env.PORT) || 3003;
const HOST = process.env.HOST || '0.0.0.0';

assertProductionSecrets();

const trustProxy = getTrustProxySetting();
if (trustProxy) app.set('trust proxy', trustProxy);

app.use(buildHelmetMiddleware());
app.use(cors(buildCorsOptions()));
app.use(express.json({ limit: '256kb' }));
app.disable('x-powered-by');

app.use('/api/auth', authRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/arrangements', arrangementRoutes);
app.use('/api/users', userRoutes);
app.use('/api/tenants', tenantRoutes);
app.use('/api/tenant-relocations', require('./routes/tenantRelocations'));
app.use('/api/payments', paymentRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/network', networkRoutes);
app.use('/api/houses', houseRoutes);
app.use('/api/templates', templateRoutes);
app.use('/api/invoices', invoiceRoutes);
app.use('/api/broadcasts', broadcastRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/penalties', penaltyRoutes);
app.use('/api/receipts', receiptRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/statements', statementRoutes);
app.use('/api/maintenance-invoices', maintenanceInvoiceRoutes);
app.use('/api/salary', require('./routes/salary'));
app.use('/api/staff-advances', require('./routes/staffAdvances'));
app.use('/api/employee-rent', require('./routes/employeeRent'));
app.use('/api/salary-deductions', require('./routes/salaryDeductions'));
app.use('/api/management-expenses-report', require('./routes/managementExpensesReport'));
app.use('/api/work-orders', workOrderRoutes);
app.use('/api/exit-invoices', exitInvoiceRoutes);
app.use('/api/archive', archiveRoutes);
app.use('/api/pending-overpayments', pendingOverpaymentRoutes);
app.use('/api/invoice-register', invoiceRegisterRoutes);
app.use('/api/monthly-reports', monthlyReportRoutes);
app.use('/api/deposit-refunds', require('./routes/depositRefunds'));
app.use('/api/whatsapp', whatsappRoutes);
app.use('/api/sms', smsRoutes);
app.use('/api/future-tenancies', require('./routes/futureTenancies'));
app.use('/api/house-charges', require('./routes/houseCharges'));
app.use('/api/water-invoices', require('./routes/waterInvoices'));
app.use('/api/sync', require('./routes/sync'));
app.use('/api/inspections', require('./routes/inspections'));
app.use('/api/preexit', require('./routes/preexitInspection'));
app.use('/api/landlords', require('./routes/landlords'));
app.use('/api/search', require('./routes/search'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/agreements-inbox', require('./routes/agreementsInbox'));
app.use('/api/financial', require('./routes/financial'));
app.use('/api/reconciliation', require('./routes/reconciliation'));
app.use('/api/commissions', require('./routes/commissions'));

app.get('/api/health', healthDetailedAuth, (req, res) => {
  const payload = { ok: true, timestamp: new Date().toISOString() };
  if (req.healthDetailed) {
    payload.whatsapp = whatsapp.getGatewayState();
    payload.storage = process.env.DATABASE_URL ? 'supabase' : 'json';
  }
  res.json(payload);
});

app.use('/img', express.static(path.join(__dirname, '../img')));

const frontendPath = path.join(__dirname, '../frontend');
app.use((req, res, next) => {
  if (req.path.endsWith('.html') || req.path === '/') {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  } else if (req.path.endsWith('.js') || req.path.endsWith('.css')) {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
  next();
});
app.use(express.static(frontendPath));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  res.sendFile(path.join(frontendPath, 'index.html'));
});

async function bootstrap() {
  await testConnection();
  whatsapp.initializeWhatsApp().catch((err) => {
    console.error('[WhatsApp Cloud API]', err?.message || err);
  });

  // Initialize WhatsApp module (QR-linked provider).
  // SKIP_WHATSAPP_CONNECT=1 serves the HTTP/DB surface WITHOUT claiming the
  // WhatsApp session and WITHOUT starting the queue worker. Only ONE running
  // server may hold the session at a time — a second one gets the pair kicked
  // with 440 connectionReplaced (see docs/DEPLOY_COOLIFY.md). Tests and any
  // non-live machine must set this flag.
  if (String(process.env.SKIP_WHATSAPP_CONNECT || '') === '1') {
    console.log('[WhatsApp Module] skipped (SKIP_WHATSAPP_CONNECT=1) — live session left untouched.');
  } else {
    try {
      const { applyWhatsAppSchema } = require('./whatsapp/schema');
      await applyWhatsAppSchema();
      const sessionManager = require('./whatsapp/session-manager');
      const { startWorker } = require('./whatsapp/message-queue');
      const { handleIncomingMessage } = require('./whatsapp/twoWay');
      sessionManager.on('message', (msg) => {
        handleIncomingMessage(msg).catch(err => console.error('[WhatsApp TwoWay]', err.message));
      });
      await sessionManager.connect();
      startWorker();
    } catch (err) {
      console.error('[WhatsApp Module]', err?.message || err);
    }
  }

  try {
    const { ensureSmsSchema } = require('./services/smsBytewave');
    await ensureSmsSchema();
  } catch (err) {
    console.error('[SMS Module]', err?.message || err);
  }

  startScheduler();

  function tryListen(port) {
    const srv = app.listen(port, HOST);
    srv.on('listening', () => {
      console.log(`[Server] Rental Messaging (${isProduction() ? 'production' : 'dev'}) http://${HOST}:${port}`);
    });
    srv.on('error', (err) => {
      console.error(`[Server] Failed to start on port ${port}: ${err.message}`);
      process.exit(1);
    });
  }
  tryListen(PORT);

  // Agreements Inbox: watch agreements_inbox/<house>/<unit>.pdf and store
  // matched files into the tenant's Agreements section (STORE-ONLY — this
  // watcher never sends anything on WhatsApp).
  try {
    require('./services/agreementsInbox').startWatcher();
  } catch (e) {
    console.error('[AgreementsInbox] watcher not started:', e.message);
  }

  async function gracefulShutdown(signal) {
    console.log(`\n[Server] ${signal} received — shutting down…`);
    try {
      const { stopWorker } = require('./whatsapp/message-queue');
      stopWorker();
      const sessionManager = require('./whatsapp/session-manager');
      await sessionManager.disconnect();
    } catch (_) {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 8000);
  }
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

bootstrap();
