import { initializeApp, cert, deleteApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import fs from 'node:fs/promises';
const key = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
if (key.project_id !== 'milagros-mdrrmo' || key.client_email !== 'milagros-support-staging@milagros-mdrrmo.iam.gserviceaccount.com') throw new Error('Unexpected runtime identity');
const app = initializeApp({credential:cert(key),projectId:key.project_id},'staging-readonly-permission-probe');
const deadline = setTimeout(()=>process.exit(124),45000);
try {
  let authRead = false;
  try { await getAuth(app).getUser('milagros-staging-readonly-probe-20261030'); authRead = true; }
  catch (error) { if(error.code === 'auth/user-not-found') authRead = true; else throw error; }
  const mapping = await getFirestore(app).collection('milagros_user_mappings').doc('milagros-staging-readonly-probe-20261030').get();
  console.log(JSON.stringify({project:key.project_id,identity:key.client_email,authRead,mappingRead:true,probeMappingExists:mapping.exists,mutations:0}));
} catch(error) { console.error(JSON.stringify({code:error.code??'unknown',passed:false})); process.exitCode=1; }
finally {clearTimeout(deadline); await deleteApp(app);}
