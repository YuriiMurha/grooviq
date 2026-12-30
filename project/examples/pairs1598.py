"""One machine per system, alternating order within each pair, fresh process per arm."""
import json, os, pathlib, subprocess, sys, tempfile, time
import psutil
linux = sys.platform.startswith("linux")
exe = pathlib.Path("target/release/examples/open1598" + ("" if linux else ".exe")).resolve()

def cache(path, cold):
    with path.open("rb") as f:
        for attempt in range(10):
            if cold:
                os.fsync(f.fileno())
                os.posix_fadvise(f.fileno(),0,0,os.POSIX_FADV_DONTNEED)
            else:
                f.seek(0)
                while f.read(1024*1024): pass
            if not linux: return
            res=int(subprocess.check_output(["fincore","--bytes","--noheadings","--output","RES",str(path)]).strip())
            if res==0 if cold else res>=path.stat().st_size: return
            time.sleep(0.1)
    raise RuntimeError(f"cache mismatch cold={cold} res={res}")

def observe(path,size,rep,cold,mode):
    cache(path,cold)
    p=subprocess.Popen([exe,path,str(size),mode,"verify" if rep==0 else "sample"],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
    line=p.stdout.readline()
    if not line: raise RuntimeError(f"failed to open, status {p.wait()}")
    info=json.loads(line)
    try:
        mem=psutil.Process(p.pid).memory_info()
        info["rss"]=mem.rss
        if linux:
            text=pathlib.Path(f"/proc/{p.pid}/status").read_text()
            info["peak_rss"]=1024*int(text.split("VmHWM:")[1].split()[0])
        else:
            info["peak_rss"]=mem.peak_wset
    finally:
        audio=p.communicate(input="go\n")[0].strip()
    assert p.returncode==0 and len(audio)==64
    info.update(mode=mode,rep=rep,cold=cold,size=size,audio=audio,file=path.stat().st_size)
    return info

with tempfile.TemporaryDirectory() as root:
    path=pathlib.Path(root)/"song.grooviq"
    for size in (1,2):
        subprocess.run([exe,path,str(size),"create"],check=True)
        for rep in range(21):
            for cold in ([bool(rep%2),not bool(rep%2)] if linux else [False]):
                modes=["direct","base"] if (rep+int(cold))%2 else ["base","direct"]
                rows=[observe(path,size,rep,cold,mode) for mode in modes]
                for key in ["audio","read_bytes","read_calls","media","media_peak","decodes","json_bytes"]:
                    assert rows[0][key]==rows[1][key],(key,rows)
                cache(path,cold)
                start=time.perf_counter_ns()
                data=path.read_bytes()
                raw=time.perf_counter_ns()-start
                assert len(data)==path.stat().st_size
                del data
                for row in rows:
                    row["raw"]=raw
                    print(json.dumps(row,separators=(",",":")),flush=True)
        path.unlink()
