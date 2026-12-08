import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

function scan(directory) {
  for (const item of readdirSync(directory,{withFileTypes:true})) {
    const target=join(directory,item.name);
    if (item.isDirectory()) scan(target);
    if (!item.isFile() || !item.name.endsWith('.js')) continue;
    const result=spawnSync(process.execPath,['--check',target],{stdio:'inherit'});
    if (result.error) throw result.error;
    if (result.status!==0) process.exit(result.status??1);
  }
}
for (const directory of ['drill','tools','test']) scan(directory);
