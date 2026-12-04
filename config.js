const path = require('path');

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

const config = {
  supabaseUrl: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '',
  supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  authDir: path.resolve(process.env.AUTH_DIR || './temp/auth'),
  sessionName: process.env.WHATSAPP_SESSION_NAME || 'ayotd',
  appUrl: (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, ''),
  deliveryFee: Number(process.env.DELIVERY_FEE || 0),
  logLevel: process.env.LOG_LEVEL || 'info',
  qrInTerminal: (process.env.QR_IN_TERMINAL || 'true').toLowerCase() === 'true'
};

config.assertReady = () => {
  if (!config.supabaseUrl) throw new Error('Missing required environment variable: SUPABASE_URL');
  required('SUPABASE_SERVICE_ROLE_KEY');
  if (!Number.isFinite(config.deliveryFee) || config.deliveryFee < 0) {
    throw new Error('DELIVERY_FEE must be a valid non-negative number.');
  }
};

module.exports = config;
