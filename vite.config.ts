import fs from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';

/**
 * Minify HTML whitespace/comments outside <script>/<style> and emit a raw/gzip/brotli
 * wire-size table after production builds (Cloudflare Pages serves edge Brotli + Gzip).
 */
function htmlMinifyAndCompressionReport(): Plugin {
  return {
    name: 'html-minify-and-compression-report',
    apply: 'build',
    transformIndexHtml(html) {
      return html
        .replace(/<!--(?!\[if)[\s\S]*?-->/g, '')
        .replace(
          /(<script\s+type="application\/ld\+json">)([\s\S]*?)(<\/script>)/gi,
          (_, open: string, json: string, close: string) => {
            try {
              return `${open}${JSON.stringify(JSON.parse(json))}${close}`;
            } catch {
              return `${open}${json}${close}`;
            }
          },
        )
        .replace(/>\s+</g, '><')
        .trim();
    },
    closeBundle(err) {
      if (err) return;
      const distDir = path.resolve(process.cwd(), 'dist');
      if (!fs.existsSync(distDir)) return;

      const targets: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (/\.(html|js|css|json|svg|webmanifest)$/.test(entry.name)) targets.push(full);
        }
      };
      walk(distDir);
      targets.sort();

      const kb = (n: number) => `${(n / 1024).toFixed(2)} KB`;
      let totalRaw = 0;
      let totalGz = 0;
      let totalBr = 0;

      console.log('\n[build] Compressed asset report (raw / gzip / brotli):');
      for (const file of targets) {
        const buf = fs.readFileSync(file);
        const gz = gzipSync(buf, { level: 9 });
        const br = brotliCompressSync(buf, {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
        });
        totalRaw += buf.length;
        totalGz += gz.length;
        totalBr += br.length;
        const rel = path.relative(distDir, file);
        console.log(
          `  ${rel.padEnd(36)} ${kb(buf.length).padStart(10)}  gzip ${kb(gz.length).padStart(9)}  br ${kb(br.length).padStart(9)}`
        );
      }
      console.log(
        `  ${'TOTAL TEXT ASSETS'.padEnd(36)} ${kb(totalRaw).padStart(10)}  gzip ${kb(totalGz).padStart(9)}  br ${kb(totalBr).padStart(9)}\n`
      );
    },
  };
}

const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
  version?: string;
};

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version ?? '3.0.1'),
  },
  plugins: [htmlMinifyAndCompressionReport()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    minify: true,
    cssMinify: true,
    sourcemap: false,
    reportCompressedSize: false,
  },
});
