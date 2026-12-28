# Labmoss remote runner (MIT). Shared by the Kaggle and Colab backends.
#
# Contract (receipts are the only evidence of a run's state):
#   <out>/started      created exclusively when the command starts
#   <out>/run.log      combined stdout+stderr, flushed line by line
#   <out>/heartbeat    unix time, rewritten every 20s while running
#   <out>/exit.json    {"exit_code", "ended_at", "cancelled"} written atomically at the end
#   <out>/cancel.request  if it appears, the runner kills the command (cooperative cancel)
# Kaggle only: `stop_ref` names a private dataset. As soon as it exists, the command is stopped and the
# notebook ends by itself, so Kaggle keeps its files (replacing the notebook would throw them away).
# `limit_s` does the same shortly before Kaggle's own time limit. `resume` is the checkpoint of an earlier
# run, attached under /kaggle/input; the command gets it as LF_RESUME_FROM with LF_START_STEP.
#   <out>/resources.jsonl one resource sample per line (GPU via nvidia-smi every 5 s,
#                      else CPU/RAM), keys as Labmoss's ResourceSample (camelCase)
# Metric lines look like:  ::lf:: {"step": 10, "loss": 1.23}
# Every ~15 s the latest resource samples are printed to stdout (not run.log) as
#   ::lf-res:: [{"t": ..., "source": "kaggle", "gpuIndex": 0, ...}]
# so Labmoss can show live usage from the streamed notebook log.
import json, os, re, shutil, signal, subprocess, sys, threading, time, zipfile

_LF_SAMPLE_EVERY = 5.0
# Ticks (about 5 s each) to wait for a first nvidia-smi answer before deciding the run is CPU-only.
_LF_GPU_TRIES = 6
_LF_PRINT_EVERY = 15.0
_LF_GPU_QUERY = "index,name,utilization.gpu,memory.used,memory.total,power.draw,temperature.gpu"
_LF_OUT_LOCK = threading.Lock()


def _atomic_write(path, text):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def _lf_stdout(text):
    """Write to stdout without interleaving with the sampler thread."""
    with _LF_OUT_LOCK:
        try:
            sys.stdout.write(text)
            sys.stdout.flush()
        except Exception:
            pass


def _lf_num(v):
    """nvidia-smi cell -> float, or None for "[N/A]", "[Not Supported]", blanks, junk."""
    v = (v or "").strip()
    if not v or v.startswith("[") or v.lower() in ("n/a", "na", "none", "unknown"):
        return None
    try:
        f = float(v.split()[0])
    except (ValueError, IndexError):
        return None
    if f != f or f in (float("inf"), float("-inf")):
        return None
    return f


def _lf_parse_smi(text, t, source):
    rows = []
    for line in (text or "").splitlines():
        cells = [c.strip() for c in line.split(",")]
        if len(cells) < 7:
            continue
        idx = _lf_num(cells[0])
        if idx is None:
            continue
        # The name may itself contain commas: everything between index and the 5 numbers.
        name = ",".join(cells[1:len(cells) - 5]).strip() or None
        util, mem, mem_total, power, temp = [_lf_num(c) for c in cells[-5:]]
        rows.append({
            "t": t, "source": source, "gpuIndex": int(idx), "gpuName": name,
            "gpuUtil": util, "gpuMemMb": mem, "gpuMemTotalMb": mem_total,
            "powerW": power, "tempC": temp,
        })
    return rows


def _lf_smi_path():
    try:
        return shutil.which("nvidia-smi")
    except Exception:
        return None


