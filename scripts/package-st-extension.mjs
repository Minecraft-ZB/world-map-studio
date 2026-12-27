import { mkdir, copyFile } from 'node:fs/promises';

const root = new URL('../',import.meta.url);
const files = ['world-map-runtime.mjs','world-map-runtime.css','world-map-sdk.mjs'];
const output = new URL('sillytavern-extension/runtime/',root);
await mkdir(output,{recursive:true});
for (const file of files) await copyFile(new URL('dist/'+file,root),new URL(file,output));
await copyFile(new URL('LICENSE',root),new URL('LICENSE',output));
