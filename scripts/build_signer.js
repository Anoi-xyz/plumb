import esbuild from 'esbuild';

await esbuild.build({
  entryPoints: ['scripts/signer_entry.ts'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  minify: true,
  outfile: 'web/signer.js',
  define: {
    'process.env.NODE_ENV': '"production"'
  }
});
console.log('web/signer.js built successfully');