def _lf_gpu_sample(smi, source):
    try:
        out = subprocess.run(
            [smi, "--query-gpu=" + _LF_GPU_QUERY, "--format=csv,noheader,nounits"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=10)
    except Exception:
        return []
    if out.returncode != 0:
        return []
    return _lf_parse_smi(out.stdout, int(time.time() * 1000), source)


def _lf_proc_stat():
    try:
        with open("/proc/stat") as f:
            parts = f.readline().split()
        vals = [int(x) for x in parts[1:]]
        idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
        return sum(vals), idle
    except Exception:
        return None


def _lf_tree_rss_mb(pid):
    try:
        import psutil  # noqa
        p = psutil.Process(pid)
        procs = [p] + p.children(recursive=True)
        total = 0
        for q in procs:
            try:
                total += q.memory_info().rss
            except Exception:
                pass
        return total / 1048576.0
    except Exception:
        pass
    try:
        info = {}
        with open("/proc/meminfo") as f:
            for line in f:
                k, _, v = line.partition(":")
                info[k.strip()] = float(v.split()[0])
        return (info["MemTotal"] - info["MemAvailable"]) / 1024.0
    except Exception:
        return None


class _LfSampler(object):
    """Daemon sampler. Never raises into the run; stop() is idempotent."""

    def __init__(self, out, source):
        self.path = os.path.join(out, "resources.jsonl")
        self.source = source
        self.pid = None
        self.stop_ev = threading.Event()
        self.thread = None
        self.smi = _lf_smi_path()
        self.prev_cpu = None
        self.mode = None  # "gpu" | "cpu"; undecided while nvidia-smi may still be starting
        self.gpu_tries = 0

    def start(self, pid):
        self.pid = pid
        try:
            self.thread = threading.Thread(target=self._loop, name="lf-sampler", daemon=True)
            self.thread.start()
        except Exception:
            self.thread = None

    def stop(self):
        self.stop_ev.set()
        t = self.thread
        if t is not None:
            try:
                t.join(timeout=12)
            except Exception:
                pass

    def _cpu_sample(self):
        now = _lf_proc_stat()
        pct = None
        if now is not None and self.prev_cpu is not None:
            dt, didle = now[0] - self.prev_cpu[0], now[1] - self.prev_cpu[1]
            if dt > 0:
                pct = max(0.0, min(100.0, 100.0 * (dt - didle) / dt))
        if now is not None:
            self.prev_cpu = now
        ram = _lf_tree_rss_mb(self.pid) if self.pid else None
        if pct is None and ram is None:
            return []
        return [{"t": int(time.time() * 1000), "source": self.source, "cpuPct": pct, "ramMb": ram}]

    def _sample(self):
        if self.mode != "cpu" and self.smi:
            rows = _lf_gpu_sample(self.smi, self.source)
            if rows:
                self.mode = "gpu"
                return rows
            if self.mode == "gpu":
                return []  # transient nvidia-smi failure: skip, never mix in CPU samples
            # nvidia-smi exists but did not answer yet (the driver may still be starting on
            # a fresh GPU VM): stay undecided, recording nothing, for a few ticks.
            self.gpu_tries += 1
            if self.gpu_tries < _LF_GPU_TRIES:
                return []
        self.mode = "cpu"
        return self._cpu_sample()

    def _loop(self):
        last_print = 0.0
        latest = []
        self.prev_cpu = _lf_proc_stat()
        f = None
        try:
            f = open(self.path, "a", buffering=1)
        except Exception:
            f = None
        while not self.stop_ev.is_set():
            try:
                rows = self._sample()
                if rows:
                    latest = rows
                    if f is not None:
                        for r in rows:
                            f.write(json.dumps(r) + "\n")
                        f.flush()
                now = time.time()
                if latest and now - last_print >= _LF_PRINT_EVERY:
                    last_print = now
                    _lf_stdout("::lf-res:: " + json.dumps(latest, separators=(",", ":")) + "\n")
            except Exception:
                pass
            self.stop_ev.wait(_LF_SAMPLE_EVERY)
        if f is not None:
            try:
                f.flush()
                os.fsync(f.fileno())
                f.close()
            except Exception:
                pass


def _lf_source():
    """"kaggle" on Kaggle; None elsewhere. ResourceSample.source is "local" | "kaggle",
    so other hosts (Colab, disabled today) record no samples rather than an unknown source."""
    if os.path.isdir("/kaggle") or os.environ.get("KAGGLE_KERNEL_RUN_TYPE"):
        return "kaggle"
    return None


def _lf_find_input(rel, root="/kaggle/input"):
    """Where Kaggle mounted a file or folder of an attached notebook's output."""
    want = os.sep + rel.replace("/", os.sep)
    for base, dirs, files in os.walk(root):
        for n in files + dirs:
            p = os.path.join(base, n)
            if p.endswith(want):
                return p
    return None


def _lf_asked_to_stop(stop_ref):
    """True once the dataset exists. Kaggle signs its own `kaggle` command in for the notebook's owner."""
    try:
        r = subprocess.run(["kaggle", "datasets", "status", stop_ref], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=60)
        return r.returncode == 0
    except Exception:
        return False


def _lf_end(proc):
    """Ask the command to end, then make it."""
    def send(sig):
        try:
            os.killpg(os.getpgid(proc.pid), sig)
        except Exception:
            try:
                proc.terminate()
            except Exception:
                pass
    send(signal.SIGTERM)
    try:
        proc.wait(timeout=20)
    except Exception:
        send(getattr(signal, "SIGKILL", signal.SIGTERM))


def lf_run(snapshot, out, command, run_id, workdir=None, stop_ref=None, limit_s=None, resume=None, stop_every=30):
    began = time.time()
    os.makedirs(out, exist_ok=True)
    started = os.path.join(out, "started")
    if os.path.exists(started) and os.path.exists(os.path.join(out, "exit.json")):
        print("[labmoss] this run already finished; refusing to start it twice")
        return
    workdir = workdir or os.path.join(os.getcwd(), "lf_" + run_id)
    repo = os.path.join(workdir, "repo")
    if os.path.isdir(repo):
        shutil.rmtree(repo, ignore_errors=True)
    os.makedirs(repo, exist_ok=True)
    with zipfile.ZipFile(snapshot) as z:
        z.extractall(repo)
    _atomic_write(started, json.dumps({"started_at": time.time(), "run_id": run_id}))

    env = dict(os.environ)
    env.update({"LF_RUN_ID": run_id, "LF_OUT": out, "PYTHONUNBUFFERED": "1"})
    log_path = os.path.join(out, "run.log")
    log = open(log_path, "a", buffering=1)

    def both(text):
        log.write(text)
        _lf_stdout(text)

    if resume:
        found = _lf_find_input(resume["file"])
        if not found:
            both("[labmoss] the checkpoint %s is not under /kaggle/input, so nothing was started\n" % resume["file"])
            log.close()
            _atomic_write(os.path.join(out, "exit.json"), json.dumps({"exit_code": 1, "ended_at": time.time(), "cancelled": False}))
            return 1
        env.update({"LF_RESUME_FROM": found, "LF_START_STEP": str(resume["step"])})
        both("[labmoss] continuing from step %s: %s\n" % (resume["step"], found))

    # Labmoss needs the session id to stop the run; Kaggle tells it only here, in the container's name.
    session = re.search(r"-(\d{6,})-", os.environ.get("KAGGLE_CONTAINER_NAME", ""))
    if session:
        both("[labmoss] Kaggle session %s\n" % session.group(1))
    both("[labmoss] run %s starting: %s\n" % (run_id, command))
    try:
        import torch  # noqa
        both("[labmoss] torch %s cuda=%s %s\n" % (
            torch.__version__, torch.cuda.is_available(),
            ", ".join(torch.cuda.get_device_name(i) for i in range(torch.cuda.device_count())) if torch.cuda.is_available() else ""))
    except Exception:
        pass
    log.flush()

    sampler = None
    try:
        source = _lf_source()
        sampler = _LfSampler(out, source) if source else None
    except Exception:
        sampler = None

    proc = subprocess.Popen(command, shell=True, cwd=repo, env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True, bufsize=1,
                            preexec_fn=os.setsid if hasattr(os, "setsid") else None)
    if sampler is not None:
        sampler.start(proc.pid)
    state = {"cancelled": False, "done": False, "limit": False}

    def stop(why):
        state["cancelled"] = True
        both("\n%s\n" % why)
        _lf_end(proc)

    def ear():
        while not state["done"] and not state["cancelled"]:
            if _lf_asked_to_stop(stop_ref) and not state["done"] and not state["cancelled"]:
                stop("[labmoss] stopped from Labmoss; keeping the files saved so far")
                return
            for _ in range(int(stop_every)):
                if state["done"]:
                    return
                time.sleep(1)

    def side():
        while not state["done"]:
            try:
                _atomic_write(os.path.join(out, "heartbeat"), str(time.time()))
            except Exception:
                pass
            if os.path.exists(os.path.join(out, "cancel.request")) and not state["cancelled"]:
                stop("[labmoss] cancel requested; stopping")
            if limit_s and time.time() - began > limit_s and not state["cancelled"]:
                state["limit"] = True
                stop("[labmoss] the time limit of the notebook is close; stopping so its files are kept")
            for _ in range(20):
                if state["done"]:
                    break
                time.sleep(1)

    t = threading.Thread(target=side, daemon=True)
    t.start()
    if stop_ref:
        threading.Thread(target=ear, daemon=True).start()
    try:
        for line in proc.stdout:
            _lf_stdout(line)
            log.write(line)
        code = proc.wait()
    finally:
        state["done"] = True
        if sampler is not None:
            try:
                sampler.stop()
            except Exception:
                pass
    both("\n[labmoss] exited with code %s\n" % code)
    log.flush()
    os.fsync(log.fileno())
    log.close()
    _atomic_write(os.path.join(out, "exit.json"),
                  json.dumps({"exit_code": code, "ended_at": time.time(), "cancelled": state["cancelled"], "limit": state["limit"]}))
    return code


if __name__ == "__main__":
    lf_run(os.environ["LF_SNAPSHOT"], os.environ["LF_OUT"], os.environ["LF_COMMAND"],
           os.environ.get("LF_RUN_ID", "run"), os.environ.get("LF_WORK"))
