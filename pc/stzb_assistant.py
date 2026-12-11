# -*- coding: utf-8 -*-
"""
ALLIANCE OPS  ——  桌面助手（原生 Windows 小工具）

设计目标：
  · 真正的原生桌面程序：Win32 窗口 + 系统托盘常驻，不内嵌网页、不带浏览器内核
  · 只做「管进程」这件事：拉起 / 监视 / 停止 本机的 Node 后端
  · 站点按需用系统默认浏览器打开（不占内存）
  · 单文件 exe，零第三方运行时依赖（抓包由独立的数据端负责，本程序不再集成）

作者：ALLIANCE OPS
"""

import ctypes
import ctypes.wintypes as wt
import json
import os
import queue
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
import webbrowser

import tkinter as tk
from tkinter import ttk, messagebox

# 让打包后的程序也能 import client 包（onefile 会解到 _MEIPASS）
_HERE = os.path.dirname(os.path.abspath(__file__))
for _p in ([sys._MEIPASS] if hasattr(sys, "_MEIPASS") else []) + [_HERE]:
    if _p and _p not in sys.path:
        sys.path.insert(0, _p)

APP_NAME = "ALLIANCE OPS"
APP_VER = "2.4.0"
BACKEND_PORT_DEFAULT = 3000

# 公网站点架在 Cloudflare 后面：Python 默认 UA 会被当爬虫挡掉（403 / error 1010），
# 所有出站 HTTP 请求都伪装成浏览器。
BROWSER_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")
MUTEX_NAME = "Local\\stzb_native_assistant_v2"
CREATE_NO_WINDOW = 0x08000000

# ---------------------------------------------------------------- 基础路径


def app_dir():
    """exe（或脚本）所在目录。"""
    if getattr(sys, "frozen", False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return os.path.dirname(os.path.abspath(__file__))


def find_root():
    """定位 ALLIANCE OPS 根目录（含 server/server.js 的那一层）。"""
    cur = app_dir()
    for _ in range(4):
        if os.path.isfile(os.path.join(cur, "server", "server.js")):
            return cur
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return app_dir()


def appdata_dir():
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    d = os.path.join(base, "StzbAssistant")
    if not os.path.isdir(d):
        try:
            os.makedirs(d)
        except OSError:
            pass
    return d


def resource(name):
    """找随程序分发的资源（打包后可能被解到 _MEIPASS）。"""
    cands = []
    if hasattr(sys, "_MEIPASS"):
        cands.append(os.path.join(sys._MEIPASS, name))
    cands.append(os.path.join(app_dir(), name))
    cands.append(os.path.join(os.path.dirname(os.path.abspath(__file__)), name))
    for c in cands:
        if os.path.isfile(c):
            return c
    return ""


ROOT = find_root()
CONFIG_PATH = os.path.join(appdata_dir(), "settings.json")
LOG_PATH = os.path.join(appdata_dir(), "assistant.log")
BACKEND_DIR = os.path.join(ROOT, "server")
WEB_DIR = os.path.join(ROOT, "web")


# ---------------------------------------------------------------- 配置

DEFAULT_CONFIG = {
    "node_path": "",
    "port": 0,                 # 0 = 自动（优先 3000）
    # 站点地址：留空 = 自托管本机 Node 后端；填公网地址 = 直连网站服务器。
    # 默认直连公网站点，桌面端不再自己拉起后端。
    "site_url": "",
    "auto_start": True,        # 启动本工具时自动拉起后端
    "close_to_tray": True,
    "autostart_windows": False,
    "minimize_to_tray": False,
}


def load_config():
    cfg = dict(DEFAULT_CONFIG)
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as fh:
            cfg.update(json.load(fh) or {})
    except Exception:
        pass
    return cfg


def save_config(cfg):
    try:
        with open(CONFIG_PATH, "w", encoding="utf-8") as fh:
            json.dump(cfg, fh, ensure_ascii=False, indent=2)
    except Exception:
        pass


# ---------------------------------------------------------------- 日志


class Log:
    def __init__(self):
        self.q = queue.Queue()
        self._lock = threading.Lock()
        try:
            self._fh = open(LOG_PATH, "a", encoding="utf-8")
        except Exception:
            self._fh = None

    def write(self, text, tag="info"):
        text = (text or "").rstrip()
        if not text:
            return
        stamp = time.strftime("%H:%M:%S")
        self.q.put((stamp, text, tag))
        if self._fh:
            with self._lock:
                try:
                    self._fh.write("[%s][%s] %s\n" % (stamp, tag, text))
                    self._fh.flush()
                except Exception:
                    pass

    def info(self, text):
        self.write(text, "info")

    def ok(self, text):
        self.write(text, "ok")

    def err(self, text):
        self.write(text, "err")

    def cmd(self, text):
        self.write(text, "cmd")


LOG = Log()


# ---------------------------------------------------------------- 小工具


def port_free(port, host="127.0.0.1"):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind((host, port))
        return True
    except OSError:
        return False
    finally:
        s.close()


def pick_port(start):
    for p in range(start, start + 40):
        if port_free(p):
            return p
    return start


def http_ok(url, timeout=1.2):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": BROWSER_UA})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            r.read()              # 必须读干净响应体，否则服务端写数据时会报 10053
            return 200 <= r.status < 500
    except Exception:
        return False


def tcp_open(port, host="127.0.0.1", timeout=0.4):
    """只探端口通不通：比拉一次 JSON 轻得多，也不会在对方日志里刷异常。"""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect((host, port))
        return True
    except Exception:
        return False
    finally:
        s.close()


def http_json(url, timeout=1.5):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": BROWSER_UA})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8", "replace"))
    except Exception:
        return None


