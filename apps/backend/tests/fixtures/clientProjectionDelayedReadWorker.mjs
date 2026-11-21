import {parentPort,workerData} from 'node:worker_threads';
let delayed=false;
parentPort.on('message',message=>{
 if(workerData.kind==='read'&&message?.method==='readClientControlPlaneSnapshot'&&!delayed){
  delayed=true;
  // Simulates a synchronous read blocked inside the isolated database Worker.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,250);
 }
});
await import('../../src/store/storeDomainWorker.mjs');
