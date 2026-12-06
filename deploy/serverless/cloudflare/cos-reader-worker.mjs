import { CosArchive } from './cos-archive.mjs';
import { createCosReader } from './cos-reader.mjs';

const digest = /^[a-f0-9]{64}$/;

export function configureReader(env, fetchImpl = fetch) {
  const feeds = JSON.parse(env.READER_FEEDS);
  const credential = JSON.parse(env.READER_COS_KEY);
  if (!env.READER_HOST || !feeds || typeof feeds !== 'object' || Array.isArray(feeds) ||
      Object.entries(feeds).some(([handle, feed]) =>
        !/^[a-f0-9]{32}$/.test(handle) || !digest.test(feed?.tokenHash ?? '') ||
        !digest.test(feed?.manifestSha256 ?? '')) ||
      credential.kind !== 'scoped-cam-key' || credential.principalClass !== 'dedicated-subuser' ||
      !/^[-_A-Za-z0-9]{3,128}$/.test(credential.id ?? '') ||
      typeof credential.key !== 'string' || !credential.key || credential.token) {
    throw Error('reader-config');
  }
  const cos = new CosArchive({
    bucket: env.COS_BUCKET,
    prefix: env.COS_PREFIX,
    region: 'ap-guangzhou',
    privateBucketVerified: env.COS_PRIVATE_VERIFIED === 'yes',
    versioningDisabledVerified: env.COS_VERSIONING_DISABLED_VERIFIED === 'yes',
    credentialMode: 'scoped-cam-key',
    scopedKeyVerified: true,
    credentials: async () => credential,
    fetchImpl,
  });

  return createCosReader({
    hostname: env.READER_HOST,
    tokenHashFor: handle => feeds[handle]?.tokenHash,
    storage: {
      async head(handle) {
        const manifest = await cos.verify('o/' + feeds[handle].manifestSha256);
        return JSON.parse(manifest.text);
      },
      async object(key) {
        return (await cos.verify(key)).text;
      },
    },
  });
}

export default {
  fetch(request, env) {
    let read;
    try {
      read = configureReader(env);
    } catch {
      return new Response(null, {status: 404, headers: {'cache-control': 'no-store'}});
    }
    return read(request);
  },
};
