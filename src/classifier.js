import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export function startClassifier() {
  const python=process.env.AISCALE_CLASSIFIER_PYTHON ||
    fileURLToPath(new URL('../../../model/.venv/bin/python',import.meta.url));
  const script=fileURLToPath(new URL('../classifier/worker.py',import.meta.url));
  let child, timer, stopped=false;
  function launch(){
    child=spawn(python,[script],{stdio:['ignore','inherit','inherit']});
    child.on('error',error=>console.error('classifier_start_failed',error.code));
    child.on('close',()=>{ if(!stopped) timer=setTimeout(launch,10000); });
  }
  launch();
  return ()=>{ stopped=true;clearTimeout(timer);child?.kill(); };
}
