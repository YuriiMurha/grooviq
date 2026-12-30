"""One disposable Mac. Repeat a real launch on a single private home."""
from pathlib import Path
import importlib.util
import os, subprocess, tempfile, time

spec = importlib.util.spec_from_file_location('smoke', Path(__file__).with_name('qa-driver-smoke.py'))
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)
smoke.POLL_SECONDS = 0.01
# Arm as early as the driver allows. Capture the timestamp in WebKit, not when
# the next Python process gets a response. Require menu creation after one click.
script = """
if (!window.__gqProbe) {
  const state = window.__gqProbe = {armed: Date.now(), click: null, menu: null};
  function probe() {
    if (state.menu || document.visibilityState !== "hidden" || document.hasFocus()) return;
    const add = document.querySelector('[aria-label="Channel rack"] button.add-channel:enabled');
    if (!add || !window.__TAURI_INTERNALS__?.invoke) return;
    if (!state.click) {
      const r = add.getBoundingClientRect();
      if (!r.width || !r.height || !add.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))) return;
      if (add.getAttribute('aria-expanded') !== 'false') return;
      state.click = Date.now();
      add.click();
    }
    const menu = document.querySelector('[role="menu"][aria-label="Add channel"] [role="menuitem"]');
    if (menu && menu.getBoundingClientRect().width && add.getAttribute('aria-expanded') === 'true') {
      state.menu = Date.now();
      observer.disconnect();
    }
  }
  const observer = new MutationObserver(probe);
  observer.observe(document, {subtree:true, childList:true, attributes:true});
  state.poll = probe;
}
window.__gqProbe.poll();
return window.__gqProbe;
"""
bundle,exe=smoke.local_bundle()
temp=Path('/tmp').resolve()
with tempfile.TemporaryDirectory(prefix='gq.',dir=temp) as private:
    home=Path(private)
    env={'PATH':'/usr/bin:/bin:/usr/sbin:/sbin','TMPDIR':str(temp),'HOME':private,
         'APP':str(bundle),'QA_HOME':private,'QA_AUTOMATION':'1','MIN_GIB':'2'}
    for n in range(6):
        (home/'start').unlink(missing_ok=True)
        launcher=subprocess.Popen(['/usr/bin/make','--silent','--no-print-directory','qa-app'],
            env=env,cwd=smoke.ROOT,stdin=subprocess.DEVNULL,start_new_session=True)
        try:
            def read(timeout):
                return smoke.driver(home,script,timeout).get('value') or {}
            state=smoke.poll(launcher,'clickable rack',25,read,lambda value:value.get('menu'),
                             lambda:False,startup_home=home)
            start=int((home/'start').read_text())/1e6
            assert start <= state['armed'] <= state['click'] <= state['menu']
            smoke.require(smoke.driver(home, smoke.OBSERVE)['value'] is True,'native probe failed')
            smoke.poll(launcher,'silent engine',10,lambda t:smoke.snapshot(home,t),
                       lambda v:v['native'] and v['native'].get('silent') is True,lambda:False)
            print('cold' if n==0 else 'warm', n, 'exec_to_click_ms',state['click']-start,
                  'exec_to_menu_ms',state['menu']-start,'armed_ms',state['armed']-start,flush=True)
        finally:
            try: smoke.shutdown(launcher,home)
            except Exception:
                smoke.reap_launcher(launcher)
                raise
        time.sleep(0.5)