def which_exe(name):
    p = shutil.which(name)
    if p and os.path.isfile(p):
        return p
    return ""


def kill_tree(pid):
    if not pid:
        return
    try:
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"],
                       creationflags=CREATE_NO_WINDOW,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
    except Exception:
        pass


def run_quiet(args, timeout=8):
    """跑一个命令，返回 (ok, 输出)。不弹黑框。"""
    try:
        p = subprocess.run(args, creationflags=CREATE_NO_WINDOW,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout)
        out = p.stdout.decode("utf-8", "replace") if p.stdout else ""
        return p.returncode == 0, out.strip()
    except Exception as exc:
        return False, str(exc)


# ---------------------------------------------------------------- 后端进程管理


class Runner(object):
    """一个被托管的子进程（带实时日志）。"""

    def __init__(self, name, args, cwd, env=None):
        self.name = name
        self.args = args
        self.cwd = cwd
        self.env = env
        self.proc = None
        self.started_at = 0

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def start(self):
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUTF8"] = "1"
        if self.env:
            env.update(self.env)
        flags = CREATE_NO_WINDOW
        self.proc = subprocess.Popen(
            self.args, cwd=self.cwd, env=env, creationflags=flags,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=0
        )
        self.started_at = time.time()
        t = threading.Thread(target=self._pump, args=(self.proc,), daemon=True)
        t.start()

    def _pump(self, proc):
        stream = proc.stdout
        while True:
            line = stream.readline()
            if not line:
                break
            text = line.decode("utf-8", "replace")
            LOG.write(text, "cmd" if self.name == "后端" else "info")
        code = proc.poll()
        if code is not None:
            LOG.err("%s进程已退出（code=%s）" % (self.name, code))

    def stop(self):
        if self.proc is None:
            return
        kill_tree(self.proc.pid)
        try:
            self.proc.wait(timeout=5)
        except Exception:
            pass
        self.proc = None


