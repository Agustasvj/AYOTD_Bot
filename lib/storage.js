const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');
const config = require('../config');

// Menu pictures live in the same Supabase project as the menu, in a public bucket, so the link
// works in the website, the admin portal and anywhere else. The bucket is created on first use.
const BUCKET = (process.env.MENU_IMAGE_BUCKET || 'menu-images').trim();
const MAX_BYTES = 5 * 1024 * 1024;
const EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

let sharedClient = null;
let bucketReady = false;

function getClient() {
  if (!sharedClient) {
    sharedClient = createClient(config.supabaseUrl, config.supabaseServiceKey, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
  }
  return sharedClient;
}

async function ensureBucket(supabase) {
  if (bucketReady) return;
  const existing = await supabase.storage.getBucket(BUCKET);
  if (existing.data && !existing.error) {
    // A private bucket would give links that do not open, so make sure it is public.
    if (existing.data.public === false) {
      const updated = await supabase.storage.updateBucket(BUCKET, { public: true });
      if (updated.error) throw new Error('The "' + BUCKET + '" storage bucket is private and could not be made public: ' + updated.error.message);
    }
    bucketReady = true;
    return;
  }
  const created = await supabase.storage.createBucket(BUCKET, {
    public: true,
    fileSizeLimit: MAX_BYTES,
    allowedMimeTypes: Object.keys(EXTENSIONS)
  });
  if (created.error && !/already exists/i.test(created.error.message || '')) {
    throw new Error('Could not create the "' + BUCKET + '" storage bucket: ' + created.error.message);
  }
  bucketReady = true;
}

// Uploads an image and returns its public link.
async function uploadMenuImage(buffer, mimetype, options = {}) {
  const supabase = options.supabase || getClient();
  const type = String(mimetype || '').toLowerCase().split(';')[0].trim();
  const extension = EXTENSIONS[type];
  if (!extension) throw new Error('Only JPG, PNG, WEBP or GIF pictures can be turned into links.');
  if (!buffer || !buffer.length) throw new Error('The picture was empty.');
  if (buffer.length > MAX_BYTES) throw new Error('That picture is larger than ' + MAX_BYTES / 1024 / 1024 + ' MB.');

  await ensureBucket(supabase);
  const filePath = 'menu/' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.' + extension;
  const uploaded = await supabase.storage.from(BUCKET).upload(filePath, buffer, {
    contentType: type,
    cacheControl: '31536000',
    upsert: false
  });
  if (uploaded.error) throw new Error('Upload failed: ' + uploaded.error.message);

  const { data } = supabase.storage.from(BUCKET).getPublicUrl(filePath);
  if (!data || !data.publicUrl) throw new Error('The picture was saved but no public link was returned.');
  return data.publicUrl;
}

module.exports = { uploadMenuImage, MAX_BYTES, EXTENSIONS, BUCKET };
