import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import mysql from 'mysql2/promise';

const socketPath=process.env.DISPATCH_TEST_MYSQL_SOCKET;
const root=resolve(__dirname,'../..');
const idle='scripts/verification/release-idle.mjs';
const initialize='scripts/verification/init-production-database.ts';

test('a candidate must check before remote changes, database migration and the production swap',async()=>{
  // Inspect ordering only. Never run the deployment script or invoke SSH from this test.
  const deploy=await readFile(join(root,'scripts/deploy-production.sh'),'utf8');
  const steps=[
    `cd '\${REMOTE_APP}'`, `node --input-type=module -" < "$LOCAL_ROOT/${idle}"`,
    `mkdir -p '$REMOTE_RELEASE'`, 'pnpm build', `node ${idle}`, `pnpm exec tsx ${initialize}`,
    `node ${idle}`, 'sudo systemctl stop', `if ! node ${idle}; then`, 'sudo systemctl start',
    `mv '\${REMOTE_APP}' '\${REMOTE_PREVIOUS}'`,
  ];
  let offset=0;
  for (const step of steps) {
    const index=deploy.indexOf(step,offset);
    assert.notEqual(index,-1,`Missing or out of order: ${step}`);
    offset=index+step.length;
  }
});

test('candidate preflight works on a release without the script, and migration checks the stored protocol', {skip:!socketPath},async t=>{
  const database='release_guard_'+randomUUID().replaceAll('-','');
  const admin=await mysql.createConnection({socketPath,user:'root'});
  const oldRelease=await mkdtemp(join(tmpdir(),'zm-old-release-'));
  t.after(async()=>{
    await rm(oldRelease,{recursive:true,force:true});
    await admin.query('DROP DATABASE IF EXISTS '+database);
    await admin.end();
  });
  await admin.query('CREATE DATABASE '+database);
  await admin.query('USE '+database);
  await symlink(join(root,'node_modules'),join(oldRelease,'node_modules'),'dir');
  const env={...process.env,MYSQL_URL:`mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socketPath!)}`};
  const candidate=await readFile(join(root,idle),'utf8');
  const preflight=()=>spawnSync(process.execPath,['--input-type=module','-'],{cwd:oldRelease,env,input:candidate,encoding:'utf8'});
  const migrate=()=>spawnSync(process.execPath,['--import','tsx',initialize],{cwd:root,env,encoding:'utf8'});
  const initial=migrate();
  assert.equal(initial.status,0,initial.stderr);
  await admin.query('ALTER TABLE dispatch_automation_jobs DROP COLUMN single_review');
  await admin.query(`INSERT INTO dispatch_automation_jobs (id,order_id,status,version,attempt,revision_note,updated_at)
    VALUES ('job','order','processing',3,1,'',UTC_TIMESTAMP())`);
  const busy=preflight();
  assert.equal(busy.status,2,busy.stderr);
  assert.deepEqual(JSON.parse(busy.stdout).releaseIdle,{transactions:0,artistJobs:1,pendingAssignments:0});
  assert.deepEqual((await admin.query("SHOW COLUMNS FROM dispatch_automation_jobs WHERE Field='single_review'"))[0],[]);
  await admin.query("UPDATE dispatch_automation_jobs SET status='review'");
  await admin.query(`INSERT INTO dispatch_orders (id,order_number,user_id,title,source_image_url,material,delivery_hours,status)
    VALUES ('pending','DPpending','buyer','待接单','src','通用',24,'pending_assignment')`);
  assert.equal(preflight().status,2);
  await admin.query("UPDATE dispatch_orders SET status='completed'");
  const free=preflight();
  assert.equal(free.status,0,free.stderr);
  const upgraded=migrate();
  assert.equal(upgraded.status,0,upgraded.stderr);
  assert.deepEqual((await admin.query('SELECT status,version,single_review FROM dispatch_automation_jobs'))[0],
    [{status:'review',version:3,single_review:0}]);
  for(const definition of ['BOOLEAN NULL DEFAULT 0','BOOLEAN NOT NULL DEFAULT 1','VARCHAR(20) NOT NULL DEFAULT 0']) {
    await admin.query('ALTER TABLE dispatch_automation_jobs MODIFY single_review '+definition);
    const invalid=migrate();
    assert.equal(invalid.status,1);
    assert.match(invalid.stderr,/dispatch_automation_jobs.single_review/);
  }
});
