import { createBlobReader } from './native-blob.mjs';

const readBlob = createBlobReader();
export function nativeNarWorker(Upstream, reader = readBlob) {
  return class extends Upstream {
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.startsWith('/nar/')) return super.fetch(request);
      const match = url.pathname.match(/^\/nar\/([0123456789abcdfghijklmnpqrsvwxyz]{32})\.nar\.(zst|xz|bz2|gz)$/);
      // 官方 NAR 由统一入口读取，平台服务无需扫描分片寻找它们。
      if (!match) return new Response('NAR not found\n', { status: 404 });
      const metadataURL = new URL(request.url);
      metadataURL.pathname = '/' + match[1] + '.narinfo';
      metadataURL.search = '';
      const metadata = await super.fetch(new Request(metadataURL, { headers: request.headers }));
      if (!metadata.ok) return metadata;
      const content = await metadata.text();
      const field = name => content.match(new RegExp('^' + name + ': (.+)$', 'm'))?.[1].trim();
      const narURL = field('URL');
      if (!narURL || new URL(narURL, metadataURL).pathname !== url.pathname) return new Response('NAR not found\n', { status: 404 });
      const fileHash = field('FileHash');
      if (!/^sha256:[a-f0-9]{64}$/.test(fileHash ?? '')) throw new Error('NAR compressed hash unavailable');
      return reader(this.env, fileHash, request);
    }
  };
}
