const path = require('path');

const sessionIds = (process.env.SESSION_IDS || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);

const ownerNumbers = (process.env.OWNER_NUMBERS || '')
  .split(',')
  .map((value) => value.replace(/\D/g, ''))
  .filter(Boolean);

const config = {
  supabaseUrl: process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '',
  supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  sessionIds,
  ownerNumbers,
  authDir: path.resolve(process.env.AUTH_DIR || './temp/auth'),
  appUrl: (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, ''),
  deliveryFee: Number(process.env.DELIVERY_FEE || 0),
  logLevel: process.env.LOG_LEVEL || 'info'
};

config.assertReady = () => {
  if (!config.supabaseUrl) throw new Error('Missing required environment variable: SUPABASE_URL');
  if (!config.supabaseServiceKey) throw new Error('Missing required environment variable: SUPABASE_SERVICE_ROLE_KEY');
  if (!config.sessionIds.length) throw new Error('Missing required environment variable: SESSION_IDS (copy it from your pairing website).');
  if (config.sessionIds.length !== config.ownerNumbers.length) {
    throw new Error('SESSION_IDS and OWNER_NUMBERS must contain the same number of entries.');
  }
  if (config.sessionIds.length !== 1) {
    throw new Error('AYOTD currently supports one WhatsApp ordering session. Provide one SESSION_IDS value and one OWNER_NUMBERS value.');
  }
  if (!Number.isFinite(config.deliveryFee) || config.deliveryFee < 0) {
    throw new Error('DELIVERY_FEE must be a valid non-negative number.');
  }
};

module.exports = config;