class Services(object):
    def __init__(self, cfg):
        self.cfg = cfg
        self.backend = None
        self.port = 0
        self.node_exe = ""
        self.last_error = ""

    # ---------------- 站点 ----------------
    def site_url(self):
        """当前站点地址。空 = 自托管本机后端。"""
        return ""  # 单机版：永远本机后端，忽略历史配置

    def is_remote(self):
        """True = 连公网站点，不需要本机后端。"""
        from client import site as S
        u = self.site_url()
        if not u:
            return False
        return S.is_remote(u)

    def ws_target(self):
        """数据端上报地址（数据端独立运行时使用）。

        公网模式 → wss://站点；本地模式 → ws://127.0.0.1:端口。
        """
        from client import site as S
        if self.is_remote():
            return S.ws_url_for(self.site_url())
        return "ws://127.0.0.1:%d" % (self.port or BACKEND_PORT_DEFAULT)

    # ---------------- Node ----------------
    def resolve_node(self):
        cands = []
        if self.cfg.get("node_path"):
            cands.append(self.cfg["node_path"])
        cands.append(which_exe("node"))
        cands.append(os.path.join(ROOT, "runtime", "node", "node.exe"))
        cands.append(r"C:\Program Files\nodejs\node.exe")
        cands.append(r"C:\Program Files (x86)\nodejs\node.exe")
        for c in cands:
            if c and os.path.isfile(c) and os.path.basename(c).lower() != os.path.basename(sys.executable).lower():
                self.node_exe = c
                return c
        return ""

    def start_backend(self):
        if self.is_remote():
            # 公网模式：数据在网站服务器上，本机不需要后端
            LOG.info("单机模式：使用本机后端")
            return True
        if self.backend and self.backend.alive():
            return True
        # 已经有一个健康的服务在跑（用户自己用 bat 起的），直接复用，不重复拉起
        cand = int(self.cfg.get("port") or 0) or BACKEND_PORT_DEFAULT
        if http_ok("http://127.0.0.1:%d/api/health" % cand):
            self.port = cand
            LOG.info("检测到本机后端（端口 %d），直接复用" % cand)
            return True
        node = self.resolve_node()
        if not node:
            self.last_error = "没找到 node.exe（请安装 Node.js 或在设置里指定路径）"
            LOG.err(self.last_error)
            return False
        port = int(self.cfg.get("port") or 0) or pick_port(BACKEND_PORT_DEFAULT)
        if not port_free(port):
            port = pick_port(BACKEND_PORT_DEFAULT)
        self.port = port
        LOG.ok("启动后端：%s（端口 %d）" % (node, port))
        self.backend = Runner("后端", [node, os.path.join(BACKEND_DIR, "server.js")],
                              BACKEND_DIR, env={"PORT": str(port)})
        self.backend.start()
        return True

    def stop_backend(self):
        if self.backend:
            LOG.info("停止后端…")
            self.backend.stop()
            self.backend = None
        self.port = 0

    def backend_ready(self):
        if self.is_remote():
            # 公网模式：探站点健康接口
            base = self.site_url().rstrip("/")
            return http_ok(base + "/api/health", timeout=3.0)
        if not self.port:
            # 端口未知时探一下配置端口/默认端口，外部已启动的服务也能被认出来
            cand = int(self.cfg.get("port") or 0) or BACKEND_PORT_DEFAULT
            if http_ok("http://127.0.0.1:%d/api/health" % cand):
                self.port = cand
                return True
            return False
        return http_ok("http://127.0.0.1:%d/api/health" % self.port)

# ---------------------------------------------------------------- 托盘（pystray，可选）


class Tray(object):
    """系统托盘：优先用 pystray；不可用时静默降级（不影响主窗口）。"""

    def __init__(self, app):
        self.app = app
        self.icon = None
        self.enabled = False

    def start(self):
        try:
            import pystray
            from PIL import Image
        except Exception as exc:
            LOG.info("托盘组件不可用（%s），仅使用窗口模式" % exc)
            return
        ico = resource("icon.ico")
        try:
            image = Image.open(ico) if ico else None
        except Exception:
            image = None
        if image is None:
            return

        def act_show(icon=None, item=None):
            self.app.ui_call(self.app.show_window)

        def act_site(icon=None, item=None):
            self.app.ui_call(self.app.open_site)

        def act_start(icon=None, item=None):
            self.app.ui_call(self.app.start_all)

        def act_stop(icon=None, item=None):
            self.app.ui_call(self.app.stop_all)

        def act_quit(icon=None, item=None):
            self.app.ui_call(self.app.quit_app)

        menu = pystray.Menu(
            pystray.MenuItem("打开主界面", act_show, default=True),
                        pystray.Menu.SEPARATOR,
            pystray.MenuItem("启动服务", act_start),
            pystray.MenuItem("停止服务", act_stop),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("退出", act_quit),
        )
        try:
            self.icon = pystray.Icon("stzb", image, APP_NAME, menu)
            self.icon.run_detached()
            self.enabled = True
            LOG.ok("托盘已就绪")
        except Exception as exc:
            LOG.info("托盘启动失败：%s" % exc)

    def notify(self, text, title=APP_NAME):
        if self.icon is not None:
            try:
                self.icon.notify(text, title)
            except Exception:
                pass

    def stop(self):
        if self.icon is not None:
            try:
                self.icon.stop()
            except Exception:
                pass
            self.icon = None


# ---------------------------------------------------------------- 主窗口


