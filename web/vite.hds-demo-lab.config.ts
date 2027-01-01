import {defineConfig,loadEnv} from 'vite';
import react from '@vitejs/plugin-react';
import {fileURLToPath} from 'node:url';

const path = (value: string) => fileURLToPath(new URL(value, import.meta.url));

export default defineConfig(({mode}) => {
  const env = loadEnv(mode, path('./'), '');
  const flag = env.COSMABOT_HDS_DEMO_ENABLED ?? process.env.COSMABOT_HDS_DEMO_ENABLED ?? 'false';
  return {
    root: path('./hds-demo-lab'),
    publicDir: path('./public'),
    plugins: [react()],
    envPrefix: ['VITE_', 'COSMABOT_'],
    resolve: {
      alias: [
        {
          find: 'hds-lib',
          replacement: path('./node_modules/hds-lib/ts/index.ts'),
        },
      ],
    },
    define: {
      'import.meta.env.COSMABOT_HDS_DEMO_ENABLED': JSON.stringify(flag),
    },
    server: {
      host: '127.0.0.1',
      port: 5195,
      strictPort: true,
      fs: {allow: [path('..')]},
    },
    build: {
      outDir: path('./hds-demo-lab-dist'),
      emptyOutDir: true,
    },
    optimizeDeps: {
      include: ['pryv', '@pryv/cmc'],
    },
  };
});
