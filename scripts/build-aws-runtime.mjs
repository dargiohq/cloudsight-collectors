import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {mkdir} from 'node:fs/promises';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const outfile=path.resolve(process.argv[2]||path.join(root,'../dargio-cloudsight-backend/cloudsight/cloudsight/src/main/resources/collectors/aws-handler.cjs'));
await mkdir(path.dirname(outfile),{recursive:true});
await build({entryPoints:[path.join(root,'apps/aws/handler.js')],outfile,bundle:true,platform:'node',format:'cjs',target:'node22',minify:true,external:['@aws-sdk/*'],banner:{js:'// Generated from cloudsight-collectors. Rebuild with: npm run build:aws-runtime'}});
console.log('AWS install runtime bundled.');