class AssistantApp(object):
    """主程序：系统托盘 + 服务托管 + 多页面业务界面。

    界面部分交给 client.shell.ClientShell，本类只负责：
      · 定位 Node / Python，拉起和停止两个后台进程
      · 托盘菜单、开机自启、快捷方式
      · 把日志队列泵到界面上唯一的日志控件里
    """

    APP_VER = APP_VER

    def __init__(self):
        self.cfg = load_config()
        self.svc = Services(self.cfg)
        self.tray = Tray(self)
        self.ui_q = queue.Queue()
        self.closing = False
        self.root_dir = ROOT

        self.root = tk.Tk()
        self.root.title(APP_NAME)
        self.root.minsize(1000, 640)
        # 先藏起来做进站声明，同意后再显示，避免「主界面闪一下又弹窗」
        self.root.withdraw()
        geo = self.cfg.get("geometry")
        if not geo:
            w, h = 1200, 780
            sw = self.root.winfo_screenwidth()
            sh = self.root.winfo_screenheight()
            w = min(w, max(900, sw - 100))
            h = min(h, max(600, sh - 120))
            geo = "%dx%d+%d+%d" % (w, h, max(0, (sw - w) // 2), max(0, (sh - h) // 3))
        self.root.geometry(geo)
        self._set_icon()

        # 统一浅绿白主题
        from client import theme as CT
        CT.apply(self.root)
        # 圆角窗口（Win11），Win10 自动忽略
        try:
            CT.apply_window_style(self.root)
        except Exception:
            pass

        # 进站免责声明：不同意直接退出，不建任何界面、不拉后台进程
        if not self._ask_disclaimer():
            LOG.info("用户在进站声明中选择「不同意」，程序退出")
            self.closing = True
            try:
                self.root.destroy()
            except Exception:
                pass
            raise SystemExit(0)
        self.root.deiconify()

        self._build_log_widget()

        from client.shell import ClientShell
        self.shell = ClientShell(self.root, self,
                                 os.path.join(ROOT, "local_session.json"))
        self.shell.pack(fill="both", expand=True)

        self._build_menu()

        self.root.protocol("WM_DELETE_WINDOW", self.on_close)
        self.root.bind("<Unmap>", self._on_unmap)

        self._pump_logs()

        if self.cfg.get("auto_start", True):
            self.root.after(500, self.start_all)
        if "--min" in sys.argv:
            self.root.after(1600, self.hide_to_tray)

    # ---------------- 进站声明 ----------------
    DISCLAIMER = (
        "免责声明：本工具是为了提升游戏体验，为管理提供决策参考，"
        "不修改任何游戏本体数据，不进行任何注入，"
        "本工具使用不当引发的一切后果由使用者自行承担。"
    )

    def _ask_disclaimer(self):
        """进站免责声明。返回 True = 同意；False = 不同意（调用方直接退出程序）。"""
        result = {"ok": False}
        dlg = tk.Toplevel(self.root)
        dlg.title("若此生：ALLIANCE OPS")
        dlg.configure(bg="#ffffff")
        dlg.resizable(False, False)
        dlg.protocol("WM_DELETE_WINDOW", dlg.destroy)   # 右上角关窗也按「不同意」处理

        box = tk.Frame(dlg, bg="#ffffff", padx=24, pady=20)
        box.pack(fill="both", expand=True)
        tk.Label(box, text="使用前请完整阅读下面的声明，同意后方可进入",
                 bg="#ffffff", fg="#55625e", anchor="w",
                 font=("Microsoft YaHei UI", 9)).pack(fill="x")
        text = tk.Text(box, width=54, height=8, wrap="word", bd=0, relief="flat",
                       bg="#f4f8f6", fg="#1b2521", padx=14, pady=12,
                       font=("Microsoft YaHei UI", 10))
        text.insert("1.0", self.DISCLAIMER)
        text.configure(state="disabled")
        text.pack(fill="both", expand=True, pady=(12, 16))

        row = tk.Frame(box, bg="#ffffff")
        row.pack(fill="x")

        def _agree():
            result["ok"] = True
            dlg.destroy()

        tk.Button(row, text="我同意", command=_agree, width=12, bd=0,
                  bg="#16b978", fg="#ffffff", activebackground="#0f7a52",
                  activeforeground="#ffffff", cursor="hand2",
                  font=("Microsoft YaHei UI", 10, "bold")).pack(side="right")
        tk.Button(row, text="不同意", command=dlg.destroy, width=12, bd=0,
                  bg="#f0f2f1", fg="#8a3f33", activebackground="#e6e9e7",
                  cursor="hand2",
                  font=("Microsoft YaHei UI", 10)).pack(side="right", padx=(0, 10))

        dlg.update_idletasks()
        w, h = dlg.winfo_width(), dlg.winfo_height()
        sw, sh = dlg.winfo_screenwidth(), dlg.winfo_screenheight()
        dlg.geometry("+%d+%d" % (max(0, (sw - w) // 2), max(0, (sh - h) // 3)))
        dlg.attributes("-topmost", True)
        dlg.lift()
        try:
            dlg.grab_set()
            dlg.focus_force()
        except Exception:
            pass
        try:
            self.root.wait_window(dlg)
        except Exception:
            pass
        return bool(result["ok"])

    # ---------------- 外观 ----------------
    def _set_icon(self):
        ico = resource("icon.ico")
        if ico:
            try:
                self.root.iconbitmap(default=ico)
            except Exception:
                pass

    def _build_log_widget(self):
        """日志控件由「服务环境」页自己创建；这里只准备缓冲。

        日志泵在所有页面上一直跑，控件还没创建时先攒进缓冲，
        等页面建好再一次性灌进去，切走也不会丢。
        """
        self.log_text = None
        self.log_buffer = []

    def attach_log(self, text_widget):
        """由 ServicePage 调用：把界面上的日志控件交给主程序接管。"""
        self.log_text = text_widget
        for item in self.log_buffer[-400:]:
            self._write_log(item)

    def detach_log(self):
        self.log_text = None

    def _write_log(self, item):
        t = self.log_text
        if t is None:
            return
        try:
            stamp, text, tag = item
            t.configure(state="normal")
            t.insert("end", stamp + "  ", "time")
            t.insert("end", text + "\n", tag)
            t.see("end")
            t.configure(state="disabled")
        except Exception:
            pass

    def _build_menu(self):
        menubar = tk.Menu(self.root, tearoff=0)

        m_svc = tk.Menu(menubar, tearoff=0)
        m_svc.add_command(label="启动全部服务", command=self.start_all)
        m_svc.add_command(label="停止全部服务", command=self.stop_all)
        m_svc.add_separator()
        m_svc.add_command(label="退出", command=self.quit_app)
        menubar.add_cascade(label="服务", menu=m_svc)

        m_tool = tk.Menu(menubar, tearoff=0)
        m_tool.add_command(label="检测运行环境", command=self.diagnose)
        m_tool.add_command(label="打开数据目录", command=self.open_data_dir)
        m_tool.add_command(label="打开日志文件", command=self.open_log_file)
        m_tool.add_command(label="打开程序目录", command=lambda: os.startfile(ROOT))
        m_tool.add_command(label="在桌面创建快捷方式", command=self.create_shortcut)
        m_tool.add_separator()
        m_tool.add_command(label="开机自启设置", command=self.toggle_autostart)
        m_tool.add_command(label="关闭窗口行为", command=self.toggle_close_to_tray)
        menubar.add_cascade(label="工具", menu=m_tool)

        m_help = tk.Menu(menubar, tearoff=0)
        m_help.add_command(label="使用说明", command=self.show_help)
        m_help.add_command(label="关于", command=self.show_about)
        menubar.add_cascade(label="帮助", menu=m_help)
        self.root.config(menu=menubar)

    # ---------------- 线程 → UI ----------------
    def ui_call(self, fn, *args):
        self.ui_q.put((fn, args))

    def _pump_ui(self):
        while True:
            try:
                fn, args = self.ui_q.get_nowait()
            except queue.Empty:
                break
            try:
                fn(*args)
            except Exception:
                LOG.err("界面回调异常：" + traceback.format_exc(limit=2))

    def _pump_logs(self):
        self._pump_ui()
        n = 0
        while n < 40:
            try:
                item = LOG.q.get_nowait()
            except queue.Empty:
                break
            n += 1
            self.log_buffer.append(item)
            if len(self.log_buffer) > 800:
                self.log_buffer = self.log_buffer[-800:]
            self._write_log(item)
        self.root.after(120, self._pump_logs)

    # ---------------- 服务操作 ----------------
    def start_all(self):
        def work():
            if self.svc.start_backend():
                if self.svc.is_remote():
                    # 公网模式：不等本地后端，直接刷新界面
                    self.ui_call(self._after_start, False)
                else:
                    for _ in range(80):
                        if self.svc.backend_ready():
                            break
                        time.sleep(0.25)
                    self.ui_call(self._after_start, True)
        threading.Thread(target=work, daemon=True).start()

    def _after_start(self, opened):
        try:
            self.shell.refresh_status()
            if self.svc.is_remote():
                self.shell.set_msg("本机服务已就绪")
            else:
                self.shell.set_msg("服务已启动 · 端口 %s" % (self.svc.port or "—"))
            page = self.shell.pages.get(self.shell.active)
            if page is not None and hasattr(page, "refresh"):
                page.refresh()
        except Exception:
            pass
        if opened:
            self.open_site()

    def stop_all(self):
        def work():
            self.svc.stop_backend()
            LOG.info("服务已全部停止")
            self.ui_call(self.shell.refresh_status)
            self.ui_call(self.shell.set_msg, "服务已停止")
        threading.Thread(target=work, daemon=True).start()

    def open_site(self):
        if self.svc.is_remote():
            webbrowser.open(self.svc.site_url() + "/")
            return
        if not self.svc.port or not self.svc.backend_ready():
            messagebox.showinfo(APP_NAME, "本机服务正在启动，请稍候重试。",
                                parent=self.root)
            return
        port = self.svc.port or BACKEND_PORT_DEFAULT
        webbrowser.open("http://127.0.0.1:%d/" % port)

    def open_data_dir(self):
        if os.path.isdir(BACKEND_DIR):
            os.startfile(BACKEND_DIR)

    def open_log_file(self):
        if os.path.isfile(LOG_PATH):
            os.startfile(LOG_PATH)

    def save_cfg(self):
        save_config(self.cfg)

    def create_shortcut(self):
        if not getattr(sys, "frozen", False):
            messagebox.showinfo(APP_NAME, "该功能仅对打包后的 exe 有效。", parent=self.root)
            return
        exe = sys.executable
        ico = resource("icon.ico") or exe
        ps = (
            "$s=(New-Object -ComObject WScript.Shell).CreateShortcut("
            "[Environment]::GetFolderPath('Desktop')+'\\%s.lnk');"
            "$s.TargetPath='%s';$s.WorkingDirectory='%s';$s.IconLocation='%s';"
            "$s.Description='%s';$s.Save()"
        ) % (APP_NAME, exe, os.path.dirname(exe), ico, APP_NAME)
        try:
            r = subprocess.run(["powershell", "-NoProfile", "-Command", ps],
                               creationflags=CREATE_NO_WINDOW, timeout=20,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            if r.returncode == 0:
                LOG.ok("已在桌面创建快捷方式")
                messagebox.showinfo(APP_NAME, "桌面快捷方式已创建。", parent=self.root)
            else:
                LOG.err("创建快捷方式失败：" + (r.stdout or b"").decode("utf-8", "replace"))
        except Exception as exc:
            LOG.err("创建快捷方式异常：%s" % exc)

    def diagnose(self):
        lines = []
        lines.append("程序目录：%s" % ROOT)
        lines.append("Node：%s" % (self.svc.resolve_node() or "未找到"))
        lines.append("后端端口：%s" % (self.svc.port or "未启动"))
        lines.append("数据库：%s（%s）" % (
            os.path.join(BACKEND_DIR, "data.sqlite"),
            "存在" if os.path.isfile(os.path.join(BACKEND_DIR, "data.sqlite")) else "缺失"))
        text = "\n".join(lines)
        LOG.info("环境检测：\n" + text)
        messagebox.showinfo(APP_NAME + " · 环境检测", text, parent=self.root)

    def toggle_autostart(self, on=None):
        if on is None:
            on = not bool(self.cfg.get("autostart_windows"))
        self.cfg["autostart_windows"] = bool(on)
        save_config(self.cfg)
        try:
            import winreg
            key = winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                                 r"Software\Microsoft\Windows\CurrentVersion\Run", 0,
                                 winreg.KEY_SET_VALUE)
            if on:
                exe = sys.executable if getattr(sys, "frozen", False) else \
                    os.path.join(app_dir(), "ALLIANCE OPS.exe")
                winreg.SetValueEx(key, "StzbAssistant", 0, winreg.REG_SZ, '"%s" --min' % exe)
            else:
                try:
                    winreg.DeleteValue(key, "StzbAssistant")
                except OSError:
                    pass
            winreg.CloseKey(key)
            LOG.info("开机自启：" + ("已开启" if on else "已关闭"))
        except Exception as exc:
            LOG.err("设置开机自启失败：%s" % exc)

    def toggle_close_to_tray(self, on=None):
        if on is None:
            on = not bool(self.cfg.get("close_to_tray", True))
        self.cfg["close_to_tray"] = bool(on)
        save_config(self.cfg)
        LOG.info("关闭窗口时最小化到托盘：" + ("开启" if on else "关闭"))

    def show_help(self):
        messagebox.showinfo(
            APP_NAME + " · 使用说明",
            "左侧导航就是本机可用功能，直接在客户端里用：\n"
            "  概览 / 同盟成员 / 考勤统计 / 战报查询 / 队伍查询\n"
            "  数据看板 / 数据管理 / 设置\n\n"
            "模拟器推演、武将图鉴、英雄对比、战场沙盘都在左侧直接使用。\n"
            "\n"
            "单机版：数据全部保存在本机，无需账号、无需联网。启动后直接用。\n\n"            "抓包前请先安装 Npcap（https://npcap.com/#download），\n"            "安装时勾选 WinPcap API compatible mode，否则抓不到数据。",
            parent=self.root)

    def show_about(self):
        messagebox.showinfo(
            "关于 " + APP_NAME,
            "%s %s\n\n原生 Windows 客户端（Python + tkinter）\n"
            "业务数据：本机 Node 后端 server/server.js\n"

            "程序目录：%s" % (APP_NAME, APP_VER, ROOT),
            parent=self.root)

    # ---------------- 窗口事件 ----------------
    def _on_unmap(self, event):
        if event.widget is self.root and self.cfg.get("minimize_to_tray"):
            if self.root.state() == "iconic":
                self.hide_to_tray()

    def hide_to_tray(self):
        self.root.withdraw()
        self.tray.notify("程序已最小化到托盘，双击图标可恢复。")

    def show_window(self):
        self.root.deiconify()
        self.root.state("normal")
        self.root.lift()
        try:
            self.root.focus_force()
        except Exception:
            pass

    def on_close(self):
        if self.cfg.get("close_to_tray", True) and self.tray.enabled:
            self.hide_to_tray()
            return
        self.quit_app()

    def quit_app(self):
        if self.closing:
            return
        self.closing = True
        try:
            self.cfg["geometry"] = self.root.geometry()
            save_config(self.cfg)
        except Exception:
            pass
        LOG.info("正在退出…")
        try:
            self.tray.stop()
        except Exception:
            pass
        self.svc.stop_backend()
        try:
            self.root.destroy()
        except Exception:
            pass

    def run(self):
        self.tray.start()
        self.root.mainloop()


# ---------------------------------------------------------------- 入口


def single_instance():
    k32 = ctypes.windll.kernel32
    handle = k32.CreateMutexW(None, True, MUTEX_NAME)
    if k32.GetLastError() == 183:      # ERROR_ALREADY_EXISTS
        # 唤醒已有窗口
        try:
            hwnd = ctypes.windll.user32.FindWindowW(None, APP_NAME)
            if hwnd:
                ctypes.windll.user32.ShowWindow(hwnd, 9)
                ctypes.windll.user32.SetForegroundWindow(hwnd)
        except Exception:
            pass
        return None
    return handle


def main():
    ctypes.windll.shcore.SetProcessDpiAwareness(1) if hasattr(ctypes.windll, "shcore") else None
    mutex = single_instance()
    if mutex is None:
        return
    LOG.info("=" * 56)
    LOG.ok("%s v%s 启动（程序目录 %s）" % (APP_NAME, APP_VER, ROOT))
    try:
        app = AssistantApp()
        app.run()
    except Exception:
        tb = traceback.format_exc()
        LOG.err("启动失败：\n" + tb)
        # windowed 模式没有控制台，必须弹窗告诉用户，否则就是"双击没反应"
        try:
            import tkinter.messagebox as mb
            mb.showerror(APP_NAME + " 启动失败",
                         tb[-1600:] + "\n\n完整日志：\n" + LOG_PATH)
        except Exception:
            pass
        raise


if __name__ == "__main__":
    main()
